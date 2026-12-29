"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "layers", "copper", "parts", "spatial", "edit-summary", "undo-store",
  "pcb-pours", "pcb-appearance", "land-contours", "pcb-text-rich", "pcb-text",
  "vectorize", "stackup", "net-intent", "signals", "rules", "viastack",
  "board-shape", "component-classes", "rooms", "polygon-pour",
  "connectivity", "connectivity-live", "drc-pours", "drc", "drc-online",
  "fab-outputs", "panel", "pour-paint", "canvas", "canvas-fast", "checks",
]) require(appFile(m + ".js"));
const Native = require("../support/native-cad.cjs");

const A = Waffle, P = WafflePolygonPour, C = WaffleConnectivity, R = WaffleRules, U = WaffleUndoStore, J = WaffleJournal;
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const track = (id, net, pts, layer = "Top", width = 0.3) => ({id, kind: "track", net, layer, width, points: pts});
const pad = (id, net, x, y, more = {}) => ({id, kind: "pad", net, x, y, w: 1.2, h: 1.2, angle: 0, drill: 0, shape: "rect", number: "1", layer: "Top", ...more});

function twoPourProject() {
  const project = A.project("PerPour");
  const doc = project.documents.find(d => d.kind === "pcb");
  doc.outline = rect(0, 0, 50, 30);
  const all = WaffleDesignQueryRecord.selector("all");
  const list = R.create().list.filter(r => ["clearance", "short", "unrouted", "polygonConnect"].includes(r.type));
  list.find(r => r.type === "clearance").gap = 0.2;
  list.push({id: "edge", type: "boardOutlineClearance", name: "Board edge", comment: "", enabled: true, priority: 1, scope: all, gap: 0.3});
  project.rules = {format: "atrium-rules", version: WaffleProjectRules.VERSION, units: "mm", list};
  doc.items = [
    pad("a1", "NET_A", 5, 10), pad("a2", "NET_A", 15, 10),
    P.make(rect(2, 5, 18, 15), {id: "pourA", net: "NET_A", layer: "Top", connectStyle: "direct", removeDeadCopper: false}),
    pad("b1", "NET_B", 28, 10), pad("b2", "NET_B", 38, 10),
    P.make(rect(25, 5, 41, 15), {id: "pourB", net: "NET_B", layer: "Top", connectStyle: "direct", removeDeadCopper: false}),
  ];
  const defs = new Map();
  P.apply(doc, defs, {project});
  return {project, doc, defs};
}

// 1. Kernel provider slot and per-pour currentRegions
{
  const {project, doc, defs} = twoPourProject();
  const savedProvider = WaffleCopper.provider();
  try {
    WaffleCopper.provide(null);
    const unknown = WaffleCopper.inspect(doc, defs, {project});
    assert.equal(unknown.state, "unknown", "without provider, owned pours are never current");
    assert.equal(WaffleCopper.currentRegions(unknown).length, 0);
  } finally {
    WaffleCopper.provide(savedProvider);
  }

  // Add an ownerless region and make only pourA stale.
  const ownerless = WafflePCBPours.region([rect(2, 20, 10, 26)], "Top", "ART", {});
  doc.pcbDrawing.pours.push(ownerless);
  doc.items.push(track("late", "OTHER", [[10, 4], [10, 16]]));

  const report = WaffleCopper.inspect(doc, defs, {project});
  assert.equal(report.state, "stale");
  assert.equal(report.owners.pourA, "stale");
  assert.equal(report.owners.pourB, "poured");
  const cur = WaffleCopper.currentRegions(report);
  assert.ok(cur.some(r => r.polygon === "pourB"), "current pour stays in currentRegions");
  assert.ok(!cur.some(r => r.polygon === "pourA"), "stale pour is excluded from currentRegions");
  assert.ok(cur.includes(ownerless), "ownerless region stays in currentRegions");
}

// 2. Per-pour display (canvas + panel) when one pour is stale
{
  const {project, doc, defs} = twoPourProject();
  doc.items.push(track("late", "OTHER", [[10, 4], [10, 16]]));
  assert.equal(P.displayState(doc, defs), "partial");
  const shown = P.displayPours(doc, defs);
  assert.ok(shown.some(r => r.polygon === "pourB"), "displayPours keeps current pourB");
  assert.ok(!shown.some(r => r.polygon === "pourA"), "displayPours hides stale pourA");

  let fills = 0;
  const ctx = new Proxy({fill(...args) { if (args.includes("evenodd")) fills++; }}, {get: (o, k) => o[k] ?? (() => {})});
  const view = WaffleCanvas.create({getContext: () => ctx, getBoundingClientRect: () => ({width: 800, height: 600})});
  view.fit(doc, defs, "board");
  view.render(doc, defs, {grid: false, layer: "Top", project});
  assert.equal(view.pourState(doc, defs), "partial");
  assert.equal(fills, 1, "canvas paints only the current pour");

  // Panel canvas view keeps pourB and drops stale pourA.
  const panelDoc = WafflePanel.create(project, {board: doc.id, cols: 1, rows: 1, separation: "vscore"});
  project.documents.push(panelDoc);
  const flat = WafflePanel.flatten(project, panelDoc, defs, {canvas: true}).doc;
  const flatPours = WaffleCopper.regions(flat);
  assert.equal(flatPours.length, 1, "panel keeps the current pour and drops the stale one");
  assert.equal(flatPours[0].net, "NET_B");
}

// 3. Per-pour connectivity (full and live) + ownerless copper joins, holes, foreign short, and no-net bridge
{
  const {project, doc, defs} = twoPourProject();
  doc.items.push(track("late", "OTHER", [[10, 4], [10, 16]]));
  U.reset(); J.record(project);
  for (const res of [C.inspectFull(doc, defs, {project}), C.inspect(doc, defs, J, {project})]) {
    const a = res.nets.find(n => n.name === "NET_A");
    const b = res.nets.find(n => n.name === "NET_B");
    assert.equal(a.islands, 2, "stale pourA no longer joins NET_A");
    assert.equal(b.islands, 1, "current pourB still joins NET_B");
  }

  // Ownerless copper: joins same-net tracks, ignores track inside hole, calls foreign short and no-net bridge.
  const p2 = A.project("Ownerless"), d2 = p2.documents.find(d => d.kind === "pcb");
  d2.outline = rect(0, 0, 60, 40);
  d2.items = [
    // Two tracks of NET_JOIN touching ownerless region with a hole, plus a track of NET_HOLE inside the hole
    track("j1", "NET_JOIN", [[3, 5], [5, 5]]),
    track("j2", "NET_JOIN", [[15, 5], [17, 5]]),
    track("inHole", "NET_HOLE", [[9, 9], [11, 9]]),
    // Foreign track crossing ownerless region of NET_ART (no other items on NET_ART)
    track("cross", "NET_FOREIGN", [[25, 10], [35, 10]]),
    // Two nets bridged by a no-net ownerless region
    track("br1", "NET_X", [[42, 6], [48, 6]]),
    track("br2", "NET_Y", [[42, 14], [48, 14]]),
    // Untouched ownerless region on NET_JOIN must not create a second island
  ];
  d2.pcbDrawing = {annotations: {}, pours: [
    WafflePCBPours.region([rect(4, 4, 16, 16), rect(7, 7, 13, 13)], "Top", "NET_JOIN", {}),
    WafflePCBPours.region([rect(4, 24, 12, 30)], "Top", "NET_JOIN", {}),
    WafflePCBPours.region([rect(27, 5, 33, 15)], "Top", "NET_ART", {}),
    WafflePCBPours.region([rect(43, 5, 47, 15)], "Top", "", {}),
  ]};
  U.reset(); J.record(p2);
  for (const [label, res] of [["full", C.inspectFull(d2, defs, {project: p2})], ["live", C.inspect(d2, defs, J, {project: p2})]]) {
    const join = res.nets.find(n => n.name === "NET_JOIN");
    assert.equal(join.islands, 1, label + ": ownerless region joins NET_JOIN and untouched region adds no island");
    const hole = res.nets.find(n => n.name === "NET_HOLE");
    assert.equal(hole.shorted, false, label + ": track inside cutout hole does not short ownerless region");
    const foreign = res.nets.find(n => n.name === "NET_FOREIGN");
    assert.equal(foreign.shorted, true, label + ": foreign track crossing ownerless region is a short");
    assert.ok(res.shorts.some(s => s.nets.includes("NET_ART") && s.nets.includes("NET_FOREIGN") && (s.fromId === null || s.toId === null)),
      label + ": direct short with ownerless region carries null id");
    assert.ok(res.shorts.some(s => s.bridge && s.nets.includes("NET_X") && s.nets.includes("NET_Y")),
      label + ": no-net ownerless region bridging two nets reports a bridge short");
  }
  // Live connectivity with BOTH a linked pour and an ownerless region + subsequent edit touching the ownerless region.
  {
    const {project: p3, doc: d3, defs: defs3} = twoPourProject();
    d3.pcbDrawing.pours.push(WafflePCBPours.region([rect(2, 20, 12, 26)], "Top", "ART", {}));
    U.reset(); J.record(p3);
    const live1 = C.inspect(d3, defs3, J, {project: p3});
    assert.equal(live1.nets.find(n => n.name === "NET_A").islands, 1);
    d3.items.push(track("artCross", "OTHER", [[5, 19], [5, 27]]));
    J.record(p3, {doc: d3, items: ["artCross"]});
    const live2 = C.inspect(d3, defs3, J, {project: p3});
    assert.ok(live2.nets.find(n => n.name === "OTHER").shorted, "incremental edit touching ownerless region detects short");
    assert.deepEqual(live2.shorts, C.inspectFull(d3, defs3, {project: p3}).shorts);
  }
}

// 4. Per-pour thermal relief DRC (rules.js + drc-online.js)
{
  const project = A.project("Thermals");
  const doc = project.documents.find(d => d.kind === "pcb");
  doc.outline = rect(0, 0, 60, 30);
  const all = WaffleDesignQueryRecord.selector("all");
  const list = R.create().list.filter(r => ["clearance", "polygonConnect"].includes(r.type));
  list.find(r => r.type === "clearance").gap = 0.2;
  const pc = list.find(r => r.type === "polygonConnect");
  pc.minEntries = 4; pc.entries = 4; pc.style = "relief";
  project.rules = {format: "atrium-rules", version: WaffleProjectRules.VERSION, units: "mm", list};
  // Two pours each with a pad whose thermal spokes are starved by nearby foreign tracks on 3 sides
  const starved = (ox, prefix, net) => [
    pad(prefix + "p", net, ox + 10, 10),
    track(prefix + "b1", "BLK_" + prefix, [[ox + 8.0, 9.0], [ox + 12.0, 9.0]], "Top", 0.3),
    track(prefix + "b2", "BLK_" + prefix, [[ox + 8.0, 11.0], [ox + 12.0, 11.0]], "Top", 0.3),
    track(prefix + "b3", "BLK_" + prefix, [[ox + 9.0, 9.0], [ox + 9.0, 11.0]], "Top", 0.3),
    P.make(rect(ox + 2, 2, ox + 18, 18), {id: "pour_" + prefix, net, layer: "Top", connectStyle: "relief", reliefEntries: 4, removeDeadCopper: false}),
  ];
  doc.items = [...starved(0, "A", "NET_A"), ...starved(25, "B", "NET_B")];
  const defs = new Map();
  P.apply(doc, defs, {project});
  const rules = R.stored(doc, project);
  const before = R.drc(doc, defs, rules, {types: ["polygonConnect"], project});
  assert.equal(before.violations.length, 2, "both pours start with a starved thermal");

  // Make only pour_A stale; pour_B remains current.
  doc.items.push(track("lateA", "OTHER", [[5, 3], [5, 17]]));
  const after = R.drc(doc, defs, rules, {types: ["polygonConnect"], project});
  assert.equal(after.violations.length, 1, "current pour_B still reports its starved thermal while pour_A is stale");
  assert.equal(after.violations[0].id, "Bp");
  assert.ok(after.notes.some(n => /out of date/i.test(n)), "stale note is still emitted");

  // Online DRC keeps pour_B's finding and clears pour_A's.
  const online = WaffleDRCOnline.create();
  const baseDoc = JSON.parse(JSON.stringify(doc));
  baseDoc.items.pop();
  const proj2 = {...project, documents: [baseDoc]};
  WaffleSignals.attach(proj2);
  U.reset(); J.record(proj2);
  const r0 = online.update(baseDoc, defs, rules, {project: proj2, journal: J});
  assert.equal(r0.violations.filter(v => v.type === "polygonConnect").length, 2);
  baseDoc.items.push(track("lateA2", "OTHER", [[5, 3], [5, 17]]));
  J.record(proj2, {doc: baseDoc, items: ["lateA2"]});
  const r1 = online.update(baseDoc, defs, rules, {project: proj2, journal: J});
  const pc1 = r1.violations.filter(v => v.type === "polygonConnect");
  assert.equal(pc1.length, 1, "online DRC keeps current pour_B thermal finding while pour_A is stale");
  assert.equal(pc1[0].id, "Bp");
}

// 5. Detached board without project keeps current pour connections and still detects stale pours
{
  const {project, doc, defs} = twoPourProject();
  doc.items.push(track("late", "OTHER", [[10, 4], [10, 16]]));
  const checkBare = (p, label) => {
    const q = JSON.parse(JSON.stringify(p)), d = q.documents.find(x => x.kind === "pcb"), lib = new Map();
    const withProj = C.inspect(d, lib, undefined, {project: q}).nets.map(n => [n.name, n.islands, !!n.shorted]);
    const noProj = C.inspect(d, lib, undefined, {}).nets.map(n => [n.name, n.islands, !!n.shorted]);
    assert.deepEqual(noProj, withProj, label + ": connectivity matches with and without project");
    const rules = R.stored(d, q);
    const drcWith = R.drc(d, lib, rules, {types: ["unrouted"], project: q}).violations.map(v => v.title).sort();
    const drcWithout = R.drc(d, lib, rules, {types: ["unrouted"]}).violations.map(v => v.title).sort();
    assert.deepEqual(drcWithout, drcWith, label + ": DRC unrouted matches with and without project");
    const drcDefault = R.drc(d, lib, undefined, {types: ["unrouted"]}).violations.map(v => v.title).sort();
    assert.deepEqual(drcDefault, drcWith, label + ": DRC with default rules without project keeps current pours");
    // Tampering with stored copper contours must still invalidate in detached mode.
    const tampered = JSON.parse(JSON.stringify(p)), td = tampered.documents.find(x => x.kind === "pcb");
    const pb = td.pcbDrawing.pours.find(r => r.polygon === "pourB");
    if (pb) pb.net = "TAMPERED";
    assert.equal(P.inspectCopper(td, lib, {}).owners.pourB, "stale", label + ": contour tamper detected without project");
  };
  checkBare(project, "in-memory");
  checkBare(Native.nativeRoundTrip(project), "after format-2 round-trip");
  // Cached array identity in partial display mode for WebGL2 gesture reuse.
  const rep = P.inspectCopper(doc, defs, {project});
  assert.equal(WaffleCopper.currentRegions(rep), WaffleCopper.currentRegions(rep), "currentRegions caches partial list per report");
  assert.equal(P.displayPours(doc, defs), P.displayPours(doc, defs), "displayPours preserves list identity in partial state");
}

// 6. Problems check layers invalidate when a derived pour refill advances v.pours
{
  const {project, doc, defs} = twoPourProject();
  U.reset(); J.record(project);
  doc.items.push(track("lateP", "OTHER", [[10, 4], [10, 16]]));
  J.record(project, {doc, items: ["lateP"]});
  const v0 = WaffleChecks.docVersion(doc, project);
  assert.ok(v0, "docVersion returns a version string");
  // Derived refill touches only pcbDrawing/sourcePourSignature (advances v.pours, not v.items or v.outer).
  P.apply(doc, defs, {project, derived: true});
  J.record(project, {doc, items: [], fields: ["pcbDrawing", "sourcePourSignature"]});
  const v1 = WaffleChecks.docVersion(doc, project);
  assert.notEqual(v1, v0, "derived pour refill advances checks docVersion");
}

// 7. Ownerless shorts are marked poured in full & live connectivity and not duplicated in checkBoard
{
  const project = A.project("OwnerlessBridge");
  const doc = project.documents.find(d => d.kind === "pcb");
  doc.outline = rect(0, 0, 50, 30);
  doc.items = [
    pad("pa", "A", 6, 10),
    pad("pb", "B", 24, 10),
    track("bridge", "", [[10, 10], [20, 10]]),
  ];
  doc.pcbDrawing = {
    annotations: {},
    pours: [
      WafflePCBPours.region([rect(2, 6, 12, 14)], "Top", "A", {}),
      WafflePCBPours.region([rect(18, 6, 28, 14)], "Top", "B", {}),
    ],
  };
  const defs = new Map();
  const full = C.inspect(doc, defs);
  assert.equal(full.shorts.length, 1, "full connectivity detects ownerless bridge short");
  assert.equal(full.shorts[0].bridge, true);
  assert.equal(full.shorts[0].poured, true);
  U.reset(); J.record(project);
  const live = WaffleConnectivityLive.inspect(doc, defs, J, new WeakMap());
  assert.equal(live.shorts.length, 1, "live connectivity detects ownerless bridge short");
  assert.equal(live.shorts[0].poured, true);
  const drc = R.checkBoard(doc, defs, R.create(), {project});
  const shorts = drc.violations.filter(v => v.type === "short");
  assert.equal(shorts.length, 1, "checkBoard reports one short without duplicating WaffleDRCPours");
  assert.equal(shorts[0].poured, true);

  // Solid direct short on the same island as an ownerless direct short: both are reported in checkBoard.
  const mix = A.project("MixedDirectShort");
  const md = mix.documents.find(d => d.kind === "pcb");
  md.outline = rect(0, 0, 50, 30);
  md.items = [
    track("t1", "A", [[4, 10], [10, 10]]),
    track("t2", "A", [[10, 10], [20, 10]]),
    track("t3", "B", [[18, 6], [18, 14]]),
  ];
  md.pcbDrawing = {
    annotations: {},
    pours: [WafflePCBPours.region([rect(2, 6, 8, 14)], "Top", "B", {})],
  };
  const mFull = C.inspectFull(md, defs);
  assert.equal(mFull.shorts.length, 1);
  assert.equal(mFull.shorts[0].poured, undefined, "solid witness beats ownerless witness in direct short");
  U.reset(); J.record(mix);
  const mLive = WaffleConnectivityLive.inspect(md, defs, J, new WeakMap());
  assert.deepEqual(mLive.shorts, mFull.shorts, "live connectivity matches full on mixed direct short");
  const mDrc = R.checkBoard(md, defs, R.create(), {project: mix}).violations.filter(v => v.type === "short");
  assert.equal(mDrc.length, 2, "checkBoard keeps solid track-to-track short alongside WaffleDRCPours short");
  assert.ok(mDrc.some(v => !v.poured), "solid short is reported");
  assert.ok(mDrc.some(v => v.poured), "poured short is reported");
}

// 8. Saving via Format2 matches apply() for copperBasis.board with and without project.rules
{
  const project = A.project("BoardBasisSave");
  const sch = project.documents.find(d => d.kind === "schematic");
  sch.items = [
    {id: "w1", kind: "wire", points: [[0, 0], [10, 0]]},
    {id: "nl1", kind: "netlabel", x: 5, y: 0, text: "GND"},
    {id: "d1", kind: "directive", x: 5, y: 0, name: "Power", netClass: "Power"},
  ];
  const doc = project.documents.find(d => d.kind === "pcb");
  doc.outline = rect(0, 0, 40, 30);
  doc.items = [
    pad("p1", "GND", 8, 10),
    P.make(rect(2, 4, 20, 20), {id: "gnd", net: "GND", layer: "Top", connectStyle: "direct", removeDeadCopper: false}),
  ];
  const defs = new Map();
  P.apply(doc, defs, {project});
  const saved = Native.nativeRoundTrip(project);
  const reopened = saved.documents.find(d => d.kind === "pcb");
  assert.deepEqual(reopened.items.find(i => i.id === "gnd").copperBasis, doc.items.find(i => i.id === "gnd").copperBasis,
    "Format2 round-trip matches apply() copperBasis when project.rules is absent");
  assert.equal(P.inspectCopper(reopened, new Map()).state, "current", "detached reopened board stays current");

  // adopt() on a signals-attached project-ruled board writes pourBoardSignatures so detached copies stay current.
  const {project: ap, doc: ad, defs: adefs} = twoPourProject();
  WaffleSignals.attach(ap);
  delete ad.pcbDrawing.pourSignatures;
  delete ad.pcbDrawing.pourBoardSignatures;
  delete ad.pcbDrawing.pourSignatureVersion;
  ad.pcbDrawing.sourceFill = true;
  WafflePCBPours.storeSignature(ad, adefs, ap);
  assert.equal(P.adopt(ad, adefs, {project: ap}), true, "adopt succeeds on attached project-ruled board");
  assert.ok(ad.pcbDrawing.pourBoardSignatures && Object.keys(ad.pcbDrawing.pourBoardSignatures).length > 0,
    "adopt writes pourBoardSignatures even when doc is signals-attached");
  const detachedAd = JSON.parse(JSON.stringify(ad));
  assert.equal(P.inspectCopper(detachedAd, new Map(), {}).state, "current",
    "detached copy of adopted attached board stays current");
}

console.log("copper-currency-per-pour: all checks passed");
