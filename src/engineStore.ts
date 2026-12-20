import * as vscode from 'vscode';
import { analyzeAudio, formatAudioReport } from './core/media/audio';
import { Capability, engineCaps, EngineConfig, ENGINE_PRESETS, MediaEngine } from './core/media/engines';
import { imageInfo } from './core/media/mediaTools';

const CAPS: Capability[] = ['image', 'tts', 'voice-clone', 'image-to-3d', 'video'];

/** Media engine configs live in settings; API keys in Secret Storage (same as chat models). */
export class EngineStore {
  constructor(private secrets: vscode.SecretStorage, private log: vscode.LogOutputChannel) {}

  private config() {
    return vscode.workspace.getConfiguration('omniAgent');
  }

  list(): EngineConfig[] {
    return (this.config().get<EngineConfig[]>('engines') ?? []).filter((e) => e && e.id && e.kind);
  }

  summary(): string {
    const l = this.list();
    return l.length ? l.map((e) => `${e.id} [${engineCaps(e).join(', ')}]${e.local ? ' (local)' : ''}`).join('; ') : 'none';
  }

  async resolve(cap: Capability, id?: string): Promise<MediaEngine | undefined> {
    const all = this.list();
    let cfg: EngineConfig | undefined;
    if (id) {
      cfg = all.find((e) => e.id === id || e.label === id);
      if (!cfg) return undefined;
      if (!engineCaps(cfg).includes(cap)) throw new Error(`Engine "${id}" cannot do ${cap}; it supports ${engineCaps(cfg).join(', ') || 'nothing (set "capabilities")'}.`);
    } else {
      const def = this.config().get<Record<string, string>>('defaultEngines')?.[cap];
      cfg = all.find((e) => e.id === def && engineCaps(e).includes(cap)) ?? all.find((e) => engineCaps(e).includes(cap));
      if (!cfg) return undefined;
    }
    if (this.config().get<boolean>('privacyMode') && !cfg.local) {
      throw new Error(`Privacy mode is on: engine "${cfg.label ?? cfg.id}" is remote. Use a local engine or turn off omniAgent.privacyMode.`);
    }
    const key = await this.secrets.get(keyName(cfg.id));
    if (cfg.requiresKey && !key) throw new Error(`No API key saved for engine "${cfg.label ?? cfg.id}". Run "Omni Agent: Set Media Engine API Key".`);
    return new MediaEngine(cfg, key, (m) => this.log.info(m));
  }

  async save(cfg: EngineConfig, apiKey?: string): Promise<void> {
    const list = this.list();
    const i = list.findIndex((e) => e.id === cfg.id);
    if (i >= 0) list[i] = cfg;
    else list.push(cfg);
    await this.config().update('engines', list, vscode.ConfigurationTarget.Global);
    if (apiKey) await this.secrets.store(keyName(cfg.id), apiKey);
  }

  async remove(id: string): Promise<void> {
    await this.config().update('engines', this.list().filter((e) => e.id !== id), vscode.ConfigurationTarget.Global);
    await this.secrets.delete(keyName(id));
  }

  setKey(id: string, key: string): Thenable<void> {
    return this.secrets.store(keyName(id), key);
  }
}

function keyName(id: string): string {
  return `omniAgent.engineKey.${id}`;
}

export async function addEngineFlow(store: EngineStore): Promise<EngineConfig | undefined> {
  type Item = vscode.QuickPickItem & { preset?: (typeof ENGINE_PRESETS)[number] };
  const items: Item[] = [
    { label: 'Local / offline', kind: vscode.QuickPickItemKind.Separator },
    ...ENGINE_PRESETS.filter((p) => p.cfg.local).map((p) => ({ label: `$(vm) ${p.label}`, detail: `${p.detail} · ${engineCaps(p.cfg as EngineConfig).join(', ') || 'any capability'}`, preset: p })),
    { label: 'Remote APIs', kind: vscode.QuickPickItemKind.Separator },
    ...ENGINE_PRESETS.filter((p) => !p.cfg.local).map((p) => ({ label: `$(cloud) ${p.label}`, detail: `${p.detail} · ${engineCaps(p.cfg as EngineConfig).join(', ')}`, preset: p })),
  ];
  const pick = await vscode.window.showQuickPick(items, { title: 'Add a media engine (images, speech, voice cloning, 3D, video)', matchOnDetail: true });
  const preset = pick?.preset;
  if (!preset) return;
  const cfg: EngineConfig = { id: '', ...structuredClone(preset.cfg) };

  const needsSetup = (cfg.kind === 'http' && !cfg.request) || (cfg.kind === 'command' && !cfg.command);
  if (needsSetup) {
    const caps = await vscode.window.showQuickPick(CAPS.map((c) => ({ label: c, picked: false })), { canPickMany: true, title: 'What can this engine do?' });
    if (!caps?.length) return;
    cfg.capabilities = caps.map((c) => c.label as Capability);
    if (cfg.kind === 'command') {
      const command = await vscode.window.showInputBox({ title: 'Executable to run', prompt: 'e.g. python, ffmpeg, C:\\tools\\triposr\\run.exe', ignoreFocusOut: true });
      if (!command) return;
      cfg.command = command.trim();
      const args = await vscode.window.showInputBox({
        title: 'Arguments (JSON array)',
        prompt: 'Placeholders: {{text}} {{text_file}} {{prompt}} {{input}} {{image}} {{voice_sample}} {{output}} {{output_dir}} {{language}}',
        value: cfg.capabilities.includes('image-to-3d') ? '["run.py", "{{input}}", "--output-dir", "{{output_dir}}", "--model-save-format", "glb"]' : '["-f", "{{text_file}}", "-w", "{{output}}"]',
        ignoreFocusOut: true,
        validateInput: (v) => { try { return Array.isArray(JSON.parse(v)) ? undefined : 'Must be a JSON array'; } catch { return 'Invalid JSON'; } },
      });
      if (!args) return;
      cfg.args = JSON.parse(args);
      cfg.outputExt = await vscode.window.showInputBox({ title: 'Output file extension', value: cfg.capabilities.includes('image-to-3d') ? 'glb' : cfg.capabilities.includes('image') ? 'png' : cfg.capabilities.includes('video') ? 'mp4' : 'wav', ignoreFocusOut: true }) ?? undefined;
    }
  } else if (cfg.kind !== 'http' && cfg.kind !== 'command') {
    const url = await vscode.window.showInputBox({ title: 'Engine URL', value: cfg.baseUrl, ignoreFocusOut: true, validateInput: (v) => (/^https?:\/\//.test(v) ? undefined : 'Enter an http(s) URL') });
    if (!url) return;
    cfg.baseUrl = url.trim();
  }
  let key: string | undefined;
  if (cfg.requiresKey || (cfg.kind === 'http' && needsSetup)) {
    key = await vscode.window.showInputBox({ title: 'API key', prompt: cfg.requiresKey ? 'Stored encrypted in Secret Storage' : 'Optional; use {{api_key}} in your request template', password: true, ignoreFocusOut: true });
    if (key === undefined) return;
    if (cfg.requiresKey && !key.trim()) return;
  }
  if (cfg.model !== undefined || ['openai-images', 'stability', 'openai-speech', 'elevenlabs', 'meshy'].includes(cfg.kind)) {
    const model = await vscode.window.showInputBox({ title: 'Model (optional)', value: cfg.model ?? '', ignoreFocusOut: true });
    if (model === undefined) return;
    cfg.model = model.trim() || undefined;
  }
  cfg.label = (await vscode.window.showInputBox({ title: 'Name for this engine', value: preset.label.replace(/ \(.*\)$/, ''), ignoreFocusOut: true })) || preset.label;
  let id = `${preset.key}`.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  for (let i = 2; store.list().some((e) => e.id === id); i++) id = `${preset.key}-${i}`;
  cfg.id = id;
  await store.save(cfg, key?.trim() || undefined);
  if (cfg.kind === 'http' && needsSetup) {
    const open = await vscode.window.showInformationMessage(`Added "${cfg.label}". Configure its request/response templates in settings.json (omniAgent.engines → ${id}).`, 'Open settings.json');
    if (open) await vscode.commands.executeCommand('workbench.action.openSettingsJson');
  } else {
    const test = await vscode.window.showInformationMessage(`Added media engine "${cfg.label}" (${engineCaps(cfg).join(', ')}).`, 'Test it now');
    if (test) await testEngineFlow(store, cfg);
  }
  return cfg;
}

export async function pickEngine(store: EngineStore, title: string): Promise<EngineConfig | undefined> {
  const list = store.list();
  if (!list.length) {
    vscode.window.showInformationMessage('No media engines yet. Run "Omni Agent: Add Media Engine".');
    return;
  }
  const p = await vscode.window.showQuickPick(list.map((e) => ({ label: `${e.local ? '$(vm)' : '$(cloud)'} ${e.label ?? e.id}`, detail: `${e.id} · ${engineCaps(e).join(', ')}`, e })), { title });
  return p?.e;
}

/** Smallest real job per capability, with the same checks the agent tools use. */
export async function testEngineFlow(store: EngineStore, cfg: EngineConfig): Promise<void> {
  const caps = engineCaps(cfg).filter((c) => c === 'image' || c === 'tts');
  if (!caps.length) {
    vscode.window.showInformationMessage(`Engine "${cfg.label ?? cfg.id}" (${engineCaps(cfg).join(', ')}) is tested by running a real job from the chat (3D/video/cloning take minutes or cost credits).`);
    return;
  }
  const lines: string[] = [];
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Testing ${cfg.label ?? cfg.id}…`, cancellable: true }, async (_p, token) => {
    const ac = new AbortController();
    token.onCancellationRequested(() => ac.abort());
    for (const cap of caps) {
      const t0 = Date.now();
      try {
        const engine = await store.resolve(cap, cfg.id);
        if (cap === 'image') {
          const r = await engine!.generateImage({ prompt: 'a simple red circle on a white background, flat illustration', width: 512, height: 512 }, ac.signal);
          const info = imageInfo(r.data);
          lines.push(info ? `✓ image: ${info.width}×${info.height} ${info.format} in ${((Date.now() - t0) / 1000).toFixed(1)}s` : `✗ image: response is not an image (${r.data.length} bytes)`);
        } else {
          const r = await engine!.speak({ text: 'Hello! This is a short test of the speech engine.' }, ac.signal);
          const rep = analyzeAudio(r.data);
          lines.push(`${rep.issues.length ? '⚠' : '✓'} speech in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${formatAudioReport(rep).replace(/\n/g, ' ')}`);
        }
      } catch (err) {
        lines.push(`✗ ${cap}: ${(err as Error).message}`);
      }
    }
  });
  vscode.window.showInformationMessage(`${cfg.label ?? cfg.id}\n${lines.join('\n')}`, { modal: true });
}
