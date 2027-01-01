"use strict";
// Real-time co-editing CRDT (app/kernel/collab/collab-crdt.js): randomised concurrent edits on three replicas
// converge, and applying the same operations in any order gives the same project; per-user
// undo; sequences (track and polygon vertices); untrusted remote operations; snapshots and the
// bounded log. Runs under Node and JavaScriptCore (scripts/test-jsc.sh collab-crdt).
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/format2/format-2-codec.js");
require("../../app/kernel/collab/collab-crdt.js");
const A = globalThis.Waffle, C = globalThis.WaffleCollabCRDT;

// ---- a deterministic random source -----------------------------------------------------------
function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }
let rand = rng(12345);
const pick = list => list[Math.floor(rand() * list.length)];
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const shuffle = list => { const a = [...list]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const clone = v => JSON.parse(JSON.stringify(v));
let uid = 0; const nid = p => p + "-" + (++uid);

// ---- fixture -----------------------------------------------------------------------------------
function fixture() {
  const def = {id: "def-r", name: "Resistor", prefix: "R",
    symbol: {shapes: [{kind: "path", points: [[-2, 0], [2, 0]]}], pins: [{x: -3, y: 0, number: "1"}, {x: 3, y: 0, number: "2"}]},
    footprint: {shapes: [], pads: [{x: -1, y: 0, w: .8, h: .9, number: "1"}, {x: 1, y: 0, w: .8, h: .9, number: "2"}]}};
  const p = A.project("Collab test", [def]);
  const [sch, pcb] = p.documents;
  sch.id = "doc-sch"; pcb.id = "doc-pcb";
  for (let i = 0; i < 6; i++) {
    sch.items.push({id: "w" + i, kind: "wire", points: [[i * 5, 0], [i * 5 + 4, 0], [i * 5 + 4, 3]]});
    pcb.items.push({id: "t" + i, kind: "track", points: [[i, 0], [i + 3, 0], [i + 3, 2]], width: .25, layer: "Top", net: "N" + i});
  }
  sch.items.push({id: "p1", kind: "part", def: "def-r", ref: "R1", value: "10k", x: 10, y: 10, angle: 0});
  pcb.items.push({id: "p1b", kind: "part", def: "def-r", ref: "R1", value: "10k", x: 5, y: 5, angle: 0});
  pcb.items.push({id: "poly", kind: "polygon", points: [[0, 0], [10, 0], [10, 10], [0, 10]], layer: "Top", net: "GND"});
  pcb.items.push({id: "v1", kind: "via", x: 3, y: 3, diameter: .6});
  A.validate(p);
  return p;
}

// ---- random local edits ------------------------------------------------------------------------
function edit(p) {
  const docs = p.documents.filter(d => d.kind === "pcb" || d.kind === "schematic");
  const d = pick(docs), items = d.items;
  const pathItems = items.filter(i => Array.isArray(i.points));
  const r = rand();
  if (r < .14 && items.length) { const i = pick(items); if (i.points) i.points = i.points.map(([x, y]) => [x + 1, y]); else { i.x += int(-2, 2); i.y += 1; } return "move"; }
  if (r < .26) {
    const kind = d.kind === "pcb" ? "track" : "wire", n = int(2, 4), pts = [];
    for (let k = 0; k < n; k++) pts.push([int(0, 40), int(0, 40) + k]);
    items.splice(int(0, items.length), 0, {id: nid("n"), kind, points: pts, ...(kind === "track" ? {width: .2, layer: "Top"} : {})});
    return "add";
  }
  if (r < .36 && items.length > 2) { items.splice(int(0, items.length - 1), 1); return "delete"; }
  if (r < .5 && pathItems.length) { const i = pick(pathItems); i.points.splice(int(1, i.points.length - 1), 0, [int(0, 50), int(0, 50)]); return "insert-vertex"; }
  if (r < .6 && pathItems.length) { const i = pick(pathItems), min = i.kind === "polygon" ? 3 : 2; if (i.points.length > min) i.points.splice(int(0, i.points.length - 1), 1); return "delete-vertex"; }
  if (r < .72 && pathItems.length) { const i = pick(pathItems), k = int(0, i.points.length - 1); i.points[k] = [i.points[k][0] + .5, i.points[k][1] - .5]; return "move-vertex"; }
  if (r < .78 && items.length > 1) { const k = int(0, items.length - 1), [it] = items.splice(k, 1); items.splice(rand() < .5 ? 0 : items.length, 0, it); return "reorder"; }
  if (r < .82) { d.name = pick(["Board", "Main", "Rev B", "Power"]) + " " + int(1, 9); return "rename"; }
  if (r < .86) { p.name = "Project " + int(1, 99); return "meta"; }
  if (r < .9) { const t = items.find(i => i.kind === "track"); if (t) { if (t.net) delete t.net; else t.net = "GND"; } return "field-delete"; }
  if (r < .93) { const nd = {id: nid("doc"), kind: "schematic", name: "Sheet " + int(1, 9), grid: 1.27, items: [{id: nid("w"), kind: "wire", points: [[0, 0], [1, 1]]}], outline: [], notes: []}; p.documents.splice(int(0, p.documents.length), 0, nd); return "add-doc"; }
  if (r < .95 && p.documents.length > 3) { const extra = p.documents.filter(x => x.id !== "doc-sch" && x.id !== "doc-pcb"); if (extra.length) p.documents.splice(p.documents.indexOf(pick(extra)), 1); return "delete-doc"; }
  if (r < .98) { const same = docs.filter(x => x !== d && x.kind === d.kind && x.items.length); if (same.length && items.length) { const k = int(0, items.length - 1), [it] = items.splice(k, 1); if (it.kind !== "part") pick(same).items.push(it); else items.push(it); } return "move-between-docs"; }
  const part = items.find(i => i.kind === "part"); if (part) part.value = pick(["1k", "4k7", "10k", "100k"]);
  return "part-value";
}

// ---- convergence: three replicas, random concurrent edits and random delivery ------------------
function converge(seed, rounds, withUndo = false) {
  rand = rng(seed);
  const base = fixture();
  const names = ["alice", "bob", "carol"];
  const R = names.map(n => C.create({replica: n, project: base}));
  const inbox = names.map(() => []), all = [];
  const counts = {};
  for (let step = 0; step < rounds; step++) {
    const who = int(0, 2), r = R[who];
    const p = clone(r.project());
    const draw = withUndo ? rand() : 1;
    const kind = draw < .5 && r.canRedo() ? "redo" : draw < .2 && r.canUndo() ? "undo" : edit(p);
    counts[kind] = (counts[kind] || 0) + 1;
    A.validate(clone(p));
    const b = kind === "undo" ? r.undo() : kind === "redo" ? r.redo() : r.commit(p);
    if (b) {
      if (kind !== "undo" && kind !== "redo") assert.equal(C.canon(r.project()), C.canon(p), "a local commit reproduces the edited project (" + kind + ")");
      all.push(b);
      for (let k = 0; k < 3; k++) if (k !== who) { inbox[k].push(b); if (rand() < .05) inbox[k].push(clone(b)); }
    }
    // Deliver a random subset, in random order (with duplicates above).
    for (let k = 0; k < 3; k++) if (inbox[k].length && rand() < .4) {
      const take = shuffle(inbox[k]).slice(0, int(1, inbox[k].length));
      for (const m of take) { inbox[k].splice(inbox[k].indexOf(m), 1); R[k].receive(clone(m)); }
    }
  }
  for (let k = 0; k < 3; k++) for (const m of shuffle(inbox[k])) R[k].receive(clone(m));
  const results = R.map(r => C.canon(r.project()));
  assert.equal(results[0], results[1], "alice and bob converge (seed " + seed + ")");
  assert.equal(results[1], results[2], "bob and carol converge (seed " + seed + ")");
  A.validate(JSON.parse(results[0]));
  // The same operations in any order, one at a time, on fresh replicas.
  const ops = all.flatMap(b => b.ops.map(op => ({from: b.from, ops: [op]})));
  for (let t = 0; t < 3; t++) {
    const f = C.create({replica: "fresh" + t, project: base});
    for (const m of shuffle(ops)) f.receive(clone(m));
    assert.equal(C.canon(f.project()), results[0], "any delivery order gives the same project (seed " + seed + ", order " + t + ")");
  }
  // Batches in reverse order too (inserts wait for their predecessors).
  const rev = C.create({replica: "reverse", project: base});
  for (const m of [...all].reverse()) rev.receive(clone(m));
  assert.equal(C.canon(rev.project()), results[0], "reverse delivery converges");
  return {counts, ops: ops.length, project: JSON.parse(results[0])};
}
{
  let total = 0;
  for (const seed of [1, 7, 42, 99, 2024, 31337]) { const r = converge(seed, 160); total += r.ops; }
  for (const seed of [81, 104, 941]) { const r = converge(seed, 180, true); assert.ok(r.counts.undo && r.counts.redo); }
  assert.ok(total > 1000, "the suite exercised many operations: " + total);
}

// ---- sequences: concurrent vertex edits keep both -----------------------------------------------
{
  const base = fixture();
  const a = C.create({replica: "a", project: base}), b = C.create({replica: "b", project: base});
  const pa = clone(a.project()), pb = clone(b.project());
  const ta = pa.documents[1].items.find(i => i.id === "poly"), tb = pb.documents[1].items.find(i => i.id === "poly");
  ta.points.splice(1, 0, [5, -1]);           // a inserts a vertex on the first edge
  tb.points.splice(3, 0, [-1, 5]);           // b inserts one on the last edge
  tb.points[2] = [11, 11];                   // and moves a corner
  const ba = a.commit(pa), bb = b.commit(pb);
  a.receive(bb); b.receive(ba);
  const poly = a.project().documents[1].items.find(i => i.id === "poly").points;
  assert.deepEqual(poly, [[0, 0], [5, -1], [10, 0], [11, 11], [-1, 5], [0, 10]], "both inserts and the move survive");
  assert.equal(C.canon(a.project()), C.canon(b.project()));
  // A moved vertex is a value update, not a delete and an insert.
  assert.ok(bb.ops.some(op => op.t === "pset") && !bb.ops.some(op => op.t === "del"), "moving a vertex keeps its id");
}

// ---- concurrent property edits: last writer wins, per property -----------------------------------
{
  const base = fixture();
  const a = C.create({replica: "a", project: base}), b = C.create({replica: "b", project: base});
  const pa = clone(a.project()), pb = clone(b.project());
  pa.documents[1].items.find(i => i.id === "v1").x = 7;      // a moves the via in x
  pb.documents[1].items.find(i => i.id === "v1").diameter = .8; // b changes its size
  const ba = a.commit(pa), bb = b.commit(pb);
  a.receive(bb); b.receive(ba);
  const v = a.project().documents[1].items.find(i => i.id === "v1");
  assert.equal(v.x, 7); assert.equal(v.diameter, .8);
  assert.equal(C.canon(a.project()), C.canon(b.project()));
}

// ---- a document's property is one value: whose edit is lost is told once ---------------------------
// Against a model that keeps every value's whole history: an edit is lost when a value that wins over it was not made from it.
{
  const same = (a, b) => assert.equal(C.canon(a), C.canon(b));
  for (let run = 0; run < 60; run++) {
    const names = ["a", "b", "c"], base = fixture(), r = names.map(replica => C.create({replica, project: base})), said = [[], [], []], writes = [], mail = [];
    for (let step = 0; step < 40; step++) {
      const k = int(0, 2), box = mail.filter(m => m.to === k);
      if (rand() < .4 || !box.length) {
        const p = clone(r[k].project()), v = {n: writes.length, by: names[k]}, from = writes[p.documents[1].stackup?.n];
        p.documents[1].stackup = {layers: [], ...v};
        const {ops: [op]} = r[k].commit(p), w = {...v, ts: op.ts, seen: new Set(from && [...from.seen, from.n])};
        writes.push(w);
        for (const to of [0, 1, 2]) if (to !== k) mail.push({to, w, batch: clone({ops: [op]})});
      } else {
        const m = box[0]; mail.splice(mail.indexOf(m), 1);
        for (const l of r[k].receive(m.batch, {author: m.w.by}).lost) { assert.deepEqual([l.o, l.k], ["doc-pcb", "stackup"]); said[k].push(l); }
      }
    }
    while (mail.length) { const m = mail.shift(), got = r[m.to].receive(m.batch, {author: m.w.by}); said[m.to].push(...got.lost); }
    same(r[0].project(), r[1].project()); same(r[1].project(), r[2].project());
    const over = (x, y) => x.ts.c > y.ts.c || x.ts.c === y.ts.c && x.ts.r > y.ts.r;
    for (const k of [0, 1, 2]) {
      const mine = writes.filter(w => w.by === names[k]);
      const want = mine.filter(w => writes.some(x => x.by !== w.by && over(x, w) && !x.seen.has(w.n))).map(w => w.n);
      // One entry can cover edits made in a row: from before the first to the last.
      const got = mine.filter(w => said[k].some(l => w.n <= l.after.n && (l.before === undefined || w.n > l.before.n))).map(w => w.n);
      for (const n of want) assert.ok(got.includes(n), "run " + run + ": " + names[k] + " is told of edit " + n);
      assert.equal(new Set(said[k].map(l => l.after.n)).size, said[k].length, "once each");
      assert.ok(said[k].every(l => want.includes(l.after.n) && l.after.by === names[k]), "and of no other");
    }
  }
  // An item's properties are values of their own, and an older editor's operation does not say what it had seen.
  const base = fixture(), a = C.create({replica: "a", project: base}), b = C.create({replica: "b", project: base});
  const change = (r, fn) => { const p = clone(r.project()); fn(p.documents[1]); return clone(r.commit(p)); };
  change(a, d => { d.grid = 2; d.items.find(i => i.id === "v1").x = 7; });
  const old = change(b, d => { d.grid = 3; d.items.find(i => i.id === "v1").x = 8; });
  for (const op of old.ops) delete op.base;
  assert.deepEqual(a.receive(old).lost, []);
  // A copy too far behind takes a whole snapshot: what the sender never had is lost.
  const host = C.create({replica: "h", project: base}), guest = C.create({replica: "g", project: base});
  const sent = change(guest, d => { d.grid = 5; }); host.receive(sent);
  change(guest, d => { d.name = "Mine"; }); for (let i = 0; i < 3; i++) change(host, d => { d.name = "Theirs " + i; d.grid = 6; });
  assert.deepEqual(guest.merge(clone(host.snapshot())).lost.map(l => [l.k, l.after, l.by]), [["name", "Mine", "h"]]);
  assert.throws(() => a.receive({ops: [{...old.ops[0], n: 9, base: {c: "x"}}]}), /op clock/);
}

// ---- undo restores only deletions owned by its author ----------------------------------------------
{
  const base = fixture();
  const a = C.create({replica: "a", project: base}), b = C.create({replica: "b", project: base});
  const pa = clone(a.project()); pa.documents[1].items = pa.documents[1].items.filter(i => i.id !== "t0");
  const ba = a.commit(pa);                 // a deletes t0
  b.receive(ba); b.undo();                 // nothing of b's to undo
  const pb = clone(b.project());
  assert.ok(!pb.documents[1].items.some(i => i.id === "t0"));
  // a undoes its delete while c, concurrently, deletes it again having seen only the original.
  const c = C.create({replica: "c", project: base});
  const pc = clone(c.project()); pc.documents[1].items = pc.documents[1].items.filter(i => i.id !== "t0");
  const bc = c.commit(pc);
  const ua = a.undo();
  for (const r of [a, b, c]) { r.receive(ba); r.receive(bc); r.receive(ua); }
  for (const r of [a, b, c]) assert.ok(!r.project().documents[1].items.some(i => i.id === "t0"), "Carol's independent deletion stays in effect");
  const uc = c.undo();
  for (const r of [a, b, c]) { r.receive(uc); assert.ok(r.project().documents[1].items.some(i => i.id === "t0"), "both authors withdrew their deletion"); }
}

// ---- per-user undo touches only the user's own operations ------------------------------------------
{
  const base = fixture();
  const a = C.create({replica: "a", project: base}), b = C.create({replica: "b", project: base});
  const pa = clone(a.project()); pa.documents[1].items.find(i => i.id === "v1").x = 20; const ba = a.commit(pa);
  const pb = clone(b.project()); pb.documents[1].items.find(i => i.id === "t1").width = .5; const bb = b.commit(pb);
  a.receive(bb); b.receive(ba);
  const ua = a.undo();
  assert.ok(ua && ua.ops.length, "alice can undo");
  b.receive(ua);
  for (const r of [a, b]) {
    const items = r.project().documents[1].items;
    assert.equal(items.find(i => i.id === "v1").x, 3, "alice's move is undone");
    assert.equal(items.find(i => i.id === "t1").width, .5, "bob's edit stays");
  }
  const ra = a.redo(); b.receive(ra);
  assert.equal(b.project().documents[1].items.find(i => i.id === "v1").x, 20, "redo");
  // A hidden contribution can be withdrawn without changing the current winner.
  const pb2 = clone(b.project()); pb2.documents[1].items.find(i => i.id === "v1").x = 30; a.receive(b.commit(pb2));
  const u2 = a.undo();
  b.receive(u2);
  assert.equal(a.project().documents[1].items.find(i => i.id === "v1").x, 30);
  // Undo of an added track with vertices, after another user inserted a vertex into it.
  const pa3 = clone(a.project()); pa3.documents[1].items.push({id: "new-t", kind: "track", points: [[0, 0], [5, 0]], width: .2, layer: "Top"}); const ba3 = a.commit(pa3);
  b.receive(ba3);
  const pb3 = clone(b.project()); pb3.documents[1].items.find(i => i.id === "new-t").points.splice(1, 0, [2, 2]); a.receive(b.commit(pb3));
  const ua3 = a.undo(); b.receive(ua3);
  for (const r of [a, b]) assert.deepEqual(r.project().documents[1].items.find(i => i.id === "new-t").points, [[0, 0], [2, 2], [5, 0]], "a collaborator's vertex keeps its parent track");
}

// Replay across an arbitrary divide between a saved snapshot and delayed operations.
function replay(base, batches, check) {
  const ops = batches.flatMap(b => b.ops);
  for (const order of [ops, [...ops].reverse(), shuffle(ops)]) {
    let r = C.create({replica: "observer", project: base});
    for (let i = 0; i < order.length; i++) {
      if (i === Math.floor(order.length / 2)) r = C.create({replica: "observer", snapshot: clone(r.snapshot())});
      r.receive({ops: [order[i]]});
    }
    A.validate(clone(r.project())); check(r);
  }
}
function change(r, fn, options) { const p = clone(r.project()); fn(p); return r.commit(p, options); }
function item(p, id) { return p.documents.flatMap(d => d.items).find(i => i.id === id); }
{
  const base = fixture(), a = C.create({project: base, replica: "zoe"}), b = C.create({project: base, replica: "amy"});
  const edit = (r, name, x) => change(r, p => { p.name = name; item(p, "v1").x = x; item(p, "poly").points[0] = [x, x]; });
  const mine = edit(a, "Zoe", 20), theirs = edit(b, "Amy", 40);
  // A different wall-clock delivery order must not promote an inverse to a new winning write.
  const undone = a.undo(); a.receive(theirs); b.receive(mine); b.receive(undone);
  const expect = (r, name, x) => { assert.equal(r.project().name, name); assert.equal(item(r.project(), "v1").x, x); assert.deepEqual(item(r.project(), "poly").points[0], [x, x]); };
  replay(base, [mine, theirs, undone], r => expect(r, "Amy", 40));
  const later = edit(b, "Amy updated", 60), redone = a.redo();
  replay(base, [mine, theirs, undone, later, redone], r => expect(r, "Amy updated", 60));
  // Someone else's earlier losing value is still available when the visible winner is undone.
  a.receive(later); b.receive(redone);
  const undoLater = b.undo(); a.receive(undoLater);
  expect(a, "Zoe", 20);
  const undoAgain = a.undo();
  replay(base, [mine, theirs, undone, later, redone, undoLater, undoAgain], r => expect(r, "Amy", 40));
}
{
  const base = fixture(), a = C.create({project: base, replica: "a"}), b = C.create({project: base, replica: "b"});
  const created = change(a, p => {
    p.library.push({...clone(p.library[0]), id: "adopted-lib"});
    p.documents.push({...clone(p.documents[0]), id: "shared-sheet", items: [
      {id: "created-wire", kind: "wire", points: [[0, 0], [4, 0]]},
      {id: "spare-wire", kind: "wire", points: [[0, 0], [0, 4]]}
    ]});
  });
  b.receive(created);
  const adopted = change(b, p => {
    p.documents.at(-1).items.push({...clone(item(p, "p1")), id: "bob-part", def: "adopted-lib"});
    item(p, "created-wire").points[1] = [8, 0];
  });
  const withdrawn = a.undo();
  const check = r => {
    const p = r.project();
    assert.ok(p.documents.some(d => d.id === "shared-sheet"), "a collaborator's child keeps the document");
    assert.equal(item(p, "bob-part").def, "adopted-lib");
    assert.ok(p.library.some(d => d.id === "adopted-lib"), "a referenced definition stays available");
    assert.deepEqual(item(p, "created-wire").points, [[0, 0], [8, 0]]);
    assert.equal(item(p, "spare-wire"), undefined, "other original creations are withdrawn");
  };
  replay(base, [created, adopted, withdrawn], check);
  const again = a.redo();
  replay(base, [created, adopted, withdrawn, again], r => {
    assert.ok(item(r.project(), "spare-wire")); assert.deepEqual(item(r.project(), "created-wire").points, [[0, 0], [8, 0]]);
  });
}
{
  const base = fixture(), a = C.create({project: base, replica: "a"}), b = C.create({project: base, replica: "b"});
  const added = change(a, p => item(p, "poly").points.splice(1, 0, [5, 1]));
  b.receive(added);
  const moved = change(b, p => { item(p, "poly").points[1] = [5, 3]; item(p, "poly").points.splice(2, 0, [7, 2]); });
  const undone = a.undo(), redone = a.redo();
  for (const controls of [[undone], [undone, redone]]) replay(base, [added, moved, ...controls], r => {
    assert.deepEqual(item(r.project(), "poly").points.slice(0, 4), [[0, 0], [5, 3], [7, 2], [10, 0]], "a moved vertex and its descendants keep their identities");
  });
  const bothCut = r => change(r, p => item(p, "poly").points.splice(-1));
  const cutA = bothCut(a), cutB = bothCut(b), uncutA = a.undo();
  replay(base, [added, moved, undone, redone, cutA, cutB, uncutA], r => {
    assert.ok(!item(r.project(), "poly").points.some(p => p[0] === 0 && p[1] === 10), "the independent vertex deletion stays in effect");
  });
  replay(base, [added, moved, undone, redone, cutA, cutB, uncutA, b.undo()], r => {
    assert.deepEqual(item(r.project(), "poly").points.at(-1), [0, 10], "undo restores the original vertex after both deletes are withdrawn");
  });
}
{
  const base = fixture(), a = C.create({project: base, replica: "a"}), b = C.create({project: base, replica: "b"});
  const editA = change(a, p => { p.name = "mine"; }), editB = change(b, p => { p.name = "other"; });
  const startA = a.vv(), startB = b.vv();
  const snapA = clone(a.snapshot()), snapB = clone(b.snapshot());
  assert.ok(a.merge(snapB).applied && b.merge(snapA).applied);
  assert.equal(a.project().name, "other"); assert.equal(a.project().name, b.project().name);
  assert.ok(!a.merge(snapB).applied, "duplicate join is harmless");
  assert.equal(a.since(startA), null, "send a snapshot if the joined state contains history missing from the log");
  assert.equal(b.since(startB), null);
  b.receive(a.undo()); assert.equal(b.project().name, "other");
  a.receive(b.undo()); assert.equal(a.project().name, base.name, "offline personal undo survives a full snapshot join");
  assert.ok(editA && editB);
  assert.throws(() => C.create({replica: "a", snapshot: clone(a.snapshot())}), /edits by this replica/, "an untrusted snapshot never sets our own counter");
  const restored = C.create({replica: "a", snapshot: clone(a.snapshot()), resume: true});
  const after = change(restored, p => { p.name = "restored"; }, {recordUndo: false});
  assert.equal(after.ops[0].n, (a.vv().a || 0) + 1, "a replica resumes its own sequence from a snapshot");
  assert.equal(restored.undo(), null); assert.equal(restored.redo(), null);
}
{
  const base = fixture();
  base.library.push({id: "board-only", name: "Board only", footprint: clone(base.library[0].footprint)});
  const a = C.create({project: base, replica: "a"}), b = C.create({project: base, replica: "b"});
  const symbol = change(a, p => { p.library.at(-1).symbol = clone(p.library[0].symbol); }); b.receive(symbol);
  const part = change(b, p => { p.documents[0].items.push({...clone(item(p, "p1")), id: "relying-on-symbol", def: "board-only"}); });
  const undone = a.undo();
  replay(base, [symbol, part, undone], r => {
    assert.ok(item(r.project(), "relying-on-symbol"), "undo must keep a symbol that a collaborator's placed part requires");
  });
  const editor = clone(a.project()), related = a.receive(part);
  assert.ok(related.touched.has("board-only")); a.patch(editor, related.touched);
  assert.ok(editor.library.at(-1).symbol, "patch refreshes an existing definition after a dependent part arrives");
  b.receive(undone);
  const remove = change(b, p => { p.documents[0].items = p.documents[0].items.filter(it => it.id !== "relying-on-symbol"); });
  assert.ok(remove.related.includes("board-only"), "the local editor also refreshes the withdrawn geometry when the last part is removed");
  replay(base, [symbol, part, undone, remove], r => assert.equal(r.project().library.at(-1).symbol, undefined, "an unused withdrawn symbol no longer needs retaining"));
}
{
  const base = fixture(), a = C.create({project: base, replica: "a"}), b = C.create({project: base, replica: "b"});
  const added = change(a, p => item(p, "t0").points.push([5, 5])); b.receive(added);
  const cut = change(b, p => item(p, "t0").points.splice(0, 2));
  const undone = a.undo();
  replay(base, [added, cut, undone], r => assert.deepEqual(item(r.project(), "t0").points, [[3, 2], [5, 5]], "a collaborator's remaining valid path survives"));
  b.receive(undone);
  const more = change(b, p => item(p, "t0").points.push([8, 8]));
  assert.ok(more.related.includes("t0")); assert.deepEqual(item(b.project(), "t0").points, [[3, 2], [8, 8]]);
}
{
  const base = fixture(); base.documents.push({...clone(base.documents[1]), id: "other-board", items: []});
  const a = C.create({project: base, replica: "a"}), b = C.create({project: base, replica: "b"});
  const moved = change(a, p => {
    const items = p.documents[1].items, via = items.splice(items.findIndex(i => i.id === "v1"), 1)[0];
    p.documents[2].items.push(via);
  });
  b.receive(moved);
  const updated = change(b, p => { item(p, "v1").diameter = 1; });
  const undone = a.undo(), redone = a.redo();
  for (const [index, history] of [[1, [undone]], [2, [undone, redone]]]) replay(base, [moved, updated, ...history], r => {
    assert.equal(r.project().documents[index].items.find(i => i.id === "v1").diameter, 1, "personal relocation preserves the collaborator's edit");
  });
}
{
  // A v1 snapshot predating author-controlled undo has only its current register
  // winners and permanent tombstones. Reads and subsequent personal edits still work.
  const base = fixture(), seeded = C.create({project: base, replica: "a"}), legacy = clone(seeded.snapshot());
  const row = legacy.objs.find(([id]) => id === "v1"); row[2] = []; row[3] = ["0@~"];
  const cut = legacy.objs.find(([id]) => id === "poly")[5][0][1]; cut.e[0][4] = 1;
  const a = C.create({snapshot: legacy, replica: "a"}), old = C.canon(a.project());
  assert.ok(!item(a.project(), "v1")); assert.deepEqual(item(a.project(), "poly").points[0], [10, 0]);
  change(a, p => { p.name = "edit after join"; }); a.undo();
  assert.equal(C.canon(a.project()), old);
  const b = C.create({snapshot: clone(a.snapshot()), replica: "b"});
  assert.equal(C.canon(b.project()), old);
}
{
  const a = C.create({project: fixture(), replica: "a"});
  const kept = change(a, p => { p.documents[1].items.push({...clone(item(p, "v1")), id: "kept-by-host"}); });
  const after = change(a, p => { p.name = "offline after checkpoint"; });
  a.undo();
  a.forgetHistoryThrough(kept.ops.at(-1).n);
  assert.equal(a.undo(), null, "pre-restore creation is retired");
  assert.ok(a.redo()); assert.equal(a.project().name, "offline after checkpoint");
  assert.ok(a.undo()); assert.ok(item(a.project(), "kept-by-host"), "a later offline action keeps its own undo");
  a.forgetHistoryThrough(after.ops.at(-1).n);
  assert.equal(a.redo(), null, "pre-restore redo is retired too");
}
{
  const base = fixture(), a = C.create({project: base, replica: "a"}), b = C.create({project: base, replica: "b"});
  // Both sides have dropped the operations needed for replay; their snapshots must join in either order.
  for (const [r, actor, key] of [[a, "local-a", "localA"], [b, "local-b", "localB"]]) {
    const ops = Array.from({length: C.LIMITS.log + 1}, (_, i) => ({t: "meta", k: key, v: i, ts: {r: actor, c: i + 1}, n: i + 1}));
    r.receive({ops}); assert.ok(r.trim()); assert.equal(r.since({}), null);
  }
  change(a, p => { item(p, "v1").x = 18; }); change(b, p => { item(p, "v1").diameter = .9; });
  const aBefore = clone(a.snapshot()), bBefore = clone(b.snapshot());
  a.merge(bBefore); b.merge(aBefore);
  assert.equal(C.canon(a.project()), C.canon(b.project()));
  assert.equal(a.project().localA, C.LIMITS.log); assert.equal(a.project().localB, C.LIMITS.log);
  b.receive(a.undo()); assert.equal(item(b.project(), "v1").x, 3); assert.equal(item(b.project(), "v1").diameter, .9);
}
{
  const r = C.create({project: fixture(), replica: "author"});
  for (let i = 1; i <= C.LIMITS.undo + 2; i++) change(r, p => { p.name = "name " + i; });
  for (let i = 0; i < C.LIMITS.undo; i++) assert.ok(r.undo());
  assert.equal(r.undo(), null); assert.equal(r.project().name, "name 2");
  const name = r.snapshot().meta.find(([k]) => k === "name")[1];
  assert.equal(name.writers.length, 2, "one baseline and one author contribution suffice after hundreds of edits");
}

// ---- untrusted operations ---------------------------------------------------------------------------
{
  const base = fixture();
  const r = C.create({replica: "victim", project: base});
  const before = C.canon(r.project());
  const bad = [
    {from: "m", ops: [{t: "set", o: "v1", k: "__proto__", v: {polluted: 1}, ts: {c: 5, r: "m"}, n: 1}]},
    JSON.parse('{"from":"m","ops":[{"t":"set","o":"v1","k":"x","v":{"a":{"__proto__":{"polluted":1}}},"ts":{"c":5,"r":"m"},"n":1}]}'),
    {from: "m", ops: [{t: "eval", o: "v1", ts: {c: 5, r: "m"}, n: 1}]},
    {from: "m", ops: [{t: "set", o: "v1", k: "x", v: 1, ts: {c: "5", r: "m"}, n: 1}]},
    {from: "m", ops: [{t: "set", o: "v1", k: "x", v: "x".repeat(C.LIMITS.value + 10), ts: {c: 5, r: "m"}, n: 1}]},
    {from: "m", ops: new Array(C.LIMITS.ops + 1).fill(0).map((_, i) => ({t: "pos", o: "v1", v: "V", ts: {c: i + 1, r: "m"}, n: i + 1}))},
    {from: "m", ops: [{t: "ins", o: "t0", k: "points", e: "../x", v: [1, 1], ts: {c: 5, r: "m"}, n: 1}]},
    {from: "m", ops: [{t: "meta", k: "documents", v: [], ts: {c: 5, r: "m"}, n: 1}]},
    {ops: [{t: "undo", a: "ins", at: 1, on: false, o: "poly", k: "points", e: "1.someone-else.0", ts: {c: 5, r: "m"}, n: 1}]},
    {ops: [{t: "undo", a: "meta", at: 1, rank: 9, on: true, k: "name", v: "future", ts: {c: 5, r: "m"}, n: 1}]},
    {from: "m", ops: [{t: "set", o: "v1", k: "x", v: 1, ts: {c: 5, r: "m"}, n: 1}, {t: "set", o: "v1", k: "constructor", v: 1, ts: {c: 6, r: "m"}, n: 2}]},
    "not a batch", {ops: "x"}
  ];
  for (const m of bad) assert.throws(() => r.receive(m), /collaboration message/, "rejected: " + JSON.stringify(m).slice(0, 80));
  assert.equal(C.canon(r.project()), before, "a rejected batch changes nothing (all or nothing)");
  assert.equal(({}).polluted, undefined, "no prototype pollution");
  // A well-formed op that makes an object invalid is filtered out of the project, the same way
  // on every replica (model validation, as for a file load).
  const ok = C.create({replica: "peer", project: base});
  const evil = {from: "m", ops: [{t: "set", o: "v1", k: "x", v: 1e12, ts: {c: 9, r: "m"}, n: 1}, {t: "set", o: "p1b", k: "def", v: "missing", ts: {c: 10, r: "m"}, n: 2}]};
  r.receive(clone(evil)); ok.receive(clone(evil));
  const pr = r.project();
  A.validate(clone(pr));
  assert.ok(!pr.documents[1].items.some(i => i.id === "v1" || i.id === "p1b"), "invalid objects are not materialised");
  assert.equal(C.canon(pr), C.canon(ok.project()), "filtering is deterministic");
  assert.ok(r.stats().filtered >= 2);
  // A later valid fix brings the object back.
  const fix = {from: "m", ops: [{t: "set", o: "v1", k: "x", v: 4, ts: {c: 11, r: "m"}, n: 3}]};
  r.receive(fix);
  assert.equal(r.project().documents[1].items.find(i => i.id === "v1").x, 4);
}

// ---- snapshots, version vectors and the bounded log ---------------------------------------------------
{
  rand = rng(5);
  const base = fixture();
  const a = C.create({replica: "a", project: base});
  for (let i = 0; i < 40; i++) { const p = clone(a.project()); edit(p); a.commit(p); }
  const snap = JSON.parse(JSON.stringify(a.snapshot()));
  const b = C.create({replica: "b", snapshot: snap});
  assert.equal(C.canon(b.project()), C.canon(a.project()), "a snapshot restores the project");
  assert.deepEqual(b.vv(), a.vv());
  // b catches up with ops from the log since its version vector.
  for (let i = 0; i < 10; i++) { const p = clone(a.project()); edit(p); a.commit(p); }
  const missing = a.since(b.vv());
  assert.ok(missing.length > 0);
  b.receive({from: "a", ops: missing});
  assert.equal(C.canon(b.project()), C.canon(a.project()), "catch-up from the log");
  // Offline edits on both sides sync on reconnect.
  const pa = clone(a.project()); pa.name = "Offline A"; a.commit(pa);
  const pb = clone(b.project()); pb.documents[0].name = "Offline B"; b.commit(pb);
  a.receive({from: "b", ops: b.since(a.vv())}); b.receive({from: "a", ops: a.since(b.vv())});
  assert.equal(C.canon(a.project()), C.canon(b.project()), "offline edits merge on reconnect");
  assert.equal(a.project().name, "Offline A"); assert.equal(a.project().documents[0].name, "Offline B");
  // A long session trims the log; a replica that far behind needs a snapshot.
  const stale = {a: 1};
  let trimmed = false;
  for (let i = 0; i < 400 && !trimmed; i++) { const p = clone(a.project()); const v = p.documents[1].items.find(x => x.kind === "via"); if (v) v.x = (v.x + 1) % 50; else edit(p); a.commit(p); trimmed = a.trim() || trimmed; if (a.stats().log > C.LIMITS.log) trimmed = a.trim(); }
  for (let i = 0; i < C.LIMITS.log && !trimmed; i++) { const p = clone(a.project()); p.name = "n" + i; a.commit(p); trimmed = a.trim(); }
  assert.ok(trimmed, "the log is bounded");
  assert.ok(a.stats().log <= C.LIMITS.log);
  assert.equal(a.since(stale), null, "too far behind: snapshot");
  const c = C.create({replica: "c", snapshot: JSON.parse(JSON.stringify(a.snapshot()))});
  assert.equal(C.canon(c.project()), C.canon(a.project()));
}

// ---- patching an editor project in place keeps untouched objects --------------------------------------
{
  const base = fixture();
  const a = C.create({replica: "a", project: base}), b = C.create({replica: "b", project: base});
  const editorProject = clone(base), keepT2 = editorProject.documents[1].items.find(i => i.id === "t2"), keepDoc = editorProject.documents[0];
  const pa = clone(a.project()); const t1 = pa.documents[1].items.find(i => i.id === "t1"); t1.points.push([9, 9]); pa.documents[1].items.push({id: "z", kind: "via", x: 1, y: 1, diameter: .5});
  pa.documents[1].items = pa.documents[1].items.filter(i => i.id !== "v1");
  const res = b.receive(a.commit(pa));
  const observed = new Map();
  const observe = (before, after) => observed.set((before || after).id, [clone(before), clone(after)]);
  b.patch(editorProject, res.touched, new Map([[pa.documents[1].id, observe]]));
  assert.deepEqual([...observed.keys()].sort(), ["t1", "v1", "z"]);
  assert.equal(observed.get("z")[0], null); assert.equal(observed.get("v1")[1], null);
  assert.equal(observed.get("t1")[0].points.length + 1, observed.get("t1")[1].points.length);
  assert.equal(C.canon(editorProject), C.canon(b.project()), "patched to the replica state");
  assert.equal(editorProject.documents[1].items.find(i => i.id === "t2"), keepT2, "untouched item keeps its identity");
  assert.equal(editorProject.documents[0], keepDoc, "untouched document keeps its identity");
}

// An independent, full replica must stamp the exact same operations for a settled
// burst, even when records arrive in a different order from the project lists.
{
  require("../../app/kernel/transactions/undo-store.js");
  const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, p = fixture(), board = p.documents[1], sheet = p.documents[0];
  const scoped = C.create({replica: "mine", project: p}), full = C.create({replica: "mine", project: p});
  const peer = C.create({replica: "peer", project: p}), target = clone(p);
  const keepBoard = target.documents[1].items, keepSheet = target.documents[0].items, keepLibrary = target.library;
  U.reset(); U.mark(p);
  let cursor = J.itemEdits(p).cursor;
  const compare = () => {
    const range = J.itemEdits(p, cursor, true); cursor = range.cursor;
    const a = scoped.commit(p, {updates: range.updates}), b = full.commit(p);
    assert.deepEqual(a, b);
    if (a) {
      const result = peer.receive(a, {author: "mine"});
      peer.patch(target, result.touched);
      assert.equal(peer.receive(a, {author: "mine"}).applied, 0);
    }
    assert.deepEqual(scoped.vv(), peer.vv());
    assert.deepEqual(scoped.raw(), full.raw()); assert.deepEqual(target, scoped.project());
    return range.updates;
  };
  const track = board.items[2], wire = sheet.items[0], via = board.items.at(-1);
  via.x += 1; J.record(p, {doc: board, items: [via]});
  track.points.splice(1, 0, [2, 3], [3, 4]); J.record(p, {doc: board, items: [track]});
  wire.points.splice(1, 1); J.record(p, {doc: sheet, items: [wire]});
  via.x += 1; J.record(p, {doc: board, items: [via]});
  assert.equal(compare().length, 3);
  assert.equal(target.library, keepLibrary); assert.equal(target.documents[1].items, keepBoard); assert.equal(target.documents[0].items, keepSheet);
  assert.deepEqual(compare(), [], "a settled no-op stamps nothing");
  // A remote contribution on another sheet survives each author's personal history.
  const other = clone(peer.project()); other.documents[0].items[2].points[0][1] += 2;
  const incoming = peer.commit(other), received = scoped.receive(incoming, {author: "peer"});
  full.receive(incoming, {author: "peer"});
  const effect = scoped.preparePatch(p, received.touched);
  assert.deepEqual(effect.scopes.map(s => [s.doc.id, s.items.map(it => it.id)]), [[sheet.id, [sheet.items[2].id]]]);
  effect.apply(); J.record(p, effect.scopes); cursor = J.itemEdits(p).cursor;
  peer.patch(target, peer.touches(incoming));
  for (const action of ["undo", "redo"]) {
    const a = scoped[action](), b = full[action](); assert.deepEqual(a, b);
    scoped.patch(p, scoped.touches(a)); J.record(p); cursor = J.itemEdits(p).cursor;
    peer.patch(target, peer.receive(a).touched);
    assert.deepEqual(scoped.raw(), full.raw()); assert.deepEqual(target, p);
    assert.deepEqual(target.documents[0].items[2], other.documents[0].items[2]);
  }
  // A drag already previewing its next position must publish the saved value.
  via.y += 3; J.record(p, {doc: board, items: [via]});
  const saved = clone(p), range = J.itemEdits(p, cursor); via.y += 99;
  assert.deepEqual(scoped.commit(p, {updates: range.updates}), full.commit(saved));
  via.y -= 99; cursor = range.cursor;
  // A reordered item list is reported as structure ({doc, items, added, removed}) and stamps the
  // same operations as the complete diff; non-item records still require the complete diff.
  board.items.reverse(); J.record(p);
  const reordered = J.itemEdits(p, cursor); cursor = reordered.cursor;
  assert.deepEqual(reordered.updates, []);
  assert.deepEqual(reordered.structure.map(s => [s.doc, s.removed.length, s.added.length]), [[board.id, 0, board.items.length]]);
  assert.deepEqual(scoped.commit(p, {updates: reordered.updates, structure: reordered.structure}), full.commit(p));
  for (const mutate of [
    () => { p.componentFamilies = [{id: "family"}]; },
    () => { p.parameters = {test: "changed"}; }, () => { sheet.name += " renamed"; }
  ]) {
    mutate(); J.record(p); const range = J.itemEdits(p, cursor); cursor = range.cursor;
    assert.equal(range.updates, null, "non-item records require a complete diff");
    assert.deepEqual(scoped.commit(p, {updates: range.updates}), full.commit(p));
  }
  const m = U.mark(p);
  via.x += 1; J.record(p, {doc: board, items: [via]}); const abandoned = J.itemEdits(p).cursor;
  U.rollback(m); via.y += 1; J.record(p, {doc: board, items: [via]});
  assert.equal(J.itemEdits(p, abandoned).updates, null, "forking at the same absolute position expires the cursor");
  U.reset();
}

// An edit the Undo journal never heard of (changed without its hint) is not in the scoped
// publication; the audit (a whole-project comparison at save or before leaving) publishes it and
// counts it, and finds nothing when the replica already holds the editor's project.
{
  const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, p = fixture(), board = p.documents[1];
  const a = C.create({replica: "alice", project: p}), b = C.create({replica: "bob", project: p}), seen = clone(p);
  U.reset(); U.mark(p);
  const cursor = J.itemEdits(p).cursor, quiet = item(p, "v1"), hinted = item(p, "p1b"), verify = globalThis.ATRIUM_UNDO_VERIFY;
  globalThis.ATRIUM_UNDO_VERIFY = false;
  quiet.x += 5;
  hinted.x += 1; J.record(p, {doc: board, items: [hinted]});
  const range = J.itemEdits(p, cursor, true), sent = a.commit(p, {updates: range.updates, structure: range.structure});
  assert.deepEqual(sent.ops.map(o => o.o), ["p1b"], "the scoped publication carries the reported edit only");
  b.patch(seen, b.receive(sent, {author: "alice"}).touched);
  assert.notEqual(item(b.project(), "v1").x, quiet.x);
  const repair = a.audit(p);
  assert.deepEqual(repair.ops.map(o => [o.t, o.o, o.k]), [["set", "v1", "x"]], "the audit publishes the missed edit");
  b.patch(seen, b.receive(repair, {author: "alice"}).touched);
  assert.equal(C.canon(b.project()), C.canon(p)); assert.equal(C.canon(seen), C.canon(p));
  assert.equal(a.audit(p), null, "an audit in agreement publishes nothing");
  const {audits, repairs, repairedOps} = a.stats();
  assert.deepEqual({audits, repairs, repairedOps}, {audits: 2, repairs: 1, repairedOps: 1});
  U.reset(); globalThis.ATRIUM_UNDO_VERIFY = verify;
}

// ---- fractional keys ----------------------------------------------------------------------------------
{
  const base = fixture(), a = C.create({replica: "alice", project: base}), b = C.create({replica: "bob", project: base});
  const via = id => ({id, kind: "via", x: 4, y: 5, diameter: .8});
  const append = (r, id) => { const p = r.project(); p.documents[1].items.push(via(id)); return r.commit(p); };
  const first = append(a, "alice-via"), second = append(b, "bob-via");
  assert.equal(first.ops[0].pos, second.ops[0].pos);
  b.receive(first); a.receive(second);
  assert.equal(b.commit(b.project()), null, "two ordered concurrent placements create no extra Undo step");
  const p = b.project(), items = p.documents[1].items;
  items.find(v => v.id === "bob-via").x++;
  assert.deepEqual(b.diff(p).map(o => o.t), ["set"], "a field edit does not move a collaborator's item");
  const at = items.findIndex(v => v.id === "bob-via");
  items.splice(at, 0, ...Array.from({length: 1500}, (_, i) => via("pasted-" + i)));
  a.receive(b.commit(p));
  assert.equal(C.canon(a.project()), C.canon(p), "an entire paste fits between concurrent positions and survives transmission");
}
{
  let lo = "", hi = null;
  for (let i = 0; i < 200; i++) { const k = C.between(lo, hi); assert.ok(k > lo && (hi == null || k < hi), "between"); if (i % 2) lo = k; else hi = k; }
  const keys = C.spread(1000);
  for (let i = 1; i < keys.length; i++) assert.ok(keys[i] > keys[i - 1], "spread is increasing");
  // No key lies between "1" and "10" (or between equal or reversed keys): an error, never a hang.
  for (const [lo, hi] of [["1", "10"], ["1", "100"], ["1", "1"], ["2", "1"], ["", "0"]]) assert.throws(() => C.between(lo, hi), RangeError, lo + " … " + hi);
}
{
  // A remote position that ends in "0" is rejected, so a later local insert beside it always finishes.
  const base = fixture(), via = id => ({id, kind: "via", x: 4, y: 5, diameter: .8});
  const pair = (lo, hi) => {
    const a = C.create({replica: "alice", project: base}), b = C.create({replica: "bob", project: base});
    const p = b.project(); p.documents[1].items.push(via("lo"), via("hi"));
    const batch = clone(b.commit(p)), adds = batch.ops.filter(o => o.t === "add");
    adds[0].pos = lo; adds[1].pos = hi;
    return {a, batch};
  };
  for (const bad of ["10", "0", "V0"]) { const {a, batch} = pair("1", bad); assert.throws(() => a.receive(batch), /op pos/, "position " + bad); }
  const {a, batch} = pair("1", "2");
  a.receive(batch);
  const p = a.project(), items = p.documents[1].items;
  items.splice(items.findIndex(v => v.id === "hi"), 0, via("between"));
  assert.ok(a.commit(p).ops.some(o => o.t === "add" && o.o === "between" && o.pos > "1" && o.pos < "2"), "an insert between 1 and 2");
  const snap = clone(a.snapshot()), row = snap.objs.find(o => o[0] === "hi");
  row[6] = {...row[6], v: "10", ...(row[6].writers && {writers: row[6].writers.map(w => ({...w, v: "10"}))})};
  assert.throws(() => C.create({replica: "carol", snapshot: snap}), /snapshot pos/, "a snapshot position that ends in 0");
}

// ---- authorship and counters (security review) ----------------------------------------------------
{
  // Forged authors: a live batch is accepted only when every operation is the verified sender's own.
  const base = fixture(), a = C.create({replica: "alice", project: base}), b = C.create({replica: "bob", project: base});
  const m = clone(a.project()); m.name = "by alice"; item(m, "v1").x = 7;
  const batch = a.commit(m);
  assert.throws(() => b.receive(clone(batch), {author: "mallory"}), /someone else|sender/, "a peer cannot relay edits in another's name");
  const forged = clone(batch); forged.from = "mallory"; for (const op of forged.ops) op.ts.r = "mallory";
  assert.throws(() => b.receive(clone(forged), {author: "eve"}), /someone else|sender/);
  b.receive(clone(batch), {author: "alice"});
  assert.equal(b.project().name, "by alice");
  // A personal undo in someone else's name would withdraw their edit.
  const undo = a.undo(); const stolen = clone(undo); stolen.from = "bob"; for (const op of stolen.ops) op.ts.r = "bob";
  assert.throws(() => b.receive(clone(stolen), {author: "mallory"}), /someone else|sender/);
  // Tags and element ids follow the stamp: an "add" cannot claim another author's tag.
  const p2 = clone(a.project()); p2.documents[1].items.push({id: "v-new", kind: "via", x: 1, y: 1, diameter: .6});
  const added = clone(a.commit(p2)), add = added.ops.find(op => op.t === "add");
  add.tag = "1@bob";
  assert.throws(() => b.receive(added), /op tag/);
  const t2 = clone(a.project()); item(t2, "t1").points.splice(1, 0, [9, 9]);
  const ins = clone(a.commit(t2)); ins.ops.find(op => op.t === "ins").e = "99.bob.0";
  assert.throws(() => b.receive(ins), /op element/);
}
{
  // Counter inflation: clocks, sequence numbers and this replica's own counter stay bounded.
  const base = fixture(), a = C.create({replica: "alice", project: base}), b = C.create({replica: "bob", project: base});
  const ahead = {from: "alice", ops: [{t: "meta", k: "name", v: "x", ts: {r: "alice", c: C.LIMITS.skew + 50}, n: 1}]};
  assert.throws(() => b.receive(clone(ahead), {author: "alice"}), /clock too far ahead/);
  assert.throws(() => b.receive({from: "alice", ops: [{t: "meta", k: "name", v: "x", ts: {r: "alice", c: 2 ** 53 - 1}, n: 1}]}, {author: "alice"}), /clock/);
  assert.throws(() => b.receive({ops: [{t: "meta", k: "name", v: "x", ts: {r: "alice", c: 5}, n: C.LIMITS.gap + 10}]}), /sequence out of range/);
  assert.throws(() => b.receive({ops: [{t: "meta", k: "name", v: "x", ts: {r: "bob", c: 5}, n: 3}]}), /sequence out of range/, "nobody else can number edits by us");
  assert.equal(b.stats().clock, 0, "rejected batches leave the clock alone");
  // A snapshot with an inflated clock, our own counter or an army of authors is refused whole.
  const snap = clone(a.snapshot());
  assert.throws(() => b.merge({...clone(snap), clock: C.LIMITS.skew * 3}), /clock too far ahead/);
  const mine = clone(snap); mine.vv.push(["bob", 40]);
  assert.throws(() => b.merge(mine), /sequence/);
  const crowd = clone(snap); crowd.vv = Array.from({length: C.LIMITS.authors + 1}, (_, i) => ["r" + i, 1]);
  assert.throws(() => b.merge(crowd), /too many authors|snapshot size/);
  assert.throws(() => C.create({replica: "bob", snapshot: mine}), /edits by this replica|snapshot sequence/, "a joiner never adopts a counter for itself");
  assert.equal(b.stats().clock, 0); assert.deepEqual(b.vv(), {});
  // Too many authors over a session.
  const many = Array.from({length: C.LIMITS.authors + 1}, (_, i) => ({t: "meta", k: "k" + (i % 5), v: i, ts: {r: "w" + i, c: i + 1}, n: 1}));
  assert.throws(() => b.receive({ops: many}), /too many authors/);
}
{
  // Withdrawing other authors' work must retain the current via and its original position.
  const base=fixture(), host=C.create({replica:"host",project:clone(base)}), editors=[];
  for(let i=0;i<33;i++){
    const author="writer-"+String(i).padStart(2,"0"), replica=C.create({replica:author,project:clone(base)});
    const next=clone(replica.project());
    item(next,"v1").x=1000+i;
    host.receive(replica.commit(next),{author});
    editors.push({author,replica});
  }
  assert.equal(item(host.project(),"v1")?.x,1032);
  for(const {author,replica} of editors.slice(0,-1))host.receive(replica.undo(),{author});
  assert.equal(item(host.project(),"v1")?.x,1032,"another author's undo must not remove the remaining contribution");
  const restored=C.create({replica:"restored",snapshot:host.snapshot()});
  assert.equal(item(restored.project(),"v1")?.x,1032);
  const {author,replica}=editors.at(-1), undo=replica.undo();
  host.receive(undo,{author});restored.receive(undo,{author});
  assert.equal(item(host.project(),"v1")?.x,item(base,"v1").x);
  assert.equal(item(restored.project(),"v1")?.x,item(base,"v1").x);
}
{
  // Every admitted author and the initial value survive in the same order on every replica.
  const base = fixture(), W = C.LIMITS.authors;
  const ops = Array.from({length: W}, (_, i) => ({from: "w" + i, ops: [{t: "set", o: "v1", k: "x", v: i, ts: {r: "w" + i, c: 1 + (i * 7) % W}, n: 1}]}));
  const replicas = [0, 1, 2].map(k => C.create({replica: "obs" + k, project: base}));
  replicas[0].receive({ops: ops.flatMap(b => b.ops)});
  for (const b of shuffle(ops)) replicas[1].receive(clone(b), {author: b.from});
  for (const b of [...ops].reverse()) replicas[2].receive(clone(b), {author: b.from});
  const states = replicas.map(r => C.canon(r.snapshot().objs.find(o => o[0] === "v1")[4].find(([k]) => k === "x")[1]));
  assert.equal(states[0], states[1]); assert.equal(states[0], states[2]);
  assert.equal(JSON.parse(states[0]).writers.length, W + 1);
  assert.ok(W + 1 <= C.LIMITS.writers, "the register keeps a bounded set of authors");
  assert.equal(new Set(replicas.map(r => item(r.project(), "v1").x)).size, 1);
}

{
  // A forged starting snapshot that claims a huge count for the host would silence the host's edits
  // (security review #4): a sequence number is never above the snapshot's Lamport clock.
  const base = fixture(), m = C.create({replica: "pMAL", project: base}), snap = clone(m.snapshot());
  snap.vv.push(["pHOST", 2 ** 40]);
  assert.throws(() => C.create({replica: "pGUEST", snapshot: snap}), /snapshot sequence/);
}
const nextMinor = version => {
  const [major, minor] = version.split(".").map(Number);
  return major + "." + (minor + 1);
};
{
  // The network replica owns peer-only objects, including data outside the current editor's projection.
  const base=fixture();
  base.formatVersion=nextMinor(WaffleFormat2.FORMAT);
  base.documents[1].items.push({id: "holo-1", kind: "hologram", x: 1, y: 2, glow: 3});
  base.documents.push({id: "doc-harness", kind: "harness", name: "Harness", items: [{id: "wire-h1", kind: "harnesswire", gauge: 22}]});
  const newer = C.create({replica: "pNEW", project: clone(base), validate: null});   // the newer build understands these kinds
  const older = C.create({replica: "pCUR", snapshot: clone(newer.snapshot())});      // this build
  const view = clone(older.project());
  assert.ok(!view.documents.some(d => d.id === "doc-harness") && !item(view, "holo-1"), "unknown objects are not shown");
  assert.equal(view.formatVersion, base.formatVersion);
  assert.ok(older.hiddenCount() >= 2,"the session retains the unseen object and document");
  // The older editor edits something it knows; nothing it cannot see is touched.
  item(view, "v1").x = 42; view.name = "Edited in the current format";
  const ops = older.commit(view);
  assert.deepEqual([...new Set(ops.ops.map(op => op.t))].sort(), ["meta", "set"]);
  assert.ok(!ops.ops.some(op => op.k === "atriumCompat"), "bookkeeping is never shared");
  newer.receive(clone(ops), {author: "pCUR"});
  const full = newer.project();
  assert.equal(item(full, "holo-1").glow, 3); assert.equal(full.documents.find(d => d.id === "doc-harness").items[0].gauge, 22);
  assert.equal(item(full, "v1").x, 42); assert.equal(full.name, "Edited in the current format");
  // A later peer edit survives another actual session snapshot and advances the replica clock.
  const n2 = clone(newer.project()); item(n2, "holo-1").glow = 9;
  older.receive(clone(newer.commit(n2)), {author: "pNEW"});
  const seen=older.project(), saved=C.create({replica:"pREJOIN",snapshot:clone(older.snapshot()),validate:null}).project();
  assert.equal(item(saved,"holo-1").glow,9,"the shared snapshot keeps the unseen peer change");
  assert.ok(saved.documents.some(d => d.id === "doc-harness"));
  assert.equal(older.commit(clone(seen)), null, "an unchanged view produces no operations");
}

{
  // N4: only the session's owner (the host) changes the format stamp; a guest's change is seen and
  // ignored the same way on every replica, so it can neither lock the host out nor mark the file newer.
  const base = fixture(), current = WaffleFormat2.FORMAT, future = nextMinor(current);
  base.formatVersion = current;
  const host = C.create({replica: "pH", project: clone(base), owner: "pH"});
  const guest = C.create({replica: "pG", snapshot: clone(host.snapshot()), owner: "pH"});
  const other = C.create({replica: "pO", snapshot: clone(host.snapshot()), owner: "pH"});
  const p = clone(guest.project()); p.formatVersion = "3.0"; p.name = "renamed by guest";
  const b = guest.commit(p);
  host.receive(clone(b), {author: "pG"}); other.receive(clone(b), {author: "pG"});
  for (const r of [host, guest, other]) {
    assert.equal(r.project().formatVersion, current, "the format stamp stays the host's");
    assert.equal(r.project().name, "renamed by guest", "the rest of the edit applies");
  }
  const hp = clone(host.project()); hp.formatVersion = future;
  guest.receive(clone(host.commit(hp)), {author: "pH"});
  assert.equal(guest.project().formatVersion, future, "the host may change it");
  // Set-aside objects can be counted and discarded (an edit like any other).
  const n = C.create({replica: "pN", project: (() => { const q = clone(base); q.formatVersion = future; q.documents[1].items.push({id: "odd", kind: "hologram"}); return q; })(), validate: null});
  const viewer = C.create({replica: "pV", snapshot: clone(n.snapshot())});
  assert.equal(viewer.hiddenCount(), 1);
  const gone = viewer.discardHidden();
  n.receive(clone(gone), {author: "pV"});
  assert.ok(!n.project().documents[1].items.some(i => i.id === "odd"), "discarding removes them for everyone");
  assert.equal(viewer.hiddenCount(), 0);
}
{
  // N3: a rejoin in the same window keeps its replica id; a snapshot may show the edits it made before.
  const base = fixture(), host = C.create({replica: "pH", project: clone(base)}), me = C.create({replica: "pR", snapshot: clone(host.snapshot())});
  const p = clone(me.project()); p.name = "mine"; host.receive(clone(me.commit(p)), {author: "pR"});
  const made = me.vv().pR;
  assert.throws(() => C.create({replica: "pR", snapshot: clone(host.snapshot())}), /edits by this replica/);
  const again = C.create({replica: "pR", snapshot: clone(host.snapshot()), ownSeq: made});
  const q = clone(again.project()); q.name = "mine again";
  const next = again.commit(q);
  assert.equal(next.ops[0].n, made + 1, "the sequence continues");
  host.receive(clone(next), {author: "pR"});
  assert.equal(host.project().name, "mine again");
}
{
  // A guest never trims away its own edits before the host has them (trim(keep)), so the host gets
  // every one when the guest returns: since(vv, author) sends that guest's edits alone. The session
  // bounds what is kept with unsent(). Measured: the scenario of scripts/perf-collab.cjs (trim),
  // a guest deleting more objects while away than the bounded log holds.
  const base = fixture();
  for (let i = 0; i < 4300; i++) base.documents[1].items.push({id: "kv" + i, kind: "via", x: i % 50, y: 20 + Math.floor(i / 50), diameter: .5});
  const host = C.create({replica: "pH", project: clone(base)}), guest = C.create({replica: "pG", snapshot: clone(host.snapshot())});
  // Online: a few edits reach the host (it confirms them), then the host edits too.
  const g0 = clone(guest.project()); g0.name = "seen by host"; host.receive(clone(guest.commit(g0)), {author: "pG"});
  const acked = host.vv().pG;
  const h0 = clone(host.project()); h0.documents[1].items.find(i => i.id === "v1").x = 7; guest.receive(clone(host.commit(h0)), {author: "pH"});
  // Away: the guest deletes 4,300 objects, past LIMITS.log, and the heartbeat trims.
  const twin = C.create({replica: "pG", snapshot: clone(guest.snapshot()), resume: true});   // the same guest, for the earlier behaviour
  const g1 = clone(guest.project()); g1.documents[1].items = g1.documents[1].items.filter(i => !/^kv/.test(i.id));
  const away = guest.commit(g1);
  assert.ok(away.ops.length > C.LIMITS.log, "more operations than the log holds");
  assert.equal(guest.unsent(acked).ops, away.ops.length);
  assert.ok(guest.unsent(acked).bytes > away.ops.length * 20, "and their size");
  const before = guest.stats().log;
  assert.ok(guest.trim(acked), "older operations go: the host's, and the guest's that the host holds");
  assert.equal(guest.stats().log, away.ops.length, "the guest's unconfirmed operations stay, however old");
  assert.equal(guest.since({pH: 0}), null, "a peer that far behind the host's edits needs a snapshot");
  assert.ok(before > guest.stats().log);
  // The host returns: it asks for the guest's own edits past what it holds, and gets all of them.
  const mine = guest.since({pG: acked}, "pG");
  assert.equal(mine.length, away.ops.length);
  assert.ok(mine.every(op => op.ts.r === "pG"));
  host.receive({from: "pG", ops: clone(mine)}, {author: "pG"});
  assert.equal(host.vv().pG, guest.vv().pG, "the host holds every one of the guest's edits");
  assert.equal(C.canon(host.project()), C.canon(guest.project()), "and the same project");
  // Confirmed, they may go: the log is bounded again.
  assert.ok(guest.trim(host.vv().pG));
  assert.ok(guest.stats().log <= C.LIMITS.log >> 1);
  assert.equal(guest.unsent(host.vv().pG).ops, 0);
  // Without keep (the earlier behaviour, and the host's own log) the same edits would have gone.
  const g2 = clone(twin.project()); g2.documents[1].items = g2.documents[1].items.filter(i => !/^kv/.test(i.id));
  assert.ok(twin.commit(g2) && twin.trim());
  assert.equal(twin.since({pG: acked}, "pG"), null, "trim() without keep drops unconfirmed edits: what keep prevents");
}

// ---- Track A regressions: UNSHARED local keys, derived pour exclusion, pre-seqNo LIMITS.value,
// ownClock rejoin, merge() past LIMITS.gap & N4 FORMAT_KEYS, historyTouches, and universal WaffleCommit held rollback ----
{
  // activeVariant and other local-only keys in UNSHARED never replicate and survive patch().
  const base = fixture();
  const a = C.create({replica: "pA", project: clone(base)}), b = C.create({replica: "pB", snapshot: clone(a.snapshot())});
  const pa = clone(a.project());
  pa.activeVariant = "LowPower"; pa.variantApplied = true; pa.layerSpellings = {Top: "F.Cu"};
  pa.ui = {panel: "rules"}; pa.view = {zoom: 3}; pa.history = {cursor: 1};
  assert.equal(a.commit(pa), null, "UNSHARED local keys produce zero CRDT operations");
  const editorProj = clone(pa);
  const pb = clone(b.project()); pb.name = "Renamed by B";
  const res = a.receive(b.commit(pb), {author: "pB"});
  a.patch(editorProj, res.touched);
  assert.equal(editorProj.name, "Renamed by B");
  assert.equal(editorProj.activeVariant, "LowPower", "patch() preserves local activeVariant");
  assert.equal(editorProj.variantApplied, true, "patch() preserves local variantApplied");
  assert.deepEqual(editorProj.layerSpellings, {Top: "F.Cu"}, "patch() preserves local layerSpellings");
  const filtBefore = a.stats().filtered;
  const ignored = a.receive({from: "pB", ops: [{t: "meta", k: "activeVariant", v: "Evil", ts: {c: 99, r: "pB"}, n: (b.vv().pB || 0) + 1}]}, {author: "pB"});
  assert.equal(ignored.applied, 0, "remote meta op targeting activeVariant is ignored (not applied)");
  assert.ok(a.stats().filtered > filtBefore, "ignored UNSHARED meta op is counted as filtered");
  assert.equal(a.project().activeVariant, undefined, "UNSHARED activeVariant never enters shared project");
}
{
  // Derived PCB pour fields are excluded from CRDT replication and preserved on local patch().
  const base = fixture();
  base.documents[1].sourcePourSignature = "0123456789abcdef";
  base.documents[1].pcbDrawing = {
    annotations: {"components/data#1": []},
    pours: [{id: "reg-1", polygon: "poly", layer: "Top", net: "GND", outline: [[0, 0], [5, 0], [5, 5]]}],
    pourSignatures: {poly: "0123456789abcdef"},
    pourBoardSignatures: {board: "fedcba9876543210"},
    pourSignatureVersion: 2
  };
  const a = C.create({replica: "pA", project: clone(base)}), b = C.create({replica: "pB", snapshot: clone(a.snapshot())});
  assert.equal(b.project().documents[1].sourcePourSignature, undefined, "sourcePourSignature is never seeded into snapshot");
  assert.equal(b.project().documents[1].pcbDrawing?.pours, undefined, "pcbDrawing.pours is stripped from CRDT");
  assert.equal(b.project().documents[1].pcbDrawing?.pourSignatures, undefined, "pcbDrawing.pourSignatures is stripped");
  assert.deepEqual(b.project().documents[1].pcbDrawing?.annotations, {"components/data#1": []}, "authored pcbDrawing.annotations replicates");
  const pa = clone(base);
  pa.documents[1].sourcePourSignature = "fedcba9876543210";
  pa.documents[1].pcbDrawing.pours.push({id: "reg-2", polygon: "poly", layer: "Top", net: "GND", outline: [[1, 1], [2, 1], [2, 2]]});
  pa.documents[1].pcbDrawing.pourSignatures.poly = "fedcba9876543210";
  assert.equal(a.commit(pa), null, "derived pour cache changes emit zero CRDT ops");
  // Remote authored pcbDrawing update preserves local derived pour caches when patched into editor project.
  const pb = clone(b.project());
  pb.documents[1].pcbDrawing = {annotations: {"components/data#1": [], "components/data#2": []}};
  const batchB = b.commit(pb);
  assert.ok(batchB && batchB.ops.every(op => !op.v?.pours && !op.v?.pourSignatures), "published pcbDrawing op carries no derived pours");
  const res = a.receive(batchB, {author: "pB"});
  const localDoc = clone(pa);
  a.patch(localDoc, res.touched);
  assert.deepEqual(localDoc.documents[1].pcbDrawing.annotations, {"components/data#1": [], "components/data#2": []}, "authored annotations update");
  assert.equal(localDoc.documents[1].sourcePourSignature, "fedcba9876543210", "local sourcePourSignature preserved across patch");
  assert.equal(localDoc.documents[1].pcbDrawing.pours.length, 2, "local derived pours preserved across patch");
  assert.equal(localDoc.documents[1].pcbDrawing.pourSignatures.poly, "fedcba9876543210", "local pourSignatures preserved");
  assert.equal(localDoc.documents[1].pcbDrawing.pourSignatureVersion, 2, "local pourSignatureVersion preserved");

  // Selective pour split (Spec §1.3):
  // (a) Static imported copper artwork (!sourceFill && region.polygon == null) + sourcePourSignature replicates and validates.
  const artData = "A".repeat(91) + "="; // 68 decoded bytes (>= 1*52, (68-4)%16 === 0); pure JS for Node + JSC
  const artRegion = {layer: "Top", net: "GND", bounds: [0, 0, 10, 10], count: 1, data: artData};
  const liveRegion = {polygon: "poly", layer: "Top", net: "GND", bounds: [1, 1, 5, 5], count: 1, data: artData};
  const artBase = fixture();
  artBase.documents[1].sourcePourSignature = "0123456789abcdef";
  artBase.documents[1].pcbDrawing = {
    annotations: {"components/data#1": []},
    pours: [artRegion, liveRegion],
    pourSignatures: {poly: "0123456789abcdef"}
  };
  const aArt = C.create({replica: "pA", project: clone(artBase)});
  const bArt = C.create({replica: "pB", snapshot: clone(aArt.snapshot())});
  assert.equal(bArt.project().documents[1].sourcePourSignature, "0123456789abcdef", "sourcePourSignature replicates with static artwork pours");
  assert.deepEqual(bArt.project().documents[1].pcbDrawing.pours, [artRegion], "static artwork pours replicate while polygon-owned live pours are stripped");
  assert.equal(bArt.project().documents[1].pcbDrawing.pourSignatures, undefined, "derived pourSignatures stripped even when static artwork exists");
  Waffle.validate(clone(bArt.project()));
  // Patching a remote static artwork annotation update merges incoming static artwork with local live derived pours.
  const pbArt = clone(bArt.project());
  pbArt.documents[1].pcbDrawing.annotations["components/data#2"] = [];
  const artPatchBatch = bArt.commit(pbArt);
  const artRes = aArt.receive(artPatchBatch, {author: "pB"});
  const localMixed = clone(artBase);
  aArt.patch(localMixed, artRes.touched);
  assert.equal(localMixed.documents[1].pcbDrawing.pours.length, 2, "patch merges incoming static artwork with local live pour regions");
  assert.equal(localMixed.documents[1].pcbDrawing.pours[0].polygon, undefined, "static artwork region preserved");
  assert.equal(localMixed.documents[1].pcbDrawing.pours[1].polygon, "poly", "local live pour region preserved");
  assert.equal(localMixed.documents[1].sourcePourSignature, "0123456789abcdef");

  // (b) sourceFill: true without sourceHatchSignature strips BOTH pours AND sourceFill AND sourcePourSignature (no dangling sourceFill).
  const sfBase = fixture();
  sfBase.documents[1].sourcePourSignature = "abcdef0123456789";
  sfBase.documents[1].pcbDrawing = {annotations: {}, sourceFill: true, pours: [artRegion]};
  const aSf = C.create({replica: "pA", project: clone(sfBase)});
  const bSf = C.create({replica: "pB", snapshot: clone(aSf.snapshot())});
  assert.equal(bSf.project().documents[1].sourcePourSignature, undefined, "sourceFill pours do not replicate sourcePourSignature");
  assert.equal(bSf.project().documents[1].pcbDrawing.pours, undefined, "sourceFill pours are stripped");
  assert.equal(bSf.project().documents[1].pcbDrawing.sourceFill, undefined, "dangling sourceFill: true is stripped alongside derived pours");
  Waffle.validate(clone(bSf.project()));
  // Local patch preserves local sourceFill, pours, and sourcePourSignature.
  const pbSf = clone(bSf.project()); pbSf.documents[1].pcbDrawing = {annotations: {"components/data#1": []}};
  const sfRes = aSf.receive(bSf.commit(pbSf), {author: "pB"});
  const localSf = clone(sfBase);
  aSf.patch(localSf, sfRes.touched);
  assert.equal(localSf.documents[1].pcbDrawing.sourceFill, true, "local sourceFill preserved on patch");
  assert.equal(localSf.documents[1].pcbDrawing.pours.length, 1, "local sourceFill pours preserved on patch");
  assert.equal(localSf.documents[1].sourcePourSignature, "abcdef0123456789", "local sourcePourSignature preserved on patch");

  // (c) sourceFill: true WITH sourceHatchSignature preserves both for valid hatched pours.
  const hatchBase = fixture();
  hatchBase.documents[1].items.push(
    {id: "poly-h", kind: "polygon", layer: "Top", net: "GND", points: [[0, 0], [10, 0], [10, 10]]},
    {id: "trk-h", kind: "track", layer: "Top", net: "GND", width: 0.2, points: [[1, 1], [9, 1]], sourcePour: "poly-h"}
  );
  hatchBase.documents[1].pcbDrawing = {annotations: {}, sourceFill: true, sourceHatchSignature: "1122334455667788"};
  const aHatch = C.create({replica: "pA", project: clone(hatchBase)});
  const bHatch = C.create({replica: "pB", snapshot: clone(aHatch.snapshot())});
  assert.equal(bHatch.project().documents[1].pcbDrawing.sourceFill, true, "sourceFill preserved when sourceHatchSignature is present");
  assert.equal(bHatch.project().documents[1].pcbDrawing.sourceHatchSignature, "1122334455667788", "sourceHatchSignature preserved");
  Waffle.validate(clone(bHatch.project()));
}
{
  // Pre-seqNo LIMITS.value guard: an oversized local value throws BEFORE advancing seqNo/clock/log/state.
  const base = fixture(), r = C.create({replica: "pL", project: clone(base)});
  const p1 = clone(r.project()); p1.name = "First";
  const b1 = r.commit(p1);
  assert.equal(b1.ops[0].n, 1);
  const vvBefore = clone(r.vv()), statsBefore = clone(r.stats()), canonBefore = C.canon(r.project());
  const huge = clone(r.project()); huge.name = "x".repeat(C.LIMITS.value + 32);
  assert.throws(() => r.commit(huge), /too large to share/, "oversized local value is rejected");
  assert.deepEqual(r.vv(), vvBefore, "rejected oversized value does not advance vv/seqNo");
  assert.equal(r.stats().clock, statsBefore.clock, "rejected oversized value does not advance clock");
  assert.equal(r.stats().log, statsBefore.log, "rejected oversized value does not append to log");
  assert.equal(C.canon(r.project()), canonBefore, "rejected oversized value leaves replica state untouched");
  // UTF-8 multi-byte string: UTF-16 .length (400,000) < 1 MiB, but UTF-8 byte length (1,200,002) > 1 MiB.
  const utf8Huge = clone(r.project()); utf8Huge.name = "中".repeat(400000);
  assert.ok(utf8Huge.name.length < C.LIMITS.value, "UTF-16 code-unit length is below limit");
  assert.throws(() => r.commit(utf8Huge), err => err.code === "value_limit" && /too large to share/.test(err.message), "multi-byte UTF-8 value exceeding 1 MiB is rejected");
  assert.deepEqual(r.vv(), vvBefore, "rejected UTF-8 oversized value does not advance vv/seqNo");
  assert.equal(r.stats().clock, statsBefore.clock, "rejected UTF-8 oversized value does not advance clock");
  // Multi-field add op where each field is < 1 MiB individually, but combined serialized op exceeds MAX_BODY (8 MiB).
  const multiFieldHuge = clone(r.project());
  const bigItem = {id: "big-item", kind: "text", x: 0, y: 0, text: "ok"};
  for (let i = 0; i < 9; i++) bigItem["extra" + i] = "a".repeat(950000);
  multiFieldHuge.documents[0].items.push(bigItem);
  assert.throws(() => r.commit(multiFieldHuge), err => err.code === "value_limit" && /too large to share/.test(err.message), "multi-field add op exceeding MAX_BODY is rejected before stamping");
  assert.deepEqual(r.vv(), vvBefore, "rejected multi-field add op does not advance vv/seqNo");
  assert.equal(r.stats().clock, statsBefore.clock, "rejected multi-field add op does not advance clock");
  const p2 = clone(r.project()); p2.name = "Second";
  const b2 = r.commit(p2);
  assert.equal(b2.ops[0].n, 2, "next valid edit continues with contiguous seqNo (no poisoned gap)");
}
{
  // ownClock rejoin: rejoined replica advances clock past ownClock so new writes strictly outrank prior writes.
  const base = fixture(), host = C.create({replica: "pH", project: clone(base)}), me = C.create({replica: "pR", snapshot: clone(host.snapshot())});
  const pm = clone(me.project()); pm.name = "Old write";
  host.receive(clone(me.commit(pm)), {author: "pR"});
  const prevSeq = me.vv().pR, prevClock = me.stats().clock;
  const rejoined = C.create({replica: "pR", snapshot: clone(host.snapshot()), ownSeq: prevSeq, ownClock: prevClock + 50});
  assert.ok(rejoined.stats().clock >= prevClock + 50, "ownClock raises the rejoined replica clock");
  const next = clone(rejoined.project()); next.name = "Rejoined write";
  const batch = rejoined.commit(next);
  assert.ok(batch.ops[0].ts.c > prevClock + 50 && batch.ops[0].n === prevSeq + 1, "rejoined op strictly outranks prior clock and sequence");
  host.receive(clone(batch), {author: "pR"});
  assert.equal(host.project().name, "Rejoined write");
}
{
  // merge() past LIMITS.gap & N4 FORMAT_KEYS owner protection on snapshot merge.
  const base = fixture(), currentFmt = WaffleFormat2.FORMAT;
  base.formatVersion = currentFmt;
  const host = C.create({replica: "pH", project: clone(base), owner: "pH"});
  const guest = C.create({replica: "pG", snapshot: clone(host.snapshot()), owner: "pH"});
  // Host advances more than LIMITS.gap (4096) edits ahead of guest.
  const target = C.LIMITS.gap + 20;
  for (let i = 1; i <= target; i++) {
    const p = clone(host.project());
    p.documents[1].items.find(x => x.id === "v1").x = 1 + (i % 50);
    host.commit(p, {recordUndo: false});
  }
  assert.ok(host.vv().pH > C.LIMITS.gap);
  assert.ok(guest.merge(clone(host.snapshot())).applied > 0, "merge() catches up past LIMITS.gap");
  assert.equal(guest.vv().pH, host.vv().pH);
  assert.equal(C.canon(guest.project()), C.canon(host.project()));
  // N4 FORMAT_KEYS on snapshot merge: non-owner formatVersion in a merged snapshot is filtered out.
  const rogue = C.create({replica: "pM", snapshot: clone(host.snapshot())});
  const pr = clone(rogue.project()); pr.formatVersion = "9.9"; pr.name = "Merged name";
  rogue.commit(pr);
  guest.merge(clone(rogue.snapshot()));
  assert.equal(guest.project().name, "Merged name", "non-format edits in merged snapshot apply");
  assert.equal(guest.project().formatVersion, currentFmt, "non-owner FORMAT_KEYS in merged snapshot are ignored (N4)");
}
{
  // historyTouches() inspects pending undo/redo targets without mutating stacks.
  const base = fixture(), r = C.create({replica: "pU", project: clone(base)});
  const p = clone(r.project()); item(p, "v1").x = 19;
  r.commit(p);
  const p2 = clone(r.project()); item(p2, "v1").x = 25;
  r.commit(p2);
  const seenUndo = [];
  r.historyTouches(false, (obj, k, v, prevV) => { seenUndo.push([obj?.id, k, v, prevV]); return false; });
  assert.deepEqual(seenUndo, [["v1", "x", 25, 19]], "historyTouches(false) reports pending undo field and author's prior value");
  assert.ok(r.canUndo() && !r.canRedo(), "historyTouches() does not pop undoStack");
  r.undo();
  const seenRedo = [];
  r.historyTouches(true, (obj, k, v, prevV) => { seenRedo.push([obj?.id, k, v, prevV]); return false; });
  assert.deepEqual(seenRedo, [["v1", "x", 25, 19]], "historyTouches(true) reports pending redo field and author's prior value");
  assert.ok(r.canUndo() && r.canRedo(), "historyTouches() does not pop redoStack");
}
{
  // Universal WaffleCommit held rollback (non-scoped, gesture, changedIds, and followers).
  require("../../app/kernel/trace/kernel-host.js");
  require("../../app/kernel/transactions/commit.js");
  require("../../app/kernel/transactions/headless-keeper.js");
  const KH = globalThis.WaffleKernelHost, Commit = globalThis.WaffleCommit, HK = globalThis.WaffleHeadlessKeeper;
  const proj = fixture(), pcb = proj.documents[1]; pcb.items = pcb.items.filter(i => i.kind !== "polygon");
  const heldIds = new Set(["v1"]);
  let guardObjectsOpts = null, guardDocOpts = null;
  KH.provide("collab", {
    guardDocument(id, opts) {
      guardDocOpts = opts;
      return id === "locked-doc" ? "Locked doc" : "";
    },
    guardObjects(ids, opts) {
      guardObjectsOpts = opts;
      if (ids == null) return heldIds.size ? "Alice is editing" : "";
      for (const id of ids) if (heldIds.has(id)) return "Alice is editing " + id;
      return "";
    }
  });
  let followerActive = false;
  Commit.follower({
    id: "test-held-follower", title: "Test follower", stage: "copy",
    reads: () => followerActive,
    settle(work) {
      if (!followerActive) return null;
      const via = work.project.documents[1].items.find(i => i.id === "v1");
      if (via) via.x = 999;
      return {did: 1, held: ["v1"]};
    }
  });
  try {
    const keeper = HK.inPlace(proj, () => []);
    // 1. Upfront refusal in begin() even when scoped is false.
    let ran = false;
    const r1 = Commit.run(keeper, () => { ran = true; }, {doc: pcb, items: ["v1"], scoped: false});
    assert.equal(r1.refused?.code, "held", "non-scoped commit with held items refuses upfront");
    assert.equal(guardObjectsOpts?.silent, true, "WaffleHeadlessKeeper passes {silent: true} to guardObjects");
    assert.equal(guardDocOpts?.silent, true, "WaffleHeadlessKeeper passes {silent: true} to guardDocument");
    assert.equal(ran, false);
    // 2. Gesture/non-scoped edit mutating unlocked t0 + held v1 (only t0 in touched): changedIds catches v1 and rolls back BOTH.
    const t0Before = clone(item(proj, "t0")), v1Before = clone(item(proj, "v1"));
    const work = Commit.begin(keeper, {doc: pcb, gesture: true});
    assert.ok(!work.refused);
    item(proj, "t0").width = 0.99;
    item(proj, "v1").x = 88;
    const r2 = Commit.finish(work, {touched: [item(proj, "t0")]});
    assert.equal(r2.refused?.code, "held", "gesture mutating a held object is refused via changedIds");
    assert.deepEqual(item(proj, "t0"), t0Before, "unlocked item rolled back atomically with held refusal");
    assert.deepEqual(item(proj, "v1"), v1Before, "held item rolled back atomically");
    // 3. Follower touching a held object rolls back both the primary edit and the follower's mutation.
    followerActive = true;
    const r3 = Commit.run(keeper, () => { item(proj, "t0").width = 0.77; }, {doc: pcb, documents: [pcb.id], touched: [item(proj, "t0")]});
    assert.equal(r3.refused?.code, "held", "follower touching a held item refuses the commit");
    assert.deepEqual(item(proj, "t0"), t0Before, "primary edit rolled back when follower hits a held object");
    assert.deepEqual(item(proj, "v1"), v1Before, "follower mutation rolled back atomically");
    // 4. Once released, the same edit commits cleanly.
    followerActive = false;
    heldIds.clear();
    const r4 = Commit.run(keeper, () => { item(proj, "t0").width = 0.77; }, {doc: pcb, documents: [pcb.id], touched: [item(proj, "t0")]});
    assert.equal(r4.refused, undefined);
    assert.equal(item(proj, "t0").width, 0.77);
  } finally {
    followerActive = false;
    KH.provide("collab", null);
  }
}

// ---- Additional Track A regressions: merge() local extra, LIMITS.authors via extra, sequence key rejection,
// pcbDrawing+sourcePourSignature atomic undo, sourceHatchSignature, WaffleCommit.judge()/cross-doc locks,
// and WaffleJournal same-length swap & .id rename ----
{
  // (a) CRDT merge() with pre-existing local `extra` entries whose clock/seq exceed incoming snap.clock.
  const base = fixture();
  const a = C.create({replica: "pA", project: clone(base)});
  const b = C.create({replica: "pB", snapshot: clone(a.snapshot())});
  // Receive an out-of-order op on `a` (n=25 without n=1..24) so `a` holds local extra "pX:25".
  a.receive({from: "pX", ops: [{t: "meta", k: "name", v: "From X25", ts: {c: 30, r: "pX"}, n: 25}]});
  assert.ok(a.snapshot().extra.includes("pX:25"), "local replica holds out-of-order extra entry");
  // `b` makes a single edit with low clock (snap.clock = 1 < 25).
  const pb = clone(b.project()); pb.documents[0].name = "Sheet B";
  b.commit(pb);
  const snapB = clone(b.snapshot());
  assert.ok(snapB.clock < 25, "incoming snapshot clock is below local extra sequence");
  const merged = a.merge(snapB);
  assert.ok(merged.applied > 0, "merge() must not reject pre-existing local extra against snap.clock");
  assert.ok(a.snapshot().extra.includes("pX:25"), "pre-existing local extra survives merge when not yet covered by snap.vv");
  assert.equal(a.project().documents[0].name, "Sheet B");
  // When an incoming snapshot bridges the gap (vv pX=24), local extra "pX:25" collapses into vv pX=25.
  const c = C.create({replica: "pC", project: clone(base)});
  for (let n = 1; n <= 24; n++) {
    c.receive({from: "pX", ops: [{t: "meta", k: "name", v: "X" + n, ts: {c: n, r: "pX"}, n}]});
  }
  a.merge(clone(c.snapshot()));
  assert.equal(a.vv().pX, 25, "local extra collapses into contiguous vv after merge bridges the gap");
  assert.ok(!a.snapshot().extra.includes("pX:25"));
  // Incoming snap.extra with n > snap.clock is still rejected.
  const badSnap = clone(b.snapshot());
  badSnap.extra.push("pEvil:" + (badSnap.clock + 10));
  assert.throws(() => a.merge(badSnap), /snapshot sequence/, "incoming snap.extra above snap.clock is still rejected");
}
{
  // (b) LIMITS.authors enforcement via `extra` in both receive() and snapshot/merge().
  const base = fixture();
  const r = C.create({replica: "p0", project: clone(base)});
  // Fill exactly LIMITS.authors distinct authors via out-of-order ops (extra entries).
  for (let i = 1; i <= C.LIMITS.authors; i++) {
    r.receive({from: "a" + i, ops: [{t: "meta", k: "name", v: "N" + i, ts: {c: 2, r: "a" + i}, n: 2}]});
  }
  const before = C.canon(r.project());
  assert.throws(
    () => r.receive({from: "aOverflow", ops: [{t: "meta", k: "name", v: "Over", ts: {c: 2, r: "aOverflow"}, n: 2}]}),
    /too many authors/,
    "receive() enforces LIMITS.authors when new authors arrive via extra"
  );
  assert.equal(C.canon(r.project()), before, "rejected author overflow leaves state unchanged");
  // Snapshot/merge author overflow combining vv + extra across distinct authors.
  const s = C.create({replica: "pS", project: clone(base)});
  for (let i = 1; i <= C.LIMITS.authors - 2; i++) {
    s.receive({from: "v" + i, ops: [{t: "meta", k: "name", v: "V" + i, ts: {c: 1, r: "v" + i}, n: 1}]});
  }
  const snap = clone(s.snapshot());
  snap.clock = Math.max(snap.clock, 10);
  // Add 3 more distinct authors via snap.extra so combined vv + extra exceeds LIMITS.authors.
  snap.extra.push("ex1:2", "ex2:2", "ex3:2");
  assert.throws(() => C.create({replica: "pLoad", snapshot: snap}), /snapshot size/, "load() enforces LIMITS.authors across vv + extra");
  const target = C.create({replica: "pT", project: clone(base)});
  assert.throws(() => target.merge(snap), /snapshot size/, "merge() enforces LIMITS.authors across vv + extra");
}
{
  // (c) Sequence key rejection for "id", "items", "$widget.prop.*", and "$widget.list.*" in ops and snapshots.
  const base = fixture(), r = C.create({replica: "pSeq", project: clone(base)});
  const before = C.canon(r.project());
  const badKeys = ["id", "items", "$widget.prop.foo", "$widget.list.rows"];
  let seq = 0;
  for (const k of badKeys) {
    const n = ++seq, c = n + 10;
    const opsToReject = [
      {t: "ins", o: "t0", k, e: c + ".m.0", v: [1, 2], ts: {c, r: "m"}, n},
      {t: "del", o: "t0", k, e: "0.~.0", ts: {c, r: "m"}, n},
      {t: "pset", o: "t0", k, e: "0.~.0", v: [1, 2], ts: {c, r: "m"}, n},
      {t: "add", o: "new-" + n, p: "doc-pcb", tag: c + "@m", pos: "V", s: {[k]: [[0, 0]]}, ts: {c, r: "m"}, n},
      {t: "undo", a: "ins", at: c - 1, on: false, o: "t0", k, e: (c - 1) + ".m.0", ts: {c, r: "m"}, n},
      {t: "undo", a: "del", at: c - 1, on: false, o: "t0", k, e: "0.~.0", ts: {c, r: "m"}, n},
      {t: "undo", a: "pset", at: c - 1, rank: null, on: false, o: "t0", k, e: "0.~.0", ts: {c, r: "m"}, n}
    ];
    for (const op of opsToReject) {
      assert.throws(() => r.receive({from: "m", ops: [op]}), /op key/, "rejected sequence op key " + op.t + "/" + (op.a || "") + ":" + k);
    }
    const snap = clone(r.snapshot());
    const row = snap.objs.find(([id]) => id === "t0");
    row[5].push([k, {e: [], w: [], y: [], t: []}]);
    assert.throws(() => C.create({replica: "pBadSnap", snapshot: snap}), /snapshot key/, "rejected snapshot sequence key: " + k);
  }
  assert.equal(C.canon(r.project()), before, "rejected sequence keys leave replica unchanged");
}
{
  // (d) pcbDrawing + sourcePourSignature coupled atomic undo/redo (ART_SIG).
  const artData = "A".repeat(91) + "=";
  const artRegion = {layer: "Top", net: "GND", bounds: [0, 0, 10, 10], count: 1, data: artData};
  const base = fixture();
  base.documents[1].sourcePourSignature = "0123456789abcdef";
  base.documents[1].pcbDrawing = {annotations: {"components/data#1": []}, pours: [artRegion]};
  const a = C.create({replica: "pA", project: clone(base)});
  const b = C.create({replica: "pB", snapshot: clone(a.snapshot())});
  // Peer A clears the imported static copper artwork and removes sourcePourSignature.
  const pa = clone(a.project());
  pa.documents[1].pcbDrawing = {annotations: {"components/data#1": []}};
  delete pa.documents[1].sourcePourSignature;
  const clearBatch = a.commit(pa);
  assert.ok(clearBatch && clearBatch.ops.every(op => op.k !== "sourcePourSignature"), "sourcePourSignature rides atomically inside pcbDrawing");
  b.receive(clone(clearBatch), {author: "pA"});
  assert.equal(b.project().documents[1].sourcePourSignature, undefined);
  assert.equal(b.project().documents[1].pcbDrawing.pours, undefined);
  A.validate(clone(b.project()));
  // Undo restores BOTH pcbDrawing.pours AND sourcePourSignature atomically on both peers.
  const undoBatch = a.undo();
  b.receive(clone(undoBatch), {author: "pA"});
  for (const r of [a, b]) {
    const doc = r.project().documents[1];
    assert.equal(doc.sourcePourSignature, "0123456789abcdef", "undo restores sourcePourSignature atomically with static artwork");
    assert.deepEqual(doc.pcbDrawing.pours, [artRegion], "undo restores static artwork pours");
    A.validate(clone(r.project()));
  }
  // Redo clears both again cleanly.
  const redoBatch = a.redo();
  b.receive(clone(redoBatch), {author: "pA"});
  for (const r of [a, b]) {
    const doc = r.project().documents[1];
    assert.equal(doc.sourcePourSignature, undefined, "redo clears sourcePourSignature atomically");
    assert.equal(doc.pcbDrawing.pours, undefined);
    A.validate(clone(r.project()));
  }
}
{
  // (e) sourceHatchSignature: patch clears stale local sourcePourSignature and itemDependent re-validates when hatched track is removed.
  const artData = "A".repeat(91) + "=";
  const liveRegion = {polygon: "poly-h", layer: "Top", net: "GND", bounds: [1, 1, 5, 5], count: 1, data: artData};
  const base = fixture();
  base.documents[1].items.push(
    {id: "poly-h", kind: "polygon", layer: "Top", net: "GND", points: [[0, 0], [10, 0], [10, 10]]},
    {id: "trk-h", kind: "track", layer: "Top", net: "GND", width: 0.2, points: [[1, 1], [9, 1]], sourcePour: "poly-h"}
  );
  const a = C.create({replica: "pA", project: clone(base)});
  const b = C.create({replica: "pB", snapshot: clone(a.snapshot())});
  // Peer B sets hatched sourceFill with sourceHatchSignature; local editor project on A holds local live pours + sourcePourSignature.
  const pb = clone(b.project());
  pb.documents[1].pcbDrawing = {annotations: {}, sourceFill: true, sourceHatchSignature: "1122334455667788"};
  const hatchBatch = b.commit(pb);
  const res = a.receive(clone(hatchBatch), {author: "pB"});
  const editorProj = clone(base);
  editorProj.documents[1].sourcePourSignature = "fedcba9876543210";
  editorProj.documents[1].pcbDrawing = {annotations: {}, pours: [liveRegion], pourSignatures: {"poly-h": "fedcba9876543210"}};
  a.patch(editorProj, res.touched);
  assert.equal(editorProj.documents[1].pcbDrawing.sourceHatchSignature, "1122334455667788", "patch adopts incoming sourceHatchSignature");
  assert.equal(editorProj.documents[1].pcbDrawing.sourceFill, true, "patch adopts sourceFill with sourceHatchSignature");
  assert.equal(editorProj.documents[1].sourcePourSignature, undefined, "patch removes stale local sourcePourSignature when hatched fill lands");
  A.validate(clone(editorProj));
  // Removing the hatched track while sourceHatchSignature remains triggers itemDependent document validation.
  const pbNoTrack = clone(b.project());
  pbNoTrack.documents[1].items = pbNoTrack.documents[1].items.filter(i => i.id !== "trk-h");
  const remTrack = b.commit(pbNoTrack);
  const remRes = a.receive(clone(remTrack), {author: "pB"});
  assert.ok(remRes.applied > 0);
  A.validate(clone(a.project()));
}
{
  // (f) WaffleCommit.judge(), document-metadata held-lock, and cross-doc locks (primary & follower).
  const KH = globalThis.WaffleKernelHost, Commit = globalThis.WaffleCommit, HK = globalThis.WaffleHeadlessKeeper;
  const proj = fixture(), sch = proj.documents[0], pcb = proj.documents[1];
  pcb.items = pcb.items.filter(i => i.kind !== "polygon");
  const heldIds = new Set(), lockedDocs = new Set();
  KH.provide("collab", {
    guardDocument(id) { return lockedDocs.has(id) ? "Bob is editing " + id : ""; },
    guardObjects(ids) {
      if (ids == null) return heldIds.size ? "Alice is editing" : "";
      for (const id of ids) if (heldIds.has(id)) return "Alice is editing " + id;
      return "";
    },
    lockedIds: () => [...heldIds]
  });
  let crossFollowerActive = false;
  Commit.follower({
    id: "test-cross-doc-follower", title: "Cross-doc test follower", stage: "copy",
    reads: () => crossFollowerActive,
    settle(work) {
      if (!crossFollowerActive) return null;
      const b = work.project.documents.find(d => d.id === "doc-pcb");
      if (b) b.name = "Follower Touched PCB";
      return {did: [{doc: b, changed: true}], touched: [{doc: b, fields: ["name"]}]};
    }
  });
  try {
    const differ = (was, now) => {
      const oldById = new Map((was?.documents || []).map(d => [d.id, d]));
      const changed = [];
      for (const d of now?.documents || []) {
        const prev = oldById.get(d.id);
        if (!prev || JSON.stringify(prev) !== JSON.stringify(d)) changed.push(d.id);
      }
      return changed;
    };
    const keeper = HK.inPlace(proj, differ);
    // 1. Document-level metadata mutation on a soft-locked document caught by diffProjectIds + WaffleHeadlessKeeper.
    heldIds.add(pcb.id);
    const pcbNameBefore = pcb.name;
    const metaRes = Commit.run(keeper, () => { pcb.name = "Renamed Locked Board"; }, {doc: pcb});
    assert.equal(metaRes.refused?.code, "held", "document metadata edit on soft-locked doc refuses via diffProjectIds");
    assert.equal(pcb.name, pcbNameBefore, "document metadata rolled back atomically");
    heldIds.clear();

    // 2. Undeclared cross-doc edit: declared on unlocked sch, mutates locked pcb -> refused & rolled back atomically.
    lockedDocs.add(pcb.id);
    const schNameBefore = sch.name, v1Before = item(proj, "v1").x;
    const crossRes = Commit.run(keeper, () => {
      sch.name = "Unlocked Sheet Change";
      item(proj, "v1").x = 444;
    }, {doc: sch, documents: [sch.id], touched: [{doc: sch, fields: ["name"]}]});
    assert.equal(crossRes.refused?.code, "closed", "undeclared cross-doc edit touching locked pcb is refused");
    assert.equal(sch.name, schNameBefore, "unlocked doc edit rolled back atomically on cross-doc lock refusal");
    assert.equal(item(proj, "v1").x, v1Before, "locked doc mutation rolled back atomically");

    // 3. Follower mutating locked pcb during an edit declared on unlocked sch -> refused & rolled back atomically.
    crossFollowerActive = true;
    const folRes = Commit.run(keeper, () => { sch.name = "Triggers Follower"; }, {doc: sch, documents: [sch.id], touched: [{doc: sch, fields: ["name"]}]});
    assert.equal(folRes.refused?.code, "closed", "follower touching locked doc refuses the commit");
    assert.equal(sch.name, schNameBefore, "primary edit rolled back when follower touches locked doc");
    assert.equal(pcb.name, pcbNameBefore, "follower mutation rolled back atomically");
    crossFollowerActive = false;

    // 4. WaffleCommit.judge() enforces closed documents and held objects.
    const mark1 = keeper.mark();
    item(proj, "v1").x = 555;
    assert.equal(Commit.judge(keeper, mark1)?.code, "closed", "judge() refuses mutation on locked document");
    keeper.putBack(mark1, "reject");

    // 5. Explicit documents: [] allows project/library-only edits while viewing a locked doc, while omitted documents checks [doc.id].
    const projNameBefore = proj.name;
    const projOnlyRes = Commit.run(keeper, () => { proj.name = "Renamed Project"; }, {doc: pcb, documents: [], touched: [{fields: ["name"]}]});
    assert.ok(!projOnlyRes.refused, "explicit documents: [] does not fall back to locked work.doc");
    assert.equal(proj.name, "Renamed Project");
    proj.name = projNameBefore;
    const omittedDocsRes = Commit.run(keeper, () => { proj.name = "Should Refuse"; }, {doc: pcb});
    assert.equal(omittedDocsRes.refused?.code, "closed", "omitted documents still checks work.doc upfront");
    assert.equal(proj.name, projNameBefore);

    // 6. Deleting a locked document without declaring it in documents is caught in finish() and judge().
    const delRes = Commit.run(keeper, () => {
      proj.documents = proj.documents.filter(d => d.id !== pcb.id);
    }, {doc: sch, documents: [sch.id]});
    assert.equal(delRes.refused?.code, "closed", "deleting a locked doc without naming it in documents is refused in finish()");
    assert.ok(proj.documents.some(d => d.id === pcb.id), "locked document deletion rolled back atomically");

    const delMark = keeper.mark();
    proj.documents = proj.documents.filter(d => d.id !== pcb.id);
    assert.equal(Commit.judge(keeper, delMark)?.code, "closed", "judge() detects deletion of a locked document");
    keeper.putBack(delMark, "reject");
    assert.ok(proj.documents.some(d => d.id === pcb.id));
    lockedDocs.clear();

    heldIds.add("v1");
    const mark2 = keeper.mark();
    item(proj, "v1").x = 666;
    assert.equal(Commit.judge(keeper, mark2)?.code, "held", "judge() refuses mutation on soft-locked object");
    keeper.putBack(mark2, "reject");
    heldIds.clear();

    const mark3 = keeper.mark();
    item(proj, "v1").x = 777;
    assert.equal(Commit.judge(keeper, mark3), null, "judge() accepts unlocked mutation");
    keeper.putBack(mark3, "reject");
  } finally {
    crossFollowerActive = false;
    KH.provide("collab", null);
  }
}
{
  // (g) WaffleJournal.changedIds(): same-length swap with onlyIds and in-place .id rename (shadow & log).
  const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal;
  const p = fixture(), board = p.documents[1];
  U.reset();
  const startPos = U.mark(p).pos;
  // Same-length swap: remove "t0" and push brand-new "t-swap" (items.length unchanged).
  const idx0 = board.items.findIndex(i => i.id === "t0");
  board.items.splice(idx0, 1);
  board.items.push({id: "t-swap", kind: "via", x: 1, y: 2, diameter: 0.6});
  assert.deepEqual(J.changedIds(startPos, ["t-swap"]), ["t-swap"], "same-length swap detects newly added id in onlyIds");
  assert.deepEqual(J.changedIds(startPos, ["t0"]), ["t0"], "same-length swap detects removed id in onlyIds");
  assert.deepEqual(J.changedIds(startPos, ["v1"]), [], "unchanged item is not reported by onlyIds");

  // Restore clean baseline, then rename an item's `.id` in place.
  U.reset();
  const p2 = fixture(), board2 = p2.documents[1];
  const pos2 = U.mark(p2).pos;
  const v1 = board2.items.find(i => i.id === "v1");
  v1.id = "v1-renamed";
  const allRenamed = new Set(J.changedIds(pos2));
  assert.ok(allRenamed.has("v1") && allRenamed.has("v1-renamed"), "in-place .id rename reports both old shadow id and new live id");
  assert.deepEqual(J.changedIds(pos2, ["v1"]), ["v1"], "onlyIds catches old shadow id after in-place .id rename");
  assert.deepEqual(J.changedIds(pos2, ["v1-renamed"]), ["v1-renamed"], "onlyIds catches new live id after in-place .id rename");
  // After recording the edit into the journal log, changedIds(pos2, ["v1"]) still reports the old shadow id from log record.
  J.record(p2, {doc: board2, items: [v1]});
  assert.deepEqual(J.changedIds(pos2, ["v1"]), ["v1"], "committed log entry retains old shadow id for changedIds(onlyIds)");
  assert.deepEqual(J.changedIds(pos2, ["v1-renamed"]), ["v1-renamed"], "committed log entry reports new live id for changedIds(onlyIds)");

  // Own-property `doc.pcbDrawing = undefined` mutation is detected by sameDocMeta in changedIds().
  U.reset();
  const p3 = fixture(), board3 = p3.documents[1];
  board3.pcbDrawing = {annotations: {note: "authored"}};
  const pos3 = U.mark(p3).pos;
  board3.pcbDrawing = undefined;
  assert.equal(Object.hasOwn(board3, "pcbDrawing"), true, "pcbDrawing remains an own property set to undefined");
  assert.ok(J.changedIds(pos3).includes(board3.id), "changedIds() detects doc.pcbDrawing = undefined own-property mutation");
  assert.deepEqual(J.changedIds(pos3, [board3.id]), [board3.id], "changedIds(onlyIds) detects doc.pcbDrawing = undefined");
  U.reset();
}
{
  // (h) WaffleUndoStore.seal(..., "synced"): flushes touch() edits before sealing AND runs compareAll across non-empty history.
  const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal;

  // Bug A: touch() followed by seal("synced") records the touched edit before sealing (with scoped sync, full === 0).
  U.reset();
  const pA = fixture(), bA = pA.documents[1];
  const histA = [], futA = [];
  U.mark(pA);
  const fullBeforeA = J.stats().full, scopedBeforeA = J.stats().scoped;
  const v1A = bA.items.find(i => i.id === "v1");
  v1A.x = 123;
  J.touch(pA, {doc: bA, items: [v1A]});
  U.seal(histA, futA, "synced");
  assert.equal(J.stats().full, fullBeforeA, "touch() + seal('synced') on empty history keeps fullSyncs at 0");
  assert.equal(J.stats().scoped, scopedBeforeA + 1, "touch() + seal('synced') flushes pending scoped touch before sealing");
  // Post-seal local edit + Undo must NOT revert v1A.x = 123.
  const mA = U.mark(pA);
  const t0A = bA.items.find(i => i.id === "t0");
  const t0Before = t0A.width;
  t0A.width = 0.99;
  J.record(pA, {doc: bA, items: [t0A]});
  U.checkpoint(histA, futA, mA, "post-seal");
  U.jump(histA, futA, U.mark(pA), -1);
  assert.equal(t0A.width, t0Before, "post-seal Undo reverts post-seal edit");
  assert.equal(v1A.x, 123, "post-seal Undo does not revert pre-seal touch() edit");

  // Unhinted touch() (dirty = true) followed by seal("synced") also records before sealing.
  U.reset();
  const pD = fixture(), bD = pD.documents[1];
  const histD = [], futD = [];
  U.mark(pD);
  const v1D = bD.items.find(i => i.id === "v1");
  v1D.y = 321;
  J.touch(pD);
  U.seal(histD, futD, "synced");
  const mD = U.mark(pD);
  const t0D = bD.items.find(i => i.id === "t0");
  t0D.width = 0.77;
  J.record(pD, {doc: bD, items: [t0D]});
  U.checkpoint(histD, futD, mD, "after-dirty-seal");
  U.jump(histD, futD, U.mark(pD), -1);
  assert.equal(v1D.y, 321, "unhinted touch() + seal('synced') is recorded before seal and preserved across post-seal Undo");

  // Bug B: non-empty local history with a pre-seal uncompared mutation runs compareAll ONCE on seal("synced"),
  // preventing the pre-seal mutation from leaking into post-seal Undo, while subsequent remote seals stay full === 0.
  U.reset();
  const pB = fixture(), bB = pB.documents[1];
  const histB = [], futB = [];
  const v1B = bB.items.find(i => i.id === "v1");
  const t0B = bB.items.find(i => i.id === "t0");
  const mB1 = U.mark(pB);
  v1B.x = 55;
  t0B.width = 0.88; // unhinted pre-seal mutation
  J.record(pB, {doc: bB, items: [v1B]});
  U.checkpoint(histB, futB, mB1, "local edit with missed hint");
  const fullBeforeSeal = J.stats().full;
  U.seal(histB, futB, "synced");
  assert.equal(J.stats().full, fullBeforeSeal + 1, "seal('synced') across non-empty history runs compareAll once");
  assert.equal(J.uncompared(), false, "compareAll clears uncompared");
  // Subsequent remote op on now-empty history stays O(touched) with fullSyncs === 0.
  const fullAfterFirstSeal = J.stats().full;
  v1B.x = 66;
  J.record(pB, {doc: bB, items: [v1B]});
  U.seal(histB, futB, "synced");
  assert.equal(J.stats().full, fullAfterFirstSeal, "subsequent seal('synced') on empty history keeps fullSyncs === 0");
  // Post-seal local edit + Undo does NOT revert pre-seal unhinted mutation t0B.width = 0.88.
  const mB2 = U.mark(pB);
  v1B.x = 77;
  J.record(pB, {doc: bB, items: [v1B]});
  U.checkpoint(histB, futB, mB2, "post-seal edit");
  U.jump(histB, futB, U.mark(pB), -1);
  assert.equal(v1B.x, 66, "post-seal Undo reverts only post-seal edit");
  assert.equal(t0B.width, 0.88, "pre-seal uncompared mutation is NOT reverted by post-seal Undo");
  U.reset();
}

console.log("collab-crdt: ok");
