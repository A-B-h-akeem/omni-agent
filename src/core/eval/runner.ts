import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Agent } from '../agent';
import { createDataTools } from '../data/dataTools';
import { encodeWav } from '../media/audio';
import { createMediaTools, MediaHost } from '../media/mediaTools';
import { systemPrompt } from '../prompts';
import { ToolContext, ToolOutcome, ToolRegistry } from '../tools/registry';
import { createWorkspaceTools } from '../tools/workspaceTools';
import { LLMProvider, ProviderConfig } from '../types';
import { BenchTask, Capture, GradeContext, RecordedCall, scoreChecks, TaskResult } from './types';

/** Records every tool call so graders can inspect what the model actually did. */
class RecordingRegistry extends ToolRegistry {
  calls: RecordedCall[] = [];
  async execute(name: string, argsJson: string, ctx: ToolContext): Promise<ToolOutcome> {
    const out = await super.execute(name, argsJson, ctx);
    let args: any = argsJson;
    try {
      args = JSON.parse(argsJson || '{}');
    } catch {
      /* keep raw */
    }
    this.calls.push({ name, args, ok: out.ok, output: out.output.slice(0, 2000) });
    return out;
  }
}

/** Benchmarks auto-approve, but model-issued commands are limited to interpreters/test runners in the temp folder. */
const ALLOWED_CMD = /^\s*(python3?|py|node|npm (test|run test)|npx (jest|vitest|mocha)|pytest)\b/i;
const DENIED_CMD = /(\brm\b|\bdel\b|\berase\b|remove-item|rmdir|\brd\b|format|shutdown|curl|wget|invoke-webrequest|\biwr\b|start-process|set-content|out-file|\.\.[\\/]|[a-z]:\\|\/etc\/|\$env:|\||&&|;|>)/i;
export function benchCommandAllowed(cmd: string): boolean {
  return ALLOWED_CMD.test(cmd) && !DENIED_CMD.test(cmd);
}

export interface RunnerOptions {
  python?: string;
  maxSteps?: number;
  /** Fails a task that runs longer than this (default task.timeoutSec ?? 300). */
  timeoutSec?: number;
  signal?: AbortSignal;
  onProgress?(msg: string): void;
  /** USD per 1M tokens, for cost estimates. */
  pricing?: { inputPerMTok: number; outputPerMTok: number };
}

export async function detectPython(): Promise<string | undefined> {
  for (const cmd of process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']) {
    const r = await execFile(cmd, ['--version'], os.tmpdir(), 10_000).catch(() => undefined);
    if (r && r.code === 0) return cmd;
  }
  return undefined;
}

export function execFile(cmd: string, args: string[], cwd: string, timeoutMs = 60_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    const t = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(t);
      resolve({ code, out });
    });
  });
}

export async function runTask(task: BenchTask, provider: LLMProvider, config: ProviderConfig, opts: RunnerOptions = {}): Promise<TaskResult> {
  const started = Date.now();
  const base: Omit<TaskResult, 'score' | 'checks' | 'durationMs'> = { id: task.id, category: task.category, title: task.title };
  if (task.requires?.includes('python') && !opts.python) {
    return { ...base, score: 0, checks: [], skipped: 'Python is not installed', durationMs: 0 };
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omni-bench-${task.id}-`));
  const exec = (cmd: string, args: string[], ms?: number) => execFile(cmd, args, dir, ms ?? 60_000);
  try {
    for (const [rel, content] of Object.entries(task.files ?? {})) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), content);
    }
    await task.setup?.(dir, { exec, python: opts.python ?? 'python' });

    const renders: any[] = [];
    // Headless stand-ins for the Views panel and media engines (speech engine returns a tone).
    const host: MediaHost = {
      root: dir,
      isAutoApproved: (kind) => kind !== 'command',
      approve: async (req) => (req.kind === 'command' ? benchCommandAllowed(req.detail.split('\n')[0]) : true),
      viz: {
        render: async (req) => {
          renders.push(req);
          return { ok: true };
        },
      },
      python: undefined,
      engine: async (cap) =>
        cap === 'tts' || cap === 'voice-clone'
          ? ({
              cfg: { id: 'bench-voice', label: 'Benchmark voice engine', kind: 'command', capabilities: ['tts', 'voice-clone'], local: true },
              speak: async (r: any) => ({ data: encodeWav(Float32Array.from({ length: 16000 * Math.max(1, r.text.split(/\s+/).length / 2.5) }, (_, i) => 0.3 * Math.sin(i / 6)), 16000), ext: 'wav' }),
              cloneVoice: async () => ({ voiceId: '', zeroShot: true }),
            } as any)
          : undefined,
      engineSummary: () => 'bench-voice [tts, voice-clone] (local)',
      renderMedia: async (req) => {
        renders.push(req);
        if (req.kind === 'carousel') return { ok: true, images: req.slides.map(() => 'data:image/png;base64,iVBORw0KGgo=') };
        return { ok: true };
      },
    };

    const reg = new RecordingRegistry();
    createWorkspaceTools(host, task.mode).all().forEach((t) => reg.add(t));
    if (task.mode === 'data' || task.mode === 'viz') createDataTools(host).forEach((t) => reg.add(t));
    if (task.mode === 'voice' || task.mode === '3d' || task.mode === 'ads') createMediaTools(host, task.mode).forEach((t) => reg.add(t));
    task.tools?.().forEach((t) => reg.add(t));

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(), (opts.timeoutSec ?? task.timeoutSec ?? 300) * 1000);
    let finalText = '';
    const capture: Capture = { finalText: '', calls: reg.calls, renders };
    let error: string | undefined;
    try {
      const agent = new Agent();
      const stats = await agent.run(
        task.prompt,
        {
          provider,
          config,
          tools: reg,
          systemPrompt: systemPrompt(task.mode, { root: dir, os: `${os.type()} (${process.platform})`, shell: process.platform === 'win32' ? 'Windows PowerShell' : '/bin/sh', date: new Date().toISOString().slice(0, 10), mcpServers: [] }),
          maxSteps: opts.maxSteps ?? task.maxSteps ?? 12,
          signal: ac.signal,
        },
        {
          onText: (t) => (finalText += t),
          onToolCall: (c) => {
            finalText = ''; // only text after the last tool call counts as the answer
            opts.onProgress?.(`${task.id}: ${c.name}`);
          },
        },
      );
      capture.stats = stats;
      if (stats.stoppedReason === 'aborted') error = opts.signal?.aborted ? 'cancelled' : `timed out after ${opts.timeoutSec ?? task.timeoutSec ?? 300}s`;
    } catch (err) {
      error = (err as Error)?.message ?? String(err);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
    capture.finalText = finalText.trim();

    const ctx: GradeContext = {
      dir,
      capture,
      exec,
      python: opts.python ?? 'python',
      read: async (rel) => fs.readFile(path.join(dir, rel), 'utf8').catch(() => undefined),
    };
    const checks = await task.grade(ctx);
    const s = capture.stats;
    const costUsd = s && opts.pricing ? Math.round(((s.inputTokens * opts.pricing.inputPerMTok + s.outputTokens * opts.pricing.outputPerMTok) / 1e6) * 10000) / 10000 : undefined;
    return { ...base, score: scoreChecks(checks), checks, stats: s, error, durationMs: Date.now() - started, costUsd };
  } catch (err) {
    return { ...base, score: 0, checks: [], error: `benchmark error: ${(err as Error).message}`, durationMs: Date.now() - started };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

