import { LLMProvider, ProviderConfig, ProviderKind, ToolMode } from '../types';
import { AnthropicProvider } from './anthropic';
import { OllamaProvider } from './ollama';
import { OpenAICompatibleProvider } from './openaiCompatible';

export function createProvider(cfg: ProviderConfig, apiKey?: string): LLMProvider {
  switch (cfg.kind) {
    case 'anthropic':
      return new AnthropicProvider(cfg, apiKey);
    case 'openai-compatible':
      return new OpenAICompatibleProvider(cfg, apiKey);
    case 'ollama':
      return new OllamaProvider(cfg, apiKey);
    default:
      throw new Error(`Unknown provider kind: ${(cfg as ProviderConfig).kind}`);
  }
}

export interface ProviderPreset {
  key: string;
  label: string;
  detail: string;
  kind: ProviderKind;
  baseUrl: string;
  local: boolean;
  requiresKey: boolean;
  toolMode: ToolMode;
  streamUsage?: boolean;
  contextWindow: number;
  suggestedModels?: string[];
}

/** Starting points offered by "Add Model". Any OpenAI-compatible URL also works via "custom". */
export const PRESETS: ProviderPreset[] = [
  // ---- Local / offline ----
  { key: 'ollama', label: 'Ollama', detail: 'Local · http://localhost:11434 (native API, sets the context window)', kind: 'ollama', baseUrl: 'http://localhost:11434', local: true, requiresKey: false, toolMode: 'auto', contextWindow: 16384 },
  { key: 'lmstudio', label: 'LM Studio', detail: 'Local · http://localhost:1234', kind: 'openai-compatible', baseUrl: 'http://localhost:1234/v1', local: true, requiresKey: false, toolMode: 'auto', contextWindow: 32768 },
  { key: 'llamacpp', label: 'llama.cpp server', detail: 'Local · http://localhost:8080', kind: 'openai-compatible', baseUrl: 'http://localhost:8080/v1', local: true, requiresKey: false, toolMode: 'auto', contextWindow: 32768 },
  { key: 'vllm', label: 'vLLM / Jan / LocalAI / other local server', detail: 'Local · any OpenAI-compatible URL', kind: 'openai-compatible', baseUrl: 'http://localhost:8000/v1', local: true, requiresKey: false, toolMode: 'auto', contextWindow: 32768 },
  // ---- Remote / API ----
  { key: 'openai', label: 'OpenAI', detail: 'API key', kind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', local: false, requiresKey: true, toolMode: 'native', streamUsage: true, contextWindow: 128000 },
  { key: 'anthropic', label: 'Anthropic (Claude)', detail: 'API key', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', local: false, requiresKey: true, toolMode: 'native', contextWindow: 200000, suggestedModels: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'] },
  { key: 'gemini', label: 'Google Gemini', detail: 'API key', kind: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', local: false, requiresKey: true, toolMode: 'native', contextWindow: 1000000 },
  { key: 'openrouter', label: 'OpenRouter (hundreds of models)', detail: 'API key', kind: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', local: false, requiresKey: true, toolMode: 'auto', streamUsage: true, contextWindow: 128000 },
  { key: 'groq', label: 'Groq', detail: 'API key', kind: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', local: false, requiresKey: true, toolMode: 'auto', contextWindow: 128000 },
  { key: 'mistral', label: 'Mistral', detail: 'API key', kind: 'openai-compatible', baseUrl: 'https://api.mistral.ai/v1', local: false, requiresKey: true, toolMode: 'native', contextWindow: 128000 },
  { key: 'deepseek', label: 'DeepSeek', detail: 'API key', kind: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', local: false, requiresKey: true, toolMode: 'native', contextWindow: 64000 },
  { key: 'together', label: 'Together AI', detail: 'API key', kind: 'openai-compatible', baseUrl: 'https://api.together.xyz/v1', local: false, requiresKey: true, toolMode: 'auto', contextWindow: 128000 },
  { key: 'custom', label: 'Custom OpenAI-compatible API', detail: 'Any URL, optional key (Azure gateway, company proxy…)', kind: 'openai-compatible', baseUrl: 'https://', local: false, requiresKey: false, toolMode: 'auto', contextWindow: 32768 },
];
