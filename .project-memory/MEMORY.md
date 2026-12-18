# Project memory
Shared memory for this folder. Before editing anything in `.project-memory/`, read `.project-memory/RULES.md`.
Asked about the project's past? If the answer isn't below or in a topic file, search `.project-memory/history/` for the key words before saying it isn't recorded.

## Overview
VS Code extension (Cline-like): user configures any local model (Ollama/LM Studio/OpenAI-compatible) or remote API, for coding, data analysis, charts, voice cloning, 2D-to-3D, ad content (text/image/carousel/video), MCP servers. Code: `src/` (TS, esbuild), UI `media/`, tests `test/`.

## Current work
- Goal: take Omni Agent to a production-grade, publishable extension (v0.5.0 preview)
- Plan: `PLAN.md` phases 1–4 done; now release hardening
- Done: security (workspace trust, symlink-safe paths, user-only risky settings), retries/backoff + stall timeout, chat persistence, a11y, lint, fuzz/perf tests, real MCP+model test, full-chat + Restricted-Mode VS Code tests, CI/release workflows, marketplace README/CHANGELOG/SECURITY/icon, lazy activation; git repo with commits
- In progress: nothing
- Next: 1. User must provide: GitHub repo URL (for package.json repository + pushing so CI runs), Marketplace publisher id + VSCE_PAT, optional OVSX_PAT. 2. Then set publisher in package.json, push, tag v0.5.0 → release workflow publishes.
- Blockers / open questions: publishing is outward-facing — needs the user's accounts and explicit go-ahead.
- Updated: 2026-12-18, Claude

## Rules & gotchas
- Don't start a new phase until the user explicitly asks. Never publish/push without explicit go-ahead.
- Files must stay LF (.gitattributes); Edit tool on Windows may write CRLF — check with node, not grep.
- Scorecard from CLI: see `src/core/eval/scorecard.ts` `runScorecard`; in VS Code: "Omni Agent: Run Model Scorecard" / "Run Self-Test".
- Quality gates: `npm run lint`, `npm run typecheck`, `npm test` (96), `npm run test:vscode` (normal + --restricted), `npm run coverage`.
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
