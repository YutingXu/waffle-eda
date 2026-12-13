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
const nm = (mm, round = Math.round) => round(mm * 1e6) + 0;
function expected(project, doc) {
  const bounds = WaffleGeometryReceipts.boardItemBounds(project, doc, new Map(project.library.map(d => [d.id, d])));
  return doc.items.map(item => {
    const box = bounds(item), path = Array.isArray(item.points);
    const points = path ? WaffleGeometryCurves.pathPoints(item, .001) : Number.isFinite(item.x) ? [[item.x, item.y]] : [];
    return {id: item.id, kind: item.kind, layer: PCB.boardLayer(item), net: typeof item.net === "string" ? item.net : "",
      flags: (box ? S.flags.box : 0) | (item.keepout ? S.flags.keepout : 0) | (item.cutout ? S.flags.cutout : 0),
      box: box ? [nm(box[0], Math.floor), nm(box[1], Math.floor), nm(box[2], Math.ceil), nm(box[3], Math.ceil)] : [0, 0, 0, 0],
      xy: points.flatMap(([x, y]) => [nm(x), nm(y)]),
      width: path ? nm(PCB.boardStrokeWidth(item) ?? 0) : 0, drill: item.drill > 0 ? nm(item.drill) : 0};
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
// As postMessage delivers it: the buffers are transferred, and the store goes on with its own.
const posted = ({message, transfer}) => structuredClone(message, {transfer});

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
  assert.equal(store.changesSince(store.revision - 1), null, label + ": the load is not logged (a follower starts from a snapshot)");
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
    const c = store.changesSince(at);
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
  assert.equal(store.changesSince(first), null, "the log's floor moved past the first revision");
  assert.equal(store.changesSince(store.revision - 1).changed.length, 1, "the last revision is still in the log");
  const host = globalThis.WaffleNavHost;
  globalThis.WaffleNavHost = {project: () => project, drag: () => ({before: {}})};
  try { assert.equal(S.read(project, doc), null, "a drag in progress reads nothing"); }
  finally { globalThis.WaffleNavHost = host; }
  U.reset();
}

// An owner that throws partway through a read: nothing of that read shows. The store is discarded (it
// answers null), the next read builds a new one, and a receiver of the old one starts again from it.
function discarded() {
  const {project, board: doc} = demo();
  U.reset(); U.touch(project); U.sync(project);
  const store = S.read(project, doc), at = store.revision;
  const [first, bad] = doc.items.filter(i => i.kind === "via");
  first.x += .1; bad.x += .1;
  U.record(project, {doc, items: [first, bad]});
  globalThis.WafflePCBAppearance = {...PCB, boardLayer: item => { if (item === bad) throw Error("an owner failed"); return PCB.boardLayer(item); }};
  try { assert.throws(() => S.read(project, doc), /an owner failed/, "the owner's error reaches the reader"); }
  finally { globalThis.WafflePCBAppearance = PCB; }
  assert.equal(store.revision, at, "the failed read made no revision");
  for (const [name, answer] of [["changesSince", store.changesSince(at)], ["delta", store.delta(at)], ["snapshot", store.snapshot()]])
    assert.equal(answer, null, "a discarded store answers null to " + name);
  const next = S.read(project, doc);
  assert.ok(next && next !== store && next.revision > at, "the next read builds a new store after the old one's revisions");
  equivalent(next, project, doc, "demo, after a failed read");
  U.reset();
}

// Bytes held per item: the store, and what it is meant to replace (measured on the same board, each built
// through its owner's API). Heap after gc plus array buffers; each copy is held until all are measured, so
// none is credited with another's collection.
function used() { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; }
// The owners' own caches (lands, text) are warmed first by an extent pass, as online DRC makes one.
function measure({project, board: doc, defs}, label) {
  const n = doc.items.length, per = (a, b) => Math.round((b - a) / n), out = {}, held = [];
  let t = used(); U.reset(); U.touch(project); U.sync(project); out["undo shadow"] = per(t, used());
  const extent = WaffleGeometryReceipts.boardItemBounds(project, doc, defs);
  for (const item of doc.items) extent(item);
  t = used(); const store = S.read(project, doc); out["packed store"] = per(t, used());
  const C = store.columns, buffers = Object.values(C).reduce((sum, c) => sum + c.byteLength, 0);
  const box = item => { const k = store.slot(item.id); return C.flags[k] & S.flags.box ? Array.from(C.box.subarray(4 * k, 4 * k + 4), v => v / 1e6) : null; };
  t = used(); held.push(WaffleSpatial.create(doc.items, box, 4)); out["spatial index"] = per(t, used());
  t = used(); held.push(WaffleResolvedGeometry.readEditor(project, doc)); out["resolved-geometry rows"] = per(t, used());
  t = used(); held.push(WaffleConnectivityLive.inspect(doc, defs, U, {project})); out["live connectivity"] = per(t, used());
  t = used(); held.push(structuredClone(project)); out["one worker mirror"] = per(t, used());
  console.log("  " + label + ": " + n + " items; bytes per item: " + Object.entries(out).map(([k, v]) => k + " " + v).join(", ") +
    "; the store's typed arrays " + Math.round(buffers / n) + " B per item");
  held.length = 0; U.reset();
  return out;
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

(async () => {
  const boards = [["demo", demo]];
  if (!quick) for (const file of BOARDS) {
    const at = path.join(corpus, file);
    if (fs.existsSync(at)) boards.push([path.basename(file), () => load(at)]);
    else console.log("  skip " + file + ": not in " + corpus);
  }
  for (const [label, open] of boards) run(open(), label);
  churn();
  discarded();
  for (const [label, open] of [["dense board", dense], ...boards.slice(1)]) {
    const bytes = measure(open(), label);
    // The copies the store is to replace: the two workers (DRC, refill) each hold a mirror.
    const copies = bytes["undo shadow"] + bytes["spatial index"] + bytes["resolved-geometry rows"] + bytes["live connectivity"] + 2 * bytes["one worker mirror"];
    assert.ok(bytes["packed store"] < 256, label + ": the store holds under 256 B per item");
    assert.ok(10 * bytes["packed store"] < copies, label + ": the store holds under a tenth of the copies it is to replace (" + copies + " B per item)");
  }
  await released();
  console.log("PASS the packed store equals its owners after every edit, costs what an edit changed, and is collected with its project");
})().catch(error => { console.error(error); process.exit(1); });
