"""Omni Agent local image->3D engine server (TripoSR, MIT licence).

  POST /generate   multipart field "image" (PNG/JPEG) [+ "resolution", default 256]  -> model/gltf-binary (.glb)
  GET  /health

Use it from Omni Agent with an "http" engine:
  {"kind": "http", "capabilities": ["image-to-3d"], "local": true,
   "request": {"url": "http://127.0.0.1:8031/generate", "bodyType": "multipart", "body": {"image": "@image"}},
   "response": {"type": "binary", "ext": "glb"}}

Portability: TripoSR's torchmcubes needs a CUDA compiler and rembg needs Python 3.12+, so this server
uses scikit-image marching cubes, and removes backgrounds with BiRefNet_lite (MIT) — falling back to a
plain-background remover; images with an alpha channel use it directly.

Usage:  python triposr_server.py --triposr DIR [--port 8031]
"""
import argparse
import io
import json
import sys
import threading
import types
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from PIL import Image, ImageFilter

ARGS = None
_lock = threading.Lock()
_model = None
_seg = None
# BiRefNet_lite (MIT) for background removal; pinned to a reviewed revision of its remote code.
BIREFNET = ("ZhengPeng7/BiRefNet_lite", "aa62cd87eafb9cc43056d08ef3615a14628b831d")


def object_mask(img: Image.Image):
    """Salient-object mask (0..1) from BiRefNet, or None if it is unavailable."""
    global _seg
    try:
        import torch
        from torchvision import transforms

        if _seg is None:
            from transformers import AutoModelForImageSegmentation

            dev = "cuda" if torch.cuda.is_available() else "cpu"
            m = AutoModelForImageSegmentation.from_pretrained(BIREFNET[0], revision=BIREFNET[1], trust_remote_code=True)
            _seg = m.to(dev).eval()
        dev = next(_seg.parameters()).device
        tf = transforms.Compose([transforms.Resize((1024, 1024)), transforms.ToTensor(), transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225])])
        with torch.no_grad():
            pred = _seg(tf(img.convert("RGB")).unsqueeze(0).to(dev))[-1].sigmoid()[0, 0].float().cpu().numpy()
        return np.asarray(Image.fromarray((pred * 255).astype(np.uint8)).resize(img.size, Image.BILINEAR)).astype(np.float32) / 255.0
    except Exception as e:  # noqa: BLE001
        print("[3d] segmentation unavailable, using plain-background remover:", e, flush=True)
        return None


def _install_marching_cubes_shim():
    """Provide torchmcubes.marching_cubes using scikit-image (same output convention)."""
    import torch
    from skimage import measure

    def marching_cubes(volume, threshold):
        vol = volume.detach().float().cpu().numpy()
        verts, faces, _n, _v = measure.marching_cubes(vol, level=threshold)
        # torchmcubes returns vertices in reversed axis order (TripoSR flips them back).
        verts = np.ascontiguousarray(verts[:, ::-1])
        faces = np.ascontiguousarray(faces[:, ::-1])  # keep outward-facing winding after the axis flip
        return torch.from_numpy(verts).to(volume.device), torch.from_numpy(faces.astype(np.int64)).to(volume.device)

    mod = types.ModuleType("torchmcubes")
    mod.marching_cubes = marching_cubes
    sys.modules["torchmcubes"] = mod
    # tsr.utils imports rembg at load time; this server removes backgrounds itself (foreground()).
    try:
        import rembg  # noqa: F401
    except ImportError:
        sys.modules["rembg"] = types.ModuleType("rembg")


def model():
    global _model
    if _model is None:
        import torch

        sys.path.insert(0, ARGS.triposr)
        _install_marching_cubes_shim()
        from tsr.system import TSR

        m = TSR.from_pretrained("stabilityai/TripoSR", config_name="config.yaml", weight_name="model.ckpt")
        m.renderer.set_chunk_size(8192)
        m.to("cuda" if torch.cuda.is_available() else "cpu")
        _model = m
    return _model


def foreground(img: Image.Image) -> Image.Image:
    """Isolate the object: use alpha if present, else remove a plain background (colour of the borders)."""
    img = img.convert("RGBA")
    rgba = np.asarray(img).astype(np.float32)
    seg = None if rgba[..., 3].min() < 250 or ARGS.segmenter == "simple" else object_mask(img)
    if rgba[..., 3].min() < 250:
        alpha = rgba[..., 3] / 255.0
    elif seg is not None:
        alpha = seg
    else:
        rgb = rgba[..., :3]
        border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
        bg = np.median(border, axis=0)
        dist = np.linalg.norm(rgb - bg, axis=-1)
        mask = Image.fromarray(((dist > 28) * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(5)).filter(ImageFilter.MaxFilter(3))
        alpha = np.asarray(mask).astype(np.float32) / 255.0
    ys, xs = np.nonzero(alpha > 0.5)
    if len(xs) < 50:
        raise ValueError("could not find an object in the image (use a single object on a plain background)")
    # Crop to the object, pad to a square with 15% margin (TripoSR's resize_foreground(0.85)).
    x0, x1, y0, y1 = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1
    rgb = rgba[..., :3] / 255.0
    comp = rgb * alpha[..., None] + 0.5 * (1 - alpha[..., None])  # grey background, as TripoSR expects
    crop = comp[y0:y1, x0:x1]
    side = int(max(crop.shape[:2]) / 0.85)
    canvas = np.full((side, side, 3), 0.5, dtype=np.float32)
    oy, ox = (side - crop.shape[0]) // 2, (side - crop.shape[1]) // 2
    canvas[oy:oy + crop.shape[0], ox:ox + crop.shape[1]] = crop
    return Image.fromarray((canvas * 255).astype(np.uint8)).resize((512, 512), Image.LANCZOS)


def generate(image_bytes: bytes, resolution: int) -> bytes:
    import torch

    img = foreground(Image.open(io.BytesIO(image_bytes)))
    with _lock, torch.no_grad():
        m = model()
        codes = m([img], device=next(m.parameters()).device)
        mesh = m.extract_mesh(codes, True, resolution=resolution)[0]
    buf = io.BytesIO()
    mesh.export(buf, file_type="glb")
    return buf.getvalue()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print("[3d]", fmt % args, flush=True)

    def send(self, code, body, ctype="application/json"):
        if isinstance(body, dict):
            body = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/health"):
            return self.send(200, {"ok": True, "loaded": _model is not None})
        self.send(404, {"error": "not found"})

    def do_POST(self):
        if not self.path.startswith("/generate"):
            return self.send(404, {"error": "not found"})
        try:
            raw = self.rfile.read(int(self.headers.get("content-length") or 0))
            ctype = self.headers.get("content-type", "")
            image, resolution = raw, 256
            if ctype.startswith("multipart/"):
                msg = BytesParser(policy=email_policy).parsebytes(b"content-type: " + ctype.encode() + b"\r\n\r\n" + raw)
                image = None
                for part in msg.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    if name == "image":
                        image = part.get_payload(decode=True)
                    elif name == "resolution":
                        resolution = int(part.get_content().strip())
                if image is None:
                    return self.send(400, {"error": {"message": "multipart field 'image' is required"}})
            self.send(200, generate(image, max(64, min(384, resolution))), "model/gltf-binary")
        except Exception as e:  # noqa: BLE001
            self.send(500, {"error": {"message": f"{type(e).__name__}: {e}"}})


def main():
    global ARGS
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=8031)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--triposr", required=True, help="path to a TripoSR source checkout")
    p.add_argument("--segmenter", choices=["birefnet", "simple"], default="birefnet")
    ARGS = p.parse_args()
    print(f"Omni 3D server on http://{ARGS.host}:{ARGS.port}", flush=True)
    ThreadingHTTPServer((ARGS.host, ARGS.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
