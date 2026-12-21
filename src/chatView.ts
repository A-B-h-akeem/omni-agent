import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Agent } from './core/agent';
import { createDataTools } from './core/data/dataTools';
import { createMediaTools, MediaHost } from './core/media/mediaTools';
import { McpManager } from './core/mcp';
import { PythonKernel } from './core/python';
import { systemPrompt } from './core/prompts';
import { AgentMode, ApprovalKind, ApprovalRequest, createWorkspaceTools } from './core/tools/workspaceTools';
import { ChatMessage } from './core/types';
import { ProviderStore } from './providerStore';
import { EngineStore } from './engineStore';
import { VizPanel } from './vizPanel';

const MODES: AgentMode[] = ['code', 'ask', 'data', 'viz', 'voice', '3d', 'ads'];

export const PROPOSED_SCHEME = 'omni-agent-proposed';

/** Serves proposed file contents so writes can be reviewed in VS Code's diff editor. */
export class ProposedContentProvider implements vscode.TextDocumentContentProvider {
  private docs = new Map<string, string>();
  set(uri: vscode.Uri, content: string) {
    this.docs.set(uri.toString(), content);
  }
  delete(uri: vscode.Uri) {
    this.docs.delete(uri.toString());
  }
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.docs.get(uri.toString()) ?? '';
  }
}

const AUTO_APPROVE_KEYS: Record<ApprovalKind, string> = {
  write: 'writeFiles',
  command: 'runCommands',
  mcp: 'mcpTools',
  media: 'mediaGeneration',
};

export class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'omniAgent.chatView';

  private view?: vscode.WebviewView;
  private agent = new Agent();
  private mode: AgentMode = 'code';
  private abort?: AbortController;
  private busy = false;
  private approvals = new Map<string, (ok: boolean) => void>();
  private seq = 0;
  private kernel?: PythonKernel;

  constructor(
    private ctx: vscode.ExtensionContext,
    private store: ProviderStore,
    private mcp: McpManager,
    private log: vscode.LogOutputChannel,
    private proposed: ProposedContentProvider,
    private viz: VizPanel,
    private engines: EngineStore,
  ) {
    this.restore();
  }

  // ---- chat history: the model's context and the visible transcript survive window reloads
  private static readonly STORE_KEY = 'omniAgent.chat.v1';
  private transcript: any[] = [];
  private turnLog?: any[];

  private restore(): void {
    const saved = this.ctx.workspaceState.get<{ messages: ChatMessage[]; transcript: any[] }>(ChatViewProvider.STORE_KEY);
    if (saved?.messages?.length) {
      this.agent.messages = saved.messages;
      this.transcript = saved.transcript ?? [];
    }
  }

  private persist(): void {
    // Keep the newest whole turns within a size budget (workspaceState is not meant for huge blobs).
    const dropOldestTurn = <T>(xs: T[], isStart: (x: T) => boolean) => {
      const next = xs.findIndex((x, i) => i > 0 && isStart(x));
      return next > 0 ? xs.slice(next) : [];
    };
    let transcript = this.transcript;
    while (transcript.length && JSON.stringify(transcript).length > 1_500_000) transcript = dropOldestTurn(transcript, (e) => e.type === 'user');
    let messages = this.agent.messages;
    while (messages.length && JSON.stringify(messages).length > 2_000_000) messages = dropOldestTurn(messages, (m) => m.role === 'user');
    this.transcript = transcript;
    this.ctx.workspaceState.update(ChatViewProvider.STORE_KEY, { messages, transcript }).then(undefined, (e) => this.log.error(`saving chat: ${e}`));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.log.error(String(e))));
  }

  /** Messages posted to the webview are also recorded here while an integration test runs. */
  private testSink?: any[];

  private post(msg: unknown): void {
    this.testSink?.push(msg);
    if (this.turnLog && (msg as any)?.type !== 'state') this.turnLog.push(msg);
    this.view?.webview.postMessage(msg);
  }

  /** Integration-test entry point: runs one chat turn exactly like the UI does and returns what the UI would receive. */
  /** Test hook: load a saved chat (e.g. one written by an older version) the way a window reload does. */
  async restoreForTest(saved: unknown): Promise<void> {
    await this.ctx.workspaceState.update(ChatViewProvider.STORE_KEY, saved);
    this.restore();
  }

  async runTurnForTest(text: string, mode: AgentMode): Promise<any[]> {
    this.mode = mode;
    this.testSink = [];
    try {
      await this.send(text);
      return this.testSink;
    } finally {
      this.testSink = undefined;
    }
  }

  postState(): void {
    const active = this.store.active();
    this.post({
      type: 'state',
      providers: this.store.list().map((p) => ({ id: p.id, label: p.label ?? p.id, local: !!p.local, model: p.model })),
      activeId: active?.id,
      mode: this.mode,
      busy: this.busy,
      privacyMode: this.store.privacyMode(),
      mcp: this.mcp.status,
      hasWorkspace: !!vscode.workspace.workspaceFolders?.length,
      trusted: vscode.workspace.isTrusted,
    });
  }

  newChat(): void {
    this.stop();
    this.agent.reset();
    this.kernel?.dispose(); // fresh Python variables for a fresh chat
    this.kernel = undefined;
    this.transcript = [];
    this.ctx.workspaceState.update(ChatViewProvider.STORE_KEY, undefined).then(undefined, () => {});
    this.post({ type: 'clear' });
  }

  dispose(): void {
    this.stop();
    this.kernel?.dispose();
  }

  private getKernel(root: string): PythonKernel {
    if (!this.kernel) {
      const configured = vscode.workspace.getConfiguration('omniAgent').get<string>('pythonPath')?.trim();
      this.kernel = new PythonKernel({
        python: configured || (process.platform === 'win32' ? 'python' : 'python3'),
        scriptPath: vscode.Uri.joinPath(this.ctx.extensionUri, 'resources', 'omni_kernel.py').fsPath,
        cwd: root,
        figureDir: vscode.Uri.joinPath(this.ctx.globalStorageUri, 'figures').fsPath,
        log: (m) => this.log.info(m),
      });
    }
    return this.kernel;
  }

  stop(): void {
    this.abort?.abort();
    for (const resolve of this.approvals.values()) resolve(false);
    this.approvals.clear();
  }

  private async onMessage(m: any): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.postState();
        if (this.transcript.length) this.post({ type: 'restore', events: this.transcript });
        break;
      case 'send':
        await this.send(String(m.text ?? ''));
        break;
      case 'stop':
        this.stop();
        break;
      case 'newChat':
        this.newChat();
        break;
      case 'selectProvider':
        await this.store.setActive(m.id);
        this.postState();
        break;
      case 'selectMode': {
        this.mode = MODES.includes(m.mode) ? m.mode : 'code';
        const mapped = vscode.workspace.getConfiguration('omniAgent').get<Record<string, string>>('taskModels')?.[this.mode];
        if (mapped && this.store.get(mapped)) await this.store.setActive(mapped);
        this.postState();
        break;
      }
      case 'approve': {
        const resolve = this.approvals.get(m.id);
        this.approvals.delete(m.id);
        resolve?.(!!m.approved);
        break;
      }
      case 'command':
        if (typeof m.command === 'string' && m.command.startsWith('omniAgent.')) {
          await vscode.commands.executeCommand(m.command);
        }
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(String(m.text ?? ''));
        break;
      case 'insert': {
        const editor = vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors[0];
        if (!editor) {
          vscode.window.showWarningMessage('Open a file to insert the code into.');
          return;
        }
        await editor.edit((b) => b.replace(editor.selection, String(m.text ?? '')));
        break;
      }
    }
  }

  private async send(text: string): Promise<void> {
    if (this.busy || !text.trim()) return;
    const cfg = this.store.active();
    if (!cfg) {
      this.post({ type: 'error', message: 'No model configured yet. Click "Add model" to connect a local or remote model.' });
      return;
    }

    this.busy = true;
    this.abort = new AbortController();
    this.postState();
    this.turnLog = [{ type: 'user', text }];
    this.post({ type: 'assistantStart', model: cfg.label ?? cfg.id, local: !!cfg.local });

    try {
      const provider = await this.store.create(cfg);
      const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const host: MediaHost = {
        root,
        isAutoApproved: (kind) =>
          !!vscode.workspace.getConfiguration('omniAgent').get<Record<string, boolean>>('autoApprove')?.[AUTO_APPROVE_KEYS[kind]],
        approve: (req) => this.requestApproval(req),
        getDiagnostics: (abs) => formatDiagnostics(abs),
        onFileWritten: (abs) => {
          vscode.commands.executeCommand('vscode.open', vscode.Uri.file(abs), { preview: true, preserveFocus: true }).then(undefined, () => {});
        },
        viz: this.viz,
        engine: (cap, id) => this.engines.resolve(cap, id),
        engineSummary: () => this.engines.summary(),
        renderMedia: (req) => this.viz.renderMedia(req),
        python: root ? () => this.getKernel(root) : undefined,
        onFigures: (paths) => {
          for (const p of paths) {
            vscode.commands.executeCommand('vscode.open', vscode.Uri.file(p), { viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: true }).then(undefined, () => {});
          }
        },
      };
      // Restricted Mode (untrusted folder): read-only tools only — no writes, commands, Python, media or MCP.
      const trusted = vscode.workspace.isTrusted;
      const effectiveMode = trusted ? this.mode : 'ask';
      const tools = createWorkspaceTools(host, effectiveMode);
      if (trusted) {
        if (this.mode === 'data' || this.mode === 'viz') createDataTools(host).forEach((t) => tools.add(t));
        if (this.mode === 'voice' || this.mode === '3d' || this.mode === 'ads') createMediaTools(host, this.mode).forEach((t) => tools.add(t));
        this.mcp.asTools(host).forEach((t) => tools.add(t));
      } else {
        this.post({ type: 'notice', text: 'This folder is not trusted (Restricted Mode), so the agent can only read files and answer questions. Trust the folder to enable edits, commands and tools.' });
      }

      const prompt = systemPrompt(effectiveMode, {
        root,
        os: `${os.type()} ${os.release()} (${process.platform})`,
        shell: process.platform === 'win32' ? 'Windows PowerShell' : '/bin/sh',
        date: new Date().toISOString().slice(0, 10),
        mcpServers: this.mcp.status.filter((s) => s.ok).map((s) => s.name),
      });

      const stats = await this.agent.run(
        withEditorContext(text, root),
        {
          provider,
          config: cfg,
          tools,
          systemPrompt: prompt,
          maxSteps: vscode.workspace.getConfiguration('omniAgent').get<number>('maxSteps') ?? 25,
          signal: this.abort.signal,
        },
        {
          onText: (t) => this.post({ type: 'delta', text: t }),
          onReasoning: (t) => this.post({ type: 'reasoning', text: t }),
          onToolCall: (c) => this.post({ type: 'toolCall', id: c.id, name: c.name, args: c.arguments }),
          onToolResult: (c, r) => this.post({ type: 'toolResult', id: c.id, ok: r.ok, output: r.output.slice(0, 4000) }),
          onNotice: (msg) => this.post({ type: 'notice', text: msg }),
        },
      );
      this.log.info(`Run finished on ${cfg.id}: ${JSON.stringify(stats)}`);
      this.post({ type: 'done', stats });
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      this.log.error(`Run failed on ${cfg.id}: ${message}`);
      this.post({ type: 'error', message });
    } finally {
      if (this.turnLog) {
        this.transcript.push(...this.turnLog);
        this.turnLog = undefined;
        this.persist();
      }
      this.busy = false;
      this.abort = undefined;
      this.stop();
      this.postState();
    }
  }

  private async requestApproval(req: ApprovalRequest): Promise<boolean> {
    const id = `ap${++this.seq}`;
    let diff: { left: vscode.Uri; right: vscode.Uri } | undefined;

    if (req.kind === 'write' && req.path && req.newContent !== undefined) {
      const name = path.basename(req.path);
      const right = vscode.Uri.from({ scheme: PROPOSED_SCHEME, path: `/${id}/${name}` });
      this.proposed.set(right, req.newContent);
      let left = vscode.Uri.file(req.path);
      if (!req.oldContent) {
        left = vscode.Uri.from({ scheme: PROPOSED_SCHEME, path: `/${id}-empty/${name}` });
        this.proposed.set(left, '');
      }
      diff = { left, right };
      vscode.commands
        .executeCommand('vscode.diff', left, right, `${name}: proposed change (Omni Agent)`, { preview: true, preserveFocus: true })
        .then(undefined, () => {});
    }

    this.view?.show?.(true);
    this.post({ type: 'approval', id, kind: req.kind, title: req.title, detail: req.detail });

    const ok = await new Promise<boolean>((resolve) => this.approvals.set(id, resolve));
    this.post({ type: 'approvalResolved', id, approved: ok });

    if (diff) {
      await closeDiffTabs(diff.right);
      this.proposed.delete(diff.right);
      if (diff.left.scheme === PROPOSED_SCHEME) this.proposed.delete(diff.left);
    }
    return ok;
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join('');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js'));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Omni Agent</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

async function closeDiffTabs(right: vscode.Uri): Promise<void> {
  const tabs = vscode.window.tabGroups.all
    .flatMap((g) => g.tabs)
    .filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === right.toString());
  if (tabs.length) await vscode.window.tabGroups.close(tabs).then(undefined, () => {});
}

function formatDiagnostics(abs?: string): string {
  const entries: [vscode.Uri, readonly vscode.Diagnostic[]][] = abs
    ? [[vscode.Uri.file(abs), vscode.languages.getDiagnostics(vscode.Uri.file(abs))]]
    : vscode.languages.getDiagnostics();
  const lines: string[] = [];
  for (const [uri, diags] of entries) {
    for (const d of diags) {
      if (d.severity > vscode.DiagnosticSeverity.Warning) continue;
      const sev = d.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning';
      lines.push(`${vscode.workspace.asRelativePath(uri)}:${d.range.start.line + 1}:${d.range.start.character + 1} ${sev}: ${d.message}`);
      if (lines.length >= 150) return lines.join('\n') + '\n… (more problems omitted)';
    }
  }
  return lines.join('\n');
}

/** Adds the active file and current selection so "fix this" / "explain this" just work. */
function withEditorContext(text: string, root?: string): string {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== 'file') return text;
  const rel = root ? path.relative(root, editor.document.uri.fsPath).split(path.sep).join('/') : editor.document.uri.fsPath;
  const sel = editor.selection;
  if (sel.isEmpty) return `${text}\n\n[Context: the user has ${rel} open in the editor.]`;
  const selected = editor.document.getText(sel);
  if (selected.length > 20_000) return `${text}\n\n[Context: the user has ${rel} open, lines ${sel.start.line + 1}-${sel.end.line + 1} selected.]`;
  return `${text}\n\n[Context: selected code in ${rel}, lines ${sel.start.line + 1}-${sel.end.line + 1}:]\n\`\`\`${editor.document.languageId}\n${selected}\n\`\`\``;
}
