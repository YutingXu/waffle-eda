"use strict";
// Online DRC: poured copper under a keep-out. A pour polygon resolves no geometry rows of its own, so a
// keep-out moved over its copper must still pick it, and a refill must re-check the copper it moves.
// Each step compares the persistent incremental engine with a fresh engine's full check.
const assert = require("node:assert/strict");
const {resolve} = require("node:path");
const root = resolve(__dirname, "../..");
const {appFile} = require(resolve(root, "tests/support/app-source-paths.cjs"));
for (const m of ["model", "nav-common", "spatial", "connectivity", "rules", "drc", "checks", "drc-online", "drc-view", "shell/problems-diagnostics/problem-marks",
  "drc-markers", "drc-certs", "waivers", "drc-waivers", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours",
  "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "drc-pours"])
  require(appFile(m + ".js"));
require(resolve(root, "tests/pcb/dense-board.js"));
const P = WafflePolygonPour, U = WaffleUndoStore, R = WaffleRules, V = WaffleDRCView;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const p = Waffle.project("Keep-out pours"), doc = p.documents.find(d => d.kind === "pcb");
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
for (let n = 0; n < 2; n++) doc.items.push({id: "ko" + n, kind: "track", layer: "Top", net: "", width: .3, keepout: true, points: [[8 + n * 15, 3], [8 + n * 15, 27]]});
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "top", net: "GND", layer: "Top"}));
doc.items.push(P.make(rect(3, 2, 20, 24), {id: "second", net: "SIG", layer: "Top", pourIndex: 1}));
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "bottom", net: "GND", layer: "Bottom"}));
WaffleSignals.attach(p);
P.apply(doc, defs, {project: p, reuse: false});
U.reset(); U.touch(p); U.sync(p);
const rules = () => R.stored(doc, p) || R.defaults();
function hint(engine) {
  const from = engine.at(), changes = U.recordedChanges(doc, from, 8192), v = U.documentVersions(doc, p, true);
  return {from, to: changes?.seq, ids: changes?.ids, items: changes?.items, outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"),
    library: v.library, pours: v.pours, floor: v.floor, project: p, journal: U,
    geometry: WaffleResolvedGeometry.read({kind: "editor", project: p, root: doc})};
}
const keepouts = list => list.filter(v => v.what === "Keep-out").map(v => [v.id, v.otherId, v.at.join(",")].join(" ")).sort();
const polygons = new Set(["top", "second", "bottom"]);
const persistent = V.online({budget: 30});
persistent.update(doc, defs, rules(), hint(persistent));
const keepout = doc.items.find(i => i.id === "ko0");
let poured = 0;
// Moves the keep-out over the copper, refills (the copper leaves it), and moves again.
for (const step of ["move", "refill", "move", "refill", "move"]) {
  if (step === "move") keepout.points = keepout.points.map(q => [q[0] + 3, q[1]]);
  else P.apply(doc, defs, {project: p, reuse: false});
  U.touch(p); U.sync(p);
  const online = persistent.update(doc, defs, rules(), hint(persistent));
  const fresh = V.online({budget: 30}), full = fresh.update(doc, defs, rules(), hint(fresh));
  assert.equal(full.mode, "full");
  assert.notEqual(online.mode, "full", step + ": the persistent engine stays incremental");
  assert.deepEqual(keepouts(online.violations), keepouts(full.violations), step + ": keep-out findings match a full check");
  poured += full.violations.filter(v => v.what === "Keep-out" && polygons.has(v.id)).length;
}
assert.ok(poured > 0, "the moved keep-out covers poured copper at least once");
console.log("PASS online DRC re-checks poured copper under a moved keep-out and after a refill");
