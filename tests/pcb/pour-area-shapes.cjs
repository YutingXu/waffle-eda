"use strict";
// The area solver reads the shapes a live refill keeps where their words lie (polygon-pour.js KeptShape), and what it
// remembers of a shape is held by the shape:
// - a refill leaves no view of a ring or a tag list on a kept shape, but for the few compared by their ring;
// - a shape in a page gives what the same shape in arrays of its own gives, wherever in the page it lies;
// - what is remembered goes with the shape, and is made again when the arcs its tags name have other values.
const assert = require("node:assert/strict");
require("node:v8").setFlagsFromString("--expose-gc");
const gc = require("node:vm").runInNewContext("gc"), walk = require("../support/freed-rings.cjs");
for (const f of ["model", "parts", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "net-intent", "signals", "query", "rules",
  "project-rules", "viastack", "polygon-pour", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
walk.loaded();
const P = WafflePolygonPour, I = P._internal, C = I.core, A = Waffle, solvePool = require("../support/solve-pool.cjs");
let seed = 5;
const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const int = n => Math.floor(r() * n), stats = () => ({checkedPrimitives: 0});

// ---- kept shapes against the same in arrays of their own
{
  const boxes = new Float64Array(4), arcs = Float64Array.from({length: 60}, () => r() * 9), list = [];
  for (let k = 0; k < 400; k++) {
    const n = k % 40 ? 3 + int(30) : 300, x = int(4000) - 2000, y = int(4000) - 2000, R = 20 + int(900);
    const ring = Array.from({length: 2 * n}, (_, i) => Math.round(i & 1 ? y + R * Math.sin(6.283 * (i >> 1) / n) : x + R * Math.cos(6.283 * (i >> 1) / n)));
    list.push({cls: 1 + int(5), sign: r() < .5 ? 1 : -1, ring, tags: k % 3 ? Array.from({length: n}, (_, i) => i && r() < .3 ? -1 : 3 + int(6)) : null});
    // Beside it on the page: the same input again, one with another coordinate, the same with a vertex more, and one
    // whose arcs are on other edges.
    const s = list[list.length - 1], first = Array(n).fill(-1).fill(4, 0, 2);
    if (k % 7 === 3) list.push({...s}, {...s, ring: s.ring.map((v, i) => v + (i === 1))});
    if (k % 7 === 5) { s.tags = null; list.push({...s, ring: [...s.ring, x, y]}); }
    if (k % 7 === 6) { s.tags = first; list.push({...s, tags: [-1, ...first.slice(1), 4]}); }
  }
  // One page, with words before, between and after the shapes that belong to none.
  const page = new Int32Array(list.reduce((n, s) => n + s.ring.length + (s.tags?.length || 0) + 3, 3)).fill(7);
  let at = 3;
  const kept = list.map(s => {
    const o = at, e = o + s.ring.length;
    page.set(s.ring, o); if (s.tags) page.set(s.tags, e);
    at = e + (s.tags?.length || 0) + 3;
    return new C.KeptShape(page, o, e, s.cls, s.sign, s.tags ? s.tags.length : -1, boxes, 0);
  });
  const own = list.map(s => ({...s, ring: Int32Array.from(s.ring), tags: s.tags && Int32Array.from(s.tags)}));
  const plain = i => ({...i, arcs: null, groups: [...i.groups].map(([key, g]) => [key, g.map(x => x.k)]), records: i.records.map(({arcIds, box, k}) => ({arcIds, box, k}))});
  const a = I.areaInputs({shapes: kept}, arcs), b = I.areaInputs({shapes: own}, arcs);
  assert.deepEqual(plain(a), plain(b), "the inputs of a solve");
  assert.ok(a.groups.size < a.records.length && a.indexedPrimitives === a.primitives);
  assert.equal(I.areaInputs({shapes: kept}, arcs).indexedPrimitives, 0, "no word is read again");
  // (no two arcs of the table are alike, so equal inputs are those written alike)
  const same = (x, y) => I.areaSameInput(x, y, arcs, arcs);
  for (let k = 0; k < a.records.length; k++) {
    assert.ok(same(a.records[k], b.records[k]) && same(b.records[k], a.records[k]) && same(a.records[k], a.records[k]), "a shape is itself");
    for (const j of [int(list.length), (k + 1) % list.length]) {
      const want = JSON.stringify(list[k]) === JSON.stringify(list[j]);
      assert.equal(same(b.records[k], b.records[j]), want); assert.equal(same(a.records[k], a.records[j]), want); assert.equal(same(a.records[k], b.records[j]), want); assert.equal(same(b.records[k], a.records[j]), want);
    }
  }
  // Copies that differ in one coordinate, or one tag, anywhere in the ring.
  const put = (s, ring, tags) => { const d = Int32Array.from([1, 2, 3, ...ring, ...tags || []]); return new C.KeptShape(d, 3, 3 + ring.length, s.cls, s.sign, tags ? tags.length : -1, boxes, 0); };
  const one = shape => I.areaInputs({shapes: [shape]}, arcs).records[0];
  for (let k = 0; k < 60; k++) {
    const s = list[k], i = [0, s.ring.length - 1, int(s.ring.length)][k % 3];
    assert.ok(same(a.records[k], one(put(s, s.ring, s.tags))));
    assert.ok(!same(a.records[k], one(put(s, s.ring.map((v, q) => v + (q === i)), s.tags))), "one coordinate");
    if (!s.tags || s.tags.every(t => t < 0)) continue;
    const j = [0, s.tags.length - 1, int(s.tags.length)][k % 3];
    assert.ok(!same(a.records[k], one(put(s, s.ring, s.tags.map((t, q) => q === j ? (t < 0 ? 3 : -1) : t)))), "one tag");
  }
  for (let k = 0; k < kept.length; k++) for (let q = 0; q < 4; q++) {
    const x = int(5000) - 2500, y = int(5000) - 2500, box = [x, y, x + int(400), y + int(400)], s0 = stats(), s1 = stats();
    assert.equal(I.areaShapeTouches(kept[k], box, s0), I.areaShapeTouches(own[k], box, s1), "whether it meets a box");
    assert.deepEqual(s0, s1, "with as many edges read");
    assert.equal(I.areaWinding(kept[k], x + .5, y + .5), I.areaWinding(own[k], x + .5, y + .5), "its winding at a point");
  }
  const edges = of => Object.entries(C.edgeList(of)).map(([name, row]) => name + ":" + Array.from(row).join()).join("\n");
  assert.ok(edges(kept) === edges(own), "their edges");
  // (a ring of over 256 vertices has a grid of its edges, found by its view)
  kept.forEach((s, k) => { assert.equal(s.r !== null, s.e - s.o > 512, "a view is made for a long ring alone"); assert.ok(!s.t, "and none of the tags"); });
  // The values of the arcs are part of an input's key: with others under the same numbers the key is made again, and
  // arcs added after them change nothing.
  const keys = i => [...i.groups.keys()], more = Float64Array.from([...arcs, 1, 2, 3, 4, 5, 6]), other = arcs.map(v => v + 1);
  assert.deepEqual(keys(I.areaInputs({shapes: kept}, more)), keys(a), "arcs appended");
  const moved = keys(I.areaInputs({shapes: kept}, other));
  assert.notDeepEqual(moved, keys(a)); assert.deepEqual(moved, keys(I.areaInputs({shapes: own.map(s => ({...s, ring: s.ring.slice(), tags: s.tags && s.tags.slice()}))}, other)), "other arcs under the same numbers");
}

// ---- a live refill
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
require("../support/async-suite.cjs")(async () => {
  const project = A.project("Shapes"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map(), pool = solvePool(I);
  const pour = (id, points, settings) => Object.assign(P.make(points, {layer: "Top", removeDeadCopper: false, neckWidth: 0, ...settings}), {id});
  doc.outline = rect(0, 0, 60, 40); doc.pcbDrawing = {annotations: {}};
  doc.items = [pour("p", rect(10, 8, 40, 30), {net: "VCC"}), pour("q", rect(1, 1, 59, 39), {net: "GND", pourIndex: 1})];
  for (let k = 0; k < 500; k++) doc.items.push({id: "v" + k, kind: "via", layer: "Multi", net: "S" + k % 7, x: 2 + k % 28 * 2, y: 2 + Math.floor(k / 28) * 2, diameter: .6, drill: .3});
  // One larger than the others, its clearance over the hole of a via that is moved.
  doc.items.push({id: "big", kind: "via", layer: "Multi", net: "S2", x: doc.items.find(i => i.id === "v200").x + 1, y: doc.items.find(i => i.id === "v200").y, diameter: 1.1, drill: .3});
  // Pads of the later pour's net, by relief spokes, each with a via over a spoke.
  for (let k = 0; k < 6; k++) doc.items.push({id: "g" + k, kind: "pad", layer: "Top", net: "GND", x: 3 + k * 8, y: 38 - .7, w: 1, h: .6, angle: 0, shape: "rect"},
    {id: "s" + k, kind: "via", layer: "Multi", net: "S1", x: 4.3 + k * 8, y: 38 - .7, diameter: .6, drill: .3});
  const area = {sessions: new Map(), dirtyBoxes: null, changedItems: null}, mirrorSignatures = new WeakMap(), table = I.scopeTable(), hold = {log: null, unlisted: false};
  let jobs = 0;
  const refill = async (label, ids, dirtyBoxes) => {
    area.changedItems = ids ? new Set(ids) : null; area.dirtyBoxes = dirtyBoxes; delete area.narrowed; delete area.since;
    const touched = I.scopeTouched(table, doc, defs, project, ids ? {ids: area.changedItems, items: new Map(doc.items.filter(i => ids.includes(i.id)).map(i => [i.id, i]))} : null);
    if (touched) { for (const id of touched) area.changedItems.add(id); area.narrowed = true; }
    I.logJob(hold, area, ++jobs, doc, defs, id => { const k = doc.items.findIndex(i => i.id === id); return k < 0 ? null : k; });
    const v = await pool.refill(I.liveWorkerSteps(doc, defs, {project, known: new Set(), failed: {}, area, mirrorSignatures, parallel: true}), doc, defs);
    assert.deepEqual(Object.values(v.failed || {}), [], label + ": no solve failed");
    if (v.drawing) for (const k of ["pourSignatures", "pourSignatureVersion", "pours"]) if (v.drawing[k]) doc.pcbDrawing[k] = v.drawing[k]; else delete doc.pcbDrawing[k];
    if (v.stamp) doc.sourcePourSignature = v.stamp;
    assert.equal(JSON.stringify(doc.pcbDrawing.pours), JSON.stringify(P.repourAll(doc, defs, {project, reuse: false}).regions), label + ": the copper equals a full repour");
    walk.check({area, kept: I.keptState()}, label);
    return v.stats.polygons;
  };
  const box = id => I.itemBox(doc.items.find(i => i.id === id), defs);
  const edit = async (label, id, next) => { const b = box(id), k = doc.items.findIndex(i => i.id === id); doc.items[k] = {...doc.items[k], ...next}; return refill(label, [id], [b, box(id)]); };
  const shapesOf = () => { const all = new Map(); for (const [id, s] of area.sessions) for (const [row, rec] of s.prepared.sources) for (const e of rec.shapes) if (e instanceof C.KeptShape) all.set(e, id + "/" + row); return all; };
  // The kept shapes with a view, but for those a pour's spokes hold by their ring, and long ones.
  const viewed = () => {
    const held = new Set(); for (const s of area.sessions.values()) for (const x of s.prepared.kept.spokes?.env || []) held.add(x.ring);
    return [...shapesOf()].filter(([e]) => (e.r || e.t) && !held.has(e.r)).map(([, name]) => name);
  };
  const words = e => [...e.d.subarray(e.o, e.e + Math.max(0, e.nt))].join();
  await refill("first", null, null);
  assert.ok(area.sessions.get("q").prepared.kept.spokes.env.length > 1, "obstacles over a spoke are held by their ring");
  assert.ok(shapesOf().size > 600); assert.deepEqual(viewed(), [], "first: no view is left on a kept shape");
  assert.ok([...shapesOf().keys()].every(e => e.info), "what is remembered is on the shape");
  const first = new Map([...shapesOf().keys()].map(e => [e, words(e)])), gone = [];
  // (a function of its own, so that no variable of this one holds a shape)
  const goes = id => { const n = gone.length; for (const [e, name] of shapesOf()) if (name.endsWith("/" + id)) { gone.push(new WeakRef(e)); first.delete(e); } assert.ok(gone.length > n); };
  let local = 0;
  for (let k = 0; k < 6; k++) {
    // (a via in both pours, then one of the pads and a via over a spoke: the spokes' surroundings are listed again)
    const id = k < 4 ? "v" + (200 + 3 * k) : k < 5 ? "g2" : "s3";
    goes(id);
    const p = await edit("edit " + k, id, {x: doc.items.find(i => i.id === id).x + .07});
    for (const x of Object.values(p)) for (const s of [x.area?.stage1, x.area?.stage2]) if (s?.mode === "local") local++;
    assert.deepEqual(viewed(), [], "edit " + k + ": no view is left on a kept shape");
  }
  assert.ok(local > 6, "the refills were local solves");
  // The shapes of rows that stay are the ones they were, and a page's words are not written again, by whatever the
  // edits prepared: what is remembered of a shape is what its words give now.
  const stays = () => {
    const now = shapesOf(); let n = 0;
    for (const [e, text] of first) if (now.has(e)) { n++; assert.ok(words(e) === text, "the words of " + now.get(e)); assert.deepEqual(e.info.box, C.boxOf(e.d.slice(e.o, e.e))); }
    return n;
  };
  assert.ok(stays() > 600);
  // A shape an edit replaced is let go with what was remembered of it.
  first.clear();
  for (let k = 0; k < 4; k++) { await new Promise(done => setImmediate(done)); gc(); }
  assert.equal(gone.filter(w => w.deref()).length, 0, "nothing holds a shape an edit replaced");
  console.log("PASS pour-area-shapes: kept shapes are read where they lie, and what is remembered of one goes with it");
});
