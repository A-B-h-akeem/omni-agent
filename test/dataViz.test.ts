import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { Agent } from '../src/core/agent';
import { createDataTools, DataToolHost, RenderRequest } from '../src/core/data/dataTools';
import { loadTable } from '../src/core/data/table';
import { PythonKernel } from '../src/core/python';
import { ToolRegistry } from '../src/core/tools/registry';
import { createWorkspaceTools } from '../src/core/tools/workspaceTools';
import { ChatRequest, ChatResult, LLMProvider } from '../src/core/types';
import { prepareChart } from '../src/core/viz/chartSpec';

const ROOT = path.join(__dirname, '..', '..');
const FIX = path.join(ROOT, 'test', 'fixtures', 'data');
const loadFix = (p: string) => loadTable(path.join(FIX, p));

// ------------------------------------------------------------ chart specs

test('chart: inlines the data file, adds defaults, compiles', async () => {
  const c = await prepareChart(
    { mark: 'bar', encoding: { x: { field: 'region', type: 'nominal' }, y: { aggregate: 'sum', field: 'units', type: 'quantitative' } } },
    { dataFile: 'sales_messy.csv', loadData: loadFix },
  );
  assert.equal(c.spec.data.values.length, 11);
  assert.equal(c.spec.$schema, 'https://vega.github.io/schema/vega-lite/v6.json');
  assert.equal(c.spec.width, 'container');
  assert.equal(c.markSummary, 'bar');
});

test('chart: unknown field is rejected with a "did you mean" hint', async () => {
  await assert.rejects(
    prepareChart({ mark: 'line', encoding: { x: { field: 'Date', type: 'temporal' }, y: { field: 'units', type: 'quantitative' } } }, { dataFile: 'sales_messy.csv', loadData: loadFix }),
    /field\(s\) "Date" \(did you mean "date"\?\) that are not in the data\. Available columns: order_id, date/,
  );
});

test('chart: fields created by transforms are allowed', async () => {
  const c = await prepareChart(
    {
      transform: [
        { calculate: 'datum.units * datum.unit_price', as: 'revenue' },
        { aggregate: [{ op: 'sum', field: 'revenue', as: 'total' }], groupby: ['region'] },
      ],
      mark: 'bar',
      encoding: { x: { field: 'region', type: 'nominal', sort: '-y' }, y: { field: 'total', type: 'quantitative' } },
    },
    { dataFile: 'sales_messy.csv', loadData: loadFix },
  );
  assert.equal(c.rows, 11);
  const folded = await prepareChart(
    { data: { values: [{ a: 1, b: 2 }] }, transform: [{ fold: ['a', 'b'] }], mark: 'bar', encoding: { x: { field: 'key', type: 'nominal' }, y: { field: 'value', type: 'quantitative' } } },
    { loadData: loadFix },
  );
  assert.equal(folded.rows, 1);
});

test('chart: structural errors and missing data are reported', async () => {
  await assert.rejects(prepareChart({ mark: 'bar', encoding: {} }, { loadData: loadFix }), /no data/);
  await assert.rejects(prepareChart('{not json', { loadData: loadFix }), /not valid JSON/);
  await assert.rejects(
    prepareChart({ data: { values: [{ a: 1 }] }, mark: 'bar', encoding: { x: { field: 'a', type: 'quantitative' } }, layer: 'oops' }, { loadData: loadFix }),
    /Invalid Vega-Lite spec/,
  );
});

test('chart: layered and concatenated specs with data.url', async () => {
  const c = await prepareChart(
    {
      data: { url: 'sales_messy.csv' },
      hconcat: [
        { mark: 'point', encoding: { x: { field: 'units', type: 'quantitative' }, y: { field: 'unit_price', type: 'quantitative' } } },
        { layer: [{ mark: 'bar', encoding: { x: { field: 'product', type: 'nominal' }, y: { aggregate: 'count', type: 'quantitative' } } }] },
      ],
    },
    { loadData: loadFix },
  );
  assert.equal(c.markSummary, 'point + bar');
  assert.equal(c.spec.data.values.length, 11);
});

// ------------------------------------------------------------ python

const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';
const hasPython = spawnSync(pythonCmd, ['--version']).status === 0;
const hasPandas = hasPython && spawnSync(pythonCmd, ['-c', 'import pandas, matplotlib']).status === 0;
const kernels: PythonKernel[] = [];
after(() => kernels.forEach((k) => k.dispose()));

function newKernel(cwd: string, figDir: string) {
  const k = new PythonKernel({ python: pythonCmd, scriptPath: path.join(ROOT, 'resources', 'omni_kernel.py'), cwd, figureDir: figDir });
  kernels.push(k);
  return k;
}

test('python kernel: state persists, last expression returned, errors reported', { skip: !hasPython && 'python not installed' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-py-'));
  const k = newKernel(dir, path.join(dir, 'figs'));
  const a = await k.run('x = 21\nprint("hello")');
  assert.equal(a.ok, true);
  assert.equal(a.stdout.trim(), 'hello');
  const b = await k.run('x * 2');
  assert.equal(b.result, '42');
  const c = await k.run('1/0');
  assert.equal(c.ok, false);
  assert.match(c.error!, /ZeroDivisionError/);
  const d = await k.run('x');
  assert.equal(d.result, '21', 'session survives an error');
});

test('python kernel: timeout restarts the session', { skip: !hasPython && 'python not installed' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-py-'));
  const k = newKernel(dir, path.join(dir, 'figs'));
  await k.run('y = 5');
  const slow = await k.run('import time\ntime.sleep(10)', 1500);
  assert.equal(slow.ok, false);
  assert.match(slow.error!, /Timed out.*restarted/);
  const after = await k.run('y');
  assert.match(after.error ?? '', /NameError/, 'variables were lost after restart');
});

test('python kernel: pandas DataFrame output and matplotlib figures', { skip: !hasPandas && 'pandas/matplotlib not installed' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-py-'));
  const k = newKernel(dir, path.join(dir, 'figs'));
  const r = await k.run(`import pandas as pd, matplotlib.pyplot as plt
df = pd.DataFrame({"a": [1, 2, 3], "b": [4, 5, 6]})
df.plot(x="a", y="b")
df.describe()`);
  assert.equal(r.ok, true, r.error ?? '');
  assert.match(r.result!, /DataFrame shape=\(8, 2\)/);
  assert.equal(r.figures.length, 1);
  assert.ok((await fs.stat(r.figures[0])).size > 1000, 'PNG written');
});

// ------------------------------------------------------------ tools + agent

class ScriptedProvider implements LLMProvider {
  requests: ChatRequest[] = [];
  constructor(private script: ((req: ChatRequest) => ChatResult)[]) {}
  async chat(req: ChatRequest): Promise<ChatResult> {
    this.requests.push(req);
    return this.script[Math.min(this.requests.length - 1, this.script.length - 1)](req);
  }
  async listModels() {
    return [];
  }
}

async function dataWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-dataws-'));
  await fs.mkdir(path.join(root, 'data'));
  await fs.copyFile(path.join(FIX, 'sales_messy.csv'), path.join(root, 'data', 'sales.csv'));
  return root;
}

function fakeHost(root: string, renders: RenderRequest[], renderOk = true): DataToolHost {
  return {
    root,
    isAutoApproved: () => true,
    approve: async () => true,
    viz: {
      render: async (req) => {
        renders.push(req);
        if (!renderOk) return { ok: false, error: 'Unrecognized signal name: "foo"' };
        return { ok: true, image: req.kind !== 'table' && req.exportFormat === 'svg' ? '<svg xmlns="http://www.w3.org/2000/svg"/>' : undefined };
      },
    },
  };
}

test('data tools: render failures go back to the model; exports are written', async () => {
  const root = await dataWorkspace();
  const renders: RenderRequest[] = [];
  const reg = new ToolRegistry(createDataTools(fakeHost(root, renders)));
  const spec = { mark: 'bar', encoding: { x: { field: 'region', type: 'nominal' }, y: { aggregate: 'count', type: 'quantitative' } } };
  const ok = await reg.execute('create_chart', JSON.stringify({ title: 'Orders by region', spec, data_file: 'data/sales.csv', save_as: 'charts/orders.svg' }), {});
  assert.equal(ok.ok, true, ok.output);
  assert.match(ok.output, /Rendered "Orders by region" \(bar, 11 data rows\).*Saved to charts\/orders\.svg/);
  assert.equal(await fs.readFile(path.join(root, 'charts', 'orders.svg'), 'utf8'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  assert.equal(renders[0].kind, 'vega-lite');

  const bad = new ToolRegistry(createDataTools(fakeHost(root, [], false)));
  const r = await bad.execute('create_chart', JSON.stringify({ title: 'x', spec, data_file: 'data/sales.csv' }), {});
  assert.equal(r.ok, false);
  assert.match(r.output, /failed to render: Unrecognized signal/);

  const table = await reg.execute('show_table', JSON.stringify({ path: 'data/sales.csv', max_rows: 5 }), {});
  assert.match(table.output, /Showing 5 of 11 rows/);
  const diagram = await reg.execute('show_diagram', JSON.stringify({ title: 'Flow', mermaid: 'flowchart LR\n A-->B', save_as: 'docs/flow.mmd' }), {});
  assert.equal(diagram.ok, true, diagram.output);
  assert.equal(await fs.readFile(path.join(root, 'docs', 'flow.mmd'), 'utf8'), 'flowchart LR\n A-->B\n');
});

test('END-TO-END data mode: profile → clean → save → chart, driven by the agent loop', async () => {
  const root = await dataWorkspace();
  const renders: RenderRequest[] = [];
  const host = fakeHost(root, renders);
  const tools = createWorkspaceTools(host, 'data');
  createDataTools(host).forEach((t) => tools.add(t));

  const provider = new ScriptedProvider([
    () => ({ content: 'Profiling first.', toolCalls: [{ id: '1', name: 'profile_data', arguments: '{"path":"data/sales.csv"}' }] }),
    (req) => {
      const profile = req.messages.at(-1)!.content;
      assert.match(profile, /1 exact duplicate rows/);
      return {
        content: '',
        toolCalls: [{
          id: '2',
          name: 'transform_data',
          arguments: JSON.stringify({
            input: 'data/sales.csv',
            output: 'data/clean/sales_clean.csv',
            steps: [
              { op: 'dedupe' }, { op: 'trim' }, { op: 'case', columns: ['region'], to: 'title' },
              { op: 'parse_date', column: 'date' }, { op: 'replace', column: 'units', mapping: { two: 2 } },
              { op: 'cast', column: 'units', to: 'number' }, { op: 'drop_null', columns: ['units', 'unit_price'] },
              { op: 'derive', column: 'revenue', expr: 'units * unit_price' },
            ],
          }),
        }],
      };
    },
    (req) => {
      assert.match(req.messages.at(-1)!.content, /11 rows × 7 cols → 8 rows × 8 cols\nSaved to data\/clean\/sales_clean\.csv/);
      return {
        content: '',
        toolCalls: [{
          id: '3',
          name: 'create_chart',
          arguments: JSON.stringify({
            title: 'Revenue by region',
            data_file: 'data/clean/sales_clean.csv',
            spec: { mark: 'bar', encoding: { x: { field: 'region', type: 'nominal', sort: '-y' }, y: { aggregate: 'sum', field: 'revenue', type: 'quantitative', title: 'Revenue' } } },
          }),
        }],
      };
    },
    () => ({ content: 'Cleaned 11 → 8 rows and charted revenue by region.', toolCalls: [] }),
  ]);

  const stats = await new Agent().run('Clean data/sales.csv and chart revenue by region', {
    provider, config: { id: 'x', kind: 'openai-compatible', baseUrl: '', model: 'x' }, tools, systemPrompt: 's', maxSteps: 10,
  });
  assert.equal(stats.toolErrors, 0);
  assert.equal(stats.toolCalls, 3);
  const clean = await loadTable(path.join(root, 'data', 'clean', 'sales_clean.csv'));
  assert.equal(clean.rows.length, 8);
  assert.deepEqual([...new Set(clean.rows.map((r) => r.region))].sort(), ['East', 'North', 'South', 'West']);
  assert.equal(renders.length, 1);
  assert.equal((renders[0] as any).spec.data.values.length, 8);
  // Original file untouched.
  assert.equal((await loadTable(path.join(root, 'data', 'sales.csv'))).rows.length, 11);
});

// ------------------------------------------------ near-miss tool arguments
// Taken from a real run of a 4B local model (qwen3.5:4b on Ollama).

test('chart: encoding given as a list is converted, not silently dropped', async () => {
  const c = await prepareChart(
    {
      data: { url: 'sales_messy.csv' },
      mark: 'bar',
      encoding: [
        { channel: 'x', field: 'region', type: 'nominal', axis: { label: 'Region' } },
        { channel: 'y', field: 'units', type: 'quantitative', aggregation: { arg: 'sum' } },
      ],
    },
    { loadData: loadFix },
  );
  assert.deepEqual(Object.keys(c.spec.encoding), ['x', 'y']);
  assert.equal(c.spec.encoding.x.axis.title, 'Region');
  assert.equal(c.spec.encoding.y.aggregate, 'sum');
  assert.ok(c.warnings.some((w) => /converted/.test(w)));
});

test('chart: a chart with no usable encoding is an error, not a success', async () => {
  await assert.rejects(
    prepareChart({ data: { values: [{ a: 1 }] }, mark: 'bar', encoding: [{ channel: 'nonsense', field: 'a' }] }, { loadData: loadFix }),
    /have no encoding/,
  );
  await assert.rejects(
    prepareChart({ data: { values: [{ a: 1 }] }, mark: 'bar', encoding: { colour: { field: 'a', type: 'nominal' } } }, { loadData: loadFix }),
    /would render incorrectly|no encoding/,
  );
  // Layers inherit the parent's encoding — not an error.
  const ok = await prepareChart(
    { data: { values: [{ a: 1, b: 2 }] }, encoding: { x: { field: 'a', type: 'quantitative' }, y: { field: 'b', type: 'quantitative' } }, layer: [{ mark: 'line' }, { mark: 'point' }] },
    { loadData: loadFix },
  );
  assert.equal(ok.markSummary, 'line + point');
});

test('pipeline accepts near-miss steps and never silently changes meaning', async () => {
  const { runPipeline } = await import('../src/core/data/transform.js');
  const t = await loadFix('sales_messy.csv');
  // group_by with the aggregate at step level (real model output) → sum, not count
  const g = await runPipeline(t, [
    { op: 'drop_null', columns: ['units'] },
    { op: 'filter', where: 'units != "two"' },
    { aggregate: 'sum', as: 'total_units', by: ['product'], channel: 'units', field: 'units', op: 'group_by' },
  ], loadFix);
  assert.deepEqual(g.table.columns, ['product', 'total_units']);
  assert.equal(g.table.rows.find((r) => r.product === 'Gizmo')!.total_units, 414);
  assert.match(g.log[2].note!, /ignored unknown key\(s\): channel/);
  // derive with "as", op aliases, sort with order
  const d = await runPipeline(t, [{ op: 'dropna', subset: 'unit_price' }, { op: 'calculate', as: 'double', expression: 'unit_price * 2' }, { op: 'sort_by', column: 'double', order: 'desc' }, { op: 'head', n: 1 }], loadFix);
  assert.equal(d.table.rows[0].double, 2400);
  // aggregate without a column is an error, not a silent count
  await assert.rejects(runPipeline(t, [{ op: 'group_by', by: ['region'], fn: 'sum', as: 'x' }], loadFix), /needs a "column"/);
  // derive with a value mapping gets a helpful pointer to "replace"
  await assert.rejects(runPipeline(t, [{ op: 'derive', column: 'r', mapping: { a: 1 } }], loadFix), /use \{"op":"replace"/);
});

test('transform_data accepts steps sent as a JSON string; Python errors count as tool failures', { skip: !hasPython && 'python not installed' }, async () => {
  const root = await dataWorkspace();
  const host = fakeHost(root, []);
  host.python = () => newKernel(root, path.join(root, '.figs'));
  const reg = new ToolRegistry(createDataTools(host));
  const r = await reg.execute('transform_data', JSON.stringify({ input: 'data/sales.csv', steps: '[{"op":"dedupe"}]' }), {});
  assert.equal(r.ok, true, r.output);
  assert.match(r.output, /11 rows × 7 cols → 10 rows/);
  const py = await reg.execute('run_python', JSON.stringify({ code: 'undefined_name + 1' }), {});
  assert.equal(py.ok, false);
  assert.match(py.output, /Python raised an error[\s\S]*NameError/);
});

test('chart: "count" over pre-aggregated data (every bar = 1) is refused with a fix', async () => {
  // Real mistake from qwen3.5:4b: counting rows of a one-row-per-product file.
  const values = [{ product: 'Widget', num_orders: 5 }, { product: 'Gadget', num_orders: 3 }, { product: 'Gizmo', num_orders: 2 }];
  await assert.rejects(
    prepareChart({ data: { values }, mark: 'bar', encoding: { x: { aggregate: 'count', field: 'num_orders' }, y: { field: 'product', type: 'ordinal' } } }, { loadData: loadFix }),
    /Every product appears in exactly one row, so "count" would draw every mark as 1.*"field": "num_orders"/,
  );
  // Counting raw rows is fine.
  const ok = await prepareChart({ data: { url: 'sales_messy.csv' }, mark: 'bar', encoding: { x: { aggregate: 'count', type: 'quantitative' }, y: { field: 'product', type: 'nominal' } } }, { loadData: loadFix });
  assert.equal(ok.rows, 11);
});

test('chart: single objects where lists are expected (real qwen3.5:4b slips) no longer crash', async () => {
  const load = async () => ({ columns: ['product', 'units'], rows: [{ product: 'a', units: 1 }, { product: 'b', units: 2 }, { product: 'a', units: 3 }] });
  const enc = { x: { field: 'product', type: 'nominal' }, y: { field: 't', type: 'quantitative' } };
  const a = await prepareChart({ mark: 'bar', transform: { aggregate: [{ op: 'sum', field: 'units', as: 't' }], groupby: ['product'] }, encoding: enc }, { dataFile: 'x.csv', loadData: load });
  assert.ok(Array.isArray(a.spec.transform));
  const b = await prepareChart({ mark: 'bar', transform: [{ aggregate: { op: 'sum', field: 'units', as: 't' }, groupby: 'product' }], encoding: enc }, { dataFile: 'x.csv', loadData: load });
  assert.ok(Array.isArray(b.spec.transform[0].aggregate) && Array.isArray(b.spec.transform[0].groupby));
  const c = await prepareChart({ layer: { mark: 'bar', encoding: { x: { field: 'product', type: 'nominal' }, y: { field: 'units', type: 'quantitative' } } } }, { dataFile: 'x.csv', loadData: load });
  assert.equal(c.markSummary, 'bar');
});

test('pipeline: key-style steps work; a step without an op gets a clear error', async () => {
  const { runPipeline } = await import('../src/core/data/transform.js');
  const t = await loadFix('sales_messy.csv');
  const r = await runPipeline(t, [{ dedupe: {} }, { group_by: { by: ['product'], aggs: [{ column: 'order_id', fn: 'count', as: 'n' }] } }] as any, loadFix);
  assert.deepEqual(r.table.columns, ['product', 'n']);
  await assert.rejects(runPipeline(t, [{ foo: 1, bar: 2 }] as any, loadFix), /each step needs an "op".*Got keys: foo, bar/s);
});

test('chart errors explain what is wrong instead of echoing the spec; "all" columns; Python syntax errors are concise', async () => {
  await assert.rejects(
    prepareChart({ data: { values: [{ a: 1 }] }, config: { bar: { mark: 'bar' } }, encoding: { x: { field: 'a', type: 'quantitative' } } }, { loadData: loadFix }),
    (e: Error) => /no "mark"/.test(e.message) && /belong at the top level/.test(e.message) && !e.message.includes('$schema'),
  );
  const { runPipeline } = await import('../src/core/data/transform.js');
  const r = await runPipeline(await loadFix('sales_messy.csv'), [{ op: 'dedupe', columns: 'all' }], loadFix);
  assert.equal(r.table.rows.length, 10);
});

test('python kernel: syntax errors show the faulty line, not kernel internals', { skip: !hasPython && 'python not installed' }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-py-'));
  const k = newKernel(dir, path.join(dir, 'figs'));
  const r = await k.run('x = (1, 2\nprint(x)');
  assert.equal(r.ok, false);
  assert.match(r.error!, /SyntaxError/);
  assert.doesNotMatch(r.error!, /ast\.py|omni_kernel/);
});

test('quick_chart builds valid, correct charts from flat arguments', async () => {
  const { quickChartSpec } = await import('../src/core/data/dataTools.js');
  const load = async () => (await loadFix('sales_messy.csv'));
  for (const [args, mark] of [
    [{ chart_type: 'bar', x: 'region', y: 'units', aggregate: 'sum', sort: 'descending' }, 'bar'],
    [{ chart_type: 'horizontal_bar', x: 'product', y: 'units', aggregate: 'mean' }, 'bar'],
    [{ chart_type: 'line', x: 'date', y: 'units' }, 'line'],
    [{ chart_type: 'scatter', x: 'units', y: 'unit_price', color: 'region' }, 'point'],
    [{ chart_type: 'pie', x: 'product', y: 'units', aggregate: 'sum' }, 'arc'],
    [{ chart_type: 'histogram', x: 'unit_price' }, 'bar'],
    [{ chart_type: 'heatmap', x: 'region', y: 'product', color: 'units' }, 'rect'],
    [{ chart_type: 'bar', x: 'region' }, 'bar'],
  ] as const) {
    const t = await load();
    const c = await prepareChart(quickChartSpec(args as any, t.rows[0]), { dataFile: 'sales_messy.csv', loadData: loadFix });
    assert.equal(c.markSummary, mark, JSON.stringify(args));
  }
  const bar = quickChartSpec({ chart_type: 'bar', x: 'region', y: 'units', aggregate: 'sum', sort: 'descending' });
  assert.equal(bar.encoding.x.sort, '-y');
  assert.equal(bar.encoding.y.aggregate, 'sum');
  assert.equal(quickChartSpec({ chart_type: 'line', x: 'date', y: 'units' }, { date: '2026-01-05' }).encoding.x.type, 'temporal');
  assert.throws(() => quickChartSpec({ chart_type: 'heatmap', x: 'a' } as any), /heatmap needs/);

  const root = await dataWorkspace();
  const renders: RenderRequest[] = [];
  const reg = new ToolRegistry(createDataTools(fakeHost(root, renders)));
  const ok = await reg.execute('quick_chart', JSON.stringify({ data_file: 'data/sales.csv', chart_type: 'bar', x: 'product', y: 'units', aggregate: 'sum', sort: 'descending' }), {});
  assert.equal(ok.ok, true, ok.output);
  assert.match(ok.output, /Rendered "bar of units by product"/);
  const typo = await reg.execute('quick_chart', JSON.stringify({ data_file: 'data/sales.csv', chart_type: 'bar', x: 'Product' }), {});
  assert.match(typo.output, /Unknown column\(s\) "Product" \(did you mean "product"\?\)/);
});

test('python kernel: a late "exit" from the killed process does not break the restarted session (Linux/macOS hang)', { skip: !hasPython && 'python not installed', timeout: 30_000 }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-py-'));
  const k = newKernel(dir, path.join(dir, 'figs'));
  assert.equal((await k.run('1')).result, '1');
  const old = (k as any).proc;
  k.dispose();
  const next = k.run('2 + 2'); // starts a new session
  await new Promise((r) => setTimeout(r, 0));
  old.emit('exit', null); // the killed process's exit event arriving after the restart, as on Linux/macOS
  assert.equal((await next).result, '4');
});
