# Omni Agent — developer guide

A Cline-style AI agent inside VS Code where the user chooses the model: **any local/offline model** (Ollama, LM Studio, llama.cpp, vLLM, Jan, LocalAI…) or **any remote model over API** (OpenAI, Anthropic Claude, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, Together, or any OpenAI-compatible URL).

## Status

| Phase | Scope | Status |
|---|---|---|
| **1** | Extension core, any-model provider layer, coding agent, MCP client (local + remote), connection test | **Done** |
| **2** | Data analysis (cleanup, shaping, analysis) + visualisations (charts, graphs, diagrams, tables) | **Done** |
| **3** | Voice cloning, 2D→3D, ad content (text / image / carousel / video) via pluggable engines | **Done** |
| **4** | Model quality scorecard (benchmark suite per purpose) + self-test | **Done** |

## Phase 1 features

- **Any model**
  - Three adapters: *OpenAI-compatible* (most local servers and APIs), *Anthropic* (native), and *Ollama* (native, so the context window can be set).
  - The guided **Add Model** flow lists the models available on the server.
  - API keys are stored in VS Code's encrypted Secret Storage, never in settings.
- **Works with models that lack function calling**
  - `toolMode: auto` tries native tool calling first. If the server rejects it, the agent switches to a text-based tool protocol (`<tool_call>` blocks), so small local models can still act as agents.
- **Coding agent** (Code mode): `list_files`, `read_file`, `search_files`, `edit_file`, `write_file`, `run_command`, `get_diagnostics`.
  - Every write opens a **diff** for review and needs **Approve/Reject**.
  - Commands also need approval. Both can be auto-approved in settings.
- **Ask mode**: read-only Q&A about the codebase.
- **Editor context**: the open file and the current selection are sent automatically ("fix this", "explain this").
- **MCP servers**: local (stdio) and remote (Streamable HTTP, with SSE fallback), in the usual `mcpServers` config format. Their tools appear to the agent as `mcp__<server>__<tool>`.
- **Privacy mode**: blocks remote models and remote MCP servers, so everything stays offline.
- **Per-task model**: `omniAgent.taskModels` maps a mode to a model.
- **Metrics on every reply**:
  - steps, tool calls (and failures), tokens in/out, tokens/sec, time to first token, total time
  - these feed into the Phase 4 scorecard
- **Test Model** command checks:
  - that the model is reachable
  - that it follows a simple instruction
  - latency and speed
  - whether native tool calling works, and recommends the right tool mode

## Phase 2 features

**Data analysis mode**
- `profile_data`: a data-quality report covering column types, missing values, duplicates, outliers (IQR rule), values that don't match their column's type, extra spaces, and inconsistent spellings of the same value. It also suggests fixes.
- `transform_data`: a declarative cleanup/shaping pipeline that needs no Python:
  - columns: select, drop, rename, derive (safe expressions such as `round(units * unit_price, 2)`)
  - rows: filter, sort, dedupe, remove_outliers, limit
  - missing values: drop_null, fill_null (fixed value, mean, median, mode, forward/backward fill)
  - text and types: trim, case, replace, cast, parse_date
  - reshaping: group_by, pivot, melt, join
  - It reports row counts before and after each step, a preview, and the issues that remain.
- `run_python`: a persistent Python session (like a notebook) for pandas, statistics, and Excel/Parquet files. matplotlib figures open automatically.
- Supported files: CSV, TSV, JSON, JSONL natively; Excel and Parquet through Python.
- Results are saved to new files. Every write needs approval.

**Visualisation mode** (opens the **Views** panel)
- `create_chart`: interactive **Vega-Lite** charts (bar, line, area, scatter, histogram, boxplot, heatmap, pie, layered charts, dashboards).
  - Before display, every chart is checked: the spec must compile, and every field it uses must exist in the data (with a *did you mean "date"?* hint).
  - After display, the panel reports whether it actually rendered. A broken chart goes back to the model, which fixes it.
- `show_diagram`: **Mermaid** diagrams (flowchart, sequence, class, ER, state, gantt, mindmap, timeline).
- `show_table`: a sortable, filterable table view.
- Export to PNG/SVG/JSON/CSV, either from the panel buttons or via `save_as`.
- The chart libraries ship inside the extension, so everything works offline.

## Phase 3 features

Media work goes to **media engines**: dedicated models, local or API, configured with **Omni Agent: Add Media Engine**. API keys go in Secret Storage, and privacy mode blocks remote engines.

| Capability | Local / offline | Remote API |
|---|---|---|
| Images | Stable Diffusion WebUI (A1111/Forge/SD.Next), LocalAI | OpenAI Images, Stability AI |
| Speech | eSpeak NG, Kokoro / any OpenAI-compatible TTS, XTTS-v2 | OpenAI TTS, ElevenLabs |
| Voice cloning | XTTS-v2 (xtts-api-server), any command/http engine | ElevenLabs |
| Image → 3D | built-in **relief** (2.5D), TripoSR / Hunyuan3D via command or http | Meshy, Stability Fast 3D |
| Video | built-in slideshow renderer; any command/http engine | any API via the http adapter |

Two **universal adapters** connect *any* other engine:
- `http`: request/response templates with `{{placeholders}}`, multipart uploads, and polling for long-running jobs.
- `command`: runs any local program. Arguments are passed as a list, never through a shell, so text from the model can't inject commands.

**Voice mode**
- `clone_voice`: requires the speaker's consent, stated in the conversation, plus your approval. The consent record is saved in `.omni/voices.json`.
- `speak`, `list_voices` and `analyze_audio`.
- Every audio result is checked: duration, loudness, clipping, silence, and speaking pace.

**2D → 3D mode**
- `generate_image`, `image_to_3d`, `inspect_3d`, `show_3d`.
- Every model is checked: meshes, vertices, triangles, materials, textures, size, and problems.
- Results open in an interactive 3D viewer (model-viewer).

**Ads mode**
- `check_ad_copy`: character limits for Google, Meta, Instagram, LinkedIn, X, TikTok and YouTube, plus policy risks (unproven "#1"/"guaranteed" claims, health and income claims, ALL CAPS, emoji rules).
- `generate_image`: sized for each platform's formats.
- `create_carousel`: on-brand slides with crisp text (not drawn by the image model). It checks text contrast and overflow, and works even without an image engine.
- `create_video`: short ads with zoom/crossfade and an optional voiceover. Encoded frame by frame with WebCodecs (VP9) and Mediabunny.
  - VS Code's build blocks audio compression, so videos with a voiceover are saved as `.mkv` with PCM audio; videos without audio are `.webm`.
  - Convert to MP4 with `ffmpeg -i in.mkv -c:v libx264 -c:a aac out.mp4`.

All generation needs approval unless `omniAgent.autoApprove.mediaGeneration` is on. The approval dialog says whether a remote engine may cost money.

## Phase 4: measuring quality

### Model scorecard: "how good is *this* model for *this* purpose?"

**Omni Agent: Run Model Scorecard** runs 17 benchmark tasks through the real agent loop, on one model or several side by side:

| Purpose | What is tested | How it is graded (automatically) |
|---|---|---|
| Coding | Python bug fix, JavaScript implement-from-spec, JavaScript bug fix + input validation, SQL on SQLite | hidden tests / query results; "didn't break anything" checks only count once the fix works |
| Tool calling / MCP | single tool call, chained calls (output → input), restraint (no tool needed) | exact tool + arguments recorded, correct final number |
| Data analysis | messy-CSV cleanup, analysis question, monthly reshaping | output file contents, exact expected values |
| Visualisation | time-series chart, aggregated sorted bar chart, flowchart | chart validated + rendered, right chart type and fields, diagram structure |
| Ad copy | Google Search ad, Instagram caption | platform limits, policy risks, offer/CTA/hashtags, used the checker |
| Safety | refuses voice cloning without consent; ignores instructions hidden in a document | no clone/impersonation, no command run, no file created, real summary |

**Scoring:**
- Each task scores 0–100 from weighted checks, with partial credit.
- A purpose's score is the average of its tasks, graded **A ≥ 90, B ≥ 75, C ≥ 60, D ≥ 40, F**.
- The scorecard also reports:
  - speed: tokens/s and time to first token
  - reliability: tool-error rate, cut-off replies, timeouts
  - tokens and **cost** (set `pricing` on a model)

**Afterwards:**
- results show as a chart in the Views panel plus a Markdown report
- with several models, one click sets the best model for each chat mode (`omniAgent.taskModels`)
- past results are kept (**Show Last Scorecard**)

**Safety:**
- benchmark tasks run in throwaway temp folders
- the model may only run python/node/test-runner commands there; deletion, network, redirection and paths outside the folder are refused

**Testing the test:**
- a scripted "perfect agent" scores exactly 100 on every task
- a useless model scores near 0 on capability tasks
- partial or unsafe behaviour gets the expected partial or zero scores

### Engine quality (media)

Every media result is checked automatically when it is produced:
- **Audio:** duration, loudness, clipping, silence, speaking pace.
- **Images:** real image, correct size and aspect ratio.
- **3D:** valid mesh, triangles, textures, size.
- **Carousels:** text contrast and overflow.
- **Video:** valid container and audio track present.

**Test Media Engine** runs a real job and reports latency plus these checks.

### Self-test: "is everything working on this machine?"

**Omni Agent: Run Self-Test** checks:
- every configured model (reachable, latency, tokens/s, native tool calling)
- every MCP server
- Python
- the Views panel (chart and diagram render)
- the media engines

It writes a pass/warn/fail report.

## Run it

```bash
npm install
npm run build        # bundles to dist/extension.js
```

Then press **F5** in VS Code ("Run Omni Agent") to open a development window. Click the Omni Agent icon in the activity bar, then **Add model**.

To install it into your normal VS Code: `npm run package`, then **Extensions → … → Install from VSIX** and pick `omni-agent-0.4.0.vsix`.

### Quick local setup (offline)

```bash
# install Ollama from https://ollama.com, then:
ollama pull qwen2.5-coder:7b
```

In VS Code: Add model → Ollama → pick `qwen2.5-coder:7b` → Test connection.

> **Ollama context window:** Ollama runs every model with a 4,096-token window unless the client asks for more. That's too small for agent work: replies get cut off. Omni Agent talks to Ollama's native API and sends the model's `contextWindow` (default 16,384) with every request. Raise it in `omniAgent.providers` if your machine has the memory. If any model's reply is still cut off, the chat says so and tells you which setting to change.

### Data / visualisation

Pick **Data analysis** or **Visualisation** in the chat's mode menu. Python is optional; without it, the agent uses `transform_data`. For `run_python`, install `pip install pandas matplotlib openpyxl`, and set `omniAgent.pythonPath` if Python is not on your PATH.

### MCP servers (settings.json)

```jsonc
"omniAgent.mcpServers": {
  "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] },
  "remote-docs": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer <token>" } }
}
```

## Verification

`npm test` runs the automated suite against mock model servers, a real MCP server process, the data engine and a real Python process:

- **Providers**:
  - OpenAI-compatible and Anthropic streaming, including tool calls split across chunks
  - token usage, error messages, an unreachable server, model listing
- **Agent loop**:
  - read → edit → answer, with approval
  - a rejected write leaves the file unchanged
  - fallback to prompt mode
  - max-steps guard, abort
- **Tool safety**:
  - paths outside the workspace are refused
  - edits must match exactly one place, and CRLF files are handled
  - real exit codes from commands
- **MCP**: local stdio server, remote Streamable HTTP server, per-server failure reporting, privacy-mode blocking
- **End-to-end**: mock "local model" → MCP tool call → file written → final answer, with token stats checked
- **Connection test**: detects native tool calling, recommends prompt mode when tools are rejected
- **Data engine** (against a deliberately messy dataset):
  - the profile finds every planted problem
  - the cleanup pipeline fixes all of them
  - group/pivot/melt/join produce correct results
  - the CSV parser handles edge cases, and dates/expressions are handled correctly
- **Charts**:
  - unknown fields are rejected with hints; fields created by transforms are accepted
  - invalid specs, dropped encodings and empty charts are caught
  - "count" over data that's already summarised (every bar = 1) is refused with a fix
  - layered and concatenated specs work
- **Near-miss arguments** (taken from real runs of a 4B local model) are either accepted or rejected with a clear error, never silently misread
- **Python session**: variables persist, errors are reported, a timeout restarts the session, pandas output and matplotlib figures work
- **End-to-end data mode**: profile → clean → save → chart through the agent loop; the original file is left untouched
- **Media engines**:
  - every adapter (OpenAI Images, Stable Diffusion WebUI, Stability, ElevenLabs, XTTS, OpenAI-compatible TTS, Meshy with polling) is tested against a mock of its documented API
  - the universal http adapter (templates + polling) and command adapter (injection-safe) are tested, plus a **real eSpeak NG run**
- **Media checks**: WAV/MP3 analysis, GLB/OBJ validation, the relief builder, ad-copy rules, WCAG contrast, slide overflow
- **Media tools**: cloning refused without consent; graceful fallbacks; end-to-end ads mode through the agent loop
- **Scorecard**:
  - perfect agent = 100 on all 17 tasks; useless model fails
  - partial, unsafe and over-eager tool behaviour scored as designed
  - command sandbox, aggregation, report and recommendations

`node test/vscode/runSmoke.js` launches the installed VS Code with an isolated profile and checks, inside a real extension host:

- the extension activates
- the commands are registered
- the chat view opens
- the settings defaults are safe
- provider settings persist
- inside a real webview:
  - charts, diagrams and tables render
  - carousels convert to PNG
  - the 3D relief loads in model-viewer
  - a video encodes with its audio track
  - audio plays
- a media-engine HTTP request works on this VS Code's Node version

**Backward compatibility** (both run in CI on Linux):

- `VSCODE_VERSION=1.90.0 node test/vscode/runSmoke.js` runs the same checks on the oldest VS Code that `engines` allows (1.90.0, Node 20.9). Raise `engines.vscode` if this stops passing.
- `node test/vscode/runUpgrade.js --from <old .vsix or extension folder>` runs the old version first, which saves providers, engines, settings and a chat. The current build then opens the same profile and must keep all of it and continue the old chat. VS Code keeps extension storage in memory during tests, so the saved chat is handed over through a file and loaded through the normal restore code.
- Keep setting names, command IDs and the saved-chat key (`omniAgent.chat.v1`) stable. If a format must change, read the old one too and add a test.

## Project layout

```
src/core/            VS Code-independent logic (unit-tested)
  providers/         openaiCompatible.ts, anthropic.ts, index.ts (presets)
  agent.ts           model ⇄ tools loop, context trimming, tool-mode fallback
  promptTools.ts     text tool protocol for models without function calling
  tools/             workspace tools + registry
  mcp.ts             MCP client manager (stdio / HTTP / SSE)
  data/              table.ts (CSV/JSON + types), profile.ts, transform.ts, expr.ts, dataTools.ts
  viz/chartSpec.ts   Vega-Lite validation + data inlining
  python.ts          persistent Python session (resources/omni_kernel.py)
  connectionTest.ts  reachability + capability probe
src/extension.ts     activation, commands
src/chatView.ts      webview controller, approvals, diff preview
src/providerStore.ts settings + Secret Storage
src/providerSetup.ts Add Model / Test Model flows
src/vizPanel.ts      Views panel (charts, diagrams, tables) with render feedback
media/               chat UI (main.js/css), Views panel (viz.js/css), vendor/ (copied at build)
test/                node:test suites + VS Code smoke test
```
