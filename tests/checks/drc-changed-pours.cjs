"use strict";
// Online DRC after refills (app/packages/drc/drc-online.js refreshCopper, thermalChecks): the checks
// that read poured copper run again only for the polygons a refill or an edit reaches, and still equal a full
// check. Random edits (moves, net changes, relief settings, keep-outs, deletes and re-adds), each followed or not
// by a refill; after every step the persistent engine's Polygon Connect, keep-out, Creepage and Return Path
// findings equal a fresh engine's full check, field for field. Midway the engine is seeded from a Manual DRC
// that kept fewer findings per rule than Polygon Connect found (as a batch keeps 2,000), as the editor does.
// Then the board is split into regions, one without Bottom: Region Layer Availability follows the refill too.
const assert = require("node:assert/strict");
const {resolve} = require("node:path");
const root = resolve(__dirname, "../..");
const {appFile} = require(resolve(root, "tests/support/app-source-paths.cjs"));
for (const m of ["model", "nav-common", "spatial", "connectivity", "rules", "drc", "drc-findings", "checks", "drc-online", "drc-view", "shell/problems-diagnostics/problem-marks",
  "drc-markers", "drc-certs", "waivers", "drc-waivers", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours",
  "polygon-pour", "stroke-font", "vectorize", "pcb-text-rich", "pcb-text", "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "drc-pours", "rigid-flex"])
  require(appFile(m + ".js"));
require(resolve(root, "tests/pcb/dense-board.js"));
const P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules, V = WaffleDRCView;
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const p = Waffle.project("Changed pours"), doc = p.documents.find(d => d.kind === "pcb");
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
// Relief connections everywhere (vias too), wide air gaps and two required spokes: obstacles starve thermals.
const relief = {connectStyle: "relief", viaConnectStyle: "relief", reliefAirGap: .5, reliefConductorWidth: .2};
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "top", net: "GND", layer: "Top", ...relief}));
doc.items.push(P.make(rect(3, 2, 20, 24), {id: "second", net: "SIG", layer: "Top", pourIndex: 1, ...relief}));
doc.items.push(P.make(rect(22, 2, 38, 28), {id: "third", net: "A", layer: "Top", pourIndex: 2, ...relief}));
doc.items.push(P.make(rect(1, 1, 39, 29), {id: "bottom", net: "GND", layer: "Bottom", ...relief}));
doc.items.push(P.make(rect(2, 2, 30, 20), {id: "bottomB", net: "B", layer: "Bottom", pourIndex: 1, ...relief}));
WaffleSignals.attach(p);
P.apply(doc, defs, {project: p, reuse: false});
U.reset(); J.touch(p); J.sync(p);
const rules = () => R.stored(doc, p) || R.defaults();
assert.ok(rules().list.some(r => r.type === "polygonConnect" && r.minEntries > 0), "a Polygon Connect rule asks for connected spokes");
function hint(engine) {
  const from = engine.at(), changes = J.recordedChanges(doc, from, 8192), v = J.documentVersions(doc, p, true);
  return {from, to: changes?.seq, ids: changes?.ids, items: changes?.items, outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"),
    library: v.library, pours: v.pours, floor: v.floor, project: p, journal: J,
    geometry: WaffleResolvedGeometry.read({kind: "editor", project: p, root: doc})};
}
const AFFECTED = new Set(["polygonConnect", "creepage", "returnPath", "flexLayers"]);
const affected = list => list.filter(v => AFFECTED.has(v.type) || v.type === "clearance" && v.what === "Keep-out")
  .map(v => JSON.stringify(Object.keys(v).sort().map(key => [key, v[key]]))).sort();
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pickOf = kinds => { const list = doc.items.filter(i => kinds.includes(i.kind) && !i.keepout); return list[Math.floor(rnd() * list.length)]; };
const persistent = V.online({budget: 30});
persistent.update(doc, defs, rules(), hint(persistent));
// Which polygons each Polygon Connect pass checked (null: every one).
const passes = [], drc0 = R.drc;
R.drc = (d, f, r, o) => { if (o?.types?.length === 1 && o.types[0] === "polygonConnect") passes.push(o.thermalPolygons ? [...o.thermalPolygons] : null); return drc0(d, f, r, o); };
const removed = [], counts = {starved: 0, keepout: 0, steps: 0, refills: 0, narrowed: 0, whole: 0, seededCapped: 0, quiet: 0};
const seedFromBatch = () => {
  const h = hint(persistent), cap = 2, batch = WaffleDRC.batch(doc, defs, rules(), {project: p, limit: cap});
  if (batch.rules.some(r => r.type === "polygonConnect" && r.count > cap)) counts.seededCapped++;
  persistent.seed(doc, defs, rules(), batch.violations, h.to, h.outer, h.library, h.pours, p, {project: p, limit: cap, summary: batch.rules, journal: J}, h.geometry, h.floor);
};
try {
  for (let step = 0; step < 120; step++) {
    if (step % 10 === 5) {
      seedFromBatch();
      // A pass with neither an edit nor a refill right after the seed (mode "none") lifts the seed's caps too.
      const quiet = persistent.update(doc, defs, rules(), hint(persistent)), fresh = V.online({budget: 30}), full = fresh.update(doc, defs, rules(), hint(fresh));
      assert.deepEqual(affected(quiet.violations), affected(full.violations), "step " + step + ": a pass with nothing changed after a seed equals a full check");
      counts.quiet++;
    }
    const q = rnd();
    if (q < .3) { const it = pickOf(["via", "part", "track"]), dx = (rnd() - .5) * 1.6, dy = (rnd() - .5) * 1.6;
      if (it.points) it.points = it.points.map(c => [c[0] + dx, c[1] + dy]); else { it.x += dx; it.y += dy; } }
    else if (q < .42) { const it = pickOf(["part", "via"]); if (it.kind === "part") it.pinNets = {"1": NETS[Math.floor(rnd() * 5)], "2": it.pinNets["2"]}; else it.net = NETS[Math.floor(rnd() * 5)]; }
    else if (q < .52) { const poly = pickOf(["polygon"]); poly.reliefAirGap = [.25, .4, .5, .7][Math.floor(rnd() * 4)]; poly.reliefEntries = rnd() < .5 ? 2 : 4; }
    else if (q < .6) { const n = Math.floor(rnd() * 2), ko = doc.items.find(i => i.id === "ko" + n); ko.points = ko.points.map(c => [c[0] + (rnd() - .5) * 4, c[1]]); }
    else if (q < .7) { const it = pickOf(["via", "track"]); doc.items.splice(doc.items.indexOf(it), 1); removed.push(it); }
    else if (q < .75 && removed.length) doc.items.push(removed.pop());
    J.touch(p);
    // Most edits refill (live pours); some leave the copper stale until a later step.
    if (rnd() < .7) { P.apply(doc, defs, {project: p}); counts.refills++; }
    J.touch(p); J.sync(p);
    passes.length = 0;
    const online = persistent.update(doc, defs, rules(), hint(persistent));
    const checked = passes.slice();
    const fresh = V.online({budget: 30}), full = fresh.update(doc, defs, rules(), hint(fresh));
    assert.equal(full.mode, "full");
    assert.notEqual(online.mode, "full", "step " + step + ": the persistent engine stays incremental");
    assert.deepEqual(affected(online.violations), affected(full.violations), "step " + step + ": the copper checks equal a full check");
    counts.steps++;
    counts.starved += full.violations.filter(v => v.type === "polygonConnect").length;
    counts.keepout += full.violations.filter(v => v.what === "Keep-out").length;
    for (const c of checked) if (c) counts.narrowed++; else counts.whole++;
  }
} finally { R.drc = drc0; }
// ---- a region without Bottom under copper poured before the split, then a pour drawn there, then the refill
{
  const S = WaffleStackup, RF = WaffleRigidFlex, st = S.preset(4), copper = st.layers.filter(S.isCopper);
  delete st.derived;
  for (const l of st.layers) if (l.type === "Plane") l.type = "Signal";
  st.substacks = [{id: "flex", name: "Flex", flex: true, layers: S.flexLayers(["Top", "Inner 1"], copper)}];
  doc.stackup = st;
  RF.splitRegion(doc, {a: [30, -1], b: [30, 31]});
  RF.assignStack(doc, RF.regionsResolved(doc).regionAt([35, 15]).id, "flex");
  doc.items.push({id: "run", kind: "track", net: "A", layer: "Bottom", width: .2, points: [[32, 29], [38, 29]]});
  const check = (what, expected, mode) => {
    J.touch(p); J.sync(p);
    const online = persistent.update(doc, defs, rules(), hint(persistent)), fresh = V.online({budget: 30});
    if (mode) assert.equal(online.mode, mode, what);
    assert.deepEqual(affected(online.violations), affected(fresh.update(doc, defs, rules(), hint(fresh)).violations), what + ": as a full check");
    assert.deepEqual(online.violations.filter(v => v.type === "flexLayers" && ["bottom", "bottomB", "run", "late", "gone", "last", "moved"].includes(v.id)).map(v => v.id).sort(), expected, what);
  };
  check("copper from before the split", ["bottom", "run"]);
  // (bottomB ends at the border; gone lies in the region alone, so nothing of it can be poured)
  doc.items.push(P.make(rect(20, 22, 36, 28), {id: "late", net: "B", layer: "Bottom", pourIndex: 2}), P.make(rect(32, 4, 38, 9), {id: "gone", net: "C", layer: "Bottom", pourIndex: 3}));
  check("pours not poured yet", ["bottom", "gone", "late", "run"], "incremental");
  P.apply(doc, defs, {project: p});
  check("the refill", ["run"], "copper");
  // Undo and Redo of a rule edit with its refill, checked as the DRC worker does (no resolved geometry): the copper that
  // comes back with the rules is no other board, so only the rules run.
  R.store(doc, p, rules()); J.touch(p); J.sync(p);
  const E = V.online({budget: 30}), back = [], ahead = [], mark = U.mark(p);
  const pass = (what, mode) => {
    J.touch(p); J.sync(p);
    const online = E.update(doc, defs, rules(), {...hint(E), geometry: undefined}), fresh = V.online({budget: 30});
    assert.equal(online.mode, mode, what);
    assert.deepEqual(affected(online.violations), affected(fresh.update(doc, defs, rules(), hint(fresh)).violations), what + ": as a full check");
  };
  pass("the first check", "full");
  R.store(doc, p, {...rules(), list: rules().list.map(r => r.type === "clearance" ? {...r, gap: .35} : r)});
  pass("a rule edit", "rules");
  doc.pcbDrawing.pours = doc.pcbDrawing.pours.slice(); doc.sourcePourSignature = "1".repeat(16); // a refill's stamp
  pass("its refill", "copper");
  U.checkpoint(back, ahead, mark);
  for (const [what, dir, gap] of [["Undo", -1, .2], ["Redo", 1, .35]]) {
    assert.ok(U.jump(back, ahead, U.mark(p), dir));
    assert.equal(rules().list.find(r => r.type === "clearance").gap, gap);
    pass(what + " of both", "rules");
  }
  // Also with that rule alone, no other of which reads poured copper.
  R.store(doc, p, {...rules(), list: rules().list.filter(r => r.type === "flexLayers")});
  assert.equal(rules().list.length, 1);
  doc.items.push(P.make(rect(32, 14, 38, 19), {id: "last", net: "C", layer: "Bottom", pourIndex: 4}));
  check("that rule alone, a pour not poured yet", ["last", "run"]);
  P.apply(doc, defs, {project: p});
  check("that rule alone, the refill", ["run"], "copper");
  // A track dragged into the region: the preview of the drag, then the edit and its refill in one pass.
  const moved = {id: "moved", kind: "track", net: "A", layer: "Bottom", width: .2, points: [[12, 27], [16, 27]]}, there = [[32, 27], [36, 27]];
  doc.items.push(moved);
  P.apply(doc, defs, {project: p});
  check("a track beside the region", ["run"]);
  const preview = WaffleDRCOnline.previewTentative(doc, defs, rules(), ["moved"], {project: p, budgetMs: 60000, next: {rows: [{...moved, points: there}], removed: []}});
  assert.deepEqual(preview.violations.filter(v => v.type === "flexLayers").map(v => v.id), ["moved"], "the drag preview");
  moved.points = there;
  J.touch(p);
  P.apply(doc, defs, {project: p});
  check("a track moved there with a refill", ["moved", "run"], "incremental");
}
assert.ok(counts.starved > 0, "starved thermals are found: " + JSON.stringify(counts));
assert.ok(counts.keepout > 0, "keep-out findings on poured copper are found: " + JSON.stringify(counts));
assert.ok(counts.seededCapped > 0, "a seed from a Manual DRC over the cap is covered: " + JSON.stringify(counts));
assert.ok(counts.narrowed > counts.whole, "most Polygon Connect passes check only the polygons due: " + JSON.stringify(counts));
U.reset();
console.log("ok - " + counts.steps + " random edits and " + counts.refills + " refills: the copper checks equal a full check after each " + JSON.stringify(counts));
