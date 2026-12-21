import * as vscode from 'vscode';
import { ChatViewProvider, PROPOSED_SCHEME, ProposedContentProvider } from './chatView';
import { McpManager, McpServerConfig } from './core/mcp';
import { AgentMode } from './core/tools/workspaceTools';
import { ProviderStore } from './providerStore';
import { addProviderFlow, pickProvider, testProviderFlow } from './providerSetup';
import { addEngineFlow, EngineStore, pickEngine, testEngineFlow } from './engineStore';
import { VizPanel } from './vizPanel';
import { runScorecardFlow, runSelfTest, showLastScorecard } from './scorecardCommands';
import { runEngineScorecardFlow } from './engineScorecardCommand';
import { composeSlide } from './core/media/ads';
import { analyzeAudio, encodeWav } from './core/media/audio';
import { analyzeModel, buildReliefGlb } from './core/media/model3d';
import { encodePng } from './core/media/png';
import { fromDataUri } from './core/media/mediaTools';
import { download } from './core/media/engines';

let mcp: McpManager | undefined;
let chatView: ChatViewProvider | undefined;

export function activate(ctx: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel('Omni Agent', { log: true });
  const store = new ProviderStore(ctx.secrets);
  mcp = new McpManager((m) => log.info(m));
  const proposed = new ProposedContentProvider();
  const viz = new VizPanel(ctx.extensionUri, log);
  const engines = new EngineStore(ctx.secrets, log);
  const chat = new ChatViewProvider(ctx, store, mcp, log, proposed, viz, engines);
  chatView = chat;

  const reloadMcp = async () => {
    const cfg = vscode.workspace.getConfiguration('omniAgent');
    // No MCP processes in Restricted Mode (they would start with the untrusted folder as cwd).
    const servers = vscode.workspace.isTrusted ? cfg.get<Record<string, McpServerConfig>>('mcpServers') ?? {} : {};
    if (!vscode.workspace.isTrusted) log.info('MCP servers are not started in Restricted Mode (untrusted folder).');
    const status = await mcp!.connectAll(servers, {
      allowRemote: !cfg.get<boolean>('privacyMode'),
      cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    });
    chat.postState();
    return status;
  };

  ctx.subscriptions.push(
    log,
    { dispose: () => viz.dispose() },
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, chat, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.registerTextDocumentContentProvider(PROPOSED_SCHEME, proposed),

    vscode.commands.registerCommand('omniAgent.newChat', () => chat.newChat()),
    vscode.commands.registerCommand('omniAgent.addProvider', async () => {
      await addProviderFlow(store);
      chat.postState();
    }),
    vscode.commands.registerCommand('omniAgent.removeProvider', async () => {
      const p = await pickProvider(store, 'Remove which model?');
      if (!p) return;
      const ok = await vscode.window.showWarningMessage(`Remove "${p.label ?? p.id}" and its saved API key?`, { modal: true }, 'Remove');
      if (ok) await store.remove(p.id);
      chat.postState();
    }),
    vscode.commands.registerCommand('omniAgent.selectProvider', async () => {
      const p = await pickProvider(store, 'Select the active model');
      if (p) await store.setActive(p.id);
      chat.postState();
    }),
    vscode.commands.registerCommand('omniAgent.testProvider', async () => {
      const p = store.list().length > 1 ? await pickProvider(store, 'Test which model?') : store.active();
      if (p) await testProviderFlow(store, p, log);
      else vscode.window.showInformationMessage('No models configured yet. Run "Omni Agent: Add Model".');
      chat.postState();
    }),
    vscode.commands.registerCommand('omniAgent.setApiKey', async () => {
      const p = await pickProvider(store, 'Set the API key for which model?');
      if (!p) return;
      const key = await vscode.window.showInputBox({ title: `API key for ${p.label ?? p.id}`, password: true, ignoreFocusOut: true });
      if (key === undefined) return;
      await store.setKey(p.id, key.trim());
      vscode.window.showInformationMessage('API key saved to Secret Storage.');
    }),
    vscode.commands.registerCommand('omniAgent.reloadMcp', async () => {
      const status = await reloadMcp();
      const ok = status.filter((s) => s.ok);
      const failed = status.filter((s) => !s.ok);
      const msg = `MCP: ${ok.length} connected (${ok.reduce((n, s) => n + s.tools.length, 0)} tools)` +
        (failed.length ? `, ${failed.length} failed: ${failed.map((s) => `${s.name} (${s.error})`).join('; ')}` : '');
      (failed.length ? vscode.window.showWarningMessage : vscode.window.showInformationMessage)(msg);
    }),
    vscode.commands.registerCommand('omniAgent.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', '@ext:omni-agent-dev.omni-agent'),
    ),
    vscode.commands.registerCommand('omniAgent.showLog', () => log.show()),
    vscode.commands.registerCommand('omniAgent.showSampleMedia', async () => {
      // Demo + self-test of the media views, fully offline: carousel → PNG, relief 3D, video with audio.
      const size = { width: 1080, height: 1350 };
      const brand = { primary: '#0b3d91', secondary: '#1971c2', accent: '#ffd43b', name: 'Omni' };
      const hero = encodePng(240, 160, (x, y) => [40 + x / 2, 120 + y / 3, 200 - x / 3]);
      const heroUri = `data:image/png;base64,${hero.toString('base64')}`;
      const slides = [
        composeSlide({ headline: 'Any model. Any task.', body: 'Local or cloud — you choose.', imageDataUri: heroUri }, 0, 3, size, brand),
        composeSlide({ headline: 'Code, data, charts', body: 'Plus voice, 3D and ads in one place.' }, 1, 3, size, brand),
        composeSlide({ headline: 'Try Omni Agent', cta: 'Install now' }, 2, 3, size, brand),
      ];
      const carousel = await viz.renderMedia({ kind: 'carousel', title: 'Sample carousel', slides: slides.map((s) => ({ svg: s.svg, width: s.width, height: s.height })) });
      const pngOk = !!carousel.images?.length && carousel.images.every((d) => d.startsWith('data:image/png;base64,') && d.length > 5000);

      const logo = encodePng(96, 96, (x, y) => {
        const d = Math.hypot(x - 48, y - 48);
        return d < 30 ? [250, 250, 250] : d < 40 ? [120, 120, 120] : [20, 20, 20];
      });
      const hm = await viz.renderMedia({ kind: 'heightmap', title: 'Sample relief input', dataUri: `data:image/png;base64,${logo.toString('base64')}`, maxSide: 96 });
      let model: { ok: boolean; error?: string; triangles?: number } = { ok: false, error: hm.error };
      if (hm.ok && hm.heightmap) {
        const glb = buildReliefGlb(hm.heightmap, fromDataUri(hm.heightmap.texturePng), { depth: 0.2 });
        const rep = analyzeModel(glb);
        const shown = await viz.renderMedia({ kind: 'model3d', title: 'Sample 3D relief', dataUri: `data:model/gltf-binary;base64,${glb.toString('base64')}`, caption: `${rep.triangles} triangles` });
        model = { ok: shown.ok && !rep.issues.length, error: shown.error ?? (rep.issues.join('; ') || undefined), triangles: rep.triangles };
      }

      const rate = 22050;
      const wav = encodeWav(Float32Array.from({ length: rate * 3 }, (_, i) => 0.3 * Math.sin((2 * Math.PI * (220 + (i / rate) * 110) * i) / rate) * Math.min(1, (rate * 3 - i) / 2000)), rate);
      const vSize = { width: 540, height: 960 };
      const scenes = [
        composeSlide({ headline: 'Omni Agent', body: 'Sample video ad', imageDataUri: heroUri, layout: 'full-bleed' }, 0, 1, vSize, brand),
        composeSlide({ headline: 'Made offline', cta: 'Learn more' }, 0, 1, vSize, brand),
      ];
      const video = await viz.renderMedia({ kind: 'video', title: 'Sample video', ...vSize, scenes: scenes.map((s) => ({ svg: s.svg, durationSec: 1.5 })), audioDataUri: `data:audio/wav;base64,${wav.toString('base64')}` });
      const webm = video.images?.[0] ? fromDataUri(video.images[0]) : Buffer.alloc(0);
      const audio = await viz.renderMedia({ kind: 'audio', title: 'Sample audio', dataUri: `data:audio/wav;base64,${wav.toString('base64')}`, caption: JSON.stringify(analyzeAudio(wav)) });
      return {
        carousel: { ok: carousel.ok && pngOk, error: carousel.error, slides: carousel.images?.length ?? 0 },
        model,
        video: { ok: video.ok && webm.length > 10_000 && webm.readUInt32BE(0) === 0x1a45dfa3 && ['A_OPUS', 'A_PCM'].some((c) => webm.includes(c)), error: video.error, bytes: webm.length, durationSec: video.durationSec, hasAudioTrack: ['A_OPUS', 'A_PCM'].some((c) => webm.includes(c)), audioMode: video.audioMode, container: video.container },
        audio: { ok: audio.ok, error: audio.error },
      };
    }),
    vscode.commands.registerCommand('omniAgent.runScorecard', () => runScorecardFlow(ctx, store, viz, log)),
    vscode.commands.registerCommand('omniAgent.showScorecard', () => showLastScorecard(ctx, viz)),
    vscode.commands.registerCommand('omniAgent.runEngineScorecard', () => runEngineScorecardFlow(ctx, engines, viz, log)),
    vscode.commands.registerCommand('omniAgent.selfTest', () => runSelfTest(store, engines, mcp!, viz)),
    vscode.commands.registerCommand('omniAgent.addEngine', () => addEngineFlow(engines)),
    vscode.commands.registerCommand('omniAgent.removeEngine', async () => {
      const e = await pickEngine(engines, 'Remove which media engine?');
      if (e && (await vscode.window.showWarningMessage(`Remove "${e.label ?? e.id}" and its saved key?`, { modal: true }, 'Remove'))) await engines.remove(e.id);
    }),
    vscode.commands.registerCommand('omniAgent.testEngine', async () => {
      const e = await pickEngine(engines, 'Test which media engine?');
      if (e) await testEngineFlow(engines, e);
    }),
    vscode.commands.registerCommand('omniAgent.setEngineKey', async () => {
      const e = await pickEngine(engines, 'Set the API key for which engine?');
      if (!e) return;
      const key = await vscode.window.showInputBox({ title: `API key for ${e.label ?? e.id}`, password: true, ignoreFocusOut: true });
      if (key !== undefined) await engines.setKey(e.id, key.trim());
    }),
    vscode.commands.registerCommand('omniAgent.showSampleViews', async () => {
      // Demo + self-test of the Views panel: one chart, one diagram, one table.
      const values = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'].flatMap((month, i) =>
        ['North', 'South'].map((region, j) => ({ month, region, revenue: 100 + i * 25 + j * 40 + ((i * 37 + j * 11) % 30) })),
      );
      const chart = await viz.render({
        kind: 'vega-lite',
        title: 'Sample: revenue by month',
        spec: {
          $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
          data: { values },
          width: 'container',
          height: 300,
          mark: { type: 'line', point: true, tooltip: true },
          encoding: {
            x: { field: 'month', type: 'ordinal', sort: null, title: 'Month' },
            y: { field: 'revenue', type: 'quantitative', title: 'Revenue ($k)' },
            color: { field: 'region', type: 'nominal' },
          },
        },
        exportFormat: 'svg',
      });
      const diagram = await viz.render({
        kind: 'mermaid',
        title: 'Sample: how Omni Agent works',
        code: [
          'flowchart LR',
          '  U[You] --> C[Chat]',
          '  C --> M{Model: local or API}',
          '  M --> T[Tools: files, data, charts, MCP]',
          '  T --> M',
          '  M --> A[Answer]',
        ].join('\n'),
        exportFormat: 'svg',
      });
      const table = await viz.render({ kind: 'table', title: 'Sample: data table', table: { columns: ['month', 'region', 'revenue'], rows: values }, totalRows: values.length });
      return {
        chart: { ok: chart.ok, error: chart.error, svg: !!chart.image?.includes('<svg') },
        diagram: { ok: diagram.ok, error: diagram.error, svg: !!diagram.image?.includes('<svg') },
        table: { ok: table.ok, error: table.error },
      };
    }),

    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      reloadMcp().catch((err) => log.error(String(err)));
      chat.postState();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('omniAgent.mcpServers') || e.affectsConfiguration('omniAgent.privacyMode')) {
        reloadMcp().catch((err) => log.error(String(err)));
      }
      if (e.affectsConfiguration('omniAgent')) chat.postState();
    }),
  );

  // Test-only hook, registered only inside the integration-test harness.
  if (process.env.OMNI_AGENT_TEST === '1') {
    ctx.subscriptions.push(vscode.commands.registerCommand('omniAgent._testChatTurn', (text: string, mode: AgentMode) => chat.runTurnForTest(text, mode)));
    // Media-engine HTTP path (bundled undici Agent + the host's fetch) on this VS Code's Node.
    ctx.subscriptions.push(vscode.commands.registerCommand('omniAgent._testEngineDownload', async (url: string) => (await download(url)).toString('utf8')));
    ctx.subscriptions.push(vscode.commands.registerCommand('omniAgent._testRestoreChat', (saved: unknown) => chat.restoreForTest(saved)));
    ctx.subscriptions.push(vscode.commands.registerCommand('omniAgent._testSavedChat', () => ctx.workspaceState.get('omniAgent.chat.v1')));
  }

  reloadMcp().catch((err) => log.error(`MCP startup: ${err}`));
}

export async function deactivate() {
  chatView?.dispose();
  await mcp?.dispose();
}
