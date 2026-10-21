import base64
import io
import os
import time
import uuid
from pathlib import Path

import modal

APP_NAME = "sdxl-turbo"
VOLUME_NAME = "sdxl-turbo-weights"
WEIGHTS_DIR = "/cache/sdxl-turbo"
READY_MARKER = "/cache/sdxl-turbo/.complete"
MODEL_ID = "stabilityai/sdxl-turbo"
MAX_PENDING = 40
SIZES = {"1:1": (512, 512), "9:16": (448, 768), "16:9": (768, 448)}
STYLES = {
    "none": "",
    "photo": "photorealistic, natural light, sharp detail",
    "anime": "anime style, clean lineart, vibrant color",
    "cyberpunk": "cyberpunk, neon rain, night city",
    "3d": "3d render, soft studio light",
    "fantasy": "fantasy illustration, painterly, dramatic light",
    "cinematic": "cinematic still, film grain, wide lighting",
}

app = modal.App(APP_NAME)
weights = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)
store = modal.Dict.from_name("sdxl-results", create_if_missing=True)
stats = modal.Dict.from_name("sdxl-stats", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install(
        "torch==2.5.1",
        index_url="https://download.pytorch.org/whl/cu124",
    )
    .pip_install(
        "diffusers==0.32.2",
        "transformers==4.47.1",
        "accelerate==1.2.1",
        "safetensors",
        "huggingface_hub[hf_transfer]",
        "fastapi[standard]",
        "pillow",
        "sentencepiece",
        "protobuf",
    )
    .env({"HF_HUB_ENABLE_HF_TRANSFER": "1"})
)


def normalize_prompt(value: str) -> str:
    return " ".join(value.split())


def pending_count() -> int:
    try:
        return int(stats["pending"])
    except KeyError:
        return 0


@app.function(
    image=image,
    volumes={"/cache": weights},
    cpu=2.0,
    memory=8192,
    timeout=30 * 60,
    scaledown_window=2,
    min_containers=0,
    max_containers=1,
)
def cache_weights() -> str:
    marker = Path(READY_MARKER)
    if marker.exists():
        return "cached"

    from huggingface_hub import snapshot_download

    Path(WEIGHTS_DIR).mkdir(parents=True, exist_ok=True)
    snapshot_download(
        MODEL_ID,
        local_dir=WEIGHTS_DIR,
        ignore_patterns=[
            "sd_xl_turbo_1.0.safetensors",
            "sd_xl_turbo_1.0_fp16.safetensors",
            "**/*.onnx",
            "**/*.onnx_data",
            "**/*.msgpack",
            "**/*.ckpt",
            "**/*.bin",
        ],
    )
    marker.write_text("ok\n", encoding="utf-8")
    weights.commit()
    return "downloaded"


@app.cls(
    image=image,
    gpu="T4",
    cpu=0.5,
    memory=6144,                    # lowered from 8192 to reduce memory billing
    volumes={"/cache": weights},
    timeout=120,
    startup_timeout=900,
    # Keep GPU off as soon as possible
    scaledown_window=2,
    min_containers=0,           # no warm containers
    buffer_containers=0,
    max_containers=1,
    enable_memory_snapshot=True,
    experimental_options={"enable_gpu_snapshot": True},
)
@modal.concurrent(max_inputs=1)
class SDXLTurbo:
    @modal.enter(snap=True)
    def load(self) -> None:
        """Everything here is captured in the GPU memory snapshot.
        Do as much work as possible so later cold starts are fast."""
        if not Path(READY_MARKER).exists():
            raise RuntimeError("Weights are not on the volume yet. Run cache_weights first.")

        import torch
        from diffusers import AutoPipelineForText2Image

        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
        torch.backends.cudnn.benchmark = False

        pipe = AutoPipelineForText2Image.from_pretrained(
            WEIGHTS_DIR,
            torch_dtype=torch.float16,
            variant="fp16",
            local_files_only=True,
            use_safetensors=True,
        )
        pipe.set_progress_bar_config(disable=True)
        pipe = pipe.to("cuda")

        try:
            pipe.unet.to(memory_format=torch.channels_last)
        except Exception:
            pass
        try:
            pipe.fuse_qkv_projections()
        except Exception:
            pass

        self.pipe = pipe

        # Warm up with the real sizes we serve so the snapshot
        # includes the CUDA graphs / kernels for all of them.
        for w, h in [(512, 512), (448, 768), (768, 448)]:
            self._png("warmup", w, h)

    @modal.enter(snap=False)
    def wake(self) -> None:
        import torch
        # Break the deterministic RNG that snapshot restore would otherwise keep
        torch.cuda.manual_seed_all(int.from_bytes(os.urandom(8), "little") % (2**63 - 1))

    def _png(self, prompt: str, width: int, height: int) -> bytes:
        import torch

        generator = torch.Generator(device="cuda")
        generator.manual_seed(int.from_bytes(os.urandom(8), "little") % (2**63 - 1))

        with torch.inference_mode():
            picture = self.pipe(
                prompt=prompt,
                num_inference_steps=1,
                guidance_scale=0.0,
                width=width,
                height=height,
                generator=generator,
            ).images[0]

        buffer = io.BytesIO()
        picture.save(buffer, format="PNG", compress_level=1)
        return buffer.getvalue()

    @modal.method()
    def generate(self, job_id: str, prompt: str, width: int, height: int) -> None:
        t0 = time.perf_counter()
        try:
            png_bytes = self._png(prompt, width, height)
            t_gen = time.perf_counter() - t0

            store[job_id] = {
                "ok": True,
                "png": base64.b64encode(png_bytes).decode("ascii"),
            }
            t_total = time.perf_counter() - t0
            print(f"[job {job_id[:8]}] generate={t_gen:.2f}s  total={t_total:.2f}s  size={width}x{height}")
        except Exception as e:
            store[job_id] = {"ok": False}
            print(f"[job {job_id[:8]}] FAILED after {time.perf_counter()-t0:.2f}s: {e}")
        finally:
            stats["pending"] = max(0, pending_count() - 1)


@app.function(image=image, cpu=0.125, memory=256, scaledown_window=2, max_containers=4)
@modal.fastapi_endpoint(method="POST", label="submit", requires_proxy_auth=True, docs=False)
def submit(body: dict):
    from fastapi import HTTPException

    prompt = normalize_prompt(str(body.get("prompt", "")))
    style = str(body.get("style") or "none")
    ratio = str(body.get("ratio") or "1:1")
    if not prompt or len(prompt) > 300:
        raise HTTPException(status_code=400, detail="Prompt must be 1 to 300 characters")
    if style not in STYLES or ratio not in SIZES:
        raise HTTPException(status_code=400, detail="Bad style or size")
    suffix = STYLES[style]
    final_prompt = normalize_prompt(prompt + (" " + suffix if suffix else ""))
    width, height = SIZES[ratio]
    pending = pending_count()
    if pending >= MAX_PENDING:
        raise HTTPException(status_code=429, detail="Line is full")
    job_id = str(uuid.uuid4())
    stats["pending"] = pending + 1
    try:
        SDXLTurbo().generate.spawn(job_id, final_prompt, width, height)
    except Exception:
        stats["pending"] = pending
        raise
    return {"job_id": job_id}


@app.function(image=image, cpu=0.125, memory=256, scaledown_window=2, max_containers=4)
@modal.fastapi_endpoint(method="GET", label="result", requires_proxy_auth=True, docs=False)
def result(job_id: str):
    from fastapi import HTTPException
    from fastapi.responses import Response

    try:
        item = store[job_id]
    except KeyError:
        return Response(status_code=204)
    del store[job_id]
    if not item.get("ok"):
        raise HTTPException(status_code=502, detail="Generation failed")
    return Response(
        content=base64.b64decode(item["png"]),
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )
