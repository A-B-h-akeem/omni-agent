import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { Agent } from '../src/core/agent';
import { testConnection } from '../src/core/connectionTest';
import { McpManager } from '../src/core/mcp';
import { createProvider } from '../src/core/providers';
import { createWorkspaceTools, ToolHost } from '../src/core/tools/workspaceTools';
import { ProviderConfig } from '../src/core/types';
import { openAIChunks, scriptedOpenAIServer, startServer, writeSSE } from './helpers';

const echoServer = path.join(__dirname, 'fixtures', 'echoServer.js');
let mcp: McpManager;

before(async () => {
  mcp = new McpManager();
  await mcp.connectAll(
    {
      echo: { command: process.execPath, args: [echoServer] },
      broken: { command: 'this-command-does-not-exist-omni' },
      remote: { url: 'http://127.0.0.1:9/mcp' },
      off: { command: 'x', disabled: true },
    },
    { allowRemote: false },
  );
});

after(async () => {
  await mcp.dispose();
});

test('MCP: connects to a local stdio server and reports failures per server', () => {
  const byName = Object.fromEntries(mcp.status.map((s) => [s.name, s]));
  assert.equal(byName.echo.ok, true);
  assert.deepEqual(byName.echo.tools, ['add', 'shout']);
  assert.equal(byName.broken.ok, false);
  assert.equal(byName.remote.ok, false);
  assert.match(byName.remote.error!, /privacy mode/);
  assert.equal(byName.off, undefined, 'disabled servers are skipped');
  assert.deepEqual(mcp.toolSpecs().map((t) => t.name), ['mcp__echo__add', 'mcp__echo__shout']);
});

test('MCP: calls a tool', async () => {
  assert.equal(await mcp.callTool('mcp__echo__add', { a: 2, b: 40 }), '42');
});

test('MCP: remote server over Streamable HTTP', async () => {
  // Start the same echo tools behind HTTP using the SDK's server transport.
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const http = await import('node:http');

  const httpServer = http.createServer(async (req, res) => {
    const server = new Server({ name: 'remote-test', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => transport.handleRequest(req, res, raw ? JSON.parse(raw) : undefined));
  });
  await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
  const port = (httpServer.address() as any).port;

  const remote = new McpManager();
  try {
    const status = await remote.connectAll({ web: { url: `http://127.0.0.1:${port}/mcp`, transport: 'http' } }, { allowRemote: true });
    assert.equal(status[0].ok, true, status[0].error);
    assert.equal(await remote.callTool('mcp__web__ping', {}), 'pong');
  } finally {
    await remote.dispose();
    httpServer.closeAllConnections();
    await new Promise((r) => httpServer.close(r));
  }
});

test('END-TO-END: OpenAI-compatible "local model" server + workspace tools + MCP tool', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-e2e-'));
  const llm = await scriptedOpenAIServer([
    { content: 'I will compute it with the MCP tool.', toolCalls: [{ name: 'mcp__echo__add', arguments: { a: 19, b: 23 } }] },
    { toolCalls: [{ name: 'write_file', arguments: { path: 'out/answer.txt', content: 'The answer is 42\n' } }] },
    { content: 'Done: wrote out/answer.txt with the result 42.' },
  ]);
  try {
    const cfg: ProviderConfig = { id: 'mock', kind: 'openai-compatible', baseUrl: `${llm.url}/v1`, model: 'mock-coder', local: true, toolMode: 'auto' };
    const host: ToolHost = { root, isAutoApproved: () => true, approve: async () => true };
    const tools = createWorkspaceTools(host, 'code');
    mcp.asTools(host).forEach((t) => tools.add(t));

    let text = '';
    const stats = await new Agent().run(
      'Add 19 and 23 and save the answer to out/answer.txt',
      { provider: createProvider(cfg), config: cfg, tools, systemPrompt: 'You are a test agent.', maxSteps: 10 },
      { onText: (t) => (text += t) },
    );

    assert.equal(await fs.readFile(path.join(root, 'out/answer.txt'), 'utf8'), 'The answer is 42\n');
    assert.equal(stats.steps, 3);
    assert.equal(stats.toolCalls, 2);
    assert.equal(stats.toolErrors, 0);
    assert.equal(stats.inputTokens, 300);
    assert.equal(stats.outputTokens, 60);
    assert.match(text, /Done: wrote out\/answer\.txt/);

    // The MCP result was fed back to the model as a tool message.
    const second = llm.requests[1].body;
    const toolMsg = second.messages.find((m: any) => m.role === 'tool');
    assert.equal(toolMsg.content, '42');
    assert.ok(second.tools.some((t: any) => t.function.name === 'mcp__echo__add'));
  } finally {
    await llm.close();
  }
});

test('connection test: detects native tool calling', async () => {
  const srv = await startServer((req, res) => {
    const wantsTool = !!req.body.tools;
    void writeSSE(
      res,
      openAIChunks(wantsTool ? { toolCalls: [{ name: 'get_time', arguments: { city: 'Paris' } }] } : { content: 'OK' }),
    );
  });
  try {
    const r = await testConnection(createProvider({ id: 't', kind: 'openai-compatible', baseUrl: srv.url, model: 'm' }));
    assert.equal(r.reachable, true);
    assert.equal(r.basicOk, true);
    assert.equal(r.nativeToolCalls, true);
    assert.equal(r.recommendedToolMode, 'native');
    assert.ok(r.totalMs! >= 0);
  } finally {
    await srv.close();
  }
});

test('connection test: recommends prompt mode when tools are rejected', async () => {
  const srv = await startServer((req, res) => {
    if (req.body.tools) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'model does not support tools' } }));
      return;
    }
    void writeSSE(res, openAIChunks({ content: 'OK' }));
  });
  try {
    const r = await testConnection(createProvider({ id: 't', kind: 'openai-compatible', baseUrl: srv.url, model: 'm' }));
    assert.equal(r.basicOk, true);
    assert.equal(r.nativeToolCalls, false);
    assert.equal(r.recommendedToolMode, 'prompt');
  } finally {
    await srv.close();
  }
});

test('connection test: unreachable server', async () => {
  const r = await testConnection(createProvider({ id: 't', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:9', model: 'm' }));
  assert.equal(r.reachable, false);
  assert.match(r.error!, /Cannot reach/);
});
