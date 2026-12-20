import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseToolCalls, toPromptModeMessages, ToolTagFilter } from '../src/core/promptTools';
import { readSSE } from '../src/core/sse';

test('parses tool_call blocks, including fenced JSON and a missing close tag', () => {
  const text = `I'll read it.
<tool_call>
{"name": "read_file", "arguments": {"path": "a.py"}}
</tool_call>
<tool_call>\`\`\`json
{"name": "search_files", "parameters": {"pattern": "TODO"}}
\`\`\`</tool_call>
<tool_call>{"name":"list_files","arguments":{}}`;
  const { calls, cleanText } = parseToolCalls(text);
  assert.equal(cleanText, "I'll read it.");
  assert.deepEqual(calls.map((c) => [c.name, JSON.parse(c.arguments)]), [
    ['read_file', { path: 'a.py' }],
    ['search_files', { pattern: 'TODO' }],
    ['list_files', {}],
  ]);
});

test('ignores malformed tool calls', () => {
  assert.equal(parseToolCalls('<tool_call>not json</tool_call>').calls.length, 0);
});

test('stream filter hides tool_call blocks even when tags are split across chunks', () => {
  const f = new ToolTagFilter();
  const chunks = ['Sure. <to', 'ol_call>{"name":"x",', '"arguments":{}}</tool', '_call> Done <', 'b>ok'];
  const out = chunks.map((c) => f.push(c)).join('') + f.flush();
  assert.equal(out, 'Sure.  Done <b>ok');
});

test('converts native history to prompt-mode text', () => {
  const msgs = toPromptModeMessages([
    { role: 'user', content: 'go' },
    { role: 'assistant', content: 'ok', toolCalls: [{ id: '1', name: 'a', arguments: '{"x":1}' }, { id: '2', name: 'b', arguments: '{}' }] },
    { role: 'tool', toolCallId: '1', name: 'a', content: 'r1' },
    { role: 'tool', toolCallId: '2', name: 'b', content: 'r2' },
  ]);
  assert.equal(msgs.length, 3);
  assert.match(msgs[1].content, /<tool_call>\n\{"name":"a","arguments":\{"x":1\}\}\n<\/tool_call>/);
  assert.equal(msgs[2].role, 'user');
  assert.match(msgs[2].content, /<tool_result name="a">\nr1\n<\/tool_result>\n<tool_result name="b">\nr2/);
});

test('SSE parser handles CRLF, comments, multi-line data and a missing final blank line', async () => {
  const raw = ': keep-alive\r\nevent: a\r\ndata: one\r\ndata: two\r\n\r\ndata: last';
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      const bytes = new TextEncoder().encode(raw);
      for (let i = 0; i < bytes.length; i += 3) c.enqueue(bytes.slice(i, i + 3));
      c.close();
    },
  });
  const got = [];
  for await (const m of readSSE(body)) got.push(m);
  assert.deepEqual(got, [{ event: 'a', data: 'one\ntwo' }, { event: undefined, data: 'last' }]);
});

test('bare JSON tool calls (qwen2.5-coder / llama3.1 style) are recognised, but only for real tools', async () => {
  const { parseBareToolCalls } = await import('../src/core/promptTools.js');
  const tools = ['get_exchange_rate', 'read_file'];
  // Exactly what qwen2.5-coder:7b returned through Ollama in a real run:
  const q = parseBareToolCalls('{"name": "get_exchange_rate", "arguments": {"from": "EUR", "to": "INR"}}', tools);
  assert.deepEqual(q.map((c) => [c.name, JSON.parse(c.arguments)]), [['get_exchange_rate', { from: 'EUR', to: 'INR' }]]);
  // llama-style "parameters", fenced, several calls, OpenAI-like nesting
  assert.equal(parseBareToolCalls('```json\n{"name":"read_file","parameters":{"path":"a.ts"}}\n```', tools)[0].arguments, '{"path":"a.ts"}');
  assert.equal(parseBareToolCalls('{"name":"read_file","arguments":{"path":"a"}}\n{"name":"read_file","arguments":{"path":"b"}}', tools).length, 2);
  assert.equal(parseBareToolCalls('[{"type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"x\\"}"}}]', tools)[0].arguments, '{"path":"x"}');
  // Not tool calls: unknown names, prose, ordinary JSON answers, mixed text
  assert.deepEqual(parseBareToolCalls('{"name": "rm_rf", "arguments": {}}', tools), []);
  assert.deepEqual(parseBareToolCalls('{"name": "Alice", "age": 3}', tools), []);
  assert.deepEqual(parseBareToolCalls('Here is the result: {"name":"read_file","arguments":{}}', tools), []);
  assert.deepEqual(parseBareToolCalls('The answer is 42.', tools), []);
  // Broken JSON in a clear attempt to call a real tool → still a call, so the tool can report the error.
  const broken = parseBareToolCalls('```json\n{"name": "read_file", "arguments": {"path": "a\\q.ts"}}\n```', tools);
  assert.equal(broken.length, 1);
  assert.equal(broken[0].name, 'read_file');
  assert.throws(() => JSON.parse(broken[0].arguments));
  assert.deepEqual(parseBareToolCalls('{"name": "unknown_tool", "arguments": {bad json}}', tools), []);
});
