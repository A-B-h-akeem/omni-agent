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
} from '../types';

/** Native adapter for the Anthropic Messages API (Claude models). */
export class AnthropicProvider implements LLMProvider {
  constructor(private cfg: ProviderConfig, private apiKey?: string) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { 'anthropic-version': '2023-06-01', ...(this.cfg.headers ?? {}) };
    if (this.apiKey) h['x-api-key'] = this.apiKey;
    return h;
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const j = await getJson(joinUrl(this.cfg.baseUrl, 'v1/models?limit=100'), this.headers(), signal);
    return (j?.data ?? []).map((m: any) => m.id).filter(Boolean);
  }

  async chat(req: ChatRequest, onEvent?: (e: StreamEvent) => void): Promise<ChatResult> {
    const { system, messages } = toAnthropicMessages(req.messages);
    const body: Record<string, unknown> = {
      model: this.cfg.model,
      max_tokens: req.maxTokens ?? this.cfg.maxTokens ?? 8192,
      messages,
      stream: true,
    };
    if (system) body.system = system;
    const temperature = req.temperature ?? this.cfg.temperature;
    if (temperature !== undefined) body.temperature = temperature;
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    }

    const res = await postJson(joinUrl(this.cfg.baseUrl, 'v1/messages'), this.headers(), body, req.signal, { retries: this.cfg.maxRetries });
    if (!res.body) throw new ProviderError('Empty response body');

    let content = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let finishReason: string | undefined;
    const blocks = new Map<number, { id: string; name: string; json: string }>();

    for await (const msg of readSSE(withIdleTimeout(res.body, (this.cfg.timeoutSec ?? 300) * 1000, this.cfg.label ?? this.cfg.model))) {
      let j: any;
      try {
        j = JSON.parse(msg.data);
      } catch {
        continue;
      }
      switch (j.type) {
        case 'message_start':
          inputTokens = j.message?.usage?.input_tokens ?? 0;
          outputTokens = j.message?.usage?.output_tokens ?? 0;
          break;
        case 'content_block_start':
          if (j.content_block?.type === 'tool_use') {
            blocks.set(j.index, { id: j.content_block.id, name: j.content_block.name, json: '' });
          }
          break;
        case 'content_block_delta': {
          const d = j.delta ?? {};
          if (d.type === 'text_delta' && d.text) {
            content += d.text;
            onEvent?.({ type: 'text', text: d.text });
          } else if (d.type === 'thinking_delta' && d.thinking) {
            onEvent?.({ type: 'reasoning', text: d.thinking });
          } else if (d.type === 'input_json_delta') {
            const b = blocks.get(j.index);
            if (b) b.json += d.partial_json ?? '';
          }
          break;
        }
        case 'message_delta':
          if (j.usage?.output_tokens !== undefined) outputTokens = j.usage.output_tokens;
          if (j.delta?.stop_reason) finishReason = j.delta.stop_reason;
          break;
        case 'error':
          throw new ProviderError(j.error?.message ?? JSON.stringify(j.error));
      }
    }

    const toolCalls: ToolCall[] = [...blocks.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, b]) => ({ id: b.id, name: b.name, arguments: b.json || '{}' }));

    return { content, toolCalls, usage: { inputTokens, outputTokens }, finishReason };
  }
}

export function toAnthropicMessages(messages: ChatMessage[]): { system: string; messages: any[] } {
  let system = '';
  const out: { role: 'user' | 'assistant'; content: any[] }[] = [];
  const push = (role: 'user' | 'assistant', block: any) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };

  for (const m of messages) {
    if (m.role === 'system') {
      system += (system ? '\n\n' : '') + m.content;
    } else if (m.role === 'user') {
      push('user', { type: 'text', text: m.content || ' ' });
    } else if (m.role === 'assistant') {
      if (m.content) push('assistant', { type: 'text', text: m.content });
      for (const c of m.toolCalls ?? []) {
        let input: unknown = {};
        try {
          input = JSON.parse(c.arguments || '{}');
        } catch {
          input = { _raw: c.arguments };
        }
        push('assistant', { type: 'tool_use', id: c.id, name: c.name, input });
      }
      if (!m.content && !m.toolCalls?.length) push('assistant', { type: 'text', text: ' ' });
    } else if (m.role === 'tool') {
      push('user', { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content || '(no output)' });
    }
  }
  return { system, messages: out };
}
