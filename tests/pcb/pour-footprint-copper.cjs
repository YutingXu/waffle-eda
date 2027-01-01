"use strict";
// Footprint copper that names no net is the copper of the part's pad it reaches (WaffleLandContours.partShapes), for
// the design rules and for a pour alike.
//   * a tab over a pad, a chain of segments from it, a circle: a pour of the pad's net joins them, a pour of another
//     net keeps its clearance, and the poured copper check finds nothing in either;
//   * copper that reaches no pad, another layer's pad or only the drill has no net, and both pours clear it;
//   * copper and keep-outs on Multi are on every copper layer: each layer's pour reads them;
//   * a net tie's copper has the tie's first net;
//   * Remove Dead Copper keeps an island for such copper only where it reaches a pad of its net on the pour's layer:
//     nothing joins the layers of a line on Multi;
//   * copper poured round a pad's own tab, or over Multi copper, reads stale, and a pour it does not change keeps its
//     signature; so does copper that came with the board, whatever its rules, and films are made of that copper.
const assert = require("node:assert/strict"), {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "pcb-appearance", "pcb-pours", "pcb-text-rich", "pcb-text", "stackup", "net-intent", "signals", "query", "net-ties", "land-contours",
  "rules", "project-rules", "viastack", "board-shape", "polygon-pour", "drc-pours", "undo-store"]) require(appFile(m + ".js"));
const {nativeRoundTrip} = require("../support/native-cad.cjs");
const P = WafflePolygonPour, I = P._internal, only = process.argv[2]; // (a case's name runs that case alone)
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]], GAP = .3;
let passed = 0;
const test = (name, run) => { if (only && !name.includes(only)) return; run(); passed++; console.log("ok - " + name); };

const pad = (number, x, y, more) => ({number, x, y, w: 1, h: 1, shape: "rect", layer: "Top", ...more});
const line = (points, more) => ({kind: "path", layer: "Top", width: .3, points, ...more});
const region = (points, more) => ({kind: "path", layer: "Top", width: 0, fill: true, closed: true, points, ...more});
// [the part's shapes, points of their copper, the net it has (null: none), more of the footprint; joined: the layers where
// that copper reaches a pad of its net, all of layers unless given]
const PARTS = {
  tab: {shapes: [region(rect(0, -.4, 3, .4))], at: [[2.5, 0]], net: "A"},
  chain: {shapes: [line([[0, 0], [0, 3]]), line([[0, 3], [3, 3]]), region(rect(2.8, 2.5, 4, 3.5))], at: [[0, 2], [2, 3], [3.8, 3]], net: "A"},
  circle: {shapes: [{kind: "circle", layer: "Top", x: 1, y: 0, r: .8, width: .3}], at: [[1.8, 0]], net: "A", noFeature: true}, // (a footprint's circle is no feature of the rules)
  apart: {shapes: [region(rect(2, -.4, 3, .4))], at: [[2.5, 0]], net: null},
  behind: {shapes: [region(rect(0, -.4, 3, .4), {layer: "Bottom"})], at: [[2.5, 0]], net: null, layers: ["Bottom"]},
  multi: {shapes: [line([[0, 0], [0, 4]], {layer: "Multi"})], at: [[0, 3]], net: "A", layers: ["Top", "Bottom"], joined: ["Top"]},
  multiArea: {shapes: [region(rect(0, -.4, 3, .4), {layer: "Multi"})], at: [[2.5, 0]], net: "A", layers: ["Top", "Bottom"], joined: ["Top"]},
  multiApart: {shapes: [line([[3, 0], [3, 4]], {layer: "Multi"})], at: [[3, 3]], net: null, layers: ["Top", "Bottom"]},
  multiNamed: {shapes: [line([[3, 0], [3, 4]], {layer: "Multi", net: "B"})], at: [[3, 3]], net: "B", layers: ["Top", "Bottom"], joined: []},
  multiDrilled: {pads: [pad("1", 0, 0, {layer: "Multi", shape: "round", drill: .5})], shapes: [line([[0, 0], [0, 4]], {layer: "Multi"})], at: [[0, 3]], net: "A", layers: ["Top", "Bottom"]},
  throughMulti: {shapes: [line([[0, 0], [0, 4]], {layer: "Bottom"}), line([[0, 0], [2, 0]], {layer: "Multi"})], at: [[0, 3]], net: "A", layers: ["Bottom"], joined: []},
  multiCircle: {shapes: [{kind: "circle", layer: "Multi", x: 3, y: 0, r: .8, width: .3}], at: [[3, 0]], net: null, layers: ["Top", "Bottom"], noFeature: true},
  multiKeepout: {shapes: [region(rect(2, -.4, 3, .4), {layer: "Multi", keepout: true})], at: [[2.5, 0]], net: null, layers: ["Top", "Bottom"], noFeature: true},
  drilled: {pads: [pad("1", 0, 0, {layer: "Multi", shape: "round", w: 3, h: 3, drill: 2})], shapes: [region(rect(-.2, -.2, .2, .2))], at: [[0, 0]], net: null},
  tie: {footprint: {netTie: true, netTieGroups: [["1", "2"]]}, pads: [pad("1", 0, 0), pad("2", 4, 0)], shapes: [line([[0, 0], [4, 0]])], at: [[2, 0]], net: "A", nets: {1: "A", 2: "B"}, tie: true},
  tieBehind: {footprint: {netTie: true, netTieGroups: [["1", "2"]]}, pads: [pad("1", 0, 0), pad("2", 4, 0)], shapes: [line([[0, 0], [4, 0]], {layer: "Bottom"})], at: [[2, 0]], net: "A", nets: {1: "A", 2: "B"}, tie: true, layers: ["Bottom"], joined: []},
  named: {shapes: [line([[3, 0], [3, 4]], {layer: "Bottom", net: "B"})], at: [[3, 3]], net: "B", layers: ["Bottom"]},
};
function board(kind, net, angle = 0, layer = PARTS[kind].layers?.[0] || "Top") {
  const project = Waffle.project("Footprint copper"), doc = project.documents.find(d => d.kind === "pcb"), k = PARTS[kind];
  project.library.push({id: "chip", name: kind, footprint: {name: kind, pads: k.pads || [pad("1", 0, 0)], shapes: Waffle.clone(k.shapes), ...k.footprint}});
  doc.outline = rect(0, 0, 40, 40);
  doc.items = [Object.assign(P.make(rect(1, 1, 39, 39), {layer, net, clearance: GAP, connectStyle: "direct", removeDeadCopper: false}), {id: "pour"}),
    {id: "part", kind: "part", def: "chip", ref: "E1", value: "", x: 20, y: 20, angle, layer: "Top", pinNets: k.nets || {1: "A"}}];
  WaffleSignals.attach(project);
  const b = {project, doc, defs: new Map(project.library.map(d => [d.id, d])), kind: k};
  b.points = k.at.map(([x, y]) => Waffle.world([x, y], doc.items[1]));
  return b;
}
const fill = b => P.apply(b.doc, b.defs, {project: b.project, reuse: false});
const covered = (b, [x, y]) => b.doc.pcbDrawing.pours.some(r => P.rings(r).filter(q => I.core.pointInRing(x, y, q) === 1).length % 2 === 1);
const gap = (b, [x, y]) => { let d = Infinity; for (const r of b.doc.pcbDrawing.pours) for (const q of P.rings(r)) for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) d = Math.min(d, Waffle.nearSegment([x, y], [q[j], q[j + 1]], [q[i], q[i + 1]])); return d; };
const nets = b => WaffleRules.kit.extract(b.doc, b.defs, {project: b.project, copperOnly: true}).copper.filter(f => f.id === "part" && f.kind !== "pad" && f.kind !== "text").map(f => f.net);

test("a pour of a pad's net joins the pad's own tab, a pour of another net clears it, and the design rules agree", () => {
  for (const kind of Object.keys(PARTS)) for (const angle of [0, 30]) for (const layer of PARTS[kind].layers || ["Top"]) {
    const k = PARTS[kind], what = [kind, angle, layer].join(" ");
    for (const net of ["A", "OTHER"]) {
      const b = board(kind, net, angle, layer);
      fill(b);
      if (!k.noFeature) assert.deepEqual([...new Set(nets(b))], [k.net || ""], what + ": the rules' net");
      for (const at of b.points) {
        const joined = net === k.net;
        assert.equal(covered(b, at), joined, what + ", poured with " + net + ": copper at " + at);
        if (!joined) assert.ok(gap(b, at) >= GAP - 1e-3, what + ": cleared");
      }
      // An import's own copper is joined to the same shapes.
      if (net === k.net && !k.noFeature) {
        const {pours} = b.doc.pcbDrawing, links = () => JSON.stringify(pours.map(r => r.links.map(String).sort())), poured = links();
        assert.equal(poured.includes("part,shape0"), (k.joined || [layer]).includes(layer), what);
        P.linkStored(b.doc, b.defs, pours);assert.equal(links(), poured, what + ": links");
      }
      const found = WaffleDRCPours.verify(b.doc, b.defs, WaffleRules.defaults(), {project: b.project}).violations;
      assert.deepEqual(found.map(v => v.title), [], what + ", poured with " + net);
      assert.deepEqual(P.stale(b.doc, b.defs, {project: b.project}), []);
    }
  }
});

test("Remove Dead Copper keeps a pour for a part's copper only where that copper reaches a pad of its net", () => {
  for (const kind of Object.keys(PARTS)) for (const layer of PARTS[kind].layers || ["Top"]) {
    const k = PARTS[kind], b = board(kind, k.net || "A", 0, layer), what = kind + " " + layer;
    if (kind === "drilled") continue; // (its copper lies in the pad)
    b.doc.items[0].removeDeadCopper = true;
    // The pads lie outside the pour: the shape alone can keep the copper.
    const [x, y] = b.points.at(-1);b.doc.items[0].points = rect(x - .4, y - .4, x + 9, y + 9);
    fill(b);
    const kept = !!k.net && (k.joined || [layer]).includes(layer), {pours = []} = b.doc.pcbDrawing;
    assert.equal(pours.length > 0, kept, what);
    if (kept) assert.ok(covered(b, b.points.at(-1)), what);
    assert.equal(P.outputCopper(b.doc, b.defs, {project: b.project}).regions.length > 0, kept, what + ": the films' copper");
    assert.deepEqual(P.stale(b.doc, b.defs, {project: b.project}), [], what);
  }
});

// The board as its file has it from a build that signed with version 5.
function signBefore(doc, inputs) {
  Object.assign(doc.pcbDrawing, {pourSignatures: {pour: inputs}, pourSignatureVersion: 5});
  doc.items[0].copperBasis.inputs = inputs;
}

test("copper from before reads stale round a pad's own tab and over Multi copper, and nowhere else", () => {
  // The signatures of these boards while a pour cleared the tab.
  const before = {A: "5:05b5fab31d25ceb9", OTHER: "5:cdd9a5aa64e1e758"};
  for (const net of ["A", "OTHER"]) {
    const b = board("tab", net);fill(b);
    signBefore(b.doc, before[net]);
    assert.deepEqual(P.stale(b.doc, b.defs, {project: b.project}), net === "A" ? ["pour"] : [], net);
  }
  // Copper on Multi was not read: a pour on any layer that filled over it.
  const multi = {Top: "5:ee62370008b3b0a2", Bottom: "5:6ca2c847d074dbc3"}, unreadMulti = {farTop: "5:cc61d81d48022111", farBottom: "5:09608adafaa051b0",
    bareTop: "5:ff4c02931ad29ca9", bareBottom: "5:e5524d3460d1a108"};
  for (const layer of ["Top", "Bottom"]) {
    const b = board("multi", "A", 0, layer);fill(b);
    signBefore(b.doc, multi[layer]);
    assert.deepEqual(P.stale(b.doc, b.defs, {project: b.project}), ["pour"], "a Multi line on the pad, poured on " + layer);
    // One it does not reach, and a line that draws nothing.
    for (const unread of ["far", "bare"]) {
      const c = board("multi", "OTHER", 0, layer), shape = c.project.library.at(-1).footprint.shapes[0];
      if (unread === "far") c.doc.items[0].points = rect(1, 1, 14, 14); else shape.width = 0;
      const signed = P.polygonSignatures(c.doc, c.defs, {project: c.project, signatureVersion: 5}).pour;
      assert.equal(signed, unreadMulti[unread + layer], unread + " " + layer);
    }
  }
});

test("copper that came with the board stays current, films are made of it, and a repour here signs what it read", () => {
  // The signatures of these boards from before: the pour's, the same under a query's rule (which signs the gap of each
  // object too), and the import's stamp of that board.
  const before = {tab: ["5:05b5fab31d25ceb9", "5:d16c0d07874fb123", "1a1bd2e482edef12"], multi: ["5:ee62370008b3b0a2", "5:b8d49c0d069ff709", "d21e72d15ddb4e9d"],
    multiApart: ["5:b35c597eef9b30cc", "5:2ff2d50b80e94027", "30042d38927ff8ca"], tie: ["5:598d2c484da77262", "5:496d58b9cabeb7a3", "a73b964fdff23a83"]};
  const rule = (id, priority, gap, scope) => ({id, type: "clearance", name: id, enabled: true, priority, gap, scope, scope2: {kind: "all"}});
  for (const kind of Object.keys(before)) for (const queried of [false, true]) {
    const b = board(kind, "A"), options = {project: b.project}, what = kind + (queried ? " under a query's rule" : "");
    if (queried) {
      b.project.rules = {version: 3, units: "mm", list: [rule("all", 2, .2, {kind: "all"}), rule("query", 1, .5, {languageVersion: 1, source: 'object.net = "A"'})]};
      delete b.doc.items[0].clearance;
    }
    fill(b);
    const drawing = b.doc.pcbDrawing, here = {...drawing.pourSignatures}, late = P.polygonSignatures(b.doc, b.defs, {...options, signatureVersion: 5}).pour, came = {pour: before[kind][+queried]};
    for (const r of drawing.pours) r.source = "altium";
    signBefore(b.doc, came.pour);
    assert.deepEqual(P.polygonSignatures(b.doc, b.defs, {...options, signatureVersion: 5}), came, what);
    assert.deepEqual(P.stale(b.doc, b.defs, options), [], what);
    const films = P.outputCopper(b.doc, b.defs, {...options, solve: true});
    assert.equal(films.state, "current", what);
    assert.ok(films.regions.length && films.regions.every((r, n) => r === drawing.pours[n]), what + ": the films' copper");
    // An import that is not adopted yet is verified by the stamp of its board.
    if (queried) assert.equal(WafflePCBPours.signature({...b.doc, pcbDrawing: {...drawing, sourceFill: true}}, b.defs, b.project), before[kind][2], what + ": the import's stamp");
    fill(b);
    assert.ok(b.doc.pcbDrawing.pours.every(r => r.source === undefined));
    assert.deepEqual(b.doc.pcbDrawing.pourSignatures, here, what + ": poured here");
    assert.notEqual(late, came.pour, what);
    assert.deepEqual(P.stale(b.doc, b.defs, options), []);
  }
});

test("the joins read while an edit of the footprint is not yet recorded are not kept once it is put back", () => {
  const b = board("tab", "A"), [part] = b.doc.items.filter(i => i.id === "part"), [shape] = b.project.library.at(-1).footprint.shapes, points = shape.points, tracker = globalThis.WaffleJournal;
  let editing = true;
  globalThis.WaffleJournal = {libraryVersion: () => 1, unrecorded: () => editing};
  try {
    const net = () => WaffleLandContours.partShapes(part, b.defs, b.doc)[0].net || null;
    shape.points = rect(2, -.4, 3, .4);
    assert.equal(net(), null);
    shape.points = points;editing = false;
    assert.equal(net(), "A");
  } finally { globalThis.WaffleJournal = tracker; }
});
test("a saved board's joined tab is current, and a pad that changes net makes its tab's pour stale", () => {
  const b = board("chain", "A");fill(b);
  const saved = nativeRoundTrip(b.project), doc = saved.documents.find(d => d.kind === "pcb"), again = {...b, project: saved, doc, defs: new Map(saved.library.map(d => [d.id, d]))};
  WaffleSignals.attach(saved);
  assert.deepEqual(P.stale(doc, again.defs, {project: saved}), []);
  for (const at of b.points) assert.ok(covered(again, at), "the pour joins the chain");
  doc.items.find(i => i.id === "part").pinNets = {1: "B"};
  assert.deepEqual(P.stale(doc, again.defs, {project: saved}), ["pour"]);
  fill(again);for (const at of b.points) assert.ok(!covered(again, at) && gap(again, at) >= GAP - 1e-3);
});

test("mirrored parts pour, clear, bound and invalidate at mirrored coordinates", () => {
  const arcPts = [];
  for (let i = 0; i <= 8; i++) { const a = (i / 8) * Math.PI / 2; arcPts.push([4 + Math.cos(a), 5 - Math.sin(a)]); }
  const fp = {
    name: "AsymMirror",
    pads: [pad("1", 2, 0)],
    shapes: [
      region(rect(3, -1, 6, 1)),
      {kind: "circle", layer: "Top", x: 5, y: -4, r: .7, width: .2},
      {kind: "path", layer: "Top", width: .3, points: arcPts, arc: {kind: "arc", c: [4, 5], r: 1, start: 0, end: 90, ccw: true}},
      region(rect(7, -1, 9, 1), {keepout: true}),
      {kind: "path", layer: "Top", width: 0, closed: true, cutout: true, points: rect(7, 2, 9, 4)}
    ]
  };
  for (const angle of [0, 90]) {
    const project = Waffle.project("Mirrored pour"), doc = project.documents.find(d => d.kind === "pcb");
    project.library.push({id: "asym", name: "asym", footprint: Waffle.clone(fp)});
    doc.outline = rect(0, 0, 40, 40);
    doc.items = [
      Object.assign(P.make(rect(1, 1, 39, 39), {layer: "Top", net: "OTHER", clearance: GAP, connectStyle: "direct", removeDeadCopper: false}), {id: "pour"}),
      {id: "part", kind: "part", def: "asym", ref: "U1", value: "", x: 20, y: 20, angle, layer: "Top", mirror: true, pinNets: {1: "A"}}
    ];
    WaffleSignals.attach(project);
    const defs = new Map(project.library.map(d => [d.id, d]));
    const part = doc.items[1], unmirrored = {...part, mirror: false};
    const b = {project, doc, defs};
    fill(b);
    const locals = [[4.5, 0], [5, -4], [4.7, 4.3], [8, 0], [8, 3]];
    const box = I.itemBox(part, defs);
    for (const loc of locals) {
      const mPt = Waffle.world(loc, part), uPt = Waffle.world(loc, unmirrored);
      assert.equal(covered(b, mPt), false, `angle=${angle} mirrored point ${loc} -> ${mPt} must be cleared`);
      assert.equal(covered(b, uPt), true, `angle=${angle} unmirrored ghost ${loc} -> ${uPt} must stay filled`);
      assert.ok(mPt[0] >= box[0] - 1e-6 && mPt[0] <= box[2] + 1e-6 && mPt[1] >= box[1] - 1e-6 && mPt[1] <= box[3] + 1e-6,
        `angle=${angle} itemBox ${JSON.stringify(box)} must contain mirrored point ${JSON.stringify(mPt)}`);
    }
    assert.deepEqual(P.stale(doc, defs, {project}), [], `angle=${angle} fresh after fill`);
    const sigMirrored = WafflePCBPours.signature(doc, defs, project);
    part.mirror = false;
    assert.notEqual(WafflePCBPours.signature(doc, defs, project), sigMirrored, `angle=${angle} WafflePCBPours.signature must change when item.mirror toggles`);
    assert.deepEqual(P.stale(doc, defs, {project}), ["pour"], `angle=${angle} pour must become stale when item.mirror toggles`);
  }
});

test("itemBox covers mirrored offset padStack and custom polygon pads, and mirror:false matches mirror:undefined", () => {
  // 1. Format-2 saved-signature compat: mirror: undefined and mirror: false produce identical signatures
  const fpCompat = {name: "CompatFP", pads: [pad("1", 2, 0)], shapes: [region(rect(3, -1, 5, 1))]};
  const projC = Waffle.project("MirrorCompat"), docC = projC.documents.find(d => d.kind === "pcb");
  projC.library.push({id: "cfp", name: "cfp", footprint: Waffle.clone(fpCompat)});
  docC.outline = rect(0, 0, 40, 40);
  docC.items = [
    Object.assign(P.make(rect(1, 1, 39, 39), {layer: "Top", net: "OTHER", clearance: GAP, connectStyle: "direct", removeDeadCopper: false}), {id: "pour"}),
    {id: "part", kind: "part", def: "cfp", ref: "U1", value: "", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {1: "A"}}
  ];
  WaffleSignals.attach(projC);
  const defsC = new Map(projC.library.map(d => [d.id, d]));
  fill({project: projC, doc: docC, defs: defsC});
  const sigUndef = WafflePCBPours.signature(docC, defsC, projC);
  docC.items[1].mirror = false;
  assert.equal(WafflePCBPours.signature(docC, defsC, projC), sigUndef, "mirror:false must match mirror:undefined in WafflePCBPours.signature");
  assert.deepEqual(P.stale(docC, defsC, {project: projC}), [], "mirror:false must not falsely mark saved board stale");
  docC.items[1].mirror = true;
  assert.notEqual(WafflePCBPours.signature(docC, defsC, projC), sigUndef, "mirror:true must differ from mirror:false");
  assert.deepEqual(P.stale(docC, defsC, {project: projC}), ["pour"], "mirror:true must invalidate pour");

  // 2. itemBox covers mirrored padStack[k].x/y offsets & p.poly / row.poly vertices and invalidates adjacent pours
  const fpOff = {
    name: "OffsetPadFP",
    pads: [
      {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Multi", drill: .4,
        stackMode: "full", padStack: {Top: {x: 8, y: 0, w: 1.5, h: 1.5, shape: "rect"}, Bottom: {x: 0, y: 0, w: 1, h: 1, shape: "rect"}}},
      {number: "2", x: 0, y: 0, w: 1, h: 1, shape: "custom", layer: "Top", poly: [[4, -1], [7, -1], [7, 1], [4, 1]]}
    ],
    shapes: []
  };
  for (const angle of [0, 90]) {
    const project = Waffle.project("OffsetBox"), doc = project.documents.find(d => d.kind === "pcb");
    project.library.push({id: "off", name: "off", footprint: Waffle.clone(fpOff)});
    doc.outline = rect(0, 0, 50, 50);
    // Place pour ONLY over the mirrored offset padStack location (near world([8,0], mirrored part))
    const partRef = {id: "part", kind: "part", def: "off", ref: "U1", value: "", x: 25, y: 25, angle, layer: "Top", mirror: true, pinNets: {1: "A", 2: "A"}};
    const mStack = Waffle.world([8, 0], partRef), mPoly = Waffle.world([7, 0], partRef);
    doc.items = [
      Object.assign(P.make(rect(mStack[0] - 2, mStack[1] - 2, mStack[0] + 2, mStack[1] + 2), {layer: "Top", net: "OTHER", clearance: GAP, connectStyle: "direct", removeDeadCopper: false}), {id: "pour"}),
      partRef
    ];
    WaffleSignals.attach(project);
    const defs = new Map(project.library.map(d => [d.id, d]));
    const box = I.itemBox(partRef, defs);
    for (const pt of [mStack, mPoly]) {
      assert.ok(pt[0] >= box[0] - 1e-6 && pt[0] <= box[2] + 1e-6 && pt[1] >= box[1] - 1e-6 && pt[1] <= box[3] + 1e-6,
        `angle=${angle} itemBox ${JSON.stringify(box)} must contain mirrored offset point ${JSON.stringify(pt)}`);
    }
    fill({project, doc, defs});
    // Custom-poly pad must NOT be culled short by pc.w/pc.h: other-net copper must clear Pad 2's custom polygon!
    for (const loc of [[6.5, 0], [6, 0]]) {
      const polyInside = Waffle.world(loc, partRef); // at angle=0: [18.5, 25] and [19, 25]
      assert.equal(covered({doc}, polyInside), false, `angle=${angle} custom-poly pad point ${JSON.stringify(polyInside)} must be cleared by other-net pour`);
    }
    const drcViolations = WaffleDRCPours.verify(doc, defs, WaffleRules.defaults(), {project}).violations;
    assert.deepEqual(drcViolations.map(v => v.title), [], `angle=${angle} 0 WaffleDRCPours violations over offset custom-poly pad`);
    assert.ok(P.affected(doc, ["part"], defs, {project}).includes("pour"), `angle=${angle} affected() must include pour over mirrored offset padStack`);
    partRef.mirror = false;
    assert.deepEqual(P.stale(doc, defs, {project}), ["pour"], `angle=${angle} toggling mirror must stale pour over mirrored offset padStack`);
  }

  // 3. Standalone pad with custom poly and offset padStack: itemBox, clearance (no cull short), and pour signature / stale invalidation
  const lonePad = {id: "lp", kind: "pad", x: 10, y: 10, w: 1, h: 1, shape: "custom", layer: "Top", net: "A",
    poly: [[5, -1], [8, -1], [8, 1], [5, 1]],
    padStack: {Top: {x: 22, y: 10, w: 2, h: 2, shape: "rect"}}};
  const lBox = I.itemBox(lonePad, new Map());
  assert.ok(lBox[0] <= 2 && lBox[2] >= 23, `standalone pad itemBox ${JSON.stringify(lBox)} must cover custom poly and offset padStack`);

  // Standalone custom-poly pad WITHOUT padStack override: other-net pour over poly reach [15..18, 9..11] must clear it
  {
    const project = Waffle.project("StandaloneCustomPoly"), doc = project.documents.find(d => d.kind === "pcb");
    doc.outline = rect(0, 0, 40, 40);
    const padOnly = {id: "lp2", kind: "pad", x: 10, y: 10, w: 1, h: 1, shape: "custom", layer: "Top", net: "A",
      poly: [[5, -1], [8, -1], [8, 1], [5, 1]]};
    doc.items = [
      Object.assign(P.make(rect(14, 7, 24, 13), {layer: "Top", net: "OTHER", clearance: GAP, connectStyle: "direct", removeDeadCopper: false}), {id: "pour"}),
      padOnly
    ];
    WaffleSignals.attach(project);
    const defs = new Map();
    fill({project, doc, defs});
    assert.equal(covered({doc}, [16.5, 10]), false, "standalone custom-poly pad must not be culled short by other-net pour");
    assert.deepEqual(WaffleDRCPours.verify(doc, defs, WaffleRules.defaults(), {project}).violations.map(v => v.title), [], "0 WaffleDRCPours violations on standalone custom-poly pad");
    assert.deepEqual(P.stale(doc, defs, {project}), [], "fresh after fill");

    // Mutating lonePad.poly in place must invalidate both WafflePCBPours.signature and WafflePolygonPour.stale()
    const sig1 = WafflePCBPours.signature(doc, defs, project);
    padOnly.poly[1][0] = 9;
    padOnly.poly[2][0] = 9;
    assert.notEqual(WafflePCBPours.signature(doc, defs, project), sig1, "in-place mutation of standalone pad poly must change WafflePCBPours.signature");
    assert.deepEqual(P.stale(doc, defs, {project}), ["pour"], "in-place mutation of standalone pad poly must stale pour");

    // Refill, then replace padOnly.poly with a new array -> must also invalidate signature & stale()
    fill({project, doc, defs});
    assert.deepEqual(P.stale(doc, defs, {project}), [], "fresh after refill");
    const sig2 = WafflePCBPours.signature(doc, defs, project);
    padOnly.poly = [[5, -1], [7, -1], [7, 1], [5, 1]];
    assert.notEqual(WafflePCBPours.signature(doc, defs, project), sig2, "replacing standalone pad poly must change WafflePCBPours.signature");
    assert.deepEqual(P.stale(doc, defs, {project}), ["pour"], "replacing standalone pad poly must stale pour");

    // Format-2 compat: standalone pad without poly (undefined vs null) keeps identical signatures
    delete padOnly.poly;
    padOnly.shape = "rect";
    fill({project, doc, defs});
    const sigNoPoly = WafflePCBPours.signature(doc, defs, project);
    padOnly.poly = null;
    assert.equal(WafflePCBPours.signature(doc, defs, project), sigNoPoly, "poly:null matches poly:undefined in WafflePCBPours.signature");
  }
});
console.log(passed + " pour-footprint-copper tests passed");
