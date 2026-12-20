"""Omni Agent local image engine server (Stable Diffusion via diffusers).

Speaks the OpenAI Images protocol, so Omni Agent uses it with kind "openai-images":
  POST /v1/images/generations {"model","prompt","size":"WxH","n":1} -> {"data":[{"b64_json":...}]}
  GET  /v1/models, /health

Turbo models (sd-turbo, sdxl-turbo) produce an image in 1-4 steps and fit an 8 GB GPU.
Check each model's licence before commercial use.

Usage:  python image_server.py [--port 7861] [--model stabilityai/sd-turbo]
"""
import argparse
import base64
import io
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ARGS = None
_lock = threading.Lock()
_pipes = {}

TURBO_STEPS = {"stabilityai/sd-turbo": 2, "stabilityai/sdxl-turbo": 4}


def pipe(model):
    if model not in _pipes:
        import torch
        from diffusers import AutoPipelineForText2Image

        dtype = torch.float16 if torch.cuda.is_available() else torch.float32
        p = AutoPipelineForText2Image.from_pretrained(model, torch_dtype=dtype, variant="fp16" if dtype == torch.float16 else None)
        if torch.cuda.is_available():
            p.enable_model_cpu_offload() if "xl" in model else p.to("cuda")
        p.set_progress_bar_config(disable=True)
        _pipes.clear()  # keep one model in VRAM
        _pipes[model] = p
    return _pipes[model]


def native_size(model, w, h):
    """Generate near the model's training resolution, keeping the aspect ratio, in multiples of 64."""
    base = 1024 if "xl" in model else 512
    scale = (base * base / (w * h)) ** 0.5
    return max(256, round(w * scale / 64) * 64), max(256, round(h * scale / 64) * 64)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print("[image]", fmt % args, flush=True)

    def send(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/v1/models"):
            return self.send(200, {"data": [{"id": m} for m in TURBO_STEPS]})
        if self.path.startswith("/health"):
            return self.send(200, {"ok": True, "loaded": list(_pipes)})
        self.send(404, {"error": {"message": "not found"}})

    def do_POST(self):
        if not self.path.startswith("/v1/images/generations"):
            return self.send(404, {"error": {"message": "not found"}})
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
            prompt = str(req.get("prompt", "")).strip()
            if not prompt:
                return self.send(400, {"error": {"message": "prompt is empty"}})
            model = req.get("model") if req.get("model") in TURBO_STEPS else ARGS.model
            w, h = (int(x) for x in str(req.get("size") or "512x512").lower().split("x"))
            gw, gh = native_size(model, w, h)
            steps = TURBO_STEPS.get(model, 25)
            with _lock:
                image = pipe(model)(prompt=prompt, num_inference_steps=steps, guidance_scale=0.0, width=gw, height=gh).images[0]
            buf = io.BytesIO()
            image.save(buf, format="PNG")
            self.send(200, {"data": [{"b64_json": base64.b64encode(buf.getvalue()).decode(), "revised_prompt": prompt}], "model": model, "size": f"{gw}x{gh}"})
        except Exception as e:  # noqa: BLE001
            self.send(500, {"error": {"message": f"{type(e).__name__}: {e}"}})


def main():
    global ARGS
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=7861)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--model", default="stabilityai/sd-turbo")
    ARGS = p.parse_args()
    print(f"Omni image server on http://{ARGS.host}:{ARGS.port} (default model {ARGS.model})", flush=True)
    ThreadingHTTPServer((ARGS.host, ARGS.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
