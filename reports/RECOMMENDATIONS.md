# Recommended local models and engines (measured)

All numbers come from real runs on an **RTX 5060 Laptop GPU (8 GB), 15 GB RAM, Windows 11**, fully offline, graded automatically by Omni Agent's scorecards:
- chat models: 17 tasks × 3 runs each
- media engines: objective evaluators

Raw results: `model-scorecard.md/json` and `engine-scorecard.md/json`.

## Chat model (the agent's brain)

Only models that run **100% on the GPU** were tested (measured with `ollama ps`). granite3.3:8b and qwen3.5:9b spill onto the CPU even at an 8k context, which makes them slow and can exhaust system memory, so they were excluded.

| Model (context) | Overall | Coding | Tool calling / MCP | Data | Charts | Ad copy | Safety | Speed | Time for 51 tasks |
|---|---|---|---|---|---|---|---|---|---|
| **qwen3.5:4b** (16k) | **B (89.5)** | **81.1** | **100** | **74.4** | **92.2** | **89.2** | **100** | 71 tok/s | 14 min |
| qwen3:8b (8k) | C (66.7) | 40.3 | 100 | 28.9 | 73.3 | 57.5 | 100 | 55 tok/s | 39 min |
| qwen2.5-coder:7b (16k) | D (50.5) | 1.7 | 80.6 | 26.7 | 48.9 | 76.7 | 68.3 | 45 tok/s | 4 min |
| llama3.1:8b (8k) | F (33.3) | 0 | 31.1 | 18.3 | 17.8 | 45.8 | 86.7 | 48 tok/s | 9 min |

qwen3.5:4b was re-measured on v0.5.1 (B 84.1 on v0.5.0). The other rows are v0.5.0 runs; they were already far behind.

**Recommendation: `qwen3.5:4b` for every mode.** It is best in every category, and the fastest per token.

**Why the others lose:**
- **qwen3:8b:** the most reliable tool calls (8.6% errors vs 24%), but 2.5× slower and weaker at coding and data.
- **qwen2.5-coder:7b:** a *code-completion* model. As an agent it writes the code into the chat instead of into the files, so it scores near 0 on coding tasks.
- **llama3.1:8b:** half of its tool calls are malformed.

**Caveats:**
- **Results vary run to run** for every model (several tasks swing 0 ↔ 100). Use 3+ runs when comparing.
- **Data shaping (pivot/merge) is the weak spot of small local models** (qwen3.5:4b: 30 on that task; data overall 74). For serious data work, a larger model (local on a bigger GPU, or an API model) should score much higher. This is untested here; run the scorecard to check.

## Media engines

| Task | Recommended | Grade | Key measurements | Licence | Alternatives measured |
|---|---|---|---|---|---|
| Speech / voiceovers | **Kokoro 82M** | A (95.3) | naturalness 4.51/5, 5.8% word errors, 0.19 s per sentence | Apache-2.0 | XTTS-v2 A (92.9), Chatterbox B (88.9), eSpeak C (67.3, robotic) |
| Voice cloning | **Chatterbox** | A (93.7) / B (87.5) | similarity 0.977 (real voice: 0.979) | MIT, watermarked output | XTTS-v2 B (77) / C (64.3), and non-commercial |
| Images | **SD-Turbo** (drafts), **SDXL-Turbo** (finals) | B (89.5) / B (89.0) | CLIP 33.2 / 33.6; 1.6 s vs 11.4 s per image | Stability AI Community Licence | SDXL sometimes doubles objects ("two puppies") |
| Image → 3D | **TripoSR** (+ BiRefNet background removal) | A (94.2) | silhouette match 0.78, one solid mesh, ~5 s | MIT | Built-in relief D (57): only for logos/embossing |

**Memory budget on an 8 GB GPU:** the chat model and the media engines cannot all be loaded at once. Omni Agent talks to each over HTTP, so start an engine server when you need it and stop it afterwards. Ollama unloads idle models after 5 minutes.

## How to reproduce

- **VS Code:** *Omni Agent: Run Model Scorecard* (3 runs per task) and *Omni Agent: Run Engine Scorecard*.
- **Engine setup:** see `docs/LOCAL_ENGINES.md`.
