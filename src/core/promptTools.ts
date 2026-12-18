import { ChatMessage, ToolCall, ToolSpec } from './types';

/*
 * "Prompt mode" tool calling: for local models whose server has no native
 * function calling, tools are described in the system prompt and the model
 * answers with <tool_call>{"name": ..., "arguments": {...}}</tool_call> blocks.
 */

const OPEN = '<tool_call>';
const CLOSE = '</tool_call>';

export function buildToolPrompt(tools: ToolSpec[]): string {
  const list = tools
    .map((t) => `### ${t.name}\n${t.description}\nArguments (JSON Schema): ${JSON.stringify(t.parameters)}`)
    .join('\n\n');
  return [
    '# Tools',
    'You can use the tools below. To call one, output exactly this and then STOP and wait for the result:',
    `${OPEN}\n{"name": "tool_name", "arguments": {"arg": "value"}}\n${CLOSE}`,
    'You may call several tools in one reply, each in its own block. Arguments must be valid JSON.',
    'Tool results come back in <tool_result> blocks. When the task is complete, reply normally without any tool call.',
    '',
    list,
  ].join('\n');
}

export function parseToolCalls(text: string): { calls: ToolCall[]; cleanText: string } {
  const calls: ToolCall[] = [];
  const segments: string[] = [];
  let rest = text;
  let n = 0;
  while (true) {
    const start = rest.indexOf(OPEN);
    if (start < 0) {
      segments.push(rest);
      break;
    }
    segments.push(rest.slice(0, start));
    const afterOpen = rest.slice(start + OPEN.length);
    const end = afterOpen.indexOf(CLOSE);
    const inner = end < 0 ? afterOpen : afterOpen.slice(0, end); // tolerate a missing close tag
    rest = end < 0 ? '' : afterOpen.slice(end + CLOSE.length);
    const call = parseOne(inner, n);
    if (call) {
      calls.push(call);
      n++;
    }
  }
  return { calls, cleanText: segments.join('').trim() };
}

function parseOne(inner: string, n: number): ToolCall | undefined {
  let s = inner.trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first < 0 || last < first) return undefined;
  try {
    const j = JSON.parse(s.slice(first, last + 1));
    const name = j.name ?? j.tool ?? j.function;
    if (typeof name !== 'string') return undefined;
    const args = j.arguments ?? j.parameters ?? j.args ?? {};
    return {
      id: `pcall_${Date.now()}_${n}`,
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args),
    };
  } catch {
    return undefined;
  }
}

/** Removes <tool_call> blocks from streamed text so the user only sees prose. */
export class ToolTagFilter {
  private buf = '';
  private inside = false;

  push(chunk: string): string {
    this.buf += chunk;
    let out = '';
    while (true) {
      if (!this.inside) {
        const i = this.buf.indexOf(OPEN);
        if (i >= 0) {
          out += this.buf.slice(0, i);
          this.buf = this.buf.slice(i + OPEN.length);
          this.inside = true;
          continue;
        }
        const hold = partialPrefixLength(this.buf, OPEN);
        out += this.buf.slice(0, this.buf.length - hold);
        this.buf = this.buf.slice(this.buf.length - hold);
        return out;
      }
      const j = this.buf.indexOf(CLOSE);
      if (j >= 0) {
        this.buf = this.buf.slice(j + CLOSE.length);
        this.inside = false;
        continue;
      }
      this.buf = this.buf.slice(-CLOSE.length);
      return out;
    }
  }

  flush(): string {
    const out = this.inside ? '' : this.buf;
    this.buf = '';
    return out;
  }
}

/** Length of the longest suffix of `s` that is a prefix of `tag`. */
function partialPrefixLength(s: string, tag: string): number {
  for (let k = Math.min(s.length, tag.length - 1); k > 0; k--) {
    if (tag.startsWith(s.slice(-k))) return k;
  }
  return 0;
}

/** Rewrites canonical history (native tool calls) into plain text for prompt mode. */
export function toPromptModeMessages(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks = m.toolCalls.map((c) => {
        let args: unknown = c.arguments;
        try {
          args = JSON.parse(c.arguments);
        } catch {
          /* keep string */
        }
        return `${OPEN}\n${JSON.stringify({ name: c.name, arguments: args })}\n${CLOSE}`;
      });
      out.push({ role: 'assistant', content: [m.content, ...blocks].filter(Boolean).join('\n') });
    } else if (m.role === 'tool') {
      const block = `<tool_result name="${m.name ?? ''}">\n${m.content}\n</tool_result>`;
      const last = out[out.length - 1];
      if (last && last.role === 'user' && last.content.startsWith('<tool_result')) last.content += '\n' + block;
      else out.push({ role: 'user', content: block });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}
