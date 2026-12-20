import { compare, compileExpr } from './expr';
import { quantile } from './profile';
import { Cell, inferColumnType, isNullToken, parseNumber, Row, Table } from './table';

/**
 * Declarative cleanup/shaping pipeline. Each step is a JSON object with an "op".
 * Works without Python, so it is available with any model on any machine.
 */
export type Step = { op: string; [k: string]: any };

export const OPS_DOC = `Pipeline steps (JSON objects, applied in order):
- {"op":"select","columns":[...]} / {"op":"drop","columns":[...]} / {"op":"rename","mapping":{"old":"new"}}
- {"op":"filter","where":"<expression>"}  e.g. "amount > 0 and status != 'cancelled'"
- {"op":"sort","by":[{"column":"x","desc":true}]}
- {"op":"dedupe","columns":[...optional subset]}
- {"op":"drop_null","columns":[...optional]}
- {"op":"fill_null","columns":[...],"value":0} or "method":"mean|median|mode|ffill|bfill"
- {"op":"trim","columns":[...optional]}  {"op":"case","columns":[...],"to":"lower|upper|title"}
- {"op":"replace","column":"x","mapping":{"from":"to"}}  (exact values)
- {"op":"cast","column":"x","to":"number|string|boolean|date"}  (unparseable -> null)
- {"op":"parse_date","column":"x","format":"DMY|MDY|YMD (optional)"}  -> ISO yyyy-mm-dd
- {"op":"derive","column":"new","expr":"price * qty"}  functions: round abs floor ceil sqrt log min max lower upper trim len concat substr replace contains coalesce if isnull year month day weekday date number string
- {"op":"remove_outliers","column":"x","k":1.5}  (IQR rule)
- {"op":"group_by","by":["region"],"aggs":[{"column":"sales","fn":"sum|mean|median|min|max|count|nunique|first","as":"total_sales"}]}
- {"op":"pivot","index":"region","columns":"year","values":"sales","fn":"sum"}
- {"op":"melt","id_vars":["id"],"value_vars":[...],"var_name":"variable","value_name":"value"}
- {"op":"join","with":"other.csv","on":["id"],"how":"inner|left"}
- {"op":"limit","n":100}`;

export interface StepLog {
  step: number;
  op: string;
  rowsBefore: number;
  rowsAfter: number;
  note?: string;
}

export async function runPipeline(
  input: Table,
  steps: Step[],
  loadOther: (path: string) => Promise<Table>,
): Promise<{ table: Table; log: StepLog[] }> {
  let t = input;
  const log: StepLog[] = [];
  for (let i = 0; i < steps.length; i++) {
    const before = t.rows.length;
    let note: string | undefined;
    let s: Step = steps[i];
    try {
      const n = normalizeStep(steps[i]);
      s = n.step;
      const r = await applyStep(t, s, loadOther);
      t = r.table;
      note = [r.note, n.warning].filter(Boolean).join('; ') || undefined;
    } catch (err) {
      throw new Error(`Step ${i + 1} (${s?.op ?? '?'}) failed: ${(err as Error).message}`);
    }
    log.push({ step: i + 1, op: s.op, rowsBefore: before, rowsAfter: t.rows.length, note });
  }
  return { table: t, log };
}

const OP_ALIASES: Record<string, string> = {
  groupby: 'group_by', group: 'group_by', aggregate: 'group_by', agg: 'group_by',
  dropna: 'drop_null', drop_na: 'drop_null', drop_nulls: 'drop_null', drop_missing: 'drop_null',
  fillna: 'fill_null', fill_na: 'fill_null', fill_missing: 'fill_null', impute: 'fill_null',
  where: 'filter', query: 'filter',
  distinct: 'dedupe', drop_duplicates: 'dedupe', deduplicate: 'dedupe', unique: 'dedupe',
  calculate: 'derive', compute: 'derive', add_column: 'derive', mutate: 'derive', assign: 'derive',
  head: 'limit', take: 'limit',
  sort_by: 'sort', order_by: 'sort', orderby: 'sort',
  strip: 'trim', rename_columns: 'rename', drop_columns: 'drop', select_columns: 'select',
  to_datetime: 'parse_date', convert: 'cast', astype: 'cast', unpivot: 'melt', merge: 'join',
};

const ALLOWED_KEYS: Record<string, string[]> = {
  select: ['columns'], drop: ['columns'], rename: ['mapping'], filter: ['where'], sort: ['by'],
  dedupe: ['columns'], drop_null: ['columns'], fill_null: ['columns', 'value', 'method'], trim: ['columns'],
  case: ['columns', 'to'], replace: ['column', 'mapping'], cast: ['column', 'to'], parse_date: ['column', 'format'],
  derive: ['column', 'expr'], remove_outliers: ['column', 'k'], group_by: ['by', 'aggs'],
  pivot: ['index', 'columns', 'values', 'fn'], melt: ['id_vars', 'value_vars', 'var_name', 'value_name'],
  join: ['with', 'on', 'how'], limit: ['n'],
};

const AGG_ALIASES: Record<string, string> = { avg: 'mean', average: 'mean', total: 'sum', cnt: 'count', n: 'count', distinct: 'nunique', count_distinct: 'nunique', countdistinct: 'nunique' };

/**
 * Models (especially small local ones) often write almost-right steps:
 * "groupby", {"as": ...} instead of {"column": ...}, an aggregate at the
 * step level instead of in "aggs". Accept the common variants, and report
 * keys that were still ignored so nothing is silently dropped.
 */
export function normalizeStep(rawIn: Step): { step: Step; warning?: string } {
  let raw = rawIn;
  if (!raw || typeof raw !== 'object') throw new Error('each step must be an object with an "op"');
  // Key-style steps: {"group_by": {"by": [...], ...}} or {"dedupe": {}} → {"op": "group_by", ...}
  if (raw.op === undefined && raw.operation === undefined && raw.type === undefined) {
    const keys = Object.keys(raw);
    const k = keys.length === 1 ? keys[0].toLowerCase().replace(/[\s-]+/g, '_') : undefined;
    if (k && (ALLOWED_KEYS[k] || OP_ALIASES[k])) {
      const v = raw[keys[0]];
      raw = { ...(v && typeof v === 'object' && !Array.isArray(v) ? v : Array.isArray(v) ? { columns: v } : {}), op: k };
    } else {
      throw new Error(`each step needs an "op", e.g. {"op": "dedupe"}. Got keys: ${keys.join(', ') || '(none)'}.\n${OPS_DOC}`);
    }
  }
  const s: Step = { ...raw };
  const used = new Set<string>(['op']);
  const take = (...keys: string[]) => {
    for (const k of keys) if (s[k] !== undefined) { used.add(k); return s[k]; }
    return undefined;
  };
  let op = String(s.op ?? s.operation ?? s.type ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  used.add('operation'); used.add('type');
  op = OP_ALIASES[op] ?? op;
  const out: Step = { op };

  // "all" / "*" / [] mean every column.
  const meansAll = (x: unknown) => x === '*' || (typeof x === 'string' && x.toLowerCase() === 'all');
  const cols = (v: any) =>
    v === undefined || v === null || meansAll(v) || (Array.isArray(v) && (!v.length || (v.length === 1 && meansAll(v[0]))))
      ? undefined
      : Array.isArray(v) ? v : [v];
  switch (op) {
    case 'select': case 'drop': case 'dedupe': case 'drop_null': case 'trim':
      out.columns = cols(take('columns', 'column', 'subset', 'fields'));
      break;
    case 'case':
      out.columns = cols(take('columns', 'column'));
      out.to = take('to', 'case', 'mode');
      break;
    case 'fill_null':
      out.columns = cols(take('columns', 'column', 'subset'));
      out.value = take('value', 'fill', 'with');
      out.method = take('method', 'strategy');
      break;
    case 'rename':
      out.mapping = take('mapping', 'columns', 'names');
      break;
    case 'filter': {
      let where = take('where', 'expr', 'expression', 'condition');
      const column = take('column', 'field');
      if (where === undefined && column !== undefined) {
        const cmp = String(take('op_', 'operator', 'comparison') ?? '==');
        const value = take('value');
        where = `[${column}] ${cmp === '=' ? '==' : cmp} ${JSON.stringify(value)}`;
      }
      out.where = where;
      break;
    }
    case 'sort': {
      let by = take('by', 'columns', 'column', 'keys');
      const descAll = take('desc', 'descending') === true || take('ascending') === false || /^desc/i.test(String(take('order', 'direction') ?? ''));
      by = (Array.isArray(by) ? by : [by]).filter((b: any) => b !== undefined).map((b: any) => (typeof b === 'string' ? { column: b, desc: descAll } : { column: b.column ?? b.field, desc: b.desc ?? b.descending ?? (b.ascending === false || /^desc/i.test(String(b.order ?? ''))) }));
      out.by = by;
      break;
    }
    case 'replace':
    case 'cast':
    case 'parse_date':
    case 'remove_outliers':
      out.column = take('column', 'field', 'col');
      if (op === 'replace') out.mapping = take('mapping', 'values', 'replacements');
      if (op === 'cast') out.to = take('to', 'type', 'dtype');
      if (op === 'parse_date') out.format = take('format');
      if (op === 'remove_outliers') out.k = take('k', 'factor', 'threshold');
      break;
    case 'derive':
      out.column = take('column', 'as', 'name', 'new_column', 'target', 'output');
      out.expr = take('expr', 'expression', 'formula', 'calculate', 'value');
      if (out.expr === undefined && s.mapping !== undefined) throw new Error('derive needs "expr" (a formula). To map exact values to new values use {"op":"replace","column":...,"mapping":{...}}.');
      break;
    case 'group_by': {
      out.by = cols(take('by', 'groupby', 'group_by', 'keys', 'columns'));
      let aggs = take('aggs', 'aggregations', 'aggregates', 'metrics');
      if (aggs && !Array.isArray(aggs) && typeof aggs === 'object') {
        // {"revenue": "sum"} form
        aggs = Object.entries(aggs).map(([column, fn]) => ({ column, fn }));
      }
      if (!aggs) {
        const fn = take('fn', 'agg', 'aggregate', 'function', 'func');
        const column = take('column', 'field', 'value', 'values');
        if (fn !== undefined || column !== undefined) aggs = [{ column, fn: fn ?? 'sum', as: take('as', 'name') }];
      }
      out.aggs = aggs?.map((a: any) => {
        const fn = String(a.fn ?? a.op ?? a.agg ?? a.aggregate ?? a.function ?? 'count').toLowerCase();
        return { column: a.column ?? a.field, fn: AGG_ALIASES[fn] ?? fn, as: a.as ?? a.name };
      });
      break;
    }
    case 'pivot':
      Object.assign(out, { index: take('index'), columns: take('columns', 'column'), values: take('values', 'value'), fn: take('fn', 'agg', 'aggfunc') });
      if (out.fn) out.fn = AGG_ALIASES[out.fn] ?? out.fn;
      break;
    case 'melt':
      Object.assign(out, { id_vars: cols(take('id_vars', 'ids', 'keep')), value_vars: cols(take('value_vars', 'columns')), var_name: take('var_name'), value_name: take('value_name') });
      break;
    case 'join':
      Object.assign(out, { with: take('with', 'file', 'right', 'path'), on: take('on', 'key', 'keys'), how: take('how', 'type_') });
      break;
    case 'limit':
      out.n = take('n', 'rows', 'count', 'limit');
      break;
    default:
      return { step: { ...raw, op } };
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  const ignored = Object.keys(raw).filter((k) => !used.has(k) && !(ALLOWED_KEYS[op] ?? []).includes(k));
  return { step: out, warning: ignored.length ? `ignored unknown key(s): ${ignored.join(', ')}` : undefined };
}

function need(t: Table, cols: string[] | undefined, op: string): string[] {
  if (!cols) return t.columns;
  const list = Array.isArray(cols) ? cols : [cols];
  const missing = list.filter((c) => !t.columns.includes(c));
  if (missing.length) throw new Error(`${op}: unknown column(s) ${missing.map((m) => `"${m}"`).join(', ')}. Columns: ${t.columns.join(', ')}`);
  return list;
}

const isEmpty = (v: Cell) => v === null || (typeof v === 'string' && isNullToken(v));

async function applyStep(t: Table, s: Step, loadOther: (p: string) => Promise<Table>): Promise<{ table: Table; note?: string }> {
  const map = (f: (r: Row) => Row) => ({ columns: t.columns, rows: t.rows.map(f) });
  switch (s.op) {
    case 'select': {
      const cols = need(t, s.columns, 'select');
      return { table: { columns: cols, rows: t.rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]]))) } };
    }
    case 'drop': {
      const drop = new Set(need(t, s.columns, 'drop'));
      const cols = t.columns.filter((c) => !drop.has(c));
      return { table: { columns: cols, rows: t.rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]]))) } };
    }
    case 'rename': {
      const m: Record<string, string> = s.mapping ?? {};
      need(t, Object.keys(m), 'rename');
      const cols = t.columns.map((c) => m[c] ?? c);
      return { table: { columns: cols, rows: t.rows.map((r) => Object.fromEntries(t.columns.map((c) => [m[c] ?? c, r[c]]))) } };
    }
    case 'filter': {
      if (typeof s.where !== 'string') throw new Error('filter needs "where": "<expression>"');
      const f = compileExpr(s.where, t.columns);
      return { table: { columns: t.columns, rows: t.rows.filter((r) => { const v = f(r); return v !== null && v !== false && v !== 0 && v !== ''; }) } };
    }
    case 'sort': {
      const by: { column: string; desc?: boolean }[] = (Array.isArray(s.by) ? s.by : [s.by]).map((b: any) => (typeof b === 'string' ? { column: b } : b));
      need(t, by.map((b) => b.column), 'sort');
      const rows = [...t.rows].sort((a, b) => {
        for (const k of by) {
          const x = a[k.column], y = b[k.column];
          if (x === y) continue;
          if (x === null) return 1; // nulls last
          if (y === null) return -1;
          const c = compare(x, y, '<') ? -1 : compare(x, y, '>') ? 1 : 0;
          if (c) return k.desc ? -c : c;
        }
        return 0;
      });
      return { table: { columns: t.columns, rows } };
    }
    case 'dedupe': {
      const cols = need(t, s.columns, 'dedupe');
      const seen = new Set<string>();
      const rows = t.rows.filter((r) => {
        const k = JSON.stringify(cols.map((c) => r[c]));
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      return { table: { columns: t.columns, rows }, note: `removed ${t.rows.length - rows.length} duplicates` };
    }
    case 'drop_null': {
      const cols = need(t, s.columns, 'drop_null');
      return { table: { columns: t.columns, rows: t.rows.filter((r) => cols.every((c) => !isEmpty(r[c]))) } };
    }
    case 'fill_null': {
      const cols = need(t, s.columns, 'fill_null');
      const method: string | undefined = s.method;
      const fills: Record<string, Cell> = {};
      for (const c of cols) {
        const present = t.rows.map((r) => r[c]).filter((v) => !isEmpty(v));
        if (!method) fills[c] = s.value ?? null;
        else if (method === 'mean' || method === 'median') {
          const nums = present.map((v) => (typeof v === 'number' ? v : parseNumber(String(v)))).filter((n): n is number => n !== undefined);
          if (!nums.length) throw new Error(`fill_null ${method}: column "${c}" has no numbers`);
          const sorted = nums.sort((a, b) => a - b);
          fills[c] = method === 'mean' ? Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 1e6) / 1e6 : quantile(sorted, 0.5);
        } else if (method === 'mode') {
          const counts = new Map<string, { v: Cell; n: number }>();
          present.forEach((v) => { const k = String(v); const e = counts.get(k) ?? { v, n: 0 }; e.n++; counts.set(k, e); });
          fills[c] = [...counts.values()].sort((a, b) => b.n - a.n)[0]?.v ?? null;
        } else if (method !== 'ffill' && method !== 'bfill') throw new Error(`fill_null: unknown method "${method}"`);
      }
      let rows = t.rows.map((r) => ({ ...r }));
      if (method === 'ffill' || method === 'bfill') {
        const order = method === 'ffill' ? rows : [...rows].reverse();
        for (const c of cols) {
          let last: Cell = null;
          for (const r of order) {
            if (isEmpty(r[c])) r[c] = last;
            else last = r[c];
          }
        }
      } else {
        rows = rows.map((r) => { for (const c of cols) if (isEmpty(r[c])) r[c] = fills[c]; return r; });
      }
      const filled = cols.reduce((n, c) => n + t.rows.filter((r) => isEmpty(r[c])).length, 0);
      return { table: { columns: t.columns, rows }, note: `filled ${filled} cells` };
    }
    case 'trim': {
      const cols = need(t, s.columns, 'trim');
      return { table: map((r) => { const o = { ...r }; for (const c of cols) if (typeof o[c] === 'string') o[c] = (o[c] as string).trim().replace(/\s{2,}/g, ' '); return o; }) };
    }
    case 'case': {
      const cols = need(t, s.columns, 'case');
      const to = s.to ?? 'lower';
      const f = (x: string) => (to === 'upper' ? x.toUpperCase() : to === 'title' ? x.toLowerCase().replace(/\b\p{L}/gu, (m) => m.toUpperCase()) : x.toLowerCase());
      return { table: map((r) => { const o = { ...r }; for (const c of cols) if (typeof o[c] === 'string') o[c] = f(o[c] as string); return o; }) };
    }
    case 'replace': {
      const [c] = need(t, [s.column], 'replace');
      const m: Record<string, Cell> = s.mapping ?? {};
      return { table: map((r) => { const k = r[c] === null ? 'null' : String(r[c]); return k in m ? { ...r, [c]: m[k] } : r; }) };
    }
    case 'cast': {
      const [c] = need(t, [s.column], 'cast');
      let bad = 0;
      const rows = t.rows.map((r) => {
        const v = r[c];
        let out: Cell = v;
        if (isEmpty(v)) out = null;
        else if (s.to === 'number') { const n = typeof v === 'number' ? v : parseNumber(String(v).replace(/[$€£₹%\s]/g, '')); out = n ?? null; if (n === undefined) bad++; }
        else if (s.to === 'string') out = String(v);
        else if (s.to === 'boolean') { const x = String(v).trim().toLowerCase(); out = ['true', 'yes', 'y', '1'].includes(x) ? true : ['false', 'no', 'n', '0'].includes(x) ? false : (bad++, null); }
        else if (s.to === 'date') { out = toIsoDate(String(v)); if (out === null) bad++; }
        else throw new Error(`cast: unknown type "${s.to}"`);
        return { ...r, [c]: out };
      });
      return { table: { columns: t.columns, rows }, note: bad ? `${bad} values could not be converted and became null` : undefined };
    }
    case 'parse_date': {
      const [c] = need(t, [s.column], 'parse_date');
      let bad = 0;
      const rows = t.rows.map((r) => {
        if (isEmpty(r[c])) return { ...r, [c]: null };
        const d = toIsoDate(String(r[c]), s.format);
        if (d === null) bad++;
        return { ...r, [c]: d };
      });
      return { table: { columns: t.columns, rows }, note: bad ? `${bad} unparseable dates became null` : undefined };
    }
    case 'derive': {
      if (!s.column || typeof s.expr !== 'string') throw new Error('derive needs "column" and "expr"');
      const f = compileExpr(s.expr, t.columns);
      const cols = t.columns.includes(s.column) ? t.columns : [...t.columns, s.column];
      return { table: { columns: cols, rows: t.rows.map((r) => ({ ...r, [s.column]: f(r) })) } };
    }
    case 'remove_outliers': {
      const [c] = need(t, [s.column], 'remove_outliers');
      const k = Number(s.k ?? 1.5);
      const nums = t.rows.map((r) => r[c]).filter((v): v is number => typeof v === 'number').sort((a, b) => a - b);
      if (nums.length < 4) return { table: t, note: 'too few numbers' };
      const q1 = quantile(nums, 0.25), q3 = quantile(nums, 0.75), iqr = q3 - q1;
      const lo = q1 - k * iqr, hi = q3 + k * iqr;
      return { table: { columns: t.columns, rows: t.rows.filter((r) => typeof r[c] !== 'number' || ((r[c] as number) >= lo && (r[c] as number) <= hi)) }, note: `kept values in [${round(lo)}, ${round(hi)}]` };
    }
    case 'group_by': {
      const by = need(t, s.by, 'group_by');
      const aggs: { column?: string; fn: string; as?: string }[] = s.aggs ?? [{ fn: 'count', as: 'count' }];
      for (const a of aggs) {
        if (!a.column && a.fn !== 'count') throw new Error(`aggregate "${a.fn}" needs a "column", e.g. {"column":"revenue","fn":"${a.fn}","as":"total"}`);
      }
      need(t, aggs.filter((a) => a.column).map((a) => a.column!), 'group_by');
      const groups = new Map<string, Row[]>();
      for (const r of t.rows) {
        const k = JSON.stringify(by.map((c) => r[c]));
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k)!.push(r);
      }
      const outCols = [...by, ...aggs.map((a) => a.as ?? (a.column ? `${a.fn}_${a.column}` : a.fn))];
      const rows = [...groups.values()].map((g) => {
        const row: Row = Object.fromEntries(by.map((c) => [c, g[0][c]]));
        aggs.forEach((a, i) => (row[outCols[by.length + i]] = aggregate(g.map((r) => (a.column ? r[a.column] : 1)), a.fn)));
        return row;
      });
      return { table: { columns: outCols, rows }, note: `${rows.length} groups` };
    }
    case 'pivot': {
      const [index, colKey, values] = need(t, [s.index, s.columns, s.values], 'pivot');
      const fn = s.fn ?? 'sum';
      const keys = [...new Set(t.rows.map((r) => String(r[colKey])))];
      const groups = new Map<string, { idx: Cell; cells: Map<string, Cell[]> }>();
      for (const r of t.rows) {
        const k = String(r[index]);
        if (!groups.has(k)) groups.set(k, { idx: r[index], cells: new Map() });
        const g = groups.get(k)!;
        const ck = String(r[colKey]);
        if (!g.cells.has(ck)) g.cells.set(ck, []);
        g.cells.get(ck)!.push(r[values]);
      }
      const rows = [...groups.values()].map((g) => ({ [index]: g.idx, ...Object.fromEntries(keys.map((k) => [k, g.cells.has(k) ? aggregate(g.cells.get(k)!, fn) : null])) }));
      return { table: { columns: [index, ...keys], rows } };
    }
    case 'melt': {
      const ids = need(t, s.id_vars ?? [], 'melt');
      const vals = need(t, s.value_vars ?? t.columns.filter((c) => !ids.includes(c)), 'melt');
      const vn = s.var_name ?? 'variable', valn = s.value_name ?? 'value';
      const rows = t.rows.flatMap((r) => vals.map((v) => ({ ...Object.fromEntries(ids.map((c) => [c, r[c]])), [vn]: v, [valn]: r[v] })));
      return { table: { columns: [...ids, vn, valn], rows } };
    }
    case 'join': {
      if (!s.with) throw new Error('join needs "with": "<file path>"');
      const other = await loadOther(s.with);
      const on: string[] = Array.isArray(s.on) ? s.on : [s.on];
      need(t, on, 'join (left)');
      need(other, on, 'join (right)');
      const how = s.how ?? 'inner';
      const index = new Map<string, Row[]>();
      for (const r of other.rows) {
        const k = JSON.stringify(on.map((c) => String(r[c])));
        if (!index.has(k)) index.set(k, []);
        index.get(k)!.push(r);
      }
      const extra = other.columns.filter((c) => !on.includes(c)).map((c) => ({ src: c, dst: t.columns.includes(c) ? `${c}_right` : c }));
      const rows: Row[] = [];
      for (const r of t.rows) {
        const matches = index.get(JSON.stringify(on.map((c) => String(r[c])))) ?? [];
        if (matches.length) matches.forEach((m) => rows.push({ ...r, ...Object.fromEntries(extra.map((e) => [e.dst, m[e.src]])) }));
        else if (how === 'left') rows.push({ ...r, ...Object.fromEntries(extra.map((e) => [e.dst, null])) });
      }
      return { table: { columns: [...t.columns, ...extra.map((e) => e.dst)], rows } };
    }
    case 'limit':
      return { table: { columns: t.columns, rows: t.rows.slice(0, Number(s.n ?? 100)) } };
    default:
      throw new Error(`unknown op "${s?.op}".\n${OPS_DOC}`);
  }
}

export function aggregate(values: Cell[], fn: string): Cell {
  const present = values.filter((v) => !isEmpty(v));
  const nums = present.map((v) => (typeof v === 'number' ? v : parseNumber(String(v)))).filter((n): n is number => n !== undefined);
  switch (fn) {
    case 'count': return present.length;
    case 'nunique': return new Set(present.map(String)).size;
    case 'first': return present[0] ?? null;
    case 'sum': return round(nums.reduce((a, b) => a + b, 0));
    case 'mean': return nums.length ? round(nums.reduce((a, b) => a + b, 0) / nums.length) : null;
    case 'median': return nums.length ? quantile([...nums].sort((a, b) => a - b), 0.5) : null;
    case 'min': return nums.length ? Math.min(...nums) : null;
    case 'max': return nums.length ? Math.max(...nums) : null;
    default: throw new Error(`unknown aggregate "${fn}" (sum, mean, median, min, max, count, nunique, first)`);
  }
}

/** Normalise many date spellings to yyyy-mm-dd. format hints the order for ambiguous dd/mm vs mm/dd. */
export function toIsoDate(s: string, format?: string): string | null {
  const t = s.trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(t);
  if (m) return ymd(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(t);
  if (m) {
    let a = +m[1], b = +m[2];
    let y = +m[3];
    if (y < 100) y += y < 50 ? 2000 : 1900;
    const f = (format ?? '').toUpperCase();
    // Default DMY unless told MDY or day-first is impossible.
    if (f === 'MDY' || (f !== 'DMY' && a <= 12 && b > 12)) [a, b] = [b, a];
    return ymd(y, b, a);
  }
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function ymd(y: number, mo: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export function columnTypes(t: Table): Record<string, string> {
  return Object.fromEntries(t.columns.map((c) => [c, inferColumnType(t.rows.map((r) => r[c])).type]));
}

