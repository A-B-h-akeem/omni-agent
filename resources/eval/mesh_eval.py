"""Shape fidelity of image->3D results for Omni Agent's engine scorecard.

Input JSON (file path argument): {"items": [{"model": "a.glb", "image": "input.png", "mask": "mask.png"?}]}
Output (stdout, prefixed OMNI_EVAL): per item
  iou        best silhouette overlap (0..1) between the mesh, seen from 6 axis-aligned directions,
             and the object in the input image. A mesh that does not look like the object scores low.
  coherence  share of the mesh surface in its largest connected piece (1 = one solid object;
             low = floating debris / background slabs).
  components number of separate pieces.
"""
import json
import sys

import numpy as np
from PIL import Image, ImageDraw

N = 128
BIREFNET = ("ZhengPeng7/BiRefNet_lite", "aa62cd87eafb9cc43056d08ef3615a14628b831d")  # MIT; pinned revision
_seg = None


def segment(path):
    """Object mask of the input image with BiRefNet (same segmenter the 3D server uses)."""
    global _seg
    import torch
    from torchvision import transforms

    if _seg is None:
        from transformers import AutoModelForImageSegmentation

        dev = "cuda" if torch.cuda.is_available() else "cpu"
        _seg = AutoModelForImageSegmentation.from_pretrained(BIREFNET[0], revision=BIREFNET[1], trust_remote_code=True).to(dev).eval()
    img = Image.open(path).convert("RGB")
    tf = transforms.Compose([transforms.Resize((1024, 1024)), transforms.ToTensor(), transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225])])
    with torch.no_grad():
        pred = _seg(tf(img).unsqueeze(0).to(next(_seg.parameters()).device))[-1].sigmoid()[0, 0].float().cpu().numpy()
    return np.asarray(Image.fromarray((pred * 255).astype(np.uint8)).resize(img.size, Image.BILINEAR)) > 127


def norm_mask(mask: np.ndarray) -> np.ndarray:
    """Crop a binary mask to its bounding box and fit it, centred, in an N x N square."""
    ys, xs = np.nonzero(mask)
    if len(xs) == 0:
        return np.zeros((N, N), bool)
    crop = mask[ys.min():ys.max() + 1, xs.min():xs.max() + 1]
    h, w = crop.shape
    s = (N - 4) / max(h, w)
    im = Image.fromarray((crop * 255).astype(np.uint8)).resize((max(1, round(w * s)), max(1, round(h * s))), Image.NEAREST)
    out = Image.new("L", (N, N), 0)
    out.paste(im, ((N - im.width) // 2, (N - im.height) // 2))
    return np.asarray(out) > 127


def silhouettes(mesh):
    v = np.asarray(mesh.vertices)
    f = np.asarray(mesh.faces)
    if len(f) > 40000:
        f = f[np.random.default_rng(0).choice(len(f), 40000, replace=False)]
    views = []
    for a, b in ((0, 1), (0, 2), (1, 2)):  # project along z, y, x
        p = v[:, [a, b]]
        lo, hi = p.min(0), p.max(0)
        scale = (N - 4) / max(float((hi - lo).max()), 1e-9)
        q = (p - lo) * scale
        off = (N - (hi - lo) * scale) / 2
        q = q + off
        img = Image.new("L", (N, N), 0)
        d = ImageDraw.Draw(img)
        for tri in f:
            pts = [(float(q[i, 0]), float(N - 1 - q[i, 1])) for i in tri]
            d.polygon(pts, fill=255)
        m = np.asarray(img) > 127
        for variant in (m, m[:, ::-1], m.T, m.T[:, ::-1], m[::-1], m.T[::-1]):
            views.append(norm_mask(variant))
    return views


def main():
    import trimesh

    spec = json.load(open(sys.argv[1], encoding="utf-8"))
    out = []
    for it in spec["items"]:
        mesh = trimesh.load(it["model"], force="mesh")
        if it.get("mask"):
            target = np.asarray(Image.open(it["mask"]).convert("L")) > 127
        elif spec.get("segment", True):
            target = segment(it["image"])
        else:
            rgba = np.asarray(Image.open(it["image"]).convert("RGBA")).astype(np.float32)
            rgb = rgba[..., :3]
            border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
            target = np.linalg.norm(rgb - np.median(border, 0), axis=-1) > 28
        t = norm_mask(target)
        best = 0.0
        for s in silhouettes(mesh):
            inter = np.logical_and(s, t).sum()
            union = np.logical_or(s, t).sum()
            best = max(best, inter / union if union else 0.0)
        parts = mesh.split(only_watertight=False)
        areas = sorted((p.area for p in parts), reverse=True) or [0.0]
        out.append({"iou": round(float(best), 4), "coherence": round(float(areas[0] / max(sum(areas), 1e-12)), 4), "components": len(parts)})
    print("OMNI_EVAL " + json.dumps(out), flush=True)


if __name__ == "__main__":
    main()
