import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';

export interface KernelResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  result: string | null;
  error: string | null;
  figures: string[];
}

export interface KernelOptions {
  python: string;
  scriptPath: string;
  cwd: string;
  figureDir: string;
  log?: (msg: string) => void;
}

const MARK = '\x1eOMNI';

/** A persistent Python process (variables survive between run_python calls, like a notebook). */
export class PythonKernel {
  private proc?: ChildProcessWithoutNullStreams;
  private buf = '';
  private seq = 0;
  private waiters = new Map<number, (r: any) => void>();
  private ready?: Promise<string>;
  private queue: Promise<unknown> = Promise.resolve();
  version?: string;

  constructor(private opts: KernelOptions) {}

  get running(): boolean {
    return !!this.proc && this.proc.exitCode === null;
  }

  private start(): Promise<string> {
    if (this.ready && this.running) return this.ready;
    this.ready = new Promise<string>((resolve, reject) => {
      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = spawn(this.opts.python, ['-u', this.opts.scriptPath, this.opts.figureDir], {
          cwd: this.opts.cwd,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', MPLBACKEND: 'Agg', PYTHONUNBUFFERED: '1' },
          windowsHide: true,
        });
      } catch (e) {
        reject(e);
        return;
      }
      this.proc = proc;
      this.buf = '';
      this.waiters.set(0, (r) => {
        this.version = r.python;
        resolve(r.python);
      });
      // Events from a process we already killed (timeout/cancel) must not touch the new session: on
      // Linux/macOS the old process's 'exit' can arrive after the restart and used to wipe its waiters (hang).
      const current = () => this.proc === proc;
      proc.stdout.on('data', (d: Buffer) => current() && this.onData(d.toString('utf8')));
      proc.stderr.on('data', (d: Buffer) => this.opts.log?.(`[python] ${d.toString('utf8').trimEnd()}`));
      proc.on('error', (e: NodeJS.ErrnoException) => {
        if (!current()) return;
        const msg = e.code === 'ENOENT'
          ? `Python was not found ("${this.opts.python}"). Install Python 3 with pandas, or set omniAgent.pythonPath.`
          : `Could not start Python: ${e.message}`;
        this.failAll(msg);
        reject(new Error(msg));
      });
      proc.on('exit', (code) => {
        if (!current()) return;
        this.failAll(`Python session exited (code ${code}). Variables were lost; re-run earlier steps if needed.`);
        reject(new Error(`Python exited with code ${code} during startup`));
      });
    });
    return this.ready;
  }

  private onData(text: string) {
    this.buf += text;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).replace(/\r$/, '');
      this.buf = this.buf.slice(nl + 1);
      const at = line.indexOf(MARK);
      if (at < 0) {
        if (line.trim()) this.opts.log?.(`[python stdout] ${line}`);
        continue;
      }
      try {
        const msg = JSON.parse(line.slice(at + MARK.length));
        const w = this.waiters.get(msg.id);
        if (w) {
          this.waiters.delete(msg.id);
          w(msg);
        }
      } catch {
        /* ignore malformed */
      }
    }
  }

  private failAll(error: string) {
    for (const [id, w] of this.waiters) {
      if (id !== 0) w({ ok: false, stdout: '', stderr: '', result: null, error, figures: [] });
    }
    this.waiters.clear();
  }

  /** Run code; calls are serialised. On timeout/abort the session is restarted. */
  run(code: string, timeoutMs = 120_000, signal?: AbortSignal): Promise<KernelResult> {
    const job = this.queue.then(() => this.runNow(code, timeoutMs, signal));
    this.queue = job.catch(() => {});
    return job;
  }

  private async runNow(code: string, timeoutMs: number, signal?: AbortSignal): Promise<KernelResult> {
    await this.start();
    const id = ++this.seq;
    return new Promise<KernelResult>((resolve) => {
      const finish = (r: KernelResult) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(r);
      };
      const kill = (why: string) => {
        this.waiters.delete(id);
        this.dispose();
        finish({ ok: false, stdout: '', stderr: '', result: null, error: `${why} The Python session was restarted, so variables were lost.`, figures: [] });
      };
      const timer = setTimeout(() => kill(`Timed out after ${Math.round(timeoutMs / 1000)}s.`), timeoutMs);
      const onAbort = () => kill('Cancelled.');
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.set(id, (r) => finish({ ok: !!r.ok, stdout: r.stdout ?? '', stderr: r.stderr ?? '', result: r.result ?? null, error: r.error ?? null, figures: r.figures ?? [] }));
      this.proc!.stdin.write(JSON.stringify({ id, code }) + '\n');
    });
  }

  dispose(): void {
    const p = this.proc;
    this.proc = undefined;
    this.ready = undefined;
    if (p && p.exitCode === null) {
      if (process.platform === 'win32' && p.pid) spawn('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true });
      else p.kill('SIGKILL');
    }
  }
}

export function formatKernelResult(r: KernelResult): string {
  const parts: string[] = [];
  if (r.stdout.trim()) parts.push(`stdout:\n${r.stdout.trimEnd()}`);
  if (r.result !== null) parts.push(`result:\n${r.result}`);
  if (r.stderr.trim()) parts.push(`stderr:\n${r.stderr.trimEnd()}`);
  if (r.error) parts.push(`ERROR:\n${r.error.trimEnd()}`);
  if (r.figures.length) parts.push(`figures saved and shown to the user:\n${r.figures.join('\n')}`);
  return parts.join('\n\n') || '(ran successfully, no output)';
}
