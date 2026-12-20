"""Omni Agent local voice engine server.

One process, two protocols Omni Agent already speaks:
  * XTTS-v2 voice cloning (kind "xtts"):   POST /upload_sample (multipart "wavFile")
                                           POST /tts_to_audio/  {"text","speaker_wav","language"} -> WAV
  * Kokoro speech (kind "openai-speech"):  POST /v1/audio/speech {"input","voice","speed"} -> WAV
  * GET /health

Cloning backend (--clone-backend): "xtts" (XTTS-v2, CPML non-commercial licence) or
"chatterbox" (Resemble AI Chatterbox, MIT licence; outputs carry an inaudible Perth watermark).

Models load on first use and stay on the GPU. Licences: XTTS-v2 weights are under the
Coqui Public Model License (non-commercial); Kokoro is Apache-2.0.

Usage:  python voice_server.py [--port 8020] [--speakers DIR]
"""
import argparse
import io
import json
import os
import re
import threading
from email.parser import BytesParser
from email.policy import default as email_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import soundfile as sf

os.environ.setdefault("COQUI_TOS_AGREED", "1")  # the user accepts the CPML by running this server

ARGS = None
_lock = threading.Lock()  # one GPU job at a time
_xtts = None
_chatterbox = None
_kokoro = {}


def device():
    import torch

    return "cuda" if torch.cuda.is_available() else "cpu"


def _audio_io_without_ffmpeg():
    """coqui-tts requires torchcodec (which needs FFmpeg DLLs) on PyTorch >= 2.9, but XTTS only
    uses it to read the reference WAV. If torchcodec is missing, satisfy the import check and read
    audio with soundfile instead (WAV/FLAC/OGG; no FFmpeg needed)."""
    import importlib.machinery
    import importlib.util
    import sys
    import types

    if importlib.util.find_spec("torchcodec") is not None:
        return
    import torch
    import torchaudio

    stub = types.ModuleType("torchcodec")
    stub.__spec__ = importlib.machinery.ModuleSpec("torchcodec", None)
    sys.modules["torchcodec"] = stub

    def load(path, *_args, **_kwargs):
        data, rate = sf.read(path, dtype="float32", always_2d=True)
        return torch.from_numpy(data.T.copy()), rate

    torchaudio.load = load


def xtts():
    global _xtts
    if _xtts is None:
        _audio_io_without_ffmpeg()
        from TTS.api import TTS

        _xtts = TTS("tts_models/multilingual/multi-dataset/xtts_v2").to(device())
    return _xtts


def chatterbox():
    global _chatterbox
    if _chatterbox is None:
        from chatterbox.tts import ChatterboxTTS

        _chatterbox = ChatterboxTTS.from_pretrained(device=device())
    return _chatterbox


def kokoro(lang_code):
    if lang_code not in _kokoro:
        from kokoro import KPipeline

        _kokoro[lang_code] = KPipeline(lang_code=lang_code, device=device())
    return _kokoro[lang_code]


def wav_bytes(samples, rate):
    buf = io.BytesIO()
    sf.write(buf, np.asarray(samples, dtype=np.float32), rate, format="WAV", subtype="PCM_16")
    return buf.getvalue()


def safe_name(name):
    return re.sub(r"[^\w.-]+", "_", name)[:80] or "speaker"


class Handler(BaseHTTPRequestHandler):
    server_version = "OmniVoice/1.0"

    def log_message(self, fmt, *args):
        print("[voice]", fmt % args, flush=True)

    def send(self, code, body, ctype="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        n = int(self.headers.get("content-length") or 0)
        return self.rfile.read(n) if n else b""

    def do_GET(self):
        if self.path.startswith("/health"):
            return self.send(200, {"ok": True, "device": device(), "clone_backend": ARGS.clone_backend, "kokoro_loaded": list(_kokoro)})
        if self.path.startswith("/speakers"):
            return self.send(200, sorted(f[:-4] for f in os.listdir(ARGS.speakers) if f.endswith(".wav")))
        self.send(404, {"error": "not found"})

    def do_POST(self):
        try:
            if self.path.startswith("/upload_sample"):
                return self.upload_sample()
            if self.path.startswith("/tts_to_audio"):
                return self.tts_to_audio()
            if self.path.startswith("/v1/audio/speech"):
                return self.speech()
            self.send(404, {"error": "not found"})
        except Exception as e:  # noqa: BLE001
            self.send(500, {"error": {"message": f"{type(e).__name__}: {e}"}})

    def upload_sample(self):
        ctype = self.headers.get("content-type", "")
        msg = BytesParser(policy=email_policy).parsebytes(b"content-type: " + ctype.encode() + b"\r\n\r\n" + self.body())
        for part in msg.iter_parts():
            if part.get_param("name", header="content-disposition") == "wavFile":
                fname = safe_name(os.path.basename(part.get_filename() or "speaker.wav"))
                if not fname.endswith(".wav"):
                    fname += ".wav"
                # Normalise to mono 24 kHz WAV so any input format/rate works.
                data, rate = sf.read(io.BytesIO(part.get_payload(decode=True)), dtype="float32", always_2d=True)
                sf.write(os.path.join(ARGS.speakers, fname), data.mean(axis=1), rate, subtype="PCM_16")
                return self.send(200, {"ok": True, "speaker": fname[:-4]})
        self.send(400, {"error": {"message": "multipart field 'wavFile' is required"}})

    def tts_to_audio(self):
        req = json.loads(self.body() or b"{}")
        text = str(req.get("text", "")).strip()
        if not text:
            return self.send(400, {"error": {"message": "text is empty"}})
        speaker = str(req.get("speaker_wav", ""))
        path = speaker if os.path.isabs(speaker) and os.path.exists(speaker) else os.path.join(ARGS.speakers, safe_name(speaker) + ".wav")
        if not os.path.exists(path):
            return self.send(404, {"error": {"message": f"unknown speaker '{speaker}' (upload a sample first)"}})
        with _lock:
            if ARGS.clone_backend == "chatterbox":
                m = chatterbox()
                wav = m.generate(text, audio_prompt_path=path).squeeze(0).cpu().numpy()
                rate = m.sr
            else:
                wav = xtts().tts(text=text, speaker_wav=path, language=str(req.get("language") or "en"))
                rate = 24000
        self.send(200, wav_bytes(wav, rate), "audio/wav")

    def speech(self):
        req = json.loads(self.body() or b"{}")
        text = str(req.get("input", "")).strip()
        if not text:
            return self.send(400, {"error": {"message": "input is empty"}})
        voice = str(req.get("voice") or "af_heart")
        lang = voice[0] if voice[:1] in "abefhijpz" else "a"  # Kokoro voice prefix = language
        chunks = []
        with _lock:
            for _gs, _ps, audio in kokoro(lang)(text, voice=voice, speed=float(req.get("speed") or 1.0)):
                chunks.append(np.asarray(audio, dtype=np.float32))
        if not chunks:
            return self.send(500, {"error": {"message": "Kokoro produced no audio"}})
        self.send(200, wav_bytes(np.concatenate(chunks), 24000), "audio/wav")


def main():
    global ARGS
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=8020)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--clone-backend", choices=["xtts", "chatterbox"], default="xtts")
    p.add_argument("--speakers", default=os.path.join(os.path.expanduser("~"), ".omni-agent", "speakers"))
    ARGS = p.parse_args()
    os.makedirs(ARGS.speakers, exist_ok=True)
    print(f"Omni voice server on http://{ARGS.host}:{ARGS.port} (device {device()})", flush=True)
    ThreadingHTTPServer((ARGS.host, ARGS.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
