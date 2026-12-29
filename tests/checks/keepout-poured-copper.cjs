"use strict";
// Keep-outs over poured copper (drc-pours.js): a poured region's points are made only when read, and a keep-out
// reads the region's edges near it from the region's rings in place. The findings equal those of the features made
// whole (pcb-draw.js with the rings not kept), region by region and keep-out by keep-out, for keep-outs across the
// pours' edges, inside the copper, inside its holes and outside it, on one layer and on every layer; and again after
// edits of keep-outs, objects, polygons and fills. An online check of an edited keep-out decodes only the copper near it.
// Run: node tests/checks/keepout-poured-copper.cjs
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const root = resolve(__dirname, "../..");
const {appFile} = require(resolve(root, "tests/support/app-source-paths.cjs"));
for (const m of ["model", "nav-common", "spatial", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours",
  "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "net-ties", "component-classes", "net-intent", "signals", "altium-rules", "design-query-record", "rules", "project-rules", "drc-pours"])
  require(appFile(m + ".js"));
require(resolve(root, "tests/pcb/dense-board.js"));
const P = WafflePolygonPour, lazy = WafflePCBDraw;
// The same module with the rings not kept: every poured feature made whole, every edge on the edge grid.
const source = readFileSync(appFile("pcb-draw.js"), "utf8"), marker = "POURED.set(f, copper);";
assert.ok(source.includes(marker), "pcb-draw.js keeps a poured feature's rings");
new Function(source.replace(marker, ""))();
const whole = globalThis.WafflePCBDraw;
globalThis.WafflePCBDraw = lazy;
WaffleKernelHost.provide("pcbDraw", lazy);
assert.notEqual(whole, lazy);

const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const p = Waffle.project("Keep-outs over pours"), doc = p.documents.find(d => d.kind === "pcb");
const defs = new Map(p.library.map(d => [d.id, d]));
doc.outline = rect(0, 0, 40, 30);
const NETS = ["GND", "SIG", "A", "B", "C"];
const {d: bench, defs: benchDefs} = makeWaffleBenchmarkBoard(14);
for (const [id, def] of benchDefs) if (!defs.has(id)) {defs.set(id, def); p.library.push(def);}
let k = 0;
for (const i of bench.items) {
  if (i.kind === "part") i.pinNets = {"1": NETS[k % 5], "2": NETS[(k + 1) % 5]}; else i.net = NETS[k % 5];
  if (i.x != null) i.x += 2;
  if (i.y != null) i.y += 2;
  if (i.points) i.points = i.points.map(q => [q[0] + 2, q[1] + 2]);
  k++; doc.items.push(i);
}
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "top", net: "GND", layer: "Top"}));
doc.items.push(P.make(rect(3, 2, 20, 24), {id: "second", net: "SIG", layer: "Top", pourIndex: 1}));
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "bottom", net: "GND", layer: "Bottom"}));
P.apply(doc, defs, {project: p, reuse: false});
const regions = doc.pcbDrawing.pours.length;
assert.ok(regions >= 3, "the pours are poured: " + regions);

// Keep-outs: short tracks and small rectangles, scattered by a fixed sequence, on Top or on every layer.
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
for (let n = 0; n < 160; n++) {
  const x = 0.5 + rnd() * 39, y = 0.5 + rnd() * 29, layer = n % 3 ? "Top" : "Keep-Out";
  if (n % 2) doc.items.push({id: "kt" + n, kind: "track", layer, net: "", width: 0.05 + rnd() * 0.5, keepout: true, points: [[x, y], [x + rnd() * 2, y + rnd() * 0.5]]});
  else {const w = 0.05 + rnd() * 1.5, h = 0.05 + rnd() * 1.5; doc.items.push({id: "kp" + n, kind: "graphic", layer, net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(x, y, x + w, y + h)});}
}
const row = v => [v.id, v.otherId, v.title, ...v.at, ...v.otherAt].join(" ");
const found = () => WaffleDRCPours.verify(doc, defs, null, {project: p, types: ["clearance"], limit: Infinity}).violations.filter(v => v.what === "Keep-out").map(row).sort();
// Every region against every keep-out: a pour is reported once a keep-out, by the first of its regions in it.
const made = () => {
  const out = new Map(), keeps = whole.boardKeepouts(doc, defs);
  for (const r of doc.pcbDrawing.pours) for (const [k, x] of keeps.entries()) {
    const key = r.polygon + " " + k, hit = !out.has(key) && whole.keepoutHit(x, whole.pouredFeature(r));
    if (hit) out.set(key, row(whole.keepoutRow(r.polygon, "Poured copper " + r.net, x, hit)));
  }
  return [...out.values()].sort();
};
const a = found(), b = made();
assert.ok(b.length, "poured copper under keep-outs");
assert.deepEqual(a, b, "the findings of poured copper read in place equal those of the features made whole");
// A poured feature made whole on read is the feature made at once.
const poly = doc.items.find(i => i.id === "top"), [f] = lazy.pourFeatures(doc, poly), [g] = whole.pourFeatures(doc, poly);
assert.deepEqual(JSON.parse(JSON.stringify(f)), JSON.parse(JSON.stringify(g)));

// Edits: a keep-out moved, put on another layer, let copper through, added and removed; an object moved; a
// polygon's outline and clearance changed; each with or without a refill.
const keeps = () => doc.items.filter(i => lazy.isKeepout(i)), pick = l => l[Math.floor(rnd() * l.length)];
const shift = (i, d) => {const x = (rnd() - .5) * d, y = (rnd() - .5) * d; if (i.points) i.points = i.points.map(q => [q[0] + x, q[1] + y]); else {i.x += x; i.y += y;}};
const EDITS = [() => shift(pick(keeps()), 3), () => {pick(keeps()).layer = pick(["Top", "Bottom", "Keep-Out"]);}, () => {pick(keeps()).keepoutRestrictions = pick([undefined, 1, 4]);},
  () => doc.items.push({...pick(keeps()), id: "new" + doc.items.length}), () => doc.items.splice(doc.items.indexOf(pick(keeps())), 1),
  () => shift(pick(doc.items.filter(i => i.kind === "via" || i.kind === "part")), 4), () => shift(poly, 1), () => {poly.clearance = pick([.2, .5]);}];
let total = 0;
for (let n = 0; n < 48; n++) {
  EDITS[n % EDITS.length]();
  if (n % 3) P.apply(doc, defs, {project: p});
  const rows = found(); total += rows.length;
  assert.deepEqual(rows, made(), "after edit " + n);
}
assert.ok(total > 48, "findings over the edits: " + total);

// What an online check of an edited keep-out decodes: the runs of the copper read, with nothing left cached by the pour module.
const C = WafflePCBPours, contours = C.contours, session = WaffleDRCPours.session();
doc.items = doc.items.filter(i => !lazy.isKeepout(i));
const keep = {id: "one", kind: "graphic", layer: "Top", net: "", width: 0, fill: true, closed: true, keepout: true, points: rect(2, 2, 2.4, 2.4)};
doc.items.push(keep);
P.apply(doc, defs, {project: p, reuse: false});
let seq = 0;
const online = ids => {
  const it = session.steps(doc, defs, null, {project: p, key: "board", seq: seq++, changes: {ids: new Set(ids), items: new Map(doc.items.filter(i => ids.includes(i.id)).map(i => [i.id, i]))}});
  let step = it.next(); while (!step.done) step = it.next();
  return step.value;
};
online([]); online([]);
const near = new Set(), all = doc.pcbDrawing.pours.reduce((n, r) => n + C.copperRuns(C.copperOf(r)).length, 0);
C.contours = r => {for (const run of C.copperRuns(C.copperOf(r))) near.add(run); return contours(r);};
const [x, y] = WaffleGeometry.pouredCopper(C, doc.pcbDrawing.pours.find(r => r.polygon === "top")).first;
keep.points = rect(x - .2, y - .2, x + .2, y + .2);
let moved; try {moved = online(["one"]);} finally {C.contours = contours;}
assert.equal(moved.mode, "incremental");
assert.deepEqual(moved.violations.filter(v => v.what === "Keep-out").map(row), made());
assert.ok(made().length, "the keep-out was moved into the copper");
assert.ok(near.size < all / 4, "the runs near the keep-out are read: " + near.size + " of " + all);
console.log("ok - " + a.length + " keep-out findings over " + regions + " poured regions equal those of the features made whole, and " + total + " over 48 edits; one keep-out reads " + near.size + " of " + all + " runs");
