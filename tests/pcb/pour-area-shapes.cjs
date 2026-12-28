"use strict";
// A live refill keeps its shapes packed in pages of 16-bit numbers (polygon-pour.js KeptShape), and what the area
// solver remembers of a shape is held by the shape:
// - packed and read again a shape is the same words, whatever its steps and its runs of tags, in the numbers expected;
// - a refill leaves no array of a ring on a kept shape, but for the outlines and long rings;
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

// A kept shape in a page of its own, `before` numbers from its start.
const boxes = new Float64Array(4);
const keep = (s, before = 3) => {
  const packed = C.packKept(Int32Array.from(s.ring), s.tags && Int32Array.from(s.tags)), page = new Int16Array(before + packed.length + 3).fill(7);
  page.set(packed, before);
  return Object.assign(new C.KeptShape(page, before, s.ring.length, s.cls ?? 2, s.sign ?? 1, !!s.tags, boxes, 0), {size: packed.length});
};

// ---- the packed form
{
  const read = (label, ring, tags, size) => {
    const s = keep({ring, tags}), n = ring.length;
    assert.ok(s.ring.length === n && s.ring.every((v, i) => v === ring[i]), label + ": the ring");
    assert.ok(tags ? s.tags.length === tags.length && s.tags.every((v, i) => v === tags[i]) : s.tags === null, label + ": the tags");
    const words = C.shapeWords(s);
    assert.ok(ring.every((v, i) => words[i] === v) && (tags || []).every((v, i) => words[n + i] === v), label + ": the words together");
    if (size != null) assert.equal(s.size, size, label + ": the numbers it takes");
    // To a solve worker, as it was kept there before: words of 32 bits.
    const {task} = C.pack({shapes: [s, {cls: 1, sign: -1, ring: Int32Array.from(ring), tags: tags && Int32Array.from(tags)}], anchors: []}), half = task.data.length / 2;
    assert.deepEqual([...task.head], [2, 1, n, tags ? n / 2 : -1, 1, -1, n, tags ? n / 2 : -1]);
    assert.ok(task.data.subarray(0, half).every((v, i) => v === task.data[half + i]), label + ": the task of a solve worker");
    const digest = C.shapeDigests([s, {cls: 2, sign: 1, ring: Int32Array.from(ring), tags: tags && Int32Array.from(tags)}]);
    assert.ok(digest[0] === digest[2] && digest[1] === digest[3], label + ": its digest");
  };
  const far = 2 ** 24;
  // First, while the arrays shapes are packed in and read into have the size they start with (4,096 numbers, and 1,024
  // words each): a shape at its largest, every step and every arc far, whose tags alone go past the room of both.
  {
    const n = 410, ring = Array.from({length: 2 * n}, (_, i) => i >> 1 & 1 ? far : -far), tags = Array.from({length: n}, (_, i) => i & 1 ? 0 : far);
    const s = keep({ring, tags}), words = [...ring, ...tags];
    assert.equal(s.size, 4 + 3 * (2 * n - 2) + 4 * n);
    for (const side of [0, 1]) assert.deepEqual([...C.shapeWords(s, true, side).subarray(0, 3 * n)], words, "a shape at its largest");
  }
  // A first vertex takes four numbers; a step one, or three where 16 bits do not hold it.
  read("small steps", [5, -5, 9, -5, 9, 3], null, 8);
  for (const [step, size] of [[32767, 8], [-32767, 8], [32768, 10], [-32768, 10], [-32769, 10], [65536, 10], [-65535, 10], [2 * far, 10], [-2 * far, 10]])
    for (const axis of [0, 1]) {
      const at = Math.sign(step) * -Math.min(far, Math.abs(step)), ring = [0, 0, 0, 0, 7, 8];
      ring[axis] = at; ring[2 + axis] = at + step; ring[4 + axis] = at + step + 1;
      read("a step of " + step, ring, null, size);
    }
  read("every step far", [far, far, -far, -far, far, far], null, 4 + 3 * 4);
  { const ring = Array.from({length: 200}, (_, i) => 3 * i); read("near steps", ring, null, 202); for (let i = 100; i < 200; i += 2) ring[i] += 40000; read("one step out of range", ring, null, 204); }
  // Tags: a run takes a number for its length and one for its arc, or three where the arc is far from the last one.
  const line = n => Array.from({length: 2 * n}, (_, i) => i), of = (...runs) => runs.flatMap(([n, tag]) => Array(n).fill(tag));
  for (const [label, runs, size] of [
    ["one arc", [[5, 0]], 2], ["a run of one", [[1, 3], [4, -1]], 4], ["runs of one", [[1, 3], [1, 4], [1, 3], [1, -1], [1, 2], [1, 1], [1, 0]], 14],
    ["no arc first", [[3, -1], [2, 7], [1, -1], [2, 7]], 8], ["the arc before", [[2, 9], [2, 8]], 4], ["a far arc", [[2, 32766], [3, 32767 * 2]], 6],
    ["farther", [[2, 32767], [1, 0], [1, 32767]], 10], ["a very far arc", [[3, 5000000], [2, -1], [2, 5000001], [2, 1]], 12],
    ["the longest run", [[32767, 4]], 2], ["longer than a run", [[32768, 4]], 4], ["two runs and one", [[65535, -1], [3, 4]], 8]]) {
    const tags = of(...runs); read(label, line(tags.length), tags, 4 + 2 * tags.length - 2 + size);
  }
  // Tags are an array of their own at each reading: those of two shapes are compared.
  {
    const a = keep({ring: line(6), tags: [1, 1, 2, -1, 3, 3]}).tags, b = keep({ring: line(6), tags: [7, -1, 7, 8, 8, -1]}).tags;
    assert.deepEqual([[...a], [...b]], [[1, 1, 2, -1, 3, 3], [7, -1, 7, 8, 8, -1]]);
  }
  // A page that does not hold the shape: the reading ends, and says so. (The page counts what is read of it.)
  {
    const ring = line(20).map(v => 3 * v), tags = of([5, 3], [15, -1]), run = 4 + 2 * 20 - 2;
    const damaged = (label, change, want, {n = 40, tagged = true, asked = true, trail = 3} = {}) => {
      const packed = C.packKept(Int32Array.from(ring), Int32Array.from(tags)), page = new Int16Array(packed.length + trail).fill(7);
      page.set(packed); change(page, packed.length); let reads = 0;
      const counted = new Proxy(page, {get(t, k) { if (++reads > 400) throw Error("reads on without end"); return Reflect.get(t, k, t); }});
      const s = new C.KeptShape(counted, 0, n, 2, 1, tagged, boxes, 0);
      assert.throws(() => C.shapeWords(s, asked), want, label);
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
  // A ring is an array of its own at each reading; an outline's, and a long one's, is the same each time.
  const s = keep({ring: line(256), tags: null}); assert.ok(s.ring !== s.ring && s.r === null);
  for (const whole of [keep({ring: line(257), tags: null}), keep({ring: line(4), tags: null, cls: 0}), keep({ring: line(4), tags: null, cls: 1})]) assert.ok(whole.ring === whole.ring);
}

// ---- kept shapes against the same in arrays of their own
{
  const arcs = Float64Array.from({length: 60}, () => r() * 9), list = [];
  for (let k = 0; k < 400; k++) {
    // (every fifth with edges of more than 16 bits)
    const n = k % 40 ? 3 + int(30) : 300, x = int(4000) - 2000, y = int(4000) - 2000, R = (k % 5 ? 20 : 90000) + int(900);
    const ring = Array.from({length: 2 * n}, (_, i) => Math.round(i & 1 ? y + R * Math.sin(6.283 * (i >> 1) / n) : x + R * Math.cos(6.283 * (i >> 1) / n)));
    list.push({cls: 1 + int(5), sign: r() < .5 ? 1 : -1, ring, tags: k % 3 ? Array.from({length: n}, (_, i) => i && r() < .3 ? -1 : 3 + int(6)) : null});
    // Beside it on the page: the same input again, one with another coordinate, the same with a vertex more, and one
    // whose arcs are on other edges.
    const s = list[list.length - 1], first = Array(n).fill(-1).fill(4, 0, 2);
    if (k % 7 === 3) list.push({...s}, {...s, ring: s.ring.map((v, i) => v + (i === 1))});
    if (k % 7 === 5) { s.tags = null; list.push({...s, ring: [...s.ring, x, y]}); }
    if (k % 7 === 6) { s.tags = first; list.push({...s, tags: [-1, ...first.slice(0, -1)]}); }
  }
  // One page, with numbers before, between and after the shapes that belong to none.
  const page = new Int16Array(200000).fill(7);
  let at = 3;
  const kept = list.map(s => {
    const o = at, packed = C.packKept(Int32Array.from(s.ring), s.tags && Int32Array.from(s.tags));
    page.set(packed, o); at += packed.length + 3;
    return new C.KeptShape(page, o, s.ring.length, s.cls, s.sign, !!s.tags, boxes, 0);
  });
  assert.ok(at < page.length);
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
  const put = (s, ring, tags) => keep({cls: s.cls, sign: s.sign, ring, tags});
  const one = shape => I.areaInputs({shapes: [shape]}, arcs).records[0];
  for (let k = 0; k < 60; k++) {
    const s = list[k], i = [0, s.ring.length - 1, int(s.ring.length)][k % 3];
    assert.ok(same(a.records[k], one(put(s, s.ring, s.tags))));
    assert.ok(!same(a.records[k], one(put(s, s.ring.map((v, q) => v + (q === i)), s.tags))), "one coordinate");
    if (!s.tags || s.tags.every(t => t < 0)) continue;
    const j = [0, s.tags.length - 1, int(s.tags.length)][k % 3];
    assert.ok(!same(a.records[k], one(put(s, s.ring, s.tags.map((t, q) => q === j ? (t < 0 ? 3 : -1) : t)))), "one tag");
  }
  // Whether an edge of a ring meets a box, edge by edge.
  const meets = (ring, [x, y, X, Y]) => ring.some((ax, i) => {
    if (i & 1) return false;
    const ay = ring[i + 1], bx = ring[(i + 2) % ring.length], by = ring[(i + 3) % ring.length];
    return ax >= x && ax <= X && ay >= y && ay <= Y || [[x, y, X, y], [X, y, X, Y], [X, Y, x, Y], [x, Y, x, y]].some(side => C.segmentsTouch(ax, ay, bx, by, ...side));
  });
  for (let k = 0; k < kept.length; k++) for (let q = 0; q < 4; q++) {
    const x = int(5000) - 2500, y = int(5000) - 2500, box = [x, y, x + int(400), y + int(400)], s0 = stats(), s1 = stats();
    assert.equal(I.areaShapeTouches(kept[k], box, s0), meets(list[k].ring, box), "whether it meets a box"); I.areaShapeTouches(own[k], box, s1);
    assert.deepEqual(s0, s1, "with as many edges read");
    assert.equal(I.areaWinding(kept[k], x + .5, y + .5), I.areaWinding(own[k], x + .5, y + .5), "its winding at a point");
  }
  const edges = of => Object.entries(C.edgeList(of)).map(([name, row]) => name + ":" + Array.from(row).join()).join("\n");
  assert.ok(edges(kept) === edges(own), "their edges");
  // (a ring of over 256 vertices has a grid of its edges, found by the ring)
  kept.forEach(s => assert.equal(s.r !== null, s.n > 512, "a ring is held for a long one alone"));
  // A solve on this thread: the engine is sent the words in one array, no ring is made of a shape for it. To find
  // the groups that solve apart a ring is made for its box, and two of one shape a group for the winding outside it.
  {
    const get = Object.getOwnPropertyDescriptor(C.KeptShape.prototype, "ring"), engine = globalThis.WaffleEngine; let reads = 0, sent = null;
    Object.defineProperty(C.KeptShape.prototype, "ring", {...get, get() { reads++; return get.get.call(this); }});
    try {
      globalThis.WaffleEngine = {pourSolve: t => { sent = t; return {islands: [], stats: {}}; }};
      C.solve({shapes: kept, K: 6, anchors: []});
      assert.ok(sent.packed === 1 && reads === 0, "the engine is sent packed words");
      assert.deepEqual(sent.data, C.pack({shapes: own, anchors: []}).task.data);
      globalThis.WaffleEngine.components = true;
      const apart = Array.from({length: 300}, (_, k) => keep({ring: [k * 40000, 0, k * 40000 + 5000, 0, k * 40000 + 5000, 5000, k * 40000, 5000], tags: null}));
      const steps = C.partitionSteps({shapes: apart, K: 6, anchors: []}, 4, true); let x = steps.next(); while (!x.done) x = steps.next();
      assert.equal(x.value.reduce((n, b) => n + b.groups.length, 0), 300); assert.equal(reads, 900);
    } finally { Object.defineProperty(C.KeptShape.prototype, "ring", get); globalThis.WaffleEngine = engine; }
  }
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
  const shapesOf = () => { const all = new Map(); for (const [id, s] of area.sessions) for (const [row, rec] of s.prepared.sources) { const list = rec.shapes || (rec.ns ? s.prepared.kept.task.shapes.slice(rec.inputAt, rec.inputAt + rec.ns) : []); for (const e of list) if (e instanceof C.KeptShape) all.set(e, id + "/" + row); } return all; };
  // The kept shapes that hold an array of their ring (none is long, and the outlines are of no row).
  const viewed = () => [...shapesOf()].filter(([e]) => e.r).map(([, name]) => name);
  const words = e => [e.n, ...e.ring, ...e.tags || []].join();
  // What can cut a spoke is held as the shapes the task has.
  const around = () => {
    const {task, spokes} = area.sessions.get("q").prepared.kept, rings = spokes.rings.map(k => C.boxOf(k.ring));
    const over = e => { const b = C.boxOf(e.ring); return rings.some(a => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1]); };
    const want = task.shapes.filter(e => e.cls < 2 || e.cls === 2 && !e.hatch && over(e));
    assert.ok(spokes.env.length === want.length && want.every(e => spokes.env.includes(e)), "what can cut a spoke: the shapes over one");
    return want.length;
  };
  const pieces = () => area.sessions.get("q").stage3[0].solved;
  await refill("first", null, null);
  assert.equal(around(), 8, "the outlines and an obstacle over a spoke of each pad are held as they are");
  assert.ok(shapesOf().size > 600); assert.deepEqual(viewed(), [], "first: no ring is left on a kept shape");
  assert.ok([...shapesOf().keys()].every(e => e.info), "what is remembered is on the shape");
  // (words of 32 bits took one for each coordinate and each tag, in pages that had to be filled as these are)
  // (functions of their own here, so that no variable of this one holds a shape)
  const packed = id => {
    const kept = [...shapesOf()].filter(([, name]) => name.startsWith(id + "/")).map(([e]) => e), pages = [...new Set(kept.map(e => e.d))];
    const bytes = pages.reduce((n, d) => n + d.buffer.byteLength, 0), before = kept.reduce((n, e) => n + 4 * (e.n + (e.tagged ? e.n / 2 : 0)), 0);
    assert.ok(bytes < .8 * before, "the pages of " + id + ": " + bytes + " bytes for " + before + " of words");
    assert.ok(kept.length > 12 * pages.length, "shapes share pages");
  };
  packed("p"); packed("q");
  const first = new Map([...shapesOf().keys()].map(e => [e, words(e)])), gone = [];
  const goes = id => { const n = gone.length; for (const [e, name] of shapesOf()) if (name.endsWith("/" + id)) { gone.push(new WeakRef(e)); first.delete(e); } assert.ok(gone.length > n); };
  let local = 0;
  for (let k = 0; k < 7; k++) {
    // (a via in both pours; then one of the pads; then a via over a spoke that stays over it, and that leaves it)
    const id = k < 4 ? "v" + (200 + 3 * k) : k < 5 ? "g2" : "s3";
    goes(id); const before = new WeakRef(pieces());
    const p = await edit("edit " + k, id, {x: doc.items.find(i => i.id === id).x + (k === 5 ? -.03 : k === 6 ? .2 : .07)});
    for (const x of Object.values(p)) for (const s of [x.area?.stage1, x.area?.stage2]) if (s?.mode === "local") local++;
    assert.deepEqual(viewed(), [], "edit " + k + ": no ring is left on a kept shape"); assert.equal(around(), k < 6 ? 8 : 7);
    // (stage 3 is not solved again where nothing it reads has changed)
    assert.equal(pieces() === before.deref(), k < 4, "edit " + k + ": the spokes' pieces");
  }
  assert.ok(local > 6, "the refills were local solves");
  // The shapes of rows that stay are the ones they were, and a page is not written again, by whatever the
  // edits prepared: what is remembered of a shape is what its words give now.
  const stays = () => {
    const now = shapesOf(); let n = 0;
    for (const [e, text] of first) if (now.has(e)) { n++; assert.ok(words(e) === text, "the words of " + now.get(e)); assert.deepEqual(e.info.box, C.boxOf(e.ring)); }
    return n;
  };
  assert.ok(stays() > 600);
  // A shape an edit replaced is let go with what was remembered of it.
  first.clear();
  for (let k = 0; k < 4; k++) { await new Promise(done => setImmediate(done)); gc(); }
  assert.equal(gone.filter(w => w.deref()).length, 0, "nothing holds a shape an edit replaced");

  // Regression: previous.sources offsets must never be mutated in place across a gatherScale !== S
  // retry or a gatherScale === null (deferScale / clearanceFor) pass with thermal-relief spokes.
  const qBefore = area.sessions.get("q").prepared;
  const g2Snap = {...qBefore.sources.get("g2")};
  assert.equal(g2Snap.shapes, null, "compact thermal pad record starts without a shapes array");
  assert.ok(g2Snap.ns > 0 && g2Snap.na > 0 && g2Snap.nk > 0, "thermal pad record has shapes, anchors and spokes");
  // 1) Force deferScale = true (gatherScale === null) while reusing compact previous.sources (with
  //    an earlier item removed so offsets shift), then reuse that resulting preparation again.
  const removedItem = doc.items.find(i => i.id === "v100");
  const removedIdx = doc.items.indexOf(removedItem);
  doc.items.splice(removedIdx, 1);
  const qPoly = doc.items.find(i => i.id === "q");
  const runPrep = (prev, defer) => { const g = I.prepareSteps(doc, defs, qPoly, {project, area, areaPrevious: prev}, defer); let r = g.next(); while (!r.done) r = g.next(); return r.value; };
  area.dirtyBoxes = [I.itemBox(removedItem, defs)]; area.changedItems = new Set(["v100"]); area.narrowed = false;
  const deferredJob = runPrep(qBefore, true);
  assert.deepEqual(qBefore.sources.get("g2"), g2Snap, "deferScale pass does not mutate previous.sources in place");
  const g2Deferred = deferredJob.areaPrepared.sources.get("g2");
  assert.ok(Array.isArray(g2Deferred.shapes) && g2Deferred.shapes.length === g2Snap.ns, "deferred pass snapshots shapes onto the new record");
  const afterDeferred = runPrep(deferredJob.areaPrepared, false);
  assert.equal(afterDeferred.task.shapes.length, deferredJob.task.shapes.length, "reusing deferred preparation keeps all shapes");
  assert.equal(afterDeferred.spokes.rings.length, deferredJob.spokes.rings.length, "reusing deferred preparation keeps all spokes");
  // 2) Trigger a real gatherScale !== S retry (extent > LIMIT / 1e5 = 167.8 mm) via a long track
  //    crossing the pour after removing an earlier item, and verify exact copper equivalence + untouched previous.sources.
  const farTrack = {id: "long_far", kind: "track", layer: "Top", net: "SIG", width: 0.5, points: [[30, 30], [230, 30]]};
  doc.items.push(farTrack);
  await refill("scale retry", ["v100", "long_far"], [I.itemBox(removedItem, defs), I.itemBox(farTrack, defs)]);
  assert.deepEqual(qBefore.sources.get("g2"), g2Snap, "gatherScale !== S retry does not mutate previous.sources in place");
  assert.ok(area.sessions.get("q").prepared.S < 1e5, "long track triggered coarse scale retry (S < 1e5)");
  console.log("PASS pour-area-shapes: kept shapes read as they were packed, and what is remembered of one goes with it");
});
