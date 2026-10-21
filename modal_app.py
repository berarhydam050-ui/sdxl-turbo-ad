import base64
import io
import json
import os
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

import modal

APP_NAME = "sdxl-turbo"
VOLUME_NAME = "sdxl-turbo-weights"
WEIGHTS_DIR = "/cache/sdxl-turbo"
READY_MARKER = "/cache/sdxl-turbo/.complete"
MODEL_ID = "stabilityai/sdxl-turbo"

# Cost guards – almost no users, so keep everything cheap and safe
MAX_PENDING = 40          # private queue (Telegram etc.)
MCP_MAX = 1               # only 1 concurrent MCP call (GPU is single)
WAKE_MAX = 4              # one GPU wake-up may draw at most 4 pictures
DAILY_MAX = 40            # hard daily stop across the whole app (UTC day)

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
SUPPORTED_MCP = {"2024-11-05", "2025-03-26", "2025-06-18"}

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


def today_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def daily_count() -> int:
    """Return today's generation count. Resets automatically on a new UTC day."""
    try:
        if stats.get("daily_date") != today_utc():
            stats["daily_date"] = today_utc()
            stats["daily"] = 0
            return 0
        return int(stats["daily"])
    except (KeyError, TypeError, ValueError):
        stats["daily_date"] = today_utc()
        stats["daily"] = 0
        return 0


def bump_daily() -> None:
    count = daily_count()
    stats["daily"] = count + 1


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
            "Generate one image with SDXL Turbo from a text prompt. "
            "The first call after the GPU has been idle can take about a minute. "
            f"Hard limits: max {WAKE_MAX} images per GPU wake-up, max {DAILY_MAX} per day."
        ),
        "inputSchema": {
            "type": "object",
            "additionalProperties": False,
            "properties": {
                "prompt": {
                    "type": "string",
                    "description": "What to draw, 1 to 300 characters",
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
            },
            "required": ["prompt"],
        },
    }


def generate_for_mcp(arguments: dict) -> dict:
    prompt = normalize_prompt(str(arguments.get("prompt", "")))
    style = str(arguments.get("style") or "none")
    ratio = str(arguments.get("ratio") or "1:1")
    if not prompt or len(prompt) > 300:
        return {
            "content": [{"type": "text", "text": "Prompt must be 1 to 300 characters."}],
            "isError": True,
        }
    if style not in STYLES or ratio not in SIZES:
        return {
            "content": [{"type": "text", "text": "Style or ratio is not supported."}],
            "isError": True,
        }

    # Hard daily stop – protects the bill even if many strangers call the public MCP
    if daily_count() >= DAILY_MAX:
        return {
            "content": [{
                "type": "text",
                "text": f"Daily limit of {DAILY_MAX} images reached. Try again tomorrow (UTC).",
            }],
            "isError": True,
        }

    suffix = STYLES[style]
    final_prompt = normalize_prompt(prompt + ((" " + suffix) if suffix else ""))
    width, height = SIZES[ratio]

    if not mcp_begin():
        return {
            "content": [{"type": "text", "text": "The model is busy. Try again in a moment."}],
            "isError": True,
        }
    try:
        png = SDXLTurbo().render.remote(final_prompt, width, height)
        bump_daily()
    except Exception as exc:
        msg = str(exc)
        if "WAKE_LIMIT" in msg:
            return {
                "content": [{
                    "type": "text",
                    "text": f"This GPU wake-up already drew {WAKE_MAX} pictures. Wait ~10 s for it to shut down, then try again.",
                }],
                "isError": True,
            }
        return {
            "content": [{"type": "text", "text": f"Generation failed ({type(exc).__name__})."}],
            "isError": True,
        }
    finally:
        mcp_end()

    return {
        "content": [
            {"type": "text", "text": f"Generated a {width}x{height} image ({style})."},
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
                "serverInfo": {"name": "sdxl-turbo", "version": "1.1.0"},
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
    memory=6144,
    volumes={"/cache": weights},
    timeout=180,
    startup_timeout=900,
    # Keep GPU off as soon as possible
    scaledown_window=2,
    min_containers=0,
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
        self.images_this_wake = 0   # reset on every new container / snapshot restore

        # Warm up with the real sizes we serve so the snapshot
        # includes the CUDA graphs / kernels for all of them.
        for w, h in [(512, 512), (448, 768), (768, 448)]:
            self._png("warmup", w, h)

    @modal.enter(snap=False)
    def wake(self) -> None:
        import torch
        # Break the deterministic RNG that snapshot restore would otherwise keep
        torch.cuda.manual_seed_all(int.from_bytes(os.urandom(8), "little") % (2**63 - 1))
        # Fresh wake → allow another batch of up to WAKE_MAX images
        self.images_this_wake = 0

    def _png(self, prompt: str, width: int, height: int) -> bytes:
        import torch

        # Hard limit: one wake-up may draw at most WAKE_MAX real pictures
        # (warmup calls are ignored because they use the special prompt)
        if prompt != "warmup":
            if getattr(self, "images_this_wake", 0) >= WAKE_MAX:
                raise RuntimeError("WAKE_LIMIT")
            self.images_this_wake = getattr(self, "images_this_wake", 0) + 1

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
            # Also respect daily limit for private (Telegram) path
            if daily_count() >= DAILY_MAX:
                store[job_id] = {"ok": False}
                print(f"[job {job_id[:8]}] rejected – daily limit")
                return

            png_bytes = self._png(prompt, width, height)
            bump_daily()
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

    @modal.method()
    def render(self, prompt: str, width: int, height: int) -> bytes:
        return self._png(prompt, width, height)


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

    if daily_count() >= DAILY_MAX:
        raise HTTPException(status_code=429, detail=f"Daily limit of {DAILY_MAX} images reached")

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
    """Public MCP server for Grok. No proxy token. Submit and result stay private."""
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
                "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Authorization",
                "Access-Control-Max-Age": "600",
            },
        )

    @web.get("/")
    async def health():
        return {
            "ok": True,
            "mcp": "/mcp",
            "tool": "generate_image",
            "limits": {"wake_max": WAKE_MAX, "daily_max": DAILY_MAX},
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
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}},
                accept,
            )
        if isinstance(body, list):
            return reply(
                400,
                {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Batch not supported"}},
                accept,
            )
        status, payload = mcp_rpc(body)
        return reply(status, payload, accept)

    web.add_api_route("/mcp", handle, methods=["POST"])
    web.add_api_route("/", handle, methods=["POST"])
    return web
