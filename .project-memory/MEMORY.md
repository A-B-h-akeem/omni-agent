# Project memory
Shared memory for this folder. Before editing anything in `.project-memory/`, read `.project-memory/RULES.md`.
Asked about the project's past? If the answer isn't below or in a topic file, search `.project-memory/history/` for the key words before saying it isn't recorded.

## Overview
VS Code extension (Cline-like): user configures any local model (Ollama/LM Studio/OpenAI-compatible) or remote API, for coding, data analysis, charts, voice cloning, 2D-to-3D, ad content (text/image/carousel/video), MCP servers. Code: `src/` (TS, esbuild), UI `media/`, tests `test/`.

## Current work
- Goal: deployable plugin, verified with real local models only (no cloud, user rule)
- Plan: none (PLAN.md phases done)
- Done: v0.5.1: real-model trials through the packaged .vsix in every mode, fixes (quick_chart, empty-reply nudge, tolerant inputs, clearer errors, GPU-fit check); qwen3.5:4b B 89.5; 117 tests + 12 VS Code checks on source and on the .vsix; model cards + evaluation report (reports/MODEL_CARDS.md, reports/report.html, private artifact https://claude.ai/artifact/DTbnnhWUMhubCaRqzinWBc)
- In progress: backward compatibility done and verified (1.90.0 + latest, source + .vsix, upgrade from 0.5.0); committed locally (21b977d), push blocked by the permission check, waiting for the user
- Next: 1. Code is on GitHub (public): https://github.com/A-B-h-akeem/omni-agent. 2. Marketplace publishing waits on publisher id, VSCE_PAT. 3. Optional: re-score the other local models on v0.5.1.
- Blockers / open questions: Marketplace publishing credentials; data shaping (pivot/merge) still weak for small models (30)
- Updated: 2026-12-21, Claude

## Rules & gotchas
- Don't start a new phase until the user explicitly asks. Never publish/push without explicit go-ahead.
- Files must stay LF (.gitattributes); Edit tool on Windows may write CRLF — check with node, not grep.
- Scorecard from CLI: see `src/core/eval/scorecard.ts` `runScorecard`; in VS Code: "Omni Agent: Run Model Scorecard" / "Run Self-Test".
- Quality gates: `npm run lint`, `npm run typecheck`, `npm test` (119), `npm run test:vscode` (normal + --restricted), `npm run test:vsix` (same, against the packaged .vsix), `npm run coverage`.
- Build: `npm run build`; tests: `npm test`; VS Code smoke: `node test/vscode/runSmoke.js`; package: `npm run package`.
- `src/core/` must not import `vscode`. Run with F5 ("Run Omni Agent").
- Voice/3D/ad media go to dedicated engines, not the chat LLM.
- Ollama must use kind "ollama" (native API); its /v1 endpoint ignores num_ctx and truncates at 4096 tokens.
- Local engines live in C:/Users/abdul/omni-engines (venv-voice/image/3d/chatterbox, TripoSR src); stop servers before chat-model benchmarks (8 GB VRAM).
- Model benchmarks: start Ollama with OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_NUM_PARALLEL=1, only 100%-GPU models (check `ollama ps`), monitor actively (idle background jobs get reaped on low RAM).
- Compatibility: `VSCODE_VERSION=1.90.0 node test/vscode/runSmoke.js` (oldest supported); `node test/vscode/runUpgrade.js --from <old .vsix|folder>` (upgrade). Extension storage is in-memory during VS Code tests.
- Real-model trial in VS Code: `node test/vscode/runSmoke.js --real qwen3.5:4b --vsix omni-agent-<ver>.vsix` (OMNI_REAL_ONLY=<regex> for a subset). Ad-hoc scorecards must pass `python: await detectPython()`.
- Never cloud models: user rule, local models only.
- Real-model check: `qwen3.5:4b` is installed in the user's Ollama (start with `ollama serve`, stop it afterwards).
- VS Code webviews block media playback without a click and disable WebCodecs audio encoders; never rely on MediaRecorder/AudioContext playback.
- Small models send near-miss tool args: normalise known variants, but never silently change meaning (see `normalizeStep`, `normalizeSpec`).

## Topics
- `PLAN.md`: the build plan; read before starting or finishing a step.
- `reports/MODEL_CARDS.md`, `reports/report.html`: model cards + evaluation report for the supervisor (2026-12-21).
- `history/`: what happened and why, one file per day; `history/SUMMARY.md` is one line per month. Search it, don't read it all (see RULES.md).
