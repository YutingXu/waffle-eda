"use strict";
// Layer direction: app/ is layered shared, kernel, shell, packages, and a script may use its own layer and the
// ones before it. A kernel that needs a package to run keeps that package from ever being replaced.
// Checked for app/shared and app/kernel. The shell still starts package features by name, because there is no
// registry to ask instead; its uses are only counted in the last line.
// A use is, in the script's code (comments do not count):
//   - a read of a Waffle* global that only a later layer defines, also a guarded one (globalThis.WaffleX?.f());
//   - the name of such a global as a whole string (WaffleLazy.need("WaffleX"), globalThis["WaffleX"]);
//   - a path into a later layer in a string (require("../../packages/x/y.js"), a list of files to load).
// A value a later layer hands over (an argument, a callback, a provider it registers) is not a use: that is the way
// out, together with moving what both layers need down.
// Today's uses are counted per file and target in layer-direction-baseline.json, which may only shrink
// (tests/support/ratchet.cjs).
const assert = require("node:assert/strict");
const path = require("node:path");
const {appScripts, closure, readsOf, GLOBAL} = require("../support/app-scripts.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

const LAYERS = ["shared", "kernel", "shell", "packages"], ENFORCED = ["shared", "kernel"];
const layerOf = file => LAYERS.indexOf(file.split("/")[0]); // -1: a script at the app root, in no layer
const PATH = /^(?:\.{0,2}\/)*((?:shared|kernel|shell|packages)\/[\w./-]+)$/;

// The uses of later layers in one parsed script: target -> its lines. home(name) is the layer that defines a global.
function upward({tok, list}, layer, home) {
  const uses = new Map(), add = (target, line) => uses.set(target, [...uses.get(target) || [], line]);
  for (const r of list) if (home(r.name) > layer) add(r.name, r.line);
  for (const t of tok) {
    if (t.t !== "str") continue;
    const file = PATH.exec(t.v)?.[1];
    if (file ? layerOf(file) > layer : GLOBAL.test(t.v) && home(t.v) > layer) add(file || t.v, t.line);
  }
  return uses;
}

// ---- Self-test -------------------------------------------------------------------------------
{
  const homes = {WaffleShared: 0, WaffleKernel: 1, WaffleShell: 2, WafflePackage: 3}, home = name => homes[name] ?? -1;
  const of = (src, layer = "kernel") => [...upward(readsOf(src, "x.js", () => new Set()), LAYERS.indexOf(layer), home)].map(([t, l]) => t + ":" + l.join());
  assert.deepEqual(of("WafflePackage.f();\nglobalThis.WafflePackage?.g(); const {WaffleShell} = globalThis;"), ["WafflePackage:1,2", "WaffleShell:2"]);
  assert.deepEqual(of("WaffleKernel.f(); WaffleShared.f(); WaffleUnknown.f(); // WafflePackage.f()\n/* packages/a/b.js */"), []);
  assert.deepEqual(of("need('WafflePackage'); G[\"WaffleShell\"]; say('WafflePackage is missing');"), ["WafflePackage:1", "WaffleShell:1"]);
  assert.deepEqual(of("require('../../packages/a/b.js'); load(['shell/c/d', 'kernel/e/f']); say('see packages/a');"), ["packages/a/b.js:1", "shell/c/d:1"]);
  assert.deepEqual(of("WafflePackage.f(); WaffleShell.f(); WaffleKernel.f();", "shell"), ["WafflePackage:1"]);
  assert.deepEqual(of("WaffleKernel.f(); WaffleShared.f();", "shared"), ["WaffleKernel:1"]);
  assert.deepEqual(of("function f(provider) { provider.f(); } globalThis.WaffleKernel = {f};"), []);
}

// ---- The app ---------------------------------------------------------------------------------
const {files, definedBy} = appScripts(), {readsIn} = closure();
// A global that several layers define belongs to the first of them.
const homes = new Map();
for (const f of files) if (layerOf(f) >= 0) for (const name of definedBy(f)) homes.set(name, Math.min(homes.get(name) ?? LAYERS.length, layerOf(f)));
const home = name => homes.get(name) ?? -1;
const BASELINE = path.join(__dirname, "layer-direction-baseline.json"), update = process.argv.includes("--update");
const found = new Map(), total = Object.fromEntries(LAYERS.map(l => [l, 0]));
for (const f of files) {
  const layer = layerOf(f);
  if (layer < 0 || layer === LAYERS.length - 1) continue; // nothing comes after the last layer
  for (const [target, lines] of upward(readsIn(f), layer, home)) {
    total[LAYERS[layer]] += lines.length;
    if (ENFORCED.includes(LAYERS[layer])) found.set(f + "|" + target, lines);
  }
}

// ---- The ratchet -----------------------------------------------------------------------------
const {over, fallen} = settle(BASELINE, new Map([...found].map(([key, lines]) => [key, lines.length])), update);
const problems = over.map(({key, n, known}) => {
  const [f, target] = key.split("|"), to = LAYERS[target.includes("/") ? layerOf(target) : home(target)];
  return "app/" + f + ":" + found.get(key).join(", :") + " uses " + target + " from app/" + to + (known ? " (" + n + ", baseline " + known + ")" : "") +
    "; app/" + f.split("/")[0] + " may not depend on app/" + to + ". Move what both need down, or let the caller pass it in.";
});
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
if (fallen.length) assert.fail(lower(fallen));
console.log("layer direction: " + ENFORCED.map(l => total[l] + " uses of later layers in app/" + l).join(", ") + " (baseline, " + found.size + " file|target pairs); " +
  total.shell + " in app/shell (not checked)");
