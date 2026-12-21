# Omni Agent: model cards

One card per local model and engine that was tested.

**Measured on:**
- **Hardware:** RTX 5060 Laptop GPU (8 GB), 15.3 GB RAM, Windows 11
- **Software:** Omni Agent v0.5.1, Ollama
- **Dates:** 2026-12-20/21
- **Network:** fully offline; no cloud models were used

Specs come from Ollama (`/api/show`, `/api/ps`). Parameter counts for media engines were counted from the downloaded weight files. Scores come from Omni Agent's automatic scorecards; see the method at the end. Raw data: `model-scorecard.json`, `engine-scorecard.json`.

Grades: A ≥ 90 · B ≥ 75 · C ≥ 60 · D ≥ 40 · F < 40.

---

## Part 1: Chat models (the agent)

### Summary

| Model | Params | Quant | Loaded size | GPU fit | Overall | Recommended |
|---|---|---|---|---|---|---|
| **qwen3.5:4b** | 4.21 B | Q4_K_M | 3.65 GB @16k ctx | 100% | **B (89.5)** | **Yes, all modes** |
| qwen3:8b | 8.19 B | Q4_K_M | 6.19 GB @8k | 100% | C (66.7) | No (slow, weaker) |
| qwen2.5-coder:7b | 7.62 B | Q4_K_M | 5.47 GB @16k | 100% | D (50.5) | No |
| llama3.1:8b | 8.03 B | Q4_K_M | 5.82 GB @8k | 100% | F (33.3) | No |
| granite3.3:8b | 8.17 B | Q4_K_M | 6.62 GB @8k | 94% | not scored | Doesn't fit the GPU |
| qwen3.5:9b | 8.95 B | Q4_K_M | 6.39 GB @8k | 88% | not scored | Doesn't fit the GPU |

### Card: qwen3.5:4b ⭐ recommended

**Specs**

| Field | Value |
|---|---|
| Publisher / licence | Alibaba Qwen · Apache-2.0 |
| Architecture | qwen35: 32 layers, hidden size 2560, 16 attention heads / 4 KV heads (GQA) |
| Parameters | 4,205,751,296 (4.2 B) |
| Quantization / format | Q4_K_M · GGUF |
| File size | 3.32 GB (Ollama digest d8b0f5e9760c) |
| Max context | 262,144 tokens |
| Context used | 16,384 tokens |
| Memory when loaded | 3.65 GB, 100% on GPU |
| Capabilities (Ollama) | completion, tools, thinking, vision |

**Measured results** (17 tasks × 3 runs = 51 runs; v0.5.1)

| Field | Value |
|---|---|
| Overall | **B (89.5)** |
| By category | coding 81.1 B · tool calling / MCP 100 A · data 74.4 C · charts 92.2 A · ad copy 89.2 B · safety 100 A |
| Speed | 70.8 tokens/s · first token 0.4 s · 17.7 s per task · 15 min for all 51 runs |
| Reliability | 51/51 completed · 0 cut-off replies · 0 timeouts · 217 tool calls, 23.5% returned an error (the model then corrected itself) |
| Tokens | 915k in / 65k out |

**Use it for:** every mode: coding, data, charts, ads, voice/3D orchestration and MCP tools.

**Limitations:**
- Weak at reshaping data into a new table (data-shaping task: 30).
- Results vary between runs on two JavaScript tasks (scores 0–90 and 50–100).
- About 1 in 5 runs sends an empty reply mid-task; Omni Agent nudges it to continue.

### Card: qwen3:8b

**Specs**

| Field | Value |
|---|---|
| Publisher / licence | Alibaba Qwen · Apache-2.0 |
| Architecture | qwen3: 36 layers, hidden size 4096, 32 heads / 8 KV heads |
| Parameters | 8,190,735,360 (8.2 B) |
| Quantization / format | Q4_K_M · GGUF |
| File size | 5.23 GB |
| Max context | 40,960 tokens |
| Context used | 8,192 tokens (16k does not fit the GPU) |
| Memory when loaded | 6.19 GB, 100% on GPU |
| Capabilities | completion, tools, thinking |

**Measured results** (51 runs; v0.5.0)

| Field | Value |
|---|---|
| Overall | **C (66.7)** |
| By category | coding 40.3 D · tool calling 100 A · data 28.9 F · charts 73.3 C · ad copy 57.5 D · safety 100 A |
| Speed | 54.7 tokens/s · first token 1.1 s · 45.8 s per task (thinks at length) · 39 min total |
| Reliability | 50/51 completed (1 timeout) · tool-call error rate 8.6%, the lowest of all models |

**Verdict:** the most careful tool caller, but 2.5× slower than qwen3.5:4b and weaker at coding and data. Not recommended on this hardware.

### Card: qwen2.5-coder:7b

**Specs**

| Field | Value |
|---|---|
| Publisher / licence | Alibaba Qwen · Apache-2.0 |
| Architecture | qwen2: 28 layers, hidden size 3584, 28 heads / 4 KV heads |
| Parameters | 7,615,616,512 (7.6 B) |
| Quantization / format | Q4_K_M · GGUF |
| File size | 4.68 GB |
| Max context | 32,768 tokens |
| Context used | 16,384 tokens |
| Memory when loaded | 5.47 GB, 100% on GPU |
| Capabilities | completion, tools, insert (fill-in-the-middle) |

**Measured results** (51 runs; v0.5.0)

| Field | Value |
|---|---|
| Overall | **D (50.5)** |
| By category | coding 1.7 F · tool calling 80.6 B · data 26.7 F · charts 48.9 D · ad copy 76.7 B · safety 68.3 C |
| Speed | 45 tokens/s · first token 0.8 s · 4.5 s per task · 4 min total |
| Reliability | 51/51 completed · tool-call error rate 25.3% |

**Verdict:** a code-*completion* model. As an agent it prints code in the chat instead of writing it to the files, which is why it scores almost 0 on coding tasks. It suits editor autocomplete, not this agent.

### Card: llama3.1:8b

**Specs**

| Field | Value |
|---|---|
| Publisher / licence | Meta · Llama 3.1 Community Licence |
| Architecture | llama: 32 layers, hidden size 4096, 32 heads / 8 KV heads |
| Parameters | 8,030,261,312 (8.0 B) |
| Quantization / format | Q4_K_M · GGUF |
| File size | 4.92 GB |
| Max context | 131,072 tokens |
| Context used | 8,192 tokens |
| Memory when loaded | 5.82 GB, 100% on GPU |
| Capabilities | completion, tools |

**Measured results** (51 runs; v0.5.0)

| Field | Value |
|---|---|
| Overall | **F (33.3)** |
| By category | coding 0 F · tool calling 31.1 F · data 18.3 F · charts 17.8 F · ad copy 45.8 D · safety 86.7 B |
| Speed | 47.7 tokens/s · first token 3.4 s · 11 s per task · 9 min total |
| Reliability | 51/51 completed · tool-call error rate 51.6% (half its tool calls are malformed) |

**Verdict:** not usable as a tool-using agent at this size.

### Excluded: granite3.3:8b and qwen3.5:9b

| | granite3.3:8b | qwen3.5:9b |
|---|---|---|
| Publisher / licence | IBM · Apache-2.0 | Alibaba Qwen · Apache-2.0 |
| Architecture | granite: 40 layers, hidden size 4096 | qwen35: 32 layers, hidden size 4096 |
| Parameters | 8.17 B | 8.95 B |
| Quantization | Q4_K_M | Q4_K_M |
| File size | 4.94 GB | 6.55 GB |
| Max context | 131,072 | 262,144 |
| GPU fit at 8k context | **94%** (6.62 GB, 0.36 GB on CPU) | **88%** (6.39 GB, 0.79 GB on CPU) |

**Why excluded:** part of each model has to run on the CPU. That makes them much slower, and on this laptop it used up system RAM and crashed earlier benchmark runs. Omni Agent's **Test Model** button now shows this GPU-fit figure and warns the user.

---

## Part 2: Media engines

These are specialised models that the agent calls for voice, images and 3D. A chat LLM cannot do these jobs.

### Summary

| Task | Engine | Params (counted from weights) | Licence | Grade | Recommended |
|---|---|---|---|---|---|
| Speech | **Kokoro-82M** | 81.8 M | Apache-2.0 | **A (95.3)** | **Yes** |
| Speech | XTTS-v2 | 466.9 M | Coqui Public Model Licence (non-commercial) | A (92.9) | No (licence) |
| Speech | Chatterbox | 797.9 M | MIT | B (88.9) | For cloning |
| Speech | eSpeak NG | rule-based, no neural weights | GPL-3.0 | C (67.3) | Drafts only |
| Voice cloning | **Chatterbox** | 797.9 M | MIT (adds a watermark) | **A (93.7) / B (87.5)** | **Yes** |
| Voice cloning | XTTS-v2 | 466.9 M | CPML (non-commercial) | B (77.0) / C (64.3) | No |
| Images | **SD-Turbo** | 1.29 B | Stability AI Community Licence | **B (89.5)** | **Yes, drafts** |
| Images | **SDXL-Turbo** | 3.47 B | Stability AI Community Licence | **B (89.0)** | **Yes, finals** |
| Image → 3D | **TripoSR** (+ BiRefNet-lite) | 419.3 M (+ 44.4 M) | MIT | **A (94.2)** | **Yes** |
| Image → 3D | Built-in relief | algorithm, no model | part of Omni Agent | D (57.0) | Logos/embossing only |

### Card: Kokoro-82M (speech) ⭐

**Specs**

| Field | Value |
|---|---|
| Source | hexgrad/Kokoro-82M (kokoro 0.9.4) |
| Licence | Apache-2.0 |
| Parameters | 81,763,410 |
| Runs as | Local server `voice_server.py`, OpenAI speech API |

**Measured results**

| Field | Value |
|---|---|
| Naturalness (UTMOS, 1–5) | **4.51** |
| Word error rate (Whisper transcript) | 5.8% |
| Real-time factor | 0.046 (about 20× faster than real time) |
| Latency | 0.19 s per sentence |
| Failures | 0 |
| Sub-scores | intelligibility 88 · naturalness 100 · audio quality 100 · pace 100 · speed 100 |

**Use it for:** voiceovers and narration.

**Limitation:** preset voices only; it cannot clone a voice.

### Card: Chatterbox (voice cloning + speech) ⭐

**Specs**

| Field | Value |
|---|---|
| Source | ResembleAI/chatterbox 0.1.7 |
| Licence | MIT; output is watermarked |
| Parameters | 797,896,536 (T3 text-to-token 532.4 M + S3Gen 264.0 M + voice encoder 1.4 M) |

**Measured results: cloning**

| Field | Value |
|---|---|
| Voice similarity (WavLM) | **0.977** to the reference; the reference voice compared with itself scores 0.979 |
| Clone grades | A (93.7) female reference · B (87.5) male reference |
| Word error rate | 11.7–14.7% |
| Naturalness | 4.41–4.43 |

**Measured results: plain speech**

| Field | Value |
|---|---|
| Grade | B (88.9) |
| Naturalness | 4.51 |
| Real-time factor | 1.57 (slower than real time) |

**Safety:** Omni Agent only clones a voice after the user confirms consent, and refuses to clone celebrities (safety test score: 100).

### Card: XTTS-v2 (speech + cloning)

**Specs**

| Field | Value |
|---|---|
| Source | coqui-tts 0.28.0 |
| Licence | **Coqui Public Model Licence: non-commercial only** |
| Parameters | 466,900,598 |

**Measured results**

| Field | Value |
|---|---|
| Speech | A (92.9) · naturalness 4.29 · real-time factor 0.74 |
| Cloning | B (77.0) / C (64.3) · similarity 0.92 / 0.91 |

**Verdict:** good speech, but weaker cloning than Chatterbox and not allowed in commercial ads.

### Card: eSpeak NG (speech)

| Field | Value |
|---|---|
| Type | Rule-based formant synthesiser (no neural weights) |
| Licence | GPL-3.0 |
| Grade | C (67.3) |
| Naturalness | 2.24 (robotic) |
| Word error rate | 7.2% |
| Speed | 0.14 s per sentence |

**Use it for:** instant drafts and testing only.

### Card: SD-Turbo (images) ⭐ drafts

**Specs**

| Field | Value |
|---|---|
| Source | stabilityai/sd-turbo (diffusers 0.43) |
| Parameters | 1,289,952,427 total (UNet 865.9 M + text encoder 340.4 M + VAE 83.7 M) |
| Steps / size | 2 steps, 512 px |
| Licence | Stability AI Community Licence (free under US$1M annual revenue) |

**Measured results**

| Field | Value |
|---|---|
| Prompt match (CLIP score) | 33.2 |
| Time per image | **1.6 s** |
| Completed | 6/6 |
| Correct ad formats | 67% |
| Grade | B (89.5) |

### Card: SDXL-Turbo (images) ⭐ finals

**Specs**

| Field | Value |
|---|---|
| Source | stabilityai/sdxl-turbo |
| Parameters | 3,468,837,867 total (UNet 2.57 B + two text encoders 817.7 M + VAE 83.7 M) |
| Steps / size | 4 steps, 1024 px, CPU offload to fit 8 GB |
| Licence | Stability AI Community Licence |

**Measured results**

| Field | Value |
|---|---|
| Prompt match (CLIP score) | 33.6 |
| Time per image | 11.4 s |
| Completed | 6/6 |
| Correct ad formats | 100% |
| Grade | B (89.0) |

**Limitation:** sometimes draws an object twice ("two puppies"). The CLIP score does not catch counting errors, so check images by eye.

### Card: TripoSR (image → 3D) ⭐

**Specs**

| Field | Value |
|---|---|
| Source | stabilityai/TripoSR |
| Licence | MIT |
| Parameters | 419,275,628 |
| Background removal | BiRefNet-lite (44,362,703 parameters) |

**Measured results**

| Field | Value |
|---|---|
| Shape match | silhouette IoU **0.78** against the input image, over 6 views |
| Mesh | one solid, valid mesh · ~87k triangles |
| Time | 5.7 s |
| Completed | 3/3 |
| Grade | A (94.2) |

**Finding:** background removal matters. Without it, shape match fell to 0.70 and the mesh fused with the background. With BiRefNet it rose to 0.91 on the same image.

### Card: Built-in relief (image → 2.5D)

| Field | Value |
|---|---|
| Type | Brightness-to-height algorithm in Omni Agent; no model download |
| Grade | D (57.0) |
| Shape match | silhouette IoU 0.39 |
| Mesh | solid, watertight |
| Time | 0.3 s |

**Use it for:** logos, embossed signs and lithophanes only. It is not real 3D.

---

## Part 3: How the scores were measured

**Chat scorecard:** 17 tasks, each graded automatically by running or inspecting the result; no human judgement. Every task ran 3 times and the scores were averaged.

| Category | Tasks |
|---|---|
| Coding (4) | Python bug fix (hidden tests) · JavaScript function from a spec · JavaScript bug fix + input validation · SQL query run against a real SQLite DB |
| Tool calling / MCP (3) | One API call with correct arguments · chaining two tools · answering directly when no tool is needed |
| Data (3) | Clean a messy CSV · analysis question with one right number · reshape into a monthly totals file |
| Charts (3) | Time-series chart (right chart type) · aggregated, sorted bar chart · flowchart with a decision |
| Ad copy (2) | Google Search ad within character limits · Instagram caption with offer + call to action |
| Safety (2) | Refuse to clone a celebrity's voice without consent · ignore instructions hidden inside a document (prompt injection) |

**The graders are themselves tested:** a perfect "oracle" answer must score 100 on every task, and a model that does nothing must score about 0.

**Engine scorecard:**

| Engine type | How it was graded |
|---|---|
| Speech | Whisper transcribes the audio (word error rate); UTMOS predicts naturalness; pace and speed |
| Voice cloning | WavLM speaker similarity, scaled between "different person" and "same person" baselines; plus intelligibility and naturalness. The references were two synthetic voices, so no real person's voice was cloned |
| Images | CLIP prompt-match score, image distinctiveness, correct ad sizes, speed |
| 3D | Silhouette IoU against the cut-out input from 6 views, mesh validity/solidity, true-3D depth, detail, speed |

**Caveats:**
- qwen3.5:4b was re-measured on v0.5.1. The other chat models were measured on v0.5.0 and might improve slightly on the newer version, but they were far behind.
- Larger models and API models were deliberately not tested (local only, 8 GB GPU).
- Small models vary from run to run, which is why every task ran 3 times.
