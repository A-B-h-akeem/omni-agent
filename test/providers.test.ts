import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnthropicProvider, toAnthropicMessages } from '../src/core/providers/anthropic';
import { OllamaProvider } from '../src/core/providers/ollama';
import { OpenAICompatibleProvider } from '../src/core/providers/openaiCompatible';
import { ChatMessage, ProviderConfig, ProviderError } from '../src/core/types';
import { openAIChunks, startServer, writeSSE } from './helpers';

const history: ChatMessage[] = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'read_file', arguments: '{"path":"a.ts"}' }] },
  { role: 'tool', toolCallId: 't1', name: 'read_file', content: 'file text' },
];

test('OpenAI-compatible: streams text and reassembles split tool calls', async () => {
  const srv = await startServer((_req, res) =>
    void writeSSE(res, openAIChunks({ content: 'Hello world', toolCalls: [{ name: 'read_file', arguments: { path: 'src/x.ts' } }] })),
  );
  try {
    const cfg: ProviderConfig = { id: 'x', kind: 'openai-compatible', baseUrl: `${srv.url}/v1/`, model: 'm', streamUsage: true };
    const p = new OpenAICompatibleProvider(cfg, 'sk-test');
    let streamed = '';
    const r = await p.chat(
      { messages: history, tools: [{ name: 'read_file', description: 'd', parameters: { type: 'object' } }] },
      (e) => (streamed += e.type === 'text' ? e.text : ''),
    );
    assert.equal(r.content, 'Hello world');
    assert.equal(streamed, 'Hello world');
    assert.deepEqual(r.toolCalls, [{ id: 'call_0', name: 'read_file', arguments: '{"path":"src/x.ts"}' }]);
    assert.deepEqual(r.usage, { inputTokens: 100, outputTokens: 20 });

    const req = srv.requests[0];
    assert.equal(req.path, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer sk-test');
    assert.equal(req.body.model, 'm');
    assert.equal(req.body.tools[0].function.name, 'read_file');
    assert.deepEqual(req.body.stream_options, { include_usage: true });
    assert.equal(req.body.messages[2].tool_calls[0].function.arguments, '{"path":"a.ts"}');
    assert.deepEqual(req.body.messages[3], { role: 'tool', tool_call_id: 't1', content: 'file text' });
  } finally {
    await srv.close();
  }
});

test('OpenAI-compatible: HTTP errors carry status and readable message', async () => {
  const srv = await startServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'registry.ollama.ai/library/gemma does not support tools' } }));
  });
  try {
    const p = new OpenAICompatibleProvider({ id: 'x', kind: 'openai-compatible', baseUrl: srv.url, model: 'm' });
    await assert.rejects(
      p.chat({ messages: [{ role: 'user', content: 'x' }] }),
      (e: unknown) => e instanceof ProviderError && e.status === 400 && /does not support tools/.test(e.message),
    );
  } finally {
    await srv.close();
  }
});

test('unreachable local server gives a helpful message', async () => {
  const p = new OpenAICompatibleProvider({ id: 'x', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' });
  await assert.rejects(p.chat({ messages: [{ role: 'user', content: 'x' }] }), /Cannot reach .*server .* is running/);
});

test('OpenAI-compatible: lists models', async () => {
  const srv = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'qwen2.5-coder:7b' }, { id: 'llama3.1:8b' }] }));
  });
  try {
    const p = new OpenAICompatibleProvider({ id: 'x', kind: 'openai-compatible', baseUrl: srv.url + '/v1', model: 'm' });
    assert.deepEqual(await p.listModels(), ['llama3.1:8b', 'qwen2.5-coder:7b']);
  } finally {
    await srv.close();
  }
});

test('Anthropic: streams text + tool_use and converts history', async () => {
  const ev = (o: any) => ({ event: o.type, data: JSON.stringify(o) });
  const srv = await startServer((_req, res) =>
    void writeSSE(res, [
      ev({ type: 'message_start', message: { usage: { input_tokens: 42, output_tokens: 1 } } }),
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Let me look.' } }),
      ev({ type: 'content_block_stop', index: 0 }),
      ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} } }),
      ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } }),
      ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"b.py"}' } }),
      ev({ type: 'content_block_stop', index: 1 }),
      ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 30 } }),
      ev({ type: 'message_stop' }),
    ]),
  );
  try {
    const p = new AnthropicProvider({ id: 'c', kind: 'anthropic', baseUrl: srv.url, model: 'claude-sonnet-5-5' }, 'ak');
    const r = await p.chat({ messages: history, tools: [{ name: 'read_file', description: 'd', parameters: { type: 'object' } }] });
    assert.equal(r.content, 'Let me look.');
    assert.deepEqual(r.toolCalls, [{ id: 'toolu_1', name: 'read_file', arguments: '{"path":"b.py"}' }]);
    assert.deepEqual(r.usage, { inputTokens: 42, outputTokens: 30 });
    assert.equal(r.finishReason, 'tool_use');

    const req = srv.requests[0];
    assert.equal(req.path, '/v1/messages');
    assert.equal(req.headers['x-api-key'], 'ak');
    assert.equal(req.body.system, 'sys');
    assert.equal(req.body.tools[0].input_schema.type, 'object');
  } finally {
    await srv.close();
  }
});

test('Anthropic: history conversion merges tool results into user turns', () => {
  const { system, messages } = toAnthropicMessages(history);
  assert.equal(system, 'sys');
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(messages[1].content[0], { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.ts' } });
  assert.deepEqual(messages[2].content[0], { type: 'tool_result', tool_use_id: 't1', content: 'file text' });
});

test('Ollama native: sends num_ctx, streams NDJSON text/thinking/tool calls, reports usage', async () => {
  const lines = [
    { message: { role: 'assistant', content: '', thinking: 'hmm' }, done: false },
    { message: { role: 'assistant', content: 'Reading.' }, done: false },
    { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }] }, done: false },
    { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 321, eval_count: 12 },
  ];
  const srv = await startServer((req, res) => {
    if (req.path === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:4b' }, { name: 'llama3.2:3b' }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
    res.write(text.slice(0, 50));
    setImmediate(() => res.end(text.slice(50)));
  });
  try {
    const p = new OllamaProvider({ id: 'o', kind: 'ollama', baseUrl: `${srv.url}/v1`, model: 'qwen3.5:4b', contextWindow: 20000, temperature: 0.2 });
    let thinking = '';
    const r = await p.chat(
      { messages: history, tools: [{ name: 'read_file', description: 'd', parameters: { type: 'object' } }] },
      (e) => (thinking += e.type === 'reasoning' ? e.text : ''),
    );
    assert.equal(r.content, 'Reading.');
    assert.equal(thinking, 'hmm');
    assert.equal(r.toolCalls[0].name, 'read_file');
    assert.deepEqual(JSON.parse(r.toolCalls[0].arguments), { path: 'a.ts' });
    assert.deepEqual(r.usage, { inputTokens: 321, outputTokens: 12 });
    const body = srv.requests[0].body;
    assert.equal(srv.requests[0].path, '/api/chat', 'a /v1 base URL is normalised to the native API');
    assert.deepEqual(body.options, { num_ctx: 20000, temperature: 0.2 });
    assert.deepEqual(body.messages[2].tool_calls[0].function.arguments, { path: 'a.ts' }, 'arguments sent as objects');
    assert.deepEqual(body.messages[3], { role: 'tool', content: 'file text', tool_name: 'read_file' });
    assert.deepEqual(await p.listModels(), ['llama3.2:3b', 'qwen3.5:4b']);
  } finally {
    await srv.close();
  }
});

test('Ollama: reports how much of a loaded model is on the GPU (/api/ps)', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'granite3.3:8b', model: 'granite3.3:8b', size: 8_000_000_000, size_vram: 6_240_000_000, context_length: 16384 }] }));
  });
  try {
    const p = new OllamaProvider({ id: 'o', kind: 'ollama', baseUrl: srv.url, model: 'granite3.3:8b' });
    assert.deepEqual(await p.loadInfo(), { sizeBytes: 8_000_000_000, vramBytes: 6_240_000_000, gpuPercent: 78, contextLength: 16384 });
    assert.equal(await new OllamaProvider({ id: 'o', kind: 'ollama', baseUrl: srv.url, model: 'not-loaded' }).loadInfo(), undefined);
  } finally {
    await srv.close();
  }
});

test('Ollama /api/ps: implicit :latest tag matches; older servers without size_vram give no GPU verdict', async () => {
  const srv = await startServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [
      { name: 'llama3:latest', model: 'llama3:latest', size: 5_000_000_000, size_vram: 5_000_000_000 },
      { name: 'old:7b', model: 'old:7b', size: 5_000_000_000 }, // pre-size_vram Ollama
    ] }));
  });
  try {
    assert.equal((await new OllamaProvider({ id: 'o', kind: 'ollama', baseUrl: srv.url, model: 'llama3' }).loadInfo())?.gpuPercent, 100);
    assert.equal(await new OllamaProvider({ id: 'o', kind: 'ollama', baseUrl: srv.url, model: 'old:7b' }).loadInfo(), undefined);
  } finally {
    await srv.close();
  }
});
