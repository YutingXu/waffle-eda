"use strict";
// The kernel's packed store (app/kernel/model/packed-store.js) on the demo board and, when they are in
// ~/.cache/waffle, three real Altium boards. A scripted series of edits runs through the real undo
// journal; after each one every row equals what the owners compute from the items afresh, the rows the
// store derived and its rebuilds are counted against the edit, and a mirror fed only snapshot() and
// delta() equals a fresh snapshot. Then the bytes per item of the store and of the copies it is meant
// to replace, and that the store of a closed project is collected.
// Run: node tests/core/packed-store.cjs [--quick]   (--quick: no real boards)
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");
const oracle = require("../support/pour-oracle.cjs");
for (const name of ["undo-store", "edit-summary", "connectivity-live"]) require(appFile(name + ".js"));
require("../support/3d-geometry.cjs");
require(appFile("packed-store.js"));
require("../pcb/dense-board.js");
const U = WaffleUndoStore, S = WafflePackedStore, PCB = WafflePCBAppearance, quick = process.argv.includes("--quick");
require("v8").setFlagsFromString("--expose-gc");
const gc = require("vm").runInNewContext("gc");
const corpus = path.join(os.homedir(), ".cache/waffle/permissive-corpus/altium");
const BOARDS = ["oak-bw1097/PCB/BW1097.PcbDoc", "imx8m-mini-som/iMX8M_CPU.PcbDoc", "odrive-v3/PCB.PcbDoc"];

function demo() {
  const project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb");
  return {project, board, defs: new Map(project.library.map(d => [d.id, d]))};
}
const load = file => oracle.load([{name: path.basename(file), bytes: new Uint8Array(fs.readFileSync(file))}]);
// The kernel audit's dense board (14,400 objects), with nets, for the memory figures on any machine.
function dense() {
  const {d: board, defs: catalogue} = makeWaffleBenchmarkBoard(120), net = y => "N" + Math.floor(y / 3.44) % 9;
  for (const i of board.items) { if (i.kind === "part") i.pinNets = {"1": net(i.y), "2": net(i.y)}; else i.net = net(i.y ?? i.points[0][1]); }
  const library = [...new Set(board.items.filter(i => i.kind === "part").map(i => i.def))].map(id => Waffle.clone(catalogue.get(id)));
  return {project: {format: "atrium", version: 1, name: "Dense", id: "dense", library, documents: [board]}, board, defs: new Map(library.map(d => [d.id, d]))};
}

// Each item's row as the owners give it now: one fresh extent resolver for the board, as online DRC builds it.
// Lengths in nanometres; a box clamped outwards to the Int32 range, and a row whose points, width or
// drill do not fit marked beyond, without them.
const LIMIT = 2 ** 31 - 1, nm = (mm, round = Math.round) => round(mm * 1e6) + 0;
const clamp = n => Math.min(LIMIT, Math.max(-LIMIT, n)), fits = n => Math.abs(n) <= LIMIT;
function expected(project, doc) {
  const bounds = WaffleGeometryReceipts.boardItemBounds(project, doc, new Map(project.library.map(d => [d.id, d])));
  return doc.items.map(item => {
    const box = bounds(item), path = Array.isArray(item.points);
    const points = path ? WaffleGeometryCurves.pathPoints(item, .001) : Number.isFinite(item.x) ? [[item.x, item.y]] : [];
    const xy = points.flatMap(([x, y]) => [nm(x), nm(y)]), width = path ? nm(PCB.boardStrokeWidth(item) ?? 0) : 0, drill = item.drill > 0 ? nm(item.drill) : 0;
    const beyond = ![...xy, width, drill].every(fits);
    return {id: item.id, kind: item.kind, layer: PCB.boardLayer(item), net: typeof item.net === "string" ? item.net : "",
      flags: (box ? S.flags.box : 0) | (item.keepout ? S.flags.keepout : 0) | (item.cutout ? S.flags.cutout : 0) | (beyond ? S.flags.beyond : 0),
      box: box ? [nm(box[0], Math.floor), nm(box[1], Math.floor), nm(box[2], Math.ceil), nm(box[3], Math.ceil)].map(clamp) : [0, 0, 0, 0],
      xy: beyond ? [] : xy, width: beyond ? 0 : width, drill: beyond ? 0 : drill};
  });
}
// A row read back from columns (a store's, or a message's) and its string tables.
function rowAt(C, T, k, id) {
  return {id, kind: T.kind[C.kind[k]], layer: T.layer[C.layer[k]], net: T.net[C.net[k]], flags: C.flags[k],
    box: Array.from(C.box.subarray(4 * k, 4 * k + 4)), xy: Array.from(C.coords.subarray(C.start[k], C.start[k] + C.length[k])),
    width: C.width[k], drill: C.drill[k]};
}
function equivalent(store, project, doc, label) {
  const want = expected(project, doc);
  assert.equal(store.count, want.length, label + ": one row per item");
  for (const row of want) {
    const slot = store.slot(row.id);
    assert.ok(slot >= 0, label + ": " + row.id + " has a row");
    assert.deepEqual(rowAt(store.columns, store.tables, slot, row.id), row, label + ": the row of " + row.id);
  }
}

// A receiver that holds only what snapshot() and delta() sent it, as a worker would.
function mirror(snapshot) {
  const m = {revision: snapshot.revision, tables: {kind: [], layer: [], net: []}, rows: new Map()};
  take(m, snapshot.tables);
  snapshot.ids.forEach((id, slot) => { if (id !== undefined) m.rows.set(slot, rowAt(snapshot.columns, m.tables, slot, id)); });
  return m;
}
function take(m, tables) {
  for (const [name, {from, values}] of Object.entries(tables)) {
    assert.equal(from, m.tables[name].length, "a delta's " + name + " strings follow the receiver's");
    m.tables[name].push(...values);
  }
}
function follow(m, d) {
  take(m, d.tables);
  for (const slot of d.removed) assert.ok(m.rows.delete(slot), "a removed slot was held");
  const slots = [...d.added, ...d.changed];
  slots.forEach((slot, k) => {
    const id = k < d.added.length ? d.ids[k] : m.rows.get(slot)?.id;
    assert.ok(id !== undefined, "a changed slot was held");
    m.rows.set(slot, rowAt(d.columns, m.tables, k, id));
  });
  m.revision = d.revision;
}
// As postMessage delivers it: the buffer is transferred, and the store goes on with its own. Its columns
// (and a delta's added, changed and removed) as arrays.
function posted({message, transfer}) {
  const m = structuredClone(message, {transfer}), {added, changed, removed, ...columns} = S.views(m);
  return {...m, columns, added, changed, removed};
}
// What a delta since r says changed: {added, changed, removed} slots.
const since = (store, r) => { const d = store.delta(r); return d && posted(d); };

// The scripted edits, each recorded as the editor records it; derived: the rows it must derive, rebuild:
// whether the store must derive the whole board again.
function script(project, doc) {
  const history = [], future = [], items = k => doc.items.filter(i => i.kind === k), lib = project.library;
  const part = items("part").find(p => lib.some(d => d.id !== p.def && d.footprint)), track = items("track")[0];
  const net = [...new Set(doc.items.map(i => i.net).filter(Boolean))][0], netItems = () => doc.items.filter(i => i.net === net);
  const placed = def => items("part").filter(p => p.def === def.id).length;
  let pasted = [], removed = [], n = 0;
  const step = (name, edit) => ({name, edit, history, future});
  return [
    step("move a via", () => { const v = items("via")[0]; v.x += .1; return {hint: {doc, items: [v]}, derived: 1}; }),
    step("undo", () => { assert.ok(U.jump(history, future, U.mark(project), -1)); return {derived: 1, jump: true}; }),
    step("redo", () => { assert.ok(U.jump(history, future, U.mark(project), 1)); return {derived: 1, jump: true}; }),
    step("paste", () => {
      pasted = doc.items.filter(i => i.kind === "track" || i.kind === "via").slice(0, 5).map(i => ({...Waffle.clone(i), id: "pasted-" + ++n}));
      for (const i of pasted) { if (i.points) i.points = i.points.map(([x, y]) => [x + 1, y]); else i.x += 1; }
      doc.items.push(...pasted);
      return {hint: {doc, items: pasted}, derived: pasted.length};
    }),
    step("delete", () => {
      removed = pasted.slice(0, 3);
      for (const i of removed) doc.items.splice(doc.items.indexOf(i), 1);
      return {hint: {doc, items: removed}, derived: 0, removed: removed.length};
    }),
    step("undo the delete", () => { assert.ok(U.jump(history, future, U.mark(project), -1)); return {derived: removed.length, jump: true}; }),
    step("net rename", () => {
      const list = netItems();
      for (const i of list) i.net = net + "-renamed";
      return {hint: {doc, items: list}, derived: list.length};
    }),
    step("layer change", () => { track.layer = track.layer === "Bottom" ? "Top" : "Bottom"; return {hint: {doc, items: [track]}, derived: 1}; }),
    step("footprint swap", () => {
      part.def = lib.find(d => d.id !== part.def && d.footprint).id;
      return {hint: {doc, items: [part]}, derived: 1};
    }),
    // A new definition and the part placed with it: the part, then the parts of the definition the library change names.
    step("footprint swap to a new definition", () => {
      const def = {...Waffle.clone(lib.find(d => d.id === part.def)), id: "swapped-" + ++n};
      lib.push(def); part.def = def.id;
      return {hint: [{doc, items: [part]}, {library: [def]}], derived: 2};
    }),
    step("a footprint edited in the library", () => {
      const def = lib.filter(d => d.footprint?.pads?.length).sort((a, b) => placed(b) - placed(a))[0], pad = def.footprint.pads[0];
      pad.x = (pad.x || 0) + 5;
      return {hint: {library: [def]}, derived: placed(def)};
    }),
    // A filtered copy of the list reads as removals (undo-store.js documentItems).
    step("the item list replaced", () => {
      doc.items = doc.items.filter(i => i !== pasted[4]);
      return {derived: 0, removed: 1};
    }),
    // The journal cannot place what came before a change to the document list (a gap): the store derives
    // the board again, and drops the rows of the items that went meanwhile.
    step("a document added", () => {
      project.documents.push({id: "added-" + ++n, kind: "schematic", name: "Added", items: []});
      doc.items.splice(doc.items.indexOf(pasted[3]), 1);
      return {derived: doc.items.length, rebuild: true, changes: 0, removed: 1};
    }),
    step("a rule (solder mask expansion)", () => {
      const book = WaffleRules.migrate(WaffleRules.stored(doc, project));
      book.list.find(rule => rule.type === "solderMask").expansion = .5;
      WaffleRules.store(doc, project, book);
      return {derived: doc.items.length, rebuild: true, changes: true};
    }),
    // A rule of the project changed in place: the project's version.
    step("a rule edited in place", () => {
      project.rules.list.find(rule => rule.type === "solderMask" && rule.expansion === .5).expansion = .3;
      return {hint: {fields: ["rules"]}, derived: doc.items.length, rebuild: true, changes: true};
    }),
    step("a label showing a project parameter", () => {
      const label = {id: "title-" + ++n, kind: "label", x: 5, y: 5, text: ".Title", size: 1, layer: "Silk"};
      doc.items.push(label);
      return {hint: {doc, items: [label]}, derived: 1};
    }),
    step("the project parameter it shows", () => {
      project.parameters = {Title: "A considerably longer title"};
      return {hint: {fields: ["parameters"]}, derived: doc.items.length, rebuild: true, changes: true};
    }),
    step("the board outline", () => {
      doc.outline = doc.outline.map(([x, y], k) => k === 1 ? [x + .01, y] : [x, y]);
      return {hint: {doc, fields: ["outline"]}, derived: doc.items.length, rebuild: true, changes: 0};
    })
  ];
}

function run({project, board: doc}, label) {
  U.reset(); U.touch(project); U.sync(project);
  const store = S.read(project, doc);
  assert.ok(store, label + ": the store reads the board");
  assert.equal(store.counts.rebuilds, 1, label + ": built once");
  equivalent(store, project, doc, label + ", after load");
  assert.equal(store.delta(store.revision - 1), null, label + ": the load is not logged (a follower starts from a snapshot)");
  // m follows every step; late takes one delta of the whole series at the end.
  let m = mirror(posted(store.snapshot())), snapshots = 1;
  const late = mirror(posted(store.snapshot()));
  const via = store.slot(doc.items.find(i => i.kind === "via").id), generation = store.columns.generation[via];
  for (const {name, edit, history, future} of script(project, doc)) {
    const before = U.mark(project), was = {...store.counts}, at = store.revision;
    const told = edit();
    if (!told.jump) U.checkpoint(history, future, before, name);
    U.record(project, told.hint);
    assert.equal(S.read(project, doc), store, label + ", " + name + ": the same store");
    equivalent(store, project, doc, label + ", " + name);
    assert.equal(store.counts.rebuilds - was.rebuilds, told.rebuild ? 1 : 0, label + ", " + name + ": rebuilds");
    assert.equal(store.counts.derived - was.derived, told.derived, label + ", " + name + ": rows derived");
    const c = since(store, at);
    if (told.removed) assert.equal(c.removed.length, told.removed, label + ", " + name + ": slots removed");
    if (!told.rebuild) assert.ok(c.added.length + c.changed.length <= told.derived, label + ", " + name + ": changed rows within those derived");
    if (told.changes !== undefined) assert.ok(told.changes ? c.changed.length > 0 : !c.changed.length && !c.added.length,
      label + ", " + name + ": a rebuild sends the rows it changed and no others");
    const d = store.delta(m.revision);
    if (d) follow(m, posted(d)); else { m = mirror(posted(store.snapshot())); snapshots++; }
    assert.deepEqual(m, mirror(posted(store.snapshot())), label + ", " + name + ": the mirror fed deltas equals a fresh snapshot");
    console.log("  " + label + ", " + name + ": " + (store.counts.derived - was.derived) + " rows derived, " + (c.added.length + c.changed.length + c.removed.length) + " in the delta");
  }
  assert.equal(snapshots, 1, label + ": every step was sent as a delta");
  follow(late, posted(store.delta(late.revision)));
  assert.deepEqual(late, m, label + ": one delta of the whole series brings a receiver to the same rows");
  assert.ok(store.current(via, generation), label + ": a via's slot handle holds through edits that keep the via");
  // An item removed and another placed: the new one takes the freed slot, and the old handle is stale.
  const gone = doc.items.find(i => i.kind === "via"), slot = store.slot(gone.id), held = store.columns.generation[slot];
  const placed = {...Waffle.clone(gone), id: "placed-via"};
  doc.items.splice(doc.items.indexOf(gone), 1, placed); U.record(project, {doc, items: [gone, placed]});
  S.read(project, doc);
  assert.equal(store.slot(placed.id), slot, label + ": a new item takes the freed slot");
  assert.ok(!store.current(slot, held), label + ": a removed item's slot handle is stale");
  // A project replaced (Open): the new board gets its own store, built once.
  const next = demo();
  U.reset(); U.touch(next.project); U.sync(next.project);
  const other = S.read(next.project, next.board);
  assert.ok(other && other !== store && other.counts.rebuilds === 1, label + ": a replaced project's board gets a new store");
  equivalent(other, next.project, next.board, label + ", project replaced");
  U.reset();
}

// One track edited many times, from its own points to a long run of them and back: the coordinate pool reclaims what
// the edits discard (values moved stay within those written, the pool within a few times the live
// values), and the log keeps a bounded tail (a revision before its floor answers null). A drag
// in progress reads nothing.
function churn() {
  const {project, board: doc} = demo();
  U.reset(); U.touch(project); U.sync(project);
  const store = S.read(project, doc), first = store.revision, track = doc.items.find(i => i.kind === "track");
  const base = track.points.map(p => p.slice()), [x, y] = base.at(-1), moved = store.counts.moved;
  const long = [...base, ...Array.from({length: 400}, (_, k) => [x + .01 * (k + 1), y + k % 2 * .01])];
  let written = 0;
  for (let k = 0; k < 1500; k++) {
    track.points = (k % 2 ? base : long).map(p => p.slice());
    U.record(project, {doc, items: [track]});
    S.read(project, doc);
    written += 2 * track.points.length;
  }
  equivalent(store, project, doc, "demo, churn");
  const C = store.columns;
  let live = 0;
  for (let slot = 0; slot < store.rows; slot++) live += C.length[slot];
  assert.ok(store.counts.moved - moved <= written + 2 * C.coords.length, "the pool moved no more than the edits wrote, plus its doublings");
  assert.ok(C.coords.length <= 4 * live + 2048, "the pool stays within a few times its live values (" + C.coords.length + " for " + live + ")");
  assert.equal(store.delta(first), null, "the log's floor moved past the first revision");
  assert.equal(since(store, store.revision - 1).changed.length, 1, "the last revision is still in the log");
  const host = globalThis.WaffleNavHost;
  globalThis.WaffleNavHost = {project: () => project, drag: () => ({before: {}})};
  try { assert.equal(S.read(project, doc), null, "a drag in progress reads nothing"); }
  finally { globalThis.WaffleNavHost = host; }
  U.reset();
}

// A read that throws (an owner failing for one item; a duplicate id found by a rebuild after the items
// before it): the store is as it was, at the same revision, and a receiver of it is unaffected. Once the
// cause is undone, the next read goes on from there and a receiver's delta brings it to a fresh snapshot.
// A write that throws drops the store instead.
function failed() {
  const {project, board: doc} = demo();
  U.reset(); U.touch(project); U.sync(project);
  const store = S.read(project, doc), history = [], future = [];
  const m = mirror(posted(store.snapshot()));
  // The store before a read that throws, and the same after it.
  let sent;
  const hold = () => { sent = posted(store.snapshot()); };
  const unchanged = what => {
    assert.deepEqual(posted(store.snapshot()), sent, what + ": the store is as it was");
    const d = posted(store.delta(sent.revision));
    assert.equal(d.added.length + d.changed.length + d.removed.length, 0, what + ": a delta since its revision is empty");
    for (const name in d.tables) assert.deepEqual(d.tables[name].values, [], what + ": no strings were interned");
  };
  const via = doc.items.find(i => i.kind === "via");
  // A paste of three vias, the second of which its owner fails on.
  const pasted = ["a", "b", "c"].map(id => ({...Waffle.clone(via), id: "pasted-" + id, x: via.x + 1, net: "PASTED-" + id}));
  const before = U.mark(project);
  doc.items.push(...pasted);
  U.checkpoint(history, future, before, "paste"); U.record(project, {doc, items: pasted});
  hold();
  globalThis.WafflePCBAppearance = {...PCB, boardLayer: item => { if (item === pasted[1]) throw Error("an owner failed"); return PCB.boardLayer(item); }};
  try { assert.throws(() => S.read(project, doc), /an owner failed/, "the owner's error reaches the reader"); }
  finally { globalThis.WafflePCBAppearance = PCB; }
  unchanged("after an owner failed");
  U.jump(history, future, U.mark(project), -1);
  assert.equal(S.read(project, doc), store, "the read after the undo keeps the store");
  equivalent(store, project, doc, "demo, after an owner failed and the paste was undone");
  // A duplicate id, met by a rebuild (a parameter edit) after it has derived the items before it.
  const twin = {...Waffle.clone(doc.items.at(-1))};
  doc.items.push(twin); via.x += .5;
  project.parameters = {...project.parameters, Revision: "B"};
  U.record(project, {fields: ["parameters"]});
  hold();
  assert.throws(() => S.read(project, doc), /duplicate authored item IDs/, "a duplicate id is refused");
  unchanged("after a rebuild met a duplicate id");
  doc.items.pop(); U.record(project, {doc, items: [twin, via]});
  S.read(project, doc);
  equivalent(store, project, doc, "demo, after the duplicate left");
  // More distinct kinds than the kind column holds: refused before anything is written.
  const many = Array.from({length: 256}, (_, k) => ({id: "kind-" + k, kind: "kind-" + k, x: 0, y: 0}));
  doc.items.push(...many); U.record(project, {doc, items: many});
  hold();
  assert.throws(() => S.read(project, doc), /Too many distinct values of kind/, "a 256th kind is refused");
  unchanged("after too many kinds");
  doc.items.length -= many.length; U.record(project, {doc, items: many});
  S.read(project, doc);
  const d = store.delta(m.revision);
  follow(m, posted(d));
  assert.deepEqual(m, mirror(posted(store.snapshot())), "a receiver of the store before the failures follows it to a fresh snapshot");
  // A write that throws: the log (2,048 values, 1,024 rows) cannot double partway through writing a paste
  // of 1,100 vias. The store is dropped, the next read builds a new one, and its receiver is told to take
  // a snapshot.
  const flood = Array.from({length: 1100}, (_, k) => ({...Waffle.clone(via), id: "flood-" + k, x: via.x + .01 * k}));
  doc.items.push(...flood); U.record(project, {doc, items: flood});
  starved(Uint32Array, 4096, () => assert.throws(() => S.read(project, doc), /allocation failed/, "the allocation's error reaches the reader"));
  const rebuilt = S.read(project, doc);
  assert.ok(rebuilt && rebuilt !== store && rebuilt.counts.rebuilds === 1, "after a write threw, the next read builds a new store");
  equivalent(rebuilt, project, doc, "demo, after a write threw");
  assert.equal(rebuilt.delta(m.revision), null, "a receiver of the dropped store is told to take a snapshot");
  U.reset();
}
// Runs fn while allocating a typed array of type T with n or more elements fails, as when memory runs out.
function starved(T, n, fn) {
  const real = globalThis[T.name];
  globalThis[T.name] = class extends real { constructor(...a) { if (a[0] >= n) throw RangeError("Array buffer allocation failed"); super(...a); } };
  try { return fn(); } finally { globalThis[T.name] = real; }
}

// Lengths beyond the Int32 nanometre range (2.147 m) are ones the model accepts: the store still builds,
// boxes clamp outwards, and a row whose points do not fit is marked beyond. A query within the range
// meets a clamped box exactly when it meets the true one.
function beyond() {
  const meets = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
  for (const [what, edit] of [
    ["a via pasted far away", doc => { const via = doc.items.find(i => i.kind === "via"); doc.items.push({...Waffle.clone(via), id: "far", x: 2147.4}, {...Waffle.clone(via), id: "farther", x: -5e4, y: 9e7}); }],
    ["a board imported in micrometres as millimetres", doc => { for (const i of doc.items) { if (Number.isFinite(i.x)) { i.x *= 1000; i.y *= 1000; } if (i.points) i.points = i.points.map(([x, y]) => [1000 * x, 1000 * y]); } }]
  ]) {
    const {project, board: doc} = demo();
    edit(doc);
    U.reset(); U.touch(project); U.sync(project);
    const store = S.read(project, doc);
    assert.ok(store, what + ": the store builds");
    equivalent(store, project, doc, what);
    const C = store.columns, bounds = WaffleGeometryReceipts.boardItemBounds(project, doc, new Map(project.library.map(d => [d.id, d])));
    let marked = 0, clamped = 0;
    for (const item of doc.items) {
      const k = store.slot(item.id), box = bounds(item);
      if (C.flags[k] & S.flags.beyond) { marked++; assert.equal(C.length[k], 0, what + ": a row beyond the range holds no points"); }
      if (!box) continue;
      const truth = [nm(box[0], Math.floor), nm(box[1], Math.floor), nm(box[2], Math.ceil), nm(box[3], Math.ceil)], held = Array.from(C.box.subarray(4 * k, 4 * k + 4));
      if (truth.some(v => Math.abs(v) > LIMIT)) clamped++;
      // Queries within the range: each corner and the middle of the box, clamped; the range's edges; and
      // a box a nanometre inside each edge of the range.
      const edge = LIMIT - 1, queries = [[-edge, -edge, edge, edge], [-edge, -edge, -edge, -edge], [edge, edge, edge, edge],
        [edge, -edge, edge, edge], [-edge, edge, edge, edge]];
      for (const v of [truth[0], truth[2]]) for (const w of [truth[1], truth[3]]) {
        const x = Math.max(1 - edge, Math.min(edge - 1, v)), y = Math.max(1 - edge, Math.min(edge - 1, w));
        queries.push([x, y, x, y], [x - 1, y - 1, x + 1, y + 1]);
      }
      for (const q of queries) assert.equal(meets(q, held), meets(q, truth), what + ": a query within the range meets " + item.id + " as its true box does");
    }
    assert.ok(marked && clamped, what + ": some rows are beyond the range (" + marked + ") and some boxes clamped (" + clamped + ")");
    console.log("  " + what + ": " + marked + " rows beyond the range, " + clamped + " boxes clamped");
  }
  U.reset();
}

// Revisions are counted across stores: a follower of one store asking another (a new project object
// through sync, a worker switching boards) is told to take a snapshot.
function identity() {
  const {project, board: doc} = demo();
  U.reset(); U.touch(project); U.sync(project);
  const first = S.read(project, doc), r = first.revision;
  const same = {...project, documents: project.documents, library: project.library};
  doc.items.find(i => i.kind === "via").x += 3;
  U.sync(same);
  const second = S.read(same, doc);
  assert.ok(second !== first && second.revision > r, "a new project object gets a new store, after every revision before it");
  assert.equal(second.delta(r), null, "the new store does not answer a follower of the old one");
  // Two boards read in turn: a revision one hands out falls between two of the other's.
  const other = demo(), board = {...Waffle.clone(other.board), id: "second-board"};
  other.project.documents.push(board);
  U.reset(); U.touch(other.project); U.sync(other.project);
  const third = S.read(other.project, other.board), fourth = S.read(other.project, board), edits = [];
  for (const [store, doc] of [[third, other.board], [fourth, board], [third, other.board]]) {
    const via = doc.items.find(i => i.kind === "via");
    via.x += 1; U.record(other.project, {doc, items: [via]});
    assert.equal(S.read(other.project, doc), store);
    edits.push(store.revision);
  }
  assert.ok(edits[0] < edits[1] && edits[1] < edits[2], "the two boards' revisions interleave");
  assert.equal(third.delta(edits[1]), null, "a board does not answer a revision of another one read between its own");
  for (const store of [first, second, fourth]) assert.equal(third.delta(store.revision), null, "a worker switching boards is told to take a snapshot");
  U.reset();
}

// Bytes held per item: the store, and what it is meant to replace (measured on the same board, each built
// through its owner's API). Heap after gc plus array buffers, which varies from run to run, so it is only
// printed; each copy is held until all are measured, so none is credited with another's collection. The
// undo shadow is printed too, but the store cannot replace it: its rows lose what an undo needs.
function used() { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; }
// The owners' own caches (lands, text) are warmed first by an extent pass, as online DRC makes one.
function measure({project, board: doc, defs}, label) {
  const n = doc.items.length, per = (a, b) => Math.round((b - a) / n), out = {}, held = [];
  let t = used(); U.reset(); U.touch(project); U.sync(project); out["undo shadow"] = per(t, used());
  const extent = WaffleGeometryReceipts.boardItemBounds(project, doc, defs);
  for (const item of doc.items) extent(item);
  t = used(); const store = S.read(project, doc); out["packed store"] = per(t, used());
  const C = store.columns, log = store.bytes - Object.values(C).reduce((sum, c) => sum + c.byteLength, 0);
  assert.ok(log > 0, label + ": the store's bytes count its log");
  const box = item => { const k = store.slot(item.id); return C.flags[k] & S.flags.box ? Array.from(C.box.subarray(4 * k, 4 * k + 4), v => v / 1e6) : null; };
  t = used(); held.push(WaffleSpatial.create(doc.items, box, 4)); out["spatial index"] = per(t, used());
  t = used(); held.push(WaffleResolvedGeometry.readEditor(project, doc)); out["resolved-geometry rows"] = per(t, used());
  t = used(); held.push(WaffleConnectivityLive.inspect(doc, defs, U, {project})); out["live connectivity"] = per(t, used());
  t = used(); held.push(structuredClone(project)); out["one worker mirror"] = per(t, used());
  console.log("  " + label + ": " + n + " items; bytes per item: " + Object.entries(out).map(([k, v]) => k + " " + v).join(", ") +
    "; the store's typed arrays " + Math.round(store.bytes / n) + " B per item, of which the log " + Math.round(log / n));
  assert.equal(store.count, n, label + ": one id per item");
  assert.ok(store.bytes < 256 * n, label + ": the store's typed arrays hold under 256 B per item");
  held.length = 0; U.reset();
  return out;
}

// One track grown to L points and shrunk to 3, for each L: whichever of growing, compacting and
// doubling the pool does, the rows equal the owners'.
function grown() {
  for (let L = 50; L <= 1200; L++) {
    const {project, board: doc} = demo();
    U.reset(); U.touch(project); U.sync(project);
    const store = S.read(project, doc), track = doc.items.find(i => i.kind === "track"), [x, y] = track.points[0];
    track.points = Array.from({length: L}, (_, k) => [x + .01 * k, y + k % 2 * .01]);
    U.record(project, {doc, items: [track]}); S.read(project, doc);
    track.points = [[x, y], [x + 1, y], [x + 1, y + 1]];
    U.record(project, {doc, items: [track]}); S.read(project, doc);
    equivalent(store, project, doc, "demo, a track grown to " + L + " points and shrunk");
  }
  U.reset();
}

// The store of a closed project is collected (the stores are keyed by document).
async function released() {
  const tick = () => new Promise(r => setImmediate(r));
  let {project, board} = demo();
  U.reset(); U.touch(project); U.sync(project);
  const held = new WeakRef(S.read(project, board));
  await tick(); gc();
  assert.ok(held.deref(), "the store lives while its project does");
  U.reset(); project = board = null;
  for (let k = 0; k < 4 && held.deref(); k++) { await tick(); gc(); }
  assert.equal(held.deref(), undefined, "the store of a closed project is collected");
}

require("../support/async-suite.cjs")(async () => {
  const boards = [["demo", demo]];
  if (!quick) for (const file of BOARDS) {
    const at = path.join(corpus, file);
    if (fs.existsSync(at)) boards.push([path.basename(file), () => load(at)]);
    else console.log("  skip " + file + ": not in " + corpus);
  }
  for (const [label, open] of boards) run(open(), label);
  churn();
  grown();
  failed();
  beyond();
  identity();
  for (const [label, open] of [["dense board", dense], ...boards.slice(1)]) {
    const bytes = measure(open(), label);
    // The copies the store can replace: the two workers (DRC, refill) each hold a mirror.
    console.log("    copies it can replace: " + (bytes["spatial index"] + bytes["resolved-geometry rows"] + bytes["live connectivity"] + 2 * bytes["one worker mirror"]) + " B per item");
  }
  await released();
  console.log("PASS the packed store equals its owners after every edit, costs what an edit changed, and is collected with its project");
});
