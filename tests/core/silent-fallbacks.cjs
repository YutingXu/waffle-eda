"use strict";
// Silent fallbacks: a failure an app script hides from the user and from the tests. Three shapes:
//   dependency   a test of a module the file's closure always loads, then another path:
//                G.WaffleX?.f(x) || k, WaffleX.f ? WaffleX.f(x) : k, WaffleX.f?.(x) ?? k, if (G.WaffleX) ….
//                The module is there on every path (tests/core/module-closure.cjs), so the test can only
//                hide a renamed or removed function: the fallback value is shown instead of an error.
//                The plane planner fell back to IPC-2221 widths this way when WaffleCalc changed.
//   catch        a catch block, or a promise's .catch(e => …) handler, that neither rethrows, rejects, nor
//                reports through the app's status or notice owner (info, notify, report, toast…), and
//                says nothing about why: no comment in the block.
// A failed reload of a folder changed outside Waffle must reach the user too; the browser suite
// tests/project/browser-live-equals-cold-open.cjs checks that (synchronize() reports it, which a
// lint cannot see through the watcher's .catch(() => {})).
// Known cases are counted per file and rule in silent-fallbacks-baseline.json, which may only shrink
// (node tests/core/silent-fallbacks.cjs --update lowers counts, never raises one). A new case fails with
// its file, line and the fix: drop the test of a loaded dependency, rethrow or report the error, or say
// in a comment in the catch block why the fallback is the right result.
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh silent-fallbacks) and in ci-local.sh static.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {scan, structure, readsOf, closure, appScripts} = require("../support/app-scripts.cjs");

// Calls that put an error in front of the user, or pass it on.
const REPORT = /^(?:info|notify|notice|report|reportError|toast|warn|warning|showError|showWarning|setStatus|status|diagnostic|fail|reject|alert|announce|message)$/;
// The catch blocks and .catch() handlers of one script: [{line, kind, swallow, why}].
function catches(src) {
  const tok = scan(src), S = structure(tok), {P, I, match} = S, out = [];
  const judge = (open, close) => {
    let rethrows = false, reports = false;
    for (let j = open + 1; j < close; j++) {
      if (I(j, "throw") && S.owner[j] === S.owner[open + 1]) rethrows = true;
      if (I(j) && REPORT.test(tok[j].v) && P(j + 1, "(") || I(j) && REPORT.test(tok[j].v) && P(j + 1, "?.") && P(j + 2, "(")) reports = true;
      if (P(j, ".") && I(j + 1, "reject") || I(j, "Promise") && P(j + 1, ".") && I(j + 2, "reject")) rethrows = true;
    }
    const why = /\/\/|\/\*/.test(src.slice(tok[open].i, tok[close].i + 1));
    return {swallow: !rethrows && !reports, why};
  };
  for (let k = 0; k < tok.length; k++) {
    if (I(k, "catch") && !P(k - 1, ".")) {
      let open = k + 1;
      if (P(open, "(")) open = match[open] + 1;
      if (!P(open, "{") || !(match[open] > open)) continue;
      out.push({line: tok[k].line, kind: "catch", ...judge(open, match[open])});
    } else if (I(k, "catch") && P(k - 1, ".") && P(k + 1, "(")) {
      // .catch(e => …), .catch(() => {…}), .catch(function (e) {…}); a named handler is not judged here.
      const end = match[k + 1];
      if (!(end > k)) continue;
      let arrow = -1;
      for (let j = k + 2; j < end; j++) if (P(j, "=>")) { arrow = j; break; }
      if (arrow < 0) continue;
      const body = arrow + 1;
      const result = P(body, "{") ? judge(body, match[body]) : judge(arrow, end);
      out.push({line: tok[k].line, kind: ".catch", ...result});
    }
  }
  return out;
}

// ---- Self-test -------------------------------------------------------------------------------
{
  const got = src => catches(src).map(c => c.kind + (c.swallow ? ":swallow" : ":ok") + (c.why ? "+why" : ""));
  const cases = [
    ['try { f(); } catch { }', ["catch:swallow"]],
    ['try { f(); } catch (e) { /* the cache is optional */ }', ["catch:swallow+why"]],
    ['try { f(); } catch (e) { throw Error("x: " + e.message); }', ["catch:ok"]],
    ['try { f(); } catch (e) { host.info(e.message); }', ["catch:ok"]],
    ['try { f(); } catch (e) { return null; }', ["catch:swallow"]],
    ['try { f(); } catch (e) { const g = () => { throw e; }; }', ["catch:swallow"]],
    ['p.catch(() => {}); p.catch(e => notify("diagnostic", e)); p.catch(() => null); p.catch(reject); p.catch(e => { /* gone */ })',
      [".catch:swallow", ".catch:ok", ".catch:swallow", ".catch:swallow+why"]],
  ];
  for (const [src, want] of cases) assert.deepEqual(got(src), want, src);
}

// Conditional uses of a module the file's closure always loads, from module-closure's reads:
// [{name, line, shape}]. available(name): whether every path to the file loads the global.
function dependencyTests(src, file, loads, available) {
  const {tok, S, list} = readsOf(src, file, loads), {P, I} = S, out = [];
  // if (!G.WaffleX && typeof require === "function") require("./x.js"): loading for Node, not a fallback.
  const forNode = r => { for (let j = r.start; j < tok.length && tok[j].line === r.line; j++) if (I(j, "require")) return true; return false; };
  for (const r of list) {
    if (!(r.loaded || available(r.name)) || forNode(r)) continue;
    const k = r.k, member = P(k + 1, ".") && I(k + 2);
    let shape = null;
    if (r.use === "guarded") shape = "tests " + r.name;
    else if (member && P(k + 3, "?.") && P(k + 4, "(")) shape = r.name + "." + tok[k + 2].v + "?.()";
    else if (member && tok[k + 3]?.t === "p" && ["?", "&&", "||", "??"].includes(tok[k + 3].v) && !P(k + 4, "(")) shape = "tests " + r.name + "." + tok[k + 2].v;
    else if (member && I(r.start - 1, "typeof")) shape = "typeof " + r.name + "." + tok[k + 2].v;
    if (shape) out.push({name: r.name, line: r.line, shape, member: (P(k + 1, ".") || P(k + 1, "?.")) && I(k + 2) ? tok[k + 2].v : null});
  }
  return out;
}
{
  const loads = () => ({has: () => false}), all = () => true;
  const got = src => dependencyTests("const G = globalThis;\n" + src, "x.js", loads, all).map(r => r.shape);
  assert.deepEqual(got('G.WaffleA?.f(x) || k; WaffleB.f ? WaffleB.f(x) : k; WaffleC.f?.(x) ?? k; if (G.WaffleD) G.WaffleD.f(); typeof WaffleE.f === "function"; WaffleF.f(x)'),
    ["tests WaffleA", "tests WaffleB.f", "WaffleC.f?.()", "tests WaffleD", "tests WaffleD", "typeof WaffleE.f"]);
  assert.deepEqual(got('if (!G.WaffleA && typeof require === "function") require("./a.js");'), []);
}

// ---- The app ---------------------------------------------------------------------------------
const {files, source, definedBy} = appScripts();
const {eager, EAGER, modulesOf, loads} = closure();
const update = typeof process !== "undefined" && process.argv?.includes("--update");
const BASELINE = path.join(__dirname, "silent-fallbacks-baseline.json");
// Tests of a loaded module that are right by design, "file|Global" or "*|Global", with the reason.
const ALLOW = {
  "*|WaffleEngine": "the Rust/WebAssembly kernels are an optional accelerator; callers test for each kernel",
};
const found = new Map(), cases = new Map(); // "file|rule" -> count, every case
const add = (f, rule, c) => { const key = f + "|" + rule; found.set(key, (found.get(key) || 0) + 1); cases.set(key, [...cases.get(key) || [], c]); };
let parsed = 0;
for (const f of files) {
  const src = source(f);
  // Generated bundles repeat their sources (scripts/bundle-worker.py, build-engine.py); vendored code is not ours.
  if (f.includes("/vendor/") || /^(?:"use strict";\s*)?\/\/ Generated by /.test(src) || !/\bcatch\b|\bWaffle[A-Z0-9]/.test(src)) continue;
  parsed++;
  for (const c of catches(src)) if (c.swallow && !c.why) add(f, c.kind, c);
  const isEager = eager.includes(f), mods = modulesOf.get(f) || [];
  if (!isEager && !mods.length) continue; // a worker or extension script: no page closure to test against
  const own = definedBy(f), contexts = mods.map(n => loads([n]));
  const available = name => !own.has(name) && !ALLOW["*|" + name] && !ALLOW[f + "|" + name] &&
    (EAGER.has(name) || !isEager && contexts.every(c => c.has(name)));
  for (const d of dependencyTests(src, f, loads, available)) add(f, "dependency", d);
}

// ---- The ratchet -----------------------------------------------------------------------------
const baseline = JSON.parse(String(fs.readFileSync(BASELINE, "utf8"))), known = baseline.counts;
const FIX = {
  dependency: c => (c ? c.shape + ", which this file's closure always loads," : "a test of a module this file's closure always loads:") + " the test can only hide a renamed or removed function behind another value. Call it directly; if the module is optional by design, list it in ALLOW in tests/core/silent-fallbacks.cjs with the reason.",
  catch: () => "a catch block that neither rethrows nor reports the error, and says nothing about why. Rethrow it, report it through the status or notice owner (info, notify, report), or say in a comment in the block why the fallback is the right result.",
  ".catch": () => "a .catch() handler that drops the error without a word. Let it reach the caller, report it, or say in a comment in the handler why it may be dropped."
};
const problems = [];
for (const [key, n] of found) {
  if (n <= (known[key] || 0)) continue;
  const [f, rule] = key.split("|"), list = cases.get(key), lines = list.map(x => x.line + (x.shape ? " (" + x.shape + ")" : ""));
  // Without a baseline every case is new; with one, the new case is among the file's lines.
  problems.push(known[key]
    ? "app/" + f + ": " + n + " cases, baseline " + known[key] + ", at lines " + lines.join(", ") + ": " + FIX[rule]()
    : list.map(c => "app/" + f + ":" + c.line + ": " + FIX[rule](c)).join("\n"));
}
const fallen = Object.entries(known).filter(([key, n]) => (found.get(key) || 0) < n).map(([key, n]) => key + " " + n + " -> " + (found.get(key) || 0));
if (update && fallen.length) {
  const counts = Object.fromEntries(Object.entries(known).map(([key, n]) => [key, Math.min(n, found.get(key) || 0)]).filter(([, n]) => n));
  fs.writeFileSync(BASELINE, JSON.stringify({...baseline, counts}, null, 1) + "\n");
  console.log("silent fallbacks: lowered " + fallen.length + " baseline counts");
} else assert.deepEqual(fallen, [], "\nFewer than the baseline: lower it (node tests/core/silent-fallbacks.cjs --update).\n" + fallen.join("\n"));
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
const totals = {};
for (const [key, n] of found) { const rule = key.split("|")[1]; totals[rule] = (totals[rule] || 0) + n; }
console.log("silent fallbacks: " + parsed + " app files parsed; " + Object.entries(totals).map(([rule, n]) => n + " " + rule).join(", ") + " (baseline)");
