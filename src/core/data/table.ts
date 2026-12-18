import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** A small in-memory dataframe: ordered columns + row objects. */
export type Cell = string | number | boolean | null;
export type Row = Record<string, Cell>;
export interface Table {
  columns: string[];
  rows: Row[];
}

export type ColumnType = 'number' | 'boolean' | 'date' | 'string' | 'empty';

const NULL_TOKENS = new Set(['', 'na', 'n/a', 'null', 'none', 'nan', '#n/a', 'nil', '-', '?']);
const NUMBER_RE = /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;
const THOUSANDS_RE = /^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const OTHER_DATE_RE = /^(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}[/.]\d{1,2}[/.]\d{1,2})$/;

export function isNullToken(s: string): boolean {
  return NULL_TOKENS.has(s.trim().toLowerCase());
}

export function parseNumber(s: string): number | undefined {
  const t = s.trim();
  if (NUMBER_RE.test(t)) return Number(t);
  if (THOUSANDS_RE.test(t)) return Number(t.replace(/,/g, ''));
  return undefined;
}

export function looksLikeDate(s: string): boolean {
  const t = s.trim();
  return (ISO_DATE_RE.test(t) || OTHER_DATE_RE.test(t)) && !Number.isNaN(Date.parse(t.replace(/\./g, '/')));
}

/** Type of a single raw value. */
export function valueType(v: Cell): ColumnType {
  if (v === null) return 'empty';
  if (typeof v === 'number') return 'number';
  if (typeof v === 'boolean') return 'boolean';
  if (isNullToken(v)) return 'empty';
  if (parseNumber(v) !== undefined) return 'number';
  if (/^(true|false)$/i.test(v.trim())) return 'boolean';
  if (looksLikeDate(v)) return 'date';
  return 'string';
}

/** Dominant type of a column and how many values disagree with it. */
export function inferColumnType(values: Cell[]): { type: ColumnType; mismatches: number } {
  const counts: Record<ColumnType, number> = { number: 0, boolean: 0, date: 0, string: 0, empty: 0 };
  for (const v of values) counts[valueType(v)]++;
  const nonEmpty = values.length - counts.empty;
  if (!nonEmpty) return { type: 'empty', mismatches: 0 };
  const best = (['number', 'boolean', 'date', 'string'] as ColumnType[]).reduce((a, b) => (counts[b] > counts[a] ? b : a));
  return { type: best, mismatches: nonEmpty - counts[best] };
}

/** Convert raw strings to typed cells, column by column (only when the column is consistently typed). */
export function typeTable(t: Table): Table {
  const types = Object.fromEntries(t.columns.map((c) => [c, inferColumnType(t.rows.map((r) => r[c])).type]));
  const rows = t.rows.map((r) => {
    const out: Row = {};
    for (const c of t.columns) out[c] = coerce(r[c], types[c]);
    return out;
  });
  return { columns: t.columns, rows };
}

export function coerce(v: Cell, type: ColumnType): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' && isNullToken(v)) return null;
  if (type === 'number') {
    if (typeof v === 'number') return v;
    const n = parseNumber(String(v));
    return n === undefined ? (typeof v === 'string' ? v : null) : n; // keep bad values visible
  }
  if (type === 'boolean') {
    if (typeof v === 'boolean') return v;
    const s = String(v).trim().toLowerCase();
    return s === 'true' ? true : s === 'false' ? false : v;
  }
  return typeof v === 'string' ? v : v;
}

// ------------------------------------------------------------------ CSV

export function detectDelimiter(text: string): string {
  const sample = text.split(/\r?\n/).slice(0, 10).filter(Boolean);
  let best = ',';
  let bestScore = -1;
  for (const d of [',', ';', '\t', '|']) {
    const counts = sample.map((l) => splitCount(l, d));
    if (!counts.length || counts[0] === 0) continue;
    const consistent = counts.filter((c) => c === counts[0]).length;
    const score = consistent * 1000 + counts[0];
    if (score > bestScore) {
      bestScore = score;
      best = d;
    }
  }
  return best;
}

function splitCount(line: string, d: string): number {
  let n = 0;
  let q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === d && !q) n++;
  }
  return n;
}

/** RFC 4180 CSV parser: quoted fields, escaped quotes, embedded newlines, BOM. */
export function parseCSV(text: string, delimiter?: string): Table {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const d = delimiter ?? detectDelimiter(text);
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let inQuotes = false;
  // A record whose only field is quoted whitespace is data, not a blank line.
  let recQuoted = false;
  const quotedFlags: boolean[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"' && field === '') {
      inQuotes = true;
      recQuoted = true;
    }
    else if (ch === d) {
      record.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      record.push(field);
      records.push(record);
      quotedFlags.push(recQuoted);
      record = [];
      field = '';
      recQuoted = false;
    } else field += ch;
  }
  if (field !== '' || record.length || recQuoted) {
    record.push(field);
    records.push(record);
    quotedFlags.push(recQuoted);
  }
  const nonBlank = records.filter((r, i) => quotedFlags[i] || !(r.length === 1 && r[0].trim() === ''));
  if (!nonBlank.length) return { columns: [], rows: [] };

  const columns = uniqueHeaders(nonBlank[0]);
  const rows = nonBlank.slice(1).map((rec) => {
    const row: Row = {};
    columns.forEach((c, i) => (row[c] = rec[i] ?? ''));
    return row;
  });
  return { columns, rows };
}

function uniqueHeaders(raw: string[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((h, i) => {
    let name = h.trim() || `column_${i + 1}`;
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    if (n) name = `${name}_${n + 1}`;
    return name;
  });
}

export function toCSV(t: Table, delimiter = ','): string {
  const esc = (v: Cell) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /["\r\n]/.test(s) || s.includes(delimiter) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [t.columns.map(esc).join(delimiter), ...t.rows.map((r) => t.columns.map((c) => esc(r[c])).join(delimiter))].join('\n') + '\n';
}

// ------------------------------------------------------------- load/save

export const SUPPORTED_DATA = ['.csv', '.tsv', '.txt', '.json', '.jsonl', '.ndjson'];

export async function loadTable(absPath: string, opts: { typed?: boolean } = {}): Promise<Table> {
  const ext = path.extname(absPath).toLowerCase();
  const text = await fs.readFile(absPath, 'utf8');
  let t: Table;
  if (ext === '.json') t = fromJsonValue(JSON.parse(text));
  else if (ext === '.jsonl' || ext === '.ndjson') {
    t = fromRecords(text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l)));
  } else if (ext === '.csv' || ext === '.tsv' || ext === '.txt') {
    t = parseCSV(text, ext === '.tsv' ? '\t' : undefined);
  } else {
    throw new Error(`Unsupported data format "${ext}". Supported: ${SUPPORTED_DATA.join(', ')}. For Excel/Parquet use run_python with pandas.`);
  }
  return opts.typed === false ? t : typeTable(t);
}

function fromJsonValue(j: any): Table {
  if (Array.isArray(j)) return fromRecords(j);
  if (j && Array.isArray(j.data)) return fromRecords(j.data);
  if (j && Array.isArray(j.rows)) return fromRecords(j.rows);
  if (j && typeof j === 'object') {
    // column-oriented { col: [values] }
    const cols = Object.keys(j);
    if (cols.length && cols.every((c) => Array.isArray(j[c]))) {
      const n = Math.max(...cols.map((c) => j[c].length));
      return { columns: cols, rows: Array.from({ length: n }, (_, i) => Object.fromEntries(cols.map((c) => [c, toCell(j[c][i])]))) };
    }
  }
  throw new Error('JSON must be an array of records, {"data": [...]}, or {column: [values]}.');
}

export function fromRecords(records: any[]): Table {
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const r of records) {
    if (r && typeof r === 'object') {
      for (const k of Object.keys(r)) {
        if (!seen.has(k)) {
          seen.add(k);
          columns.push(k);
        }
      }
    }
  }
  return { columns, rows: records.map((r) => Object.fromEntries(columns.map((c) => [c, toCell(r?.[c])]))) };
}

function toCell(v: unknown): Cell {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  return JSON.stringify(v);
}

export async function saveTable(t: Table, absPath: string): Promise<void> {
  const ext = path.extname(absPath).toLowerCase();
  let out: string;
  if (ext === '.json') out = JSON.stringify(t.rows, null, 2);
  else if (ext === '.jsonl' || ext === '.ndjson') out = t.rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  else if (ext === '.tsv') out = toCSV(t, '\t');
  else if (ext === '.csv') out = toCSV(t);
  else throw new Error(`Can only save .csv, .tsv, .json or .jsonl (got "${ext}").`);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, out, 'utf8');
}

/** Fixed-width text preview for the model. */
export function previewTable(t: Table, n = 10): string {
  if (!t.columns.length) return '(empty table)';
  const rows = t.rows.slice(0, n);
  const cell = (v: Cell) => (v === null ? '∅' : String(v)).replace(/\s+/g, ' ').slice(0, 40);
  const widths = t.columns.map((c) => Math.min(40, Math.max(c.length, ...rows.map((r) => cell(r[c]).length))));
  const line = (vals: string[]) => vals.map((v, i) => v.padEnd(widths[i])).join(' | ');
  return [line(t.columns), widths.map((w) => '-'.repeat(w)).join('-+-'), ...rows.map((r) => line(t.columns.map((c) => cell(r[c]))))].join('\n') +
    (t.rows.length > n ? `\n… ${t.rows.length - n} more rows` : '');
}
