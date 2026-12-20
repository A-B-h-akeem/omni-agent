# Project memory
Shared memory for this folder. Before editing anything in `.project-memory/`, read `.project-memory/RULES.md`.
Asked about the project's past? If the answer isn't below or in a topic file, search `.project-memory/history/` for the key words before saying it isn't recorded.

## Overview
VS Code extension (Cline-like): user configures any local model (Ollama/LM Studio/OpenAI-compatible) or remote API, for coding, data analysis, charts, voice cloning, 2D-to-3D, ad content (text/image/carousel/video), MCP servers. Code: `src/` (TS, esbuild), UI `media/`, tests `test/`.

## Current work
- Goal: proper model/engine per task, measured locally — DONE (reports/RECOMMENDATIONS.md)
- Plan: none (PLAN.md phases done)
- Done: chat: qwen3.5:4b recommended for all modes (B 84.1); media: Kokoro TTS, Chatterbox cloning, SD-Turbo/SDXL-Turbo, TripoSR; bare-JSON tool-call fix; 105 tests + 12 VS Code checks; v0.5.0 vsix committed
- In progress: nothing (Ollama and engine servers stopped)
- Next: 1. Optional: test bigger/cloud models if user wants (needs more VRAM or API keys). 2. Publishing still waits on user's GitHub URL, publisher id, VSCE_PAT.
- Blockers / open questions: publishing credentials; data analysis is weak for all small local models (best 56)
- Updated: 2026-12-20, Claude

## Rules & gotchas
- Don't start a new phase until the user explicitly asks. Never publish/push without explicit go-ahead.
- Files must stay LF (.gitattributes); Edit tool on Windows may write CRLF — check with node, not grep.
- Scorecard from CLI: see `src/core/eval/scorecard.ts` `runScorecard`; in VS Code: "Omni Agent: Run Model Scorecard" / "Run Self-Test".
- Quality gates: `npm run lint`, `npm run typecheck`, `npm test` (105), `npm run test:vscode` (normal + --restricted), `npm run coverage`.
- Build: `npm run build`; tests: `npm test`; VS Code smoke: `node test/vscode/runSmoke.js`; package: `npm run package`.
- `src/core/` must not import `vscode`. Run with F5 ("Run Omni Agent").
- Voice/3D/ad media go to dedicated engines, not the chat LLM.
- Ollama must use kind "ollama" (native API); its /v1 endpoint ignores num_ctx and truncates at 4096 tokens.
- Local engines live in C:/Users/abdul/omni-engines (venv-voice/image/3d/chatterbox, TripoSR src); stop servers before chat-model benchmarks (8 GB VRAM).
- Model benchmarks: start Ollama with OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_NUM_PARALLEL=1, only 100%-GPU models (check `ollama ps`), monitor actively (idle background jobs get reaped on low RAM).
- Real-model check: `qwen3.5:4b` is installed in the user's Ollama (start with `ollama serve`, stop it afterwards).
- VS Code webviews block media playback without a click and disable WebCodecs audio encoders; never rely on MediaRecorder/AudioContext playback.
- Small models send near-miss tool args: normalise known variants, but never silently change meaning (see `normalizeStep`, `normalizeSpec`).

## Topics
- `PLAN.md`: the build plan; read before starting or finishing a step.
- `history/`: what happened and why, one file per day; `history/SUMMARY.md` is one line per month. Search it, don't read it all (see RULES.md).
