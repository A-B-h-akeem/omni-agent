import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { trimHistory } from '../src/core/agent';
import { compileExpr } from '../src/core/data/expr';
import { profileTable } from '../src/core/data/profile';
import { loadTable, parseCSV, Table, toCSV, typeTable } from '../src/core/data/table';
import { analyzeAudio } from '../src/core/media/audio';
import { analyzeModel } from '../src/core/media/model3d';
import { parseToolCalls, ToolTagFilter } from '../src/core/promptTools';
import { readSSE } from '../src/core/sse';
import { createWorkspaceTools } from '../src/core/tools/workspaceTools';
import { ChatMessage } from '../src/core/types';

/** Seeded PRNG so any failure is reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  const next = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: T[]) => xs[Math.floor(next() * xs.length)],
    // Whole characters (not UTF-16 halves), so generated text is always valid Unicode.
    str: (n: number, alphabet: string) => { const cs = Array.from(alphabet); return Array.from({ length: n }, () => cs[Math.floor(next() * cs.length)]).join(''); },
  };
}

const NASTY = 'ab,;\t|"\'\n\r \\é😀{}[]<>:#=-+*/()0123456789.e\u0000';

test('fuzz: CSV round-trips any table and never throws on garbage', () => {
  const r = rng(1);
  for (let i = 0; i < 400; i++) {
    const cols = Array.from({ length: 1 + r.int(5) }, (_, k) => `c${k}_${r.str(r.int(4), 'xyz é')}`.trim() || `c${k}`);
    const t: Table = {
      columns: [...new Set(cols)],
      rows: Array.from({ length: r.int(8) }, () => Object.fromEntries([...new Set(cols)].map((c) => [c, r.str(r.int(12), NASTY.replace('\u0000', ''))]))),
    };
    const back = parseCSV(toCSV(t), ',');
    assert.deepEqual(back.columns, t.columns, `columns (seed iter ${i})`);
    // Rows that are entirely empty strings are indistinguishable from blank lines in CSV.
    const nonEmpty = t.rows.filter((row) => t.columns.some((c) => row[c] !== ''));
    const backNonEmpty = back.rows.filter((row) => back.columns.some((c) => row[c] !== ''));
    assert.deepEqual(backNonEmpty, nonEmpty.map((row) => Object.fromEntries(t.columns.map((c) => [c, String(row[c])]))), `rows (iter ${i})`);
  }
  for (let i = 0; i < 400; i++) {
    const garbage = r.str(r.int(300), NASTY);
    const t = parseCSV(garbage);
    profileTable(typeTable(t)); // must not throw
  }
});

test('fuzz: SSE parser gives identical events for every way of chunking the bytes', async () => {
  const r = rng(2);
  for (let i = 0; i < 150; i++) {
    const events = Array.from({ length: 1 + r.int(6) }, () => ({ event: r.next() < 0.3 ? r.str(5, 'abc') : undefined, data: r.str(r.int(30), 'ab {}":,é😀') }));
    const crlf = r.next() < 0.5;
    const nl = crlf ? '\r\n' : '\n';
    const raw = events.map((e) => (e.event ? `event: ${e.event}${nl}` : '') + `data: ${e.data}${nl}${nl}`).join('');
    const bytes = new TextEncoder().encode(raw);
    const collect = async (chunk: number) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          for (let k = 0; k < bytes.length; k += chunk) c.enqueue(bytes.slice(k, k + chunk));
          c.close();
        },
      });
      const out = [];
      for await (const m of readSSE(body)) out.push(m);
      return out;
    };
    const whole = await collect(bytes.length || 1);
    assert.deepEqual(await collect(1), whole, 'byte-by-byte (splits UTF-8 characters too)');
    assert.deepEqual(await collect(1 + r.int(7)), whole);
    assert.deepEqual(whole.map((m) => m.data), events.map((e) => e.data));
  }
});

test('fuzz: streamed tool-tag filter equals the parsed clean text, for any chunking', () => {
  const r = rng(3);
  for (let i = 0; i < 400; i++) {
    const parts = Array.from({ length: 1 + r.int(5) }, () =>
      r.next() < 0.4 ? `<tool_call>{"name":"t${r.int(3)}","arguments":{"x":${r.int(9)}}}</tool_call>` : r.str(r.int(20), 'ab <>/_tool call'),
    );
    const text = parts.join('');
    const f = new ToolTagFilter();
    let out = '';
    for (let k = 0; k < text.length; ) {
      const n = 1 + r.int(6);
      out += f.push(text.slice(k, k + n));
      k += n;
    }
    out += f.flush();
    const parsed = parseToolCalls(text);
    assert.equal(out.trim(), parsed.cleanText, `iteration ${i}: ${JSON.stringify(text)}`);
    assert.equal(parsed.calls.length, parts.filter((p) => p.startsWith('<tool_call>')).length);
  }
});

test('fuzz: expression compiler only ever throws clean errors and never evaluates code', () => {
  const r = rng(4);
  const tokens = ['a', 'b', '[my col]', '1', '2.5', '"s"', "'t'", '+', '-', '*', '/', '%', '(', ')', ',', '==', '!=', '<', '>=', 'and', 'or', 'not', 'round(', 'upper(', 'if(', 'len(', 'constructor', '__proto__', 'process', 'this', '`x`', '\\', ';'];
  const cols = ['a', 'b', 'my col'];
  let compiled = 0;
  for (let i = 0; i < 3000; i++) {
    const src = Array.from({ length: 1 + r.int(8) }, () => r.pick(tokens)).join(' ');
    try {
      const f = compileExpr(src, cols);
      compiled++;
      const v = f({ a: 3, b: 'x', 'my col': null });
      assert.ok(v === null || ['string', 'number', 'boolean'].includes(typeof v), `${src} → ${typeof v}`);
    } catch (e) {
      assert.ok(e instanceof Error, `non-Error thrown for ${src}`);
      assert.ok(e.message.length < 400);
    }
  }
  assert.ok(compiled > 20, `some random inputs are valid expressions (${compiled})`);
  assert.throws(() => compileExpr('constructor.constructor("return process")()', cols), /Unknown column|Unexpected/);
});

test('fuzz: audio and 3D analyzers never throw on random or truncated files', () => {
  const r = rng(5);
  const headers = [Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ', 'latin1'), Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1'), Buffer.from([0xff, 0xfb, 0x90, 0x44]), Buffer.from('glTF\x02\x00\x00\x00', 'latin1'), Buffer.from('v 1 2 3\nf 1 2 3\n')];
  for (let i = 0; i < 1500; i++) {
    const body = Buffer.from(Array.from({ length: r.int(400) }, () => r.int(256)));
    const buf = r.next() < 0.7 ? Buffer.concat([r.pick(headers), body]) : body;
    const a = analyzeAudio(buf);
    assert.ok(['wav', 'mp3', 'unknown'].includes(a.format));
    const m = analyzeModel(buf, r.pick(['x.glb', 'x.obj', 'x']));
    assert.ok(['glb', 'obj', 'unknown'].includes(m.format));
  }
});

test('fuzz: tool-call text parser never throws', () => {
  const r = rng(6);
  for (let i = 0; i < 2000; i++) {
    const s = r.str(r.int(120), '<tool_call></>{}[]":, name arguments 123\n`json');
    const { calls } = parseToolCalls(s);
    for (const c of calls) assert.doesNotThrow(() => JSON.parse(c.arguments));
  }
});

// ----------------------------------------------------------- performance

test('perf: profiles and cleans a 100,000-row CSV within budget', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-perf-'));
  const lines = ['id,date,region,amount,note'];
  for (let i = 0; i < 100_000; i++) lines.push(`${i},2026-0${1 + (i % 9)}-1${i % 9},${['North', 'south ', 'EAST', 'West'][i % 4]},${(i * 7) % 1000}.5,"note, ${i % 13}"`);
  await fs.writeFile(path.join(dir, 'big.csv'), lines.join('\n'));
  const t0 = Date.now();
  const t = await loadTable(path.join(dir, 'big.csv'));
  const p = profileTable(t);
  const ms = Date.now() - t0;
  assert.equal(p.rows, 100_000);
  assert.ok(ms < 8000, `load + profile took ${ms} ms`);
});

test('perf: searches a 3,000-file workspace within budget', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-perf-ws-'));
  for (let d = 0; d < 30; d++) {
    await fs.mkdir(path.join(dir, `pkg${d}`, 'src'), { recursive: true });
    await Promise.all(Array.from({ length: 100 }, (_, f) => fs.writeFile(path.join(dir, `pkg${d}`, 'src', `f${f}.ts`), `export const v${f} = ${f};\n// TODO ${d}-${f}\n`.repeat(20))));
  }
  await fs.mkdir(path.join(dir, 'node_modules', 'huge'), { recursive: true });
  await fs.writeFile(path.join(dir, 'node_modules', 'huge', 'x.js'), 'TODO');
  const tools = createWorkspaceTools({ root: dir, isAutoApproved: () => true, approve: async () => true }, 'ask');
  const t0 = Date.now();
  const r = await tools.execute('search_files', JSON.stringify({ pattern: 'TODO 29-99' }), {});
  const ms = Date.now() - t0;
  assert.match(r.output, /pkg29\/src\/f99\.ts:2: \/\/ TODO 29-99/);
  assert.ok(!r.output.includes('node_modules'));
  assert.ok(ms < 10_000, `search took ${ms} ms`);
});

test('perf: context trimming of a 2,000-message history is fast and keeps the latest turn', () => {
  const msgs: ChatMessage[] = [];
  for (let i = 0; i < 1000; i++) {
    msgs.push({ role: 'user', content: `question ${i} ${'x'.repeat(200)}` });
    msgs.push({ role: 'assistant', content: `answer ${i} ${'y'.repeat(200)}` });
  }
  const t0 = Date.now();
  const out = trimHistory(msgs, 4000);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(out.at(-1)!.content.startsWith('answer 999'), true);
  assert.ok(out.length < msgs.length);
});
