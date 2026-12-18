import { readSSE } from '../sse';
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

/**
 * One adapter for every server that speaks the OpenAI Chat Completions API:
 * Ollama, LM Studio, llama.cpp, vLLM, Jan, LocalAI (local) and OpenAI, Gemini,
 * OpenRouter, Groq, Mistral, DeepSeek, Together, Azure-style gateways (remote).
 */
export class OpenAICompatibleProvider implements LLMProvider {
  constructor(private cfg: ProviderConfig, private apiKey?: string) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { ...(this.cfg.headers ?? {}) };
    if (this.apiKey) h['authorization'] = `Bearer ${this.apiKey}`;
    return h;
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const j = await getJson(joinUrl(this.cfg.baseUrl, 'models'), this.headers(), signal);
    const list: any[] = j?.data ?? j?.models ?? [];
    return list.map((m) => m.id ?? m.name).filter((x): x is string => typeof x === 'string').sort();
  }

  async chat(req: ChatRequest, onEvent?: (e: StreamEvent) => void): Promise<ChatResult> {
    const body: Record<string, unknown> = {
      model: this.cfg.model,
      messages: toOpenAIMessages(req.messages),
      stream: true,
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    const temperature = req.temperature ?? this.cfg.temperature;
    if (temperature !== undefined) body.temperature = temperature;
    const maxTokens = req.maxTokens ?? this.cfg.maxTokens;
    if (maxTokens) body.max_tokens = maxTokens;
    if (this.cfg.streamUsage) body.stream_options = { include_usage: true };

    const res = await postJson(joinUrl(this.cfg.baseUrl, 'chat/completions'), this.headers(), body, req.signal, { retries: this.cfg.maxRetries });
    if (!res.body) throw new ProviderError('Empty response body');

    let content = '';
    let usage: Usage | undefined;
    let finishReason: string | undefined;
    const calls = new Map<number, { id: string; name: string; args: string }>();

    for await (const msg of readSSE(withIdleTimeout(res.body, (this.cfg.timeoutSec ?? 300) * 1000, this.cfg.label ?? this.cfg.model))) {
      if (msg.data === '[DONE]') break;
      let j: any;
      try {
        j = JSON.parse(msg.data);
      } catch {
        continue;
      }
      if (j.error) throw new ProviderError(j.error.message ?? JSON.stringify(j.error));
      if (j.usage) {
        usage = { inputTokens: j.usage.prompt_tokens ?? 0, outputTokens: j.usage.completion_tokens ?? 0 };
      }
      const choice = j.choices?.[0];
      if (!choice) continue;
      const d = choice.delta ?? choice.message ?? {};

      const reasoning = d.reasoning_content ?? d.reasoning;
      if (typeof reasoning === 'string' && reasoning) onEvent?.({ type: 'reasoning', text: reasoning });

      if (typeof d.content === 'string' && d.content) {
        content += d.content;
        onEvent?.({ type: 'text', text: d.content });
      }

      const deltas: any[] = Array.isArray(d.tool_calls) ? d.tool_calls : [];
      deltas.forEach((tc, pos) => {
        const index: number = typeof tc.index === 'number' ? tc.index : pos;
        let c = calls.get(index);
        if (!c) {
          c = { id: '', name: '', args: '' };
          calls.set(index, c);
        }
        if (tc.id) c.id = tc.id;
        if (tc.function?.name && !c.name) c.name = tc.function.name;
        const a = tc.function?.arguments;
        if (typeof a === 'string') c.args += a;
        else if (a && typeof a === 'object') c.args = JSON.stringify(a);
      });

      if (choice.finish_reason) finishReason = choice.finish_reason;
    }

    const toolCalls: ToolCall[] = [...calls.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, c]) => c.name)
      .map(([i, c]) => ({ id: c.id || `call_${i}_${Date.now()}`, name: c.name, arguments: c.args || '{}' }));

    return { content, toolCalls, usage, finishReason };
  }
}

export function toOpenAIMessages(messages: ChatMessage[]): any[] {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: c.arguments },
        })),
      };
    }
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    }
    return { role: m.role, content: m.content };
  });
}
