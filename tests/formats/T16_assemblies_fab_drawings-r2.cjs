"use strict";
// Round 2 parity and algorithmic scaling tests for Track T16_assemblies_fab_drawings:
//   1. WaffleAssembly (contactAt, pinAt, padsAt, named) — O(P^2) -> O(P)
//   2. WaffleAssemblyFit (facesOf, jointOf, evaluateJoint / jointPairAlignment, checkMountingHoles) — O(P*M) & O(P^2) -> O(P log P)
//   3. WaffleDrawingViews (sectionOf, resolve) — O(H^2) -> O(S + H) and O(D * H) -> O(H + D)
const assert = require("node:assert/strict");
const D = require("../support/assembly-demo.cjs");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "step-export", "flex-fold", "step-import", "pcb-draw", "pcb-edit",
  "mcad-xml", "mcad", "collision-3d", "mcad-step", "assembly-fit",
  "drawing-views"
]) require(appFile(m + ".js"));

const A = globalThis.Waffle;
const S = globalThis.WaffleAssembly;
const F = globalThis.WaffleAssemblyFit;
const DV = globalThis.WaffleDrawingViews;
const {boardOf, idOf, publish} = D;

// ============================================================================
// 1. WaffleAssembly + WaffleAssemblyFit — high-pin-count connector parity & scaling
// ============================================================================
{
  const makeConnector = (name, rows, cols, pitch = 0.8) => {
    const pads = [];
    let num = 1;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        pads.push({
          number: String(num++),
          x: (c - (cols - 1) / 2) * pitch,
          y: (r - (rows - 1) / 2) * pitch,
          w: 0.45, h: 0.45, drill: 0.25, shape: "round", layer: "Multi", plated: true
        });
      }
    }
    const def = {
      id: "def-" + name, name, kind: "component",
      footprint: {name, pads, shapes: []},
      symbol: {pins: pads.map((p, i) => ({number: p.number, name: "P" + p.number, x: 0, y: i, type: "passive"}))}
    };
    return def;
  };

  // Build two boards each with a 16x16 = 256-pin through-hole mezzanine connector + 1,500 distractor tracks
  const makeBoardProj = (name, rows, cols, mirrorPinMap = false) => {
    const connDef = makeConnector(name + "_CONN", rows, cols);
    const total = rows * cols;
    const pinNets = {};
    for (let i = 1; i <= total; i++) {
      const logical = mirrorPinMap ? (total + 1 - i) : i;
      pinNets[String(i)] = "SIG_" + logical;
    }
    const items = [
      {id: "conn-" + name, kind: "part", def: connDef.id, ref: "J1", x: 30, y: 20, angle: 0, layer: "Top", pinNets},
    ];
    // Add 1,500 tracks to catch O(P * M) board.items.find regressions
    for (let k = 0; k < 1500; k++) {
      items.push({id: "tr-" + name + "-" + k, kind: "track", layer: "Top", net: "N" + (k % 20), width: 0.2, points: [[1 + (k % 50), 1], [2 + (k % 50), 2]]});
    }
    const proj = D.project(name, items, [connDef]);
    boardOf(proj).outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
    const cts = S.named(proj, boardOf(proj).id, [{object: "J1"}]);
    assert.equal(cts.length, total, "S.named resolved all " + total + " pins");
    publish(proj, "J1", cts);
    return proj;
  };

  const projA = makeBoardProj("Base", 16, 16, false);
  const projB = makeBoardProj("Mezz", 16, 16, false);

  const prod = A.project("HighPinProduct");
  S.edit(prod, {op: "add_board", name: "Base", project: D.about(projA), pcb: boardOf(projA).id, revision: "working", variant: null});
  S.edit(prod, {op: "add_board", name: "Mezz", project: D.about(projB), pcb: boardOf(projB).id, revision: "working", variant: null});
  const idA = idOf(prod, "instance", "Base"), idB = idOf(prod, "instance", "Mezz");
  const faceA = D.faceOf(projA, "J1"), faceB = D.faceOf(projB, "J1");
  const byNameB = new Map(faceB.contacts.map(c => [c.name, c.id]));
  S.edit(prod, {
    op: "connect", name: "J1-J1",
    from: [idA, faceA.id], to: [idB, faceB.id],
    pins: faceA.contacts.map(c => ({from: c.id, to: byNameB.get(c.name)}))
  });
  // Add joint statements so evaluateJoint + jointPairAlignment runs on all 256 pins!
  const children = D.load(prod, [projA, projB]);
  const seatPose = F.seat(prod, children, idOf(prod, "mate", "J1-J1"), {height: 5});
  S.edit(prod, {op: "place", instance: idA, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  S.edit(prod, {op: "place", instance: idB, pose: seatPose});

  // Measure assembly report + fit poses + jointPairAlignment via evaluateJoint
  const t0 = Date.now();
  const rep = S.report(prod, children);
  const dtRep = Date.now() - t0;
  assert.equal(rep.rows.length, 256, "all 256 mate rows resolved");
  assert.ok(rep.rows.every(r => r.state === "joined"), "all 256 mate pins joined");
  assert.ok(dtRep < 1500, `S.report on 256-pin x 1500-item boards took ${dtRep} ms`);

  // Exercise evaluateJoint on 256 pairs (aligned AND 180-degree rotated to exercise worst-case dWired > 0 sweep)
  const view = S.select(prod, children);
  const {matrices} = F.poses(prod, children);
  const jA = {mode: "stated", origin: [30, -20, 1.6], dir: [0, 0, 1], ref: [1, 0, 0], at: 2.5, mating: [30, -20, 4.1], play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}, bare: false, basis: {x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1]}, explicitRef: true};
  const jB = {mode: "stated", origin: [30, -20, 1.6], dir: [0, 0, 1], ref: [1, 0, 0], at: 2.5, mating: [30, -20, 4.1], play: {nearer: 0.2, farther: 0.2, beside: 0.2, bend: 2}, bare: false, basis: {x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1]}, explicitRef: true};
  const mate = view.flat.model.mates.get(idOf(prod, "mate", "J1-J1"));
  const pairs = mate.pins.map(p => ({pin: p, a: view.contact(mate.from[0], p.from, mate.from[1]), b: view.contact(mate.to[0], p.to, mate.to[1])}));
  const fitView = {at: new Map(view.selected.map(s => [s.path[0], s])), spot: (s, pad) => [pad.at[0], -pad.at[1], 1.6], normal: () => [0, 0, 1]};

  const tEv = Date.now();
  const evAligned = F.evaluateJoint(jA, jB, {view: fitView, pairs, MA: matrices.get(idA), MB: matrices.get(idB), name: "J1-J1"});
  // Rotate board B by 180 deg around Z in place -> every pin is mirrored relative to its wired partner!
  const reversedPairs = pairs.map((p, i) => ({pin: p.pin, a: p.a, b: pairs[pairs.length - 1 - i].b}));
  const evMirrored = F.evaluateJoint(jA, jB, {view: fitView, pairs: reversedPairs, MA: matrices.get(idA), MB: matrices.get(idB), name: "J1-J1"});
  const dtEv = Date.now() - tEv;
  assert.equal(evAligned.mismatched.length, 0, "aligned 256-pin connector has 0 mismatched pairs");
  assert.equal(evMirrored.mismatched.length, 256, "180-deg reversed 256-pin connector detects all 256 mismatches");
  for (let i = 0; i < 256; i++) {
    assert.equal(evMirrored.pairsByPlace[i].nearest, 255 - i, "exact nearest pin match at index " + i);
  }
  assert.ok(dtEv < 500, `evaluateJoint(256 pins aligned + reversed) took ${dtEv} ms`);

  // Verify mounting hole check parity with 36 mounting holes (>32 threshold for WaffleSpatial)
  const makeHoleBoard = (name, shiftFirst) => {
    const def = D.component("P2", ["1", "2"]);
    const items = [D.placed(def, "J1", 30, 20, {"1": "A", "2": "B"})];
    for (let h = 0; h < 36; h++) {
      items.push({id: "mh-" + name + "-" + h, kind: "pad", number: "H" + h, x: 4 + (h % 9) * 6 + (shiftFirst && h === 0 ? 2 : 0), y: 4 + Math.floor(h / 9) * 8, w: 3, h: 3, drill: 2.2, shape: "round", layer: "Multi", plated: false, net: ""});
    }
    const p = D.project(name, items, [def]);
    boardOf(p).outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
    publish(p, "J1", S.named(p, boardOf(p).id, [{object: "J1"}]));
    return p;
  };
  const hA = makeHoleBoard("HoleA", false), hB = makeHoleBoard("HoleB", true);
  const hProd = A.project("HoleProduct");
  S.edit(hProd, {op: "add_board", name: "HoleA", project: D.about(hA), pcb: boardOf(hA).id, revision: "working", variant: null});
  S.edit(hProd, {op: "add_board", name: "HoleB", project: D.about(hB), pcb: boardOf(hB).id, revision: "working", variant: null});
  const hiA = idOf(hProd, "instance", "HoleA"), hiB = idOf(hProd, "instance", "HoleB");
  const hfA = D.faceOf(hA, "J1"), hfB = D.faceOf(hB, "J1");
  S.edit(hProd, {op: "connect", name: "M1", from: [hiA, hfA.id], to: [hiB, hfB.id], pins: hfA.contacts.map((c, i) => ({from: c.id, to: hfB.contacts[i].id}))});
  S.edit(hProd, {op: "place", instance: hiA, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  S.edit(hProd, {op: "place", instance: hiB, pose: {datum: null, on: null, at: [0, 0, 10], turn: [0, 0, 0]}});
  const hClr = F.clearance(hProd, D.load(hProd, [hA, hB]));
  const mhFinding = hClr.findings.find(f => f.kind === "mounting-hole");
  assert.ok(mhFinding, "mounting-hole finding reported with spatial index");
  assert.equal(mhFinding.meta.unmatched, 2, "exactly 2 unmatched mounting holes detected");
}

// ============================================================================
// 2. WaffleDrawingViews — sectionOf O(S + H) & resolve O(1) parity + scaling
// ============================================================================
{
  const naiveSubtract = (solid, cuts) => {
    let out = solid.map(s => s.slice());
    for (const k of cuts) {
      out = out.flatMap(([t0, t1]) => k.t1 <= t0 || k.t0 >= t1
        ? [[t0, t1]]
        : [[t0, k.t0], [k.t1, t1]].filter(([x, y]) => y - x > 1e-6));
    }
    return out;
  };

  // Synthetic geometry with 40 cutouts and 1,000 holes along the section line (y = 50), including overlapping holes
  const outline = [[0, 0], [500, 0], [500, 100], [0, 100]];
  const cutouts = [];
  for (let i = 0; i < 40; i++) {
    const x0 = 5 + i * 12, y0 = i % 2 === 0 ? 45 : 10;
    cutouts.push([[x0, y0], [x0 + 4, y0], [x0 + 4, y0 + 10], [x0, y0 + 10]]);
  }
  const holes = [];
  for (let i = 0; i < 1000; i++) {
    const x = 1 + i * 0.49;
    // Include adjacent and overlapping holes to stress interval merge & 1e-6 sliver boundary
    const d = i % 5 === 0 ? 0.6 : 0.3;
    holes.push({at: [x, 50], d, plated: i % 2 === 0, via: true, id: "v" + i, net: "NET_" + (i % 10), ref: i < 200 ? "U1" : null, pin: i < 200 ? String(i + 1) : null});
  }
  const parts = Array.from({length: 400}, (_, i) => ({id: "p" + i, ref: "R" + i, side: i % 2 ? "Top" : "Bottom", at: [i, 50], box: [i - 0.5, 49, i + 0.5, 51], dnp: false}));
  const arcs = Array.from({length: 50}, (_, i) => ({where: "contour", i, c: [i * 10, 0], r: 2}));
  const G = {outline, cutouts, extents: [0, 0, 500, 100], holes, parts, arcs, thickness: 1.6, stack: {layers: []}};

  // Parity check on sectionBuild against naive subtraction
  const view = {id: "sec1", type: "section", parent: "b1", a: [0, 50], b: [500, 50], scale: 1};
  const ctx = {geometry: () => G, drawing: {views: [{id: "b1", type: "board"}, view]}};
  const tSec = Date.now();
  const sec = DV.sectionOf(view, ctx);
  const dtSec = Date.now() - tSec;

  // Independently compute expected solid intervals before hole subtraction
  const baseSolid = [];
  let xCur = 0;
  for (let i = 0; i < 40; i += 2) {
    const c0 = 5 + i * 12, c1 = c0 + 4;
    if (c0 > xCur) baseSolid.push([xCur, c0]);
    xCur = c1;
  }
  if (xCur < 500) baseSolid.push([xCur, 500]);
  const expSolid = naiveSubtract(baseSolid, sec.cuts);
  assert.equal(sec.solid.length, expSolid.length, "sectionOf solid interval count matches naive oracle");
  for (let i = 0; i < expSolid.length; i++) {
    assert.ok(Math.abs(sec.solid[i][0] - expSolid[i][0]) < 1e-9 && Math.abs(sec.solid[i][1] - expSolid[i][1]) < 1e-9,
      `sectionOf solid[${i}] mismatch`);
  }
  assert.ok(dtSec < 250, `sectionOf(1000 holes, 40 cutouts) took ${dtSec} ms`);

  // Parity & scaling for DV.resolve(anchor, G) across 500 anchors (ref/pin, id, position fallback, net fallback, part, arc)
  const naiveResolve = (a, G) => {
    if (a.k === "hole") {
      let h = null;
      if (a.ref != null) h = G.holes.find(x => x.ref === a.ref && String(x.pin) === String(a.pin));
      else {
        if (a.id) h = G.holes.find(x => x.id != null && x.id === a.id) || null;
        const sized = x => typeof a.d !== "number" || Math.abs(x.d - a.d) <= 1e-3;
        const near = (list, tol, pen) => { let best = Infinity, hit = null; for (const x of list) { const d = Math.hypot(x.at[0] - a.at[0], x.at[1] - a.at[1]); if (d < tol && d + pen(x) < best) { best = d + pen(x); hit = x; } } return hit; };
        if (!h && a.at) h = near(G.holes, 0.25, x => sized(x) ? 0 : 0.5);
        if (!h && a.at && a.net) h = near(G.holes.filter(x => x.via && x.net === a.net && sized(x)), 2, () => 0);
      }
      return h ? {p: h.at, r: h.d / 2, ok: true, hole: h} : {p: a.at, ok: false};
    }
    if (a.k === "part") { const p = G.parts.find(x => x.ref === a.ref); return p ? {p: p.at, ok: true} : null; }
    if (a.k === "arc") { const x = G.arcs.find(q => String(q.where) === String(a.where) && q.i === a.i); return x ? {p: x.c, r: x.r, ok: true} : null; }
    return null;
  };
  const anchors = [];
  for (let i = 0; i < 150; i++) anchors.push({k: "hole", ref: "U1", pin: String(i + 1)});
  for (let i = 0; i < 150; i++) anchors.push({k: "hole", id: "v" + (200 + i)});
  for (let i = 0; i < 100; i++) anchors.push({k: "hole", at: [1 + (300 + i) * 0.49 + 0.05, 50.03], d: 0.3});
  for (let i = 0; i < 50; i++) anchors.push({k: "hole", at: [1 + (500 + i) * 0.49 + 0.8, 50.4], net: "NET_" + ((500 + i) % 10), d: 0.3});
  for (let i = 0; i < 50; i++) anchors.push({k: "part", ref: "R" + (i * 5)});
  for (let i = 0; i < 50; i++) anchors.push({k: "arc", where: "contour", i});

  const tRes = Date.now();
  for (const a of anchors) {
    assert.deepEqual(DV.resolve(a, G), naiveResolve(a, G), "resolve parity for " + JSON.stringify(a));
  }
  const dtRes = Date.now() - tRes;
  assert.ok(dtRes < 250, `resolve(550 anchors x 1000 holes) took ${dtRes} ms`);

  // Mutation invalidation check: pushing a new hole into G.holes must be seen immediately
  G.holes.push({at: [499, 99], d: 0.5, plated: true, via: true, id: "v-new", net: "NEW", ref: null, pin: null});
  assert.equal(DV.resolve({k: "hole", id: "v-new"}, G)?.hole?.id, "v-new", "resolve index invalidates on array growth");
}

console.log("PASS T16_assemblies_fab_drawings-r2: assembly, assembly-fit, and drawing-views parity and scaling");
