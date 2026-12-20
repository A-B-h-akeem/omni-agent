"""Prompt-image agreement (CLIP score) for Omni Agent's engine scorecard.

Input JSON (file path argument): {"items": [{"image": "a.png", "prompt": "..."}], "distractors": ["..."]}
Output (stdout, prefixed OMNI_EVAL): per item
  clip  - 100 x cosine(image, prompt) (typical: <20 unrelated, 25-30 fair, >30 strong)
  rank  - 1 if the image matches its own prompt better than every other prompt in the batch
"""
import json
import sys


def main():
    import torch
    from PIL import Image
    from transformers import CLIPModel, CLIPProcessor

    spec = json.load(open(sys.argv[1], encoding="utf-8"))
    items = spec["items"]
    name = spec.get("model", "openai/clip-vit-base-patch32")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model = CLIPModel.from_pretrained(name).to(device).eval()
    proc = CLIPProcessor.from_pretrained(name)
    prompts = [it["prompt"] for it in items] + list(spec.get("distractors", []))
    images = [Image.open(it["image"]).convert("RGB") for it in items]
    with torch.no_grad():
        # The full forward pass returns projected embeddings in every transformers version
        # (get_text_features changed its return type in transformers 5).
        inputs = proc(text=prompts, images=images, return_tensors="pt", padding=True, truncation=True).to(device)
        res = model(**inputs)
        te = torch.nn.functional.normalize(res.text_embeds, dim=-1)
        ie = torch.nn.functional.normalize(res.image_embeds, dim=-1)
    sims = (ie @ te.T) * 100
    out = []
    for i in range(len(items)):
        row = sims[i]
        out.append({"clip": round(float(row[i]), 2), "rank": 1 if int(torch.argmax(row)) == i else 0})
    print("OMNI_EVAL " + json.dumps(out), flush=True)


if __name__ == "__main__":
    main()
