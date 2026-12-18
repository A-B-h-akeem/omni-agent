import * as vscode from 'vscode';
import { createProvider } from './core/providers';
import { LLMProvider, ProviderConfig } from './core/types';

const SECTION = 'omniAgent';

/** Model configs live in settings; API keys live in VS Code's encrypted SecretStorage. */
export class ProviderStore {
  constructor(private secrets: vscode.SecretStorage) {}

  private config() {
    return vscode.workspace.getConfiguration(SECTION);
  }

  list(): ProviderConfig[] {
    return (this.config().get<ProviderConfig[]>('providers') ?? []).filter((p) => p && p.id);
  }

  get(id: string): ProviderConfig | undefined {
    return this.list().find((p) => p.id === id);
  }

  active(): ProviderConfig | undefined {
    const id = this.config().get<string>('activeProvider');
    return this.list().find((p) => p.id === id) ?? this.list()[0];
  }

  privacyMode(): boolean {
    return !!this.config().get<boolean>('privacyMode');
  }

  async setActive(id: string): Promise<void> {
    await this.config().update('activeProvider', id, vscode.ConfigurationTarget.Global);
  }

  async save(cfg: ProviderConfig, apiKey?: string): Promise<void> {
    const list = this.list();
    const i = list.findIndex((p) => p.id === cfg.id);
    if (i >= 0) list[i] = cfg;
    else list.push(cfg);
    await this.config().update('providers', list, vscode.ConfigurationTarget.Global);
    if (apiKey) await this.setKey(cfg.id, apiKey);
  }

  async remove(id: string): Promise<void> {
    await this.config().update(
      'providers',
      this.list().filter((p) => p.id !== id),
      vscode.ConfigurationTarget.Global,
    );
    await this.secrets.delete(keyName(id));
  }

  getKey(id: string): Thenable<string | undefined> {
    return this.secrets.get(keyName(id));
  }

  setKey(id: string, key: string): Thenable<void> {
    return this.secrets.store(keyName(id), key);
  }

  async create(cfg: ProviderConfig): Promise<LLMProvider> {
    if (this.privacyMode() && !cfg.local) {
      throw new Error(`Privacy mode is on: "${cfg.label ?? cfg.id}" is a remote model. Pick a local model or turn off omniAgent.privacyMode.`);
    }
    const key = await this.getKey(cfg.id);
    if (cfg.requiresKey && !key) {
      throw new Error(`No API key saved for "${cfg.label ?? cfg.id}". Run "Omni Agent: Set / Change API Key".`);
    }
    return createProvider(cfg, key);
  }
}

function keyName(id: string): string {
  return `omniAgent.apiKey.${id}`;
}
