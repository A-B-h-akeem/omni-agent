import { Cell, Row } from './table';

/*
 * Tiny, safe expression language for derive/filter steps (no eval):
 *   price * qty            [Unit Price] * 1.2        upper(trim(city))
 *   if(score >= 50, "pass", "fail")      year(order_date)      a == null or b > 3
 */

type Tok = { t: 'num' | 'str' | 'id' | 'op' | 'lp' | 'rp' | 'comma'; v: string };

function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^\d*\.?\d+([eE][-+]?\d+)?/.exec(src.slice(i))!;
      toks.push({ t: 'num', v: m[0] });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = '';
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\' && j + 1 < src.length) j++;
        s += src[j++];
      }
      if (j >= src.length) throw new Error('Unterminated string in expression');
      toks.push({ t: 'str', v: s });
      i = j + 1;
      continue;
    }
    if (c === '[' || c === '`') {
      const close = c === '[' ? ']' : '`';
      const j = src.indexOf(close, i + 1);
      if (j < 0) throw new Error(`Unclosed ${c} in expression`);
      toks.push({ t: 'id', v: src.slice(i + 1, j) });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      toks.push({ t: 'id', v: m[0] });
      i += m[0].length;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '>=', '<=', '&&', '||'].includes(two)) {
      toks.push({ t: 'op', v: two === '&&' ? 'and' : two === '||' ? 'or' : two });
      i += 2;
      continue;
    }
    if ('+-*/%<>!'.includes(c)) { toks.push({ t: 'op', v: c === '!' ? 'not' : c }); i++; continue; }
    if (c === '=') { toks.push({ t: 'op', v: '==' }); i++; continue; }
    if (c === '(') { toks.push({ t: 'lp', v: c }); i++; continue; }
    if (c === ')') { toks.push({ t: 'rp', v: c }); i++; continue; }
    if (c === ',') { toks.push({ t: 'comma', v: c }); i++; continue; }
    throw new Error(`Unexpected character "${c}" in expression`);
  }
  return toks;
}

type Fn = (row: Row) => Cell;

const num = (v: Cell): number => (v === null ? NaN : typeof v === 'number' ? v : typeof v === 'boolean' ? Number(v) : Number(String(v).replace(/,/g, '')));
const str = (v: Cell): string => (v === null ? '' : String(v));
const truthy = (v: Cell): boolean => v !== null && v !== false && v !== 0 && v !== '';
const date = (v: Cell): Date => new Date(typeof v === 'number' ? v : str(v));
const finite = (n: number): Cell => (Number.isFinite(n) ? n : null);

const FUNCS: Record<string, (args: Cell[]) => Cell> = {
  round: ([x, n]) => finite(Math.round(num(x) * 10 ** (n === undefined ? 0 : num(n))) / 10 ** (n === undefined ? 0 : num(n))),
  abs: ([x]) => finite(Math.abs(num(x))),
  floor: ([x]) => finite(Math.floor(num(x))),
  ceil: ([x]) => finite(Math.ceil(num(x))),
  sqrt: ([x]) => finite(Math.sqrt(num(x))),
  log: ([x]) => finite(Math.log(num(x))),
  min: (a) => finite(Math.min(...a.map(num))),
  max: (a) => finite(Math.max(...a.map(num))),
  number: ([x]) => finite(num(x)),
  string: ([x]) => str(x),
  lower: ([x]) => (x === null ? null : str(x).toLowerCase()),
  upper: ([x]) => (x === null ? null : str(x).toUpperCase()),
  trim: ([x]) => (x === null ? null : str(x).trim()),
  len: ([x]) => str(x).length,
  concat: (a) => a.map(str).join(''),
  substr: ([s, start, n]) => str(s).substr(num(start), n === undefined ? undefined : num(n)),
  replace: ([s, a, b]) => str(s).split(str(a)).join(str(b)),
  contains: ([s, sub]) => str(s).toLowerCase().includes(str(sub).toLowerCase()),
  startswith: ([s, sub]) => str(s).startsWith(str(sub)),
  coalesce: (a) => a.find((v) => v !== null && v !== '') ?? null,
  if: ([c, a, b]) => (truthy(c) ? a : b ?? null),
  isnull: ([x]) => x === null || x === '',
  year: ([d]) => finite(date(d).getUTCFullYear()),
  month: ([d]) => finite(date(d).getUTCMonth() + 1),
  day: ([d]) => finite(date(d).getUTCDate()),
  weekday: ([d]) => finite(date(d).getUTCDay()),
  date: ([d]) => (Number.isNaN(date(d).getTime()) ? null : date(d).toISOString().slice(0, 10)),
};

export function compileExpr(src: string, columns: string[]): Fn {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (...ops: string[]) => peek()?.t === 'op' && ops.includes(peek().v) || (peek()?.t === 'id' && ops.includes(peek().v.toLowerCase()));
  const colSet = new Set(columns);

  const primary = (): Fn => {
    const tk = toks[p++];
    if (!tk) throw new Error('Expression ended unexpectedly');
    if (tk.t === 'num') { const v = Number(tk.v); return () => v; }
    if (tk.t === 'str') { const v = tk.v; return () => v; }
    if (tk.t === 'lp') {
      const e = orExpr();
      if (toks[p++]?.t !== 'rp') throw new Error('Missing ")"');
      return e;
    }
    if (tk.t === 'id') {
      const low = tk.v.toLowerCase();
      if (peek()?.t === 'lp' && FUNCS[low] && !colSet.has(tk.v)) {
        p++;
        const args: Fn[] = [];
        if (peek()?.t !== 'rp') {
          do args.push(orExpr());
          while (peek()?.t === 'comma' && p++);
        }
        if (toks[p++]?.t !== 'rp') throw new Error(`Missing ")" after ${tk.v}(`);
        const f = FUNCS[low];
        return (r) => f(args.map((a) => a(r)));
      }
      if (colSet.has(tk.v)) { const k = tk.v; return (r) => r[k] ?? null; }
      if (low === 'true') return () => true;
      if (low === 'false') return () => false;
      if (low === 'null') return () => null;
      const ci = columns.find((c) => c.toLowerCase() === low);
      if (ci) return (r) => r[ci] ?? null;
      throw new Error(`Unknown column or function "${tk.v}". Columns: ${columns.join(', ')}`);
    }
    throw new Error(`Unexpected "${tk.v}" in expression`);
  };
  const unary = (): Fn => {
    if (isOp('-')) { p++; const e = unary(); return (r) => finite(-num(e(r))); }
    if (isOp('not')) { p++; const e = unary(); return (r) => !truthy(e(r)); }
    return primary();
  };
  const mul = (): Fn => {
    let l = unary();
    while (isOp('*', '/', '%')) {
      const op = toks[p++].v;
      const a = l, b = unary();
      l = (r) => {
        const x = num(a(r)), y = num(b(r));
        return finite(op === '*' ? x * y : op === '/' ? x / y : x % y);
      };
    }
    return l;
  };
  const add = (): Fn => {
    let l = mul();
    while (isOp('+', '-')) {
      const op = toks[p++].v;
      const a = l, b = mul();
      l = (r) => {
        const x = a(r), y = b(r);
        if (op === '+' && (typeof x === 'string' || typeof y === 'string') && (Number.isNaN(num(x)) || Number.isNaN(num(y)))) return str(x) + str(y);
        return finite(op === '+' ? num(x) + num(y) : num(x) - num(y));
      };
    }
    return l;
  };
  const cmp = (): Fn => {
    const l = add();
    if (isOp('==', '!=', '>', '>=', '<', '<=')) {
      const op = toks[p++].v;
      const r2 = add();
      return (r) => compare(l(r), r2(r), op);
    }
    return l;
  };
  const andExpr = (): Fn => {
    let l = cmp();
    while (isOp('and')) { p++; const a = l, b = cmp(); l = (r) => truthy(a(r)) && truthy(b(r)); }
    return l;
  };
  const orExpr = (): Fn => {
    let l = andExpr();
    while (isOp('or')) { p++; const a = l, b = andExpr(); l = (r) => truthy(a(r)) || truthy(b(r)); }
    return l;
  };

  const fn = orExpr();
  if (p < toks.length) throw new Error(`Unexpected "${toks[p].v}" in expression`);
  return fn;
}

export function compare(a: Cell, b: Cell, op: string): boolean {
  if (op === '==' || op === '!=') {
    const eq = a === null || b === null ? a === b || (a === null && b === '') || (b === null && a === '')
      : typeof a === 'number' || typeof b === 'number' ? num(a) === num(b)
      : String(a) === String(b);
    return op === '==' ? eq : !eq;
  }
  if (a === null || b === null) return false;
  const na = num(a), nb = num(b);
  const useNum = !Number.isNaN(na) && !Number.isNaN(nb);
  const x: number | string = useNum ? na : String(a);
  const y: number | string = useNum ? nb : String(b);
  return op === '>' ? x > y : op === '>=' ? x >= y : op === '<' ? x < y : x <= y;
}
