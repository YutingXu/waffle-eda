"use strict";
// Randomised convergence of the live-session CRDT (app/packages/collab-ui/collab-crdt.js) along the paths the
// session uses, which tests/project/collab-crdt.cjs (three replicas, full diff(next) commits on
// replica projections) leaves out:
//   * each replica edits an editor project in place, which incoming edits patch (preparePatch), as
//     collab-presence.js does;
//   * in-place item edits commit with scoped `updates` ({doc, before, after}, the shape
//     WaffleJournal.itemEdits returns), structural edits with the full diff, mixed at random; the
//     first replica publishes everything from the real Undo journal (itemEdits {updates, structure}),
//     so scoped structural commits, the incremental view and its verification are exercised;
//   * definitions placed, used and deleted; block pastes and deletes, personal undo and redo, random delivery order and duplicates;
//   * replicas drop off (their messages are lost) and catch up on return from a peer with since(vv),
//     or snapshot + merge when the log was trimmed (trim() runs at random, as the heartbeat does).
// Afterwards every replica holds the same project, each editor project equals its replica's, and
// Waffle.validate accepts it. Each window also has a board history of its own: the fields that parking a design with an
// unsaved image and missing one of its files add to a project. It is not the design. No window sends it, and it stays
// as it was whatever peers send, older ones included. A comparison and a review of two such windows find nothing. A
// proposal between them holds the revisions, nothing else of the window and only what its check accepts, and none is
// built while a revision in it needs unsaved bytes. A project field that no list names (LATER_FIELD) is design: it is
// shared, compared and proposed.
// Seeded and reproducible:
//   node tests/project/collab-convergence.cjs                       # the fixed seeds below
//   node tests/project/collab-convergence.cjs --seeds 1-200 --steps 400 --replicas 4
//   node tests/project/collab-convergence.cjs --seeds 17 --verbose  # one seed, with a trace
//   node tests/project/collab-convergence.cjs --mode crdt|session   # one of the two (default both)
// Two catch-up modes. "crdt": the CRDT's own (any replica may send a snapshot). "session": the
// session's rules (collab-presence.js): r0 is the host; only the host sends others' edits or a
// snapshot; a guest sends only its own edits (since(vv, itself)) and trims its log with keep = what
// the host last confirmed (its heartbeat, at random), so it never drops an edit the host lacks. The
// host also drops off, and guests then catch up on each other's own edits. Session mode also checks
// that no edit is ever lost: when a guest catches the host up, its own edits are always still in its
// log, and at the end the host holds every edit every guest made.
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/format2/format-2-codec.js");
require("../../app/kernel/transactions/undo-store.js");
require("../../app/packages/collab-ui/collab-crdt.js");
for (const name of ["source-file", "format-2-units", "format-2-values", "format-2-model", "revision-store", "proposal", "sch-objects", "diff", "revision-review"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const A = globalThis.Waffle, C = globalThis.WaffleCollabCRDT, U = globalThis.WaffleUndoStore, Jn = globalThis.WaffleJournal;
const RV = globalThis.WaffleRevisionStore, P = globalThis.WaffleProposal, LATER_FIELD = "laterDesignField";

const argv = process.argv.slice(2), arg = (name, d) => { const i = argv.indexOf("--" + name); return i >= 0 ? argv[i + 1] : d; };
const seedSpec = arg("seeds", process.env.CONVERGENCE_SEEDS || "3,8,11,13,29,58,112,404,1009");
const seeds = seedSpec.split(",").flatMap(s => { const [a, b] = s.split("-").map(Number); return b ? Array.from({length: b - a + 1}, (_, i) => a + i) : [a]; });
const STEPS = +arg("steps", 420), REPLICAS = Math.min(8, Math.max(2, +arg("replicas", 4))), verbose = argv.includes("--verbose");
const MODES = arg("mode", "crdt,session").split(",").filter(m => m === "crdt" || m === "session");

function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }
let rand = Math.random;
const pick = list => list[Math.floor(rand() * list.length)];
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const shuffle = list => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const clone = v => JSON.parse(JSON.stringify(v));
let uid = 0; const nid = p => p + "-" + (++uid);

// The fixture of tests/project/collab-crdt.cjs, with more objects to edit.
function fixture() {
  const def = {id: "def-r", name: "Resistor", prefix: "R",
    symbol: {shapes: [{kind: "path", points: [[-2, 0], [2, 0]]}], pins: [{x: -3, y: 0, number: "1"}, {x: 3, y: 0, number: "2"}]},
    footprint: {shapes: [], pads: [{x: -1, y: 0, w: .8, h: .9, number: "1"}, {x: 1, y: 0, w: .8, h: .9, number: "2"}]}};
  const p = A.project("Convergence", [def]);
  const [sch, pcb] = p.documents;
  sch.id = "doc-sch"; pcb.id = "doc-pcb";
  for (let i = 0; i < 10; i++) {
    sch.items.push({id: "w" + i, kind: "wire", points: [[i * 5, 0], [i * 5 + 4, 0], [i * 5 + 4, 3]]});
    pcb.items.push({id: "t" + i, kind: "track", points: [[i, 0], [i + 3, 0], [i + 3, 2]], width: .25, layer: "Top", net: "N" + i});
    pcb.items.push({id: "v" + i, kind: "via", x: i, y: 5, diameter: .6});
  }
  for (let i = 0; i < 3; i++) {
    sch.items.push({id: "p" + i, kind: "part", def: "def-r", ref: "R" + (i + 1), value: "10k", x: 10 + 8 * i, y: 10, angle: 0});
    pcb.items.push({id: "pb" + i, kind: "part", def: "def-r", ref: "R" + (i + 1), value: "10k", x: 5 + 4 * i, y: 8, angle: 0});
  }
  pcb.items.push({id: "poly", kind: "polygon", points: [[0, 0], [10, 0], [10, 10], [0, 10]], layer: "Top", net: "GND"});
  p[LATER_FIELD] = {n: 0};
  RV.start(p);
  RV.freeze(p);
  RV.newFrom(p);
  A.validate(p);
  return p;
}
// What a window adds to the project it opened: a parked draft with an image no save has written, and the note that a file
// it needs is missing.
function historyOf(base, name) {
  const p = clone(base), parked = clone(base);
  parked.documents[0].items.push({id: "image", kind: "image", x: 0, y: 0, w: 1, h: 1, src: "data:image/png;base64," + Buffer.from("Image of " + name).toString("base64")});
  const entry = RV.keepDraft(p, WaffleFormat2Model.revisionFiles(parked), {record: {id: "parked", letter: "K"}});
  RV.checkSnapshots(p, p.revisionStore, {packsOf: {}, missingAssets: new Set(WaffleFormat2Model.revisionAssetPaths([entry]))});
  return Object.fromEntries(Object.entries(p).filter(([k]) => k !== "revision" && C.canon(p[k]) !== C.canon(base[k])));
}
// The fields come from those operations, not from the product's list, so a field the list misses fails here.
const HISTORY = Object.keys(historyOf(fixture(), "any")), PROPOSED = ["revisions", "revisionStore"];
assert.ok(PROPOSED.every(k => HISTORY.includes(k)) && HISTORY.length > PROPOSED.length, "a window has a history of its own");
const design = p => Object.fromEntries(Object.entries(p).filter(([k]) => !HISTORY.includes(k)));
// A snapshot as an older Waffle would send it, with its own history in the shared state.
const older = snap => { const s = clone(snap); for (const k of HISTORY) s.meta.push([k, {v: {from: "older"}, ts: {c: 0, r: "~"}}]); return s; };

// ---- edits on an editor project ------------------------------------------------------------------
// In place on one item: returns {doc, item} so the caller can build scoped updates (before/after).
function itemEdit(p) {
  const docs = p.documents.filter(d => (d.kind === "pcb" || d.kind === "schematic") && d.items.length);
  if (!docs.length) return null;
  const d = pick(docs), it = pick(d.items), r = rand();
  if (Array.isArray(it.points)) {
    const min = it.kind === "polygon" ? 3 : 2;
    if (r < .3) { const k = int(0, it.points.length - 1); it.points[k] = [it.points[k][0] + .5, it.points[k][1] - .5]; return {d, it, kind: "move-vertex"}; }
    if (r < .5) { it.points.splice(int(1, it.points.length - 1), 0, [int(0, 50), int(0, 50)]); return {d, it, kind: "insert-vertex"}; }
    if (r < .65 && it.points.length > min) { it.points.splice(int(0, it.points.length - 1), 1); return {d, it, kind: "delete-vertex"}; }
    if (r < .8) { it.points = it.points.map(([x, y]) => [x + 1, y]); return {d, it, kind: "move-path"}; }
    if (it.kind === "track") { if (it.net && rand() < .5) delete it.net; else it.net = pick(["GND", "VCC", "N1"]); return {d, it, kind: "field"}; }
    return null;
  }
  if (it.kind === "part" && r < .4) { it.value = pick(["1k", "4k7", "10k", "100k"]); return {d, it, kind: "property"}; }
  if (it.kind === "via" && r < .3) { it.diameter = pick([.5, .6, .7]); return {d, it, kind: "property"}; }
  it.x += int(-2, 2); it.y += 1; return {d, it, kind: "move"};
}
// The definitions the parts and the variants' alternates name, and the originals of the mirrored copies.
const usedDefinitions = p => new Set([...p.library.map(d => d.mirrorOf), ...p.documents.flatMap(d => d.items.map(i => i.def)), ...(p.variants || []).flatMap(v => Object.values(v.parts).map(x => x.alternate?.def))].filter(Boolean));
// A definition, perhaps a mirrored copy, comes with its first part, is used again or as an alternate, or is
// deleted where this window shows no use of it: another window may have placed a part of it since.
function libraryEdit(p) {
  const used = usedDefinitions(p), unused = p.library.slice(1).filter(d => !used.has(d.id)), r = rand();
  if (r < .4 && unused.length) { p.library.splice(p.library.indexOf(pick(unused)), 1); return "delete-definition"; }
  if (r < .6) { p.library.push({...clone(p.library[0]), id: nid("def"), ...(rand() < .4 && {mirrorOf: p.library.at(-1).id})}); if (rand() < .5) return "add-definition"; }
  const def = p.library.at(-int(1, Math.min(3, p.library.length))).id;
  if (r < .75) { p.variants = [{id: "lite", name: "Lite", parts: rand() < .3 ? {} : {p0: {alternate: {def}}}}]; return "alternate"; }
  pick(p.documents).items.push({id: nid("p"), kind: "part", def, ref: "R" + uid, value: "", x: int(0, 40), y: 1, angle: 0});
  return "place";
}
function structuralEdit(p) {
  if (rand() < .2) return libraryEdit(p);
  const docs = p.documents.filter(d => d.kind === "pcb" || d.kind === "schematic");
  const d = pick(docs), items = d.items, r = rand();
  if (r < .25) {
    const kind = d.kind === "pcb" ? "track" : "wire", pts = [];
    for (let k = 0, n = int(2, 4); k < n; k++) pts.push([int(0, 40), int(0, 40) + k]);
    items.splice(int(0, items.length), 0, {id: nid("n"), kind, points: pts, ...(kind === "track" ? {width: .2, layer: "Top"} : {})});
    return "add";
  }
  if (r < .4 && items.length > 2) { items.splice(int(0, items.length - 1), 1); return "delete"; }
  if (r < .52) {   // a pasted block
    const n = rand() < .4 ? int(200, 500) : int(5, 60), at = int(0, items.length);   // large ones push the log past LIMITS.log
    const block = Array.from({length: n}, (_, k) => d.kind === "pcb" ? {id: nid("pv"), kind: "via", x: k, y: int(0, 30), diameter: .5}
      : {id: nid("pw"), kind: "wire", points: [[k, 0], [k, 2]]});
    items.splice(at, 0, ...block);
    return "paste";
  }
  if (r < .62 && items.length > 12) { const n = int(3, Math.min(rand() < .3 ? 400 : 40, items.length - 4)); items.splice(int(0, items.length - n), n); return "delete-block"; }
  if (r < .72 && items.length > 1) { const [it] = items.splice(int(0, items.length - 1), 1); items.splice(rand() < .5 ? 0 : items.length, 0, it); return "reorder"; }
  if (r < .8) { d.name = pick(["Board", "Main", "Rev B", "Power"]) + " " + int(1, 9); return "rename"; }
  if (r < .83) { p.name = "Project " + int(1, 99); return "meta"; }
  if (r < .86) { p[LATER_FIELD] = {n: int(1, 99)}; return "later-field"; }
  if (r < .92) { p.documents.splice(int(0, p.documents.length), 0, {id: nid("doc"), kind: "schematic", name: "Sheet " + int(1, 9), grid: 1.27, items: [{id: nid("w"), kind: "wire", points: [[0, 0], [1, 1]]}], outline: [], notes: []}); return "add-doc"; }
  const extra = p.documents.filter(x => x.id !== "doc-sch" && x.id !== "doc-pcb");
  if (extra.length) { p.documents.splice(p.documents.indexOf(pick(extra)), 1); return "delete-doc"; }
  return "none";
}

// The first place two projects differ (lists of objects with ids are compared by id): for messages.
function firstDifference(a, b, at = "") {
  if (C.canon(a) === C.canon(b)) return null;
  if (Array.isArray(a) && Array.isArray(b) && [...a, ...b].every(o => o && typeof o === "object" && "id" in o)) {
    const ids = x => x.map(o => o.id).join(",");
    if (ids(a) !== ids(b)) {
      const only = (x, y) => x.filter(o => !y.some(p => p.id === o.id)).map(o => o.id);
      return at + ": ids differ (editor only " + JSON.stringify(only(a, b)) + ", replica only " + JSON.stringify(only(b, a)) + (only(a, b).length || only(b, a).length ? "" : ", order") + ")";
    }
    for (let i = 0; i < a.length; i++) { const d = firstDifference(a[i], b[i], at + "[" + a[i].id + "]"); if (d) return d; }
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const d = firstDifference(a[k], b[k], at + "." + k); if (d) return d; }
  }
  return at + ": editor " + JSON.stringify(a)?.slice(0, 120) + " / replica " + JSON.stringify(b)?.slice(0, 120);
}
// Two windows with one design and each its own history.
function ownHistories(a, b) {
  const later = {...b, [LATER_FIELD]: {n: -1}};
  for (const [what, changes] of [["comparison", (x, y) => WaffleDiff.compare(x, y, {validate: false, geometry: false}).changes], ["review", (x, y) => WaffleRevisionReview.compare(x, y).rows]]) {
    assert.equal(changes(a, b).length, 0, "a " + what + " does not call a window's history design");
    assert.equal(changes(a, later).length, 1, "a " + what + " shows a design field");
  }
  // The parked draft is new to the first project and parked again in the second. Showing its image in the design is not
  // enough: a review can leave that out.
  const draft = b.revisions.at(-1), shown = {...later, documents: RV.designOf({...b, revisionsUnavailable: undefined}, draft.id).documents};
  for (const before of [{...a, revisions: a.revisions.filter(r => r.id !== draft.id)}, a]) {
    for (const after of [later, shown]) assert.throws(() => P.build(before, after, {allowV1: false}), /not saved yet/, "a proposal cannot carry a revision's unsaved bytes");
    const {proposal} = P.build(before, {...later, revisionAssets: undefined}, {allowV1: false});
    assert.deepEqual(new Set(proposal.ops.map(o => o.path[0])), new Set([LATER_FIELD, ...PROPOSED]), "a proposal holds the design and the revisions");
    P.inspect(proposal, before);
    for (const k of HISTORY) if (!PROPOSED.includes(k))
      assert.throws(() => P.inspect({...proposal, ops: [{op: "set", target: "project", path: [k], before: before[k], after: b[k]}]}, before), /protected field/, "a proposal cannot set " + k);
  }
}
function run(seed, mode = "crdt") {
  rand = rng(seed); uid = 0;
  const session = mode === "session";
  const base = fixture(), names = Array.from({length: REPLICAS}, (_, i) => "r" + i);
  const windowOf = name => { const own = historyOf(base, name); return {name, own, work: {...clone(base), ...own}}; };
  const R = names.map(windowOf).map(x => ({...x, r: C.create({replica: x.name, project: x.work}), online: true, inbox: [], away: 0, acked: 0}));
  const H = R[0];   // session mode: the host
  const counts = {}, trace = [], all = [];
  const note = (k) => { counts[k] = (counts[k] || 0) + 1; };
  // The first replica publishes as the session does: from the Undo journal (WaffleJournal.itemEdits),
  // in-place and structural edits scoped ({updates, structure}), the rest with the full diff, and
  // every patch it receives recorded in the journal before the next range (rememberCursor). In
  // session mode, on odd seeds that replica is a guest: its journal-published pastes, deletes and
  // undo made while away must survive its trims (keep) and reach the host.
  const J = session && seed % 2 ? R[1] : R[0];
  U.reset(); U.mark(J.work); J.cursor = Jn.itemEdits(J.work).cursor;
  const remember = x => { if (x === J) { Jn.record(J.work); J.cursor = Jn.itemEdits(J.work, null, true).cursor; } };
  const journalCommit = x => {
    Jn.record(x.work);
    const range = Jn.itemEdits(x.work, x.cursor, true);
    const b = x.r.commit(x.work, {updates: range.updates, structure: range.structure});
    note(range.structure?.length ? "journal-structural" : range.updates ? "journal-in-place" : "journal-full");
    if (b?.related?.length) x.r.patch(x.work, b.related);
    remember(x);
    return b;
  };
  const patch = (x, touched) => { if (touched && (touched.size ?? touched.length)) { x.r.patch(x.work, touched); remember(x); } };
  const expectSame = (x, what) => {
    for (const k of HISTORY) assert.ok(x.work[k] === x.own[k], what + " leaves " + x.name + "'s own " + k + " as it was (seed " + seed + ")");
    const a = C.canon(design(x.work)), b = C.canon(x.r.project());
    if (a !== b) assert.fail(what + " leaves " + x.name + "'s editor project equal to its replica (seed " + seed + "): " + firstDifference(JSON.parse(a), JSON.parse(b)));
  };
  const send = (from, b) => {
    assert.ok(!b.ops.some(op => HISTORY.includes(op.k)), from.name + " sends nothing of its own history (seed " + seed + ")");
    all.push(b);
    for (const y of R) if (y !== from) {
      if (!y.online || !from.online) { note("lost"); continue; }   // the transport drops it; catch-up repairs it later
      y.inbox.push(b); if (rand() < .05) { y.inbox.push(clone(b)); note("duplicate"); }
    }
  };
  // Catch-up between two replicas, both ways: ops from since(vv), else a snapshot merge.
  function sync(x, y) {
    if (session) { sessionSync(x, y); return; }
    for (const [a, b] of [[x, y], [y, x]]) {
      const ops = b.r.since(a.r.vv());
      if (ops === null) { const res = a.r.merge(older(b.r.snapshot())); patch(a, res.touched); note("snapshot-merge"); }
      else if (ops.length) { const res = a.r.receive({ops: clone(ops)}); patch(a, res.touched); note("since"); }
    }
  }
  // The session's catch-up (collab-presence.js hello): the host sends what the other lacks (its log
  // or a snapshot) and says what it holds; a guest sends only its own edits past what the other holds.
  function sessionSync(x, y) {
    for (const [a, b] of [[x, y], [y, x]]) {   // a catches up from b
      if (b === H) {
        const ops = H.r.since(a.r.vv());
        if (ops === null) { patch(a, a.r.merge(older(H.r.snapshot())).touched); note("snapshot-merge"); }
        else if (ops.length) { patch(a, a.r.receive({ops: clone(ops)}).touched); note("since"); }
        a.acked = Math.max(a.acked, H.r.vv()[a.name] || 0);   // the host's hello carries its vv
        continue;
      }
      const ops = b.r.since({[b.name]: a.r.vv()[b.name] || 0}, b.name);
      if (ops === null) {
        // Only a guest may lack edits its peer already dropped (the host holds them, and sends them).
        if (a === H) assert.fail(b.name + " no longer holds its own edits that the host lacks (seed " + seed + "): an edit was lost");
        note("own-gap"); continue;
      }
      if (ops.length) { patch(a, a.r.receive({from: b.name, ops: clone(ops)}, {author: b.name}).touched); note("own-catch-up"); }
    }
  }
  const trimOf = x => session && x !== H ? x.r.trim(x.acked) : x.r.trim();
  for (let step = 0; step < STEPS; step++) {
    const x = pick(R), roll = rand();
    // Connectivity: drop off for a while, return and catch up from a peer.
    if (roll < .04 && x.online && R.filter(y => y.online).length > 1) { x.online = false; x.away = int(5, 40); x.inbox.length = 0; note("drop"); trace.push(step + " " + x.name + " drops"); continue; }
    if (!x.online && --x.away <= 0) {
      x.online = true;
      // Session: a returning host hears from every guest; a guest catches up with the host when it
      // is here, else with another guest (each sending its own edits).
      const others = R.filter(y => y !== x && y.online);
      const peers = !session ? [pick(others)].filter(Boolean) : x === H ? others : H.online ? [H] : [pick(others)].filter(Boolean);
      for (const peer of peers) sync(x, peer);
      note("return"); trace.push(step + " " + x.name + " returns, syncs with " + (peers.map(p => p.name).join(",") || "nobody"));
      expectSame(x, "catch-up");
      continue;
    }
    if (roll < .07) {
      // Session: the host's heartbeat tells the guests online with it what it holds of their edits.
      if (session && H.online && rand() < .5) { for (const g of R) if (g !== H && g.online) g.acked = Math.max(g.acked, H.r.vv()[g.name] || 0); note("ack"); }
      if (trimOf(x)) note("trim");
      continue;
    }
    let b = null, kind;
    const u = rand();
    if (u < .1 && x.r.canUndo()) { kind = "undo"; b = x.r.undo(); if (b) { x.r.patch(x.work, x.r.touches(b)); remember(x); } }   // as Live.undo: patchHost(S, S.r.touches(b)), even when empty
    else if (u < .15 && x.r.canRedo()) { kind = "redo"; b = x.r.redo(); if (b) { x.r.patch(x.work, x.r.touches(b)); remember(x); } }   // as Live.undo: patchHost(S, S.r.touches(b)), even when empty
    else if (u < .6) {
      const before = clone(x.work), e = itemEdit(x.work);
      if (!e) continue;
      kind = e.kind;
      A.validate(clone(x.work));
      const was = before.documents.find(d => d.id === e.d.id).items.find(i => i.id === e.it.id);
      if (x === J) b = journalCommit(x);
      else {
        b = x.r.commit(x.work, {updates: [{doc: e.d.id, before: was, after: clone(e.it)}]});
        if (b?.related?.length) patch(x, b.related);
      }
    } else {
      kind = structuralEdit(x.work);
      A.validate(clone(x.work));
      if (x === J) b = journalCommit(x);
      else {
        b = x.r.commit(x.work);
        if (b?.related?.length) patch(x, b.related);
      }
    }
    note(kind);
    if (b) { expectSame(x, kind); send(x, b); trace.push(step + " " + x.name + " " + kind + " " + b.ops.length + " ops"); }
    // Deliver a random part of every online inbox, in random order.
    for (const y of R) if (y.online && y.inbox.length && rand() < .45) {
      for (const m of shuffle(y.inbox).slice(0, int(1, y.inbox.length))) {
        y.inbox.splice(y.inbox.indexOf(m), 1);
        const res = y.r.receive(clone(m), {author: m.from});
        patch(y, res.touched);
      }
    }
  }
  // Everyone returns; deliver what is queued, then catch up pairwise until the vectors agree.
  for (const x of R) x.online = true;
  for (const y of R) { for (const m of shuffle(y.inbox)) patch(y, y.r.receive(clone(m), {author: m.from}).touched); y.inbox.length = 0; }
  if (session) for (let round = 0; round < 3; round++) for (const g of R) { if (g !== H) sync(H, g); }
  else for (let round = 0; round < 3; round++) for (const x of R) for (const y of R) if (x !== y) sync(x, y);
  const results = R.map(x => C.canon(x.r.project()));
  try {
    // No edit lost: the host holds every edit every guest made.
    if (session) for (const g of R) if (g !== H) assert.equal(H.r.vv()[g.name] || 0, g.r.ownSeq(), "the host holds all of " + g.name + "'s edits (seed " + seed + ")");
    for (let i = 1; i < R.length; i++) assert.equal(results[i], results[0], R[i].name + " and " + R[0].name + " converge (" + mode + ", seed " + seed + ")");
    const {clock} = R[0].r.snapshot(), batch = {from: "older", ops: HISTORY.map((k, i) => ({t: "meta", k, v: {from: "older"}, ts: {c: clock + 1 + i, r: "older"}, n: i + 1}))};
    const late = windowOf("late");
    late.r = C.create({replica: "late", snapshot: older(R[0].r.snapshot())});
    late.r.patch(late.work, null);
    for (const x of [...R, late]) { x.r.patch(x.work, x.r.receive(clone(batch), {author: "older"}).touched); expectSame(x, "the end"); }
    ownHistories(R[0].work, late.work);
    const last = JSON.parse(results[0]), library = new Set(last.library.map(d => d.id));
    A.validate(last);
    assert.deepEqual([...usedDefinitions(last)].filter(id => !library.has(id)), [], "every definition in use is there (seed " + seed + ")");
    // Every operation delivered once more, in a new order, to a fresh replica: the same project.
    const fresh = C.create({replica: "fresh", project: base});
    for (const b of shuffle(all)) fresh.receive(clone(b));
    assert.equal(C.canon(fresh.project()), results[0], "a fresh replica given every batch in another order converges (seed " + seed + ")");
  } catch (e) {
    if (verbose) console.error(trace.slice(-60).join("\n"));
    e.message += "\n  reproduce: node tests/project/collab-convergence.cjs --mode " + mode + " --seeds " + seed + " --steps " + STEPS + " --replicas " + REPLICAS + " --verbose";
    throw e;
  }
  return {counts, ops: all.reduce((n, b) => n + b.ops.length, 0), items: JSON.parse(results[0]).documents.reduce((n, d) => n + d.items.length, 0)};
}

const failures = [], summary = [];
for (const mode of MODES) {
  const totals = {};
  let ops = 0;
  for (const seed of seeds) {
    try {
      const r = run(seed, mode);
      ops += r.ops;
      for (const [k, v] of Object.entries(r.counts)) totals[k] = (totals[k] || 0) + v;
      if (verbose) console.log(mode, "seed", seed, JSON.stringify(r));
    } catch (e) { failures.push({mode, seed, message: e.message.split("\n").slice(0, 2).join(" ").slice(0, 400)}); if (seeds.length === 1 && MODES.length === 1) throw e; }
  }
  assert.ok(failures.length || totals.paste && totals["delete-definition"] && totals["later-field"] && totals["snapshot-merge"] !== undefined || seeds.length < 3, "the run covered pastes, project fields and catch-ups");
  if (mode === "session") assert.ok(failures.length || totals["own-catch-up"] && totals.ack || seeds.length < 3, "the run covered guests catching the host up");
  summary.push(mode + ": " + ops + " operations; " + Object.entries(totals).sort().map(([k, v]) => k + " " + v).join(", "));
}
if (failures.length) {
  console.error("collab-convergence: " + failures.length + " of " + seeds.length * MODES.length + " runs failed:\n" + failures.map(f => "  " + f.mode + " seed " + f.seed + ": " + f.message).join("\n"));
  process.exit(1);
}
console.log("collab-convergence: ok (" + seeds.length + " seeds, " + REPLICAS + " replicas, " + STEPS + " steps; " + summary.join(" | ") + ")");
