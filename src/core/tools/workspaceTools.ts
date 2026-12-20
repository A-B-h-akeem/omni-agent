import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Tool, ToolContext, ToolRegistry, truncateMiddle } from './registry';

export type ApprovalKind = 'write' | 'command' | 'mcp' | 'media';

export interface ApprovalRequest {
  kind: ApprovalKind;
  title: string;
  detail: string;
  /** For writes: absolute path plus old/new content so the UI can show a diff. */
  path?: string;
  oldContent?: string;
  newContent?: string;
}

export interface ToolHost {
  /** Absolute workspace root, or undefined when no folder is open. */
  root: string | undefined;
  isAutoApproved(kind: ApprovalKind): boolean;
  approve(req: ApprovalRequest): Promise<boolean>;
  /** Optional: compiler/linter problems from the editor. */
  getDiagnostics?(absPath?: string): string;
  /** Called after a file is written (e.g. to open it in the editor). */
  onFileWritten?(absPath: string): void;
}

/** code: coding agent · ask: read-only Q&A · data: cleanup/analysis · viz: charts & diagrams · voice/3d/ads: media */
export type AgentMode = 'code' | 'ask' | 'data' | 'viz' | 'voice' | '3d' | 'ads';

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'out', 'build', '.venv', 'venv', '__pycache__', '.next', 'target', '.idea', '.gradle', 'bin', 'obj',
]);

export function createWorkspaceTools(host: ToolHost, mode: AgentMode): ToolRegistry {
  const tools: Tool[] = [listFiles(host), readFile(host), searchFiles(host)];
  if (host.getDiagnostics) tools.push(diagnostics(host));
  if (mode === 'code') tools.push(writeFile(host), editFile(host), runCommand(host));
  else if (mode !== 'ask') tools.push(writeFile(host)); // reports, scripts, ad copy
  return new ToolRegistry(tools);
}

// ---------------------------------------------------------------- helpers

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

/** Real path of `p`, or of its nearest existing ancestor (for files that do not exist yet). */
function realpathOfExisting(p: string): string {
  let cur = p;
  const rest: string[] = [];
  while (true) {
    try {
      return path.join(realpathSync.native(cur), ...rest.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Resolve a model-supplied path and refuse anything outside the workspace,
 * including escapes through symlinks/junctions inside the workspace.
 */
export function resolveInWorkspace(host: ToolHost, p: string | undefined): string {
  if (!host.root) throw new Error('No folder is open in VS Code. Open a folder first.');
  const raw = p && p.trim() ? p.trim() : '.';
  if (raw.includes('\0')) throw new Error('Invalid path.');
  // Characters Windows forbids in file names would otherwise surface as a misleading "not found".
  const bad = process.platform === 'win32' ? /[<>"|?*]|:(?<!^[A-Za-z]:)/.exec(raw.replace(/^[A-Za-z]:/, '')) : null;
  if (bad) throw new Error(`Invalid character "${bad[0]}" in path "${p}" — file names cannot contain < > : " | ? *`);
  const abs = path.resolve(host.root, raw);
  const outside = () => new Error(`Path "${p}" is outside the workspace; only files inside ${host.root} are allowed.`);
  if (!isInside(host.root, abs)) throw outside();
  if (!isInside(realpathOfExisting(host.root), realpathOfExisting(abs))) throw outside();
  return abs;
}

function relPath(host: ToolHost, abs: string): string {
  return path.relative(host.root!, abs).split(path.sep).join('/') || '.';
}

export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') re += '(';
    else if (c === '}') re += ')';
    else if (c === ',') re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

function matchesGlob(rel: string, glob: string | undefined): boolean {
  if (!glob) return true;
  const re = globToRegExp(glob);
  return glob.includes('/') ? re.test(rel) : re.test(rel.split('/').pop()!);
}

async function* walk(dir: string, signal?: AbortSignal): AsyncGenerator<string> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (signal?.aborted) return;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!IGNORED_DIRS.has(e.name)) yield* walk(full, signal);
    } else if (e.isFile()) {
      yield full;
    }
  }
}

async function readText(abs: string): Promise<string> {
  const buf = await fs.readFile(abs);
  if (buf.subarray(0, 8000).includes(0)) throw new Error('File looks binary; refusing to read it as text.');
  return buf.toString('utf8');
}

async function exists(abs: string): Promise<boolean> {
  try {
    await fs.access(abs);
    return true;
  } catch {
    return false;
  }
}

async function approveOrThrow(host: ToolHost, req: ApprovalRequest): Promise<void> {
  if (host.isAutoApproved(req.kind)) return;
  if (!(await host.approve(req))) throw new Error('The user rejected this action. Ask what they would like instead.');
}

// ------------------------------------------------------------------ tools

function listFiles(host: ToolHost): Tool {
  return {
    spec: {
      name: 'list_files',
      description: 'List files and folders in a workspace directory. Use recursive=true to see the whole tree (common build/dependency folders are skipped).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory relative to the workspace root. Default "."' },
          recursive: { type: 'boolean', description: 'List all nested files. Default false.' },
        },
      },
    },
    async run(args, ctx) {
      const dir = resolveInWorkspace(host, args.path);
      if (!args.recursive) {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        return (
          entries
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
            .join('\n') || '(empty directory)'
        );
      }
      const out: string[] = [];
      for await (const f of walk(dir, ctx.signal)) {
        out.push(relPath(host, f));
        if (out.length >= 1000) {
          out.push('… (stopped at 1000 files; narrow the path)');
          break;
        }
      }
      return out.join('\n') || '(no files)';
    },
  };
}

function readFile(host: ToolHost): Tool {
  return {
    spec: {
      name: 'read_file',
      description: 'Read a text file. Returns lines prefixed with line numbers. Optionally read only a line range.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root.' },
          start_line: { type: 'number', description: '1-based first line (optional).' },
          end_line: { type: 'number', description: '1-based last line, inclusive (optional).' },
        },
        required: ['path'],
      },
    },
    async run(args) {
      const abs = resolveInWorkspace(host, args.path);
      const lines = (await readText(abs)).split(/\r?\n/);
      const start = Math.max(1, Number(args.start_line) || 1);
      const end = Math.min(lines.length, Number(args.end_line) || Math.min(lines.length, start + 1999));
      const width = String(end).length;
      const body = lines
        .slice(start - 1, end)
        .map((l, i) => `${String(start + i).padStart(width)}| ${l}`)
        .join('\n');
      const more = end < lines.length ? `\n… (${lines.length - end} more lines; use start_line to continue)` : '';
      return `${relPath(host, abs)} (${lines.length} lines)\n${body}${more}`;
    },
  };
}

function searchFiles(host: ToolHost): Tool {
  return {
    spec: {
      name: 'search_files',
      description: 'Search file contents in the workspace with a regular expression. Returns matching lines as path:line: text.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'JavaScript regular expression (case-insensitive).' },
          path: { type: 'string', description: 'Directory to search, relative to the root. Default "."' },
          file_glob: { type: 'string', description: 'Only search files matching this glob, e.g. "*.py" or "src/**/*.ts".' },
        },
        required: ['pattern'],
      },
    },
    async run(args, ctx) {
      let re: RegExp;
      try {
        re = new RegExp(args.pattern, 'i');
      } catch (e) {
        throw new Error(`Invalid regex: ${(e as Error).message}`);
      }
      const dir = resolveInWorkspace(host, args.path);
      const out: string[] = [];
      for await (const f of walk(dir, ctx.signal)) {
        const rel = relPath(host, f);
        if (!matchesGlob(rel, args.file_glob)) continue;
        const stat = await fs.stat(f);
        if (stat.size > 1_000_000) continue;
        let text: string;
        try {
          text = await readText(f);
        } catch {
          continue;
        }
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i])) {
            out.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 300)}`);
            if (out.length >= 200) return out.join('\n') + '\n… (stopped at 200 matches; refine the pattern)';
          }
        }
      }
      return out.join('\n') || 'No matches.';
    },
  };
}

function diagnostics(host: ToolHost): Tool {
  return {
    spec: {
      name: 'get_diagnostics',
      description: 'Get compiler/linter errors and warnings that VS Code currently shows, for one file or the whole workspace. Use after editing code to check it.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'File path (optional; omit for all files).' } },
      },
    },
    async run(args) {
      const abs = args.path ? resolveInWorkspace(host, args.path) : undefined;
      return host.getDiagnostics!(abs) || 'No problems reported.';
    },
  };
}

function writeFile(host: ToolHost): Tool {
  return {
    spec: {
      name: 'write_file',
      description: 'Create a new file or completely overwrite an existing one with the given content. Prefer edit_file for small changes to existing files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root.' },
          content: { type: 'string', description: 'The full file content.' },
        },
        required: ['path', 'content'],
      },
    },
    async run(args) {
      if (typeof args.content !== 'string') throw new Error('"content" must be a string.');
      const abs = resolveInWorkspace(host, args.path);
      const existed = await exists(abs);
      const oldContent = existed ? await readText(abs) : '';
      await approveOrThrow(host, {
        kind: 'write',
        title: `${existed ? 'Overwrite' : 'Create'} ${relPath(host, abs)}`,
        detail: `${args.content.split('\n').length} lines`,
        path: abs,
        oldContent,
        newContent: args.content,
      });
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, args.content, 'utf8');
      host.onFileWritten?.(abs);
      return `${existed ? 'Updated' : 'Created'} ${relPath(host, abs)}.`;
    },
  };
}

export function applyEdit(content: string, oldStr: string, newStr: string, replaceAll: boolean): string {
  if (!oldStr) throw new Error('old_string must not be empty (use write_file to create files).');
  let o = oldStr;
  let n = newStr;
  if (!content.includes(o) && content.includes('\r\n') && o.includes('\n')) {
    // Model sent \n line endings for a CRLF file.
    o = o.replace(/\r?\n/g, '\r\n');
    n = n.replace(/\r?\n/g, '\r\n');
  }
  const count = content.split(o).length - 1;
  if (count === 0) throw new Error('old_string was not found. Read the file again and copy the exact text, including whitespace.');
  if (count > 1 && !replaceAll) {
    throw new Error(`old_string matches ${count} places. Include more surrounding lines to make it unique, or set replace_all=true.`);
  }
  return replaceAll ? content.split(o).join(n) : content.replace(o, () => n);
}

function editFile(host: ToolHost): Tool {
  return {
    spec: {
      name: 'edit_file',
      description: 'Replace an exact piece of text in an existing file. old_string must match the file exactly (whitespace included) and be unique unless replace_all is true.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the workspace root.' },
          old_string: { type: 'string', description: 'Exact text to replace.' },
          new_string: { type: 'string', description: 'Replacement text.' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence. Default false.' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
    async run(args) {
      const abs = resolveInWorkspace(host, args.path);
      if (!(await exists(abs))) throw new Error(`File not found: ${args.path}. Use write_file to create it.`);
      const oldContent = await readText(abs);
      const newContent = applyEdit(oldContent, String(args.old_string ?? ''), String(args.new_string ?? ''), !!args.replace_all);
      await approveOrThrow(host, {
        kind: 'write',
        title: `Edit ${relPath(host, abs)}`,
        detail: 'Replace text',
        path: abs,
        oldContent,
        newContent,
      });
      await fs.writeFile(abs, newContent, 'utf8');
      host.onFileWritten?.(abs);
      return `Edited ${relPath(host, abs)}.`;
    },
  };
}

function runCommand(host: ToolHost): Tool {
  const shellName = process.platform === 'win32' ? 'Windows PowerShell' : 'bash/sh';
  return {
    spec: {
      name: 'run_command',
      description: `Run a shell command in the workspace (${shellName}) and return its output and exit code. Use for builds, tests, installs, git. Do not start long-running servers.`,
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command line to run.' },
          cwd: { type: 'string', description: 'Working directory relative to the root. Default "."' },
          timeout_sec: { type: 'number', description: 'Kill after this many seconds. Default 120.' },
        },
        required: ['command'],
      },
    },
    async run(args, ctx) {
      const command = String(args.command ?? '').trim();
      if (!command) throw new Error('"command" is empty.');
      const cwd = resolveInWorkspace(host, args.cwd);
      await approveOrThrow(host, { kind: 'command', title: 'Run command', detail: `${command}\n(in ${relPath(host, cwd)})` });
      const r = await execShell(command, cwd, (Number(args.timeout_sec) || 120) * 1000, ctx);
      return `Exit code: ${r.code}${r.timedOut ? ' (timed out)' : ''}\n${truncateMiddle(r.output, 20_000) || '(no output)'}`;
    },
  };
}

/** PowerShell -Command otherwise reports 1 for any failed native program; keep the real exit code. */
function withPowerShellExitCode(command: string): string {
  return `${command}\n$__omniOk = $?; $__omniCode = $LASTEXITCODE\nif ($__omniCode) { exit $__omniCode } elseif (-not $__omniOk) { exit 1 } else { exit 0 }`;
}

export function execShell(
  command: string,
  cwd: string,
  timeoutMs: number,
  ctx: ToolContext,
): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    const child =
      process.platform === 'win32'
        ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', withPowerShellExitCode(command)], { cwd, windowsHide: true })
        : spawn('/bin/sh', ['-c', command], { cwd });
    let output = '';
    let timedOut = false;
    const onData = (d: Buffer) => {
      output += d.toString('utf8');
      if (output.length > 2_000_000) output = output.slice(-1_000_000);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const kill = () => {
      if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => kill();
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
      resolve({ code, output, timedOut });
    });
  });
}
