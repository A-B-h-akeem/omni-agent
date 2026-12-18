import { Cell, ColumnType, inferColumnType, isNullToken, Table } from './table';

export interface ColumnProfile {
  name: string;
  type: ColumnType;
  typeMismatches: number;
  nonNull: number;
  nulls: number;
  unique: number;
  samples: string[];
  // numeric
  min?: number;
  max?: number;
  mean?: number;
  median?: number;
  std?: number;
  outliers?: number;
  // text
  top?: { value: string; count: number }[];
  whitespaceIssues?: number;
  caseVariants?: string[][];
}

export interface DataProfile {
  rows: number;
  columns: number;
  duplicateRows: number;
  columnProfiles: ColumnProfile[];
  issues: string[];
}

const isNull = (v: Cell) => v === null || (typeof v === 'string' && isNullToken(v));

export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Data-quality report used for cleanup: types, nulls, duplicates, outliers, messy text. */
export function profileTable(t: Table): DataProfile {
  const issues: string[] = [];
  const seen = new Set<string>();
  let duplicateRows = 0;
  for (const r of t.rows) {
    const key = JSON.stringify(t.columns.map((c) => r[c]));
    if (seen.has(key)) duplicateRows++;
    else seen.add(key);
  }
  if (duplicateRows) issues.push(`${duplicateRows} exact duplicate rows (dedupe).`);

  const columnProfiles = t.columns.map((name) => {
    const values = t.rows.map((r) => r[name]);
    const present = values.filter((v) => !isNull(v));
    const { type, mismatches } = inferColumnType(values);
    const p: ColumnProfile = {
      name,
      type,
      typeMismatches: mismatches,
      nonNull: present.length,
      nulls: values.length - present.length,
      unique: new Set(present.map((v) => String(v))).size,
      samples: [...new Set(present.map((v) => String(v)))].slice(0, 3),
    };

    if (p.nulls) issues.push(`"${name}": ${p.nulls} missing (${pct(p.nulls, values.length)}) — fill_null or drop_null.`);
    if (mismatches) {
      const bad = present.filter((v) => typeof v === 'string' && inferColumnType([v]).type !== type).slice(0, 3);
      issues.push(`"${name}" is mostly ${type} but ${mismatches} values are not (e.g. ${bad.map((b) => JSON.stringify(b)).join(', ')}) — cast or replace.`);
    }

    if (type === 'number') {
      const nums = present.map((v) => (typeof v === 'number' ? v : Number(String(v).replace(/,/g, '')))).filter((n) => Number.isFinite(n));
      const sorted = [...nums].sort((a, b) => a - b);
      if (sorted.length) {
        const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
        const q1 = quantile(sorted, 0.25);
        const q3 = quantile(sorted, 0.75);
        const iqr = q3 - q1;
        Object.assign(p, {
          min: sorted[0],
          max: sorted[sorted.length - 1],
          mean: round(mean),
          median: round(quantile(sorted, 0.5)),
          std: round(Math.sqrt(nums.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, nums.length - 1))),
          outliers: iqr > 0 ? nums.filter((n) => n < q1 - 1.5 * iqr || n > q3 + 1.5 * iqr).length : 0,
        });
        if (p.outliers) issues.push(`"${name}": ${p.outliers} outliers outside 1.5×IQR [${round(q1 - 1.5 * iqr)}, ${round(q3 + 1.5 * iqr)}] — check or remove_outliers.`);
      }
    } else if (type === 'string' || type === 'date' || type === 'boolean') {
      const strs = present.map((v) => String(v));
      const counts = new Map<string, number>();
      strs.forEach((s) => counts.set(s, (counts.get(s) ?? 0) + 1));
      p.top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([value, count]) => ({ value, count }));
      p.whitespaceIssues = strs.filter((s) => s !== s.trim() || /\s{2,}/.test(s)).length;
      if (p.whitespaceIssues) issues.push(`"${name}": ${p.whitespaceIssues} values with leading/trailing/double spaces — trim.`);
      const groups = new Map<string, Set<string>>();
      for (const s of counts.keys()) {
        const k = s.trim().toLowerCase().replace(/\s+/g, ' ');
        if (!groups.has(k)) groups.set(k, new Set());
        groups.get(k)!.add(s);
      }
      const variants = [...groups.values()].filter((g) => g.size > 1).map((g) => [...g]);
      if (variants.length) {
        p.caseVariants = variants.slice(0, 5);
        issues.push(`"${name}": ${variants.length} values written in inconsistent ways (e.g. ${variants[0].map((v) => JSON.stringify(v)).join(' / ')}) — trim + case.`);
      }
      if (type === 'date') issues.push(`"${name}" holds dates as text — parse_date to normalise to ISO.`);
    }
    if (p.unique === 1 && t.rows.length > 1) issues.push(`"${name}" has a single constant value — probably safe to drop.`);
    return p;
  });

  return { rows: t.rows.length, columns: t.columns.length, duplicateRows, columnProfiles, issues };
}

export function formatProfile(p: DataProfile, title: string): string {
  const lines = [`${title}: ${p.rows} rows × ${p.columns} columns, ${p.duplicateRows} duplicate rows`, ''];
  for (const c of p.columnProfiles) {
    let s = `• ${c.name} [${c.type}${c.typeMismatches ? `, ${c.typeMismatches} mismatched` : ''}] non-null ${c.nonNull}, null ${c.nulls}, unique ${c.unique}`;
    if (c.min !== undefined) s += ` | min ${c.min}, max ${c.max}, mean ${c.mean}, median ${c.median}, std ${c.std}, outliers ${c.outliers}`;
    if (c.top?.length) s += ` | top: ${c.top.map((x) => `${JSON.stringify(x.value)}×${x.count}`).join(', ')}`;
    else if (c.samples.length) s += ` | e.g. ${c.samples.map((x) => JSON.stringify(x)).join(', ')}`;
    lines.push(s);
  }
  lines.push('', p.issues.length ? 'Suggested cleanup:' : 'No data-quality issues found.');
  p.issues.forEach((i) => lines.push(`- ${i}`));
  return lines.join('\n');
}

function pct(a: number, b: number): string {
  return `${Math.round((a / Math.max(1, b)) * 1000) / 10}%`;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
