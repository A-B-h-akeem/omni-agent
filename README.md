# Omni Agent

**An AI agent for VS Code that works with any model — fully offline or through any API.**

Pick a local model (Ollama, LM Studio, llama.cpp, vLLM…) or a cloud model (OpenAI, Claude, Gemini, OpenRouter, Groq, Mistral, DeepSeek, any OpenAI-compatible URL). Then use it for coding, data analysis, charts, voice, 2D→3D and ad creatives. MCP tools work too. Nothing is sent anywhere you did not configure.

> **Preview.** Omni Agent is under active development. Feedback is welcome.

## What it does

| Mode | What the agent can do |
|---|---|
| **Code** | Read, search and edit files in your project, run builds and tests, and fix compiler errors. Every edit opens a diff for you to approve. |
| **Ask** | Answer questions about your code (read-only). |
| **Data analysis** | Profile CSV/JSON/Excel data, find quality problems, clean and reshape it (no code needed, or Python/pandas), and answer questions with numbers. |
| **Visualisation** | Interactive charts and dashboards, flowcharts and other diagrams, and sortable tables, exportable as PNG/SVG. Every chart is validated before it is shown. |
| **Voice & speech** | Voiceovers and speech with local or cloud engines. Voice cloning is allowed only with the speaker's recorded consent. |
| **2D → 3D** | Turn an image into a 3D model (.glb) and inspect it in an interactive viewer. |
| **Ad content** | Write ad copy and check it against platform limits and policy risks, generate images, and build carousels and short video ads in your brand colours. |
| **MCP** | Connect local (stdio) or remote (HTTP/SSE) MCP servers; their tools become available to the agent. |

## Quick start

1. Open the **Omni Agent** view in the activity bar.
2. Click **Add model** and choose where it runs:
   - **Offline:** install [Ollama](https://ollama.com), run `ollama pull qwen2.5-coder:7b`, then choose *Ollama*.
   - **API:** choose your provider and paste your API key. Keys are stored in VS Code's encrypted Secret Storage.
3. Click **Test model** to check it is reachable, how fast it is, and whether it supports tool calling.
4. Pick a mode and describe what you want.

For images, speech, voice cloning or AI 3D, add a **media engine** with *Omni Agent: Add Media Engine*:
- local: Stable Diffusion WebUI, XTTS-v2, Kokoro, eSpeak, or any local program or HTTP server
- API: OpenAI, Stability AI, ElevenLabs, Meshy

## Recommended offline setup (measured on an 8 GB GPU)

| Use | Recommended | Measured grade |
|---|---|---|
| Agent / chat (all modes) | `qwen3.5:4b` via Ollama | B (89.5); best of 4 local models that fit an 8 GB GPU |
| Speech / voiceovers | Kokoro 82M | A (95.3) |
| Voice cloning | Chatterbox (MIT) | A (93.7) |
| Images | SD-Turbo (fast) / SDXL-Turbo (quality) | B (89.5) / B (89.0) |
| Image → 3D | TripoSR | A (94.2) |

Full numbers, caveats and licences: `reports/RECOMMENDATIONS.md`. Engine setup: `docs/LOCAL_ENGINES.md`.

## Which model is best for my task?

Run **Omni Agent: Run Model Scorecard**. It runs 17 automatically graded tasks across coding, tool calling, data, charts, ad copy and safety:
- scores each model **A–F per purpose**, plus speed, reliability and cost
- compares several models side by side
- can set the best model for each mode

**Omni Agent: Run Self-Test** checks that every configured model, MCP server and engine on your machine works.

## Privacy and safety

- **No telemetry.** Omni Agent sends your code and prompts only to the models and engines *you* configure. With a local model, nothing leaves your machine.
- **Privacy mode** (`omniAgent.privacyMode`) blocks all remote models, engines and MCP servers.
- **You stay in control:**
  - file writes, commands, Python, MCP tool calls and media generation all ask for approval by default (configurable in `omniAgent.autoApprove`)
  - the agent cannot access files outside the open folder, including through symlinks
- **Untrusted folders** (Restricted Mode) are read-only for the agent. Settings that could redirect your code or keys (model endpoints, engines, auto-approve, Python path) are never read from a repository's `.vscode/settings.json`.
- **Voice cloning** requires the speaker's explicit consent, which is recorded alongside the voice.

## Settings

| Setting | Purpose |
|---|---|
| `omniAgent.providers` | Configured models (use *Add Model*). Per model: `toolMode`, `contextWindow`, `maxTokens`, `timeoutSec`, `maxRetries`, `pricing`. |
| `omniAgent.taskModels` | A model per mode, e.g. `{ "code": "ollama-qwen", "viz": "openai-gpt" }`. |
| `omniAgent.mcpServers` | MCP servers in the usual format: `{ "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] } }` or `{ "docs": { "url": "https://…/mcp" } }`. |
| `omniAgent.engines` / `omniAgent.defaultEngines` | Media engines and the default per capability. |
| `omniAgent.autoApprove` | Actions allowed without asking: `readFiles`, `writeFiles`, `runCommands`, `mcpTools`, `mediaGeneration`. |
| `omniAgent.privacyMode` | Offline only. |
| `omniAgent.pythonPath` | Python for data analysis (pandas recommended). |
| `omniAgent.maxSteps` | Maximum model/tool round-trips per request. |

## Troubleshooting

- **"Cannot reach … is the server running?"** Start your local server (`ollama serve`, LM Studio's server tab), or check the URL.
- **Replies stop mid-sentence with a local model.** The context window is too small; raise `contextWindow` for that model. Omni Agent already asks Ollama for 16k tokens.
- **The model never uses tools.** Run *Test model*. If native tool calling isn't supported, set the model's `toolMode` to `prompt`. `auto` switches by itself.
- **Charts fail repeatedly.** Small models struggle with chart specs; the scorecard's *Visualisation* score shows this. Try a larger model for the Visualisation mode via `omniAgent.taskModels`.
- **Logs:** *Omni Agent: Show Log*.

## Known limitations

- Videos with a voiceover are saved as `.mkv` (VS Code blocks audio compression in extensions). Convert for upload with `ffmpeg -i in.mkv -c:v libx264 -c:a aac out.mp4`.
- The built-in 2D→3D option makes a relief (2.5D). Full 3D reconstruction needs an engine (Meshy, Stability Fast 3D, or TripoSR/Hunyuan3D locally).
- Coding benchmarks cover Python, JavaScript and SQL. Other languages work in the agent but are not scored yet.

## License

MIT
