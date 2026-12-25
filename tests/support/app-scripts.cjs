"use strict";
// The app's classic scripts as the loader sees them, for the static checks over app/:
// tests/core/lazy-need-names.cjs (every name passed to WaffleLazy.need() loads) and
// tests/core/module-closure.cjs (every Waffle* global a file reads is loaded on every path to it).
// A small JavaScript scanner, when each token can run, the loader calls a file makes, the globals
// a file provides, and the page: index.html's scripts in order and the registry its inline
// scripts complete. Runs under Node and under JavaScriptCore.
const fs = require("node:fs");
const path = require("node:path");
const {inventoryFrom} = require("./app-source-paths.cjs");
const app = path.join(__dirname, "../../app");
const read = f => String(fs.readFileSync(path.join(app, f), "utf8"));
const LOADER = "lazy.js";
const INLINE = "index.html"; // index.html's inline scripts, as one eager script (appScripts().source)

// ---- A small JavaScript scanner -------------------------------------------------------------
// Tokens outside comments: "id", "num", "str" (a quoted string or a template literal without
// substitutions; v is its text), "tmpl" (a piece of a template literal with substitutions),
// "re" and "p" (punctuation).
const SPACE = /(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+/y;
const ID = /[A-Za-z_$\u00a0-\uffff][\w$\u00a0-\uffff]*/y;
const NUM = /(?:0[xXoObB][\da-fA-F_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?/y;
const REGEX = /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
const PUNCT = /\.\.\.|\?\.(?!\d)|=>|>>>=?|<<=|>>=|\*\*=?|[=!]==?|[<>+\-*/%&|^]=|&&=?|\|\|=?|\?\?=?|\+\+|--|<<|>>|[{}()[\];,<>+\-*/%&|^!~?:=.@#]/y;
const BEFORE_EXPRESSION = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
function scan(src) {
  const out = [], braces = []; // one entry per open "{" (false) or "${" (true)
  let i = 0, line = 1;
  const at = re => { re.lastIndex = i; const m = re.exec(src); return m && m[0]; };
  // A quoted string, scanned in a loop: a regex group per character overflows V8's stack
  // on a generated multi-megabyte string such as worker-source.js.
  const quoted = q => {
    for (let k = i + 1; k < src.length; k++) {
      const ch = src[k];
      if (ch === q) return src.slice(i, k + 1);
      if (ch === "\\") k++;
      else if (ch === "\n") return null;
    }
    return null;
  };
  const count = text => { for (let k = text.indexOf("\n"); k >= 0; k = text.indexOf("\n", k + 1)) line++; };
  const emit = (t, v, start, first) => out.push({t, v, i: start, line: first});
  const regexAllowed = () => {
    const p = out[out.length - 1];
    if (!p) return true;
    if (p.t === "id") return BEFORE_EXPRESSION.has(p.v);
    return p.t === "p" && p.v !== ")" && p.v !== "]" && p.v !== "}";
  };
  function template(start, fresh) { // i is just past the opening ` or the } that closes a ${
    const first = line;
    for (let k = i; k < src.length; k++) {
      const c = src[k];
      if (c === "\\") { if (src[k + 1] === "\n") line++; k++; continue; }
      if (c === "\n") line++;
      else if (c === "`") { emit(fresh ? "str" : "tmpl", src.slice(i, k), start, first); i = k + 1; return; }
      else if (c === "$" && src[k + 1] === "{") { emit("tmpl", null, start, first); braces.push(true); i = k + 2; return; }
    }
    i = src.length;
  }
  while (i < src.length) {
    let m = at(SPACE);
    if (m) { count(m); i += m.length; continue; }
    const c = src[i], start = i;
    if (c === "\"" || c === "'") {
      m = quoted(c) || c;
      emit("str", m.slice(1, -1), start, line); count(m); i += m.length;
    } else if (c === "`") { i++; template(start, true); }
    else if (c === "}" && braces[braces.length - 1] === true) { braces.pop(); i++; template(start, false); }
    else if ((m = at(ID))) { emit("id", m, start, line); i += m.length; }
    else if ((c >= "0" && c <= "9" || c === ".") && (m = at(NUM))) { emit("num", m, start, line); i += m.length; }
    else if (c === "/" && regexAllowed() && (m = at(REGEX))) { emit("re", m, start, line); i += m.length; }
    else {
      m = at(PUNCT) || c;
      if (m === "{") braces.push(false); else if (m === "}") braces.pop();
      emit("p", m, start, line); i += m.length;
    }
  }
  return out;
}

// Functions, and when each token can run. The rule is conservative: code counts as running while
// the file evaluates unless it sits in a function that only a later entry point can start.
// Microtasks drain before the next injected script runs (lazy.js adds scripts with async=false),
// so then() callbacks and code after an await count as evaluating too. A function is
//   - immediate: invoked where it stands: (function () {…})(), (() => …)(), (function f() {…}).call(this);
//   - a callback: passed to any call or constructor not in LATER (forEach, Array.from, sort, then,
//     new Promise, an event bus…), which may call it at once;
//   - later: passed to an event, timer, idle or observer API (LATER);
//   - named: a declaration, a function assigned to a name or property, an object-literal or class
//     method, or a class body (its constructor and field initializers, named by the class). It runs
//     while the file evaluates when evaluating code calls it: a binding by f(), f.call(), new C()
//     or by passing f to a call not in LATER; a property or method by x.f() (unless x is a
//     built-in such as Promise);
//   - anything else (returned or stored without a name): later.
const BLOCK_HEAD = new Set(["if", "for", "while", "switch", "catch", "with", "await"]);
const NOT_CALLEE = new Set([...BEFORE_EXPRESSION, ...BLOCK_HEAD, "function"]);
const LATER = new Set(["addEventListener", "setTimeout", "setInterval", "requestAnimationFrame", "requestIdleCallback", "idle",
  "MutationObserver", "ResizeObserver", "IntersectionObserver", "PerformanceObserver"]);
// Built-in objects: Promise.resolve() never calls the file's own resolve().
const BUILTIN = new Set(["Promise", "Object", "Array", "Math", "JSON", "Reflect", "Number", "String", "Symbol", "Date", "Intl",
  "BigInt", "Atomics", "Error", "URL", "console", "crypto", "performance"]);
function structure(tok) {
  const n = tok.length, P = (k, v) => tok[k]?.t === "p" && tok[k].v === v, I = (k, v) => tok[k]?.t === "id" && (v == null || tok[k].v === v);
  // match: the other bracket of a pair; up: the innermost open bracket around a token.
  const match = new Int32Array(n).fill(-1), up = new Int32Array(n).fill(-1), open = [];
  for (let k = 0; k < n; k++) {
    up[k] = open.length ? open[open.length - 1] : -1;
    if (tok[k].t !== "p") continue;
    const v = tok[k].v;
    if (v === "(" || v === "[" || v === "{") open.push(k);
    else if (v === ")" || v === "]" || v === "}") { const o = open.pop(); if (o != null) { match[o] = k; match[k] = o; up[k] = up[o]; } }
  }
  const ends = t => t.t === "str" || t.t === "num" || t.t === "re" || t.t === "tmpl" || t.t === "id" && !BEFORE_EXPRESSION.has(t.v) || t.t === "p" && (t.v === ")" || t.v === "]" || t.v === "}");
  const continues = t => t.t === "tmpl" || t.t === "id" && (t.v === "in" || t.v === "instanceof") || t.t === "p" && !["{", "!", "~", "++", "--", "@", "#"].includes(t.v);
  function exprEnd(j0) { // the last token of the expression starting at j0: to the , ; or closing bracket around it
    for (let j = j0; j < n; j++) {
      const t = tok[j];
      if (j > j0 && t.line > tok[j - 1].line && ends(tok[j - 1]) && !continues(t)) return j - 1;
      if (t.t !== "p") continue;
      if (t.v === "(" || t.v === "[" || t.v === "{") { if (match[j] < 0) return n - 1; j = match[j]; }
      else if (t.v === ")" || t.v === "]" || t.v === "}" || t.v === "," || t.v === ";") return j - 1;
    }
    return n - 1;
  }
  const fns = [];
  for (let k = 0; k < n; k++) {
    if (P(k, "=>")) {
      const s = P(k - 1, ")") && match[k - 1] >= 0 ? match[k - 1] : k - 1;
      fns.push({s: I(s - 1, "async") ? s - 1 : s, e: P(k + 1, "{") && match[k + 1] > 0 ? match[k + 1] : exprEnd(k + 1), names: []});
    } else if (P(k, "{") && match[k] > 0) {
      if (P(k - 1, ")") && match[k - 1] >= 0) {
        const h0 = match[k - 1] - 1;
        if (!I(h0) || BLOCK_HEAD.has(tok[h0].v)) continue;
        // function name(, function* name(, async function (, and methods: async *name(, get name(
        let h = h0;
        while (I(h - 1) && ["function", "async", "get", "set", "static"].includes(tok[h - 1].v) || P(h - 1, "*")) h--;
        fns.push({s: h, e: match[k], names: tok[h0].v === "function" ? [] : [(I(h0 - 1, "function") ? "" : ".") + tok[h0].v]});
      } else {
        // A class body, named by its class: new C() runs its constructor and field initializers.
        for (let h = k - 1; h >= 0 && h > k - 8 && (I(h) || P(h, ".")); h--) if (I(h, "class")) {
          fns.push({s: h, e: match[k], names: I(h + 1) && tok[h + 1].v !== "extends" ? [tok[h + 1].v] : [], cls: true});
          break;
        }
      }
    }
  }
  // An argument of a call or constructor (not a parameter list): the call's "(", or -1.
  const argument = k => {
    const o = up[k];
    if (o < 0 || !P(o, "(") || !(P(k - 1, "(") || P(k - 1, ","))) return -1;
    if (!(I(o - 1) && !NOT_CALLEE.has(tok[o - 1].v) || P(o - 1, ")") || P(o - 1, "]") || P(o - 1, "?."))) return -1;
    return P(match[o] + 1, "{") || P(match[o] + 1, "=>") ? -1 : o;
  };
  const later = o => LATER.has(I(o - 1) ? tok[o - 1].v : P(o - 1, "?.") && I(o - 2) ? tok[o - 2].v : "");
  for (const f of fns) {
    const a = f.e + 1, call = j => P(j, "(") || P(j, ".") && (I(j + 1, "call") || I(j + 1, "apply")) && P(j + 2, "(");
    const expression = f.s > 0 && !P(f.s - 1, ";") && !P(f.s - 1, "{") && !P(f.s - 1, "}");
    // The names it is called by: its own, and the variable, property or key it is assigned to.
    const j = I(f.s, "async") ? f.s + 1 : f.s;
    if (I(j, "function") && I(P(j + 1, "*") ? j + 2 : j + 1)) f.names.push(tok[P(j + 1, "*") ? j + 2 : j + 1].v);
    if ((P(f.s - 1, "=") || P(f.s - 1, "??=") || P(f.s - 1, "||=")) && I(f.s - 2)) f.names.push((P(f.s - 3, ".") || P(f.s - 3, "?.") ? "." : "") + tok[f.s - 2].v);
    if (P(f.s - 1, ":") && (I(f.s - 2) || tok[f.s - 2]?.t === "str") && (P(f.s - 3, "{") || P(f.s - 3, ","))) f.names.push("." + tok[f.s - 2].v);
    const o = argument(f.s);
    f.kind = f.cls ? "named" : expression && call(a) || P(a, ")") && match[a] === f.s - 1 && call(a + 1) ? "immediate"
      : o >= 0 ? (later(o) ? "later" : "callback") : f.names.length ? "named" : "later";
    f.active = false; f.at = Infinity;
  }
  // The innermost function of every token; an inner function starts later or ends sooner.
  fns.sort((a, b) => a.s - b.s || b.e - a.e);
  const owner = new Int32Array(n).fill(-1);
  fns.forEach((f, x) => { f.parent = owner[f.s]; for (let k = f.s; k <= f.e; k++) owner[k] = x; });
  // new C() runs C's constructor.
  for (const f of fns) if (f.names.includes(".constructor") && fns[f.parent]?.cls) f.names.push(...fns[f.parent].names);
  // Whether token k can run while the file evaluates, and the earliest token of the file's own
  // flow at which it can (k itself, or where a named function around it is first called).
  const evaluating = k => { for (let x = owner[k]; x >= 0; x = fns[x].parent) { const f = fns[x]; if (f.kind === "named") return f.active; if (f.kind === "later") return false; } return true; };
  const when = k => { for (let x = owner[k]; x >= 0; x = fns[x].parent) { const f = fns[x]; if (f.kind === "named") return f.at; if (f.kind === "later") return Infinity; } return k; };
  // Whether token k runs in the file's own flow, in order: at top level or in immediate functions.
  const inFlow = k => { for (let x = owner[k]; x >= 0; x = fns[x].parent) if (fns[x].kind !== "immediate") return false; return true; };
  // The places that call a named function. A binding (f) is called by f(), f?.(), f.call(),
  // f.apply(), new f() or by passing f to a call not in LATER; a property (".f") by x.f(),
  // x?.f(), x.f.call() or x.f.apply().
  const named = new Map();
  for (const f of fns) if (f.kind === "named") for (const v of f.names) named.set(v, [...named.get(v) || [], f]);
  const sites = [];
  for (let k = 0; k < n; k++) {
    if (!I(k)) continue;
    const member = P(k - 1, ".") || P(k - 1, "?."), list = named.get((member ? "." : "") + tok[k].v);
    if (!list || member && I(k - 2) && BUILTIN.has(tok[k - 2].v)) continue;
    const c = P(k + 1, "?.") ? k + 2 : k + 1;
    const called = P(c, "(") && !I(k - 1, "function") && !(match[c] > c && P(match[c] + 1, "{")) ||
      (P(k + 1, ".") || P(k + 1, "?.")) && (I(k + 2, "call") || I(k + 2, "apply")) && P(k + 3, "(") || !member && I(k - 1, "new");
    const o = called || member || !(P(k + 1, ")") || P(k + 1, ",")) ? -1 : argument(k);
    if (called || o >= 0 && !later(o)) sites.push([k, list]);
  }
  for (let changed = sites.length > 0; changed;) {
    changed = false;
    for (const [k, list] of sites) {
      if (!evaluating(k)) continue;
      const w = when(k);
      for (const f of list) if (!f.active || w < f.at) { f.active = changed = true; f.at = Math.min(f.at, w); }
    }
  }
  // Whether the statement starting at token s always runs once the code around it does, up to the
  // bracket stop: it starts a statement, and no block around it belongs to if, else, a loop,
  // switch or catch. if (G.WaffleLazy?.register) {…} does not count: without the loader no
  // need() call runs either.
  const loaderTest = (a, b) => /^(?:[A-Za-z_$][\w$]*(?:\?\.|\.))?WaffleLazy(?:(?:\?\.|\.)(?:register|need))?$/.test(tok.slice(a + 1, b).map(t => t.v).join(""));
  const conditional = o => {
    if (I(o - 1, "else")) return true;
    if (!P(o - 1, ")") || match[o - 1] < 0 || !I(match[o - 1] - 1) || !BLOCK_HEAD.has(tok[match[o - 1] - 1].v)) return false;
    return !(I(match[o - 1] - 1, "if") && loaderTest(match[o - 1], o - 1));
  };
  const unconditional = (s, stop) => {
    if (s > 0 && !P(s - 1, ";") && !P(s - 1, "{") && !P(s - 1, "}")) return false;
    for (let o = up[s]; o > stop; o = up[o]) if (P(o, "{") && conditional(o)) return false;
    return true;
  };
  return {match, up, fns, owner, evaluating, when, inFlow, unconditional, exprEnd, P, I};
}

// ---- The calls -------------------------------------------------------------------------------
const METHODS = new Set(["need", "appendOnLoad", "prefetch"]);
// Local names bound to the loader's methods: lazy.js's own functions, destructured or copied
// methods, and wrappers (a function whose first parameter reaches the loader's need()). Name -> method.
function loaderBindings(tok, S, file) {
  const {match, fns, P, I} = S, out = new Map(file === LOADER ? [...METHODS].map(m => [m, m]) : []);
  const lazy = new Set(["WaffleLazy"]);
  // The start of a receiver chain such as G.WaffleLazy or globalThis?.WaffleLazy that ends at k.
  const chainStart = k => { while ((P(k - 1, ".") || P(k - 1, "?.")) && I(k - 2)) k -= 2; return k; };
  const free = k => !P(k, ".") && !P(k, "?.") && !P(k, "(") && !P(k, "[");
  for (let k = 0; k < tok.length; k++) if (I(k, "WaffleLazy") && free(k + 1)) { const s = chainStart(k); if (P(s - 1, "=") && I(s - 2)) lazy.add(tok[s - 2].v); }
  // The argument range [from, to) of a call to the loader's need() at k, or null.
  const needArgs = k => {
    if (!I(k, "need") || !(P(k - 1, ".") || P(k - 1, "?.")) || !I(k - 2) || !lazy.has(tok[k - 2].v)) return null;
    const o = P(k + 1, "?.") ? k + 2 : k + 1;
    return P(o, "(") && match[o] > o ? [o + 1, match[o]] : null;
  };
  // A wrapper passes its first parameter, or a local set from it, to the loader's need(). A key
  // into a table (FEATURES[feature]) is not a module name, so computed member accesses do not count.
  const wrapper = f => {
    let j = f.s;
    while (I(j) && ["function", "async", "get", "set", "static"].includes(tok[j].v) || P(j, "*")) j++;
    if (I(j) && !P(j + 1, "=>")) j++; // the function's name
    if (P(j, "(")) j++;
    if (!I(j)) return false;
    const tainted = new Set([tok[j].v]);
    const reads = (from, to) => {
      for (let x = from; x < to; x++) {
        if (P(x, "[") && match[x] > x && (I(x - 1) && !BEFORE_EXPRESSION.has(tok[x - 1].v) || P(x - 1, ")") || P(x - 1, "]") || P(x - 1, "?."))) x = match[x];
        else if (I(x) && tainted.has(tok[x].v)) return true;
      }
      return false;
    };
    for (let k = j + 1; k <= f.e; k++) {
      const args = needArgs(k);
      if (args && reads(...args)) return true;
      if (I(k) && P(k + 1, "=")) { // const miss = [].concat(names).filter(…)
        let e = k + 2;
        while (e <= f.e && !P(e, ";") && !P(e, ",") && !P(e, ")") && !P(e, "]") && !P(e, "}")) e = match[e] > e ? match[e] + 1 : e + 1;
        if (reads(k + 2, e)) tainted.add(tok[k].v);
      }
    }
    return false;
  };
  const fnAt = new Map(fns.map(f => [f.s, f]));
  for (let k = 0; k < tok.length; k++) {
    // const need = <wrapper>, or function need(…) {<wrapper body>}
    let f = null;
    if (I(k) && P(k + 1, "=") && (I(k - 1, "const") || I(k - 1, "let") || I(k - 1, "var") || P(k - 1, ","))) f = fnAt.get(k + 2);
    else if (I(k - 1, "function") && I(k)) f = fnAt.get(k - 1) || fnAt.get(k - 2);
    if (f && !f.cls) { if (wrapper(f)) out.set(tok[k].v, "need"); continue; }
    // const load = L.need (or L.need.bind(L))
    if (I(k) && P(k + 1, "=") && I(k + 2) && lazy.has(tok[k + 2].v) && (P(k + 3, ".") || P(k + 3, "?.")) && I(k + 4) && METHODS.has(tok[k + 4].v) && !P(k + 5, "(")) out.set(tok[k].v, tok[k + 4].v);
    // const {need, prefetch: warm} = G.WaffleLazy
    if (P(k, "{") && match[k] > k && P(match[k] + 1, "=")) {
      let e = match[k] + 2; while ((P(e + 1, ".") || P(e + 1, "?.")) && I(e + 2)) e += 2;
      if (!I(e) || !lazy.has(tok[e].v) || !free(e + 1)) continue;
      for (let j = k + 1; j < match[k]; j++) if (I(j) && METHODS.has(tok[j].v) && (P(j - 1, "{") || P(j - 1, ","))) out.set(P(j + 1, ":") && I(j + 2) ? tok[j + 2].v : tok[j].v, tok[j].v);
    }
  }
  return out;
}
// The literal names the first argument of the call whose "(" is at token o can pass: strings that
// are the argument or an array element, or a branch of ?:, || or ?? there, with arrays and
// parentheses nested in it: "A", ["A", c ? 'B' : `C`, ...(d ? ["D"] : [])]. Strings passed to
// another call, used as an object key or combined into a longer string do not count.
const NAME_BEFORE = new Set(["(", "[", ",", "?", ":", "...", "||", "??", "&&"]), NAME_AFTER = new Set([")", "]", ",", ":", "||", "??"]);
function literalNames(tok, S, o) {
  const {match, P, I} = S, out = [];
  for (let j = o + 1, depth = 0; j < match[o]; j++) {
    const t = tok[j];
    if (t.t === "p" && (t.v === "(" || t.v === "[" || t.v === "{") && match[j] > j) {
      // Skip calls, member accesses and object literals; look inside groups and arrays.
      if (t.v === "{" || I(j - 1) && !BEFORE_EXPRESSION.has(tok[j - 1].v) || P(j - 1, ")") || P(j - 1, "]") || P(j - 1, "?.")) j = match[j];
      else depth++;
      continue;
    }
    if (P(j, ")") || P(j, "]")) depth--;
    else if (P(j, ",") && !depth) break; // the end of the first argument
    else if (t.t === "str" && tok[j - 1].t === "p" && NAME_BEFORE.has(tok[j - 1].v) && tok[j + 1]?.t === "p" && NAME_AFTER.has(tok[j + 1].v)) out.push(t.v);
  }
  return out;
}

// ---- The providers ---------------------------------------------------------------------------
const REGISTERS = /\bregister\??\.?\(\s*["'`]([A-Za-z_$][\w$]*)["'`]\s*,\s*\{\s*scripts\s*:/g;
const defineRe = source => {
  // globalThis.X = …, or the same through a local alias (const G = globalThis).
  const aliases = [...source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*globalThis\s*[,;]/g)].map(m => m[1].replace(/[$]/g, "\\$&"));
  const receiver = ["globalThis", "window", "self", ...aliases].join("|");
  return new RegExp("\\b(?:" + receiver + ")\\.([A-Za-z_$][\\w$]*)\\s*(?:=(?!=)|\\?\\?=|\\|\\|=)", "g");
};
// A classic script's top-level function or var declaration defines a global too (a minified vendor
// script declares its global after a semicolon: …}();var CFB=…).
const DECLARES = /(?:^|;)(?:async\s+)?(?:function\s*\*?|var)\s*([A-Za-z_$][\w$]*)/gm;
const names = (source, patterns) => { const out = new Set(); for (const re of patterns) for (const m of source.matchAll(re)) out.add(m[1]); return out; };
// The globals a file assigns or declares anywhere, by regular expression.
const defines = source => names(source, [defineRe(source), DECLARES]);
// The names a file registers, assigns or declares anywhere (enough for later need() calls).
const provided = source => names(source, [REGISTERS, defineRe(source), DECLARES]);

// ---- The page --------------------------------------------------------------------------------
// The loader with every module index.html registers, the page's scripts in order (comments become
// blank lines so line numbers hold), and every app script with what it provides. Built once.
let model = null;
function appScripts() {
  if (model) return model;
  require("../../app/lazy.js");
  const L = globalThis.WaffleLazy;
  const BUILT_IN = new Set(L.modules());
  const html = read("index.html").replace(/<!--[\s\S]*?-->/g, c => c.replace(/[^\n]/g, " "));
  const page = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map(m => {
    const src = /\bsrc="([^"]+)"/.exec(m[1]);
    return src ? {file: src[1]} : {file: "index.html", body: m[2], line0: html.slice(0, m.index + m[0].indexOf(">") + 1).split("\n").length - 1};
  });
  const pageIndex = new Map(page.map((e, x) => [e.file, x]).filter(([f]) => f !== "index.html"));
  // Run the inline scripts against an inert document so their registrations are real, noting
  // where on the page each module is registered.
  const inert = new Proxy(function () {}, {get: () => inert, apply: () => undefined});
  const pageRegistered = new Map([...BUILT_IN].map(n => [n, pageIndex.get(LOADER)]));
  page.forEach((e, x) => {
    if (e.body == null) return;
    Function("document", "localStorage", "setTimeout", e.body)(inert, inert, () => 0);
    for (const n of L.modules()) if (!pageRegistered.has(n)) pageRegistered.set(n, x);
  });
  const registered = name => { try { L.files([name]); return true; } catch { return false; } };
  const files = [...inventoryFrom().values()].filter(f => /\.js$/.test(f) && !f.startsWith("vendor/")).sort();
  // index.html's inline scripts as one script (INLINE): everything else blanked, so line numbers hold.
  let inline = html.replace(/[^\n]/g, " ");
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    if (/\bsrc=/.test(m[1])) continue;
    const at = m.index + m[0].indexOf(">") + 1;
    inline = inline.slice(0, at) + m[2] + inline.slice(at + m[2].length);
  }
  const cache = new Map([[INLINE, inline]]), source = f => { if (!cache.has(f)) cache.set(f, read(f)); return cache.get(f); };
  const memo = fn => { const m = new Map(); return f => { if (!m.has(f)) m.set(f, fn(f)); return m.get(f); }; };
  const providedBy = memo(f => provided(source(f))), definedBy = memo(f => defines(source(f)));
  model = {L, BUILT_IN, html, page, pageIndex, pageRegistered, registered, files, source, providedBy, definedBy, memo};
  return model;
}

// ---- Waffle* globals an app script reads ------------------------------------------------------
const GLOBAL = /^(?:Waffle[A-Z0-9][\w$]*|CFB)$/;
const DECLARE = new Set(["const", "let", "var", "function", "class"]);
const ASSIGN = new Set(["=", "??=", "||=", "&&="]);

// The reads of Waffle* globals in one script, for tests/core/module-closure.cjs and
// tests/core/silent-fallbacks.cjs. loads(names).has(global): whether loading those module names
// provides the global. readsOf() also returns the tokens, the structure and test(start, end) (whether
// the expression from token start to end is only tested), with each read's token index k (the
// global) and start (its receiver, or k).
function readsOf(src, file, loads) {
  const tok = scan(src), S = structure(tok), {P, I, match} = S;
  const receivers = new Set(["globalThis", "window", "self"]);
  for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:globalThis|window|self)\s*[,;\n]/g)) receivers.add(m[1]);
  const root = /^\s*(?:"use strict";\s*)?(?:\/\/[^\n]*\n\s*)*\(function\s*\(([A-Za-z_$][\w$]*)\)/.exec(src);
  if (root && /\}\)\((?:globalThis|this)\);?\s*$/.test(src)) receivers.add(root[1]);
  // Names the file declares, and destructuring from a receiver: const {WaffleA, WaffleB: b} = G.
  const local = new Set(), destructured = new Set();
  for (let k = 1; k < tok.length; k++) if (I(k) && GLOBAL.test(tok[k].v) && I(k - 1) && DECLARE.has(tok[k - 1].v)) local.add(tok[k].v);
  for (let k = 0; k < tok.length; k++) {
    const e = match[k];
    if (!P(k, "{") || !(e > k) || !P(e + 1, "=") || !I(e + 2) || !receivers.has(tok[e + 2].v) || P(e + 3, ".") || P(e + 3, "?.")) continue;
    for (let j = k + 1; j < e; j++) if (I(j) && GLOBAL.test(tok[j].v) && (P(j - 1, "{") || P(j - 1, ","))) {
      destructured.add(j);
      if (!P(j + 1, ":")) local.add(tok[j].v);
    }
  }
  // Loader calls that wait for their modules: need() and appendOnLoad(), not prefetch().
  const bound = loaderBindings(tok, S, file), calls = [];
  for (let k = 0; k < tok.length; k++) {
    if (!I(k)) continue;
    const method = P(k - 1, ".") || P(k - 1, "?.") ? METHODS.has(tok[k].v) && tok[k].v : !I(k - 1, "function") && bound.get(tok[k].v);
    const p = P(k + 1, "?.") ? k + 2 : k + 1;
    if (method && method !== "prefetch" && P(p, "(")) calls.push({k, names: literalNames(tok, S, p)});
  }
  const out = [];
  for (let k = 0; k < tok.length; k++) {
    if (!I(k) || !GLOBAL.test(tok[k].v)) continue;
    let start = k;
    if (P(k - 1, ".") || P(k - 1, "?.")) {
      if (!I(k - 2) || !receivers.has(tok[k - 2].v) || P(k - 3, ".") || P(k - 3, "?.")) continue;
      start = k - 2;
      if (tok[k + 1]?.t === "p" && ASSIGN.has(tok[k + 1].v) || I(start - 1, "delete")) continue; // a definition
    } else if (!destructured.has(k)) {
      if (local.has(tok[k].v) || I(k - 1) && DECLARE.has(tok[k - 1].v) || P(k + 1, "=")) continue;
      if (P(k + 1, ":") && (P(k - 1, "{") || P(k - 1, ","))) continue; // an object key
    }
    out.push({name: tok[k].v, k, start, line: tok[k].line});
  }
  // How each read is used.
  // const {WaffleX: {f}} = G destructures the global itself, which throws when it is missing.
  const deref = j => P(j + 1, ".") || P(j + 1, "(") || P(j + 1, "[") || destructured.has(j) && P(j + 1, ":") && (P(j + 2, "{") || P(j + 2, "["));
  const test = (start, end) => P(end + 1, "?.") || !deref(end) && (I(start - 1, "typeof") || P(start - 1, "!") ||
    P(start - 1, "&&") || P(start - 1, "||") || tok[end + 1]?.t === "p" && ["&&", "||", "??", "?"].includes(tok[end + 1].v) ||
    P(end + 1, ")") && match[end + 1] === start - 1 && I(start - 2) && ["if", "while"].includes(tok[start - 2].v));
  // Whether token j runs inside function x (-1: the file); flow: without entering a function declaration,
  // expression or method, which can run at another time. A test or a load before a callback or a
  // local arrow function (const run = () => …) covers it; one before a declaration does not.
  const apart = y => S.fns[y].kind === "named" && (I(S.fns[y].s, "function") || I(S.fns[y].s, "async") || S.fns[y].cls || S.fns[y].names.some(n => n[0] === "."));
  const within = (j, x, flow) => {
    for (let y = S.owner[j]; ; y = S.fns[y].parent) { if (y === x) return true; if (y < 0 || flow && apart(y)) return false; }
  };
  // Whether a loader call earlier on the path to token k loads the global: in the same or an enclosing
  // function, or in every caller of the local function around k (function rows() { G.WaffleX.f(); } and
  // async function run() { await need("WaffleX"); rows(); }), followed two helpers deep.
  const loaders = name => calls.filter(c => loads(c.names).has(name));
  const loadedAt = (k, list, depth) => list.some(c => c.k < k && within(k, S.owner[c.k], true)) || depth < 2 && calledAfter(k, list, depth + 1);
  const calledAfter = (k, list, depth) => {
    let x = S.owner[k];
    while (x >= 0 && S.fns[x].kind !== "named") { if (S.fns[x].kind === "later") return false; x = S.fns[x].parent; }
    const f = S.fns[x];
    if (!f || f.cls || !f.names.length || f.names.some(n => n[0] === ".")) return false;
    const sites = [];
    for (let j = 0; j < tok.length; j++) {
      if (!I(j) || !f.names.includes(tok[j].v) || P(j - 1, ".") || P(j - 1, "?.") || j >= f.s && j <= f.e) continue;
      if (I(j - 1) && DECLARE.has(tok[j - 1].v) && P(j + 1, "=")) continue; // const rows = …
      if (!P(j + 1, "(")) return false; // passed on or stored: it can run at any time
      sites.push(j);
    }
    return sites.length > 0 && sites.every(j => loadedAt(j, list, depth));
  };
  // if (!G.WaffleX && typeof require === "function") require("./x.js") loads the file for Node: in a page
  // the global can still be missing after it, so it guards no later read.
  const forNode = r => { for (let j = r.start; j < tok.length && tok[j].line === r.line; j++) if (I(j, "require")) return true; return false; };
  const tests = new Map();
  for (const r of out) {
    r.test = test(r.start, r.k); r.forNode = r.test && forNode(r);
    if (r.test && !r.forNode) tests.set(r.name, [...tests.get(r.name) || [], r.k]);
  }
  for (const r of out) {
    const list = loaders(r.name);
    r.loaded = list.length > 0 && loadedAt(r.k, list, 0);
    const guarded = r.test || (tests.get(r.name) || []).some(j => j < r.k && within(r.k, S.owner[j], true));
    r.use = guarded ? "guarded" : deref(r.k) ? "deref" : "other";
    // const A = G.X; … A.f(): the read throws where the local is first dereferenced without a test.
    if (r.use === "other" && P(r.start - 1, "=") && I(r.start - 2) && (P(r.k + 1, ",") || P(r.k + 1, ";") || tok[r.k + 1]?.line > r.line)) {
      const v = tok[r.start - 2].v, end = S.owner[r.k] >= 0 ? S.fns[S.owner[r.k]].e : tok.length - 1;
      for (let j = r.k + 1; j <= end; j++) {
        if (!I(j, v) || P(j - 1, ".") || P(j - 1, "?.")) continue;
        if (test(j, j)) break;
        if (deref(j)) { r.use = "deref"; break; }
      }
    }
  }
  return {tok, S, test, list: out};
}
const reads = (src, file, loads) => readsOf(src, file, loads).list.map(({name, line, use, loaded}) => ({name, line, use, loaded}));


// ---- What a module exports, and calls of members it does not --------------------------------------
// The keys of the object a Waffle* global is assigned, where its definition reads plainly:
// globalThis.WaffleX = {…}, = Object.freeze({…}), or = (() => {… return {…};})() (every top-level return
// of that function), plus every WaffleX.key = … in any app script. null when any part does not read
// plainly (a spread or computed key, a returned variable, Object.assign onto it), so the rule is silent.
const INHERITED = new Set(Object.getOwnPropertyNames(Object.prototype));
function objectKeys(tok, S, o) {
  const {match, P, I} = S, keys = new Set(), e = match[o];
  if (!(e > o)) return null;
  for (let j = o + 1; j < e; j++) {
    if (P(j, "...") || P(j, "[")) return null;
    let k = P(j, "*") ? j + 1 : j;
    if (I(k) && ["async", "get", "set"].includes(tok[k].v) && (I(k + 1) || tok[k + 1]?.t === "str" || P(k + 1, "*"))) k += P(k + 1, "*") ? 2 : 1;
    if (!(I(k) || tok[k].t === "str" || tok[k].t === "num")) return null;
    keys.add(tok[k].v);
    while (j < e && !P(j, ",")) j = match[j] > j ? match[j] + 1 : j + 1;
  }
  return keys;
}
// The keys one script's definitions of name give it, or null.
function definitionKeys({tok, S}, name) {
  const {P, I, fns, owner} = S, keys = new Set();
  let seen = 0;
  for (let k = 2; k < tok.length; k++) {
    if (!I(k, name) || !P(k - 1, ".") || !I(k - 2) || !P(k + 1, "=") || P(k - 3, ".") || P(k - 3, "?.")) continue;
    seen++;
    const e0 = k + 2, freeze = j => I(j, "Object") && P(j + 1, ".") && (I(j + 2, "freeze") || I(j + 2, "seal")) && P(j + 3, "(") && P(j + 4, "{");
    let found = P(e0, "{") ? objectKeys(tok, S, e0) : freeze(e0) ? objectKeys(tok, S, e0 + 4) : null;
    const x = P(e0, "(") ? fns.findIndex(f => f.s === e0 + 1) : -1;
    if (x >= 0) {
      found = new Set();
      let returns = 0;
      for (let j = fns[x].s; j <= fns[x].e && found; j++) {
        if (!I(j, "return") || owner[j] !== x) continue;
        returns++;
        const got = P(j + 1, "{") ? objectKeys(tok, S, j + 1) : freeze(j + 1) ? objectKeys(tok, S, j + 5) : null;
        if (got) for (const key of got) found.add(key); else found = null;
      }
      if (!returns) found = null;
    }
    if (!found) return null;
    for (const key of found) keys.add(key);
  }
  return seen ? keys : null;
}

// What each script can count on: the eager page scripts' globals (EAGER), the modules whose closure
// lists a lazy file (modulesOf), what loading module names provides (loads), and every defined global;
// and each app file's reads, parsed once for both checks (readsIn).
let closureModel;
function closure() {
  if (closureModel) return closureModel;
  const {L, page, registered, files, source, definedBy, memo} = appScripts();
  // App scripts register more modules when they run (made here, not in appScripts(), whose registry is the
  // page's own for tests/core/lazy-need-names.cjs): L.register("WafflePaletteView", {scripts: […], deps: […]}).
  // Each literal registration outside a comment is made here too; one whose object is not a literal is left out.
  const later = new Map(), specs = new Map(); // module -> the files that register it, and its registration
  for (const f of files) for (const m of source(f).matchAll(REGISTERS)) {
    const text = source(f), open = m.index + m[0].lastIndexOf("{");
    if (/\/\/|^\s*\*/.test(text.slice(text.lastIndexOf("\n", m.index) + 1, m.index))) continue;
    if (later.has(m[1])) { later.get(m[1]).push(f); continue; }
    if (registered(m[1])) continue;
    let end = open;
    for (let depth = 0, quote = null; end < text.length; end++) {
      const c = text[end];
      if (quote) { if (c === "\\") end++; else if (c === quote) quote = null; }
      else if (c === "\"" || c === "'" || c === "`") quote = c;
      else if (c === "{" || c === "[") depth++;
      else if ((c === "}" || c === "]") && --depth === 0) break;
    }
    let spec = null;
    try { spec = Function("return (" + text.slice(open, end + 1) + ")")(); } catch { /* silent: probe */ }
    if (Array.isArray(spec?.scripts) && spec.scripts.every(s => typeof s === "string")) { L.register(m[1], spec); later.set(m[1], [f]); specs.set(m[1], spec); }
  }
  // Such a module loads after the file that registers it has run. When one lazy file in one module
  // registers it, that module joins its deps.
  const eagerFile = new Set(page.filter(e => e.body == null).map(e => e.file));
  for (const [name, by] of later) {
    if (by.length !== 1 || eagerFile.has(by[0])) continue;
    const home = L.modules().filter(m => !later.has(m) && L.files([m]).includes(by[0]));
    if (home.length === 1) L.register(name, {...specs.get(name), deps: [...specs.get(name).deps || [], home[0]]});
  }
  // editor-command-host.js (WaffleButterEditor) registers each Butter feature's editor handler from the
  // generated catalogue and loads it after the feature's editor modules.
  const HOST = "shell/commands-keymap/editor-command-host.js", catalogue = source("shell/commands-keymap/command-catalog.js");
  for (const [feature, d] of Object.entries(JSON.parse(catalogue.slice(catalogue.indexOf("{"), catalogue.lastIndexOf("}") + 1)))) {
    if (!d.editorHandler) continue;
    L.register("WaffleButterFeature_" + feature, {scripts: [d.editorHandler], deps: ["WaffleButterEditor", ...(d.modules?.editor || []).filter(registered)]});
    later.set("WaffleButterFeature_" + feature, [HOST]);
  }
  const eager = page.filter(e => e.body == null).map(e => e.file);
  const EAGER = new Set([...eager.flatMap(f => [...definedBy(f)]), ...page.filter(e => e.body != null).flatMap(e => [...defines(e.body)])]);
  // Lazy file -> the modules whose closure lists it.
  const modulesOf = new Map();
  for (const n of L.modules()) for (const f of L.files([n])) modulesOf.set(f, [...modulesOf.get(f) || [], n]);
  // What loading module names provides: the globals its files define, and every registered name (or
  // alias) whose own files are all among them.
  const loading = memo(key => {
    const fileSet = new Set(key ? L.files(key.split(",")) : []), seen = new Map();
    return {has(name) {
      if (!seen.has(name)) seen.set(name, [...fileSet].some(f => definedBy(f).has(name)) || registered(name) && L.files([name]).every(f => fileSet.has(f)));
      return seen.get(name);
    }};
  });
  const loads = names => loading(names.filter(registered).join(","));
  const defined = new Set(files.flatMap(f => [...definedBy(f)]));
  const readsIn = memo(f => readsOf(source(f), f, loads));
  // exportsOf(global): its keys, or null (definitionKeys). memberCalls(file): the calls of a member a
  // module does not export: WaffleX.f(), through const A = G.WaffleX, and through a local function's
  // first parameter when it is called with the global (set(WaffleX)) or given the module a need()
  // resolves to (need("WaffleX").then(set), .then(P => …)).
  const scripts = [...files, INLINE], assigned = new Map(), opaque = new Set(), definers = new Map();
  for (const f of scripts) {
    const src = source(f);
    if (!/Waffle/.test(src)) continue;
    for (const m of src.matchAll(/\b(Waffle[A-Z0-9][\w$]*)\s*\.\s*([A-Za-z_$][\w$]*)\s*(?:=(?!=)|\?\?=|\|\|=)/g))
      assigned.set(m[1], (assigned.get(m[1]) || new Set()).add(m[2]));
    for (const m of src.matchAll(/\bObject\.(?:assign|defineProperty|defineProperties|setPrototypeOf)\(\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?(Waffle[A-Z0-9][\w$]*)\s*,/g)) opaque.add(m[1]);
    // The same through a local alias: const PDF = globalThis.WafflePDF; Object.assign(PDF, {…}).
    for (const a of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?(Waffle[A-Z0-9][\w$]*)\s*[;,\n]/g))
      if (new RegExp("\\bObject\\.(?:assign|defineProperty|defineProperties|setPrototypeOf)\\(\\s*" + a[1].replace(/\$/g, "\\$") + "\\s*,").test(src)) opaque.add(a[2]);
    for (const name of definedBy(f)) if (/^Waffle[A-Z0-9]/.test(name)) definers.set(name, [...definers.get(name) || [], f]);
  }
  const exportsOf = memo(name => {
    if (opaque.has(name) || !definers.has(name)) return null;
    const keys = new Set(assigned.get(name) || []);
    for (const f of definers.get(name)) {
      const got = definitionKeys(readsIn(f), name);
      if (!got) return null;
      for (const key of got) keys.add(key);
    }
    return keys;
  });
  const memberCalls = memo(f => {
    const {tok, S, list} = readsIn(f), {P, I, match, fns} = S, out = new Map();
    const called = k => P(k + 1, "(") || P(k + 1, "?.") && P(k + 2, "(");
    const check = (name, k) => {
      const keys = exportsOf(name), member = tok[k].v;
      if (keys && !keys.has(member) && !INHERITED.has(member)) out.set(k, {name, member, line: tok[k].line});
    };
    const memberAt = j => (P(j + 1, ".") || P(j + 1, "?.")) && I(j + 2) && called(j + 2) ? j + 2 : -1;
    const bindings = []; // [first token, last token, local name, global]
    // The end of the block a declaration at k is in.
    const blockEnd = k => { for (let j = k - 1; j >= 0; j--) { if (P(j, "}") && match[j] < j) j = match[j]; else if (P(j, "{") && match[j] > k) return match[j]; } return tok.length - 1; };
    for (const r of list) {
      const m = memberAt(r.k);
      if (m > 0) check(r.name, m);
      // const A = G.WaffleX (also after a comma in one declaration).
      if (P(r.start - 1, "=") && I(r.start - 2) && (I(r.start - 3) && DECLARE.has(tok[r.start - 3].v) || P(r.start - 3, ",")) &&
        (P(r.k + 1, ",") || P(r.k + 1, ";") || tok[r.k + 1]?.line > r.line)) bindings.push([r.k + 1, blockEnd(r.start), tok[r.start - 2].v, r.name]);
    }
    const firstParam = x => {
      let j = fns[x].s;
      if (I(j, "async")) j++;
      if (I(j) && P(j + 1, "=>")) return tok[j].v;
      while (j <= fns[x].e && !P(j, "(")) j++;
      return I(j + 1) ? tok[j + 1].v : null;
    };
    const bind = (x, name) => { const p = x >= 0 && firstParam(x); if (p) bindings.push([fns[x].s, fns[x].e, p, name]); };
    // The function a local name calls at k: the nearest one of that name defined before k, else the first.
    const named = (v, k) => { let at = -1; fns.forEach((fn, x) => { if (fn.names.includes(v) && (at < 0 || fn.s < k && fn.s > fns[at].s)) at = x; }); return at; };
    const readAt = new Map(list.map(r => [r.k, r]));
    const bound = loaderBindings(tok, S, f);
    for (let k = 0; k < tok.length; k++) {
      // set(WaffleX): a local function called with the global.
      if (I(k) && !P(k - 1, ".") && !P(k - 1, "?.") && P(k + 1, "(") && readAt.has(k + 2) && readAt.get(k + 2).start === k + 2 && (P(k + 3, ")") || P(k + 3, ",")))
        bind(named(tok[k].v, k), readAt.get(k + 2).name);
      // need("WaffleX").then(set) and .then(P => …).
      if (I(k, "then") && P(k - 1, ".") && P(k + 1, "(") && P(k - 2, ")") && match[k - 2] > 0) {
        const o = match[k - 2], callee = o - 1;
        const loader = I(callee) && (tok[callee].v === "need" && P(callee - 1, ".") || bound.get(tok[callee].v) === "need");
        const names = loader ? literalNames(tok, S, o) : [];
        if (names.length !== 1) continue;
        bind(I(k + 2) && !P(k + 3, "=>") ? named(tok[k + 2].v, k) : fns.findIndex(fn => fn.s === k + 2 || fn.s === k + 3 && I(k + 2, "async")), names[0]);
      }
    }
    // A binding holds to the end of its block or function, or to the next declaration of that name.
    for (const [from, to, local, name] of bindings)
      for (let j = from; j <= to; j++) {
        if (j > from + 2 && I(j, local) && (I(j - 1) && DECLARE.has(tok[j - 1].v) || P(j + 1, "=>") || P(j - 1, "(") && fns.some(fn => fn.s <= j && j < fn.e && fn.s >= j - 2))) break;
        if (I(j, local) && !P(j - 1, ".") && !P(j - 1, "?.")) { const m = memberAt(j); if (m > 0) check(name, m); }
      }
    return [...out.values()];
  });
  closureModel = {eager: [...eager, INLINE], EAGER, modulesOf, loads, defined, readsIn, later, scripts, exportsOf, memberCalls};
  return closureModel;
}

// App scripts that also run outside the page, where no closure in app/lazy.js holds: the headless module
// table (mcp/board_runner.py, which mcp/commands.py and the other mcp/*.py tables extend) and the worker
// lists (worker entry scripts, *-worker.js; what a script importScripts() by literal path; the ordered
// lists in *-worker-modules.js; the bundles of scripts/bundle-worker.py). File -> where it is listed.
// Under Node only: the JavaScriptCore shim cannot list mcp/.
let offPageModel;
function offPage() {
  if (offPageModel) return offPageModel;
  const {files, source} = appScripts(), known = new Set(files), out = new Map(), repo = path.join(app, "..");
  const add = (f, where) => { if (known.has(f) && !out.has(f)) out.set(f, where); };
  const text = f => String(fs.readFileSync(path.join(repo, f), "utf8"));
  for (const name of fs.readdirSync(path.join(repo, "mcp")).filter(n => n.endsWith(".py")).sort()) {
    const py = text("mcp/" + name);
    for (const m of py.matchAll(/\b_(?:app|mod)\(\s*"([\w./-]+)"/g)) add(m[1] + ".js", "mcp/" + name);
    for (const m of py.matchAll(/\bAPP\s*\/\s*"([\w./-]+\.js)"/g)) add(m[1], "mcp/" + name);
  }
  for (const m of text("scripts/bundle-worker.py").matchAll(/"([\w./-]+\.js)"/g)) add(m[1], "scripts/bundle-worker.py");
  for (const f of files) {
    if (/-worker\.js$/.test(f)) add(f, "a worker entry script");
    const src = source(f), dir = path.posix.dirname(f);
    const listed = /-worker-modules\.js$/.test(f) ? [...src.matchAll(/["'](\.\.?\/[\w./-]+\.js)["']/g)].map(m => m[1])
      : [...src.matchAll(/\bimportScripts\(([^)]*)\)/g)].flatMap(m => [...m[1].matchAll(/["']([\w./-]+\.js)["']/g)].map(x => x[1]));
    for (const rel of listed) add(path.posix.normalize(dir + "/" + rel), f);
  }
  // Written to run without the page: the release worker loaded them, until releases moved to the import worker.
  for (const f of ["packages/view3d/view3d.js", "shell/loader-workers/worker-pool.js"]) add(f, "once the release worker");
  return offPageModel = out;
}

// offPage() plus every other app path that mcp/*.py or a worker entry script names, for tests/core/headless-code.cjs.
// silent-fallbacks.cjs keeps offPage(), whose scripts it leaves out: these run in the page as well.
function headlessScripts() {
  const {files, source} = appScripts(), known = new Set(files), out = new Map(offPage()), mcp = path.join(app, "../mcp");
  const texts = [...fs.readdirSync(mcp).filter(n => n.endsWith(".py")).sort().map(n => ["mcp/" + n, String(fs.readFileSync(path.join(mcp, n), "utf8"))]),
    ...files.filter(f => /-worker\.js$/.test(f)).map(f => [f, source(f)])];
  for (const [where, text] of texts) for (const [, stem] of text.matchAll(/["']((?:shared|kernel|shell|packages)\/[\w./-]+?)(?:\.js)?["']/g))
    if (known.has(stem + ".js") && !out.has(stem + ".js")) out.set(stem + ".js", where);
  return out;
}

// The keys a script's own definitions of name give it, or null (for the self-tests).
const exportKeys = (src, name) => { const tok = scan(src), got = definitionKeys({tok, S: structure(tok)}, name); return got && [...got]; };
module.exports = {scan, structure, loaderBindings, literalNames, provided, defines, defineRe, REGISTERS, METHODS, LOADER, INLINE, appScripts, reads, readsOf, exportKeys, closure, offPage, headlessScripts, GLOBAL};

