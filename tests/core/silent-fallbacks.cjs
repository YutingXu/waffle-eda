"use strict";
// Silent fallbacks: a failure an app script hides from the user and from the tests. Three shapes:
//   dependency   a test of a module the file's closure always loads, then another path:
//                G.WaffleX?.f(x) || k, WaffleX.f ? WaffleX.f(x) : k, WaffleX.f?.(x) ?? k, if (WaffleX.f) …,
//                if (G.WaffleX) …. The module is there on every path (tests/core/module-closure.cjs), so the
//                test can only hide a renamed or removed function: the fallback value is shown instead of an
//                error. The plane planner fell back to IPC-2221 widths this way when WaffleCalc changed.
//                Only files that load in the page alone count: a file in a worker list or the headless
//                module table (offPage in tests/support/app-scripts.cjs) runs where the module may be absent
//                (the plane planner is one; tests/core/module-closure.cjs covers its reads).
//   catch        a catch block that neither rethrows, rejects, nor reports through the app's status or notice
//                owner (info, notify, report, toast…; console does not count), and gives no reason.
//   .catch       the same for a promise's rejection handler: .catch(e => …), .catch(function (e) {…}),
//                .catch(noop) where noop does nothing, and the second argument of .then(ok, e => …), in
//                every optional-call spelling (p?.catch(…), p.catch?.(…), p?.then?.(ok, …)).
// A reason is a comment in the handler, or on the line it ends, from a fixed vocabulary (SILENT):
//   // silent: optional-cache        a cache or memo that is rebuilt when missing
//   // silent: best-effort-cleanup   releasing, closing or deleting something already being dropped
//   // silent: probe                 a try whose failure is the answer (feature or format detection)
//   // silent: cancelled             the user or a newer request cancelled the work
// A failed reload of a folder changed outside Waffle must reach the user too; the browser suite
// tests/project/browser-live-equals-cold-open.cjs checks that (synchronize() reports it, which a lint
// cannot see through the watcher's .catch(() => {})).
// Known cases are counted per file and rule in silent-fallbacks-baseline.json, which may only shrink
// (tests/support/ratchet.cjs; node tests/support/ratchet.cjs --update … lowers counts, never raises
// one). A new case fails with its file, line and the fix.
// Runs under Node and in ci-local.sh static (the JavaScriptCore shim cannot list mcp/).
const assert = require("node:assert/strict");
const path = require("node:path");
const {scan, structure, readsOf, closure, offPage, appScripts} = require("../support/app-scripts.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

// Calls that put an error in front of the user, or pass it on. warn() is not one: no owner reports it.
const REPORT = /^(?:info|notify|notice|report|reportError|toast|showError|showWarning|setStatus|status|diagnostic|fail|reject|alert|announce|message)$/;
const REASON = "(?:\\/\\/|\\/\\*)\\s*silent:\\s*(?:optional-cache|best-effort-cleanup|probe|cancelled)\\b";
const SILENT = new RegExp(REASON), TRAILING = new RegExp("^[\\s);,]*" + REASON);
// The catch blocks and promise rejection handlers of one script: [{line, kind, swallow, why}].
function catches(src, parsed) {
  const {tok, S} = parsed || (t => ({tok: t, S: structure(t)}))(scan(src)), {P, I, match} = S, out = [];
  // The reason is in the handler (tokens from..to), or right after it on the line it ends.
  const reason = (from, to) => { const e = src.indexOf("\n", tok[to].i);
    return SILENT.test(src.slice(tok[from].i, tok[to].i + 1)) || TRAILING.test(src.slice(tok[to].i + 1, e < 0 ? src.length : e)); };
  const judge = (open, close) => {
    let rethrows = false, reports = false;
    for (let j = open + 1; j < close; j++) {
      if (I(j, "throw") && S.owner[j] === S.owner[open + 1]) rethrows = true;
      if (I(j) && REPORT.test(tok[j].v) && (P(j + 1, "(") || P(j + 1, "?.") && P(j + 2, "(")) && !(P(j - 1, ".") && I(j - 2, "console"))) reports = true;
      if (P(j, ".") && I(j + 1, "reject") || I(j, "Promise") && P(j + 1, ".") && I(j + 2, "reject")) rethrows = true;
    }
    return {swallow: !rethrows && !reports, why: reason(open, close)};
  };
  const fnAt = new Map(S.fns.map(f => [f.s, f]));
  const arrowOf = f => { for (let j = f.s; j <= f.e; j++) if (P(j, "=>")) return j; return -1; };
  // A function that does nothing: () => {}, () => null, function () {}, function () { return; }.
  const empty = f => {
    const body = P(f.e, "}") && match[f.e] > f.s ? [match[f.e] + 1, f.e] : null;
    if (body) return body[0] === body[1] || I(body[0], "return") && (body[1] - body[0] === 1 || body[1] - body[0] === 2 && P(body[0] + 1, ";"));
    const arrow = arrowOf(f);
    return arrow >= 0 && f.e === arrow + 1 && (I(f.e, "null") || I(f.e, "undefined") || I(f.e, "false") || tok[f.e].t === "num" || tok[f.e].t === "str");
  };
  const noops = new Set(S.fns.filter(f => f.kind === "named" && !f.cls && empty(f)).flatMap(f => f.names.filter(n => n[0] !== ".")));
  // The handler that starts at token a (an argument): a function to judge, or a no-op by name.
  const handler = (a, line) => {
    const f = fnAt.get(a);
    if (f && !f.cls) {
      const arrow = arrowOf(f);
      const blockBody = P(f.e, "}") && match[f.e] > f.s && (arrow < 0 || match[f.e] === arrow + 1);
      out.push({line, kind: ".catch", ...(blockBody ? judge(match[f.e], f.e) : judge(arrow, f.e + 1))});
    } else if (I(a) && noops.has(tok[a].v) && (P(a + 1, ")") || P(a + 1, ","))) {
      out.push({line, kind: ".catch", swallow: true, why: reason(a, P(a + 1, ")") ? a + 1 : a)});
    }
  };
  for (let k = 0; k < tok.length; k++) {
    if (I(k, "catch") && !P(k - 1, ".") && !P(k - 1, "?.")) {
      let open = k + 1;
      if (P(open, "(")) open = match[open] + 1;
      if (!P(open, "{") || !(match[open] > open)) continue;
      out.push({line: tok[k].line, kind: "catch", ...judge(open, match[open])});
    } else if ((P(k - 1, ".") || P(k - 1, "?.")) && (I(k, "catch") || I(k, "then"))) {
      const open = P(k + 1, "?.") ? k + 2 : k + 1; // x.catch(…), x?.catch(…), x.catch?.(…), x?.catch?.(…)
      if (!P(open, "(") || !(match[open] > open)) continue;
      if (I(k, "catch")) { handler(open + 1, tok[k].line); continue; }
      // .then(ok, onRejected): the second argument.
      for (let j = open + 1; j < match[open]; j++) {
        if (match[j] > j && (P(j, "(") || P(j, "[") || P(j, "{"))) j = match[j];
        else if (P(j, ",")) { handler(j + 1, tok[k].line); break; }
      }
    }
  }
  return out;
}

// ---- Self-test -------------------------------------------------------------------------------
{
  const got = src => catches(src).map(c => c.kind + (c.swallow ? ":swallow" : ":ok") + (c.why ? "+why" : ""));
  const cases = [
    ['try { f(); } catch { }', ["catch:swallow"]],
    ['try { f(); } catch (e) { /* the cache is optional */ }', ["catch:swallow"]],
    ['try { f(); } catch (e) { /* silent: optional-cache */ }', ["catch:swallow+why"]],
    ['try { f(); } catch { x = "https://example.invalid"; }', ["catch:swallow"]],
    ['try { f(); } catch (e) { throw Error("x: " + e.message); }', ["catch:ok"]],
    ['try { f(); } catch (e) { host.info(e.message); }', ["catch:ok"]],
    ['try { f(); } catch (e) { console.warn(e); } try { g(); } catch (e) { warn(e); }', ["catch:swallow", "catch:swallow"]],
    ['try { f(); } catch (e) { return null; }', ["catch:swallow"]],
    ['try { f(); } catch (e) { const g = () => { throw e; }; }', ["catch:swallow"]],
    ['p.catch(() => {}); p.catch(e => notify("diagnostic", e)); p.catch(() => null); p.catch(reject); p.catch(e => { /* silent: cancelled */ })',
      [".catch:swallow", ".catch:ok", ".catch:swallow", ".catch:swallow+why"]],
    ['p.catch(() => {}); // silent: best-effort-cleanup\np.catch(function () { return null; }); p.catch(function (e) { report(e); })',
      [".catch:swallow+why", ".catch:swallow", ".catch:ok"]],
    ['const ignore = () => {}; function nothing() {} p.catch(ignore); q.catch(nothing); r.catch(handle);', [".catch:swallow", ".catch:swallow"]],
    ['p.then(v => v, () => null); p.then(v => v, e => info(e.message)); p.then(f(a, b), g)', [".catch:swallow", ".catch:ok"]],
    // The optional-call spellings: a promise that may be missing, or whose catch may be.
    ['p?.catch(() => {}); p.catch?.(() => {}); G.WaffleLazy?.need?.("X")?.catch?.(() => {}); p?.catch?.(e => host.info(e.message))',
      [".catch:swallow", ".catch:swallow", ".catch:swallow", ".catch:ok"]],
    ['p?.then?.(ok, () => {}); p.then?.(ok, e => report(e)); p?.then?.(ok); const noop = () => {}; q?.catch?.(noop); r.then?.(ok, noop)',
      [".catch:swallow", ".catch:ok", ".catch:swallow", ".catch:swallow"]],
  ];
  for (const [src, want] of cases) assert.deepEqual(got(src), want, src);
}

// Conditional uses of a module the file's closure always loads, from module-closure's reads:
// [{name, line, shape}]. available(name): whether every path to the file loads the global.
function dependencyTests({tok, S, test, list}, available) {
  const {P, I} = S, out = [];
  // Each test counts once, where it is: a read an earlier test covers is not a test itself. A test that
  // loads the file for Node (r.forNode, see readsOf) is not a fallback.
  for (const r of list) {
    if (!(r.loaded || available(r.name)) || r.forNode) continue;
    const k = r.k, member = P(k + 1, ".") && I(k + 2);
    let shape = null;
    if (r.test) shape = "tests " + r.name;
    else if (member && P(k + 3, "?.") && P(k + 4, "(")) shape = r.name + "." + tok[k + 2].v + "?.()";
    else if (member && test(r.start, k + 2)) shape = (I(r.start - 1, "typeof") ? "typeof " : "tests ") + r.name + "." + tok[k + 2].v;
    if (shape) out.push({name: r.name, line: r.line, shape});
  }
  return out;
}
{
  const all = () => true;
  const got = src => dependencyTests(readsOf("const G = globalThis;\n" + src, "x.js", () => ({has: () => false})), all).map(r => r.shape);
  assert.deepEqual(got('G.WaffleA?.f(x) || k; WaffleB.f ? WaffleB.f(x) : k; WaffleC.f?.(x) ?? k; if (G.WaffleD) G.WaffleD.f(); typeof WaffleE.f === "function"; WaffleF.f(x)'),
    ["tests WaffleA", "tests WaffleB.f", "WaffleC.f?.()", "tests WaffleD", "typeof WaffleE.f"]);
  assert.deepEqual(got('if (G.WaffleA.f) G.WaffleA.f(); if (!WaffleB.g) return;'), ["tests WaffleA.f", "tests WaffleB.g"]);
  assert.deepEqual(got('if (!G.WaffleA && typeof require === "function") require("./a.js");'), []);
  // save-cache.js after #452: a Node load, then a direct call in a local arrow function; and a read after a test.
  assert.deepEqual(got('if (!G.WaffleA && typeof require === "function") require("./a.js");\nconst hash = s => WaffleA.f(s);'), []);
  assert.deepEqual(got('if (!G.WaffleB) return;\nG.WaffleB.f();'), ["tests WaffleB"]);
}

// ---- The app ---------------------------------------------------------------------------------
const {files, source, definedBy} = appScripts();
const {eager, EAGER, modulesOf, loads, readsIn, scripts} = closure(), off = offPage();
const update = process.argv.includes("--update");
const BASELINE = path.join(__dirname, "silent-fallbacks-baseline.json");
// Tests of a loaded module that are right by design, "file|Global" or "*|Global", with the reason.
const ALLOW = {
  "*|WaffleEngine": "the Rust/WebAssembly kernels are an optional accelerator; callers test for each kernel",
  "shell/loader-workers/job-host.js|WaffleDiagnostics": "its performance recorder is null until someone records",
  "packages/history-diff-merge/history-session.js|WaffleLazy": "the MCP server runs these commands too, and its runner loads the code",
  "packages/translator-worker/translator-jobs.js|WaffleLazy": "standalone worker tests load translator-jobs on an http:// URL without app/lazy.js; the Wasm engine is optional",
  "packages/ai-assistant/agent-mcp-bridge.js|WafflePCBEdit": "standalone headless callers may omit pcb-edit; missing placeAll throws an explicit unavailable RPC error",
};
const found = new Map(), cases = new Map(); // "file|rule" -> count, every case
const add = (f, rule, c) => { const key = f + "|" + rule; found.set(key, (found.get(key) || 0) + 1); cases.set(key, [...cases.get(key) || [], c]); };
let parsed = 0;
for (const f of scripts) { // the app scripts and index.html's inline scripts
  const src = source(f);
  // Generated bundles repeat their sources (scripts/bundle-worker.py, build-engine.py); vendored code is not ours.
  if (f.includes("/vendor/") || /^(?:"use strict";\s*)?\/\/ Generated by /.test(src) || !/\bcatch\b|\bthen\b|\bWaffle[A-Z0-9]/.test(src)) continue;
  parsed++;
  const reads = readsIn(f);
  for (const c of catches(src, reads)) if (c.swallow && !c.why) add(f, c.kind, c);
  const isEager = eager.includes(f), mods = modulesOf.get(f) || [];
  if (!isEager && !mods.length || off.has(f)) continue; // runs outside the page too, where the module may be absent
  const own = definedBy(f), contexts = mods.map(n => loads([n]));
  const available = name => !own.has(name) && !ALLOW["*|" + name] && !ALLOW[f + "|" + name] &&
    (EAGER.has(name) || !isEager && contexts.every(c => c.has(name)));
  for (const d of dependencyTests(reads, available)) add(f, "dependency", d);
}

// ---- The ratchet -----------------------------------------------------------------------------
const FIX = {
  dependency: c => (c ? c.shape + ", which this file's closure always loads," : "a test of a module this file's closure always loads:") + " the test can only hide a renamed or removed function behind another value. Call it directly; if the module is optional by design, list it in ALLOW in tests/core/silent-fallbacks.cjs with the reason.",
  catch: () => "a catch block that neither rethrows nor reports the error. Rethrow it, report it through the status or notice owner (info, notify, report), or give the reason: // silent: optional-cache, best-effort-cleanup, probe or cancelled.",
  ".catch": () => "a promise rejection handler that drops the error. Let it reach the caller, report it, or give the reason: // silent: optional-cache, best-effort-cleanup, probe or cancelled."
};
const {over, fallen} = settle(BASELINE, found, update);
const problems = over.map(({key, n, known}) => {
  const [f, rule] = key.split("|"), list = cases.get(key), lines = list.map(x => x.line + (x.shape ? " (" + x.shape + ")" : ""));
  // Without a baseline every case is new; with one, the new case is among the file's lines.
  return known
    ? "app/" + f + ": " + n + " cases, baseline " + known + ", at lines " + lines.join(", ") + ": " + FIX[rule]()
    : list.map(c => "app/" + f + ":" + c.line + ": " + FIX[rule](c)).join("\n");
});
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
if (fallen.length) assert.fail(lower(fallen));
const totals = {};
for (const [key, n] of found) { const rule = key.split("|")[1]; totals[rule] = (totals[rule] || 0) + n; }
console.log("silent fallbacks: " + parsed + " app files parsed; " + Object.entries(totals).map(([rule, n]) => n + " " + rule).join(", ") + " (baseline)");
