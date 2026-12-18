import * as vscode from 'vscode';
import { RenderRequest, RenderResult, VizHost } from './core/data/dataTools';
import { MediaRender, MediaRenderResult } from './core/media/mediaTools';

const RENDER_TIMEOUT_MS = 30_000;

/**
 * The "Omni Agent: Views" editor panel. Renders Vega-Lite charts, Mermaid
 * diagrams and data tables, then reports back whether rendering succeeded
 * (so the agent can fix a broken chart itself) plus optional SVG/PNG exports.
 */
export class VizPanel implements VizHost {
  private panel?: vscode.WebviewPanel;
  private ready?: Promise<void>;
  private markReady?: () => void;
  private pending = new Map<string, (r: any) => void>();
  private seq = 0;

  constructor(private extensionUri: vscode.Uri, private log: vscode.LogOutputChannel) {}

  private ensurePanel(): Promise<void> {
    if (this.panel && this.ready) {
      this.panel.reveal(this.panel.viewColumn ?? vscode.ViewColumn.Beside, true);
      return this.ready;
    }
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel(
      'omniAgent.views',
      'Omni Agent: Views',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] },
    );
    this.ready = new Promise((r) => (this.markReady = r));
    this.panel.webview.html = this.html(this.panel.webview, media);
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m));
    this.panel.onDidDispose(() => {
      this.panel = undefined;
      this.ready = undefined;
      for (const resolve of this.pending.values()) resolve({ ok: false, error: 'The Views panel was closed.' });
      this.pending.clear();
    });
    return this.ready;
  }

  private async onMessage(m: any) {
    if (m.type === 'ready') this.markReady?.();
    else if (m.type === 'rendered') {
      const resolve = this.pending.get(m.id);
      this.pending.delete(m.id);
      const { type: _t, id: _i, ...result } = m;
      resolve?.({ ...result, ok: !!m.ok });
    } else if (m.type === 'saveImage') {
      const isSvg = m.format === 'svg';
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.workspace.workspaceFolders?.[0]
          ? vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, `${safeName(m.title)}.${m.format}`)
          : undefined,
        filters: isSvg ? { SVG: ['svg'] } : m.format === 'png' ? { PNG: ['png'] } : m.format === 'webm' || m.format === 'mkv' ? { Video: [m.format] } : m.format === 'glb' ? { '3D model': ['glb'] } : { JSON: ['json'], CSV: ['csv'] },
      });
      if (!target) return;
      const data = isSvg || m.format === 'json' || m.format === 'csv'
        ? Buffer.from(String(m.data), 'utf8')
        : Buffer.from(String(m.data).replace(/^data:[^,]+,/, ''), 'base64');
      await vscode.workspace.fs.writeFile(target, data);
      vscode.window.showInformationMessage(`Saved ${vscode.workspace.asRelativePath(target)}`);
    } else if (m.type === 'log') {
      this.log.info(`[views] ${m.text}`);
    }
  }

  render(req: RenderRequest): Promise<RenderResult> {
    return this.send(req, RENDER_TIMEOUT_MS);
  }

  /** Images, audio, 3D, carousels (rasterised to PNG), videos (recorded to WebM) and image decoding. */
  renderMedia(req: MediaRender): Promise<MediaRenderResult> {
    const ms = req.kind === 'video' ? (req.scenes.reduce((a, s) => a + s.durationSec, 0) + 90) * 1000 : 120_000;
    return this.send(req, ms);
  }

  private async send(req: unknown, timeoutMs: number): Promise<any> {
    await this.ensurePanel();
    const id = `r${++this.seq}`;
    return new Promise<any>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: `No render result after ${timeoutMs / 1000}s.` });
      }, timeoutMs);
      this.pending.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.panel!.webview.postMessage({ type: 'render', id, req });
    });
  }

  dispose() {
    this.panel?.dispose();
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join('');
    const uri = (...p: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...p));
    // Vega compiles expressions with Function() and Mermaid injects <style>, hence unsafe-eval / unsafe-inline (local scripts only).
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: blob:; media-src data: blob:; connect-src data: blob:; worker-src blob:; font-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource} 'unsafe-eval';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('viz.css')}">
<title>Omni Agent: Views</title>
</head>
<body>
<div id="bar"><select id="history" title="Previous views"></select><span class="spacer"></span><span id="actions"></span></div>
<div id="stage"><div class="placeholder">Charts, diagrams and tables created by Omni Agent appear here.</div></div>
<script nonce="${nonce}" src="${uri('vendor', 'vega.min.js')}"></script>
<script nonce="${nonce}" src="${uri('vendor', 'vega-lite.min.js')}"></script>
<script nonce="${nonce}" src="${uri('vendor', 'vega-embed.min.js')}"></script>
<script nonce="${nonce}" src="${uri('vendor', 'mermaid.min.js')}"></script>
<script nonce="${nonce}" src="${uri('vendor', 'model-viewer.min.js')}"></script>
<script nonce="${nonce}" src="${uri('viz.js')}"></script>
<script type="module" nonce="${nonce}" src="${uri('mb-loader.js')}"></script>
</body>
</html>`;
  }
}

function safeName(s: string): string {
  return String(s || 'chart').replace(/[^\w.-]+/g, '_').slice(0, 60);
}
