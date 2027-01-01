"use strict";
// Detached output may need another refill after an upstream zone changes its stored copper.
const assert = require("node:assert/strict");
for (const name of ["model", "spatial", "pcb-appearance", "pcb-pours", "rules", "project-rules", "board-shape", "polygon-pour"]) {
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
}
const P = WafflePolygonPour;
const box = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const clone = value => JSON.parse(JSON.stringify(value));
const fill = (doc, options) => P.apply(doc, null, {reuse: false, ...options});
const region = (doc, id) => doc.pcbDrawing.pours.find(r => r.polygon === id);

const track = {id: "track", kind: "track", points: [[4, 5], [9, 5], [10, 7]], layer: "Top", width: .25, net: "GND"};
const wide = P.make(box(1, 1, 34, 14), {id: "upstream", net: "GND", pourIndex: 0});
const overlap = P.make(box(25, 5, 48, 20), {id: "downstream", net: "VCC", pourIndex: 1, removeDeadCopper: false});
const bottom = P.make(box(10, 24, 20, 34), {id: "untouched", net: "GND", layer: "Bottom", pourIndex: 2, removeDeadCopper: false});
const unpoured = P.make(box(30, 25, 42, 34), {id: "unpoured", net: "VCC", pourIndex: 3, removeDeadCopper: false});
const doc = Waffle.sheet("pcb", "Detached copper");
const outline = box(0, 0, 50, 40), cutout = box(39, 10, 41, 12);
const shape = WaffleBoardShape.fromPolygon(outline);
shape.cutouts.push(WaffleBoardShape.polySegments(cutout, true));
WaffleBoardShape.apply(doc, shape);
assert.equal(WaffleBoardShape.holes(doc).length, 1);
doc.items = [track, wide, overlap, bottom];
fill(doc);
assert.deepEqual(P.stale(doc, null), []);
assert.equal(region(doc, "downstream").count, 2, "downstream stored copper contains the board hole");
const initial = clone(doc);
doc.items.push(unpoured);

// Change the upstream track's net and one existing coordinate in place. It is too far away to
// stale the downstream zone directly. That zone needs the replacement upstream fill before
// its own clearance changes.
track.net = "VCC";
track.points[1][1] = 6;
const exchange = {evaluatedOnly: true};
assert.deepEqual(P.outputCopper(doc, null, {...exchange, solve: false}).pending, ["upstream"]);
const first = clone(doc);
assert.deepEqual(fill(first, {only: ["upstream"], detached: true}).only, ["upstream", "downstream"], "the run takes in the zone its copper would leave stale");
assert.deepEqual(P.stale(first, null), ["unpoured"]);
const saved = JSON.stringify(doc);
const ref = clone(doc);
fill(ref);
const output = P.outputCopper(doc, null);
assert.deepEqual(output.filled, ["upstream", "downstream", "unpoured"]);
assert.deepEqual(output.regions, ref.pcbDrawing.pours, "export settles the same islands, holes and links as a full repour");
assert.equal(output.regions.find(r => r.polygon === "untouched"), region(doc, "untouched"));
assert.equal(JSON.stringify(doc), saved, "detached output leaves source items, regions and stamps untouched");

// Exchange leaves unevaluated zones alone. A shallow-frozen document still shares its contents with
// the detached view, and no source object may receive a new stamp or copper.
Object.freeze(doc.items);
Object.freeze(doc.pcbDrawing);
Object.freeze(doc);
const exchanged = P.outputCopper(doc, null, exchange);
assert.deepEqual(exchanged.filled, ["upstream", "downstream"]);
assert.deepEqual(exchanged.regions, ref.pcbDrawing.pours.filter(r => r.polygon !== "unpoured"));
assert.equal(JSON.stringify(doc), saved);

// Reopening the original snapshot restores the previous stamp. Change only the stored copper's
// packed rings: a valid input signature alone is insufficient to certify that region.
const restored = clone(initial);
assert.equal(P.outputCopper(restored, null).state, "current");
const stored = region(restored, "untouched");
const replacement = P.encode([box(11, 25, 19, 33).flat()], stored.layer, stored.net);
stored.data = replacement.data;
assert.deepEqual(P.outputCopper(restored, null, {solve: false}).pending, ["untouched"]);
assert.deepEqual(P.outputCopper(restored, null).regions, initial.pcbDrawing.pours);
// A board with rules of its own: the drawing copy is filled and signed by them, when it was edited and when it came with
// its copper and one pour is not verified.
for (const came of [false, true]) {
  const project = {...Waffle.project("Own rules"), documents: []}, b = clone(initial), rules = WaffleRules.migrate(WaffleRules.defaults());
  rules.list.find(r => r.type === "clearance").gap = .4;
  b.rules = rules; project.documents.push(b);
  fill(b, {project});
  if (came) {
    for (const k of ["pourSignatures", "pourSignatureVersion"]) delete b.pcbDrawing[k];
    for (const i of b.items) delete i.copperBasis;
    b.pcbDrawing.sourceFill = true; b.sourcePourSignature = WafflePCBPours.signature(b, null, project);
    WaffleCopper.setUnverified(b.pcbDrawing, ["untouched"]);
  } else {
    b.items.find(i => i.id === "track").points[2][1] += 1;
    assert.deepEqual(P.stale(b, null, {project}), ["upstream"]);
  }
  const out = P.outputCopper(b, null, {project});
  delete b.pcbDrawing.sourceFill; fill(b, {project});
  assert.deepEqual(out.regions.map(r => [r.polygon, r.data]), b.pcbDrawing.pours.map(r => [r.polygon, r.data]));
}
// A board that came with its copper: the output takes the stamp the state just checked. It still fills what an edit
// changed and a pour whose last refill failed.
{
  const arrive = change => {
    const b = clone(initial), d = b.pcbDrawing;
    for (const k of ["pourSignatures", "pourSignatureVersion"]) delete d[k];
    for (const i of b.items) delete i.copperBasis;
    d.sourceFill = true; b.sourcePourSignature = WafflePCBPours.signature(b, null);
    change?.(b, d);
    const text = JSON.stringify(b), out = P.outputCopper(b, null), want = clone(b);
    delete want.pcbDrawing.sourceFill; fill(want);
    assert.equal(JSON.stringify(b), text);
    assert.deepEqual(out.regions.map(P.rings), want.pcbDrawing.pours.map(P.rings));
    return out.filled;
  };
  const all = ["upstream", "downstream", "untouched"];
  assert.deepEqual(arrive(), []);
  assert.deepEqual(arrive(b => { b.items[0].net = "VCC"; }), all);
  assert.deepEqual(arrive((b, d) => WaffleCopper.setUnverified(d, ["untouched"])), ["untouched"]);
}
// A board mirror keeps each item's signature text between stamps (pcb-pours.js signatureSteps, memo):
// the stamp is the one a plain walk gives, after rows are replaced, added and removed.
{
  const S = WafflePCBPours, defs = new Map([["d", {id: "d", name: "R", footprint: {pads: [{x: 0, y: 0, w: 1, h: 1}], shapes: []}}]]);
  const items = [];
  for (let i = 0; i < 40; i++) items.push(i % 4 === 3 ? {id: "p" + i, kind: "part", def: "d", x: i, y: 2, angle: 0, ref: "R" + i} :
    {id: "t" + i, kind: "track", layer: "Top", net: "N" + i % 3, width: .2, points: [[i, 0], [i + .5, 1]]});
  items.push(P.make(box(0, 0, 50, 10), {id: "z", net: "GND", connectStyle: "auto"}));
  const board = {id: "b", kind: "pcb", outline: box(0, 0, 50, 10), items};
  const stamp = memo => { const g = S.signatureSteps(board, defs, 7, null, false, undefined, undefined, memo); let r = g.next(); while (!r.done) r = g.next(); return r.value; };
  const memo = {};
  assert.equal(stamp(memo), stamp(null));
  for (let step = 0; step < 12; step++) {
    const k = step * 7 % items.length, row = items[k];
    if (step % 4 === 0) items.splice(k, 1);
    else if (step % 4 === 1) items.splice(k, 0, {id: "n" + step, kind: "via", x: step, y: 3, diameter: .6, drill: .3, net: "N1"});
    else items[k] = row.points ? {...row, points: row.points.map(q => [q[0] + .1, q[1]])} : {...row, x: (row.x || 0) + .1};
    assert.equal(stamp(memo), stamp(null), "kept text, step " + step);
  }
  // The kept texts are bytes in one buffer. A text with a character past 255 or too long for its
  // slot stays a string, and the stamp is the same either way.
  assert.ok(memo.pool.used > 0, "kept texts are in the pool");
  items.push({id: "wide", kind: "part", def: "d", x: 1, y: 4, angle: 0, ref: "R\u03a9\u4e2d"});
  const long = n => ({id: "long", kind: "track", layer: "Top", net: "N0", width: .2, points: Array.from({length: 9000}, (_, k) => [k / 1000 + n / 1e4, 5])});
  items.push(long(0));
  assert.equal(stamp(memo), stamp(null), "kept text, wide characters and a long row");
  assert.equal(stamp(memo), stamp(null), "kept text, read again");
  // Texts of rows that are gone stay in the buffer until they outweigh the live ones; then the
  // memo starts again.
  items[items.length - 1] = {id: "mid", kind: "track", layer: "Top", net: "N0", width: .2, points: Array.from({length: 3000}, (_, k) => [k / 1000, 5])};
  let most = 0, restarted = false;
  for (let step = 1; step < 60; step++) {
    items[items.length - 1] = {...items[items.length - 1], points: items[items.length - 1].points.map(q => [q[0] + 1e-4, q[1]])};
    assert.equal(stamp(memo), stamp(null), "kept text, churn " + step);
    const used = memo.pool?.used || 0;
    if (used < most) restarted = true;
    most = Math.max(most, used);
  }
  assert.ok(restarted && most < 4 << 20, "the buffer starts again when dead texts outweigh the live ones");
  // A rule that makes the stamp read component identity changes what an item's text holds.
  board.items = items.filter(i => i.id !== "z");
  assert.equal(stamp(memo), stamp(null));
}
// The digest of packed copper is the digest of its text, read from the bytes (pcb-pours.js textDigest).
{
  const S = WafflePCBPours;
  const reference = text => {
    let a = 2166136261, b = 5381;
    for (const part of ["s" + text.length + ":", text]) for (let i = 0; i < part.length; i++) { const c = part.charCodeAt(i); a = Math.imul(a ^ c, 16777619); b = Math.imul(b, 33) ^ c; }
    return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
  };
  const remainders = new Set();
  for (let rings = 1; rings < 7; rings++) for (let extra = 0; extra < 5; extra++) {
    const list = [];
    for (let k = 0; k < rings; k++) { const n = 3 + (k * 5 + extra) % 9, ring = new Int32Array(2 * n); for (let i = 0; i < 2 * n; i++) ring[i] = (i * 7919 + k * 104729 + extra * 31) % 2000003 - 1e6; list.push(ring); }
    const made = S.regionLike(null, list, "Top", "GND", {}, {S: 1000, ox: 0, oy: 0}), copper = S.copperOf(made);
    assert.ok(copper, "the engine holds new copper as runs");
    remainders.add(copper.bytes % 3);
    assert.equal(S.textDigest(copper), reference(made.data));
  }
  assert.equal(remainders.size, 3, "every Base64 tail is covered");
}
// copperBases digest parity: run-backed arcs (direct runArcs without materialising r.arcs) and
// string-backed regions produce the exact FNV-1a/DJB2 contours digest of a cold uncached rebuild,
// and warm basisMemo hits without invoking the run-backed arcs getter.
{
  const S = WafflePCBPours, defs = new Map(), rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
  const refHasher = () => {
    let h1 = 2166136261, h2 = 5381;
    const text = s => { for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2, 33) ^ c; } };
    const value = v => {
      if (Array.isArray(v)) { text("["); for (const x of v) value(x); text("]"); }
      else if (v !== null && typeof v === "object") { text("{"); for (const k of Object.keys(v).sort()) { value(k); value(v[k]); } text("}"); }
      else if (typeof v === "string") { text("s" + v.length + ":"); text(v); }
      else text(String(v) + ",");
    };
    return {value, hex: () => (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0")};
  };
  const refContours = (doc, id) => {
    const h = refHasher();
    h.value([doc.id, id]);
    for (const r of doc.pcbDrawing.pours) {
      if (r.polygon !== id) continue;
      const dh = refHasher(); dh.value(r.data);
      h.value([r.layer, r.net, r.count, dh.hex(), r.arcs || null]);
    }
    return h.hex();
  };
  const p = Waffle.project("Arc basis parity"), d = p.documents.find(x => x.kind === "pcb");
  d.outline = rect(0, 0, 40, 40);
  d.items = [
    {id: "v1", kind: "via", net: "GND", layer: "Multi", x: 10.125, y: 12.375, diameter: 1.4, drill: 0.7},
    {id: "v2", kind: "via", net: "SIG", layer: "Multi", x: 22.5, y: 18.25, diameter: 1.8, drill: 0.9},
    {id: "v3", kind: "via", net: "SIG", layer: "Multi", x: 28.75, y: 26.5, diameter: 1.2, drill: 0.6},
    P.make(rect(2, 2, 38, 38), {id: "p-arcs", net: "GND", layer: "Top", pourIndex: 0, removeDeadCopper: false, connectStyle: "relief"})
  ];
  P.apply(d, defs, {project: p, reuse: false});
  const sigs = d.pcbDrawing.pourSignatures;
  assert.ok(d.pcbDrawing.pours.some(r => S.heldField?.(r, "arcs") && r.arcs?.length >= 5), "pour has run-backed true arcs");
  const want = refContours(d, "p-arcs");
  const runBases = P.copperBases(d, sigs, ["p-arcs"]);
  assert.equal(runBases.get("p-arcs").contours, want, "run-backed copperBases matches uncached reference");
  const strDoc = {...d, pcbDrawing: {...d.pcbDrawing, pours: d.pcbDrawing.pours.map(r => ({...r, data: String(r.data), arcs: r.arcs ? r.arcs.slice() : undefined}))}};
  const strBases = P.copperBases(strDoc, sigs, ["p-arcs"]);
  assert.equal(strBases.get("p-arcs").contours, want, "string-backed copperBases matches uncached reference");
  // Warm basisMemo hit on run-backed doc must not touch the arcs getter or allocate a new digest.
  let arcsReads = 0;
  for (const r of d.pcbDrawing.pours) {
    const desc = Object.getOwnPropertyDescriptor(r, "arcs");
    if (desc?.get) Object.defineProperty(r, "arcs", {enumerable: true, configurable: true, get() { arcsReads++; return desc.get.call(this); }, set: desc.set});
  }
  assert.equal(P.copperBases(d, sigs, ["p-arcs"]).get("p-arcs").contours, want, "warm run-backed copperBases matches");
  assert.equal(arcsReads, 0, "warm copperBases does not invoke the run-backed arcs getter");
  // Mutation invalidation: changing a single arc coordinate or region net must produce the new reference digest.
  const mutated = {...strDoc, pcbDrawing: {...strDoc.pcbDrawing, pours: strDoc.pcbDrawing.pours.map((r, i) => i ? r : {...r, arcs: r.arcs.map((v, j) => j === 3 ? v + 0.01 : v)})}};
  assert.equal(P.copperBases(mutated, sigs, ["p-arcs"]).get("p-arcs").contours, refContours(mutated, "p-arcs"), "arc edit invalidates contours digest");
  assert.notEqual(P.copperBases(mutated, sigs, ["p-arcs"]).get("p-arcs").contours, want);
}
console.log("pour-output-signatures: chained fills and detached output match a full repour");
