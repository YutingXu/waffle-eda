"use strict";
// Randomised convergence of collab-crdt.js along the session's scoped/journal/patch/drop/catch-up paths.
const assert = require("node:assert/strict"); const {clone, loadApp, rngTools, parseSeeds, collabFixture} = require("../support/project-test.cjs");
loadApp("model", "@revisions", "undo-store", "collab-crdt", "proposal", "sch-objects", "diff", "revision-review");
const A = Waffle, C = WaffleCollabCRDT, U = WaffleUndoStore, Jn = WaffleJournal, RV = WaffleRevisionStore, P = WaffleProposal, LATER_FIELD = "laterDesignField";
const argv = process.argv.slice(2), arg = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 ? argv[i + 1] : d; };
const seeds = parseSeeds(arg("seeds", process.env.CONVERGENCE_SEEDS || "3,8,11,13,29,58,112,404,1009"));
const STEPS = +arg("steps", 420), REPLICAS = Math.min(8, Math.max(2, +arg("replicas", 4))), verbose = argv.includes("--verbose");
const MODES = arg("mode", "crdt,session").split(",").filter(m => m === "crdt" || m === "session"), R0 = rngTools(1); let uid = 0; const nid = p => p + "-" + (++uid);
function fixture() {
  const p = collabFixture({name: "Convergence", wires: 10, tracks: 10, vias: 10, parts: 3, validate: false});
  p[LATER_FIELD] = {n: 0}; RV.start(p); RV.freeze(p); RV.newFrom(p); A.validate(p); return p;
}
function historyOf(base, name) {
  const p = clone(base), parked = clone(base);
  parked.documents[0].items.push({id: "image", kind: "image", x: 0, y: 0, w: 1, h: 1, src: "data:image/png;base64," + Buffer.from("Image of " + name).toString("base64")});
  const entry = RV.keepDraft(p, WaffleFormat2Model.revisionFiles(parked), {record: {id: "parked", letter: "K"}});
  RV.checkSnapshots(p, p.revisionStore, {packsOf: {}, missingAssets: new Set(WaffleFormat2Model.revisionAssetPaths([entry]))});
  return Object.fromEntries(Object.entries(p).filter(([k]) => k !== "revision" && C.canon(p[k]) !== C.canon(base[k])));
}
const HISTORY = Object.keys(historyOf(fixture(), "any")), PROPOSED = ["revisions", "revisionStore"];
assert.ok(PROPOSED.every(k => HISTORY.includes(k)) && HISTORY.length > PROPOSED.length); const design = p => Object.fromEntries(Object.entries(p).filter(([k]) => !HISTORY.includes(k)));
const older = snap => { const s = clone(snap); for (const k of HISTORY) s.meta.push([k, {v: {from: "older"}, ts: {c: 0, r: "~"}}]); return s; };
const usedDefs = p => new Set([...p.library.map(d => d.mirrorOf), ...p.documents.flatMap(d => d.items.map(i => i.def)),
  ...(p.variants || []).flatMap(v => Object.values(v.parts).map(x => x.alternate?.def))].filter(Boolean));
function itemEdit(p) {
  const {rand, pick, int} = R0, docs = p.documents.filter(d => (d.kind === "pcb" || d.kind === "schematic") && d.items.length); if (!docs.length) return null;
  const d = pick(docs), it = pick(d.items), r = rand();
  if (Array.isArray(it.points)) {
    const min = it.kind === "polygon" ? 3 : 2;
    if (r < .3) { const k = int(0, it.points.length - 1); it.points[k] = [it.points[k][0] + .5, it.points[k][1] - .5]; return {d, it, kind: "move-vertex"}; }
    if (r < .5) { it.points.splice(int(1, it.points.length - 1), 0, [int(0, 50), int(0, 50)]); return {d, it, kind: "insert-vertex"}; }
    if (r < .65 && it.points.length > min) { it.points.splice(int(0, it.points.length - 1), 1); return {d, it, kind: "delete-vertex"}; }
    if (r < .8) { it.points = it.points.map(([x, y]) => [x + 1, y]); return {d, it, kind: "move-path"}; }
    if (it.kind === "track") { if (it.net && rand() < .5) delete it.net; else it.net = pick(["GND", "VCC", "N1"]); return {d, it, kind: "field"}; } return null;
  }
  if (it.kind === "part" && r < .4) { it.value = pick(["1k", "4k7", "10k", "100k"]); return {d, it, kind: "property"}; }
  if (it.kind === "via" && r < .3) { it.diameter = pick([.5, .6, .7]); return {d, it, kind: "property"}; } it.x += int(-2, 2); it.y += 1; return {d, it, kind: "move"};
}
function structuralEdit(p) {
  const {rand, pick, int} = R0;
  if (rand() < .2) {
    const used = usedDefs(p), unused = p.library.slice(1).filter(d => !used.has(d.id)), r = rand();
    if (r < .4 && unused.length) { p.library.splice(p.library.indexOf(pick(unused)), 1); return "delete-definition"; }
    if (r < .6) { p.library.push({...clone(p.library[0]), id: nid("def"), ...(rand() < .4 && {mirrorOf: p.library.at(-1).id})}); if (rand() < .5) return "add-definition"; }
    const def = p.library.at(-int(1, Math.min(3, p.library.length))).id;
    if (r < .75) { p.variants = [{id: "lite", name: "Lite", parts: rand() < .3 ? {} : {p0: {alternate: {def}}}}]; return "alternate"; }
    pick(p.documents).items.push({id: nid("p"), kind: "part", def, ref: "R" + uid, value: "", x: int(0, 40), y: 1, angle: 0}); return "place";
  }
  const d = pick(p.documents.filter(x => x.kind === "pcb" || x.kind === "schematic")), items = d.items, r = rand();
  if (r < .25) {
    const kind = d.kind === "pcb" ? "track" : "wire", pts = []; for (let k = 0, n = int(2, 4); k < n; k++) pts.push([int(0, 40), int(0, 40) + k]);
    items.splice(int(0, items.length), 0, {id: nid("n"), kind, points: pts, ...(kind === "track" ? {width: .2, layer: "Top"} : {})}); return "add";
  }
  if (r < .4 && items.length > 2) { items.splice(int(0, items.length - 1), 1); return "delete"; }
  if (r < .52) {
    const n = rand() < .4 ? int(200, 500) : int(5, 60), at = int(0, items.length);
    const mk = (_, k) => d.kind === "pcb" ? {id: nid("pv"), kind: "via", x: k, y: int(0, 30), diameter: .5} : {id: nid("pw"), kind: "wire", points: [[k, 0], [k, 2]]};
    items.splice(at, 0, ...Array.from({length: n}, mk)); return "paste";
  }
  if (r < .62 && items.length > 12) { const n = int(3, Math.min(rand() < .3 ? 400 : 40, items.length - 4)); items.splice(int(0, items.length - n), n); return "delete-block"; }
  if (r < .72 && items.length > 1) { const [it] = items.splice(int(0, items.length - 1), 1); items.splice(rand() < .5 ? 0 : items.length, 0, it); return "reorder"; }
  if (r < .8) { d.name = pick(["Board", "Main", "Rev B", "Power"]) + " " + int(1, 9); return "rename"; } if (r < .83) { p.name = "Project " + int(1, 99); return "meta"; }
  if (r < .86) { p[LATER_FIELD] = {n: int(1, 99)}; return "later-field"; }
  if (r < .92) {
    p.documents.splice(int(0, p.documents.length), 0,
      {id: nid("doc"), kind: "schematic", name: "Sheet " + int(1, 9), grid: 1.27, items: [{id: nid("w"), kind: "wire", points: [[0, 0], [1, 1]]}], outline: [], notes: []});
    return "add-doc";
  }
  const extra = p.documents.filter(x => x.id !== "doc-sch" && x.id !== "doc-pcb"); if (extra.length) { p.documents.splice(p.documents.indexOf(pick(extra)), 1); return "delete-doc"; }
  return "none";
}
function ownHistories(a, b) {
  const later = {...b, [LATER_FIELD]: {n: -1}};
  for (const ch of [(x, y) => WaffleDiff.compare(x, y, {validate: false, geometry: false}).changes, (x, y) => WaffleRevisionReview.compare(x, y).rows])
    assert.deepEqual([ch(a, b).length, ch(a, later).length], [0, 1]);
  const draft = b.revisions.at(-1), shown = {...later, documents: RV.designOf({...b, revisionsUnavailable: undefined}, draft.id).documents};
  for (const before of [{...a, revisions: a.revisions.filter(r => r.id !== draft.id)}, a]) {
    for (const after of [later, shown]) assert.throws(() => P.build(before, after, {allowV1: false}), /not saved yet/);
    const {proposal} = P.build(before, {...later, revisionAssets: undefined}, {allowV1: false});
    assert.deepEqual(new Set(proposal.ops.map(o => o.path[0])), new Set([LATER_FIELD, ...PROPOSED])); P.inspect(proposal, before);
    for (const k of HISTORY) if (!PROPOSED.includes(k))
      assert.throws(() => P.inspect({...proposal, ops: [{op: "set", target: "project", path: [k], before: before[k], after: b[k]}]}, before), /protected field/);
  }
}
function run(seed, mode = "crdt") {
  R0.reset(seed); uid = 0; const {rand, pick, int, shuffle} = R0, session = mode === "session";
  const base = fixture(), winOf = name => { const own = historyOf(base, name); return {name, own, work: {...clone(base), ...own}}; };
  const R = Array.from({length: REPLICAS}, (_, i) => winOf("r" + i)).map(x => ({...x, r: C.create({replica: x.name, project: x.work}), online: true, inbox: [], away: 0, acked: 0}));
  const Host = R[0], J = session && seed % 2 ? R[1] : R[0], counts = {}, all = [], note = k => { counts[k] = (counts[k] || 0) + 1; };
  U.reset(); U.mark(J.work); J.cursor = Jn.itemEdits(J.work).cursor; const remember = x => { if (x === J) { Jn.record(J.work); J.cursor = Jn.itemEdits(J.work, null, true).cursor; } };
  const patch = (x, t) => { if (t && (t.size ?? t.length)) { x.r.patch(x.work, t); remember(x); } };
  const journalCommit = x => {
    Jn.record(x.work); const rg = Jn.itemEdits(x.work, x.cursor, true); const b = x.r.commit(x.work, {updates: rg.updates, structure: rg.structure});
    note(rg.structure?.length ? "journal-structural" : rg.updates ? "journal-in-place" : "journal-full"); if (b?.related?.length) x.r.patch(x.work, b.related); remember(x); return b;
  };
  const expectSame = (x, what) => {
    for (const k of HISTORY) assert.equal(x.work[k], x.own[k], what + " " + k); assert.equal(C.canon(design(x.work)), C.canon(x.r.project()), what + " seed " + seed);
  };
  const sync = (x, y) => {
    for (const [a, b] of [[x, y], [y, x]]) {
      if (!session || b === Host) {
        const ops = b.r.since(a.r.vv());
        if (ops === null) { patch(a, a.r.merge(older(b.r.snapshot())).touched); note("snapshot-merge"); }
        else if (ops.length) { patch(a, a.r.receive({ops: clone(ops)}).touched); note("since"); }
        if (session) a.acked = Math.max(a.acked, Host.r.vv()[a.name] || 0);
      } else {
        const ops = b.r.since({[b.name]: a.r.vv()[b.name] || 0}, b.name);
        if (ops === null) { if (a === Host) assert.fail(b.name + " lost edits (seed " + seed + ")"); note("own-gap"); }
        else if (ops.length) { patch(a, a.r.receive({from: b.name, ops: clone(ops)}, {author: b.name}).touched); note("own-catch-up"); }
      }
    }
  };
  for (let step = 0; step < STEPS; step++) {
    const x = pick(R), roll = rand();
    if (roll < .04 && x.online && R.filter(y => y.online).length > 1) { x.online = false; x.away = int(5, 40); x.inbox.length = 0; note("drop"); continue; }
    if (!x.online && --x.away <= 0) {
      x.online = true; const others = R.filter(y => y !== x && y.online);
      for (const peer of (!session ? [pick(others)].filter(Boolean) : x === Host ? others : Host.online ? [Host] : [pick(others)].filter(Boolean))) sync(x, peer);
      note("return"); expectSame(x, "catch-up"); continue;
    }
    if (roll < .07) {
      if (session && Host.online && rand() < .5) { for (const g of R) if (g !== Host && g.online) g.acked = Math.max(g.acked, Host.r.vv()[g.name] || 0); note("ack"); }
      if (session && x !== Host ? x.r.trim(x.acked) : x.r.trim()) note("trim"); continue;
    }
    let b = null, kind; const u = rand();
    if (u < .1 && x.r.canUndo()) { kind = "undo"; b = x.r.undo(); if (b) { x.r.patch(x.work, x.r.touches(b)); remember(x); } }
    else if (u < .15 && x.r.canRedo()) { kind = "redo"; b = x.r.redo(); if (b) { x.r.patch(x.work, x.r.touches(b)); remember(x); } }
    else if (u < .6) {
      const before = clone(x.work), e = itemEdit(x.work); if (!e) continue; kind = e.kind; A.validate(clone(x.work));
      const updates = [{doc: e.d.id, before: before.documents.find(d => d.id === e.d.id).items.find(i => i.id === e.it.id), after: clone(e.it)}];
      b = x === J ? journalCommit(x) : x.r.commit(x.work, {updates}); if (x !== J && b?.related?.length) patch(x, b.related);
    } else { kind = structuralEdit(x.work); A.validate(clone(x.work)); b = x === J ? journalCommit(x) : x.r.commit(x.work); if (x !== J && b?.related?.length) patch(x, b.related); }
    note(kind);
    if (b) {
      expectSame(x, kind); assert.ok(!b.ops.some(op => HISTORY.includes(op.k))); all.push(b);
      for (const y of R) if (y !== x) {
        if (!y.online || !x.online) { note("lost"); continue; }
        y.inbox.push(b); if (rand() < .05) { y.inbox.push(clone(b)); note("duplicate"); }
      }
    }
    for (const y of R) if (y.online && y.inbox.length && rand() < .45)
      for (const m of shuffle(y.inbox).slice(0, int(1, y.inbox.length))) { y.inbox.splice(y.inbox.indexOf(m), 1); patch(y, y.r.receive(clone(m), {author: m.from}).touched); }
  }
  for (const x of R) x.online = true; for (const y of R) { for (const m of shuffle(y.inbox)) patch(y, y.r.receive(clone(m), {author: m.from}).touched); y.inbox.length = 0; }
  for (let round = 0; round < 3; round++) if (session) { for (const g of R) if (g !== Host) sync(Host, g); } else for (const x of R) for (const y of R) if (x !== y) sync(x, y);
  const results = R.map(x => C.canon(x.r.project())); if (session) for (const g of R) if (g !== Host) assert.equal(Host.r.vv()[g.name] || 0, g.r.ownSeq());
  for (let i = 1; i < R.length; i++) assert.equal(results[i], results[0]);
  const {clock} = R[0].r.snapshot(), batch = {from: "older", ops: HISTORY.map((k, i) => ({t: "meta", k, v: {from: "older"}, ts: {c: clock + 1 + i, r: "older"}, n: i + 1}))};
  const late = winOf("late"); late.r = C.create({replica: "late", snapshot: older(R[0].r.snapshot())}); late.r.patch(late.work, null);
  for (const x of [...R, late]) { x.r.patch(x.work, x.r.receive(clone(batch), {author: "older"}).touched); expectSame(x, "the end"); } ownHistories(R[0].work, late.work);
  const last = JSON.parse(results[0]), lib = new Set(last.library.map(d => d.id)); A.validate(last); assert.deepEqual([...usedDefs(last)].filter(id => !lib.has(id)), []);
  const fresh = C.create({replica: "fresh", project: base}); for (const b of shuffle(all)) fresh.receive(clone(b)); assert.equal(C.canon(fresh.project()), results[0]);
  return {counts, ops: all.reduce((n, b) => n + b.ops.length, 0)};
}
const failures = [], summary = [];
for (const mode of MODES) {
  const totals = {}; let ops = 0;
  for (const seed of seeds) {
    try {
      const r = run(seed, mode); ops += r.ops; for (const [k, v] of Object.entries(r.counts)) totals[k] = (totals[k] || 0) + v; if (verbose) console.log(mode, seed, JSON.stringify(r));
    } catch (e) { failures.push({mode, seed, message: e.message.split("\n")[0]}); if (seeds.length === 1 && MODES.length === 1) throw e; }
  }
  assert.ok(failures.length || totals.paste && totals["delete-definition"] && totals["later-field"] && totals["snapshot-merge"] !== undefined || seeds.length < 3);
  if (mode === "session") assert.ok(failures.length || totals["own-catch-up"] && totals.ack || seeds.length < 3); summary.push(mode + ": " + ops + " ops");
}
if (failures.length) { console.error("collab-convergence failed:", failures); process.exit(1); }
console.log("collab-convergence: ok (" + seeds.length + " seeds, " + REPLICAS + " replicas, " + STEPS + " steps; " + summary.join(" | ") + ")");
