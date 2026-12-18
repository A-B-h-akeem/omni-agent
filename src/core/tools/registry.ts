import { ToolSpec } from '../types';

export interface ToolContext {
  signal?: AbortSignal;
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
      return { ok: true, output: truncateMiddle(await tool.run(args ?? {}, ctx), MAX_TOOL_OUTPUT) };
    } catch (err) {
      return { ok: false, output: `Error: ${(err as Error)?.message ?? String(err)}` };
    }
  }
}

export function truncateMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  return `${s.slice(0, head)}\n\n… [${s.length - max} characters omitted] …\n\n${s.slice(-tail)}`;
}
