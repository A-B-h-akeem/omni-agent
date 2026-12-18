# Project memory
Shared memory for this folder. Before editing anything in `.project-memory/`, read `.project-memory/RULES.md`.
Asked about the project's past? If the answer isn't below or in a topic file, search `.project-memory/history/` for the key words before saying it isn't recorded.

## Overview
VS Code extension (Cline-like): user configures any local model (Ollama/LM Studio/OpenAI-compatible) or remote API, for coding, data analysis, charts, voice cloning, 2D-to-3D, ad content (text/image/carousel/video), MCP servers. Code: `src/` (TS, esbuild), UI `media/`, tests `test/`.

## Current work
- Goal: Omni Agent — all 4 planned phases done (v0.4.0)
- Plan: `PLAN.md` complete (4/4)
- Done: P1 any-model coding agent + MCP; P2 data/viz; P3 voice/3D/ads + media engines; P4 scorecard (17 graded tasks, repeats, recommendations) + self-test
- In progress: nothing
- Next: 1. Ask the user what's next (real engine installs: XTTS-v2 ~2 GB, an image engine, API keys; or git init / publishing). 2. Possible extras: engine scorecard per engine, more languages in coding tasks (Java/C#/Go need toolchains).
- Blockers / open questions: no image/3D/clone engines installed locally; only eSpeak is real.
- Updated: 2026-12-18, Claude

## Rules & gotchas
- Don't start a new phase until the user explicitly asks.
- Scorecard from CLI: see `src/core/eval/scorecard.ts` `runScorecard`; in VS Code: "Omni Agent: Run Model Scorecard" / "Run Self-Test".
- Build: `npm run build`; tests: `npm test`; VS Code smoke: `node test/vscode/runSmoke.js`; package: `npm run package`.
- `src/core/` must not import `vscode`. Run with F5 ("Run Omni Agent").
- Voice/3D/ad media go to dedicated engines, not the chat LLM.
- Ollama must use kind "ollama" (native API); its /v1 endpoint ignores num_ctx and truncates at 4096 tokens.
- Real-model check: `qwen3.5:4b` is installed in the user's Ollama (start with `ollama serve`, stop it afterwards).
- VS Code webviews block media playback without a click and disable WebCodecs audio encoders; never rely on MediaRecorder/AudioContext playback.
- Small models send near-miss tool args: normalise known variants, but never silently change meaning (see `normalizeStep`, `normalizeSpec`).

## Topics
- `PLAN.md`: the build plan; read before starting or finishing a step.
- `history/`: what happened and why, one file per day; `history/SUMMARY.md` is one line per month. Search it, don't read it all (see RULES.md).
