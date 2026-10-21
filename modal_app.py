import base64
import io
import json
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

# Cost guards
MAX_PENDING = 40
MCP_MAX = 1
WAKE_MAX = 3  # Base is slower/heavier; keep wake batch small
MAX_REF_IMAGES = 10  # FLUX 3 Klein supports up to 10 reference images

# Higher native res – model is strong at 1024
SIZES = {
    "1:1": (1024, 1024),
    "9:16": (768, 1344),
    "16:9": (1344, 768),
}

STYLES = {
    "none": "masterpiece, best quality, highly detailed, sharp focus, coherent anatomy",
    "photo": (
        "photorealistic, natural light, sharp detail, realistic anatomy, "
        "correct hands and fingers, masterpiece, 8k"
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
        "cinematic still, film grain, wide lighting, sharp focus, "
        "realistic proportions, masterpiece"
    ),
}

DEFAULT_NEGATIVE = (
    "deformed, extra limbs, extra arms, extra legs, extra fingers, missing fingers, "
    "fused fingers, bad hands, malformed hands, mutated hands, poorly drawn hands, "
    "floating limbs, disconnected limbs, mutated, disfigured, distorted face, bad face, "
    "blurry, low resolution, overlapping anatomy, cropped, out of frame, text, watermark, "
    "logo, jpeg artifacts, noise, oversaturated, ugly, duplicate"
)

SUPPORTED_MCP = {"2024-11-05", "2025-03-26", "2025-06-18"}

app = modal.App(APP_NAME)
weights = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)
store = modal.Dict.from_name("sdxl-results", create_if_missing=True)
stats = modal.Dict.from_name("sdxl-stats", create_if_missing=True)

# Hugging Face token for gated model access
hf_secret = modal.Secret.from_name("huggingface-secret")

# Latest diffusers (ModularPipeline + FLUX 3 support) + solid torch stack.
# torchvision is required by Qwen3VLVideoProcessor / the text-encoder processor.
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


def decode_ref_images(raw_list) -> Optional[List]:
    """Decode a list of base64 (or data-URL) strings into PIL Images.

    Returns None when there are no valid images. Caps at MAX_REF_IMAGES.
    """
    if not raw_list or not isinstance(raw_list, list):
        return None
    from PIL import Image

    out = []
    for item in raw_list[:MAX_REF_IMAGES]:
        if not isinstance(item, str) or not item.strip():
            continue
        b64 = item.strip()
        # Strip data URL prefix if present
        if "," in b64 and b64.lower().startswith("data:"):
            b64 = b64.split(",", 1)[1]
        try:
            data = base64.b64decode(b64)
            img = Image.open(io.BytesIO(data)).convert("RGB")
            # Model wants at least 256px on each side
            w, h = img.size
            if w < 256 or h < 256:
                scale = max(256 / w, 256 / h)
                img = img.resize((int(w * scale), int(h * scale)), Image.LANCZOS)
            out.append(img)
        except Exception:
            continue
    return out or None


def pending_count() -> int:
    try:
        return int(stats["pending"])
    except KeyError:
        return 0


def mcp_begin() -> bool:
    try:
        inflight = int(stats["mcp_inflight"])
    except (KeyError, TypeError, ValueError):
        inflight = 0
    if inflight >= MCP_MAX:
        return False
    stats["mcp_inflight"] = inflight + 1
    return True


def mcp_end() -> None:
    try:
        inflight = int(stats["mcp_inflight"])
    except (KeyError, TypeError, ValueError):
        inflight = 0
    stats["mcp_inflight"] = max(0, inflight - 1)


def mcp_tool_schema() -> dict:
    return {
        "name": "generate_image",
        "description": (
            "Generate one high-quality image with FLUX 3 Image Klein Base (50 steps). "
            "Optionally pass 1–10 reference images (base64) for Gemini-style multi-reference "
            "generation/editing. Refer to them in the prompt as <ref_image_0>, <ref_image_1>, … "
            "First call after idle can take 20–60 s while the GPU wakes. "
            f"Limit: max {WAKE_MAX} images per GPU wake-up."
        ),
        "inputSchema": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "prompt": {
                    "type": "string",
                    "description": (
                        "What to draw, 1 to 500 characters. When using references, describe the "
                        "final image and mention <ref_image_0>, <ref_image_1>, … in order."
                    ),
                },
                "style": {
                    "type": "string",
                    "enum": list(STYLES.keys()),
                    "description": "Optional look",
                },
                "ratio": {
                    "type": "string",
                    "enum": list(SIZES.keys()),
                    "description": "Frame shape",
                },
                "images": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": (
                        "Optional list of 1–10 reference images as base64 (or data-URL) strings. "
                        "Order matches <ref_image_0>, <ref_image_1>, … in the prompt."
                    ),
                    "maxItems": MAX_REF_IMAGES,
                },
            },
            "required": ["prompt"],
        },
    }


def generate_for_mcp(arguments: dict) -> dict:
    prompt = normalize_prompt(str(arguments.get("prompt", "")))
    style = str(arguments.get("style") or "none")
    ratio = str(arguments.get("ratio") or "1:1")
    raw_images = arguments.get("images")
    if not prompt or len(prompt) > 500:
        return {
            "content": [{"type": "text", "text": "Prompt must be 1 to 500 characters."}],
            "isError": True,
        }
    if style not in STYLES or ratio not in SIZES:
        return {
            "content": [{"type": "text", "text": "Style or ratio is not supported."}],
            "isError": True,
        }

    suffix = STYLES[style]
    final_prompt = normalize_prompt(prompt + ((" " + suffix) if suffix else ""))
    width, height = SIZES[ratio]
    # Pass raw base64 list through; GPU side will decode (keeps CPU function light)
    ref_b64 = None
    if isinstance(raw_images, list) and raw_images:
        ref_b64 = [str(x) for x in raw_images[:MAX_REF_IMAGES] if isinstance(x, str) and x.strip()]

    if not mcp_begin():
        return {
            "content": [{"type": "text", "text": "The model is busy. Try again in a moment."}],
            "isError": True,
        }
    try:
        png = Flux3Klein().render.remote(final_prompt, width, height, ref_b64)
    except Exception as exc:
        msg = str(exc)
        if "WAKE_LIMIT" in msg:
            return {
                "content": [{
                    "type": "text",
                    "text": (
                        f"This GPU wake-up already drew {WAKE_MAX} pictures. "
                        "Wait ~15 s for it to shut down, then try again."
                    ),
                }],
                "isError": True,
            }
        detail = str(exc).replace("\n", " ")[:180]
        return {
            "content": [{"type": "text", "text": f"Generation failed ({type(exc).__name__}: {detail})."}],
            "isError": True,
        }
    finally:
        mcp_end()

    n_ref = len(ref_b64) if ref_b64 else 0
    note = f" with {n_ref} reference(s)" if n_ref else ""
    return {
        "content": [
            {"type": "text", "text": f"Generated a {width}x{height} image ({style}){note}."},
            {
                "type": "image",
                "data": base64.b64encode(png).decode("ascii"),
                "mimeType": "image/png",
            },
        ],
        "isError": False,
    }


def mcp_rpc(body: dict):
    if not isinstance(body, dict) or not isinstance(body.get("method"), str):
        return 400, {
            "jsonrpc": "2.0",
            "id": None,
            "error": {"code": -32600, "message": "Invalid request"},
        }
    method = body["method"]
    params = body.get("params") if isinstance(body.get("params"), dict) else {}
    has_id = "id" in body and body["id"] is not None
    req_id = body.get("id")
    if method.startswith("notifications/"):
        return 202, None
    if not has_id:
        return 400, {
            "jsonrpc": "2.0",
            "id": None,
            "error": {"code": -32600, "message": "Invalid request"},
        }
    if method == "initialize":
        requested = params.get("protocolVersion")
        version = requested if requested in SUPPORTED_MCP else "2025-03-26"
        return 200, {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": version,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "sdxl-turbo", "version": "2.1.0"},
            },
        }
    if method == "ping":
        return 200, {"jsonrpc": "2.0", "id": req_id, "result": {}}
    if method == "tools/list":
        return 200, {"jsonrpc": "2.0", "id": req_id, "result": {"tools": [mcp_tool_schema()]}}
    if method == "tools/call":
        if params.get("name") != "generate_image" or not isinstance(params.get("arguments") or {}, dict):
            return 200, {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": "Unknown tool"},
            }
        arguments = params.get("arguments") or {}
        return 200, {"jsonrpc": "2.0", "id": req_id, "result": generate_for_mcp(arguments)}
    if method == "resources/list":
        return 200, {"jsonrpc": "2.0", "id": req_id, "result": {"resources": []}}
    if method == "prompts/list":
        return 200, {"jsonrpc": "2.0", "id": req_id, "result": {"prompts": []}}
    if method == "logging/setLevel":
        return 200, {"jsonrpc": "2.0", "id": req_id, "result": {}}
    return 200, {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": "Method not found: " + method},
    }


@app.function(
    image=image,
    volumes={"/cache": weights},
    secrets=[hf_secret],
    cpu=2.0,
    memory=16384,
    timeout=60 * 60,
    scaledown_window=2,
    min_containers=0,
    max_containers=1,
)
def cache_weights() -> str:
    """Download FLUX 3 Image Klein Base weights once onto the Modal Volume."""
    marker = Path(READY_MARKER)
    if marker.exists():
        return "cached"

    from huggingface_hub import snapshot_download, login

    # Authenticate with the HF token from the secret
    token = os.environ.get("HF_TOKEN")
    if token:
        login(token=token, add_to_git_credential=False)

    Path(WEIGHTS_DIR).mkdir(parents=True, exist_ok=True)
    # Skip quantized variants and anything we do not need for ModularPipeline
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
    marker.write_text("ok\n", encoding="utf-8")
    weights.commit()
    return "downloaded"


@app.cls(
    image=image,
    gpu="L40S",  # 48 GB – comfortable for Base BF16
    cpu=2.0,
    memory=16384,
    volumes={"/cache": weights},
    timeout=300,
    startup_timeout=1200,
    scaledown_window=5,
    min_containers=0,
    buffer_containers=0,
    max_containers=1,
    enable_memory_snapshot=True,
    experimental_options={"enable_gpu_snapshot": True},
)
@modal.concurrent(max_inputs=1)
class Flux3Klein:
    @modal.enter(snap=True)
    def load(self) -> None:
        """Load model into GPU and warm it so the snapshot is useful."""
        if not Path(READY_MARKER).exists():
            raise RuntimeError("Weights are not on the volume yet. Run cache_weights first.")

        import torch
        from diffusers import ModularPipeline

        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True

        # The 9B prompt upsampler lives in a separate repo and is NOT on this volume.
        # If its block stays in the pipeline, load_components builds a processor-less
        # upsampler and every call dies with:
        #   AttributeError: 'NoneType' object has no attribute 'apply_chat_template'
        #
        # Official recipe (diffusers docs):
        #   blocks = ModularPipeline.from_pretrained(...).blocks
        #   blocks.sub_blocks.pop("prompt_upsampler")
        #   pipe = blocks.init_pipeline(...)
        loaded = ModularPipeline.from_pretrained(WEIGHTS_DIR, local_files_only=True)
        blocks = loaded.blocks

        # Top-level pop (most common)
        if hasattr(blocks, "sub_blocks") and "prompt_upsampler" in blocks.sub_blocks:
            blocks.sub_blocks.pop("prompt_upsampler")
            print("[load] popped top-level prompt_upsampler")

        # Some Auto / nested layouts keep it under workflow sub-blocks
        if hasattr(blocks, "sub_blocks"):
            for name, sub in list(blocks.sub_blocks.items()):
                if hasattr(sub, "sub_blocks") and "prompt_upsampler" in getattr(sub, "sub_blocks", {}):
                    sub.sub_blocks.pop("prompt_upsampler")
                    print(f"[load] popped nested prompt_upsampler under {name}")

        remaining = list(getattr(blocks, "sub_blocks", {}).keys()) if hasattr(blocks, "sub_blocks") else []
        print(f"[load] remaining blocks: {remaining}")

        pipe = blocks.init_pipeline(WEIGHTS_DIR)
        pipe.load_components(
            dtype={"vae": torch.float32, "default": torch.bfloat16},
        )
        pipe.to("cuda")

        self.pipe = pipe
        self.images_this_wake = 0

        # One cheap pass so the snapshot includes the loaded weights.
        # Real requests still run the full 50 steps.
        self._png("warmup", 1024, 1024)

    @modal.enter(snap=False)
    def wake(self) -> None:
        import torch

        torch.cuda.manual_seed_all(int.from_bytes(os.urandom(8), "little") % (2**63 - 1))
        self.images_this_wake = 0

    def _png(
        self,
        prompt: str,
        width: int,
        height: int,
        ref_b64: Optional[List[str]] = None,
    ) -> bytes:
        import torch

        if prompt != "warmup":
            if getattr(self, "images_this_wake", 0) >= WAKE_MAX:
                raise RuntimeError("WAKE_LIMIT")
            self.images_this_wake = getattr(self, "images_this_wake", 0) + 1

        generator = torch.Generator(device="cuda")
        generator.manual_seed(int.from_bytes(os.urandom(8), "little") % (2**63 - 1))

        # Base checkpoint defaults: 50 steps, guidance 3.5 on the guider.
        steps = 1 if prompt == "warmup" else 50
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
            # ModularPipeline can return list or dict depending on version
            if isinstance(out, dict):
                picture = out["images"][0]
            elif isinstance(out, (list, tuple)):
                picture = out[0]
            else:
                picture = out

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
    ) -> None:
        t0 = time.perf_counter()
        try:
            png_bytes = self._png(prompt, width, height, ref_b64)
            t_gen = time.perf_counter() - t0
            store[job_id] = {
                "ok": True,
                "png": base64.b64encode(png_bytes).decode("ascii"),
            }
            t_total = time.perf_counter() - t0
            n_ref = len(ref_b64) if ref_b64 else 0
            print(
                f"[job {job_id[:8]}] generate={t_gen:.2f}s  total={t_total:.2f}s  "
                f"size={width}x{height}  refs={n_ref}"
            )
        except Exception as e:
            store[job_id] = {"ok": False}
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
        return self._png(prompt, width, height, ref_b64)


@app.function(image=image, cpu=0.125, memory=256, scaledown_window=2, max_containers=4)
@modal.fastapi_endpoint(method="POST", label="submit", requires_proxy_auth=True, docs=False)
def submit(body: dict):
    from fastapi import HTTPException

    prompt = normalize_prompt(str(body.get("prompt", "")))
    style = str(body.get("style") or "none")
    ratio = str(body.get("ratio") or "1:1")
    if not prompt or len(prompt) > 500:
        raise HTTPException(status_code=400, detail="Prompt must be 1 to 500 characters")
    if style not in STYLES or ratio not in SIZES:
        raise HTTPException(status_code=400, detail="Bad style or size")

    raw_images = body.get("images")
    ref_b64 = None
    if isinstance(raw_images, list) and raw_images:
        ref_b64 = [str(x) for x in raw_images[:MAX_REF_IMAGES] if isinstance(x, str) and x.strip()]

    suffix = STYLES[style]
    final_prompt = normalize_prompt(prompt + (" " + suffix if suffix else ""))
    width, height = SIZES[ratio]
    pending = pending_count()
    if pending >= MAX_PENDING:
        raise HTTPException(status_code=429, detail="Line is full")
    job_id = str(uuid.uuid4())
    stats["pending"] = pending + 1
    try:
        Flux3Klein().generate.spawn(job_id, final_prompt, width, height, ref_b64)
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


@app.function(
    image=image,
    cpu=0.25,
    memory=512,
    timeout=300,
    scaledown_window=2,
    max_containers=2,
)
@modal.asgi_app(label="sdxl-turbo-mcp", requires_proxy_auth=False)
def mcp():
    """Public MCP for Grok on the sdxl-turbo app. Model is FLUX 3 Klein. Submit and result stay private."""
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response

    web = FastAPI()
    cors = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version",
        "Cache-Control": "no-store",
    }

    def reply(status: int, payload, accept: str):
        if status == 202 or payload is None:
            return Response(status_code=202, headers=cors)
        wants_sse = "text/event-stream" in accept and "application/json" not in accept
        if wants_sse:
            data = json.dumps(payload, separators=(",", ":"))
            return Response(
                content=f"event: message\ndata: {data}\n\n",
                media_type="text/event-stream",
                headers=cors,
            )
        return JSONResponse(payload, status_code=status, headers=cors)

    @web.options("/{rest:path}")
    async def options(rest: str = ""):
        return Response(
            status_code=204,
            headers={
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
                "Access-Control-Allow-Headers": (
                    "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Authorization"
                ),
                "Access-Control-Max-Age": "600",
            },
        )

    @web.get("/")
    async def health():
        return {
            "ok": True,
            "mcp": "/mcp",
            "tool": "generate_image",
            "model": "FLUX 3 Image Klein Base",
            "features": ["text-to-image", "multi-reference (up to 10 images)"],
            "limits": {"wake_max": WAKE_MAX, "max_ref_images": MAX_REF_IMAGES},
        }

    @web.get("/mcp")
    async def mcp_get():
        return Response(
            status_code=405,
            headers={"Allow": "POST, DELETE, OPTIONS", "Access-Control-Allow-Origin": "*"},
        )

    @web.delete("/mcp")
    async def mcp_delete():
        return Response(status_code=200, headers={"Access-Control-Allow-Origin": "*"})

    async def handle(request: Request):
        accept = request.headers.get("accept", "")
        raw = await request.body()
        try:
            body = json.loads(raw.decode("utf-8") if raw else "")
        except Exception:
            return reply(
                400,
                {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": "Parse error"},
                },
                accept,
            )
        if isinstance(body, list):
            return reply(
                400,
                {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32600, "message": "Batch not supported"},
                },
                accept,
            )
        status, payload = mcp_rpc(body)
        return reply(status, payload, accept)

    @web.post("/mcp")
    async def mcp_post(request: Request):
        return await handle(request)

    @web.post("/")
    async def root_post(request: Request):
        return await handle(request)

    return web
