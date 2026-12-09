"use strict";
// Every literal name the app passes to WaffleLazy.need() can load. need() loads a registered
// module; for any other name lazy.js load() resolves only when the global already exists and
// otherwise rejects "<name> is not available in this build." So a name must be one of:
//   - a module registered at startup (lazy.js, an inline index.html script or an eager script);
//   - a global an eager <script src> defines;
//   - registered or defined by the calling file itself, or by a file of the calling file's
//     module or its dependencies (a lazy file runs only after those);
//   - listed in SAFE below, with the reason it exists whenever that call runs.
// A call that can run while its file evaluates, or in a microtask before the next injected script
// (see structure() for which code counts), can run before the files after it. For such a call the
// provider must already be in place: registered or assigned earlier in the same file by code that
// has finished at that point, by an earlier page script, or by a file before the calling file in
// the file order of every module that loads it.
// The calls: X.need(), X.need?.(), appendOnLoad() and prefetch() (both load through need()),
// lazy.js's own need(), appendOnLoad() and prefetch(), and local loader bindings: wrappers such as
// const need = name => G[name] || G.WaffleLazy.need(name), aliases and destructured methods.
// A name is a string in any quote form or a template literal without substitutions: the argument,
// an element of an array literal, or a branch of ?:, || or ?? in either.
// Runs under Node and under JavaScriptCore (scripts/test-jsc.sh lazy-need-names).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {inventoryFrom} = require("../support/app-source-paths.cjs");
const app = path.join(__dirname, "../../app");
const read = f => String(fs.readFileSync(path.join(app, f), "utf8"));
const LOADER = "lazy.js";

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
  return {match, fns, owner, evaluating, when, inFlow, unconditional, exprEnd, P, I};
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
// One script's loader calls and providers. line0 places an inline script in its page.
//   calls: [{name, line, evaluating, before}]: before when the same script has certainly
//     registered or assigned the name by the time the call can first run;
//   all: every name the script registers or assigns anywhere;
//   ready: the names it registers or assigns in its own flow while it evaluates.
function analyze(source, file, line0 = 0) {
  const tok = scan(source), S = structure(tok), {P, I, match} = S, bound = loaderBindings(tok, S, file);
  const at = offset => { let lo = 0, hi = tok.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (tok[m].i < offset) lo = m + 1; else hi = m; } return lo; };
  // Registrations and assignments that always run: in the file's own flow (top level or immediate
  // functions), or in one function, ahead of a call later in that function.
  const providers = [], all = new Set();
  for (const [re, register] of [[REGISTERS, true], [defineRe(source), false]]) for (const m of source.matchAll(re)) {
    all.add(m[1]);
    const k = at(m.index);
    if (tok[k]?.i !== m.index) continue;
    // register("X", {…}) is done at its ")"; globalThis.X = … once the right-hand side has run.
    const o = register ? (P(k + 1, "?.") ? k + 2 : k + 1) : -1;
    const end = register ? (P(o, "(") ? match[o] : -1) : P(k + 1, ".") && I(k + 2, m[1]) ? S.exprEnd(k + 4) : -1;
    let s = k; while ((P(s - 1, ".") || P(s - 1, "?.")) && I(s - 2)) s -= 2;
    const x = S.owner[k], local = x >= 0 && S.unconditional(s, S.fns[x].s);
    if (end >= 0) providers.push({name: m[1], end, x, flow: S.inFlow(k) && S.unconditional(s, -1), local});
  }
  const done = (name, k) => providers.some(p => p.name === name && (p.flow && p.end < S.when(k) || p.local && p.x === S.owner[k] && p.end < k));
  const calls = [];
  for (let k = 0; k < tok.length; k++) {
    if (!I(k)) continue;
    const dotted = P(k - 1, ".") || P(k - 1, "?.");
    const method = dotted ? METHODS.has(tok[k].v) && tok[k].v : !I(k - 1, "function") && bound.get(tok[k].v);
    if (!method) continue;
    const p = P(k + 1, "?.") ? k + 2 : k + 1;
    if (!P(p, "(")) continue;
    // prefetch() starts loading only when the page is idle.
    const evaluating = method !== "prefetch" && S.evaluating(k);
    for (const name of literalNames(tok, S, p)) calls.push({name, line: line0 + tok[k].line, evaluating, before: done(name, k)});
  }
  return {calls, all, ready: new Set(providers.filter(p => p.flow).map(p => p.name))};
}
const calls = (source, file, line0) => analyze(source, file, line0).calls;

// ---- The providers ---------------------------------------------------------------------------
const REGISTERS = /\bregister\??\.?\(\s*["'`]([A-Za-z_$][\w$]*)["'`]\s*,\s*\{\s*scripts\s*:/g;
const defineRe = source => {
  // globalThis.X = …, or the same through a local alias (const G = globalThis).
  const aliases = [...source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*globalThis\s*[,;]/g)].map(m => m[1].replace(/[$]/g, "\\$&"));
  const receiver = ["globalThis", "window", "self", ...aliases].join("|");
  return new RegExp("\\b(?:" + receiver + ")\\.([A-Za-z_$][\\w$]*)\\s*(?:=(?!=)|\\?\\?=|\\|\\|=)", "g");
};
// The names a file registers or assigns anywhere, by regular expression (enough for later calls).
function provided(source) {
  const out = new Set();
  for (const re of [REGISTERS, defineRe(source)]) for (const m of source.matchAll(re)) out.add(m[1]);
  return out;
}
// Whether a file before `file` provides name in every load order that contains `file`. Without
// `strict` a file anywhere in the shared part of those orders will do: a call made later finds
// every file of the module loaded.
function inOrders(orders, file, name, provides, strict) {
  const mine = orders.filter(o => o.includes(file));
  if (!mine.length) return false;
  if (strict) return mine.every(o => o.slice(0, o.indexOf(file)).some(f => provides(f, name)));
  return mine.reduce((a, b) => a.filter(f => b.includes(f))).some(f => f !== file && provides(f, name));
}

// ---- Self-test -------------------------------------------------------------------------------
// "A!" marks a call that can run while the file evaluates; "A<" one the file has provided by then.
{
  const got = (src, file = "x.js") => calls(src, file).map(c => c.name + (c.evaluating ? "!" : ""));
  const cases = [
    ['WaffleLazy.need("A"); G.WaffleLazy?.need?.([\'B\', `C`, c ? "D" : "E"])', ["A!", "B!", "C!", "D!", "E!"]],
    ['need("A"); prefetch(["B"]); x.appendOnLoad("C", p, b)', ["C!"]],
    ['WaffleLazy.need("A" + x); WaffleLazy.need(`A${x}`); WaffleLazy.need([f("A"), m["A"]]); WaffleLazy.need({a: "A"}); WaffleLazy.need(x, "A"); WaffleLazy.need(c === "A")', []],
    ['WaffleLazy.need(n || "A"); WaffleLazy.need(c ? \'B\' : `C`); WaffleLazy.need(["D", ...(c ? ["E"] : []), (c ? "F" : "G")], {measure: false})', ["A!", "B!", "C!", "D!", "E!", "F!", "G!"]],
    ['// WaffleLazy.need("A")\n/* need("B") */ const s = "WaffleLazy.need(\'C\')", r = /need\\("D"\\)/; WaffleLazy.need("E")', ["E!"]],
    ['(function () { WaffleLazy.need("A"); })(); (() => WaffleLazy.need("B"))(); !function () { WaffleLazy.need("C"); }(); (function () { WaffleLazy.need("D"); }).call(this)', ["A!", "B!", "C!", "D!"]],
    ['if (x) { WaffleLazy.need("A"); } else WaffleLazy.need("B")\nconst h = x => x\nWaffleLazy.need("C")', ["A!", "B!", "C!"]],
    // Callbacks of any call may run at once: array methods, Array.from, sort, a Promise executor, an event bus.
    ['["x"].forEach(n => WaffleLazy.need("A")); new Promise(r => { WaffleLazy.need("B"); r(); }); Array.from(xs, () => WaffleLazy.need("C")); xs.sort(() => WaffleLazy.need("D")); xs.findLast(() => WaffleLazy.need("E")); bus.on("x", () => WaffleLazy.need("F"))', ["A!", "B!", "C!", "D!", "E!", "F!"]],
    // Microtasks run before the next injected script: code after await, then() and queueMicrotask callbacks.
    ['(async () => { await WaffleLazy.need("A"); WaffleLazy.need("B"); })(); WaffleLazy.need("C").then(() => WaffleLazy.need("D")); queueMicrotask(() => WaffleLazy.need("E"))', ["A!", "B!", "C!", "D!", "E!"]],
    // Named functions run when evaluating code calls them: by name, as a method, through call()/apply(), new, or passed on.
    ['init(); function init() { WaffleLazy.need("A"); boot(); } const boot = () => WaffleLazy.need("B"), cb = () => WaffleLazy.need("C"); list.forEach(cb)', ["A!", "B!", "C!"]],
    ['const api = {init() { WaffleLazy.need("A"); }, run: () => WaffleLazy.need("B"), stop() { WaffleLazy.need("C"); }}; api.init(); api.run()', ["A!", "B!", "C"]],
    ['const f = function g() { WaffleLazy.need("A"); }; f.call(this); function k() { WaffleLazy.need("B"); } k.apply(null, []); class W { constructor() { WaffleLazy.need("C"); } m() { WaffleLazy.need("D"); } f = WaffleLazy.need("E") } new W()', ["A!", "B!", "C!", "D", "E!"]],
    // Later entry points: events, timers, frames, idle, observers, and functions nothing calls at load.
    ['addEventListener("click", () => WaffleLazy.need("A")); setTimeout(() => WaffleLazy.need("B"), 0); el.addEventListener("x", handler); function handler() { WaffleLazy.need("C"); } requestAnimationFrame(tick); function tick() { WaffleLazy.need("D"); } new MutationObserver(() => WaffleLazy.need("E")); const o = {m() { WaffleLazy.need("F"); }}; globalThis.X = {open: () => WaffleLazy.need("G")}; class C { m() { WaffleLazy.need("H"); } }', ["A", "B", "C", "D", "E", "F", "G", "H"]],
    ['const need = names => { const L = G.WaffleLazy, miss = [].concat(names).filter(n => !G[n]); return L.need(miss); }; need(["A"]); function f() { need(\'B\'); }', ["A!", "B"]],
    ['const {need: load, prefetch} = globalThis.WaffleLazy; load("A"); prefetch(["B"]); const L = WaffleLazy, warm = L.prefetch; warm(["C"])', ["A!", "B", "C"]],
    ['async function need(n) { return WaffleLazy.need(n); }\nneed("A"); const tell = (el, t) => WaffleLazy.need("T").then(x => x.show(el, t)); tell("Hi", 1)', ["A!", "T!"]],
    ['const need = (n, what) => globalThis[n] || fail(what); need("A", "a")', []],
    ['const L = G.WaffleLazy, view = f => L.need(FEATURES[f]), load = n => L.need(n ? [n] : []); view("links"); load("A")', ["A!"]],
  ];
  for (const [src, want] of cases) assert.deepEqual(got(src), want, src);
  assert.deepEqual(got('need("A"); prefetch(["B"]); appendOnLoad("C", p, b)', LOADER), ["A!", "B", "C!"]);
  assert.deepEqual(calls('x\n\nWaffleLazy.need("A")', "x.js", 10).map(c => c.line), [13]);
  // A name the file provides counts only once the registration or assignment has finished.
  const before = src => calls(src, "x.js").map(c => c.name + (c.before ? "<" : ""));
  const order = [
    ['globalThis.X = (() => { WaffleLazy.need("X"); return {}; })(); WaffleLazy.need("X")', ["X", "X<"]],
    ['function setup() { globalThis.X = 1; } WaffleLazy.need("X"); setup()', ["X"]],
    ['init(); globalThis.X = 1; function init() { WaffleLazy.need("X"); }', ["X"]],
    ['WaffleLazy.register("X", {scripts: []}); WaffleLazy.need("X"); const G = globalThis; G.Y = 1; (function () { WaffleLazy.need("Y"); })()', ["X<", "Y<"]],
    ['if (x) globalThis.X = 1; WaffleLazy.need("X"); if (y) { globalThis.Y = 1; } WaffleLazy.need("Y")', ["X", "Y"]],
    ['if (globalThis.WaffleLazy?.register) { WaffleLazy.register("X", {scripts: []}); } else { globalThis.Y = 1; } G.WaffleLazy?.need?.(["X", "Y"])', ["X<", "Y"]],
    ['function f() { if (!x) return; L.register("X", {scripts: []}); L.need("X"); } f()', ["X<"]],
    ['function f() { if (x) { L.register("X", {scripts: []}); } L.need("X"); } function g() { L.register("Y", {scripts: []}); } function h() { L.need("Y"); } f(); g(); h()', ["X", "Y"]],
  ];
  for (const [src, want] of order) assert.deepEqual(before(src), want, src);
  assert.deepEqual([...analyze('function s() { globalThis.A = 1; } globalThis.B = (() => 2)(); x.then(() => { globalThis.C = 3; })', "x.js").ready], ["B"]);
  // Load order: b.js provides X after a.js in module M; c.js precedes a.js in M but not in N.
  const orders = [["c.js", "a.js", "b.js"], ["a.js", "c.js"]], X = (f, n) => n === "X" && f !== "a.js";
  assert.equal(inOrders(orders, "a.js", "X", X, false), true, "a later call finds the module's later files");
  assert.equal(inOrders(orders, "a.js", "X", X, true), false, "a call at evaluation needs an earlier file in every order");
  assert.equal(inOrders([["c.js", "a.js", "b.js"]], "a.js", "X", X, true), true);
  assert.equal(inOrders(orders, "z.js", "X", X, false), false);
}

// ---- The app ---------------------------------------------------------------------------------
require("../../app/lazy.js");
const L = globalThis.WaffleLazy;
const BUILT_IN = new Set(L.modules());
// The page's scripts in order; comments become blank lines so line numbers hold.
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
const cache = new Map(), source = f => { if (!cache.has(f)) cache.set(f, read(f)); return cache.get(f); };
const memo = fn => { const m = new Map(); return f => { if (!m.has(f)) m.set(f, fn(f)); return m.get(f); }; };
const providedBy = memo(f => provided(source(f))), analysisOf = memo(f => analyze(source(f), f));
const provides = (f, name) => providedBy(f).has(name);
// Provided once the file has evaluated: registered or assigned in its own flow, not in a function.
const ready = (f, name) => provides(f, name) && analysisOf(f).ready.has(name);
// name -> the first eager page script that registers or defines it (anywhere, or in its own flow).
const pageProvided = new Map(), pageReady = new Map();
page.forEach((e, x) => {
  if (e.body != null) return;
  for (const n of providedBy(e.file)) if (!pageProvided.has(n)) pageProvided.set(n, x);
  for (const n of analysisOf(e.file).ready) if (!pageReady.has(n)) pageReady.set(n, x);
});
// A lazy file runs only as part of a module, after the files before it in that module's order.
const orders = L.modules().map(n => L.files([n]));

// Names that resolve for a reason this check cannot see. Key: "caller file|name".
const SAFE = {
  // collab-presence.js registers the pairing engine itself, in a loop at load.
  "packages/collab-ui/collab-presence.js|WaffleCollabPair": "registered by this file at load",
  // modules() first awaits WaffleOutputJobs, whose output-jobs.js registers WaffleReleaseUI.
  "packages/history-diff-merge/revisions-ui.js|WaffleReleaseUI": "registered by output-jobs.js, awaited first",
  // The palette's Library tab action first awaits WaffleLibrary, whose library-panel.js registers WaffleLibraryView.
  "shell/palette-search/palette.js|WaffleLibraryView": "registered by library-panel.js, awaited first",
  // "Move to New Window" is listed only once WaffleProjectWindowClient exists, and its file registers WaffleWindowsUI.
  "shell/workbench/context-menu.js|WaffleWindowsUI": "registered by project-window-client.js, which the menu requires",
  // prefs.js registers WaffleVSCode; index.html requests WafflePrefs at DOMContentLoaded, before the
  // theme picker or the extension manager (both opened by the user) can run.
  "shell/prefs-theme-i18n/theme-library.js|WaffleVSCode": "registered by prefs.js, loaded at startup",
  "shell/extension-host/extensions.js|WaffleVSCode": "registered by prefs.js, loaded at startup",
  // Every path that loads WaffleLinksDesktop first needs links on in WafflePrefs, and prefs.js inserts
  // editor-command-host.js whenever a Butter feature is on; it registers WaffleIntelUI for each feature that is on.
  // Lazy scripts run in insertion order, so links-desktop.js cannot run first (browser-links-open.cjs checks it).
  "shell/project-io-staging/links-desktop.js|WaffleIntelUI": "registered by editor-command-host.js, which runs before this file",
  // Rules Editor's "Inspect in Query" runs only with Query on, and first awaits WaffleButterEditor, whose
  // editor-command-host.js registers WaffleIntelUI for each Butter feature that is on.
  "packages/query/query.js|WaffleIntelUI": "registered by editor-command-host.js, awaited first",
};

// Whether a call's name loads. x is the caller's place on the page, for a page script. A page
// script before lazy.js finds no loader while it evaluates (theme.js checks for it), so its calls
// run later.
function resolves({file, x}, mine, {name, evaluating, before}) {
  if (!evaluating || x < pageIndex.get(LOADER)) {
    if (registered(name) || pageProvided.has(name) || mine.all.has(name)) return true;
    return x === undefined && inOrders(orders, file, name, provides, false);
  }
  if (before) return true;
  // A lazy file runs once the page has.
  if (x === undefined) return registered(name) || pageProvided.has(name) || inOrders(orders, file, name, ready, true);
  // A page script runs after the page scripts before it. lazy.js declares its own modules first.
  return pageRegistered.get(name) < x || pageReady.get(name) < x || file === LOADER && BUILT_IN.has(name);
}

const problems = [], used = new Set();
const scripts = [...page.flatMap((e, x) => e.body == null ? [] : [{file: e.file, body: e.body, line0: e.line0, x}]),
  ...files.map(f => ({file: f, x: pageIndex.get(f)}))];
for (const script of scripts) {
  const {file, body, line0} = script, text = body ?? source(file);
  if (!/\b(?:need|appendOnLoad|prefetch|WaffleLazy)\b/.test(text)) continue;
  const mine = body == null ? analysisOf(file) : analyze(body, file, line0);
  for (const call of mine.calls) {
    if (resolves(script, mine, call)) continue;
    if (SAFE[file + "|" + call.name]) { used.add(file + "|" + call.name); continue; }
    problems.push(file + ":" + call.line + " needs " + call.name + (call.evaluating
      ? " while the file evaluates, before any file that provides it has run"
      : ", which is neither a registered module nor a global defined before that call"));
  }
}
assert.deepEqual(problems, [], "\n" + problems.join("\n") + "\nAsk for the registered module whose files define the global, or register it.");
assert.deepEqual(Object.keys(SAFE).filter(k => !used.has(k)), [], "stale SAFE entries");
console.log("lazy need() names: every literal module name resolves OK");
