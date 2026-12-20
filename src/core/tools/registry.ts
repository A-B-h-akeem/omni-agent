import { ToolSpec } from '../types';

export interface ToolContext {
  signal?: AbortSignal;
  /** Cap on tool output length (scaled to the model's context window by the agent). */
  maxOutputChars?: number;
}

export interface Tool {
  spec: ToolSpec;
  run(args: any, ctx: ToolContext): Promise<string>;
}

export interface ToolOutcome {
  ok: boolean;
  output: string;
}

export const MAX_TOOL_OUTPUT = 30_000;

export class ToolRegistry {
  private byName = new Map<string, Tool>();

  constructor(tools: Tool[] = []) {
    tools.forEach((t) => this.add(t));
  }

  add(tool: Tool): void {
    this.byName.set(tool.spec.name, tool);
  }

  all(): Tool[] {
    return [...this.byName.values()];
  }

  specs(): ToolSpec[] {
    return [...this.byName.values()].map((t) => t.spec);
  }

  async execute(name: string, argsJson: string, ctx: ToolContext): Promise<ToolOutcome> {
    const tool = this.byName.get(name);
    if (!tool) {
      return { ok: false, output: `Error: unknown tool "${name}". Available: ${[...this.byName.keys()].join(', ')}` };
    }
    let args: any;
    try {
      args = argsJson && argsJson.trim() ? JSON.parse(argsJson) : {};
    } catch {
      return { ok: false, output: `Error: arguments are not valid JSON: ${argsJson.slice(0, 300)}` };
    }
    try {
      return { ok: true, output: truncateMiddle(await tool.run(args ?? {}, ctx), ctx.maxOutputChars ?? MAX_TOOL_OUTPUT) };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e?.code === 'ENOENT') return { ok: false, output: `Error: not found: ${e.path ?? 'that path'} — it does not exist (yet). Use list_files to see what exists.` };
      return { ok: false, output: `Error: ${e?.message ?? String(err)}` };
    }
  }
}

export function truncateMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  return `${s.slice(0, head)}\n\n… [${s.length - max} characters omitted] …\n\n${s.slice(-tail)}`;
}
