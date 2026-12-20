# Local media engines (offline speech, voice cloning, images, 3D)

Omni Agent ships small Python servers in `resources/engines/` that wrap well-known open models behind the protocols Omni Agent already speaks. Add each one with *Omni Agent: Add Media Engine* → "Omni local …".

Tested on Windows 11 with an RTX 5060 Laptop GPU (8 GB), Python 3.11 and PyTorch 2.11 + CUDA 12.8. Each engine uses its own virtual environment. `--system-site-packages` reuses your existing CUDA PyTorch instead of downloading a second copy.

```bash
mkdir omni-engines && cd omni-engines
printf 'torch==2.11.0\ntorchaudio==2.11.0\ntorchvision==0.26.0\n' > constraints.txt   # never replace your CUDA torch
```

## Speech + voice cloning (`voice_server.py`)

```bash
python -m venv --system-site-packages venv-voice
venv-voice/Scripts/python -m pip install "setuptools<70" wheel
venv-voice/Scripts/python -m pip install --no-build-isolation docopt==0.6.2   # old sdist; builds as "unknown" with new setuptools
venv-voice/Scripts/python -m pip install -c constraints.txt coqui-tts==0.28.0 kokoro==0.9.4 faster-whisper==1.2.1
venv-voice/Scripts/python resources/engines/voice_server.py --port 8020                 # Kokoro speech + XTTS-v2 cloning
```

Chatterbox, the recommended cloner:

```bash
python -m venv --system-site-packages venv-chatterbox
venv-chatterbox/Scripts/python -m pip install --no-deps chatterbox-tts==0.1.7            # its torch==2.6 pin has no RTX 50-series support
venv-chatterbox/Scripts/python -m pip install -c constraints.txt librosa==0.11.0 s3tokenizer resemble-perth conformer==0.3.2 pyloudnorm omegaconf diffusers==0.43.0
venv-chatterbox/Scripts/python resources/engines/voice_server.py --port 8021 --clone-backend chatterbox
```

- Kokoro needs eSpeak NG for some words (installed with eSpeak, or `winget install eSpeak-NG.eSpeak-NG`).
- coqui-tts requires `torchcodec`/FFmpeg on PyTorch ≥ 2.9 only to read the reference WAV. If torchcodec is missing, the server reads audio with soundfile instead.

## Images (`image_server.py`)

```bash
python -m venv --system-site-packages venv-image
venv-image/Scripts/python -m pip install -c constraints.txt diffusers==0.43.0 accelerate==1.16.0
venv-image/Scripts/python resources/engines/image_server.py --port 7861   # models: stabilityai/sd-turbo (default), stabilityai/sdxl-turbo
```

## Image → 3D (`triposr_server.py`)

```bash
# TripoSR source: only the tsr/ package is needed (github.com/VAST-AI-Research/TripoSR)
python -m venv --system-site-packages venv-3d
venv-3d/Scripts/python -m pip install -c constraints.txt omegaconf==2.3.0 einops trimesh==5.2.2 scikit-image==0.26.0 imageio "transformers==4.46.3" timm==1.0.31 kornia==0.9.2
venv-3d/Scripts/python resources/engines/triposr_server.py --triposr path/to/TripoSR --port 8031
```

- **transformers 4.x is required.** transformers 5 renamed the ViT layers, and TripoSR's checkpoint no longer loads.
- **torchmcubes** needs a CUDA compiler to build, so the server uses scikit-image marching cubes instead.
- **rembg** needs Python 3.12+, so the server removes backgrounds with **BiRefNet_lite** (MIT, pinned revision). Without good background removal, TripoSR fuses the object with a slab of background (measured silhouette IoU: 0.70 vs 0.91).

## Quality evaluators (engine scorecard)

Set `omniAgent.evaluatorPython`, e.g. `{ "audio": ".../venv-voice/Scripts/python.exe", "image": ".../venv-image/Scripts/python.exe", "mesh": ".../venv-3d/Scripts/python.exe" }`.

| Evaluator | Measures | Model (licence) |
|---|---|---|
| `audio_eval.py` | intelligibility (word error rate) | faster-whisper small (MIT) |
|  | naturalness (predicted MOS 1–5) | UTMOS22 `balacoon/utmos` (MIT) |
|  | voice similarity | WavLM-base-plus-sv (MIT) |
| `image_eval.py` | prompt match, distinctiveness | CLIP ViT-B/32 (MIT) |
| `mesh_eval.py` | silhouette IoU vs input, coherence | BiRefNet_lite (MIT) + trimesh |

**Known blind spots:**
- CLIP does not check object *counts*. Two puppies for "a puppy" still scores well.
- Silhouette IoU does not judge the unseen back side of a 3D model.

## Licences — check before commercial use

| Engine | Licence | Commercial ad work |
|---|---|---|
| Kokoro 82M | Apache-2.0 | ✅ |
| Chatterbox | MIT (outputs carry an inaudible Perth watermark) | ✅ |
| XTTS-v2 | Coqui Public Model License | ❌ non-commercial |
| eSpeak NG | GPL-3.0 (used as a separate program) | ✅ (robotic voice) |
| SD-Turbo / SDXL-Turbo | Stability AI Community License | ✅ with conditions (e.g. under the revenue threshold); read the licence |
| TripoSR | MIT | ✅ |
