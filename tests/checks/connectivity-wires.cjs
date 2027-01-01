"use strict";
// The airwires a net keeps from one pass to the next (connectivity-live.js, kept airwires): seeded
// random changes of the islands of one net (islands that come and go, move, merge, split, gain or
// lose anchors), on small nets and on nets of thousands of anchors, with anchors on a grid (ties of
// length), anchors that coincide or nearly do, and anchors on a line. After every change the kept
// tree's airwires must equal airwireEdges over the islands as they are, and a change that says no
// airwire changed must have left them as they were.
// Run: node tests/checks/connectivity-wires.cjs [--quick]
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const f of ["model", "parts", "board-shape", "net-ties", "undo-store", "connectivity", "connectivity-live"]) require(appFile(f + ".js"));
const K = WaffleConnectivity.kit, L = WaffleConnectivityLive, quick = process.argv.includes("--quick");
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
let uid = 0;

// layout: "spread" (anywhere), "grid" (half-millimetre steps: many equal lengths), "line" (one row,
// on the grid), "stack" (a few spots, each holding many anchors).
function run(label, seed, size, steps, layout) {
  const r = rng(seed), islands = new Map(), spots = [[3, 4], [3, 4.0000001], [10, 4], [3, 9]];
  const coordinate = () => layout === "spread" ? r() * 100 : Math.round(r() * Math.sqrt(size) * 4) * .5;
  const at = () => layout === "stack" ? [...spots[Math.floor(r() * spots.length)]] : layout === "line" ? [coordinate(), 2] : [coordinate(), coordinate()];
  const anchor = (place = at()) => { const k = "k" + uid++; return {at: place, id: "i" + k, label: "L" + k, key: k}; };
  const island = () => {
    const list = [];
    for (let n = 1 + (r() < .3 ? Math.floor(r() * 4) : 0); n > 0; n--) list.push(anchor());
    // An anchor on another island's anchor, or a nanometre's tenth from it.
    if (r() < .08 && islands.size) { const other = [...islands.values()][Math.floor(r() * islands.size)][0]; list.push(anchor([other.at[0] + (r() < .5 ? 0 : 1e-7), other.at[1]])); }
    return list;
  };
  for (let n = 0; n < size; n++) islands.set({n: uid++}, island());
  const W = L.wires.from("N", [...islands]);
  const want = () => JSON.stringify(K.airwireEdges([...islands.values()].map(anchors => [{kind: "pad", anchors}]), "N"));
  assert.equal(JSON.stringify(W.links), want(), label + ": the first tree is airwireEdges'");
  const pick = () => { const keys = [...islands.keys()]; return keys[Math.floor(r() * keys.length)]; };
  const nudge = a => anchor(layout === "stack" ? at() : [a.at[0] + Math.round((r() - .5) * 4) * .5, layout === "line" ? a.at[1] : a.at[1] + Math.round((r() - .5) * 4) * .5]);
  let changes = 0, said = 0;
  for (let step = 0; step < steps; step++) {
    const change = new Map();
    for (let n = 1 + Math.floor(r() * 3); n > 0; n--) {
      const op = r(), g = pick();
      if (change.has(g)) continue;
      if (op < .25 && islands.size > 2) { islands.delete(g); change.set(g, null); }
      else if (op < .5) { const h = {n: uid++}, list = island(); islands.set(h, list); change.set(h, list); }
      else if (op < .7) { const list = islands.get(g).map(nudge); islands.set(g, list); change.set(g, list); }
      else if (op < .8) {
        // Two islands become one: their anchors (the same objects) on a new island or on one of them.
        const h = pick();
        if (h === g || change.has(h)) continue;
        const list = [...islands.get(g), ...islands.get(h)];
        islands.delete(h); change.set(h, null);
        if (r() < .5) { islands.set(g, list); change.set(g, list); }
        else { islands.delete(g); change.set(g, null); const k = {n: uid++}; islands.set(k, list); change.set(k, list); }
      } else if (op < .9) {
        // An island splits; its name stays with one part, or with none.
        const list = islands.get(g);
        if (list.length < 2) continue;
        const cut = 1 + Math.floor(r() * (list.length - 1)), h = {n: uid++};
        if (r() < .5) { islands.set(g, list.slice(0, cut)); change.set(g, list.slice(0, cut)); }
        else { islands.delete(g); change.set(g, null); const k = {n: uid++}; islands.set(k, list.slice(0, cut)); change.set(k, list.slice(0, cut)); }
        islands.set(h, list.slice(cut)); change.set(h, list.slice(cut));
      } else {
        // An anchor of an island is another one now, and maybe one more comes.
        const list = islands.get(g).slice();
        list[Math.floor(r() * list.length)] = anchor();
        if (r() < .5) list.push(anchor());
        islands.set(g, list); change.set(g, list);
      }
    }
    if (!change.size) continue;
    const before = JSON.stringify(W.links), moved = L.wires.change(W, change);
    assert.equal(JSON.stringify(W.links), want(), label + ", step " + step + ": the kept tree's airwires are airwireEdges'");
    if (moved === false) { assert.equal(JSON.stringify(W.links), before, label + ", step " + step + ": no airwire changed, as it said"); said++; }
    changes++;
  }
  console.log("ok - " + label + ": " + changes + " changes, " + islands.size + " islands at the end, " + said + " said no airwire changed");
}
run("small net", 1, 8, quick ? 200 : 600, "spread");
run("small net on a grid", 2, 30, quick ? 200 : 600, "grid");
run("anchors in a row", 3, 60, quick ? 100 : 300, "line");
run("anchors stacked on a few spots", 4, 40, quick ? 100 : 300, "stack");
run("net of hundreds", 5, 300, quick ? 100 : 300, "spread");
run("net of thousands", 6, 2500, quick ? 40 : 150, "spread");
run("net of thousands on a grid", 7, 3000, quick ? 40 : 150, "grid");
// A net with an anchor that is not finite is not kept.
assert.equal(L.wires.from("N", [[{}, [{at: [NaN, 0], id: "a", label: "a", key: "a"}]], [{}, [{at: [1, 0], id: "b", label: "b", key: "b"}]]]), false);
// Equal-distance ties with quotes/backslashes/control chars in keys: JSON-escaped tie-break order
// must match airwireEdges (JSON.stringify([ka, kb])) on both initial build and lazy edit transitions.
{
  const mk = (x, y, key) => [{key}, [{at: [x, y], id: key, label: key, key}]];
  const entries = [
    mk(0, 0, '["a",0]/0'), mk(1, 0, '["a\\"b",0]/0'), mk(0, 1, '["aA",0]/0'), mk(1, 1, '["a\\\\b",0]/0'),
    mk(2, 0, '["a ",0]/0'), mk(2, 1, '["a!",0]/0'), mk(-1, 0, '["a#",0]/0'), mk(0, -1, '["a[",0]/0'),
    mk(1, -1, '["a]",0]/0'), mk(-1, -1, '["a_",0]/0'), mk(-1, 1, '["a",1]/0'), mk(2, 2, '["b",0]/0')
  ];
  const islands = new Map(entries);
  const W = L.wires.from("TIE", [...islands]);
  assert.equal(W.ready, false, "edit structures stay lazy until first change");
  const want = () => JSON.stringify(K.airwireEdges([...islands.values()].map(anchors => [{kind: "pad", anchors}]), "TIE"));
  assert.equal(JSON.stringify(W.links), want(), "escaped-key ties match airwireEdges on initial build");
  const first = entries[0][0], moved = [{at: [0, 2], id: '["a",0]/0', label: '["a",0]/0', key: '["a",0]/0'}];
  islands.set(first, moved);
  L.wires.change(W, new Map([[first, moved]]));
  assert.equal(W.ready, true, "first change materialises edit structures");
  assert.equal(JSON.stringify(W.links), want(), "escaped-key ties match airwireEdges after change");
}
console.log("PASS kept airwires: every change equals airwireEdges");
