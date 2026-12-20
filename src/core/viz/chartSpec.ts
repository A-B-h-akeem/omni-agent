import { Table } from '../data/table';

export const VEGA_LITE_SCHEMA = 'https://vega.github.io/schema/vega-lite/v6.json';
const MAX_ROWS = 20_000;

export interface PreparedChart {
  spec: any;
  rows: number;
  columns: string[];
  warnings: string[];
  markSummary: string;
}

/**
 * Turn a model-written Vega-Lite spec into a renderable, verified spec:
 * inline the data file, add defaults, compile it with Vega-Lite, and check
 * that every field the chart uses exists in the data.
 */
export async function prepareChart(
  specIn: unknown,
  opts: { dataFile?: string; loadData: (path: string) => Promise<Table> },
): Promise<PreparedChart> {
  let spec: any = specIn;
  if (typeof spec === 'string') {
    try {
      spec = JSON.parse(spec);
    } catch (e) {
      throw new Error(`spec is not valid JSON: ${(e as Error).message}`);
    }
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('spec must be a Vega-Lite JSON object');
  spec = structuredClone(spec);
  const warnings: string[] = [];
  normalizeSpec(spec, warnings);
  let columns: string[] = [];
  let rows = 0;

  const inline = async (holder: any, file: string) => {
    const t = await opts.loadData(file);
    if (t.rows.length > MAX_ROWS) {
      warnings.push(`Data has ${t.rows.length} rows; only the first ${MAX_ROWS} are drawn. Aggregate first (transform_data group_by) for accuracy.`);
    }
    holder.data = { values: t.rows.slice(0, MAX_ROWS) };
    columns = [...new Set([...columns, ...t.columns])];
    rows = Math.max(rows, t.rows.length);
  };

  if (opts.dataFile) await inline(spec, opts.dataFile);
  // Inline any local data.url (webviews cannot read workspace files directly).
  const visit = async (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (node.data?.url && typeof node.data.url === 'string' && !/^https?:/i.test(node.data.url)) await inline(node, node.data.url);
    else if (Array.isArray(node.data?.values) && node !== spec) {
      columns = [...new Set([...columns, ...Object.keys(node.data.values[0] ?? {})])];
    }
    for (const k of ['layer', 'hconcat', 'vconcat', 'concat']) if (Array.isArray(node[k])) for (const c of node[k]) await visit(c);
    if (node.spec) await visit(node.spec);
  };
  await visit(spec);
  if (!opts.dataFile && Array.isArray(spec.data?.values)) {
    columns = [...new Set([...columns, ...Object.keys(spec.data.values[0] ?? {})])];
    rows = spec.data.values.length;
  }
  if (!hasAnyData(spec)) throw new Error('The chart has no data. Pass data_file (a CSV/JSON in the workspace) or include data.values in the spec.');
  if (rows === 0 && columns.length === 0 && opts.dataFile) warnings.push('The data file is empty.');

  spec.$schema ??= VEGA_LITE_SCHEMA;
  if (spec.width === undefined && !spec.hconcat && !spec.concat && !spec.facet && !spec.repeat) spec.width = 'container';
  if (spec.height === undefined && !spec.vconcat && !spec.concat && !spec.facet && !spec.repeat) spec.height = 320;
  spec.autosize ??= { type: 'fit', contains: 'padding' };

  // 1. Field check (the most common LLM chart mistake).
  if (columns.length) {
    const { used, produced, dynamic } = collectFields(spec);
    if (!dynamic) {
      const known = new Set([...columns, ...produced]);
      const missing = [...used].filter((f) => !known.has(f) && !known.has(f.split('.')[0]));
      if (missing.length) {
        const hints = missing.map((m) => {
          const close = columns.find((c) => c.toLowerCase() === m.toLowerCase() || c.toLowerCase().replace(/[\s_]/g, '') === m.toLowerCase().replace(/[\s_]/g, ''));
          return close ? `"${m}" (did you mean "${close}"?)` : `"${m}"`;
        });
        throw new Error(`The chart uses field(s) ${hints.join(', ')} that are not in the data. Available columns: ${columns.join(', ')}`);
      }
    }
  }

  // 2. Compile with Vega-Lite to catch structural errors.
  const vl: any = await import('vega-lite');
  const logged: string[] = [];
  const logger: any = {
    level(l?: number) { return l === undefined ? 2 : logger; },
    error(...a: unknown[]) { logged.push(a.map(String).join(' ')); return logger; },
    warn(...a: unknown[]) { warnings.push(a.map(String).join(' ')); return logger; },
    info() { return logger; },
    debug() { return logger; },
  };
  try {
    vl.compile(spec, { logger });
  } catch (e) {
    // Vega-Lite's "Invalid specification {…}" just echoes the spec back; say what is actually wrong.
    const msg = (e as Error).message;
    if (/^Invalid specification/.test(msg)) {
      const views = ['mark', 'layer', 'hconcat', 'vconcat', 'concat', 'facet', 'repeat'].filter((k) => spec[k] !== undefined);
      const hint = views.length
        ? `check "${views.join('", "')}" — e.g. "mark" must be a string like "bar" or an object like {"type": "bar"}`
        : 'it has no "mark" (or "layer"/"hconcat"/"vconcat"). Add e.g. "mark": "bar" at the top level of the spec';
      const misplaced = spec.config && JSON.stringify(spec.config).match(/"(mark|encoding|field)"/) ? ' Note: "mark"/"encoding" belong at the top level, not inside "config".' : '';
      throw new Error(`Invalid Vega-Lite spec: ${hint}.${misplaced}`);
    }
    throw new Error(`Invalid Vega-Lite spec: ${msg.slice(0, 400)}`);
  }
  if (logged.length) throw new Error(`Invalid Vega-Lite spec: ${logged.join('; ')}`);
  // Vega-Lite "drops" bad encodings with only a warning, producing an empty or misleading chart.
  const fatal = warnings.filter((w) => /dropped|not a valid encoding channel|invalid (field|type|aggregate)|ignoring an invalid/i.test(w));
  if (fatal.length) throw new Error(`The chart would render incorrectly: ${fatal.join('; ')}`);
  const trivial = trivialCount(spec);
  if (trivial) throw new Error(trivial);
  const empty = unitsWithoutEncoding(spec);
  if (empty.length) {
    throw new Error(`Mark(s) ${empty.join(', ')} have no encoding. Add an "encoding" object such as {"x": {"field": "...", "type": "nominal"}, "y": {"field": "...", "type": "quantitative"}}.`);
  }

  return { spec, rows, columns, warnings: [...new Set(warnings)], markSummary: describeMarks(spec) };
}

const CHANNELS = new Set(['x', 'y', 'x2', 'y2', 'color', 'fill', 'stroke', 'opacity', 'size', 'shape', 'theta', 'radius', 'text', 'tooltip', 'detail', 'row', 'column', 'facet', 'order', 'href', 'xOffset', 'yOffset', 'strokeDash', 'strokeWidth', 'angle', 'latitude', 'longitude', 'key', 'description', 'url']);

/** Fix common near-miss spec shapes from models (encoding as a list, axis.label instead of axis.title…). */
export function normalizeSpec(node: any, notes: string[]): void {
  if (!node || typeof node !== 'object') return;
  // Single objects where Vega-Lite expects lists (a common model slip; previously crashed).
  const asList = (v: unknown) => (v === undefined || v === null || Array.isArray(v) ? v : [v]);
  for (const k of ['transform', 'layer', 'hconcat', 'vconcat', 'concat']) {
    if (node[k] !== undefined && !Array.isArray(node[k])) {
      node[k] = asList(node[k]);
      notes.push(`"${k}" was a single object; wrapped it in a list.`);
    }
  }
  for (const t of node.transform ?? []) {
    if (!t || typeof t !== 'object') continue;
    for (const k of ['aggregate', 'window', 'joinaggregate', 'groupby', 'fold', 'sort']) {
      if (t[k] !== undefined && !Array.isArray(t[k]) && !(k === 'aggregate' && typeof t[k] === 'string')) t[k] = asList(t[k]);
    }
  }
  if (Array.isArray(node.encoding)) {
    const enc: Record<string, any> = {};
    for (const e of node.encoding) {
      const ch = e?.channel ?? e?.encoding ?? e?.name;
      if (typeof ch === 'string' && CHANNELS.has(ch)) {
        const { channel: _c, encoding: _e, name: _n, ...def } = e;
        enc[ch] = def;
      }
    }
    notes.push('encoding was given as a list; converted it to an object keyed by channel ({"x": {...}, "y": {...}}).');
    node.encoding = enc;
  }
  for (const def of Object.values(node.encoding ?? {}) as any[]) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) continue;
    if (def.axis && typeof def.axis.label === 'string' && def.axis.title === undefined) {
      def.axis.title = def.axis.label;
      delete def.axis.label;
    }
    if (def.aggregation && def.aggregate === undefined) {
      def.aggregate = typeof def.aggregation === 'string' ? def.aggregation : def.aggregation.op ?? def.aggregation.arg;
      delete def.aggregation;
    }
  }
  for (const k of ['layer', 'hconcat', 'vconcat', 'concat']) if (Array.isArray(node[k])) node[k].forEach((c: any) => normalizeSpec(c, notes));
  if (node.spec) normalizeSpec(node.spec, notes);
}

const NO_ENCODING_OK = new Set(['rule', 'text', 'image']);

/**
 * Catch a semantically wrong chart: "count" over data that already has one
 * row per category (e.g. a pre-aggregated file) draws every bar as 1.
 */
function trivialCount(spec: any): string | undefined {
  const values: any[] | undefined = spec.data?.values;
  if (!Array.isArray(values) || values.length < 2 || spec.transform?.length) return;
  const units = spec.layer ? [spec, ...spec.layer] : [spec];
  const enc = Object.assign({}, ...units.map((u: any) => u.encoding ?? {}));
  if (units.some((u: any) => u.transform?.length)) return;
  const defs = Object.entries(enc) as [string, any][];
  const counted = defs.find(([, d]) => d && d.aggregate === 'count');
  if (!counted) return;
  const groupBy = defs
    .filter(([ch, d]) => d && typeof d.field === 'string' && !d.aggregate && !d.bin && !d.timeUnit && !['tooltip', 'order', 'detail'].includes(ch))
    .map(([, d]) => d.field as string);
  if (!groupBy.length) return;
  const keys = new Set(values.map((r) => JSON.stringify(groupBy.map((f) => r?.[f]))));
  if (keys.size !== values.length) return;
  const numeric = Object.keys(values[0] ?? {}).filter((k) => !groupBy.includes(k) && typeof values[0][k] === 'number');
  return `Every ${groupBy.join(' + ')} appears in exactly one row, so "count" would draw every mark as 1. ` +
    `The data looks already aggregated — plot the value column directly${numeric.length ? ` (e.g. {"field": "${numeric[0]}", "type": "quantitative"})` : ''} without "aggregate": "count".`;
}

function unitsWithoutEncoding(node: any, out: string[] = [], inherited = false): string[] {
  if (!node || typeof node !== 'object') return out;
  const has = inherited || (node.encoding && Object.keys(node.encoding).length > 0);
  if (node.mark) {
    const type = typeof node.mark === 'string' ? node.mark : node.mark.type;
    if (!NO_ENCODING_OK.has(type) && !has) out.push(`"${type}"`);
  }
  // Layers inherit the parent's encoding; concatenated views do not.
  if (Array.isArray(node.layer)) node.layer.forEach((c: any) => unitsWithoutEncoding(c, out, !!has));
  for (const k of ['hconcat', 'vconcat', 'concat']) if (Array.isArray(node[k])) node[k].forEach((c: any) => unitsWithoutEncoding(c, out));
  if (node.spec) unitsWithoutEncoding(node.spec, out);
  return out;
}

function hasAnyData(node: any): boolean {
  if (!node || typeof node !== 'object') return false;
  if (node.data && (node.data.values || node.data.url || node.data.sequence || node.data.name)) return true;
  return ['layer', 'hconcat', 'vconcat', 'concat'].some((k) => Array.isArray(node[k]) && node[k].some(hasAnyData)) || hasAnyData(node.spec);
}

/** Fields read by encodings/transforms vs. fields created by transforms. */
export function collectFields(spec: any): { used: Set<string>; produced: Set<string>; dynamic: boolean } {
  const used = new Set<string>();
  const produced = new Set<string>();
  let dynamic = false;
  const addAs = (as: unknown) => {
    if (typeof as === 'string') produced.add(as);
    else if (Array.isArray(as)) as.forEach((a) => typeof a === 'string' && produced.add(a));
  };

  const walkTransforms = (list: any[]) => {
    for (const t of list ?? []) {
      if (!t || typeof t !== 'object') continue;
      if (t.pivot || t.lookup || t.flatten || t.extent || t.loess || t.regression || t.density || t.quantile) {
        // Output names depend on data values or library defaults; skip strict checking.
        if (t.pivot || t.lookup || t.flatten) dynamic = true;
      }
      if (t.fold) addAs(t.as ?? ['key', 'value']);
      if (t.density) addAs(t.as ?? ['value', 'density']);
      if (t.regression || t.loess) addAs(t.as ?? [t.on, t.regression ?? t.loess]);
      if (t.quantile) addAs(t.as ?? ['prob', 'value']);
      addAs(t.as);
      for (const k of ['aggregate', 'window', 'joinaggregate']) for (const a of t[k] ?? []) addAs(a.as);
      if (Array.isArray(t.groupby)) t.groupby.forEach((g: unknown) => typeof g === 'string' && used.add(g));
      if (typeof t.field === 'string') used.add(t.field);
    }
  };

  const walkEncoding = (enc: any) => {
    for (const ch of Object.values(enc ?? {})) {
      const defs = Array.isArray(ch) ? ch : [ch];
      for (const d of defs as any[]) {
        if (!d || typeof d !== 'object') continue;
        if (typeof d.field === 'string') used.add(d.field.replace(/\\\./g, '.'));
        if (d.field && typeof d.field === 'object') dynamic = true; // repeat
        if (d.condition) walkEncoding({ c: d.condition });
        if (d.sort && typeof d.sort === 'object' && typeof d.sort.field === 'string') used.add(d.sort.field);
      }
    }
  };

  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (node.repeat) dynamic = true;
    walkTransforms(node.transform);
    walkEncoding(node.encoding);
    if (node.facet && typeof node.facet === 'object') walkEncoding(node.facet.field ? { f: node.facet } : node.facet);
    for (const k of ['layer', 'hconcat', 'vconcat', 'concat']) if (Array.isArray(node[k])) node[k].forEach(walk);
    if (node.spec) walk(node.spec);
  };
  walk(spec);
  return { used, produced, dynamic };
}

function describeMarks(spec: any): string {
  const marks = new Set<string>();
  const walk = (n: any) => {
    if (!n || typeof n !== 'object') return;
    if (n.mark) marks.add(typeof n.mark === 'string' ? n.mark : n.mark.type);
    for (const k of ['layer', 'hconcat', 'vconcat', 'concat']) if (Array.isArray(n[k])) n[k].forEach(walk);
    if (n.spec) walk(n.spec);
  };
  walk(spec);
  return [...marks].join(' + ') || 'chart';
}
