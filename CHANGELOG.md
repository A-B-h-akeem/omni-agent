# Changelog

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
