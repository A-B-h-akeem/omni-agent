import * as vscode from 'vscode';
import { testConnection } from './core/connectionTest';
import { createProvider, PRESETS, ProviderPreset } from './core/providers';
import { ProviderConfig } from './core/types';
import { ProviderStore } from './providerStore';

/** Guided "Add Model" flow: preset → URL → key → model (fetched from the server) → saved. */
export async function addProviderFlow(store: ProviderStore): Promise<ProviderConfig | undefined> {
  type Item = vscode.QuickPickItem & { preset?: ProviderPreset };
  const items: Item[] = [
    { label: 'Local / offline models', kind: vscode.QuickPickItemKind.Separator },
    ...PRESETS.filter((p) => p.local).map((p) => ({ label: `$(vm) ${p.label}`, detail: p.detail, preset: p })),
    { label: 'Remote models over API', kind: vscode.QuickPickItemKind.Separator },
    ...PRESETS.filter((p) => !p.local).map((p) => ({ label: `$(cloud) ${p.label}`, detail: p.detail, preset: p })),
  ];
  const picked = await vscode.window.showQuickPick(items, { title: 'Add a model (1/4): where does it run?', matchOnDetail: true });
  const preset = picked?.preset;
  if (!preset) return;

  const baseUrl = await vscode.window.showInputBox({
    title: 'Add a model (2/4): server URL',
    value: preset.baseUrl,
    prompt: preset.kind === 'anthropic' ? 'Anthropic API base URL' : 'OpenAI-compatible base URL (usually ends in /v1)',
    ignoreFocusOut: true,
    validateInput: (v) => (/^https?:\/\/.+/.test(v.trim()) ? undefined : 'Enter an http(s) URL'),
  });
  if (!baseUrl) return;

  let apiKey: string | undefined;
  if (preset.requiresKey || preset.key === 'custom' || preset.key === 'vllm') {
    apiKey = await vscode.window.showInputBox({
      title: 'Add a model (3/4): API key',
      prompt: preset.requiresKey ? 'Stored encrypted in VS Code Secret Storage.' : 'Optional — leave empty if the server needs no key.',
      password: true,
      ignoreFocusOut: true,
    });
    if (apiKey === undefined) return;
    if (preset.requiresKey && !apiKey.trim()) {
      vscode.window.showWarningMessage('An API key is required for this provider.');
      return;
    }
    apiKey = apiKey.trim() || undefined;
  }

  const draft: ProviderConfig = {
    id: '',
    kind: preset.kind,
    baseUrl: baseUrl.trim(),
    model: '',
    local: preset.local,
    requiresKey: preset.requiresKey,
    toolMode: preset.toolMode,
    contextWindow: preset.contextWindow,
    streamUsage: preset.streamUsage,
  };

  let models: string[] = [];
  let listError = '';
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Fetching available models…' },
    async () => {
      try {
        models = await createProvider(draft, apiKey).listModels(AbortSignal.timeout(10_000));
      } catch (err) {
        listError = (err as Error).message;
      }
    },
  );
  for (const m of preset.suggestedModels ?? []) if (!models.includes(m)) models.push(m);

  let model: string | undefined;
  const manual = '$(edit) Type a model name…';
  if (models.length) {
    const choice = await vscode.window.showQuickPick([...models, manual], {
      title: 'Add a model (4/4): choose the model',
      placeHolder: `${models.length} models found`,
      ignoreFocusOut: true,
    });
    if (!choice) return;
    model = choice === manual ? undefined : choice;
  } else if (listError) {
    vscode.window.showWarningMessage(`Could not list models: ${listError}`);
  }
  if (!model) {
    model = await vscode.window.showInputBox({
      title: 'Add a model (4/4): model name',
      prompt: preset.local ? 'e.g. qwen2.5-coder:7b (run "ollama pull <name>" first)' : 'Exact model id from the provider',
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : 'Required'),
    });
    if (!model) return;
  }
  draft.model = model.trim();

  const label = await vscode.window.showInputBox({
    title: 'Name for this model',
    value: `${preset.label.replace(/ \(.*\)$/, '')}: ${draft.model}`,
    ignoreFocusOut: true,
  });
  if (label === undefined) return;
  draft.label = label.trim() || draft.model;
  draft.id = uniqueId(store, `${preset.key}-${draft.model}`);

  await store.save(draft, apiKey);
  await store.setActive(draft.id);

  const test = await vscode.window.showInformationMessage(
    `Added "${draft.label}" and made it the active model.`,
    'Test connection now',
  );
  if (test) await testProviderFlow(store, draft);
  return draft;
}

function uniqueId(store: ProviderStore, base: string): string {
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'model';
  let id = slug;
  for (let i = 2; store.get(id); i++) id = `${slug}-${i}`;
  return id;
}

export async function pickProvider(store: ProviderStore, title: string): Promise<ProviderConfig | undefined> {
  const list = store.list();
  if (!list.length) {
    vscode.window.showInformationMessage('No models configured yet. Run "Omni Agent: Add Model".');
    return;
  }
  const activeId = store.active()?.id;
  const choice = await vscode.window.showQuickPick(
    list.map((p) => ({
      label: `${p.local ? '$(vm)' : '$(cloud)'} ${p.label ?? p.id}`,
      description: p.id === activeId ? 'active' : '',
      detail: `${p.model} · ${p.baseUrl}`,
      p,
    })),
    { title },
  );
  return choice?.p;
}

export async function testProviderFlow(
  store: ProviderStore,
  cfg: ProviderConfig,
  log?: vscode.LogOutputChannel,
): Promise<void> {
  let report: Awaited<ReturnType<typeof testConnection>> | undefined;
  try {
    const provider = await store.create(cfg);
    report = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Testing ${cfg.label ?? cfg.id}…`, cancellable: true },
      (_p, token) => {
        const ac = new AbortController();
        token.onCancellationRequested(() => ac.abort());
        return testConnection(provider, ac.signal);
      },
    );
  } catch (err) {
    vscode.window.showErrorMessage(`Test failed: ${(err as Error).message}`);
    return;
  }
  log?.info(`Connection test for ${cfg.id}: ${JSON.stringify(report)}`);

  if (!report.reachable) {
    vscode.window.showErrorMessage(`✗ ${cfg.label ?? cfg.id}: ${report.error}`);
    return;
  }
  const lines = [
    `${report.basicOk ? '✓' : '⚠'} Reply: "${report.reply}"`,
    `First token ${report.firstTokenMs} ms, total ${report.totalMs} ms${report.tokensPerSec ? `, ~${report.tokensPerSec} tok/s` : ''}`,
    `${report.nativeToolCalls ? '✓ Native tool calling works' : '⚠ No native tool calling'} (${report.toolCallDetail})`,
  ];
  if (report.gpuPercent !== undefined) {
    lines.push(report.gpuPercent >= 100
      ? `✓ Runs fully on the GPU (${report.modelSizeGB} GB with a ${cfg.contextWindow ?? 16384}-token context)`
      : `⚠ Only ${report.gpuPercent}% of the model fits in GPU memory (${report.modelSizeGB} GB): it will be slow and use a lot of system RAM. Lower "contextWindow" for this model (e.g. 8192) or choose a smaller model.`);
  }
  const current = cfg.toolMode ?? 'auto';
  const rec = report.recommendedToolMode!;
  const action = current !== rec ? `Use tool mode "${rec}"` : undefined;
  const pick = await vscode.window.showInformationMessage(
    `${cfg.label ?? cfg.id}\n${lines.join('\n')}`,
    { modal: true },
    ...(action ? [action] : []),
  );
  if (pick && action) await store.save({ ...cfg, toolMode: rec });
}
