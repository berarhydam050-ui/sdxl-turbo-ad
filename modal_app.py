import base64
import io
import os
import time
import uuid
from pathlib import Path
from typing import List, Optional

import modal

APP_NAME = "sdxl-turbo"
VOLUME_NAME = "flux3-klein-base-weights"
WEIGHTS_DIR = "/cache/flux3-klein-base"
READY_MARKER = "/cache/flux3-klein-base/.complete"
MODEL_ID = "black-forest-labs/flux-3-image-klein-base"
# Free ads use SDXL-Turbo: still 1–4 steps on a T4, follows the prompt much better than SD-Turbo.
SD_TURBO_ID = "stabilityai/sdxl-turbo"
SD_TURBO_DIR = "/cache/sdxl-turbo"
SD_TURBO_MARKER = "/cache/sdxl-turbo/.complete"

# Cost guards
MAX_PENDING = 40
WAKE_MAX = 8
NUM_INFERENCE_STEPS = 50  # paid quality steps
FREE_STEPS = 4
MAX_REF_IMAGES = 10
FINAL_PROMPT_MAX = 1600

# Klein Base bf16 peaks ~31GB at 1024, so paid jobs stay on 40GB+ GPUs.
# 4-step (ad) jobs use a smaller canvas so they fit on an L4 (~$0.000206/s).
# $0.05 buys about 4 minutes of L4 time, which covers a cold start plus 4 steps.
SIZES = {
    "1:1": (1024, 1024),
    "9:16": (768, 1344),
    "16:9": (1344, 768),
}
FREE_SIZES = {
    "1:1": (512, 512),
    "9:16": (512, 768),
    "16:9": (768, 512),
}

STYLES = {
    "none": (
        "masterpiece, best quality, highly detailed, sharp focus, "
        "coherent anatomy, correct hands, natural proportions"
    ),
    "photo": (
        "photorealistic photograph, natural skin texture with visible pores, "
        "accurate anatomy and hands, grounded contact shadows, realistic fabric folds, "
        "soft natural light, no plastic skin, no CGI look, sharp focus, 85mm lens"
    ),
    "anime": (
        "anime style, clean lineart, vibrant color, well-proportioned figure, "
        "masterpiece, detailed"
    ),
    "cyberpunk": (
        "cyberpunk, neon pink and electric blue lightning energy, glowing neon veins, "
        "heavy rain, wet fur with water droplets, volumetric rain, neon city lights, "
        "cinematic lighting, dramatic atmosphere, highly detailed, sharp focus, masterpiece"
    ),
    "3d": "3d render, soft studio light, detailed, correct proportions, masterpiece",
    "fantasy": "fantasy illustration, painterly, dramatic light, coherent anatomy, masterpiece",
    "cinematic": (
        "cinematic still, subtle film grain, natural skin texture, "
        "grounded contact shadows, wide lighting, sharp focus, "
        "realistic proportions, no plastic skin, masterpiece"
    ),
}

ORDINALS = (
    "first",
    "second",
    "third",
    "fourth",
    "fifth",
    "sixth",
    "seventh",
    "eighth",
    "ninth",
    "tenth",
)

app = modal.App(APP_NAME)
weights = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)
store = modal.Dict.from_name("sdxl-results", create_if_missing=True)
stats = modal.Dict.from_name("sdxl-stats", create_if_missing=True)

hf_secret = modal.Secret.from_name("huggingface-secret")

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("git")
    .pip_install(
        "torch==2.6.0",
        "torchvision==0.21.0",
        index_url="https://download.pytorch.org/whl/cu124",
    )
    .pip_install(
        "git+https://github.com/huggingface/diffusers.git",
        "transformers>=4.51.0",
        "accelerate>=1.3.0",
        "safetensors",
        "huggingface_hub[hf_transfer]",
        "fastapi[standard]",
        "pillow",
        "numpy",
        "sentencepiece",
        "protobuf",
        "einops",
    )
    .env({
        "HF_HUB_ENABLE_HF_TRANSFER": "1",
        "HF_XET_HIGH_PERFORMANCE": "1",
    })
)


def normalize_prompt(value: str) -> str:
    return " ".join(value.split())


TURBO_STYLE = {
    "none": "",
    "photo": "photorealistic photograph",
    "anime": "anime style",
    "cyberpunk": "cyberpunk neon lights",
    "3d": "3d render",
    "fantasy": "fantasy art, dramatic lighting",
    "cinematic": "cinematic movie still",
}


def turbo_prompt(prompt: str, style: str, has_ref: bool) -> str:
    """Action first. With a reference, demand the scene change, not a photo copy."""
    action = prompt.rstrip(". ")
    style_bit = TURBO_STYLE.get(style, "") or "detailed illustration"
    if has_ref:
        text = (
            f"{action}, full scene, {style_bit}, "
            "same person face as the reference photo, "
            "completely new pose and background for this action, "
            "not a selfie, not standing still"
        )
    else:
        text = f"{action}, {style_bit}, highly detailed"
    text = normalize_prompt(text)
    if len(text) > 280:
        text = text[:280].rsplit(" ", 1)[0]
    return text


def caption_with_refs(prompt: str, n_refs: int, style_suffix: str) -> str:
    """Bind added photos into the caption Klein conditions on.

    The prompt upsampler is not loaded (it does not fit beside Klein Base).
    Without `<ref_image_N>` named in order, the reference pixels are easy to ignore
    and the result follows only the text.
    """
    if n_refs <= 0:
        extra = (" " + style_suffix) if style_suffix else ""
        return normalize_prompt(prompt + extra)

    if n_refs == 1:
        lead = (
            "Finished picture of the same subject as the first image (<ref_image_0>). "
            "Keep that person's recognizable identity, face, age, and features from the reference photo, "
            "and change only what this description asks: "
        )
    else:
        named = ", ".join(
            f"the {ORDINALS[i]} image (<ref_image_{i}>)" for i in range(min(n_refs, MAX_REF_IMAGES))
        )
        lead = (
            f"Use the reference photos in this order: {named}. "
            "The main subject is the person in the first image (<ref_image_0>); "
            "keep their recognizable identity unless the description changes it. "
            "Build the finished picture from those references and this description: "
        )
    style = f" Visual style: {style_suffix}." if style_suffix else ""
    text = normalize_prompt(lead + prompt.rstrip(". ") + "." + style)
    if len(text) > FINAL_PROMPT_MAX:
        text = text[:FINAL_PROMPT_MAX].rsplit(" ", 1)[0]
    return text


def decode_ref_images(raw_list) -> Optional[List]:
    if not raw_list or not isinstance(raw_list, list):
        return None
    from PIL import Image

    out = []
    for item in raw_list[:MAX_REF_IMAGES]:
        if not isinstance(item, str) or not item.strip():
            continue
        b64 = item.strip()
        if "," in b64 and b64.lower().startswith("data:"):
            b64 = b64.split(",", 1)[1]
        try:
            data = base64.b64decode(b64)
            img = Image.open(io.BytesIO(data)).convert("RGB")
            w, h = img.size
            min_side, max_side = 256, 1024
            if w < min_side or h < min_side:
                scale = max(min_side / w, min_side / h)
                w, h = int(w * scale), int(h * scale)
                img = img.resize((w, h), Image.LANCZOS)
            elif max(w, h) > max_side:
                scale = max_side / max(w, h)
                w, h = int(w * scale), int(h * scale)
                img = img.resize((w, h), Image.LANCZOS)
            out.append(img)
        except Exception:
            continue
    return out or None


def pending_count() -> int:
    try:
        return int(stats["pending"])
    except KeyError:
        return 0


@app.function(
    image=image,
    volumes={"/cache": weights},
    secrets=[hf_secret],
    timeout=60 * 60,
    scaledown_window=2,
    max_containers=1,
)
def cache_weights() -> str:
    """Download Flux (paid) and SDXL-Turbo (free ads) onto the volume. CPU only."""
    from huggingface_hub import snapshot_download, login

    token = os.environ.get("HF_TOKEN")
    if token:
        login(token=token, add_to_git_credential=False)

    downloaded = []
    if not Path(READY_MARKER).exists():
        Path(WEIGHTS_DIR).mkdir(parents=True, exist_ok=True)
        snapshot_download(
            MODEL_ID,
            local_dir=WEIGHTS_DIR,
            token=token,
            ignore_patterns=[
                "variants/**",
                "**/*.onnx",
                "**/*.onnx_data",
                "**/*.msgpack",
                "**/*.ckpt",
                "**/*.bin",
            ],
        )
        Path(READY_MARKER).write_text("ok\n", encoding="utf-8")
        downloaded.append("flux")

    if not Path(SD_TURBO_MARKER).exists():
        Path(SD_TURBO_DIR).mkdir(parents=True, exist_ok=True)
        snapshot_download(
            SD_TURBO_ID,
            local_dir=SD_TURBO_DIR,
            token=token,
            ignore_patterns=["**/*.onnx", "**/*.onnx_data", "**/*.msgpack", "**/*.ckpt"],
        )
        Path(SD_TURBO_MARKER).write_text("ok\n", encoding="utf-8")
        downloaded.append("sdxl-turbo")

    if downloaded:
        weights.commit()
        return "downloaded:" + ",".join(downloaded)
    return "cached"


# Shared body. Paid and cheap classes only differ by GPU and canvas size.
class _KleinBody:
    @modal.enter()
    def load(self) -> None:
        if not Path(READY_MARKER).exists():
            raise RuntimeError("Weights are not on the volume yet. Run cache_weights first.")

        import torch
        from diffusers import ModularPipeline

        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
        torch.backends.cudnn.benchmark = True
        torch.set_float32_matmul_precision("high")

        loaded = ModularPipeline.from_pretrained(WEIGHTS_DIR, local_files_only=True)
        blocks = loaded.blocks

        if hasattr(blocks, "sub_blocks") and "prompt_upsampler" in blocks.sub_blocks:
            blocks.sub_blocks.pop("prompt_upsampler")
            print("[load] popped top-level prompt_upsampler")

        if hasattr(blocks, "sub_blocks"):
            for name, sub in list(blocks.sub_blocks.items()):
                if hasattr(sub, "sub_blocks") and "prompt_upsampler" in getattr(sub, "sub_blocks", {}):
                    sub.sub_blocks.pop("prompt_upsampler")
                    print(f"[load] popped nested prompt_upsampler under {name}")

        remaining = list(getattr(blocks, "sub_blocks", {}).keys()) if hasattr(blocks, "sub_blocks") else []
        print(f"[load] remaining blocks: {remaining}")

        pipe = blocks.init_pipeline(WEIGHTS_DIR)
        pipe.load_components(
            dtype={"vae": torch.bfloat16, "default": torch.bfloat16},
        )
        pipe.to("cuda")

        self.pipe = pipe
        self.images_this_wake = 0
        torch.cuda.empty_cache()
        print("[load] model on cuda")

    def _png(
        self,
        prompt: str,
        width: int,
        height: int,
        ref_b64: Optional[List[str]] = None,
        num_steps: int = NUM_INFERENCE_STEPS,
    ) -> bytes:
        import torch

        if prompt != "warmup":
            if getattr(self, "images_this_wake", 0) >= WAKE_MAX:
                raise RuntimeError("WAKE_LIMIT")
            self.images_this_wake = getattr(self, "images_this_wake", 0) + 1

        generator = torch.Generator(device="cuda")
        generator.manual_seed(int.from_bytes(os.urandom(8), "little") % (2**63 - 1))

        steps = 1 if prompt == "warmup" else int(num_steps)
        ref_images = decode_ref_images(ref_b64) if ref_b64 else None

        kwargs = dict(
            prompt=prompt if prompt != "warmup" else "a simple gray square",
            height=height,
            width=width,
            num_inference_steps=steps,
            generator=generator,
            output="images",
        )
        if ref_images:
            kwargs["image"] = ref_images

        with torch.inference_mode():
            out = self.pipe(**kwargs)
            if isinstance(out, dict):
                picture = out["images"][0]
            elif isinstance(out, (list, tuple)):
                picture = out[0]
            else:
                picture = out

        if prompt != "warmup":
            try:
                import numpy as np
                from PIL import Image as PILImage

                arr = np.asarray(picture.convert("RGB"), dtype=np.float32)
                grain = np.random.default_rng().normal(0.0, 3.2, arr.shape).astype(np.float32)
                arr = np.clip(arr + grain, 0, 255).astype(np.uint8)
                picture = PILImage.fromarray(arr, mode="RGB")
            except Exception:
                pass

        buffer = io.BytesIO()
        picture.save(buffer, format="PNG", compress_level=1)
        return buffer.getvalue()

    @modal.method()
    def generate(
        self,
        job_id: str,
        prompt: str,
        width: int,
        height: int,
        ref_b64: Optional[List[str]] = None,
        num_steps: int = NUM_INFERENCE_STEPS,
    ) -> None:
        t0 = time.perf_counter()
        try:
            if int(num_steps) not in (FREE_STEPS, NUM_INFERENCE_STEPS):
                num_steps = NUM_INFERENCE_STEPS
            png_bytes = self._png(prompt, width, height, ref_b64, num_steps)
            t_gen = time.perf_counter() - t0
            store[job_id] = {
                "ok": True,
                "png": base64.b64encode(png_bytes).decode("ascii"),
                "created_at": time.time(),
            }
            t_total = time.perf_counter() - t0
            n_ref = len(ref_b64) if ref_b64 else 0
            print(
                f"[job {job_id[:8]}] generate={t_gen:.2f}s  total={t_total:.2f}s  "
                f"size={width}x{height}  refs={n_ref}  steps={num_steps}"
            )
        except Exception as e:
            store[job_id] = {"ok": False, "created_at": time.time()}
            print(f"[job {job_id[:8]}] FAILED after {time.perf_counter()-t0:.2f}s: {e}")
        finally:
            stats["pending"] = max(0, pending_count() - 1)

    @modal.method()
    def render(
        self,
        prompt: str,
        width: int,
        height: int,
        ref_b64: Optional[List[str]] = None,
    ) -> bytes:
        return self._png(prompt, width, height, ref_b64, NUM_INFERENCE_STEPS)


# Paid quality. Klein Base bf16 at 1024 needs a 40GB+ GPU.
@app.cls(
    image=image,
    gpu=["L40S", "A100-40GB", "A100-80GB"],
    volumes={"/cache": weights},
    timeout=900,
    startup_timeout=900,
    scaledown_window=2,
    max_containers=1,
    secrets=[hf_secret],
)
@modal.concurrent(max_inputs=1)
class Flux3Klein(_KleinBody):
    pass


# Free ads on T4 with SDXL-Turbo.
# enable_memory_snapshot: first cold start loads weights from the Modal volume once,
# builds a memory snapshot, then later starts restore from that snapshot (no HF, no re-read).
@app.cls(
    image=image,
    gpu="T4",
    volumes={"/cache": weights},
    timeout=180,
    startup_timeout=600,
    scaledown_window=2,
    max_containers=1,
    secrets=[hf_secret],
    enable_memory_snapshot=True,
)
@modal.concurrent(max_inputs=1)
class SdTurboFree:
    @modal.enter(snap=True)
    def load(self) -> None:
        if not Path(SD_TURBO_MARKER).exists():
            raise RuntimeError(
                "SDXL-Turbo weights missing on the volume. "
                "Run once: modal run modal_app.py::cache_weights"
            )

        import os as _os

        import torch
        from diffusers import AutoPipelineForImage2Image, AutoPipelineForText2Image
        from diffusers.utils import logging as dlog

        # Offline only: never contact Hugging Face from this container.
        _os.environ["HF_HUB_OFFLINE"] = "1"
        _os.environ["TRANSFORMERS_OFFLINE"] = "1"
        _os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
        _os.environ["HF_DATASETS_OFFLINE"] = "1"
        dlog.disable_progress_bar()

        torch.backends.cuda.matmul.allow_tf32 = True
        print(f"[snapshot] loading SDXL-Turbo from volume {SD_TURBO_DIR} (offline)")
        try:
            pipe = AutoPipelineForText2Image.from_pretrained(
                SD_TURBO_DIR,
                torch_dtype=torch.float16,
                variant="fp16",
                local_files_only=True,
            )
        except Exception as e:
            print(f"[snapshot] fp16 variant failed ({e}); loading default weights offline")
            pipe = AutoPipelineForText2Image.from_pretrained(
                SD_TURBO_DIR,
                torch_dtype=torch.float16,
                local_files_only=True,
            )
        try:
            pipe.set_progress_bar_config(disable=True)
        except Exception:
            pass
        self.pipe = pipe
        self.i2i = AutoPipelineForImage2Image.from_pipe(pipe)
        print("[snapshot] SDXL-Turbo is in memory. Later starts restore this snapshot.")

    @modal.enter(snap=False)
    def to_gpu(self) -> None:
        """Runs after snapshot restore when a GPU is attached.

        During the *first* snapshot build Modal may call this without a GPU.
        In that case we skip; generate() will move the pipe when CUDA is ready.
        """
        import torch

        if not torch.cuda.is_available():
            print("[load] no GPU in this phase (snapshot build) — defer .to(cuda)")
            return
        torch.backends.cudnn.benchmark = True
        self.pipe.to("cuda")
        self.i2i.to("cuda")
        print("[load] SDXL-Turbo on T4 from memory snapshot")

    def _ensure_cuda(self) -> None:
        import torch

        if not torch.cuda.is_available():
            raise RuntimeError("No CUDA GPU available for SdTurboFree")
        # Move once if still on CPU after a snapshot restore that skipped to_gpu.
        try:
            p = next(self.pipe.unet.parameters())
            on_cuda = p.device.type == "cuda"
        except Exception:
            on_cuda = False
        if not on_cuda:
            self.pipe.to("cuda")
            self.i2i.to("cuda")
            print("[load] moved SDXL-Turbo to CUDA in generate()")

    @modal.method()
    def generate(
        self,
        job_id: str,
        prompt: str,
        width: int,
        height: int,
        ref_b64: Optional[List[str]] = None,
        num_steps: int = 4,
    ) -> None:
        import torch

        t0 = time.perf_counter()
        try:
            self._ensure_cuda()
            # SDXL-Turbo is trained around 512; keep sizes modest for T4 cost/VRAM.
            width = max(512, min(768, int(width) // 64 * 64))
            height = max(512, min(768, int(height) // 64 * 64))
            # Prefer square when both sides were small free sizes
            if width * height > 512 * 768:
                width, height = 512, 512

            generator = torch.Generator(device="cuda")
            generator.manual_seed(int.from_bytes(os.urandom(8), "little") % (2**63 - 1))
            refs = decode_ref_images(ref_b64) if ref_b64 else None
            steps = max(1, min(4, int(num_steps or 4)))

            with torch.inference_mode():
                if refs:
                    # High strength so the prompt (demon, swords, fight) can rewrite the photo.
                    # Face identity is only a soft hint with turbo img2img.
                    ref = refs[0].convert("RGB").resize((width, height))
                    out = self.i2i(
                        prompt=prompt,
                        image=ref,
                        strength=0.92,
                        num_inference_steps=steps,
                        guidance_scale=0.0,
                        generator=generator,
                    )
                else:
                    out = self.pipe(
                        prompt=prompt,
                        num_inference_steps=steps,
                        guidance_scale=0.0,
                        width=width,
                        height=height,
                        generator=generator,
                    )
                picture = out.images[0]
            buffer = io.BytesIO()
            picture.save(buffer, format="PNG", compress_level=1)
            store[job_id] = {
                "ok": True,
                "png": base64.b64encode(buffer.getvalue()).decode("ascii"),
                "created_at": time.time(),
            }
            print(
                f"[job {job_id[:8]}] sdxl-turbo {time.perf_counter()-t0:.2f}s  "
                f"{width}x{height}  refs={1 if refs else 0}  steps={steps}  gpu=T4"
            )
        except Exception as e:
            store[job_id] = {"ok": False, "created_at": time.time()}
            print(f"[job {job_id[:8]}] TURBO FAILED after {time.perf_counter()-t0:.2f}s: {e}")
        finally:
            stats["pending"] = max(0, pending_count() - 1)


@app.function(image=image, scaledown_window=2, max_containers=8)
@modal.fastapi_endpoint(method="POST", label="submit", requires_proxy_auth=True, docs=False)
def submit(body: dict):
    from fastapi.responses import JSONResponse

    if not isinstance(body, dict):
        return JSONResponse({"error": "Invalid body"}, status_code=400)

    prompt = normalize_prompt(str(body.get("prompt", "")))
    style = str(body.get("style") or "none")
    ratio = str(body.get("ratio") or "1:1")
    raw_images = body.get("images")

    if not prompt or len(prompt) > 500:
        return JSONResponse({"error": "Prompt must be 1 to 500 characters"}, status_code=400)
    if style not in STYLES or ratio not in SIZES:
        return JSONResponse({"error": "Style or ratio is not supported"}, status_code=400)

    try:
        num_steps = int(body.get("steps", NUM_INFERENCE_STEPS))
    except (TypeError, ValueError):
        num_steps = 0
    if num_steps not in (FREE_STEPS, NUM_INFERENCE_STEPS):
        return JSONResponse({"error": "Steps must be 4 or 50"}, status_code=400)

    if pending_count() >= MAX_PENDING:
        return JSONResponse({"error": "Too many pending jobs. Try again shortly."}, status_code=429)

    # 4 steps = ad image on T4 (SDXL-Turbo). 50 steps = Flux on a big GPU.
    cheap = num_steps == FREE_STEPS
    width, height = (FREE_SIZES if cheap else SIZES)[ratio]

    ref_b64 = None
    if isinstance(raw_images, list) and raw_images:
        cleaned = [str(x) for x in raw_images[:MAX_REF_IMAGES] if isinstance(x, str) and x.strip()]
        if cleaned:
            ref_b64 = cleaned

    job_id = str(uuid.uuid4())
    stats["pending"] = pending_count() + 1

    if cheap:
        short = turbo_prompt(prompt, style, bool(ref_b64))
        SdTurboFree().generate.spawn(job_id, short, width, height, ref_b64[:1] if ref_b64 else None, 4)
    else:
        final_prompt = caption_with_refs(prompt, len(ref_b64) if ref_b64 else 0, STYLES[style])
        Flux3Klein().generate.spawn(job_id, final_prompt, width, height, ref_b64, num_steps)

    return JSONResponse({"job_id": job_id})


@app.function(image=image, scaledown_window=2, max_containers=8)
@modal.fastapi_endpoint(method="GET", label="result", requires_proxy_auth=True, docs=False)
def result(job_id: str = ""):
    """Return the PNG for a finished job.

    IMPORTANT: Do NOT delete the entry on first successful read.
    The Vercel proxy may fail after receiving the bytes (Supabase upload
    timeout, network blip, etc.). Keeping the result lets the next poll
    succeed instead of returning 204 forever and leaving a blank UI.
    Entries are small in number for this app; old ones can be pruned later.
    """
    from fastapi.responses import JSONResponse, Response

    if not job_id or len(job_id) < 8:
        return JSONResponse({"error": "Bad job id"}, status_code=400)

    try:
        entry = store[job_id]
    except KeyError:
        return Response(status_code=204)

    if not entry.get("ok"):
        return JSONResponse({"error": "Generation failed"}, status_code=500)

    png_b64 = entry.get("png")
    if not png_b64:
        return JSONResponse({"error": "No image data"}, status_code=500)

    try:
        png_bytes = base64.b64decode(png_b64)
    except Exception:
        return JSONResponse({"error": "Corrupt image data"}, status_code=500)

    # Intentionally keep the entry so retries can still fetch the image.
    return Response(content=png_bytes, media_type="image/png")
