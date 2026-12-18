import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { compileExpr } from '../src/core/data/expr';
import { profileTable } from '../src/core/data/profile';
import { loadTable, parseCSV, saveTable, Table, toCSV, typeTable } from '../src/core/data/table';
import { runPipeline, toIsoDate } from '../src/core/data/transform';

const FIX = path.join(__dirname, '..', '..', 'test', 'fixtures', 'data');
const messy = () => loadTable(path.join(FIX, 'sales_messy.csv'));
const loadFix = (p: string) => loadTable(path.join(FIX, p));

test('CSV parser: quotes, escaped quotes, embedded newlines, CRLF, BOM, delimiter detection', () => {
  const t = parseCSV('﻿a;b;c\r\n1;"x;y";"he said ""hi"""\r\n2;"multi\nline";\r\n');
  assert.deepEqual(t.columns, ['a', 'b', 'c']);
  assert.deepEqual(t.rows, [
    { a: '1', b: 'x;y', c: 'he said "hi"' },
    { a: '2', b: 'multi\nline', c: '' },
  ]);
  const dup = parseCSV('x,x,\n1,2,3');
  assert.deepEqual(dup.columns, ['x', 'x_2', 'column_3']);
});

test('CSV round-trip keeps commas, quotes and edge whitespace', () => {
  const t: Table = { columns: ['a', 'b'], rows: [{ a: 'x, y', b: ' padded ' }, { a: 'say "hi"', b: null }] };
  assert.deepEqual(parseCSV(toCSV(t)).rows, [{ a: 'x, y', b: ' padded ' }, { a: 'say "hi"', b: '' }]);
});

test('type inference converts clean numeric columns and keeps dirty values visible', async () => {
  const t = await messy();
  assert.equal(t.rows.length, 11);
  assert.equal(t.rows[1].unit_price, 1200, '"1,200.00" parsed as a number');
  assert.equal(t.rows[2].units, null, 'empty → null');
  assert.equal(t.rows[6].units, 'two', 'non-numeric text kept so the profile can flag it');
  assert.equal(t.rows[10].unit_price, null, 'N/A → null');
  assert.equal(t.rows[5].customer, 'Epsilon, Ltd');
});

test('profile finds every planted data-quality problem', async () => {
  const p = profileTable(await messy());
  const issues = p.issues.join('\n');
  assert.equal(p.duplicateRows, 1);
  assert.match(issues, /1 exact duplicate rows/);
  assert.match(issues, /"units": 1 missing/);
  assert.match(issues, /"units" is mostly number but 1 values are not \(e\.g\. "two"\)/);
  assert.match(issues, /"units": 1 outliers/);
  assert.match(issues, /"region": .*inconsistent/);
  assert.match(issues, /"region": 1 values with leading\/trailing/);
  assert.match(issues, /"customer": 1 values with leading\/trailing/);
  assert.match(issues, /"unit_price": 1 missing/);
  const units = p.columnProfiles.find((c) => c.name === 'units')!;
  assert.equal(units.type, 'number');
  assert.equal(units.max, 400);
});

test('cleanup pipeline fixes the messy dataset', async () => {
  const { table, log } = await runPipeline(
    await messy(),
    [
      { op: 'dedupe' },
      { op: 'trim' },
      { op: 'case', columns: ['region'], to: 'title' },
      { op: 'parse_date', column: 'date', format: 'DMY' },
      { op: 'replace', column: 'units', mapping: { two: 2 } },
      { op: 'cast', column: 'units', to: 'number' },
      { op: 'fill_null', columns: ['units'], method: 'median' },
      { op: 'fill_null', columns: ['unit_price'], method: 'mode' },
      { op: 'remove_outliers', column: 'units' },
      { op: 'derive', column: 'revenue', expr: 'round(units * unit_price, 2)' },
    ],
    loadFix,
  );
  assert.equal(log[0].rowsAfter, 10, 'duplicate removed');
  assert.deepEqual([...new Set(table.rows.map((r) => r.region))].sort(), ['East', 'North', 'South', 'West']);
  assert.ok(table.rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(String(r.date))));
  assert.equal(table.rows.find((r) => r.order_id === 1002)!.date, '2026-01-05');
  assert.equal(table.rows.find((r) => r.order_id === 1006)!.units, 2);
  assert.ok(!table.rows.some((r) => r.units === 400), 'outlier removed');
  assert.ok(table.rows.every((r) => typeof r.units === 'number' && typeof r.unit_price === 'number'));
  assert.equal(table.rows.find((r) => r.order_id === 1001)!.revenue, 25);
  const after = profileTable(table);
  assert.equal(after.duplicateRows, 0);
  assert.ok(!after.issues.some((i) => /missing|inconsistent|leading/.test(i)), after.issues.join('\n'));
});

test('shaping: group_by, pivot, melt, join, filter, sort', async () => {
  const base = typeTable({
    columns: ['region', 'year', 'sales', 'customer'],
    rows: [
      { region: 'N', year: '2025', sales: '10', customer: 'Acme Corp' },
      { region: 'N', year: '2026', sales: '30', customer: 'Zeta' },
      { region: 'S', year: '2025', sales: '5', customer: 'Beta LLC' },
      { region: 'S', year: '2026', sales: '15', customer: 'Nobody' },
    ],
  });
  const g = await runPipeline(base, [{ op: 'group_by', by: ['region'], aggs: [{ column: 'sales', fn: 'sum', as: 'total' }, { fn: 'count', as: 'n' }] }, { op: 'sort', by: [{ column: 'total', desc: true }] }], loadFix);
  assert.deepEqual(g.table.rows, [{ region: 'N', total: 40, n: 2 }, { region: 'S', total: 20, n: 2 }]);

  const p = await runPipeline(base, [{ op: 'pivot', index: 'region', columns: 'year', values: 'sales', fn: 'sum' }], loadFix);
  assert.deepEqual(p.table.columns, ['region', '2025', '2026']);
  assert.deepEqual(p.table.rows[1], { region: 'S', 2025: 5, 2026: 15 });

  const m = await runPipeline(p.table, [{ op: 'melt', id_vars: ['region'], var_name: 'year', value_name: 'sales' }], loadFix);
  assert.equal(m.table.rows.length, 4);
  assert.deepEqual(m.table.rows[0], { region: 'N', year: '2025', sales: 10 });

  const j = await runPipeline(base, [{ op: 'join', with: 'customers.csv', on: ['customer'], how: 'left' }, { op: 'filter', where: "segment == 'SMB' or isnull(segment)" }], loadFix);
  assert.deepEqual(j.table.rows.map((r) => [r.customer, r.segment]), [['Zeta', 'SMB'], ['Beta LLC', 'SMB'], ['Nobody', null]]);
});

test('pipeline errors name the step and list real columns', async () => {
  await assert.rejects(runPipeline(await messy(), [{ op: 'trim' }, { op: 'select', columns: ['Region'] }], loadFix), /Step 2 \(select\) failed: select: unknown column\(s\) "Region"\. Columns: order_id, date, region/);
  await assert.rejects(runPipeline(await messy(), [{ op: 'explode' }], loadFix), /unknown op "explode"/);
});

test('expressions: arithmetic, strings, functions, bracketed names, comparisons', () => {
  const cols = ['Unit Price', 'qty', 'name', 'd'];
  const row = { 'Unit Price': 2.5, qty: 4, name: ' bob ', d: '2026-03-15' };
  assert.equal(compileExpr('[Unit Price] * qty', cols)(row), 10);
  assert.equal(compileExpr('upper(trim(name)) + "!"', cols)(row), 'BOB!');
  assert.equal(compileExpr('if(qty >= 3 and not isnull(name), "big", "small")', cols)(row), 'big');
  assert.equal(compileExpr('year(d) * 100 + month(d)', cols)(row), 202603);
  assert.equal(compileExpr('QTY / 0', cols)(row), null, 'division by zero → null, case-insensitive column');
  assert.throws(() => compileExpr('price * 2', cols), /Unknown column or function "price"/);
  assert.throws(() => compileExpr('process.exit()', cols), /Unknown column|Unexpected/);
});

test('dates: ISO, day-first, month-first and invalid', () => {
  assert.equal(toIsoDate('05/01/2026'), '2026-01-05');
  assert.equal(toIsoDate('05/01/2026', 'MDY'), '2026-05-01');
  assert.equal(toIsoDate('12/25/2026'), '2026-12-25', 'auto-detect when day-first is impossible');
  assert.equal(toIsoDate('2026/3/7'), '2026-03-07');
  assert.equal(toIsoDate('31/02/2026'), null);
  assert.equal(toIsoDate('not a date'), null);
});

test('load/save JSON, JSONL and column-oriented JSON', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-data-'));
  const t: Table = { columns: ['a', 'b'], rows: [{ a: 1, b: 'x' }, { a: 2, b: null }] };
  for (const ext of ['json', 'jsonl', 'csv', 'tsv']) {
    await saveTable(t, path.join(dir, `t.${ext}`));
    const back = await loadTable(path.join(dir, `t.${ext}`));
    assert.deepEqual(back.rows, t.rows, ext);
  }
  await fs.writeFile(path.join(dir, 'cols.json'), JSON.stringify({ x: [1, 2], y: ['a', 'b'] }));
  assert.deepEqual((await loadTable(path.join(dir, 'cols.json'))).rows, [{ x: 1, y: 'a' }, { x: 2, y: 'b' }]);
  await assert.rejects(loadTable(path.join(dir, 'book.xlsx')), /Unsupported|ENOENT/);
});
