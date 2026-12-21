import {
  ChatMessage,
  ChatRequest,
  ChatResult,
  getJson,
  joinUrl,
  LLMProvider,
  postJson,
  withIdleTimeout,
  ProviderConfig,
  ProviderError,
  StreamEvent,
  ToolCall,
  Usage,
} from '../types';

export const OLLAMA_DEFAULT_CONTEXT = 16384;

/**
 * Native Ollama adapter (/api/chat). Unlike Ollama's OpenAI-compatible
 * endpoint, this one honours options.num_ctx — without it Ollama runs every
 * model with a 4096-token window and silently cuts agent conversations off.
 */
export class OllamaProvider implements LLMProvider {
  constructor(private cfg: ProviderConfig, private apiKey?: string) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { ...(this.cfg.headers ?? {}) };
    if (this.apiKey) h['authorization'] = `Bearer ${this.apiKey}`;
    return h;
  }

  private base(): string {
    return this.cfg.baseUrl.replace(/\/v1\/?$/, '');
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const j = await getJson(joinUrl(this.base(), 'api/tags'), this.headers(), signal);
    return (j?.models ?? []).map((m: any) => m.name ?? m.model).filter(Boolean).sort();
  }

  /** How much of the loaded model sits in GPU memory (from /api/ps); undefined if not loaded. */
  async loadInfo(signal?: AbortSignal): Promise<{ sizeBytes: number; vramBytes: number; gpuPercent: number; contextLength?: number } | undefined> {
    const j = await getJson(joinUrl(this.base(), 'api/ps'), this.headers(), signal);
    // /api/ps lists full tags: a model configured as "llama3" is loaded as "llama3:latest".
    const want = new Set([this.cfg.model, this.cfg.model.includes(':') ? this.cfg.model : `${this.cfg.model}:latest`]);
    const m = (j?.models ?? []).find((x: any) => want.has(x.name) || want.has(x.model));
    // Older Ollama releases have no size_vram: the GPU share is unknown, not 0%.
    if (!m || !m.size || typeof m.size_vram !== 'number') return undefined;
    return { sizeBytes: m.size, vramBytes: m.size_vram, gpuPercent: Math.round((m.size_vram / m.size) * 100), contextLength: m.context_length };
  }

  async chat(req: ChatRequest, onEvent?: (e: StreamEvent) => void): Promise<ChatResult> {
    const options: Record<string, unknown> = { num_ctx: this.cfg.contextWindow ?? OLLAMA_DEFAULT_CONTEXT };
    const temperature = req.temperature ?? this.cfg.temperature;
    if (temperature !== undefined) options.temperature = temperature;
    const maxTokens = req.maxTokens ?? this.cfg.maxTokens;
    if (maxTokens) options.num_predict = maxTokens;

    const body: Record<string, unknown> = {
      model: this.cfg.model,
      messages: toOllamaMessages(req.messages),
      stream: true,
      options,
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    }

    let res: Response;
    try {
      res = await postJson(joinUrl(this.base(), 'api/chat'), this.headers(), body, req.signal, { retries: this.cfg.maxRetries });
    } catch (err) {
      if (err instanceof ProviderError && err.status === 404 && /not found/i.test(err.message)) {
        throw new ProviderError(`${err.message}. Download it with: ollama pull ${this.cfg.model}`, 404, err.body);
      }
      throw err;
    }
    if (!res.body) throw new ProviderError('Empty response body');

    let content = '';
    let usage: Usage | undefined;
    let finishReason: string | undefined;
    const toolCalls: ToolCall[] = [];

    for await (const line of readLines(withIdleTimeout(res.body, (this.cfg.timeoutSec ?? 300) * 1000, this.cfg.label ?? this.cfg.model))) {
      let j: any;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      if (j.error) throw new ProviderError(typeof j.error === 'string' ? j.error : JSON.stringify(j.error));
      const m = j.message ?? {};
      if (typeof m.thinking === 'string' && m.thinking) onEvent?.({ type: 'reasoning', text: m.thinking });
      if (typeof m.content === 'string' && m.content) {
        content += m.content;
        onEvent?.({ type: 'text', text: m.content });
      }
      for (const tc of m.tool_calls ?? []) {
        const args = tc.function?.arguments;
        toolCalls.push({
          id: tc.id ?? `ollama_${Date.now()}_${toolCalls.length}`,
          name: tc.function?.name ?? '',
          arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
        });
      }
      if (j.done) {
        finishReason = j.done_reason;
        usage = { inputTokens: j.prompt_eval_count ?? 0, outputTokens: j.eval_count ?? 0 };
      }
    }
    return { content, toolCalls: toolCalls.filter((c) => c.name), usage, finishReason };
  }
}

export function toOllamaMessages(messages: ChatMessage[]): any[] {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content,
        tool_calls: m.toolCalls.map((c) => {
          let args: unknown = {};
          try {
            args = JSON.parse(c.arguments || '{}');
          } catch {
            args = {};
          }
          return { function: { name: c.name, arguments: args } };
        }),
      };
    }
    if (m.role === 'tool') return { role: 'tool', content: m.content, tool_name: m.name };
    return { role: m.role, content: m.content };
  });
}

/** Newline-delimited JSON stream reader. */
async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) yield line;
      }
    }
    buf += decoder.decode();
    if (buf.trim()) yield buf.trim();
  } finally {
    reader.releaseLock();
  }
}
