# Plan: VS Code extension "Omni Agent" using any local or remote model for coding, data, viz, voice, 3D, ads, MCP
Created 2026-12-18 · Updated 2026-12-18 (all 4 phases done)

## Steps
- [x] 1. Phase 1: extension core, provider layer (OpenAI-compatible + Anthropic), coding agent, MCP client, connection test; done = `npm test` green + VS Code smoke + real Ollama run
- [x] 2. Phase 2: Data analysis (cleanup/shaping) + visualisations (charts/graphs/diagrams/tables) modes
- [x] 3. Phase 3: Voice cloning, 2D→3D, ad content (text/image/carousel/video) via pluggable engines (local + API)
- [x] 4. Phase 4: Model quality scorecard (golden tasks per purpose, graded A–F) + self-test

## Constraints and decisions
- Chat LLM handles coding/data/charts/ad text/MCP; voice, 3D, image/video go to dedicated engines.
- `src/core/` must not import `vscode` (unit-testable with node:test).
- API keys only in VS Code SecretStorage.
- Charts = Vega-Lite, diagrams = Mermaid, bundled in media/vendor (offline). Data engine is pure TS; Python optional.
- Media = engines (src/core/media/engines.ts): 7 service adapters + universal http/command; voice cloning requires recorded consent.
- Video encoded frame-by-frame (WebCodecs VP9 + Mediabunny), not MediaRecorder; PCM audio in .mkv because VS Code blocks audio encoders.
- Scorecard: 17 golden tasks in src/core/eval/tasks.ts; oracle test proves each is achievable (=100); repeats report min–max because small models vary.
- Ollama uses native /api/chat (the /v1 endpoint ignores num_ctx, so it's stuck at 4096).

## Open questions
- Supervisor approval of the plan/estimate.
