"use strict";
// Module closure: every Waffle* global an app script reads is loaded on every path that runs the read.
// A lazy file runs as part of each module whose closure lists it (app/lazy.js and index.html's
// registrations), so it can count only on what all of those load: the eager page scripts and the files
// of the closure (L.files). An eager file can count only on the eager scripts. A read passes when
//   - the file itself, an eager script, or every closure the file runs in provides the global;
//   - a need() or appendOnLoad() call earlier in the same or an enclosing function loads a module that
//     provides it (await WaffleLazy.need("WaffleX"); …, or need("WaffleX").then(() => …));
//   - a native host injects it (HOST);
//   - it is an optional integration by design, every read is guarded, and OPTIONAL says why.
// A global that another module happened to load first is not on the path: folder-project.js read
// WaffleFormat2Model, which only a save had loaded, so every outside change to the manifest threw.
// Reads: globalThis.X, window.X, self.X and the same through an alias (const G = globalThis, the root of
// (function (root) {…})(globalThis)), a bare X, and destructuring (const {X} = G). Each is classed by its
// use: "deref" (X.f, X(), X[k], or a local assigned from X and then dereferenced) throws when X is
// missing; "guarded" (X?.f, X && …, if (X), typeof X, !X, or after such a test in the same function)
// silently takes another path; "other" passes the value on.
// Known violations are counted per file and global in module-closure-baseline.json, which may only
// shrink: a new pair, or more reads of a listed pair, fails; so does a count that has fallen, until the
// file is lowered (node tests/core/module-closure.cjs --update lowers counts and never raises one).
// Runs under Node and under JavaScriptCore (scripts/test-jsc.sh module-closure) and in ci-local.sh static.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {scan, structure, loaderBindings, literalNames, defines, METHODS, appScripts} = require("../support/app-scripts.cjs");

const GLOBAL = /^(?:Waffle[A-Z0-9][\w$]*|CFB)$/;
const DECLARE = new Set(["const", "let", "var", "function", "class"]);
const ASSIGN = new Set(["=", "??=", "||=", "&&="]);

// The reads of Waffle* globals in one script. loads(names).has(global): whether loading those module
// names provides the global.
function reads(src, file, loads) {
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
  const deref = j => P(j + 1, ".") || P(j + 1, "(") || P(j + 1, "[");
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
  const tests = new Map();
  for (const r of out) if (test(r.start, r.k)) tests.set(r.name, [...tests.get(r.name) || [], r.k]);
  for (const r of out) {
    r.loaded = calls.some(c => c.k < r.k && within(r.k, S.owner[c.k], true) && loads(c.names).has(r.name));
    const guarded = test(r.start, r.k) || (tests.get(r.name) || []).some(j => j < r.k && within(r.k, S.owner[j], true));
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
  return out.map(({name, line, use, loaded}) => ({name, line, use, loaded}));
}

// ---- Self-test -------------------------------------------------------------------------------
{
  const loads = names => new Set(names.includes("WaffleM") ? ["WaffleA"] : []);
  const got = src => reads("const G = globalThis;\n" + src, "x.js", loads).filter(r => r.name !== "WaffleLazy").map(r => r.name + ":" + r.use + (r.loaded ? "+" : ""));
  const cases = [
    // Receivers and aliases; definitions are not reads.
    ['G.WaffleA.f(); globalThis.WaffleB(); window.WaffleC[k]; self.WaffleD; G.WaffleE = 1; G.WaffleF ??= {}; x.WaffleG.f()',
      ["WaffleA:deref", "WaffleB:deref", "WaffleC:deref", "WaffleD:other"]],
    // Bare reads; local declarations, object keys and shorthand; destructuring.
    ['WaffleA.f(); const WaffleB = 1; WaffleB.g(); f({WaffleC: 1, d: WaffleD}); g({WaffleE}); const {WaffleF, WaffleH: h} = globalThis; WaffleF.f()',
      ["WaffleA:deref", "WaffleD:other", "WaffleE:other", "WaffleF:other", "WaffleH:other"]],
    ['"WaffleA"; `WaffleB`; // WaffleC.f()\n/* WaffleD.f() */ x ? WaffleE : y', ["WaffleE:other"]],
    // A test guards the read and later reads in the same function, not those in another function.
    ['G.WaffleA?.f(); if (globalThis.WaffleB) globalThis.WaffleB.f(); typeof WaffleC; !WaffleD; const e = globalThis.WaffleE && globalThis.WaffleE.f(); function g() { globalThis.WaffleB.f(); }',
      ["WaffleA:guarded", "WaffleB:guarded", "WaffleB:guarded", "WaffleC:guarded", "WaffleD:guarded", "WaffleE:guarded", "WaffleE:guarded", "WaffleB:deref"]],
    ['x || globalThis.WaffleA.f(k); a && globalThis.WaffleB.g', ["WaffleA:deref", "WaffleB:deref"]],
    ['if (G.WaffleA?.check) { const run = d => WaffleA.check(d); } const o = {m() { G.WaffleA.f(); }}', ["WaffleA:guarded", "WaffleA:guarded", "WaffleA:deref"]],
    // A local assigned from the global: dereferenced untested it throws; tested first, it falls back.
    ['function f() { const A = globalThis.WaffleA, B = globalThis.WaffleB; if (!B) return; A.f(); B.g(); }', ["WaffleA:deref", "WaffleB:other"]],
    // A loader call earlier on the path loads the module; prefetch() and a later call do not.
    ['async function f() { await WaffleLazy.need("WaffleM"); globalThis.WaffleA.f(); } function g() { globalThis.WaffleA.f(); }', ["WaffleA:deref+", "WaffleA:deref"]],
    ['G.WaffleLazy.need(["WaffleM"]).then(() => G.WaffleA.f()); function h() { WaffleLazy.prefetch("WaffleM"); G.WaffleA.h(); G.WaffleLazy.need("WaffleM"); }', ["WaffleA:deref+", "WaffleA:deref"]],
  ];
  for (const [src, want] of cases) assert.deepEqual(got(src), want, src);
  assert.deepEqual(reads('(function (root) { root.WaffleA.f(); root.WaffleB = 1; })(globalThis);', "x.js", loads).map(r => r.name), ["WaffleA"]);
}

// ---- The app ---------------------------------------------------------------------------------
const {L, page, registered, files, source, definedBy, memo} = appScripts();
const update = typeof process !== "undefined" && process.argv?.includes("--update");
const BASELINE = path.join(__dirname, "module-closure-baseline.json");
// Globals a native host (native/macos, native/linux, native/windows) injects before the page runs.
const HOST = {WaffleHost: "the desktop host bridge; a plain browser has none, so every read is guarded"};
// Optional integrations by design: "file|Global" for one file, "*|Global" for every file. Every read
// must still be guarded: a dereference fails.
const OPTIONAL = {
  "*|WaffleEngine": "the Rust/WebAssembly kernels are an optional accelerator; every caller keeps its JavaScript path",
};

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

let parsed = 0;
const found = new Map(), first = new Map(); // "file|Global" -> reads outside the closure, the first (dereferencing) one
const noContext = [];
for (const f of files) {
  const src = source(f);
  if (!/\bWaffle[A-Z0-9]|\bCFB\b/.test(src)) continue;
  const isEager = eager.includes(f), mods = modulesOf.get(f) || [];
  if (!isEager && !mods.length) { noContext.push(f); continue; }
  parsed++;
  const own = definedBy(f), contexts = mods.map(n => loads([n]));
  const available = name => own.has(name) || EAGER.has(name) || HOST[name] && !defined.has(name) || !isEager && contexts.every(c => c.has(name));
  for (const r of reads(src, f, loads)) {
    if (r.loaded || available(r.name)) continue;
    if ((OPTIONAL[f + "|" + r.name] || OPTIONAL["*|" + r.name]) && r.use !== "deref") continue;
    const key = f + "|" + r.name;
    found.set(key, (found.get(key) || 0) + 1);
    if (!first.has(key) || r.use === "deref" && first.get(key).use !== "deref") first.set(key, {...r, isEager, mods});
  }
}

// ---- Suites that load app scripts by hand ------------------------------------------------------
// A suite that require()s app files itself can load a file that defines a global another loaded file
// reads outside its closure, so the suite passes where the app throws (folder-project-session.cjs
// required format-2-model.js, which hid folder-project.js's crash). Every such masked read is counted
// per suite. Load through the app's own table instead: WaffleLazy.files() or the module's closure.
// Under JavaScriptCore the shim cannot list tests/, so this part runs under Node (ci-local.sh static).
const masked = new Map(); // suite -> ["app file|Global", …]
let suitesRead = 0;
const node = typeof process !== "undefined" && !!process.versions?.node;
if (node) {
  const {appFile} = require("../support/app-source-paths.cjs");
  const tests = path.join(__dirname, ".."), app = path.join(tests, "../app");
  const relative = name => path.relative(app, appFile(name)).split(path.sep).join("/");
  const known = new Set(files);
  const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => e.isDirectory()
    ? e.name === "fixtures" || e.name === "node_modules" ? [] : walk(path.join(dir, e.name))
    : /\.c?js$/.test(e.name) ? [path.join(dir, e.name)] : []);
  const violations = new Map(); // app file -> globals it reads outside its closure
  for (const key of found.keys()) { const [f, name] = key.split("|"); violations.set(f, [...violations.get(f) || [], name]); }
  for (const suite of walk(tests)) {
    const text = String(fs.readFileSync(suite, "utf8"));
    if (!/\bapp\b|appFile/.test(text)) continue;
    suitesRead++;
    // require("../../app/x/y.js"), appFile("y.js"), and names a loop passes to appFile(name + ".js").
    const loaded = new Set();
    for (const m of text.matchAll(/["'`](?:[./]*|[^"'`]*\/)app\/([\w./-]+\.js)["'`]/g)) if (known.has(m[1])) loaded.add(m[1]);
    for (const m of text.matchAll(/appFile\(\s*["'`]([\w./-]+)["'`]\s*\)/g)) loaded.add(relative(m[1]));
    if (/appFile\(\s*[A-Za-z_$][\w$.]*\s*\+\s*["'`]\.js["'`]/.test(text))
      for (const m of text.matchAll(/["'`]([\w./-]+)["'`]/g)) { const f = relative(m[1] + ".js"); if (known.has(f)) loaded.add(f); }
    const hidden = [];
    for (const f of loaded) for (const name of violations.get(f) || []) if ([...loaded].some(g => g !== f && definedBy(g).has(name))) hidden.push(f + "|" + name);
    if (hidden.length) masked.set(path.relative(path.join(tests, ".."), suite).split(path.sep).join("/"), hidden.sort());
  }
}

// ---- The ratchet -----------------------------------------------------------------------------
const baseline = JSON.parse(String(fs.readFileSync(BASELINE, "utf8"))), known = baseline.reads;
// The smallest module that loads a file, or a global: its own module rather than one that depends on it.
const smallest = list => [...list].sort((a, b) => L.files([a]).length - L.files([b]).length)[0];
const moduleOf = name => registered(name) ? name : smallest(L.modules().filter(m => L.files([m]).some(f => definedBy(f).has(name))));
const problems = [];
for (const [key, n] of found) {
  if (n <= (known[key] || 0)) continue;
  const [f, name] = key.split("|"), {line, use, isEager, mods} = first.get(key), owner = moduleOf(name), home = smallest(mods);
  const where = isEager ? "an eager script, so it can count only on the other eager scripts"
    : "loaded by " + mods.join(", ") + ", whose closure in app/lazy.js does not load it";
  const fix = !defined.has(name) ? "No app script defines " + name + ": fix the name, or list it in HOST if a native host injects it."
    : !owner ? "No registered module loads " + name + ": register one in app/lazy.js."
    : (isEager ? "" : "Add " + owner + " to the deps of " + home + " in app/lazy.js if every use needs it, or ") +
      "await WaffleLazy.need(\"" + owner + "\") on this path before the read" +
      (use === "deref" ? "." : "; if it is optional by design, add \"" + key + "\" to OPTIONAL in tests/core/module-closure.cjs with the reason.");
  problems.push("app/" + f + ":" + line + " reads " + name + " (" + use + (known[key] ? ", " + n + " reads, baseline " + known[key] : "") + "); the file is " + where + ". " + fix);
}
// Counts that fell: --update lowers them (never raises one); otherwise each is a failure.
const counts = {reads: found, ...node && {suites: new Map([...masked].map(([suite, list]) => [suite, list.length]))}};
const fallen = Object.entries(counts).flatMap(([part, now]) => Object.entries(baseline[part]).filter(([key, n]) => (now.get(key) || 0) < n)
  .map(([key, n]) => part + ": " + key + " " + n + " -> " + (now.get(key) || 0)));
if (update && fallen.length) {
  const next = {...baseline};
  for (const [part, now] of Object.entries(counts)) next[part] = Object.fromEntries(Object.entries(baseline[part]).map(([key, n]) => [key, Math.min(n, now.get(key) || 0)]).filter(([, n]) => n));
  fs.writeFileSync(BASELINE, JSON.stringify(next, null, 1) + "\n");
  console.log("module closure: lowered " + fallen.length + " baseline counts");
} else assert.deepEqual(fallen, [], "\nFewer than the baseline: lower it (node tests/core/module-closure.cjs --update).\n" + fallen.join("\n"));
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
const unused = Object.keys(OPTIONAL).filter(k => { const [f, name] = k.split("|"); return f !== "*" && !files.includes(f) || !defined.has(name); });
assert.deepEqual(unused, [], "stale OPTIONAL entries");
const hiding = [...masked].filter(([suite, list]) => list.length > (baseline.suites[suite] || 0)).map(([suite, list]) =>
  suite + " loads app scripts by hand that hide " + list.length + " read(s) outside the reader's closure" + (baseline.suites[suite] ? " (baseline " + baseline.suites[suite] + ")" : "") +
  ": " + list.join(", ") + ". Load the module under test through WaffleLazy.files(), so the suite loads what the app loads, or fix the closure.");
assert.deepEqual(hiding, [], "\n" + hiding.join("\n"));
let total = 0; for (const n of found.values()) total += n;
console.log("module closure: " + parsed + " app files parsed, " + total + " reads outside their closure in " + found.size + " file|global pairs (baseline); " +
  noContext.length + " app files run in no page context; " + (node ? suitesRead + " suites read, " + masked.size + " hide such a read (baseline)" : "suites: run under Node"));
