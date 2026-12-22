/* Tabula — a tiny expression engine.
   The model writes a control spec; this file evaluates the maths locally on every
   touch. No eval(), no Function(), no network round trip per slider move. */

const TOKEN = /\s*(?:(\d+(?:\.\d+)?)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|([A-Za-z_][A-Za-z0-9_]*)|([+\-*/%()\[\]<>=!&|?:,]))/y;

export function tokenize(src) {
  const out = [];
  let i = 0;
  while (i < src.length) {
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m) { if (/^\s*$/.test(src.slice(i))) break; throw new Error('bad token at ' + i + ' in ' + src); }
    i = TOKEN.lastIndex;
    if (m[1] !== undefined) out.push({ t: 'num', v: parseFloat(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'str', v: m[2].slice(1, -1).replace(/\\(.)/g, '$1') });
    else if (m[3] !== undefined) out.push({ t: 'id', v: m[3] });
    else out.push({ t: 'op', v: m[4] });
  }
  return out;
}

const PREC = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '>': 4, '<=': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6, '%': 6 };

export function parse(src) {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const eat = (v) => { const t = toks[p]; if (!t || t.v !== v) throw new Error('expected ' + v + ' in ' + src); p++; return t; };

  function primary() {
    const t = peek();
    if (!t) throw new Error('unexpected end: ' + src);
    if (t.t === 'num') { p++; return { k: 'lit', v: t.v }; }
    if (t.t === 'str') { p++; return { k: 'lit', v: t.v }; }
    if (t.t === 'id') {
      p++;
      if (t.v === 'true') return { k: 'lit', v: true };
      if (t.v === 'false') return { k: 'lit', v: false };
      if (peek() && peek().v === '(') {
        p++;
        const args = [];
        if (peek() && peek().v !== ')') {
          args.push(expr());
          while (peek() && peek().v === ',') { p++; args.push(expr()); }
        }
        eat(')');
        return { k: 'call', fn: t.v, args };
      }
      return { k: 'var', name: t.v };
    }
    if (t.v === '(') { p++; const e = expr(); eat(')'); return e; }
    if (t.v === '[') {
      p++;
      const items = [];
      if (peek() && peek().v !== ']') {
        items.push(expr());
        while (peek() && peek().v === ',') { p++; items.push(expr()); }
      }
      eat(']');
      return { k: 'arr', items };
    }
    if (t.v === '-') { p++; return { k: 'neg', a: primary() }; }
    if (t.v === '!') { p++; return { k: 'not', a: primary() }; }
    throw new Error('unexpected ' + t.v + ' in ' + src);
  }

  function binary(minPrec) {
    let left = primary();
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'op') break;
      if (t.v === '?') {
        if (minPrec > 0) break;
        p++;
        const a = expr(); eat(':');
        const b = expr();
        left = { k: 'cond', c: left, a, b };
        continue;
      }
      const prec = PREC[t.v];
      if (prec === undefined || prec < minPrec) break;
      p++;
      const right = binary(prec + 1);
      left = { k: 'bin', op: t.v, a: left, b: right };
    }
    return left;
  }
  function expr() { return binary(0); }

  const ast = expr();
  if (p < toks.length) throw new Error('trailing tokens in ' + src);
  return ast;
}

const cache = new Map();
export function compile(src) {
  if (typeof src !== 'string') return () => src;
  if (cache.has(src)) return cache.get(src);
  const ast = parse(src);
  const fn = (env) => ev(ast, env);
  cache.set(src, fn);
  return fn;
}

export function num(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (Array.isArray(v)) return v.length;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

export function fmt(x, dp) {
  const n = num(x);
  const d = dp === undefined ? (Number.isInteger(n) ? 0 : 2) : dp;
  return new Intl.NumberFormat('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d }).format(n);
}

export function money(x) { return '₹' + fmt(x); }

function names(list, env) {
  const arr = Array.isArray(list) ? list : [list];
  const label = (id) => (env.__people && env.__people[id]) || id;
  const n = arr.map(label);
  if (n.length === 0) return 'nobody';
  if (n.length === 1) return n[0];
  if (n.length === 2) return n[0] + ' and ' + n[1];
  return n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1];
}

const FUNCS = {
  sum: (...a) => a.reduce((s, v) => s + num(v), 0),
  min: (...a) => Math.min(...a.map(num)),
  max: (...a) => Math.max(...a.map(num)),
  abs: (a) => Math.abs(num(a)),
  round: (a, d) => { const m = Math.pow(10, d === undefined ? 0 : num(d)); return Math.round(num(a) * m) / m; },
  count: (a) => (Array.isArray(a) ? a.length : (a === true ? 1 : 0)),
  without: (a, b) => (Array.isArray(a) ? a.filter((x) => !(Array.isArray(b) && b.indexOf(x) !== -1)) : []),
  in: (arr, v) => (Array.isArray(arr) ? arr.indexOf(v) !== -1 : false),
  has: (arr, v) => (Array.isArray(arr) ? arr.indexOf(v) !== -1 : false),
  fmt, money,
  names: (a) => names(a, CUR),
  pct: (a) => num(a) + '%',
};

let CUR = {};
const ev = (n, env) => {
  switch (n.k) {
    case 'lit': return n.v;
    case 'arr': return n.items.map((i) => ev(i, env));
    case 'var': {
      if (n.name in env) return env[n.name];
      throw new Error('unknown name ' + n.name);
    }
    case 'neg': return -num(ev(n.a, env));
    case 'not': return !ev(n.a, env);
    case 'cond': return ev(n.c, env) ? ev(n.a, env) : ev(n.b, env);
    case 'call': {
      const f = FUNCS[n.fn];
      if (!f) throw new Error('unknown function ' + n.fn);
      const prev = CUR; CUR = env;
      try { return f(...n.args.map((a) => ev(a, env))); } finally { CUR = prev; }
    }
    case 'bin': {
      const a = ev(n.a, env), b = ev(n.b, env);
      switch (n.op) {
        case '+': return (typeof a === 'string' || typeof b === 'string') ? String(a) + String(b) : num(a) + num(b);
        case '-': return num(a) - num(b);
        case '*': return num(a) * num(b);
        case '/': return num(b) === 0 ? 0 : num(a) / num(b);
        case '%': return num(b) === 0 ? 0 : num(a) % num(b);
        case '<': return num(a) < num(b);
        case '>': return num(a) > num(b);
        case '<=': return num(a) <= num(b);
        case '>=': return num(a) >= num(b);
        case '==': return a === b || num(a) === num(b);
        case '!=': return !(a === b || num(a) === num(b));
        case '&&': return !!a && !!b;
        case '||': return a || b;
      }
    }
  }
  return 0;
};

/* "Rohan is out of the drinks share because he didn't drink." — the model writes
   this sentence with {{ expressions }} in it, so the numbers in the explanation
   are the same numbers on the card. */
export function template(str, env) {
  if (typeof str !== 'string') return '';
  return str.replace(/\{\{([^}]+)\}\}/g, (_, e) => {
    try { const v = compile(e.trim())(env); return typeof v === 'number' ? fmt(v) : String(v); }
    catch (err) { return ''; }
  });
}

export function evalExpr(src, env, fallback) {
  try { return compile(src)(env); }
  catch (err) { console.warn('expr failed:', src, err.message); return fallback; }
}

export const EXPR = { parse, compile, evalExpr, template, fmt, money, num };
