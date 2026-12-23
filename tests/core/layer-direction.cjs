"use strict";
// Layer direction: app/ is layered shared, kernel, shell, packages, and a script may use its own layer and the
// ones before it. A kernel that needs a package to run keeps that package from ever being replaced.
// Checked for app/shared and app/kernel. The shell still starts package features by name, because there is no
// registry to ask instead; its uses are only counted in the last line.
// A use is, in the script's code (comments do not count):
//   - a Waffle* global that only a later layer defines, however it is reached or guarded (G.WaffleX?.f());
//   - the name of such a global as a whole string (WaffleLazy.need("WaffleX"), globalThis["WaffleX"]);
//   - a string that is, or starts, a path into a later layer (require("../../packages/x/y.js"), "../../packages/" + x).
// A value a later layer hands over (an argument, a callback, a provider it registers) is not a use: that is the way
// out, together with moving what both layers need down.
// Not seen: a member a later layer adds to a kernel object, a path in a template string with ${…}, deps in app/lazy.js,
// and files loaded through a list that a script at the app root holds (translator-worker-modules.js).
// Today's uses are counted per file and target in layer-direction-baseline.json, which may only shrink
// (tests/support/ratchet.cjs).
const assert = require("node:assert/strict");
const path = require("node:path");
const {appScripts, scan, GLOBAL} = require("../support/app-scripts.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

const LAYERS = ["shared", "kernel", "shell", "packages"], ENFORCED = ["shared", "kernel"];
const layerOf = file => LAYERS.indexOf(file.split("/")[0]); // -1: a script at the app root, in no layer
const PATH = /^(?:\.{0,2}\/)*(?:app\/)?((?:shared|kernel|shell|packages)\/[\w./?=-]*)$/;
// Globals a later layer also defines, with the reason.
const REDEFINED = {WaffleUndoStore: "workers that keep no undo put an inert one in its place"};

// The globals a parsed script defines: G.WaffleX = …, var WaffleX, function WaffleX. A const is the script's own.
const defines = tok => tok.filter((t, k) => t.t === "id" && GLOBAL.test(t.v) &&
  (tok[k - 1]?.v === "." && ["=", "??=", "||="].includes(tok[k + 1]?.v) || ["var", "function"].includes(tok[k - 1]?.v))).map(t => t.v);
// Global -> the first layer that defines it, and the globals a checked layer and a later one both define.
function homesOf(definitions) {
  const homes = new Map(), twice = new Set();
  for (const [name, layer] of definitions) {
    const known = homes.get(name) ?? layer, first = Math.min(known, layer);
    if (known !== layer && ENFORCED.includes(LAYERS[first])) twice.add(name);
    homes.set(name, first);
  }
  return {homes, twice};
}
// The uses of later layers in one parsed script: target -> its lines.
function upward(tok, layer, homes) {
  const uses = new Map();
  for (const {t, v, line} of tok) {
    const file = t === "str" ? PATH.exec(v)?.[1] : null;
    if (file ? layerOf(file) > layer : (t === "id" || t === "str") && homes.get(v) > layer) uses.set(file || v, [...uses.get(file || v) || [], line]);
  }
  return uses;
}

// ---- Self-test -------------------------------------------------------------------------------
{
  const homes = new Map([["WaffleShared", 0], ["WaffleKernel", 1], ["WaffleShell", 2], ["WafflePackage", 3]]);
  const of = (src, layer = "kernel") => [...upward(scan(src), LAYERS.indexOf(layer), homes)].map(([t, l]) => t + ":" + l.join());
  assert.deepEqual(of("WafflePackage.f();\nglobalThis.WafflePackage?.g(); const {WaffleShell} = globalThis;"), ["WafflePackage:1,2", "WaffleShell:2"]);
  assert.deepEqual(of("const A = 1, G = globalThis; G.WafflePackage.f(); (root => root.WaffleShell.f())(globalThis);"), ["WafflePackage:1", "WaffleShell:1"]);
  assert.deepEqual(of("WaffleKernel.f(); WaffleShared.f(); WaffleUnknown.f(); // WafflePackage.f()\n/* packages/a/b.js */"), []);
  assert.deepEqual(of("need('WafflePackage'); G[\"WaffleShell\"]; say('WafflePackage is missing');"), ["WafflePackage:1", "WaffleShell:1"]);
  assert.deepEqual(of("require('../../packages/a/b.js'); load(['shell/c/d', 'kernel/e/f']); say('see packages/a');"), ["packages/a/b.js:1", "shell/c/d:1"]);
  assert.deepEqual(of("load('../../shell/' + n); load('app/packages/b.js?v=2');"), ["shell/:1", "packages/b.js?v=2:1"]);
  assert.deepEqual(of("WafflePackage.f(); WaffleShell.f(); WaffleKernel.f();", "shell"), ["WafflePackage:1"]);
  assert.deepEqual(of("WaffleKernel.f(); WaffleShared.f();", "shared"), ["WaffleKernel:1"]);
  assert.deepEqual(of("function f(provider) { provider.f(); } globalThis.WaffleKernel = {f};"), []);
  assert.deepEqual(defines(scan("G.WaffleA = {}; self.WaffleB ??= 1; function WaffleC() {} var WaffleD = 1;")), ["WaffleA", "WaffleB", "WaffleC", "WaffleD"]);
  assert.deepEqual(defines(scan("// G.WaffleA = 1\nsay('G.WaffleB = 1'); const WaffleC = G.WaffleC; G.WaffleD.f = 1; G.WaffleE === 1;")), []);
  const both = homesOf([["WaffleA", 3], ["WaffleA", 1], ["WaffleB", 2], ["WaffleB", 3], ["WaffleC", 1], ["WaffleC", 1]]);
  assert.deepEqual([[...both.homes], [...both.twice]], [[["WaffleA", 1], ["WaffleB", 2], ["WaffleC", 1]], ["WaffleA"]]);
}

// ---- The app ---------------------------------------------------------------------------------
const {files, source} = appScripts();
const scripts = files.filter(f => layerOf(f) >= 0).map(f => ({f, layer: layerOf(f), tok: scan(source(f))}));
const {homes, twice} = homesOf(scripts.flatMap(({layer, tok}) => defines(tok).map(name => [name, layer])));
assert.deepEqual([...twice].sort(), Object.keys(REDEFINED).sort(),
  "Globals that app/shared or app/kernel and a later layer both define, against REDEFINED in this check. A stand-in for a later layer's global hides every use of it: let that layer hand the value over instead.");
const BASELINE = path.join(__dirname, "layer-direction-baseline.json"), update = process.argv.includes("--update");
const found = new Map(), total = Object.fromEntries(LAYERS.map(l => [l, 0]));
for (const {f, layer, tok} of scripts) for (const [target, lines] of upward(tok, layer, homes)) {
  total[LAYERS[layer]] += lines.length;
  if (ENFORCED.includes(LAYERS[layer])) found.set(f + "|" + target, lines);
}

// ---- The ratchet -----------------------------------------------------------------------------
const {over, fallen} = settle(BASELINE, new Map([...found].map(([key, lines]) => [key, lines.length])), update);
const problems = over.map(({key, n, known}) => {
  const [f, target] = key.split("|"), to = LAYERS[target.includes("/") ? layerOf(target) : homes.get(target)];
  return "app/" + f + ":" + [...new Set(found.get(key))].join(", :") + " uses " + target + " from app/" + to + (known ? " (" + n + " uses, baseline " + known + ")" : "") +
    "; app/" + f.split("/")[0] + " may not depend on app/" + to + ". Move what both need down, or let the caller pass it in.";
});
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
if (fallen.length) assert.fail(lower(fallen));
console.log("layer direction: " + ENFORCED.map(l => total[l] + " uses of later layers in app/" + l).join(", ") + " (baseline, " + found.size + " file|target pairs); " +
  total.shell + " in app/shell (not checked)");
