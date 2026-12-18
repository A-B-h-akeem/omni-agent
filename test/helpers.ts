import * as http from 'node:http';
import { AddressInfo } from 'node:net';

export interface MockServer {
  url: string;
  requests: { path: string; headers: http.IncomingHttpHeaders; body: any }[];
  close(): Promise<void>;
}

type Handler = (req: { path: string; method: string; body: any; headers: http.IncomingHttpHeaders }, res: http.ServerResponse) => void;

export async function startServer(handler: Handler): Promise<MockServer> {
  const requests: MockServer['requests'] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body: any = undefined;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      requests.push({ path: req.url ?? '', headers: req.headers, body });
      handler({ path: req.url ?? '', method: req.method ?? 'GET', body, headers: req.headers }, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

/** Writes SSE events in deliberately awkward small chunks to exercise the parser. */
export async function writeSSE(res: http.ServerResponse, events: { event?: string; data: string }[]): Promise<void> {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const text = events.map((e) => (e.event ? `event: ${e.event}\n` : '') + `data: ${e.data}\n\n`).join('');
  for (let i = 0; i < text.length; i += 7) {
    res.write(text.slice(i, i + 7));
    await new Promise((r) => setImmediate(r));
  }
  res.end();
}

export interface ScriptedTurn {
  content?: string;
  toolCalls?: { name: string; arguments: unknown }[];
}

/** An OpenAI-compatible chat server that replays a fixed script — a stand-in for a real local model. */
export function openAIChunks(turn: ScriptedTurn, usage = true): { data: string }[] {
  const chunks: { data: string }[] = [];
  const content = turn.content ?? '';
  for (let i = 0; i < content.length; i += 5) {
    chunks.push({ data: JSON.stringify({ choices: [{ index: 0, delta: { content: content.slice(i, i + 5) } }] }) });
  }
  (turn.toolCalls ?? []).forEach((c, index) => {
    const args = JSON.stringify(c.arguments);
    const mid = Math.floor(args.length / 2);
    chunks.push({
      data: JSON.stringify({
        choices: [{ index: 0, delta: { tool_calls: [{ index, id: `call_${index}`, type: 'function', function: { name: c.name, arguments: args.slice(0, mid) } }] } }],
      }),
    });
    chunks.push({
      data: JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: args.slice(mid) } }] } }] }),
    });
  });
  chunks.push({
    data: JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: turn.toolCalls?.length ? 'tool_calls' : 'stop' }] }),
  });
  if (usage) chunks.push({ data: JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } }) });
  chunks.push({ data: '[DONE]' });
  return chunks;
}

export async function scriptedOpenAIServer(script: ScriptedTurn[]): Promise<MockServer> {
  let i = 0;
  return startServer((req, res) => {
    if (req.path.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-coder' }] }));
      return;
    }
    const turn = script[Math.min(i++, script.length - 1)];
    void writeSSE(res, openAIChunks(turn));
  });
}
