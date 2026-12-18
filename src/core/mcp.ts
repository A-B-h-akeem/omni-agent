import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Tool, ToolRegistry } from './tools/registry';
import { ApprovalRequest } from './tools/workspaceTools';
import { ToolSpec } from './types';

/** Same shape as the `mcpServers` config used by other MCP clients. */
export interface McpServerConfig {
  /** Local (offline) server: a process started over stdio. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Remote (online) server over HTTP. */
  url?: string;
  headers?: Record<string, string>;
  /** Remote transport; default tries Streamable HTTP, then falls back to SSE. */
  transport?: 'http' | 'sse';
  disabled?: boolean;
  /** Per-call timeout. Default 120 s. */
  timeoutSec?: number;
}

export interface McpServerStatus {
  name: string;
  kind: 'local' | 'remote';
  ok: boolean;
  error?: string;
  tools: string[];
}

interface Connected {
  client: Client;
  cfg: McpServerConfig;
}

const CONNECT_TIMEOUT_MS = 30_000;

export class McpManager {
  private servers = new Map<string, Connected>();
  /** Exposed tool name -> server + original tool name. */
  private toolIndex = new Map<string, { server: string; tool: string; spec: ToolSpec }>();
  status: McpServerStatus[] = [];

  constructor(private log: (msg: string) => void = () => {}) {}

  async connectAll(configs: Record<string, McpServerConfig>, opts: { allowRemote: boolean; cwd?: string }): Promise<McpServerStatus[]> {
    await this.dispose();
    const entries = Object.entries(configs ?? {}).filter(([, c]) => c && !c.disabled);
    this.status = await Promise.all(
      entries.map(async ([name, cfg]): Promise<McpServerStatus> => {
        const kind = cfg.url ? 'remote' : 'local';
        if (kind === 'remote' && !opts.allowRemote) {
          return { name, kind, ok: false, error: 'Blocked by privacy mode (remote server)', tools: [] };
        }
        try {
          const client = await withTimeout(this.connectOne(name, cfg, opts.cwd), CONNECT_TIMEOUT_MS, `connect to "${name}"`);
          this.servers.set(name, { client, cfg });
          const tools = await this.indexTools(name, client);
          this.log(`MCP "${name}" connected (${kind}), ${tools.length} tools`);
          return { name, kind, ok: true, tools };
        } catch (err) {
          const error = (err as Error)?.message ?? String(err);
          this.log(`MCP "${name}" failed: ${error}`);
          return { name, kind, ok: false, error, tools: [] };
        }
      }),
    );
    return this.status;
  }

  private async connectOne(name: string, cfg: McpServerConfig, cwd?: string): Promise<Client> {
    const newClient = () => new Client({ name: 'omni-agent', version: '0.1.0' });

    if (cfg.url) {
      const url = new URL(cfg.url);
      const requestInit = cfg.headers ? { headers: cfg.headers } : undefined;
      if (cfg.transport !== 'sse') {
        const client = newClient();
        try {
          await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
          return client;
        } catch (err) {
          if (cfg.transport === 'http') throw err;
          this.log(`MCP "${name}": Streamable HTTP failed (${(err as Error).message}); trying SSE`);
          await client.close().catch(() => {});
        }
      }
      const client = newClient();
      await client.connect(new SSEClientTransport(url, { requestInit }));
      return client;
    }

    if (!cfg.command) throw new Error('Config needs either "command" (local) or "url" (remote).');
    const transport = new StdioClientTransport({
      command: cfg.command,
      args: cfg.args ?? [],
      env: { ...getDefaultEnvironment(), ...(cfg.env ?? {}) },
      cwd: cfg.cwd ?? cwd,
      stderr: 'pipe',
    });
    transport.stderr?.on('data', (d: Buffer) => this.log(`[${name} stderr] ${d.toString().trimEnd()}`));
    const client = newClient();
    await client.connect(transport);
    return client;
  }

  private async indexTools(server: string, client: Client): Promise<string[]> {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      for (const t of page.tools) {
        const exposed = exposedName(server, t.name, this.toolIndex);
        const spec: ToolSpec = {
          name: exposed,
          description: `[MCP: ${server}] ${t.description ?? t.name}`,
          parameters: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
        };
        this.toolIndex.set(exposed, { server, tool: t.name, spec });
        names.push(t.name);
      }
      cursor = page.nextCursor;
    } while (cursor);
    return names;
  }

  toolSpecs(): ToolSpec[] {
    return [...this.toolIndex.values()].map((t) => t.spec);
  }

  async callTool(exposed: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const entry = this.toolIndex.get(exposed);
    if (!entry) throw new Error(`Unknown MCP tool ${exposed}`);
    const conn = this.servers.get(entry.server);
    if (!conn) throw new Error(`MCP server "${entry.server}" is not connected`);
    const result: any = await conn.client.callTool({ name: entry.tool, arguments: args }, undefined, {
      signal,
      timeout: (conn.cfg.timeoutSec ?? 120) * 1000,
    });
    const text = formatToolResult(result);
    return result.isError ? `MCP tool reported an error:\n${text}` : text;
  }

  /** Wraps every MCP tool as an agent tool, asking for approval unless auto-approved. */
  asTools(approval: { isAutoApproved(kind: 'mcp'): boolean; approve(req: ApprovalRequest): Promise<boolean> }): Tool[] {
    return [...this.toolIndex.values()].map(({ server, tool, spec }) => ({
      spec,
      run: async (args: any, ctx) => {
        if (!approval.isAutoApproved('mcp')) {
          const ok = await approval.approve({
            kind: 'mcp',
            title: `MCP tool ${server} › ${tool}`,
            detail: JSON.stringify(args, null, 2).slice(0, 2000),
          });
          if (!ok) throw new Error('The user rejected this MCP tool call.');
        }
        return this.callTool(spec.name, args, ctx.signal);
      },
    }));
  }

  registry(approval: Parameters<McpManager['asTools']>[0]): ToolRegistry {
    return new ToolRegistry(this.asTools(approval));
  }

  async dispose(): Promise<void> {
    const all = [...this.servers.values()];
    this.servers.clear();
    this.toolIndex.clear();
    this.status = [];
    await Promise.all(all.map((s) => s.client.close().catch(() => {})));
  }
}

function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** OpenAI-style tool names must match ^[a-zA-Z0-9_-]{1,64}$ */
function exposedName(server: string, tool: string, taken: Map<string, unknown>): string {
  const base = `mcp__${sanitize(server)}__${sanitize(tool)}`.slice(0, 64);
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base.slice(0, 60)}_${i}`;
  return name;
}

export function formatToolResult(result: any): string {
  const parts: string[] = [];
  for (const c of result?.content ?? []) {
    if (c.type === 'text') parts.push(c.text);
    else if (c.type === 'image') parts.push(`[image: ${c.mimeType}, ${Math.round((c.data?.length ?? 0) * 0.75)} bytes]`);
    else if (c.type === 'audio') parts.push(`[audio: ${c.mimeType}]`);
    else if (c.type === 'resource') parts.push(c.resource?.text ?? `[resource: ${c.resource?.uri}]`);
    else if (c.type === 'resource_link') parts.push(`[resource link: ${c.uri}]`);
    else parts.push(JSON.stringify(c));
  }
  if (!parts.length && result?.structuredContent) parts.push(JSON.stringify(result.structuredContent, null, 2));
  if (!parts.length && result?.toolResult !== undefined) parts.push(JSON.stringify(result.toolResult));
  return parts.join('\n') || '(no content)';
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timed out after ${ms / 1000}s trying to ${what}`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
