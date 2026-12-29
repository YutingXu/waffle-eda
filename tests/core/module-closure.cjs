"use strict";
// Module closure: every Waffle* global an app script dereferences is loaded on every path that runs it.
// A lazy file runs as part of each module whose closure lists it (app/lazy.js, index.html's registrations
// and the literal L.register() calls of the app scripts), so it can count only on what all of those load:
// the eager page scripts and the files of the closure (L.files). An eager file can count only on the eager
// scripts. A dereference passes when
//   - the file itself, an eager script, or every closure the file runs in provides the global;
//   - a need() or appendOnLoad() call earlier in the same or an enclosing function loads a module that
//     provides it (await WaffleLazy.need("WaffleX"); …, need("WaffleX").then(() => …), or
//     if (!G.WaffleX) await need("WaffleX"); …), or does so before every call of the local function
//     around it (async function run() { await need("WaffleX"); rows(); });
//   - a native host injects it (HOST).
// A global that another module happened to load first is not on the path: folder-project.js read
// WaffleFormat2Model, which only a save had loaded, so every outside change to the manifest threw.
// Reads: globalThis.X, window.X, self.X and the same through an alias (const G = globalThis, the root of
// (function (root) {…})(globalThis)), a bare X, and destructuring (const {X} = G). Only a dereference with no
// guard throws: X.f, X(), X[k], or a local assigned from X and then dereferenced. A guarded read (X?.f,
// X && …, if (X), typeof X, !X, or after such a test in the same function) takes another path instead, which
// tests/core/silent-fallbacks.cjs judges; a read that passes the value on is not counted. Any read of a
// global that no app script defines counts too: a typo, or a module renamed at its definition only.
// Known dereferences are counted per file and global in module-closure-baseline.json, which may only
// shrink (tests/support/ratchet.cjs): a new pair, or one more dereference of a listed pair, fails, and so
// does a count that has fallen until the file is lowered (node tests/support/ratchet.cjs --update … lowers
// counts and never raises one).
// Every app script must also run somewhere the check can see: in a page context, in a worker list or the
// headless module table (offPage in tests/support/app-scripts.cjs), under extensions/, or in ELSEWHERE.
// Runs under Node and in ci-local.sh static (the JavaScriptCore shim cannot list mcp/ and tests/).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {reads, exportKeys, closure, offPage, appScripts} = require("../support/app-scripts.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

// ---- Self-test -------------------------------------------------------------------------------
{
  const loads = names => new Set(names.includes("WaffleM") ? ["WaffleA"] : []);
  const got = src => reads("const G = globalThis;\n" + src, "x.js", loads).filter(r => r.name !== "WaffleLazy").map(r => r.name + ":" + r.use + (r.loaded ? "+" : ""));
  const cases = [
    // Receivers and aliases; definitions are not reads.
    ['G.WaffleA.f(); globalThis.WaffleB(); window.WaffleC[k]; self.WaffleD; G.WaffleE = 1; G.WaffleF ??= {}; x.WaffleG.f()',
      ["WaffleA:deref", "WaffleB:deref", "WaffleC:deref", "WaffleD:other"]],
    // Bare reads; local declarations, object keys and shorthand; destructuring.
    ['WaffleA.f(); const WaffleB = 1; WaffleB.g(); f({WaffleC: 1, d: WaffleD}); g({WaffleE}); const {WaffleF, WaffleH: h, WaffleI: {i}} = globalThis; WaffleF.f()',
      ["WaffleA:deref", "WaffleD:other", "WaffleE:other", "WaffleF:other", "WaffleH:other", "WaffleI:deref"]],
    ['"WaffleA"; `WaffleB`; // WaffleC.f()\n/* WaffleD.f() */ x ? WaffleE : y', ["WaffleE:other"]],
    // A test guards the read and later reads in the same function, not those in another function.
    ['G.WaffleA?.f(); if (globalThis.WaffleB) globalThis.WaffleB.f(); typeof WaffleC; !WaffleD; const e = globalThis.WaffleE && globalThis.WaffleE.f(); function g() { globalThis.WaffleB.f(); }',
      ["WaffleA:guarded", "WaffleB:guarded", "WaffleB:guarded", "WaffleC:guarded", "WaffleD:guarded", "WaffleE:guarded", "WaffleE:guarded", "WaffleB:deref"]],
    ['x || globalThis.WaffleA.f(k); a && globalThis.WaffleB.g', ["WaffleA:deref", "WaffleB:deref"]],
    // A test that loads the file for Node guards nothing after it: in a page the global can still be missing.
    ['if (!globalThis.WaffleA && typeof require === "function") require("./a.js");\nconst hash = s => WaffleA.f(s);', ["WaffleA:guarded", "WaffleA:deref"]],
    ['if (G.WaffleA?.check) { const run = d => WaffleA.check(d); } const o = {m() { G.WaffleA.f(); }}', ["WaffleA:guarded", "WaffleA:guarded", "WaffleA:deref"]],
    // A local assigned from the global: dereferenced untested it throws; tested first, it falls back.
    ['function f() { const A = globalThis.WaffleA, B = globalThis.WaffleB; if (!B) return; A.f(); B.g(); }', ["WaffleA:deref", "WaffleB:other"]],
    // A loader call earlier on the path loads the module; prefetch() and a later call do not.
    ['async function f() { await WaffleLazy.need("WaffleM"); globalThis.WaffleA.f(); } function g() { globalThis.WaffleA.f(); }', ["WaffleA:deref+", "WaffleA:deref"]],
    ['G.WaffleLazy.need(["WaffleM"]).then(() => G.WaffleA.f()); function h() { WaffleLazy.prefetch("WaffleM"); G.WaffleA.h(); G.WaffleLazy.need("WaffleM"); }', ["WaffleA:deref+", "WaffleA:deref"]],
    ['async function f() { if (!G.WaffleA) await G.WaffleLazy.need("WaffleM"); return G.WaffleA.rows(); }', ["WaffleA:guarded", "WaffleA:guarded+"]],
    // A local function every caller calls after the load; one that is also passed on is not covered.
    ['function rows() { return G.WaffleA.rows(); } async function run() { await G.WaffleLazy.need("WaffleM"); return rows(); }', ["WaffleA:deref+"]],
    ['function rows() { return G.WaffleA.rows(); } async function run() { await G.WaffleLazy.need("WaffleM"); return rows(); } x.on(rows);', ["WaffleA:deref"]],
  ];
  for (const [src, want] of cases) assert.deepEqual(got(src), want, src);
  assert.deepEqual(reads('(function (root) { root.WaffleA.f(); root.WaffleB = 1; })(globalThis);', "x.js", loads).map(r => r.name), ["WaffleA"]);
  // A module's exports, read only where its definition reads plainly; otherwise null, and no call is flagged.
  const exportCases = [
    ['globalThis.WaffleA = {f, g: 1, async h() {}, "k": 2, get v() { return 1; }};', ["f", "g", "h", "k", "v"]],
    ['globalThis.WaffleA = Object.freeze({f: x => ({y: x}), g});', ["f", "g"]],
    ['globalThis.WaffleA = (() => { function f() { return {no: 1}; } if (x) return {f}; return Object.freeze({f, g}); })();', ["f", "g"]],
    ['globalThis.WaffleA = {...base, f};', null],
    ['globalThis.WaffleA = {[k]: 1};', null],
    ['globalThis.WaffleA = (() => { const api = {f}; return api; })();', null],
    ['globalThis.WaffleA = make();', null],
  ];
  for (const [src, want] of exportCases) assert.deepEqual(exportKeys(src, "WaffleA"), want, src);
}

// ---- The app ---------------------------------------------------------------------------------
const {L, registered, files, source, definedBy} = appScripts();
const update = process.argv.includes("--update");
const BASELINE = path.join(__dirname, "module-closure-baseline.json");
// Globals a native host (native/macos, native/linux, native/windows) injects before the page runs.
const HOST = {WaffleHost: "the desktop host bridge; a plain browser has none, so every read is guarded"};
// App scripts that run only through a registration the check cannot read, with where they load.
const ELSEWHERE = {
  "engine-mvp.js": "engine-core.js loads the WebAssembly build the browser supports",
  "engine-simd128.js": "engine-core.js loads the WebAssembly build the browser supports",
  "locales/en.js": "i18n-core.js loads the catalogues and i18n-dom.js when the language changes",
  "locales/en-XA.js": "i18n-core.js loads the catalogues and i18n-dom.js when the language changes",
  "shell/prefs-theme-i18n/i18n-dom.js": "i18n-core.js loads the catalogues and i18n-dom.js when the language changes",
  "packages/macros/macros-ui.js": "workspace-tools.js registers the Intel panels from its SCRIPTS table",
  "packages/query/query-ui.js": "workspace-tools.js registers the Intel panels from its SCRIPTS table",
  "packages/slides-views/links-ui.js": "workspace-tools.js registers the Intel panels from its SCRIPTS table",
  "packages/collab-ui/collab-pair.js": "collab-presence.js registers the live-session renderers in a loop",
};

// Reads in a function that only a host without a page calls, which loads the code itself.
const HEADLESS = {"kernel/runtime/atrium-api.js|WaffleHeadlessKeeper": "headless(): the MCP server's script process and the tests load the keeper"};

const {eager, EAGER, modulesOf, defined, readsIn, scripts, exportsOf, memberCalls} = closure(), off = offPage();
let parsed = 0;
// "file|Global" -> the lines of its dereferences outside the closure; "file|Global.member" -> the lines
// of its calls of a member that module does not export (exportsOf in tests/support/app-scripts.cjs).
const found = new Map();
const noContext = [];
for (const f of scripts) {
  const isEager = eager.includes(f), mods = modulesOf.get(f) || [];
  if (!isEager && !mods.length) { noContext.push(f); continue; }
  if (!/\bWaffle[A-Z0-9]|\bCFB\b/.test(source(f))) continue;
  parsed++;
  const own = definedBy(f), contexts = mods.map(n => closure().loads([n]));
  const available = name => own.has(name) || EAGER.has(name) || HOST[name] && !defined.has(name) || !isEager && contexts.every(c => c.has(name));
  for (const r of readsIn(f).list) {
    // A guarded read takes another path; one of a global no app script defines can only ever take it.
    if (r.use !== "deref" && defined.has(r.name) || r.loaded || available(r.name)) continue;
    const key = f + "|" + r.name;
    if (HEADLESS[key]) continue;
    found.set(key, [...found.get(key) || [], r.line]);
  }
  for (const c of memberCalls(f)) { const key = f + "|" + c.name + "." + c.member; found.set(key, [...found.get(key) || [], c.line]); }
}

// ---- The ratchet -----------------------------------------------------------------------------
// The smallest module that loads a file, or a global: its own module rather than one that depends on it.
const smallest = list => [...list].sort((a, b) => L.files([a]).length - L.files([b]).length)[0];
const moduleOf = name => registered(name) ? name : smallest(L.modules().filter(m => L.files([m]).some(f => definedBy(f).has(name))));
const {over, fallen} = settle(BASELINE, new Map([...found].map(([key, lines]) => [key, lines.length])), update);
// The globals whose exports include member.
const exporters = member => [...defined].filter(name => /^Waffle/.test(name) && exportsOf(name)?.has(member));
const problems = over.map(({key, n, known}) => {
  const [f, name] = key.split("|"), lines = found.get(key);
  if (name.includes(".")) {
    const [global, member] = name.split("."), others = exporters(member);
    return "app/" + f + ":" + lines.join(", :") + " calls " + name + ", which " + global + " does not export" + (known ? " (" + n + ", baseline " + known + ")" : "") +
      ": the call throws, or always takes its fallback path. " +
      (!others.length ? "No module exports " + member + "." : others.length <= 3 ? others.join(" and ") + " export" + (others.length > 1 ? "" : "s") + " " + member + "." : "");
  }
  const mods = modulesOf.get(f) || [], owner = moduleOf(name);
  const where = eager.includes(f) ? "an eager script, so it can count only on the other eager scripts"
    : "loaded by " + mods.join(", ") + ", whose closure in app/lazy.js does not load it";
  const fix = !defined.has(name) ? "No app script defines " + name + ": fix the name, or list it in HOST if a native host injects it."
    : !owner ? "No registered module loads " + name + ": register one in app/lazy.js."
    : (eager.includes(f) ? "" : "Add " + owner + " to the deps of " + smallest(mods) + " in app/lazy.js if every use needs it, or ") +
      "await WaffleLazy.need(\"" + owner + "\") on this path before the read.";
  // Without a baseline every line is new; with one, the new dereference is among the file's lines.
  return "app/" + f + ":" + lines.join(", :") + (defined.has(name) ? " dereference" : " read") + (lines.length > 1 ? "s " : " ") + name +
    (known ? " (" + n + ", baseline " + known + ")" : "") + "; the file is " + where + ". " + fix;
});
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
if (fallen.length) assert.fail(lower(fallen));

// ---- App scripts the check cannot see run ------------------------------------------------------
const unseen = noContext.filter(f => !off.has(f) && !f.startsWith("extensions/") && !ELSEWHERE[f]).map(f => "app/" + f +
  " runs in no page context, worker list or headless module table: register it in app/lazy.js (or with a literal L.register call), list it where it loads, or add it to ELSEWHERE in tests/core/module-closure.cjs with where it loads.");
assert.deepEqual(unseen, [], "\n" + unseen.join("\n"));
const stale = Object.keys(ELSEWHERE).filter(f => !noContext.includes(f) || off.has(f));
assert.deepEqual(stale, [], "ELSEWHERE entries the check now sees, or that no longer exist: remove them");

// ---- The workers of the design (a release, extensions' engine calls) and of the Assembly tab ------
// Each runs the scripts of its lists and nothing else, where require() is not there to load a missing one.
{
  // Read only by code that no output reaches: dialogs and commands, the editor's own steps, and jobs the page makes.
  const PAGE = new Set(["WafflePCB", "WaffleCanvas", "WaffleCamera", "WaffleKeymap", "WaffleNavCommon", "WaffleShell", "WaffleLazy", "WaffleEngine",
    "WaffleProjectSession", "WaffleJournal", "WaffleSchPlace", "WaffleEditSelection", "WaffleSourceFile", "WaffleTranslatorProvenance", "WaffleImport", "WaffleImportFormats",
    "WaffleUI", "WaffleUIKit", "WaffleLayer", "WafflePointerDrag", "WaffleNavHost", "WaffleIdle", "WaffleIDX", "WaffleFollow", "WaffleECOView"]);
  require("../../app/translator-worker-modules.js");
  const lists = globalThis.WaffleTranslatorWorkerModules;
  for (const listed of [lists.design, [...lists["assembly-jobs"], ...lists["assembly-fit"]], [...lists["assembly-jobs"], ...lists["assembly-release"]]]) {
    const loaded = new Set(listed.flatMap(f => [...definedBy(f)]));
    const absent = listed.flatMap(f => readsIn(f).list.filter(r => r.use === "deref" && !loaded.has(r.name) && !PAGE.has(r.name)).map(r => "app/" + f + ":" + r.line + " dereferences " + r.name));
    assert.deepEqual(absent, [], "\n" + absent.join("\n") + "\nAdd the script to the dependencies of design-jobs or of the assembly modules in mcp/board_runner.py, or its global to PAGE if no output reaches the line.");
  }
}

// ---- Suites that load app scripts by hand (a report) --------------------------------------------
// A suite that require()s app files itself can load a file that defines a global another loaded file
// dereferences outside its closure, so the suite passes where the app throws (folder-project-session.cjs
// required format-2-model.js, which hid folder-project.js's crash). Load through the app's own table instead:
// WaffleLazy.files() or the module's closure.
const {appFile} = require("../support/app-source-paths.cjs");
const tests = path.join(__dirname, ".."), app = path.join(tests, "../app");
const relative = name => path.relative(app, appFile(name)).split(path.sep).join("/");
const known = new Set(files), masked = new Map();
const walk = dir => fs.readdirSync(dir, {withFileTypes: true}).flatMap(e => e.isDirectory()
  ? e.name === "fixtures" || e.name === "node_modules" ? [] : walk(path.join(dir, e.name))
  : /\.c?js$/.test(e.name) ? [path.join(dir, e.name)] : []);
const violations = new Map(); // app file -> globals it dereferences outside its closure
for (const key of found.keys()) { const [f, name] = key.split("|"); if (!name.includes(".")) violations.set(f, [...violations.get(f) || [], name]); }
for (const suite of walk(tests)) {
  const text = String(fs.readFileSync(suite, "utf8"));
  if (!/\bapp\b|appFile/.test(text)) continue;
  // require("../../app/x/y.js"), appFile("y.js"), and names a loop passes to appFile(name + ".js").
  const loaded = new Set();
  for (const m of text.matchAll(/["'`](?:[./]*|[^"'`]*\/)app\/([\w./-]+\.js)["'`]/g)) if (known.has(m[1])) loaded.add(m[1]);
  for (const m of text.matchAll(/appFile\(\s*["'`]([\w./-]+)["'`]\s*\)/g)) loaded.add(relative(m[1]));
  if (/appFile\(\s*[A-Za-z_$][\w$.]*\s*\+\s*["'`]\.js["'`]/.test(text))
    for (const m of text.matchAll(/["'`]([\w./-]+)["'`]/g)) { const f = relative(m[1] + ".js"); if (known.has(f)) loaded.add(f); }
  let hidden = 0;
  for (const f of loaded) for (const name of violations.get(f) || []) if ([...loaded].some(g => g !== f && definedBy(g).has(name))) hidden++;
  if (hidden) masked.set(path.relative(path.join(tests, ".."), suite).split(path.sep).join("/"), hidden);
}

let total = 0; for (const lines of found.values()) total += lines.length;
console.log("module closure: " + parsed + " app files parsed, " + total + " dereferences (and reads of undefined globals) outside their closure in " + found.size + " file|global pairs (baseline); " +
  noContext.length + " app files run in no page context (" + noContext.filter(f => off.has(f)).length + " in a worker list or the headless table); " +
  masked.size + " suites load app scripts by hand that hide such a dereference" + (masked.size ? ": " + [...masked].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([s, n]) => s + " (" + n + ")").join(", ") + (masked.size > 5 ? ", …" : "") : ""));
