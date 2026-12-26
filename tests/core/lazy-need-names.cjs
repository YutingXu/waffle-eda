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
// The scanner and the page model are shared with tests/core/module-closure.cjs (tests/support/app-scripts.cjs).
// Runs under Node and under JavaScriptCore (scripts/test-jsc.sh lazy-need-names).
const assert = require("node:assert/strict");
const {scan, structure, loaderBindings, literalNames, defineRe, REGISTERS, METHODS, LOADER, appScripts} = require("../support/app-scripts.cjs");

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
const {L, BUILT_IN, page, pageIndex, pageRegistered, registered, files, source, providedBy, memo} = appScripts();
const analysisOf = memo(f => analyze(source(f), f));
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
  // The palette's Library tab action first awaits WaffleLibrary, whose library-panel-ui.js registers WaffleLibraryView.
  "shell/palette-search/palette.js|WaffleLibraryView": "registered by library-panel-ui.js, awaited first",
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
  "packages/query/query-view.js|WaffleIntelUI": "registered by editor-command-host.js, awaited first",
  // The command that stops a recording first awaits WaffleIntelUI, whose workspace-tools.js registers each feature's surface.
  "shell/commands-keymap/editor-command-host.js|WaffleMacrosUI": "registered by workspace-tools.js, awaited first",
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
