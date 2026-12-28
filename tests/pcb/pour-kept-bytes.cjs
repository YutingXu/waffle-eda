"use strict";
// What a live refill keeps, it keeps once (polygon-pour.js shareArcs, pcb-pours.js keepText):
// - a session's own arc table is the start of the table its offsets keep, through edits that add arcs, past the room
//   before the earlier copper's arcs, and when that copper goes;
// - the signature's kept texts lie in pages of one size: another page when they grow, and no copy.
// - a shape is 16-bit numbers in a page its preparation's shapes share, written once: an edit brings another shape.
const assert = require("node:assert/strict");
for (const f of ["model", "parts", "spatial", "board-shape", "stackup", "pcb-pours", "pcb-appearance", "net-intent", "signals", "query", "rules",
  "project-rules", "viastack", "polygon-pour", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const P = WafflePolygonPour, I = P._internal, A = Waffle, rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const project = A.project("Kept"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map();
const pour = (id, points, settings) => Object.assign(P.make(points, {layer: "Top", removeDeadCopper: false, ...settings}), {id});
const via = (id, x, y, net = "S1") => ({id, kind: "via", layer: "Multi", net, x, y, diameter: .6, drill: .3});
doc.outline = rect(0, 0, 80, 60); doc.pcbDrawing = {annotations: {}};
doc.items = [pour("lower", rect(10, 8, 50, 50), {net: "GND"}), pour("upper", rect(1, 1, 79, 59), {net: "VCC", pourIndex: 1})];
for (let k = 0; k < 900; k++) doc.items.push(via("v" + k, 2 + k % 40 * 1.9, 2 + Math.floor(k / 40) * 1.9));
const area = {sessions: new Map(), dirtyBoxes: null, changedItems: null, seq: 0};
const boxes = ids => doc.items.filter(i => ids.includes(i.id)).map(i => I.itemBox(i, defs));
// One refill after `change` of the items `ids`, by the kept sessions; the copper equals a full repour's.
function refill(label, ids, change) {
  if (ids) { const before = boxes(ids); change(); area.changedItems = new Set(ids); area.dirtyBoxes = [...before, ...boxes(ids)]; area.seq++; }
  const result = P.repourAll(doc, defs, {project, reuse: false, area}), full = P.repourAll(doc, defs, {project, reuse: false});
  P.apply(doc, defs, {project, result});
  assert.ok(JSON.stringify(result.regions) === JSON.stringify(full.regions), label + ": the copper equals a full repour");
  return result.stats.polygons.upper;
}
const session = id => area.sessions.get(id);
function once(label) {
  const s = session("upper"), T = s.offsets.table, own = s.prepared.arcs;
  assert.ok(T.arcs.length > T.start && own.length > 2000, label + ": the pour has arcs and clears earlier copper that has");
  assert.ok(own.buffer === T.arcs.buffer && own.byteOffset === T.arcs.byteOffset && own.length === T.own, label + ": its own arcs are the start of its offsets' table");
  assert.ok(s.stage1.inputs.arcs.buffer === own.buffer && s.stage2.inputs.arcs === T.arcs, label + ": its solutions' inputs read the same table");
  return T;
}
// The kept shapes of the upper pour, in their pages: fewer bytes than words of 32 bits took, a coordinate and an
// edge's arc each.
function shapes(label) {
  const kept = session("upper").prepared.kept.task.shapes;
  assert.ok(kept instanceof I.core.ShapeStore && kept.length > 800 && kept.buf instanceof Int16Array, label + ": the shapes are packed in a ShapeStore");
  const bytes = kept.buf.byteLength;
  let words = 0; const out = [];
  for (let k = 0; k < kept.length; k++) {
    const rw = kept.ringWords(k);
    words += 4 * (rw + (kept.tagged(k) ? rw / 2 : 0));
    out.push([...kept.ring(k), ...(kept.tags(k) || [])].join());
  }
  assert.ok(bytes < .7 * words, label + ": " + bytes + " bytes hold " + words + " of words");
  return {kept, buf: kept.buf.slice(0, kept.bufUsed), bufUsed: kept.bufUsed, offs: kept.off.slice(0, kept.length), words: out};
}
const move = (id, dx) => () => { const k = doc.items.findIndex(i => i.id === id); doc.items[k] = {...doc.items[k], x: doc.items[k].x + dx}; };
refill("first");
let T = once("first");
const first = shapes("first");
// An edit away from the lower pour appends its arcs in the room there is: the same table, and not a value of the
// earlier copper's arcs written over.
for (let n = 0; n < 4; n++) {
  const tail = T.arcs.slice(T.start), own = session("upper").prepared.arcs.length;
  const stats = refill("an edit " + n, ["v39"], move("v39", n % 2 ? -.2 : .2)), now = once("an edit " + n);
  assert.ok(stats.preparedOffsets.table && now.arcs === T.arcs, "an edit " + n + ": the table stands");
  assert.ok(session("upper").prepared.arcs.length > own, "an edit " + n + ": the arcs it brought were appended");
  assert.deepEqual(now.arcs.slice(now.start), tail, "an edit " + n + ": the earlier copper's arcs stand");
}
{
  const now = shapes("four edits"), changed = [];
  for (let k = 0; k < now.kept.length; k++) if (now.words[k] !== first.words[k]) changed.push(now.kept.cls(k));
  assert.deepEqual(changed, [2], "the edited via has another shape, and the other obstacles are those they were");
  assert.deepEqual(first.kept.buf.subarray(0, first.bufUsed), first.buf, "packed bytes written before stay intact");
  assert.deepEqual(first.words, first.words);
}
// More new arcs than the room holds: the table is another, and the old one is not written past its room.
{
  const old = T.arcs, start = T.start, tail = old.slice(start), ids = [];
  for (let k = 0; k < 400; k++) ids.push("n" + k);
  refill("many arcs", ids, () => { for (let k = 0; k < 400; k++) doc.items.push(via("n" + k, 3 + k % 40 * 1.9, 47 + Math.floor(k / 40) * 1.1)); });
  T = once("many arcs");
  assert.ok(T.start > start && T.arcs !== old, "the arcs outgrew their room");
  assert.deepEqual(old.slice(start), tail, "the table before was not written past its room");
  // The next preparation appends in that table too, up to the earlier copper's arcs, and copies nothing.
  const own = session("upper").prepared.arcs, next = I.arcList(own);
  while (next.length < T.start) next.push(1, 2, 3);
  assert.ok(next.table().buffer === T.arcs.buffer, "the room is the next preparation's");
  next.push(1, 2, 3);
  assert.ok(next.table().buffer !== T.arcs.buffer, "and ends where the earlier copper's arcs begin");
}
// No earlier copper any more: the pour's own arcs alone are held, not the table they began.
{
  refill("the lower pour gone", ["lower"], () => { doc.items = doc.items.filter(i => i.id !== "lower"); });
  const s = session("upper"), own = s.prepared.arcs;
  assert.equal(s.offsets, null);
  assert.ok(own.buffer.byteLength <= 8 * (1.25 * own.length + 193), "no table of copper that is gone is held");
  assert.ok(s.stage1.inputs.arcs.buffer === own.buffer);
  const room = own.buffer;
  refill("an edit alone", ["v39"], move("v39", .2));
  assert.ok(session("upper").prepared.arcs.buffer === room, "its arcs are appended where they are");
}
// ---- the signature's kept texts
{
  const S = WafflePCBPours, memo = {}, seen = [];
  const stamp = (kept, of = board) => { const g = S.signatureSteps(of, defs, 1000, null, false, undefined, undefined, kept); let r = g.next(); while (!r.done) r = g.next(); return r.value; };
  const track = (id, n) => ({id, kind: "track", layer: "Top", net: "N", width: .2, points: Array.from({length: n}, (_, k) => [k / 1000, id / 1000])});
  const board = {id: "b", kind: "pcb", outline: rect(0, 0, 50, 10), items: []};
  for (let step = 0; step < 12; step++) {
    // (texts of some hundred bytes and of up to 60,000: pages end short of full by different amounts)
    for (let k = 0; k < 40; k++) board.items.push(track(100 * step + k, k % 9 ? 4 + k : 1500 + 100 * k));
    assert.equal(stamp(memo), stamp(null), "step " + step);
    const {pages, used} = memo.pool, size = pages[0].length;
    assert.ok(pages.every(p => p.length === size && p.byteLength === p.buffer.byteLength), "the pages have one size");
    assert.ok(pages.length * size - used <= size, "at most a page is not used");
    assert.ok(seen.every((p, k) => p === pages[k]), "a page stays where it is when others follow");
    seen.push(...pages.slice(seen.length));
  }
  assert.ok(seen.length > 8, "the texts fill several pages");
  // Rows replaced, so that texts are read from every page beside new ones.
  for (let k = 0; k < board.items.length; k += 7) board.items[k] = {...board.items[k], width: .3};
  assert.equal(stamp(memo), stamp(null), "rows replaced");
  // A text of a chosen length: a track's net is written once into its text, after the count of its letters.
  const size = seen[0].length, edge = {id: "e", kind: "pcb", outline: rect(0, 0, 50, 10), items: []}, kept = {};
  let made = 0;
  const add = net => {
    edge.items.push({id: "t" + (100000 + made++), kind: "track", layer: "Top", net, width: .2, points: [[0, 0], [1, 0]]});
    const before = kept.pool ? kept.pool.used : 0;
    assert.equal(stamp(kept, edge), stamp(null, edge), "a net of " + net.length + " letters, track " + made);
    return [before, kept.pool.used];
  };
  add("N"); // (whatever the board itself brings is kept by now)
  const [b1, u1] = add("N".repeat(10)), [b2, u2] = add("N".repeat(11)), [b3, u3] = add("N".repeat(100)), base = u1 - b1 - 12;
  assert.ok(u2 - b2 === base + 13 && u3 - b3 === base + 103, "a letter of the net is a byte of the text, and so is a digit of its count");
  const net = bytes => { for (let d = 1; d < 7; d++) if (String(bytes - base - d).length === d) return "N".repeat(bytes - base - d); };
  // Where a page ends: a text that ends a byte short of the page's end or at it lies in that page, and one a byte
  // longer begins the next; each is read back whole.
  for (const past of [-1, 0, 1]) {
    while (size - kept.pool.used % size > 60000 || size - kept.pool.used % size < base + 2000) add("N".repeat(20000));
    const at = kept.pool.used, room = size - at % size, length = room + past, [, used] = add(net(length));
    assert.equal(used, past > 0 ? at + room + length : at + length, "a text that ends " + past + " past its page's end");
  }
  // The longest text that is kept as bytes, and one letter more, which stays a string.
  {
    const [at, used] = add(net(65535)), skipped = (size - at % size) < 65535 ? size - at % size : 0;
    assert.equal(used, at + skipped + 65535, "65,535 bytes are kept");
    const [was, now] = add(net(65536));
    assert.equal(now, was, "65,536 are not");
  }
  // A letter past 255 keeps the text a string.
  {
    const [was, now] = add("N".repeat(40) + "\u03a9");
    assert.equal(now, was, "a text with a letter past 255 is not kept as bytes");
  }
}
console.log("PASS pour-kept-bytes: a session holds its arcs once, and signature texts grow by a page");
