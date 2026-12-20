"""Objective speech metrics for Omni Agent's engine scorecard.

Input JSON (file path argument): {"items": [{"audio": "a.wav", "text": "expected words", "reference": "speaker.wav"?}],
                                  "whisper_model": "small"}
Output (stdout, one line prefixed with OMNI_EVAL): per item
  transcript, wer (0 = perfect), similarity (cosine 0..1 to the reference speaker, if given)

* Intelligibility: faster-whisper transcribes the audio; WER vs. the text that was requested.
* Voice similarity: WavLM speaker-verification embeddings (microsoft/wavlm-base-plus-sv);
  the model card's same-speaker threshold is ~0.86.
"""
import json
import re
import sys

import numpy as np
import soundfile as sf


def load_16k(path):
    import torch
    import torchaudio.functional as F

    data, rate = sf.read(path, dtype="float32", always_2d=True)
    mono = torch.from_numpy(data.mean(axis=1))
    return F.resample(mono, rate, 16000).numpy() if rate != 16000 else mono.numpy()


NUM = {"0": "zero", "1": "one", "2": "two", "3": "three", "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine", "10": "ten"}


def norm(text):
    t = text.lower().replace("&", " and ").replace("%", " percent")
    t = re.sub(r"[^a-z0-9' ]+", " ", t)
    return [NUM.get(w, w) for w in t.split()]


def wer(ref, hyp):
    r, h = norm(ref), norm(hyp)
    if not r:
        return 0.0 if not h else 1.0
    d = list(range(len(h) + 1))
    for i in range(1, len(r) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(h) + 1):
            cur = min(d[j] + 1, d[j - 1] + 1, prev + (r[i - 1] != h[j - 1]))
            prev, d[j] = d[j], cur
    return min(1.0, d[len(h)] / len(r))


def main():
    spec = json.load(open(sys.argv[1], encoding="utf-8"))
    items = spec["items"]
    out = [{} for _ in items]

    from faster_whisper import WhisperModel

    try:
        asr = WhisperModel(spec.get("whisper_model", "small"), device="cuda", compute_type="float16")
        asr.transcribe(np.zeros(16000, dtype=np.float32))
    except Exception:  # noqa: BLE001 - CUDA libs for CTranslate2 missing: CPU is fine for short clips
        asr = WhisperModel(spec.get("whisper_model", "small"), device="cpu", compute_type="int8")
    for i, it in enumerate(items):
        segs, _ = asr.transcribe(load_16k(it["audio"]), language=it.get("language", "en"), beam_size=5, vad_filter=False)
        hyp = " ".join(s.text.strip() for s in segs).strip()
        out[i]["transcript"] = hyp
        out[i]["wer"] = round(wer(it.get("text", ""), hyp), 4)

    # Naturalness: UTMOS22 predicts the mean opinion score listeners would give (1 = bad, 5 = excellent).
    # Robotic speech can be perfectly intelligible yet unnatural, so this is measured separately.
    if spec.get("mos", True):
        import torch
        from huggingface_hub import hf_hub_download

        dev = "cuda" if torch.cuda.is_available() else "cpu"
        utmos = torch.jit.load(hf_hub_download("balacoon/utmos", "utmos.jit"), map_location=dev).eval()
        for i, it in enumerate(items):
            if not it.get("text"):
                continue  # baseline clips in the cloning test only need similarity
            pcm = (np.clip(load_16k(it["audio"]), -1, 1) * 32767).astype(np.int16)
            with torch.no_grad():
                out[i]["mos"] = round(float(utmos(torch.from_numpy(pcm).unsqueeze(0).to(dev)).item()), 3)

    if any(it.get("reference") for it in items):
        import torch
        from transformers import AutoFeatureExtractor, WavLMForXVector

        fe = AutoFeatureExtractor.from_pretrained("microsoft/wavlm-base-plus-sv")
        model = WavLMForXVector.from_pretrained("microsoft/wavlm-base-plus-sv").eval()

        def embed(path):
            x = fe(load_16k(path), sampling_rate=16000, return_tensors="pt")
            with torch.no_grad():
                e = model(**x).embeddings
            return torch.nn.functional.normalize(e, dim=-1)[0]

        cache = {}
        for i, it in enumerate(items):
            if it.get("reference"):
                ref = cache.setdefault(it["reference"], embed(it["reference"]))
                out[i]["similarity"] = round(float(torch.dot(ref, embed(it["audio"]))), 4)

    print("OMNI_EVAL " + json.dumps(out), flush=True)


if __name__ == "__main__":
    main()
