"use strict";
// The connection lines' hit index (canvas.js saveConnectivity) follows a new list of airwires that keeps
// most of the last one's wires: the wires that went are taken out and those that came put in, each at its
// place in the new list, instead of the index being made again. Seeded random lists of a few and of
// thousands of wires, each new one keeping most wire objects of the one before (as connectivity-live.js
// keeps the wires of the nets an edit did not touch), some moving in the list; after each, what the kept
// index answers for random regions, in order, must equal what an index made afresh from the list answers.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "pcb-appearance", "connectivity", "canvas"]) require(appFile(m + ".js"));
const ctx = new Proxy({}, {get: (t, k) => t[k] ?? (() => {}), set: (t, k, v) => { t[k] = v; return true; }});
const v = WaffleCanvas.create({isConnected: true, getContext: () => ctx, getBoundingClientRect: () => ({width: 400, height: 300})}); v.onRepaint(() => {});
const I = v.internals(), S = WaffleSpatial, doc = Waffle.sheet("pcb", "Wires");
const box = w => [Math.min(w.from[0], w.to[0]), Math.min(w.from[1], w.to[1]), Math.max(w.from[0], w.to[0]), Math.max(w.from[1], w.to[1])];
let seed = 5, kept = 0, made = 0;
const rnd = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
for (const [n, size, steps] of [[12, 30, 200], [3000, 400, 60]]) {
  const wire = () => { const x = rnd() * size, y = rnd() * size; return {from: [x, y], to: [x + (rnd() - .5) * 20, y + (rnd() - .5) * 20], net: "N" + Math.floor(rnd() * 40)}; };
  let list = Array.from({length: n}, wire);
  I.connectivity = null;
  I.saveConnectivity(doc, 0, {airwires: list}, 0);
  I.connectivity.index = S.create(list, box, 4);
  for (let k = 1; k <= steps; k++) {
    const next = list.slice(), changes = rnd() < .1 ? Math.floor(n / 2) : 1 + Math.floor(rnd() * 4);
    for (let c = 0; c < changes; c++) {
      const r = rnd(), at = Math.floor(rnd() * next.length);
      if (r < .35 && next.length > 2) next.splice(at, 1);
      else if (r < .7) next.splice(at, 0, wire());
      else if (r < .85) next[at] = wire();
      else { const [w] = next.splice(at, 1); next.splice(Math.floor(rnd() * (next.length + 1)), 0, w); }
    }
    const index = I.connectivity.index;
    I.saveConnectivity(doc, k, {airwires: next}, 0);
    if (I.connectivity.index) { kept++; assert.equal(I.connectivity.index, index, "the index kept is the last one"); } else { made++; I.connectivity.index = S.create(next, box, 4); }
    const fresh = S.create(next, box, 4);
    for (let q = 0; q < 6; q++) {
      const x = rnd() * size, y = rnd() * size, e = [1, 5, 40, size * 2][q % 4], b = q === 5 ? [-1e3, -1e3, 1e3, 1e3] : [x, y, x + e, y + e];
      assert.deepEqual(I.connectivity.index.query(b, next), fresh.query(b, next), n + " wires, step " + k + ": the kept index answers as a new one");
      assert.deepEqual(I.connectivity.index.query(b), fresh.query(b), n + " wires, step " + k + ": the kept index answers as a new one (no list)");
    }
    list = next;
  }
}
assert.ok(kept > 100 && made >= 2, "kept " + kept + ", made " + made);
console.log("airwire-index-kept: ok (" + kept + " indexes kept, " + made + " made again)");
