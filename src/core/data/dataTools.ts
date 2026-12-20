import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { formatKernelResult, PythonKernel } from '../python';
import { Tool } from '../tools/registry';
import { resolveInWorkspace, ToolHost } from '../tools/workspaceTools';
import { prepareChart } from '../viz/chartSpec';
import { formatProfile, profileTable } from './profile';
import { loadTable, previewTable, saveTable, Table } from './table';
import { OPS_DOC, runPipeline } from './transform';

export type RenderRequest =
  | { kind: 'vega-lite'; title: string; spec: any; exportFormat?: 'svg' | 'png' }
  | { kind: 'mermaid'; title: string; code: string; exportFormat?: 'svg' | 'png' }
  | { kind: 'table'; title: string; table: Table; totalRows: number };

export interface RenderResult {
  ok: boolean;
  error?: string;
  /** Exported image when exportFormat was requested: SVG markup or a PNG data URL. */
  image?: string;
}

/** Shows charts/diagrams/tables to the user (a VS Code webview panel in the extension). */
export interface VizHost {
  render(req: RenderRequest): Promise<RenderResult>;
}

export interface DataToolHost extends ToolHost {
  viz?: VizHost;
  /** Lazily created persistent Python session; undefined disables run_python. */
  python?: () => PythonKernel;
  onFigures?(paths: string[]): void;
}

export function createDataTools(host: DataToolHost): Tool[] {
  const load = (p: string) => loadTable(resolveInWorkspace(host, p));
  const tools: Tool[] = [profileData(host, load), transformData(host, load)];
  if (host.python) tools.push(runPython(host));
  if (host.viz) tools.push(quickChart(host, load), createChart(host, load), showTable(host, load), showDiagram(host));
  return tools;
}

async function confirmWrite(host: ToolHost, abs: string, what: string): Promise<void> {
  if (host.isAutoApproved('write')) return;
  let exists = false;
  try {
    await fs.access(abs);
    exists = true;
  } catch {
    /* new file */
  }
  const rel = path.relative(host.root!, abs).split(path.sep).join('/');
  const ok = await host.approve({ kind: 'write', title: `${exists ? 'Overwrite' : 'Create'} ${rel}`, detail: what });
  if (!ok) throw new Error('The user rejected writing this file.');
}

function profileData(host: DataToolHost, load: (p: string) => Promise<Table>): Tool {
  return {
    spec: {
      name: 'profile_data',
      description: 'Load a dataset (CSV, TSV, JSON, JSONL) and return a data-quality profile: column types, missing values, duplicates, outliers, inconsistent text, plus a preview. Always start data work with this.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Data file relative to the workspace root.' } },
        required: ['path'],
      },
    },
    async run(args) {
      const t = await load(args.path);
      return `${formatProfile(profileTable(t), args.path)}\n\nPreview:\n${previewTable(t, 8)}`;
    },
  };
}

function transformData(host: DataToolHost, load: (p: string) => Promise<Table>): Tool {
  return {
    spec: {
      name: 'transform_data',
      description: `Clean and reshape a dataset with a JSON pipeline (no code needed) and optionally save the result. Returns rows before/after each step, a preview and a profile of the result.\n${OPS_DOC}`,
      parameters: {
        type: 'object',
        properties: {
          input: { type: 'string', description: 'Input data file relative to the workspace root.' },
          steps: { type: 'array', items: { type: 'object' }, description: 'Pipeline steps, e.g. [{"op":"trim"},{"op":"dedupe"}]' },
          output: { type: 'string', description: 'Where to save the result (.csv/.tsv/.json/.jsonl). Omit to preview only. Do not overwrite the input unless the user asked.' },
        },
        required: ['input', 'steps'],
      },
    },
    async run(args) {
      if (typeof args.steps === 'string') {
        try {
          args.steps = JSON.parse(args.steps); // some models send the array as a JSON string
        } catch {
          /* reported below */
        }
      }
      if (args.steps && !Array.isArray(args.steps) && typeof args.steps === 'object') args.steps = [args.steps];
      if (!Array.isArray(args.steps)) throw new Error('"steps" must be an array of step objects.');
      const input = await load(args.input);
      const { table, log } = await runPipeline(input, args.steps, load);
      const lines = log.map((l) => `${l.step}. ${l.op}: ${l.rowsBefore} → ${l.rowsAfter} rows${l.note ? ` (${l.note})` : ''}`);
      let saved = '';
      if (args.output) {
        const abs = resolveInWorkspace(host, args.output);
        await confirmWrite(host, abs, `${table.rows.length} rows × ${table.columns.length} columns`);
        await saveTable(table, abs);
        host.onFileWritten?.(abs);
        saved = `\nSaved to ${args.output}.`;
      }
      const prof = profileTable(table);
      return [
        `Pipeline on ${args.input}: ${input.rows.length} rows × ${input.columns.length} cols → ${table.rows.length} rows × ${table.columns.length} cols${saved}`,
        ...lines,
        '',
        `Remaining issues: ${prof.issues.length ? '\n- ' + prof.issues.join('\n- ') : 'none'}`,
        '',
        'Preview:',
        previewTable(table, 10),
      ].join('\n');
    },
  };
}

function runPython(host: DataToolHost): Tool {
  return {
    spec: {
      name: 'run_python',
      description: 'Run Python code in a persistent session (variables survive between calls, like a notebook). pandas/numpy/matplotlib can be used if installed. The value of the last expression is returned; print() output is captured; matplotlib figures are saved and shown. Working directory = workspace root. Use for complex analysis, statistics, Excel/Parquet files, or anything transform_data cannot do.',
      parameters: {
        type: 'object',
        properties: {
          code: { type: 'string', description: 'Python code to execute.' },
          timeout_sec: { type: 'number', description: 'Default 120.' },
        },
        required: ['code'],
      },
    },
    async run(args, ctx) {
      const code = String(args.code ?? '');
      if (!code.trim()) throw new Error('"code" is empty.');
      if (!host.isAutoApproved('command')) {
        const ok = await host.approve({ kind: 'command', title: 'Run Python code', detail: code.slice(0, 4000) });
        if (!ok) throw new Error('The user rejected running this code.');
      }
      const r = await host.python!().run(code, (Number(args.timeout_sec) || 120) * 1000, ctx.signal);
      if (r.figures.length) host.onFigures?.(r.figures);
      if (!r.ok) throw new Error(`Python raised an error.
${formatKernelResult(r)}`);
      return formatKernelResult(r);
    },
  };
}

async function exportImage(host: DataToolHost, saveAs: string | undefined, image: string | undefined, specForJson: any): Promise<string> {
  if (!saveAs) return '';
  const abs = resolveInWorkspace(host, saveAs);
  const ext = path.extname(abs).toLowerCase();
  let data: string | Buffer;
  if (ext === '.json') data = JSON.stringify(specForJson, null, 2);
  else if (ext === '.svg') {
    if (!image) throw new Error('The chart rendered but SVG export failed.');
    data = image;
  } else if (ext === '.png') {
    if (!image?.startsWith('data:image/png;base64,')) throw new Error('The chart rendered but PNG export failed.');
    data = Buffer.from(image.slice('data:image/png;base64,'.length), 'base64');
  } else throw new Error('save_as must end in .png, .svg or .json');
  await confirmWrite(host, abs, `Export ${ext.slice(1).toUpperCase()}`);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, data);
  return ` Saved to ${saveAs}.`;
}

export type QuickChartType = 'bar' | 'horizontal_bar' | 'line' | 'area' | 'scatter' | 'pie' | 'histogram' | 'heatmap';

/** Build a correct Vega-Lite spec from a few flat arguments (much easier for small models than raw specs). */
export function quickChartSpec(a: { chart_type: QuickChartType; x: string; y?: string; aggregate?: string; color?: string; sort?: 'ascending' | 'descending' | 'none'; title?: string }, sample?: Record<string, unknown>): any {
  const agg = a.y ? (a.aggregate && a.aggregate !== 'none' ? (a.aggregate === 'avg' ? 'mean' : a.aggregate) : undefined) : 'count';
  const looksTemporal = sample && typeof sample[a.x] === 'string' && /^\d{4}-\d{2}/.test(String(sample[a.x]));
  const value = (field?: string) => (field ? { field, type: 'quantitative', ...(agg ? { aggregate: agg } : {}), title: agg && agg !== 'count' ? `${agg} of ${field}` : field } : { aggregate: 'count', type: 'quantitative', title: 'Count' });
  const sortBy = (axis: 'x' | 'y') => (a.sort === 'descending' ? `-${axis}` : a.sort === 'ascending' ? axis : undefined);
  const color = a.color ? { color: { field: a.color, type: 'nominal' } } : {};
  const tooltip = { tooltip: [{ field: a.x }, ...(a.y ? [{ field: a.y, ...(agg ? { aggregate: agg } : {}) }] : [])].filter((t) => t.field) };
  let spec: any;
  switch (a.chart_type) {
    case 'bar':
      spec = { mark: 'bar', encoding: { x: { field: a.x, type: 'nominal', sort: sortBy('y') ?? null, axis: { labelAngle: -30 } }, y: value(a.y), ...color } };
      break;
    case 'horizontal_bar':
      spec = { mark: 'bar', encoding: { y: { field: a.x, type: 'nominal', sort: sortBy('x') ?? null }, x: value(a.y), ...color } };
      break;
    case 'line':
    case 'area':
      spec = { mark: { type: a.chart_type, point: a.chart_type === 'line' }, encoding: { x: { field: a.x, type: looksTemporal ? 'temporal' : 'ordinal' }, y: value(a.y), ...color } };
      break;
    case 'scatter':
      if (!a.y) throw new Error('scatter needs "y"');
      spec = { mark: { type: 'point', filled: true }, encoding: { x: { field: a.x, type: 'quantitative' }, y: { field: a.y, type: 'quantitative' }, ...color } };
      break;
    case 'pie':
      spec = { mark: { type: 'arc', innerRadius: 40 }, encoding: { theta: value(a.y), color: { field: a.x, type: 'nominal' } } };
      break;
    case 'histogram':
      spec = { mark: 'bar', encoding: { x: { field: a.x, type: 'quantitative', bin: { maxbins: 20 } }, y: { aggregate: 'count', type: 'quantitative', title: 'Count' }, ...color } };
      break;
    case 'heatmap':
      if (!a.y || !a.color) throw new Error('heatmap needs "x", "y" (both categories) and "color" (the numeric value)');
      spec = { mark: 'rect', encoding: { x: { field: a.x, type: 'nominal' }, y: { field: a.y, type: 'nominal' }, color: { field: a.color, type: 'quantitative', aggregate: agg === 'count' ? 'sum' : agg ?? 'sum' } } };
      break;
    default:
      throw new Error(`chart_type must be one of: bar, horizontal_bar, line, area, scatter, pie, histogram, heatmap`);
  }
  Object.assign(spec.encoding, a.chart_type === 'heatmap' ? {} : tooltip);
  if (a.title) spec.title = a.title;
  return spec;
}

function quickChart(host: DataToolHost, load: (p: string) => Promise<Table>): Tool {
  return {
    spec: {
      name: 'quick_chart',
      description: 'Make a standard chart from a data file with a few simple arguments — the easiest and most reliable way to chart. Use create_chart only for custom Vega-Lite designs. Examples: total sales per region → {"chart_type":"bar","x":"region","y":"sales","aggregate":"sum","sort":"descending"}; trend → {"chart_type":"line","x":"month","y":"revenue"}; distribution → {"chart_type":"histogram","x":"price"}; share → {"chart_type":"pie","x":"category","y":"amount","aggregate":"sum"}.',
      parameters: {
        type: 'object',
        properties: {
          data_file: { type: 'string', description: 'CSV/JSON file in the workspace' },
          chart_type: { type: 'string', enum: ['bar', 'horizontal_bar', 'line', 'area', 'scatter', 'pie', 'histogram', 'heatmap'] },
          x: { type: 'string', description: 'Column for categories / x axis' },
          y: { type: 'string', description: 'Numeric column (omit to count rows)' },
          aggregate: { type: 'string', enum: ['sum', 'mean', 'median', 'min', 'max', 'count', 'none'], description: 'How to combine rows per x value (default: none)' },
          color: { type: 'string', description: 'Optional column to split by colour (heatmap: the numeric value)' },
          sort: { type: 'string', enum: ['descending', 'ascending', 'none'] },
          title: { type: 'string' },
          save_as: { type: 'string', description: 'Optional export path (.png/.svg/.json)' },
        },
        required: ['data_file', 'chart_type', 'x'],
      },
    },
    async run(args, ctx) {
      const t = await load(String(args.data_file));
      const missing = [args.x, args.y, args.color].filter((c) => c && !t.columns.includes(c));
      if (missing.length) {
        const hint = missing.map((m) => {
          const close = t.columns.find((c) => c.toLowerCase().replace(/[\s_]/g, '') === String(m).toLowerCase().replace(/[\s_]/g, ''));
          return close ? `"${m}" (did you mean "${close}"?)` : `"${m}"`;
        });
        throw new Error(`Unknown column(s) ${hint.join(', ')}. Columns: ${t.columns.join(', ')}`);
      }
      const spec = quickChartSpec(args, t.rows[0]);
      return createChart(host, load).run({ title: args.title ?? `${args.chart_type} of ${args.y ?? 'count'} by ${args.x}`, spec, data_file: args.data_file, save_as: args.save_as }, ctx);
    },
  };
}

function createChart(host: DataToolHost, load: (p: string) => Promise<Table>): Tool {
  return {
    spec: {
      name: 'create_chart',
      description: 'Render an interactive chart from a Vega-Lite v6 JSON spec and show it to the user. Pass data_file to load a workspace CSV/JSON (preferred) instead of inlining values. The spec is validated (compiles, and every field exists in the data) — if it fails, fix the spec using the error. Optionally export to .png/.svg/.json.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short chart title (also the panel name).' },
          spec: { type: 'object', description: 'Vega-Lite spec: mark, encoding, transform, layer, etc. Field names must match the data columns exactly.' },
          data_file: { type: 'string', description: 'Workspace data file to use as the chart data.' },
          save_as: { type: 'string', description: 'Optional export path ending in .png, .svg or .json.' },
        },
        required: ['title', 'spec'],
      },
    },
    async run(args) {
      const prepared = await prepareChart(args.spec, { dataFile: args.data_file, loadData: load });
      if (args.title && prepared.spec.title === undefined) prepared.spec.title = args.title;
      const ext = args.save_as ? path.extname(String(args.save_as)).toLowerCase() : '';
      const res = await host.viz!.render({
        kind: 'vega-lite',
        title: String(args.title ?? 'Chart'),
        spec: prepared.spec,
        exportFormat: ext === '.svg' ? 'svg' : ext === '.png' ? 'png' : undefined,
      });
      if (!res.ok) throw new Error(`The chart failed to render: ${res.error}`);
      const jsonSpec = args.data_file ? { ...prepared.spec, data: { url: args.data_file } } : prepared.spec;
      const saved = await exportImage(host, args.save_as, res.image, jsonSpec);
      const warn = prepared.warnings.length ? `\nWarnings:\n- ${prepared.warnings.join('\n- ')}` : '';
      return `Rendered "${args.title}" (${prepared.markSummary}, ${prepared.rows} data rows) in the Charts panel.${saved}${warn}`;
    },
  };
}

function showTable(host: DataToolHost, load: (p: string) => Promise<Table>): Tool {
  return {
    spec: {
      name: 'show_table',
      description: 'Open a data file as an interactive, sortable and filterable table view for the user.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Data file relative to the workspace root.' },
          title: { type: 'string' },
          max_rows: { type: 'number', description: 'Rows to show (default 1000).' },
        },
        required: ['path'],
      },
    },
    async run(args) {
      const t = await load(args.path);
      const n = Math.min(Number(args.max_rows) || 1000, 20_000);
      const res = await host.viz!.render({
        kind: 'table',
        title: String(args.title ?? args.path),
        table: { columns: t.columns, rows: t.rows.slice(0, n) },
        totalRows: t.rows.length,
      });
      if (!res.ok) throw new Error(res.error ?? 'table view failed');
      return `Showing ${Math.min(n, t.rows.length)} of ${t.rows.length} rows of ${args.path} in a table view.`;
    },
  };
}

function showDiagram(host: DataToolHost): Tool {
  return {
    spec: {
      name: 'show_diagram',
      description: 'Render a Mermaid diagram (flowchart, sequence, class, ER, state, gantt, pie, mindmap, timeline…) and show it to the user. If rendering fails, fix the Mermaid syntax using the error. Optionally export .svg/.png.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          mermaid: { type: 'string', description: 'Mermaid source, e.g. "flowchart LR\\n  A --> B"' },
          save_as: { type: 'string', description: 'Optional export path ending in .svg or .png (or .mmd for the source).' },
        },
        required: ['title', 'mermaid'],
      },
    },
    async run(args) {
      const code = String(args.mermaid ?? '').trim();
      if (!code) throw new Error('"mermaid" is empty.');
      const ext = args.save_as ? path.extname(String(args.save_as)).toLowerCase() : '';
      const res = await host.viz!.render({
        kind: 'mermaid',
        title: String(args.title ?? 'Diagram'),
        code,
        exportFormat: ext === '.svg' ? 'svg' : ext === '.png' ? 'png' : undefined,
      });
      if (!res.ok) throw new Error(`Mermaid could not render the diagram: ${res.error}`);
      let saved = '';
      if (ext === '.mmd') {
        const abs = resolveInWorkspace(host, args.save_as);
        await confirmWrite(host, abs, 'Mermaid source');
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, code + '\n');
        saved = ` Saved to ${args.save_as}.`;
      } else saved = await exportImage(host, args.save_as, res.image, null);
      return `Rendered diagram "${args.title}".${saved}`;
    },
  };
}
