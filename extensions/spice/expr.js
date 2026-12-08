"use strict";
// Safe expressions for behavioural (B) sources: a hand-written parser and an evaluator with
// forward-mode automatic derivatives. Never eval or new Function, even though the extension
// sandbox's CSP would allow it (docs/design/spice-models.md §8, §10).
//
//   parse(text)        -> {ast, vars: [{t: "v", node} | {t: "i", name}]}   (throws on bad input)
//   compile(parsed, P) -> f(x: number[], env: {time, temp}) -> {v, d: Float64Array}
//                         x holds the values of parsed.vars in order; d[k] = ∂v/∂x[k].
//                         P maps lower-case parameter names to numbers (.param).
// Budgets: 20 000 characters, 4000 nodes and 64 levels of nesting per expression.
(function () {
  const LIMITS = {chars: 20000, nodes: 4000, depth: 64};
  const SCALE = {t: 1e12, g: 1e9, meg: 1e6, k: 1e3, mil: 25.4e-6, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15};
  const FN_ARITY = new Map([
    ...["abs", "sqrt", "exp", "ln", "log", "log10", "sin", "cos", "tan", "atan", "tanh", "sinh", "cosh", "sgn", "sign", "u", "uramp", "floor", "ceil", "gauss", "flat"].map(k => [k, 1]),
    ...["min", "max", "pow", "pwr", "mc", "wc", "unif", "aunif"].map(k => [k, 2]),
    ...["limit", "if", "agauss"].map(k => [k, 3])
  ]);
  const ARITY_WORD = {1: "one argument.", 2: "two arguments.", 3: "three arguments."};
  const BIN_CMP = {
    "<": (a, b) => a < b, ">": (a, b) => a > b, "<=": (a, b) => a <= b, ">=": (a, b) => a >= b,
    "==": (a, b) => a === b, "!=": (a, b) => a !== b, "&&": (a, b) => a && b, "||": (a, b) => a || b
  };
  const E80 = Math.exp(80);
  const fail = m => { throw Error(m); };

  // Strip a single balanced outer {...} or '...' wrapper without breaking multi-brace forms like "{a} + {b}".
  function unquote(text) {
    const s = String(text ?? "").trim();
    if (s.length < 2) return s;
    if (s[0] === "'" && s[s.length - 1] === "'" && s.indexOf("'", 1) === s.length - 1) return s.slice(1, -1).trim();
    if (s[0] === "{" && s[s.length - 1] === "}") {
      let d = 0;
      for (let i = 0; i < s.length - 1; i++) { d += (s[i] === "{") - (s[i] === "}"); if (d <= 0) return s; }
      return s.slice(1, -1).trim();
    }
    return s;
  }

  // Deterministic Mulberry32 PRNG + Box-Muller Gaussian for seeded Monte Carlo runs.
  function makeRng(seed = 1) {
    let s = (Number(seed) >>> 0) || 1, spare = null;
    const next = () => {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const gaussian = () => {
      if (spare != null) { const v = spare; spare = null; return v; }
      let u = 0; while (u <= 1e-12) u = next();
      const m = Math.sqrt(-2 * Math.log(u)), th = 2 * Math.PI * next();
      spare = m * Math.sin(th);
      return m * Math.cos(th);
    };
    return {next, gaussian};
  }

  // Shared stochastic perturbation fraction in [-1, 1] used by expr.js (mc/unif/wc) and spice.js (mcScale).
  function sampleFrac(opts = {}, name) {
    const {rng, mcMode = "nominal", wcSign = 1, nextSign} = opts;
    if (name === "wc" || mcMode === "worstcase")
      return typeof nextSign === "function" ? nextSign() : (name === "wc" && rng ? (rng.next() < 0.5 ? -1 : 1) : wcSign);
    if (!rng) return 0;
    if (name === "unif" || mcMode === "uniform") return rng.next() * 2 - 1;
    return Math.max(-1, Math.min(1, rng.gaussian() / 3));
  }

  function lex(src) {
    const out = [];
    for (let i = 0; i < src.length; ) {
      if (/\s/.test(src[i])) { i++; continue; }
      const rest = src.slice(i);
      let m;
      if ((m = /^((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(meg|mil|[tgkmunpf])?[a-z]*/i.exec(rest))) {
        out.push({k: "num", v: Number(m[1]) * (m[2] ? SCALE[m[2].toLowerCase()] : 1), s: i, e: i + m[0].length});
      } else if ((m = /^[A-Za-z_][\w.$#]*/.exec(rest))) {
        out.push({k: "id", v: m[0], s: i, e: i + m[0].length});
      } else if ((m = /^(\*\*|<=|>=|==|!=|&&|\|\||[-+*/^()<>,?:!{}])/.exec(rest))) {
        out.push({k: "op", v: m[0] === "{" ? "(" : m[0] === "}" ? ")" : m[0], s: i, e: i + m[0].length});
      } else fail("Cannot read the expression at \"" + src.slice(i, i + 12) + "\".");
      i += m[0].length;
    }
    return out;
  }

  function parse(text, options = {}) {
    const src = String(text ?? ""), funcs = options?.funcs || null;
    if (src.length > LIMITS.chars) fail("The expression is longer than " + LIMITS.chars + " characters.");
    if (!src.trim()) fail("The expression is empty.");
    const tk = lex(src), vars = [], varKey = new Map();
    let pos = 0, count = 0, depth = 0;
    const peek = v => tk[pos]?.k === "op" && tk[pos].v === v;
    const take = v => peek(v) && (++pos, true);
    const need = v => { if (!take(v)) fail("Expected \"" + v + "\" in the expression" + (tk[pos] ? " before \"" + tk[pos].v + "\"" : " at its end") + "."); };
    const node = n => (++count > LIMITS.nodes ? fail("The expression has more than " + LIMITS.nodes + " terms.") : n);
    const variable = (t, name) => {
      const key = t + ":" + name.toLowerCase();
      if (!varKey.has(key)) { varKey.set(key, vars.length); vars.push(t === "v" ? {t, node: name} : {t, name}); }
      return varKey.get(key);
    };
    const nest = f => { if (++depth > LIMITS.depth) fail("The expression nests more than " + LIMITS.depth + " levels deep."); try { return f(); } finally { depth--; } };
    const expr = () => nest(ternary);
    const bin = (next, ops) => () => { let l = next(); while (tk[pos]?.k === "op" && ops.includes(tk[pos].v)) { const op = tk[pos++].v; l = node({k: "bin", op, l, r: next()}); } return l; };
    const unary = () => take("-") ? node({k: "neg", a: nest(unary)}) : take("+") ? nest(unary) : take("!") ? node({k: "not", a: nest(unary)}) : power();
    const power = () => { const b = primary(); return take("^") || take("**") ? node({k: "bin", op: "^", l: b, r: nest(unary)}) : b; };
    const muldiv = bin(unary, ["*", "/"]), addsub = bin(muldiv, ["+", "-"]);
    const cmp = bin(addsub, ["<", ">", "<=", ">=", "==", "!="]), and = bin(cmp, ["&&"]), or = bin(and, ["||"]);
    function ternary() {
      const c = or();
      if (!take("?")) return c;
      const a = expr(); need(":"); return node({k: "if", c, a, b: expr()});
    }
    // V(a) V(a,b) I(name): node and source names are read raw, up to "," or ")".
    function probe(kind) {
      need("(");
      const names = [];
      for (;;) {
        const startPos = pos;
        while (pos < tk.length && !(tk[pos].k === "op" && (tk[pos].v === "," || tk[pos].v === ")"))) {
          if (tk[pos].k === "op" && !/^[-+!]$/.test(tk[pos].v)) break;
          pos++;
        }
        if (pos === startPos) fail(kind.toUpperCase() + "() needs a " + (kind === "v" ? "node" : "source") + " name.");
        const raw = src.slice(tk[startPos].s, tk[pos - 1].e).trim();
        if (!raw || /\s/.test(raw)) fail(kind.toUpperCase() + "() needs a valid " + (kind === "v" ? "node" : "source") + " name.");
        names.push(raw);
        if (take(")")) break;
        need(",");
      }
      if (kind === "i" && names.length !== 1) fail("I() takes one source name.");
      if (names.length > 2) fail("V() takes one or two node names.");
      const ref = n => (/^(0|gnd!?)$/i.test(n) ? {k: "num", v: 0} : {k: "var", i: variable(kind, n)});
      return node(names.length === 1 ? ref(names[0]) : {k: "bin", op: "-", l: ref(names[0]), r: ref(names[1])});
    }
    function primary() {
      const t = tk[pos];
      if (!t) fail("The expression ends too early.");
      if (t.k === "num") { pos++; return node({k: "num", v: t.v}); }
      if (t.k === "op" && t.v === "(") { pos++; const e = expr(); need(")"); return e; }
      if (t.k !== "id") fail("Unexpected \"" + t.v + "\" in the expression.");
      pos++;
      const name = t.v.toLowerCase();
      if ((name === "v" || name === "i") && peek("(")) return probe(name);
      if (peek("(")) {
        pos++;
        const args = [];
        if (!take(")")) { for (;;) { args.push(expr()); if (take(")")) break; need(","); } }
        const n = args.length, ar = FN_ARITY.get(name);
        if (ar != null) { if (n !== ar) fail(name + "() takes " + ARITY_WORD[ar]); return node({k: "fn", name, args}); }
        if (name === "table") { if (n < 3 || n % 2 === 0) fail("table() takes x and then x, y pairs."); return node({k: "fn", name, args}); }
        const userFn = funcs?.[name];
        if (!userFn) fail("Unknown function " + t.v + "().");
        if (n !== userFn.args.length) fail(t.v + "() takes " + userFn.args.length + " argument" + (userFn.args.length === 1 ? "" : "s") + ".");
        return node({k: "ufn", name, args});
      }
      if (name === "time" || name === "temp") return node({k: "env", name});
      if (name === "pi") return node({k: "num", v: Math.PI});
      return node({k: "par", name});
    }
    const ast = expr();
    if (pos < tk.length) fail("Unexpected \"" + tk[pos].v + "\" in the expression.");
    return {ast, vars, text: src};
  }

  // ------------------------------------------------------------------ evaluation with derivatives
  function compile(parsed, params = {}, options = {}) {
    const n = parsed.vars.length, zero = new Float64Array(n);
    const funcs = options?.funcs || null, rng = options?.rng || null;
    const C = v => ({v, d: zero});
    const scale = (a, s) => { if (a.d === zero || s === 0) return zero; const d = new Float64Array(n); for (let k = 0; k < n; k++) d[k] = a.d[k] * s; return d; };
    const comb = (a, sa, b, sb) => {
      if (a.d === zero) return scale(b, sb);
      if (b.d === zero) return scale(a, sa);
      const d = new Float64Array(n); for (let k = 0; k < n; k++) d[k] = a.d[k] * sa + b.d[k] * sb; return d;
    };
    const chain = (a, v, dv) => ({v, d: scale(a, dv)});
    const powD = (a, b) => {
      const v = Math.pow(a.v, b.v);
      if (b.d === zero) return {v, d: scale(a, b.v === 0 ? 0 : b.v * Math.pow(a.v, b.v - 1))};
      return {v, d: comb(a, a.v !== 0 ? b.v * Math.pow(a.v, b.v - 1) : 0, b, v * (a.v > 0 ? Math.log(a.v) : 0))};
    };
    const UNARY = {
      abs: a => chain(a, Math.abs(a.v), Math.sign(a.v)),
      sqrt: a => { const s = Math.sqrt(Math.max(a.v, 0)); return chain(a, s, 0.5 / Math.max(s, 1e-150)); },
      exp: a => a.v > 80 ? chain(a, E80 * (1 + a.v - 80), E80) : (s => chain(a, s, s))(Math.exp(a.v)),
      ln: a => { const t = Math.max(a.v, 1e-300); return chain(a, Math.log(t), 1 / t); },
      log10: a => { const t = Math.max(a.v, 1e-300); return chain(a, Math.log10(t), 1 / (t * Math.LN10)); },
      sin: a => chain(a, Math.sin(a.v), Math.cos(a.v)),
      cos: a => chain(a, Math.cos(a.v), -Math.sin(a.v)),
      tan: a => { const c = Math.cos(a.v); return chain(a, Math.tan(a.v), 1 / (c * c)); },
      atan: a => chain(a, Math.atan(a.v), 1 / (1 + a.v * a.v)),
      tanh: a => { const t = Math.tanh(a.v); return chain(a, t, 1 - t * t); },
      sinh: a => chain(a, Math.sinh(a.v), Math.cosh(a.v)),
      cosh: a => chain(a, Math.cosh(a.v), Math.sinh(a.v)),
      sgn: a => C(Math.sign(a.v)), u: a => C(a.v > 0 ? 1 : 0),
      uramp: a => chain(a, Math.max(a.v, 0), a.v > 0 ? 1 : 0),
      floor: a => C(Math.floor(a.v)), ceil: a => C(Math.ceil(a.v))
    };
    UNARY.log = UNARY.ln; UNARY.sign = UNARY.sgn;

    function build(e, locals = null, fnDepth = 0) {
      switch (e.k) {
        case "num": { const r = C(e.v); return () => r; }
        case "var": { const i = e.i; return x => { const d = new Float64Array(n); d[i] = 1; return {v: x[i], d}; }; }
        case "env": return e.name === "time" ? (x, env) => C(env.time || 0) : (x, env) => C(env.temp ?? 27);
        case "par": {
          if (locals && Object.hasOwn(locals, e.name)) return locals[e.name];
          const v = params[e.name];
          if (v == null || !Number.isFinite(Number(v))) fail("Unknown name " + e.name + " in the expression.");
          const r = C(Number(v)); return () => r;
        }
        case "neg": { const a = build(e.a, locals, fnDepth); return (x, env) => { const r = a(x, env); return {v: -r.v, d: scale(r, -1)}; }; }
        case "not": { const a = build(e.a, locals, fnDepth); return (x, env) => C(a(x, env).v ? 0 : 1); }
        case "if": { const c = build(e.c, locals, fnDepth), a = build(e.a, locals, fnDepth), b = build(e.b, locals, fnDepth); return (x, env) => (c(x, env).v ? a(x, env) : b(x, env)); }
        case "bin": {
          const l = build(e.l, locals, fnDepth), r = build(e.r, locals, fnDepth), op = e.op, cmpFn = BIN_CMP[op];
          if (cmpFn) return (x, env) => C(cmpFn(l(x, env).v, r(x, env).v) ? 1 : 0);
          return (x, env) => {
            const a = l(x, env), b = r(x, env);
            if (op === "+") return {v: a.v + b.v, d: comb(a, 1, b, 1)};
            if (op === "-") return {v: a.v - b.v, d: comb(a, 1, b, -1)};
            if (op === "*") return {v: a.v * b.v, d: comb(a, b.v, b, a.v)};
            if (op === "/") return {v: a.v / b.v, d: comb(a, 1 / b.v, b, -a.v / (b.v * b.v))};
            if (op === "^") return powD(a, b);
            return fail("Unknown operator " + op + ".");
          };
        }
        case "ufn": {
          if (fnDepth > 16) fail("Function " + e.name + "() recurses too deeply.");
          const def = funcs?.[e.name] || fail("Unknown function " + e.name + "().");
          const nextLocals = Object.create(null);
          def.args.forEach((aname, idx) => { nextLocals[aname] = build(e.args[idx], locals, fnDepth); });
          const parsedBody = def.parsed || parse(def.body, {funcs});
          if (parsedBody.vars?.length) fail("Function " + e.name + "() cannot reference V() or I() nodes.");
          return build(parsedBody.ast, nextLocals, fnDepth + 1);
        }
        case "fn": return fn(e.name, e.args.map(a => build(a, locals, fnDepth)));
      }
      return fail("Bad expression node.");
    }
    function fn(name, args) {
      const [f0, f1, f2] = args;
      if (UNARY[name]) { const g = UNARY[name]; return (x, env) => g(f0(x, env)); }
      switch (name) {
        case "min": return (x, env) => { const a = f0(x, env), b = f1(x, env); return a.v <= b.v ? a : b; };
        case "max": return (x, env) => { const a = f0(x, env), b = f1(x, env); return a.v >= b.v ? a : b; };
        case "pow": return (x, env) => powD(f0(x, env), f1(x, env));
        case "pwr": return (x, env) => { const a = f0(x, env), s = a.v < 0 ? -1 : 1, m = powD({v: Math.abs(a.v), d: scale(a, s)}, f1(x, env)); return {v: s * m.v, d: scale(m, s)}; };
        case "limit": return (x, env) => { const a = f0(x, env), lo = f1(x, env), hi = f2(x, env); return a.v < lo.v ? lo : a.v > hi.v ? hi : a; };
        case "if": return (x, env) => (f0(x, env).v ? f1(x, env) : f2(x, env));
        case "table": {
          const xs = args.slice(1).filter((_, i) => i % 2 === 0), ys = args.slice(1).filter((_, i) => i % 2 === 1);
          return (x, env) => {
            const a = f0(x, env), px = xs.map(g => g(x, env).v), py = ys.map(g => g(x, env).v), m = px.length;
            if (a.v <= px[0]) return C(py[0]);
            if (a.v >= px[m - 1]) return C(py[m - 1]);
            let k = 1; while (k < m - 1 && a.v > px[k]) k++;
            const s = (py[k] - py[k - 1]) / ((px[k] - px[k - 1]) || 1);
            return chain(a, py[k - 1] + s * (a.v - px[k - 1]), s);
          };
        }
        case "gauss": case "flat": case "aunif": case "agauss": {
          const s = rng ? (name === "gauss" || name === "agauss" ? rng.gaussian() : rng.next() * 2 - 1) : 0;
          if (name === "gauss" || name === "flat") return (x, env) => C(s * f0(x, env).v);
          if (name === "aunif") return (x, env) => C(f0(x, env).v + s * f1(x, env).v);
          return (x, env) => C(f0(x, env).v + s * (f1(x, env).v / (f2(x, env).v || 3)));
        }
        case "mc": case "unif": case "wc": {
          const frac = sampleFrac(options, name);
          return (x, env) => C(f0(x, env).v * (1 + frac * f1(x, env).v));
        }
      }
      return fail("Unknown function " + name + "().");
    }
    const f = build(parsed.ast);
    return (x, env = {}) => f(x, env);
  }

  // Evaluate a constant parameter/card expression (may reference .param, .func, temp, and MC functions).
  function evalParam(text, params = {}, options = {}) {
    const parsed = parse(unquote(text), {funcs: options?.funcs});
    if (parsed.vars.length) fail("Parameter expression cannot reference circuit V() or I() nodes.");
    return compile(parsed, params, options)([], {time: 0, temp: options?.temp ?? 27}).v;
  }

  const api = {parse, compile, evalParam, makeRng, sampleFrac, unquote, LIMITS};
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (typeof globalThis === "object" && globalThis) globalThis.WaffleSpiceExpr = api;
})();
