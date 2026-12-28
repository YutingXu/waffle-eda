"use strict";
// A live refill keeps its shapes packed in one columnar ShapeStore of 16-bit numbers (polygon-pour.js
// ShapeStore), and what the area solver remembers of a shape is held in the store's typed columns:
// - packed and read again a shape is the same words, whatever its steps and its runs of tags, in the numbers expected;
// - a refill leaves no cached ring array on short obstacle shapes, only on outlines and long rings;
// - a shape in a ShapeStore gives what the same shape in arrays of its own gives;
// - what is remembered is invalidated when a slot is mended, and is made again when arc values change.
const assert = require("node:assert/strict");
require("node:v8").setFlagsFromString("--expose-gc");
const walk = require("../support/freed-rings.cjs");
for (const f of ["model", "parts", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "net-intent", "signals", "query", "rules",
  "project-rules", "viastack", "polygon-pour", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
walk.loaded();
const P = WafflePolygonPour, I = P._internal, C = I.core, A = Waffle, solvePool = require("../support/solve-pool.cjs");
let seed = 5;
const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const int = n => Math.floor(r() * n), stats = () => ({checkedPrimitives: 0});

const keepOne = s => {
  const store = new C.ShapeStore(1);
  const ring = Int32Array.from(s.ring), tags = s.tags && Int32Array.from(s.tags);
  store.append(ring, tags, s.cls ?? 2, s.sign ?? 1, !!s.hatch, C.boxOf(ring));
  return {store, size: store.packedWords(0)};
};

// ---- the packed form
{
  const read = (label, ring, tags, size) => {
    const {store, size: sz} = keepOne({ring, tags}), n = ring.length;
    const gotRing = store.ring(0), gotTags = store.tags(0);
    assert.ok(gotRing.length === n && gotRing.every((v, i) => v === ring[i]), label + ": the ring");
    assert.ok(tags ? gotTags.length === tags.length && gotTags.every((v, i) => v === tags[i]) : gotTags === null, label + ": the tags");
    const words = store.words(0);
    assert.ok(ring.every((v, i) => words[i] === v) && (tags || []).every((v, i) => words[n + i] === v), label + ": the words together");
    if (size != null) assert.equal(sz, size, label + ": the numbers it takes");
    // To a solve worker, as words of 32 bits.
    const pair = new C.ShapeStore(2);
    const rArr = Int32Array.from(ring), tArr = tags && Int32Array.from(tags);
    pair.append(rArr, tArr, 2, 1, false, C.boxOf(rArr));
    pair.append(rArr, tArr, 1, -1, false, C.boxOf(rArr));
    const {task} = C.pack({shapes: pair, anchors: []}), half = task.data.length / 2;
    assert.deepEqual([...task.head], [2, 1, n, tags ? n / 2 : -1, 1, -1, n, tags ? n / 2 : -1]);
    assert.ok(task.data.subarray(0, half).every((v, i) => v === task.data[half + i]), label + ": the task of a solve worker");
    const d1 = C.shapeDigests(store), d2 = C.shapeDigests([{cls: 2, sign: 1, ring: rArr, tags: tArr}]);
    assert.ok(d1[0] === d2[0] && d1[1] === d2[1], label + ": its digest");
  };
  const far = 2 ** 24;
  {
    const n = 410, ring = Array.from({length: 2 * n}, (_, i) => i >> 1 & 1 ? far : -far), tags = Array.from({length: n}, (_, i) => i & 1 ? 0 : far);
    const {store, size} = keepOne({ring, tags}), words = [...ring, ...tags];
    assert.equal(size, 4 + 3 * (2 * n - 2) + 4 * n);
    for (const side of [0, 1]) assert.deepEqual([...store.words(0, true, side).subarray(0, 3 * n)], words, "a shape at its largest");
  }
  read("small steps", [5, -5, 9, -5, 9, 3], null, 8);
  for (const [step, size] of [[32767, 8], [-32767, 8], [32768, 10], [-32768, 10], [-32769, 10], [65536, 10], [-65535, 10], [2 * far, 10], [-2 * far, 10]])
    for (const axis of [0, 1]) {
      const at = Math.sign(step) * -Math.min(far, Math.abs(step)), ring = [0, 0, 0, 0, 7, 8];
      ring[axis] = at; ring[2 + axis] = at + step; ring[4 + axis] = at + step + 1;
      read("a step of " + step, ring, null, size);
    }
  read("every step far", [far, far, -far, -far, far, far], null, 4 + 3 * 4);
  { const ring = Array.from({length: 200}, (_, i) => 3 * i); read("near steps", ring, null, 202); for (let i = 100; i < 200; i += 2) ring[i] += 40000; read("one step out of range", ring, null, 204); }
  const line = n => Array.from({length: 2 * n}, (_, i) => i), of = (...runs) => runs.flatMap(([n, tag]) => Array(n).fill(tag));
  for (const [label, runs, size] of [
    ["one arc", [[5, 0]], 2], ["a run of one", [[1, 3], [4, -1]], 4], ["runs of one", [[1, 3], [1, 4], [1, 3], [1, -1], [1, 2], [1, 1], [1, 0]], 14],
    ["no arc first", [[3, -1], [2, 7], [1, -1], [2, 7]], 8], ["the arc before", [[2, 9], [2, 8]], 4], ["a far arc", [[2, 32766], [3, 32767 * 2]], 6],
    ["farther", [[2, 32767], [1, 0], [1, 32767]], 10], ["a very far arc", [[3, 5000000], [2, -1], [2, 5000001], [2, 1]], 12],
    ["the longest run", [[32767, 4]], 2], ["longer than a run", [[32768, 4]], 4], ["two runs and one", [[65535, -1], [3, 4]], 8]]) {
    const tags = of(...runs); read(label, line(tags.length), tags, 4 + 2 * tags.length - 2 + size);
  }
  {
    const a = keepOne({ring: line(6), tags: [1, 1, 2, -1, 3, 3]}).store.tags(0), b = keepOne({ring: line(6), tags: [7, -1, 7, 8, 8, -1]}).store.tags(0);
    assert.deepEqual([[...a], [...b]], [[1, 1, 2, -1, 3, 3], [7, -1, 7, 8, 8, -1]]);
  }
  // A page that does not hold the shape: the reading ends, and says so.
  {
    const ring = line(20).map(v => 3 * v), tags = of([5, 3], [15, -1]), run = 4 + 2 * 20 - 2;
    const damaged = (label, change, want, {n = 40, tagged = true, asked = true, trail = 3} = {}) => {
      const packed = C.packKept(Int32Array.from(ring), Int32Array.from(tags)), page = new Int16Array(packed.length + trail).fill(7);
      page.set(packed); change(page, packed.length); let reads = 0;
      const counted = new Proxy(page, {get(t, k) { if (++reads > 400) throw Error("reads on without end"); return Reflect.get(t, k, t); }});
      assert.throws(() => C.wordsFromBuf(counted, 0, n, tagged, asked), want, label);
    };
    const runs = /cannot be read: a run of/, past = /cannot be read: its (ring runs|tags run) past the page/, short = /cannot be read: the page is too short/;
    damaged("a run one short", d => { d[run] = 4; }, runs); damaged("a run one long", d => { d[run + 2] = 16; }, /: a run of 16 tags where 15 are left/);
    damaged("a run of none", d => { d[run] = 0; }, /: a run of 0 tags where 20 are left/); damaged("a run below none", d => { d[run] = -3; }, /: a run of -3 tags where 20 are left/);
    damaged("a step made the mark of a far one", d => { d[8] = -32768; }, runs);
    damaged("a page sent away", d => { structuredClone(d, {transfer: [d.buffer]}); }, short);
    damaged("more words than the page has", () => {}, short, {n: 4000});
    damaged("a far step at the end of the page", (d, n) => { d[n - 1] = -32768; }, past, {n: 44, tagged: false, asked: false, trail: 0});
    damaged("a far arc at the end of the page", (d, n) => { d[n - 1] = -32768; }, past, {trail: 0});
    damaged("tags of a shape that has none", () => {}, /cannot be read: it has no tags/, {tagged: false});
  }
  // A ring is an array of its own at each reading; an outline's, and a long one's, is cached in store.rings.
  const {store: s} = keepOne({ring: line(256), tags: null}); assert.ok(s.ring(0) !== s.ring(0) && !s.rings);
  for (const {store: whole} of [keepOne({ring: line(257), tags: null}), keepOne({ring: line(4), tags: null, cls: 0}), keepOne({ring: line(4), tags: null, cls: 1})]) assert.ok(whole.ring(0) === whole.ring(0));
}

// ---- ShapeStore against plain arrays
{
  const arcs = Float64Array.from({length: 60}, () => r() * 9), list = [];
  for (let k = 0; k < 400; k++) {
    const n = k % 40 ? 3 + int(30) : 300, x = int(4000) - 2000, y = int(4000) - 2000, R = (k % 5 ? 20 : 90000) + int(900);
    const ring = Array.from({length: 2 * n}, (_, i) => Math.round(i & 1 ? y + R * Math.sin(6.283 * (i >> 1) / n) : x + R * Math.cos(6.283 * (i >> 1) / n)));
    list.push({cls: 1 + int(5), sign: r() < .5 ? 1 : -1, ring, tags: k % 3 ? Array.from({length: n}, (_, i) => i && r() < .3 ? -1 : 3 + int(6)) : null});
    const s = list[list.length - 1], first = Array(n).fill(-1).fill(4, 0, 2);
    if (k % 7 === 3) list.push({...s}, {...s, ring: s.ring.map((v, i) => v + (i === 1))});
    if (k % 7 === 5) { s.tags = null; list.push({...s, ring: [...s.ring, x, y]}); }
    if (k % 7 === 6) { s.tags = first; list.push({...s, tags: [-1, ...first.slice(0, -1)]}); }
  }
  const kept = new C.ShapeStore(list.length);
  for (const s of list) {
    const ring = Int32Array.from(s.ring), tags = s.tags && Int32Array.from(s.tags);
    kept.append(ring, tags, s.cls, s.sign, false, C.boxOf(ring));
  }
  kept.trim();
  const own = list.map(s => ({...s, ring: Int32Array.from(s.ring), tags: s.tags && Int32Array.from(s.tags)}));
  const plain = i => ({...i, arcs: null, groups: [...i.groups].map(([key, g]) => [key, g.map(x => x.k)]), records: i.records.map(({arcIds, box, k}) => ({arcIds: [...arcIds], box, k}))});
  const a = I.areaInputs({shapes: kept}, arcs), b = I.areaInputs({shapes: own}, arcs);
  assert.deepEqual(plain(a), plain(b), "the inputs of a solve");
  assert.ok(a.groups.size < a.records.length && a.indexedPrimitives === a.primitives);
  assert.equal(I.areaInputs({shapes: kept}, arcs).indexedPrimitives, 0, "no word is read again");
  const same = (x, y) => I.areaSameInput(x, y, arcs, arcs);
  for (let k = 0; k < a.records.length; k++) {
    assert.ok(same(a.records[k], b.records[k]) && same(b.records[k], a.records[k]) && same(a.records[k], a.records[k]), "a shape is itself");
    for (const j of [int(list.length), (k + 1) % list.length]) {
      const want = JSON.stringify(list[k]) === JSON.stringify(list[j]);
      assert.equal(same(b.records[k], b.records[j]), want); assert.equal(same(a.records[k], a.records[j]), want); assert.equal(same(a.records[k], b.records[j]), want); assert.equal(same(b.records[k], a.records[j]), want);
    }
  }
  const one = s => I.areaInputs({shapes: keepOne(s).store}, arcs).records[0];
  for (let k = 0; k < 60; k++) {
    const s = list[k], i = [0, s.ring.length - 1, int(s.ring.length)][k % 3];
    assert.ok(same(a.records[k], one({cls: s.cls, sign: s.sign, ring: s.ring, tags: s.tags})));
    assert.ok(!same(a.records[k], one({cls: s.cls, sign: s.sign, ring: s.ring.map((v, q) => v + (q === i)), tags: s.tags})), "one coordinate");
    if (!s.tags || s.tags.every(t => t < 0)) continue;
    const j = [0, s.tags.length - 1, int(s.tags.length)][k % 3];
    assert.ok(!same(a.records[k], one({cls: s.cls, sign: s.sign, ring: s.ring, tags: s.tags.map((t, q) => q === j ? (t < 0 ? 3 : -1) : t)})), "one tag");
  }
  const meets = (ring, [x, y, X, Y]) => ring.some((ax, i) => {
    if (i & 1) return false;
    const ay = ring[i + 1], bx = ring[(i + 2) % ring.length], by = ring[(i + 3) % ring.length];
    return ax >= x && ax <= X && ay >= y && ay <= Y || [[x, y, X, y], [X, y, X, Y], [X, Y, x, Y], [x, Y, x, y]].some(side => C.segmentsTouch(ax, ay, bx, by, ...side));
  });
  for (let k = 0; k < kept.length; k++) for (let q = 0; q < 4; q++) {
    const x = int(5000) - 2500, y = int(5000) - 2500, box = [x, y, x + int(400), y + int(400)], s0 = stats(), s1 = stats();
    assert.equal(I.areaShapeTouches(a.records[k], box, s0), meets(list[k].ring, box), "whether it meets a box"); I.areaShapeTouches(own[k], box, s1);
    assert.deepEqual(s0, s1, "with as many edges read");
    assert.equal(I.areaWinding(a.records[k], x + .5, y + .5), I.areaWinding(own[k], x + .5, y + .5), "its winding at a point");
  }
  const edges = of => Object.entries(C.edgeList(of)).map(([name, row]) => name + ":" + Array.from(row).join()).join("\n");
  assert.ok(edges(kept) === edges(own), "their edges");
  for (let k = 0; k < kept.length; k++) assert.equal(!!kept.rings?.has(k), kept.cls(k) < 2 || kept.ringWords(k) > 512, "a ring is cached only for outlines and long shapes");
  // A solve on this thread sends packed words without allocating per-shape rings.
  {
    const origRing = C.ShapeStore.prototype.ring, engine = globalThis.WaffleEngine; let reads = 0, sent = null;
    C.ShapeStore.prototype.ring = function(k) { reads++; return origRing.call(this, k); };
    try {
      globalThis.WaffleEngine = {pourSolve: t => { sent = t; return {islands: [], stats: {}}; }};
      C.solve({shapes: kept, K: 6, anchors: []});
      assert.ok(sent.packed === 1 && reads === 0, "the engine is sent packed words");
      assert.deepEqual(sent.data, C.pack({shapes: own, anchors: []}).task.data);
      globalThis.WaffleEngine.components = true;
      const apart = new C.ShapeStore(300);
      for (let k = 0; k < 300; k++) {
        const ring = Int32Array.of(k * 40000, 0, k * 40000 + 5000, 0, k * 40000 + 5000, 5000, k * 40000, 5000);
        apart.append(ring, null, 2, 1, false, C.boxOf(ring));
      }
      const steps = C.partitionSteps({shapes: apart, K: 6, anchors: []}, 1, true); let x = steps.next(); while (!x.done) x = steps.next();
      assert.equal(x.value.reduce((n, b) => n + b.groups.length, 0), 300);
      assert.equal(reads, 0, "single-worker partition reads zero owned rings on short shapes");
    } finally { C.ShapeStore.prototype.ring = origRing; globalThis.WaffleEngine = engine; }
  }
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
  doc.items.push({id: "big", kind: "via", layer: "Multi", net: "S2", x: doc.items.find(i => i.id === "v200").x + 1, y: doc.items.find(i => i.id === "v200").y, diameter: 1.1, drill: .3});
  for (let k = 0; k < 6; k++) doc.items.push({id: "g" + k, kind: "pad", layer: "Top", net: "GND", x: 3 + k * 8, y: 38 - .7, w: 1, h: .6, angle: 0, shape: "rect"},
    {id: "s" + k, kind: "via", layer: "Multi", net: "S1", x: 4.2 + k * 8, y: 38 - .7, diameter: .6, drill: .3});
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
  const storeOf = id => area.sessions.get(id).prepared.kept.task.shapes;
  const viewed = () => {
    const out = [];
    for (const [id, s] of area.sessions) {
      const T = s.prepared.kept.task.shapes;
      if (T.rings) for (const k of T.rings.keys()) if (T.cls(k) >= 2 && T.ringWords(k) <= 512) out.push(id + "/" + k);
    }
    return out;
  };
  const around = () => {
    const {task, spokes} = area.sessions.get("q").prepared.kept, T = task.shapes, rings = spokes.rings.map(k => C.boxOf(k.ring));
    const over = k => { const b = T.box(k); return rings.some(a => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]); };
    const want = [];
    for (let k = 0; k < T.length; k++) if (T.cls(k) < 2 || T.cls(k) === 2 && !T.hatch(k) && over(k)) want.push(k);
    assert.equal(spokes.env.length, want.length, "what can cut a spoke: the shapes over one");
    assert.deepEqual(spokes.env.map(e => e.slot), want, "what can cut a spoke: exact slot match");
    return want.length;
  };
  const pieces = () => area.sessions.get("q").stage3[0].solved;
  await refill("first", null, null);
  assert.equal(around(), 8, "the outlines and an obstacle over a spoke of each pad are held as they are");
  assert.ok(storeOf("p") instanceof C.ShapeStore && storeOf("q") instanceof C.ShapeStore);
  assert.ok(storeOf("p").length + storeOf("q").length > 600);
  assert.deepEqual(viewed(), [], "first: no ring is cached on short obstacle shapes");
  const packed = id => {
    const T = storeOf(id);
    let before = 0;
    for (let k = 0; k < T.length; k++) { const rw = T.ringWords(k); before += 4 * (rw + (T.tagged(k) ? rw / 2 : 0)); }
    assert.ok(T.buf.byteLength < .8 * before, "the packed buffer of " + id + ": " + T.buf.byteLength + " bytes for " + before + " of words");
  };
  packed("p"); packed("q");
  let local = 0;
  for (let k = 0; k < 7; k++) {
    const id = k < 4 ? "v" + (200 + 3 * k) : k < 5 ? "g2" : "s3";
    const before = new WeakRef(pieces());
    const p = await edit("edit " + k, id, {x: doc.items.find(i => i.id === id).x + (k === 5 ? -.03 : k === 6 ? .2 : .07)});
    for (const x of Object.values(p)) for (const s of [x.area?.stage1, x.area?.stage2]) if (s?.mode === "local") local++;
    assert.deepEqual(viewed(), [], "edit " + k + ": no ring is cached on short obstacle shapes"); assert.equal(around(), k < 6 ? 8 : 7);
    assert.equal(pieces() === before.deref(), k < 4, "edit " + k + ": the spokes' pieces");
  }
  assert.ok(local > 6, "the refills were local solves");

  // Regression: previous.sources offsets must never be mutated in place across a gatherScale !== S
  // retry or a gatherScale === null (deferScale / clearanceFor) pass with thermal-relief spokes.
  const qBefore = area.sessions.get("q").prepared;
  const g2Snap = {...qBefore.sources.get("g2")};
  assert.ok(g2Snap.ns > 0 && g2Snap.ni === g2Snap.ns && g2Snap.na > 0 && g2Snap.nk > 0, "compact thermal pad record has shapes, anchors and spokes");
  const removedItem = doc.items.find(i => i.id === "v100");
  const removedIdx = doc.items.indexOf(removedItem);
  doc.items.splice(removedIdx, 1);
  const qPoly = doc.items.find(i => i.id === "q");
  const runPrep = (prev, defer) => { const g = I.prepareSteps(doc, defs, qPoly, {project, area, areaPrevious: prev}, defer); let r = g.next(); while (!r.done) r = g.next(); return r.value; };
  area.dirtyBoxes = [I.itemBox(removedItem, defs)]; area.changedItems = new Set(["v100"]); area.narrowed = false;
  const deferredJob = runPrep(qBefore, true);
  assert.deepEqual(qBefore.sources.get("g2"), g2Snap, "deferScale pass does not mutate previous.sources in place");
  assert.ok(deferredJob.task.shapes instanceof C.ShapeStore, "deferred pass produces a ShapeStore");
  const afterDeferred = runPrep(deferredJob.areaPrepared, false);
  assert.equal(afterDeferred.task.shapes.length, deferredJob.task.shapes.length, "reusing deferred preparation keeps all shapes");
  assert.equal(afterDeferred.spokes.rings.length, deferredJob.spokes.rings.length, "reusing deferred preparation keeps all spokes");
  const farTrack = {id: "long_far", kind: "track", layer: "Top", net: "SIG", width: 0.5, points: [[30, 30], [230, 30]]};
  doc.items.push(farTrack);
  await refill("scale retry", ["v100", "long_far"], [I.itemBox(removedItem, defs), I.itemBox(farTrack, defs)]);
  assert.deepEqual(qBefore.sources.get("g2"), g2Snap, "gatherScale !== S retry does not mutate previous.sources in place");
  assert.ok(area.sessions.get("q").prepared.S < 1e5, "long track triggered coarse scale retry (S < 1e5)");
  console.log("PASS pour-area-shapes: kept shapes live in a packed columnar ShapeStore");
});
