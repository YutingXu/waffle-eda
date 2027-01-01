"use strict";
// The online engine keeps object extents and clearance distances in columns over a grid (drc-online-wide.js
// createBoxStore, drc-certs.js): after each edit its findings are those of a full check, also with objects far
// apart, and boxes beyond the grid's cells are found.
// Run: node tests/checks/drc-online-scale-265.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
globalThis.performance ||= {now: () => Date.now()};

for (const m of [
  "model", "parts", "nav-common", "spatial", "connectivity", "rules", "undo-store", "edit-summary",
  "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours", "polygon-pour",
  "stroke-font", "vectorize", "note-fields", "query-fields", "pcb-text-rich", "pcb-text", "pcb-draw",
  "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry",
  "net-ties", "drc-certs", "drc-pours", "drc-findings", "checks", "drc", "drc-online"
]) require(appFile(m + ".js"));

const R = WaffleRules, O = WaffleDRCOnline;
const vKey = v => JSON.stringify([v.type, v.ruleId, v.id, v.otherId, v.net || "", v.title, v.what || "", +(v.actual ?? 0).toFixed(6), v.required ?? null, v.at?.map(n => +n.toFixed(4)) || null, v.otherAt?.map(n => +n.toFixed(4)) || null]);
const sortedKeys = list => (list || []).map(vKey).sort();
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

function assertMatchesCold(label, res, doc, defs, rules, project) {
  const cold = O.create().update(doc, defs, rules, {project});
  assert.deepEqual(sortedKeys(res.violations), sortedKeys(cold.violations), label + ": violations differ from cold check");
  assert.deepEqual(sortedKeys(res.netWide), sortedKeys(cold.netWide), label + ": netWide differs from cold check");
}

// Edits against a full check.
{
  const defs = new Map(WaffleParts.catalogue.map(p => [p.id, structuredClone(p)]));
  const doc = Waffle.sheet("pcb", "Scale265");
  doc.outline = rect(-10, -10, 400, 400);
  const items = [];
  let oid = 1;
  // 320 cells of a part, a via, a track and a pad, on the nets GND and H0 and a few smaller ones.
  for (let row = 0; row < 20; row++) {
    for (let col = 0; col < 16; col++) {
      const x = col * 18, y = row * 16;
      const net = (row + col) % 2 === 0 ? "H0" : "S" + ((row * 16 + col) % 7);
      items.push({id: "p" + oid++, kind: "part", def: "std-r", ref: "R" + oid, value: "10k", x, y, angle: 0, pinNets: {"1": net, "2": "GND"}});
      items.push({id: "v" + oid++, kind: "via", layer: "Multi", net, x: x + 4.5, y: y + 0.5, diameter: 0.6, drill: 0.3});
      items.push({id: "t" + oid++, kind: "track", layer: "Top", net, width: 0.22, points: [[x + 7, y], [x + 9, y + 1], [x + 12, y + 1]]});
      items.push({id: "d" + oid++, kind: "pad", layer: "Top", net: "S0", x: x + 14, y: y + 2, w: 0.9, h: 0.6, angle: 45, shape: "rect"});
    }
  }
  doc.items = items;
  const rules = R.migrate(R.create());
  const eng = O.create();
  let r = eng.update(doc, defs, rules, {to: 0});
  assert.equal(r.mode, "full");
  assertMatchesCold("first check", r, doc, defs, rules, null);

  // Build cert store and verify incremental edits with cert store active too.
  const it = eng.buildStore();
  while (!it.next().done) {}
  assert.ok(eng.store(), "certificate store built");

  const p0 = doc.items.find(i => i.id === "p1");
  const v0 = doc.items.find(i => i.kind === "via");
  const t0 = doc.items.find(i => i.kind === "track");
  const pad0 = doc.items.find(i => i.kind === "pad");

  const steps = [
    ["move a part a little", () => { p0.x += 0.25; }],
    ["move it back", () => { p0.x -= 0.25; }],
    ["move part into contact with neighbor via", () => { p0.x = v0.x - 0.8; p0.y = v0.y; }],
    ["move part back out of contact", () => { p0.x = 0; p0.y = 0; }],
    ["edit 3-pt track middle point", () => { t0.points = t0.points.map((q, k) => k === 1 ? [q[0], q[1] + 0.5] : q); }],
    ["extend track to 5 points", () => { t0.points = [...t0.points, [t0.points[2][0] + 1, t0.points[2][1]], [t0.points[2][0] + 2, t0.points[2][1] + 0.5]]; }],
    ["edit 5th point of track", () => { t0.points = t0.points.map((q, k) => k === 4 ? [q[0] + 0.3, q[1]] : q); }],
    ["edit pad angle & size", () => { pad0.angle = 90; pad0.w = 1.2; }],
    ["add a property to a via", () => { v0.customMeta = {tag: 1}; }],
    ["change that property in place", () => { v0.customMeta.tag = 2; }],
    ["remove it", () => { delete v0.customMeta; }],
    ["change part pinNets", () => { p0.pinNets = {"1": "S1", "2": "GND"}; }],
    ["append new track", () => { doc.items.push({id: "t_extra", kind: "track", layer: "Top", net: "H0", width: 0.2, points: [[1, 1], [3, 1]]}); }],
    ["delete appended track", () => { doc.items.pop(); }],
    ["reorder two items", () => { const tmp = doc.items[1]; doc.items[1] = doc.items[2]; doc.items[2] = tmp; }],
    ["add extreme sparse-coord item", () => { doc.items.push({id: "far_via", kind: "via", layer: "Multi", net: "S0", x: 1e6, y: -1e6, diameter: 0.6, drill: 0.3}); }],
    ["nudge part while sparse grid active", () => { p0.x = 0.5; }],
    ["remove extreme sparse-coord item", () => { doc.items.pop(); }]
  ];

  let seq = 0;
  for (const [name, fn] of steps) {
    fn();
    r = eng.update(doc, defs, rules, {from: seq, to: ++seq});
    assert.ok(r.mode === "incremental" || (name === "reorder two items" && r.mode === "none"), name + ": unexpected mode " + r.mode + " (" + r.why + ")");
    assertMatchesCold(name, r, doc, defs, rules, null);
    // Verify netWide airwires remain sorted in ascending actual distance within each net.
    const lastDist = new Map();
    for (const v of r.netWide) if (v.type === "unrouted") {
      const prev = lastDist.get(v.net);
      if (prev !== undefined) assert.ok(v.actual >= prev - 1e-12, name + ": unrouted netWide out of ascending distance order on net " + v.net);
      lastDist.set(v.net, v.actual);
    }
  }
  eng.reset();
  console.log("ok - " + steps.length + " incremental scale/equivalence edits match cold full DRC exactly");
}

// The net index reads the places in the board order it is given.
{
  const doc = Waffle.sheet("pcb", "Rank");
  const a = {id: "a", kind: "via", layer: "Multi", net: "N1", x: 1, y: 1, diameter: 0.6, drill: 0.3};
  const b = {id: "b", kind: "via", layer: "Multi", net: "N1", x: 5, y: 1, diameter: 0.6, drill: 0.3};
  doc.items = [a, b];
  const order = WaffleSpatial.boardOrder(doc);
  const idx = R.itemNetIndex(doc, order);
  assert.equal(idx.rank.get("a"), 0);
  assert.equal(idx.rank.get("b"), 1);
  doc.items = [b, a];
  order.follow(new Map(), null);
  assert.equal(idx.rank, order.ranks(), "netIndex.rank must reflect live order.ranks() after rebuild");
  assert.equal(idx.rank.get("b"), 0);
  assert.equal(idx.rank.get("a"), 1);
  console.log("ok - the net index follows the board order");
}

// Inverted boxes and coordinates beyond 2^53.
{
  const bs = WaffleDRCOnlineWide.createBoxStore(8);
  bs.set("inv", [10, 10, 5, 5]);
  bs.set("huge", [1e17, 1e17, 1e17 + 1, 1e17 + 1]);
  bs.set("ok", [0, 0, 2, 2]);
  assert.deepEqual(bs.spatial().query([0, 0, 2, 2]), ["ok"]);
  assert.deepEqual(bs.spatial().query([1e17, 1e17, 1e17 + 1, 1e17 + 1]), ["huge"]);
  bs.delete("inv"); bs.delete("huge");
  assert.deepEqual(bs.spatial().query([0, 0, 2, 2]), ["ok"]);
  bs.release();
  console.log("ok - inverted boxes and coordinates beyond 2^53 are handled");
}

console.log("all drc-online-scale-265 tests passed");
