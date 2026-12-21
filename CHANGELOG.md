# Changelog

## 0.5.1 — Fixes from real local-model trials
Found by running a real local model (qwen3.5:4b via Ollama) through the packaged extension in every mode.
- **New `quick_chart` tool:** standard charts (bar, line, area, scatter, pie, histogram, heatmap) from a few simple arguments. Small models no longer have to write Vega-Lite by hand; the bar-chart task went from 67 to 96.
- **Agent:**
  - an empty model reply mid-task now gets a "continue" nudge instead of silently ending the task
  - tool output is capped relative to the model's context window
  - token budgeting is more conservative for code/CSV/JSON (no more cut-off replies)
- **More forgiving tools** (common model slips that used to fail):
  - chart specs with single objects where lists belong
  - pipeline steps written as `{"group_by": {...}}`
  - `"all"` as a column list
  - invented or wrong engine names in carousels/videos when no image engine is set up
- **Clearer errors:**
  - Vega-Lite errors say what is wrong instead of echoing the spec
  - Python syntax errors show the faulty line
  - missing files say "not found"
  - Windows-invalid file names are reported as such
  - an unknown Ollama model suggests `ollama pull`
- **Test Model** shows how much of an Ollama model fits on the GPU and warns when it spills to the CPU. Older Ollama servers that don't report GPU memory get no verdict instead of a false "0% on GPU" warning, and `llama3` matches the loaded `llama3:latest`.
- **Backward compatible** (tested in VS Code and in CI):
  - works on VS Code 1.90.0 (the oldest version `engines` allows; Node 20.9) as well as the latest
  - upgrading from 0.5.0 keeps providers, media engines, settings and the saved chat, and the old conversation continues
  - no setting, command or tool was renamed or removed
- **Testing:**
  - `npm run test:vsix` runs the VS Code tests against the packaged `.vsix`
  - `node test/vscode/runSmoke.js --real <ollama-model>` runs a real-model trial in every mode
  - tests for paths with spaces and non-English characters

## 0.5.0 — Production hardening (preview)
- **Security:** Restricted Mode (untrusted folders) is read-only and starts no MCP servers. Model endpoints, engines, auto-approve and the Python path can no longer come from a repository's settings. Symlink/junction-safe file access.
- **Reliability:**
  - automatic retries with backoff for rate limits, server errors and dropped connections (`Retry-After` honoured)
  - stalled streams are cancelled (`timeoutSec`)
  - fixed a crash on truncated WAV files
  - fixed CSV rows whose only value is quoted whitespace being dropped
- **Chat history** survives window reloads (per workspace); *New Chat* clears it.
- **Accessibility:** screen-reader labels, a live region for new messages, visible keyboard focus, Escape to stop.
- **Quality:**
  - lint, 96 unit/fuzz/performance tests, 93% line coverage of the core
  - integration tests in a real VS Code window, including a full chat turn
  - CI on Windows, macOS and Linux

## 0.4.0 — Model scorecard
- *Run Model Scorecard*: 17 auto-graded tasks (coding, tool calling, data, charts, ad copy, safety), A–F per purpose, speed/reliability/cost, side-by-side comparison, per-mode recommendations, repeated runs with consistency warnings.
- *Run Self-Test* checks models, MCP servers, Python, views and engines.

## 0.3.0 — Voice, 2D→3D and ads
- Media engines: OpenAI Images, Stable Diffusion WebUI, Stability AI, OpenAI TTS, ElevenLabs, XTTS-v2, Meshy, plus universal HTTP and command-line adapters.
- Consent-gated voice cloning; speech with quality checks.
- Image→3D with mesh validation, built-in relief builder and 3D viewer.
- Ad copy checker for 7 platforms; on-brand carousels; video ads with voiceover.

## 0.2.0 — Data analysis and visualisation
- Data profiling, no-code cleanup/shaping pipeline, persistent Python session.
- Validated Vega-Lite charts, Mermaid diagrams and tables in a Views panel; works offline.
- Native Ollama adapter (sets the context window).

## 0.1.0 — First release
- Any local or remote model (OpenAI-compatible, Anthropic), coding agent with approvals and diffs, MCP client (stdio/HTTP/SSE), connection test.
