"use strict";
// Finds a freed ring that something still holds. A live refill frees the buffers of solutions nothing will read
// again (polygon-pour.js releaseSolutions), and a typed array of a freed buffer has length 0 and no error: a reader
// nobody thought of takes it for an empty ring. So the check asks not who reads, but what can still be reached:
//   const walk = require("../support/freed-rings.cjs");   // before the app's files are loaded
//   walk.loaded();                                        // after them
//   walk.check(roots, label);                             // after every step
// check() follows everything reachable from the roots and from every Map and Set the app made while it loaded
// (a module's own), through objects, arrays, Maps, Sets and the values of WeakMaps by their reached keys (a module's
// WeakMaps, and those reached themselves: not a finished call's, which wait for the collector), and
// throws on a typed array whose buffer was freed. GUARDED lists the only places that may hold one: each asks
// (polygon-pour.js freed) before it reads, or never reads. Add to it only with such a check in the app.
// Not followed: what a function closes over, and a WeakRef's target (areaDerived.from, which is only looked up).
// Each: the holder, the arrays of it that may be freed, why.
const GUARDED = [
  ["=>areaRegionContours\\.rings", "\\.\\d+", "a region's remembered rings (earlierRingsOf asks)"],
  ["=>areaArcRings\\.family\\.rings", "\\.\\d+", "the rings of an island's last arc scan (trueArcSteps asks)"],
  ["\\.stage3\\.\\d+\\.refs", "\\.\\d+", "the rings a spoke solve was asked with (compared by identity)"]
].map(([holder, arrays, why]) => ({holder: RegExp(holder + "$"), arrays: RegExp(holder + arrays + "$"), why}));
const {readFileSync} = require("node:fs"), text = new Map(), own = [], names = new WeakMap(), keyed = new WeakMap(), native = {Map, Set, WeakMap};
// The variable or property a collection is made for, read from the line that makes it.
function name() {
  const line = new Error().stack.split("\n")[3] || "", at = /([^( ]+):(\d+):(\d+)\)?$/.exec(line);
  if (!at || !/[\\/]app[\\/]/.test(at[1])) return null;
  let lines = text.get(at[1]);
  if (!lines) text.set(at[1], lines = readFileSync(at[1], "utf8").split("\n"));
  const own = /([\w$]+)\s*(?:\|\|)?[=:]\s*(?:[^=,;]*\|\|)?$/.exec(lines[at[2] - 1].slice(0, at[3] - 1))?.[1] || "line " + at[2];
  return {n: own, where: at[1] + " " + own};
}
for (const kind of ["Map", "Set"]) globalThis[kind] = class extends native[kind] { constructor(x) { super(x); const of = name(); if (of) own.push([this, of.n]); } };
// keyed: the named WeakMaps an object is a key of, so that a walk asks for them once. module: made while the app
// loaded, or later in the place of one that was.
let loading = true; const ofModule = new native.Set();
globalThis.WeakMap = class extends native.WeakMap {
  constructor(x) { super(x); const of = name(); if (!of) return; if (loading) ofModule.add(of.where); names.set(this, {n: "=>" + of.n, map: new WeakRef(this), module: ofModule.has(of.where)}); }
  set(k, v) { const as = names.get(this); if (as) { const list = keyed.get(k); if (!list) keyed.set(k, [as]); else if (!list.includes(as)) list.push(as); } return super.set(k, v); }
};
exports.loaded = () => { loading = false; globalThis.Map = native.Map; globalThis.Set = native.Set; };
// What the walks met, to show that they looked: guarded places with a freed ring in them.
exports.met = new Map();
// (a way is a list, last step first, and a text only when it is asked about: a board has hundreds of thousands)
const textOf = way => { const steps = []; for (; way; way = way[0]) steps.push(way[1]); return steps.reverse().join(""); };
exports.check = (roots, label) => {
  // Every way to a freed array is looked at, not the first alone. What a guarded holder has is followed last, so that a
  // way to it from elsewhere is met first.
  const seen = new native.Set(), later = [], stack = [], live = new native.Set(), waiting = new native.Map();
  const visit = (from, step, x) => {
    if (x === null || typeof x !== "object") return;
    const way = [from, step], last = (step === ".rings" || step === ".refs") && GUARDED.some(g => g.holder.test(textOf(way)));
    (last ? later : stack).push([way, x]);
  };
  for (const [n, x] of Object.entries(roots)) visit(null, n, x);
  for (const [m, n] of own) visit(null, n, m);
  for (;;) {
    const next = stack.pop() || later.pop();
    if (!next) break;
    const [way, v] = next;
    if (ArrayBuffer.isView(v) && v.buffer.detached) {
      const path = textOf(way), place = GUARDED.find(g => g.arrays.test(path));
      if (!place) throw Error(label + ": a freed ring can still be reached at " + path);
      exports.met.set(place.why, (exports.met.get(place.why) || 0) + 1);
      continue; // (what is remembered by this array is found through it alone)
    }
    if (seen.has(v)) continue;
    seen.add(v);
    for (const {n, map, module} of keyed.get(v) || []) {
      const m = map.deref();
      if (module || live.has(m)) visit(way, n, m?.get(v)); else if (m) { const l = waiting.get(m); if (l) l.push([way, v]); else waiting.set(m, [[way, v]]); }
    }
    if (v instanceof native.WeakMap) { live.add(v); for (const [at, k] of waiting.get(v) || []) visit(at, names.get(v)?.n || "=>", v.get(k)); }
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer || v instanceof WeakRef || v instanceof WeakMap || v instanceof WeakSet) continue;
    if (v instanceof native.Map) for (const [k, x] of v) { visit(way, ".key", k); visit(way, ".value", x); }
    else if (v instanceof native.Set) for (const x of v) visit(way, ".item", x);
    else if (Array.isArray(v)) { for (let k = 0; k < v.length; k++) if (typeof v[k] === "object") visit(way, "." + k, v[k]); }
    else for (const k of Object.keys(v)) visit(way, "." + k, v[k]);
  }
  return seen.size;
};
