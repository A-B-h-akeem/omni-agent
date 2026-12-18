import * as vscode from 'vscode';
import { testConnection } from './core/connectionTest';
import { detectPython } from './core/eval/runner';
import { recommendModels, runScorecard, Scorecard, scorecardChartSpec, scorecardMarkdown } from './core/eval/scorecard';
import { TASKS } from './core/eval/tasks';
import { Category, CATEGORY_LABELS } from './core/eval/types';
import { McpManager } from './core/mcp';
import { engineCaps } from './core/media/engines';
import { EngineStore } from './engineStore';
import { ProviderStore } from './providerStore';
import { VizPanel } from './vizPanel';

function storageDir(ctx: vscode.ExtensionContext): vscode.Uri {
  return vscode.Uri.joinPath(ctx.globalStorageUri, 'scorecards');
}

export async function runScorecardFlow(ctx: vscode.ExtensionContext, store: ProviderStore, viz: VizPanel, log: vscode.LogOutputChannel): Promise<void> {
  const models = store.list();
  if (!models.length) {
    vscode.window.showInformationMessage('Add a model first ("Omni Agent: Add Model").');
    return;
  }
  const activeId = store.active()?.id;
  const picked = await vscode.window.showQuickPick(
    models.map((m) => ({ label: `${m.local ? '$(vm)' : '$(cloud)'} ${m.label ?? m.id}`, detail: m.model, picked: m.id === activeId, m })),
    { canPickMany: true, title: 'Scorecard: which models? (pick several to compare side by side)' },
  );
  if (!picked?.length) return;
  const cats = Object.keys(CATEGORY_LABELS) as Category[];
  const catPick = await vscode.window.showQuickPick(
    cats.map((c) => ({ label: CATEGORY_LABELS[c], description: `${TASKS.filter((t) => t.category === c).length} tasks`, picked: true, c })),
    { canPickMany: true, title: 'Scorecard: which purposes?' },
  );
  if (!catPick?.length) return;
  const categories = catPick.map((x) => x.c);
  const rep = await vscode.window.showQuickPick(
    [
      { label: '1 run per task', description: 'fastest', n: 1 },
      { label: '3 runs per task', description: 'recommended for local/small models — results vary between runs', n: 3 },
      { label: '5 runs per task', description: 'most reliable', n: 5 },
    ],
    { title: 'Scorecard: how many runs per task?' },
  );
  if (!rep) return;
  const taskCount = TASKS.filter((t) => categories.includes(t.category)).length * rep.n;
  const remote = picked.filter((p) => !p.m.local);
  const go = await vscode.window.showInformationMessage(
    `Run ${taskCount} benchmark tasks on ${picked.length} model(s)?`,
    {
      modal: true,
      detail: `Tasks run in temporary folders; the agent may only run python/node/test commands there.${remote.length ? `\n\nRemote models (${remote.map((r) => r.m.label ?? r.m.id).join(', ')}) will use API tokens (roughly 10–60k tokens per model).` : ''}\nLocal models can take several minutes.`,
    },
    'Run scorecard',
  );
  if (!go) return;

  const python = await detectPython();
  const cards: Scorecard[] = [];
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Omni Agent scorecard', cancellable: true }, async (progress, token) => {
    const ac = new AbortController();
    token.onCancellationRequested(() => ac.abort());
    for (const { m } of picked) {
      if (ac.signal.aborted) break;
      try {
        const provider = await store.create(m);
        const card = await runScorecard(provider, m, categories, {
          python,
          signal: ac.signal,
          pricing: m.pricing,
          repeats: rep.n,
          onProgress: (msg) => progress.report({ message: `${m.label ?? m.id} — ${msg}` }),
        });
        cards.push(card);
        log.info(`Scorecard ${m.id}: overall ${card.overall} (${card.overallGrade})`);
      } catch (err) {
        vscode.window.showErrorMessage(`Scorecard for ${m.label ?? m.id} failed: ${(err as Error).message}`);
      }
    }
  });
  if (!cards.length) return;

  const dir = storageDir(ctx);
  await vscode.workspace.fs.createDirectory(dir);
  await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(dir, `scorecard-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), Buffer.from(JSON.stringify(cards, null, 2)));
  await showScorecards(cards, viz);
  await offerRecommendations(cards, store);
}

export async function showScorecards(cards: Scorecard[], viz: VizPanel): Promise<void> {
  await viz.render({ kind: 'vega-lite', title: 'Model scorecard', spec: scorecardChartSpec(cards) });
  const doc = await vscode.workspace.openTextDocument({ content: scorecardMarkdown(cards), language: 'markdown' });
  await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Active, preview: false });
}

export async function showLastScorecard(ctx: vscode.ExtensionContext, viz: VizPanel): Promise<void> {
  const dir = storageDir(ctx);
  let files: [string, vscode.FileType][] = [];
  try {
    files = await vscode.workspace.fs.readDirectory(dir);
  } catch {
    /* none yet */
  }
  const last = files.map(([n]) => n).filter((n) => n.endsWith('.json')).sort().pop();
  if (!last) {
    vscode.window.showInformationMessage('No scorecards yet. Run "Omni Agent: Run Model Scorecard".');
    return;
  }
  const cards = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, last))).toString('utf8')) as Scorecard[];
  await showScorecards(cards, viz);
}

async function offerRecommendations(cards: Scorecard[], _store: ProviderStore): Promise<void> {
  if (cards.length < 2) return;
  const rec = recommendModels(cards);
  const lines = Object.entries(rec).map(([mode, r]) => `${mode}: ${r!.label} (${r!.score})`);
  const ok = await vscode.window.showInformationMessage('Use the best-scoring model for each chat mode?', { modal: true, detail: lines.join('\n') }, 'Apply');
  if (!ok) return;
  const mapping = Object.fromEntries(Object.entries(rec).map(([mode, r]) => [mode, r!.modelId]));
  await vscode.workspace.getConfiguration('omniAgent').update('taskModels', mapping, vscode.ConfigurationTarget.Global);
  vscode.window.showInformationMessage('Saved to omniAgent.taskModels — switching mode in the chat now switches model.');
}

/** "Is everything working on this machine?" — checks every configured part and writes a report. */
export async function runSelfTest(store: ProviderStore, engines: EngineStore, mcp: McpManager, viz: VizPanel): Promise<void> {
  const rows: string[] = [];
  const add = (ok: boolean | 'warn', area: string, detail: string) => rows.push(`| ${ok === true ? '✅' : ok === 'warn' ? '⚠️' : '❌'} | ${area} | ${detail.replace(/\|/g, '/').replace(/\n/g, ' ')} |`);
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Omni Agent self-test', cancellable: true }, async (progress, token) => {
    const ac = new AbortController();
    token.onCancellationRequested(() => ac.abort());
    const models = store.list();
    if (!models.length) add(false, 'Models', 'No model configured — run "Omni Agent: Add Model".');
    for (const m of models) {
      progress.report({ message: `model ${m.label ?? m.id}` });
      try {
        const r = await testConnection(await store.create(m), ac.signal);
        if (!r.reachable) add(false, `Model: ${m.label ?? m.id}`, r.error ?? 'unreachable');
        else add(r.basicOk ? (r.nativeToolCalls || m.toolMode === 'prompt' ? true : 'warn') : 'warn', `Model: ${m.label ?? m.id}`,
          `replied in ${r.totalMs} ms${r.tokensPerSec ? `, ${r.tokensPerSec} tok/s` : ''}; native tools: ${r.nativeToolCalls ? 'yes' : `no (${r.recommendedToolMode} mode recommended)`}`);
      } catch (err) {
        add(false, `Model: ${m.label ?? m.id}`, (err as Error).message);
      }
    }
    progress.report({ message: 'MCP servers' });
    if (!mcp.status.length) add('warn', 'MCP', 'No MCP servers configured (optional).');
    for (const s of mcp.status) add(s.ok, `MCP: ${s.name} (${s.kind})`, s.ok ? `${s.tools.length} tools` : s.error ?? 'failed');
    progress.report({ message: 'Python' });
    const py = await detectPython();
    add(py ? true : 'warn', 'Python (data mode, optional)', py ? `found "${py}"` : 'not found — transform_data still works; run_python disabled');
    progress.report({ message: 'views' });
    const chart = await viz.render({ kind: 'vega-lite', title: 'Self-test chart', spec: { data: { values: [{ a: 'x', b: 1 }, { a: 'y', b: 2 }] }, mark: 'bar', encoding: { x: { field: 'a', type: 'nominal' }, y: { field: 'b', type: 'quantitative' } } } });
    add(chart.ok, 'Views panel (charts)', chart.ok ? 'renders' : chart.error ?? 'failed');
    const diagram = await viz.render({ kind: 'mermaid', title: 'Self-test diagram', code: 'flowchart LR\n  A --> B' });
    add(diagram.ok, 'Views panel (diagrams)', diagram.ok ? 'renders' : diagram.error ?? 'failed');
    const list = engines.list();
    if (!list.length) add('warn', 'Media engines', 'None configured (needed for images, speech, cloning, AI 3D).');
    for (const e of list) add(true, `Engine: ${e.label ?? e.id}`, `${engineCaps(e).join(', ')} · ${e.local ? 'local' : 'remote'} (use "Test Media Engine" to run a real job)`);
  });
  const report = ['# Omni Agent self-test', '', `Run ${new Date().toLocaleString()}`, '', '| | Area | Result |', '|---|---|---|', ...rows, '', 'For model quality, run **Omni Agent: Run Model Scorecard**.'].join('\n');
  const doc = await vscode.workspace.openTextDocument({ content: report, language: 'markdown' });
  await vscode.window.showTextDocument(doc, { preview: false });
}
