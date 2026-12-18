import assert from 'node:assert/strict';
import * as http from 'node:http';
import { after, before, test } from 'node:test';
import { OpenAICompatibleProvider } from '../src/core/providers/openaiCompatible';
import { OllamaProvider } from '../src/core/providers/ollama';
import { AnthropicProvider } from '../src/core/providers/anthropic';
import { ProviderError, retryPolicy } from '../src/core/types';
import { openAIChunks, startServer, writeSSE } from './helpers';

const saved = { ...retryPolicy };
before(() => Object.assign(retryPolicy, { baseMs: 5, maxDelayMs: 50 }));
after(() => Object.assign(retryPolicy, saved));

const msgs = [{ role: 'user' as const, content: 'hi' }];

test('retries 429 (honouring Retry-After) and 503, then succeeds without duplicating output', async () => {
  let n = 0;
  const srv = await startServer((_req, res) => {
    n++;
    if (n === 1) { res.writeHead(429, { 'retry-after': '0', 'content-type': 'application/json' }); res.end('{"error":{"message":"rate limited"}}'); return; }
    if (n === 2) { res.writeHead(503).end('overloaded'); return; }
    void writeSSE(res, openAIChunks({ content: 'Hello once' }));
  });
  try {
    let text = '';
    const r = await new OpenAICompatibleProvider({ id: 'x', kind: 'openai-compatible', baseUrl: srv.url, model: 'm' }).chat({ messages: msgs }, (e) => (text += e.type === 'text' ? e.text : ''));
    assert.equal(n, 3);
    assert.equal(r.content, 'Hello once');
    assert.equal(text, 'Hello once', 'no duplicated text');
  } finally {
    await srv.close();
  }
});

test('gives up after maxRetries with a helpful message; 4xx client errors are not retried', async () => {
  let n = 0;
  const srv = await startServer((req, res) => {
    n++;
    if (req.path.includes('auth')) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"invalid x-api-key"}}'); return; }
    res.writeHead(500).end('boom');
  });
  try {
    await assert.rejects(
      new OpenAICompatibleProvider({ id: 'x', kind: 'openai-compatible', baseUrl: srv.url, model: 'm', maxRetries: 2 }).chat({ messages: msgs }),
      (e: unknown) => e instanceof ProviderError && e.status === 500,
    );
    assert.equal(n, 3, '1 try + 2 retries');
    n = 0;
    await assert.rejects(
      new AnthropicProvider({ id: 'a', kind: 'anthropic', baseUrl: `${srv.url}/auth`, model: 'm' }, 'bad').chat({ messages: msgs }),
      /HTTP 401.*invalid x-api-key \(check the API key\)/,
    );
    assert.equal(n, 1, 'auth errors are not retried');
  } finally {
    await srv.close();
  }
});

test('connection refused fails fast (no retries) with a local-server hint', async () => {
  const t0 = Date.now();
  await assert.rejects(new OllamaProvider({ id: 'o', kind: 'ollama', baseUrl: 'http://127.0.0.1:9', model: 'm' }).chat({ messages: msgs }), /Cannot reach.*is running/);
  assert.ok(Date.now() - t0 < 2000);
});

test('a dropped connection is retried', async () => {
  let n = 0;
  const srv = await startServer((_req, res) => {
    n++;
    if (n === 1) { res.socket?.destroy(); return; }
    void writeSSE(res, openAIChunks({ content: 'recovered' }));
  });
  try {
    const r = await new OpenAICompatibleProvider({ id: 'x', kind: 'openai-compatible', baseUrl: srv.url, model: 'm' }).chat({ messages: msgs });
    assert.equal(r.content, 'recovered');
    assert.equal(n, 2);
  } finally {
    await srv.close();
  }
});

test('a stalled stream is cancelled after timeoutSec instead of hanging forever', async () => {
  const sockets: any[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'partial' } }] })}\n\n`);
    sockets.push(res); // never ends
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as any).port;
  try {
    const t0 = Date.now();
    await assert.rejects(
      new OpenAICompatibleProvider({ id: 'x', kind: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}`, model: 'm', timeoutSec: 0.4, label: 'Slow model' }).chat({ messages: msgs }),
      /No data from Slow model for 0s — the server stalled/,
    );
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    sockets.forEach((s) => s.destroy());
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('abort during a retry wait stops immediately', async () => {
  Object.assign(retryPolicy, { baseMs: 5000, maxDelayMs: 5000 });
  const srv = await startServer((_req, res) => res.writeHead(503).end());
  const ac = new AbortController();
  try {
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(new OpenAICompatibleProvider({ id: 'x', kind: 'openai-compatible', baseUrl: srv.url, model: 'm' }).chat({ messages: msgs, signal: ac.signal }), (e: Error) => e.name === 'AbortError');
    assert.ok(Date.now() - t0 < 1500);
  } finally {
    Object.assign(retryPolicy, { baseMs: 5, maxDelayMs: 50 });
    await srv.close();
  }
});
