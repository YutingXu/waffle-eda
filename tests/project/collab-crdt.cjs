"use strict";
// Real-time co-editing CRDT (collab-crdt.js): convergence, per-user undo, vertex sequences, untrusted ops, snapshots & bounded log.
const assert = require("node:assert/strict"); const H = require("../support/project-test.cjs");
const {clone, loadApp, rngTools, checkThrows, collabFixture: fixture, collabItem: item, collabChange: change, collabPair: pair} = H; loadApp("model", "format-2-codec", "collab-crdt");
const A = globalThis.Waffle, C = globalThis.WaffleCollabCRDT, R0 = rngTools(12345);
let uid = 0; const nid = p => p + "-" + (++uid), canon = r => C.canon(r.project()), via1 = p => item(p, "v1");
const rep = (replica, src, o) => C.create({replica, ...(src?.objs ? {snapshot: clone(src)} : {project: src}), ...o});
function edit(p) {
  const {rand, pick, int} = R0, docs = p.documents.filter(d => d.kind === "pcb" || d.kind === "schematic"), d = pick(docs), items = d.items;
  const pathItems = items.filter(i => Array.isArray(i.points)), r = rand();
  if (r < .14 && items.length) { const i = pick(items); if (i.points) i.points = i.points.map(([x, y]) => [x + 1, y]); else { i.x += int(-2, 2); i.y += 1; } return "move"; }
  if (r < .26) {
    const kind = d.kind === "pcb" ? "track" : "wire", pts = Array.from({length: int(2, 4)}, (_, k) => [int(0, 40), int(0, 40) + k]);
    items.splice(int(0, items.length), 0, {id: nid("n"), kind, points: pts, ...(kind === "track" ? {width: .2, layer: "Top"} : {})}); return "add";
  }
  if (r < .36 && items.length > 2) { items.splice(int(0, items.length - 1), 1); return "delete"; }
  if (r < .5 && pathItems.length) { const i = pick(pathItems); i.points.splice(int(1, i.points.length - 1), 0, [int(0, 50), int(0, 50)]); return "insert-vertex"; }
  if (r < .6 && pathItems.length) { const i = pick(pathItems); if (i.points.length > (i.kind === "polygon" ? 3 : 2)) i.points.splice(int(0, i.points.length - 1), 1); return "delete-vertex"; }
  if (r < .72 && pathItems.length) { const i = pick(pathItems), k = int(0, i.points.length - 1); i.points[k] = [i.points[k][0] + .5, i.points[k][1] - .5]; return "move-vertex"; }
  if (r < .78 && items.length > 1) { const [it] = items.splice(int(0, items.length - 1), 1); items.splice(rand() < .5 ? 0 : items.length, 0, it); return "reorder"; }
  if (r < .82) { d.name = pick(["Board", "Main", "Rev B", "Power"]) + " " + int(1, 9); return "rename"; } if (r < .86) { p.name = "Project " + int(1, 99); return "meta"; }
  if (r < .9) { const t = items.find(i => i.kind === "track"); if (t) { if (t.net) delete t.net; else t.net = "GND"; } return "field-delete"; }
  if (r < .93) {
    p.documents.splice(int(0, p.documents.length), 0,
      {id: nid("doc"), kind: "schematic", name: "Sheet " + int(1, 9), grid: 1.27, items: [{id: nid("w"), kind: "wire", points: [[0, 0], [1, 1]]}], outline: [], notes: []});
    return "add-doc";
  }
  if (r < .95 && p.documents.length > 3) {
    const ex = p.documents.filter(x => x.id !== "doc-sch" && x.id !== "doc-pcb"); if (ex.length) p.documents.splice(p.documents.indexOf(pick(ex)), 1); return "delete-doc";
  }
  if (r < .98) {
    const same = docs.filter(x => x !== d && x.kind === d.kind && x.items.length);
    if (same.length && items.length) { const [it] = items.splice(int(0, items.length - 1), 1); (it.kind !== "part" ? pick(same) : d).items.push(it); } return "move-between-docs";
  }
  const part = items.find(i => i.kind === "part"); if (part) part.value = pick(["1k", "4k7", "10k", "100k"]); return "part-value";
}

// ---- 1. Three-replica randomised convergence + any delivery order ----
function converge(seed, rounds, withUndo = false) {
  R0.reset(seed); const {rand, int, shuffle} = R0; const [base, ...R] = pair(fixture(), ["alice", "bob", "carol"]), inbox = [[], [], []], all = [], counts = {};
  for (let step = 0; step < rounds; step++) {
    const who = int(0, 2), r = R[who], p = clone(r.project()), draw = withUndo ? rand() : 1; const kind = draw < .5 && r.canRedo() ? "redo" : draw < .2 && r.canUndo() ? "undo" : edit(p);
    counts[kind] = (counts[kind] || 0) + 1; A.validate(clone(p)); const b = kind === "undo" ? r.undo() : kind === "redo" ? r.redo() : r.commit(p);
    if (b) {
      if (kind !== "undo" && kind !== "redo") assert.equal(canon(r), C.canon(p), kind); all.push(b);
      for (let k = 0; k < 3; k++) if (k !== who) { inbox[k].push(b); if (rand() < .05) inbox[k].push(clone(b)); }
    }
    for (let k = 0; k < 3; k++) if (inbox[k].length && rand() < .4)
      for (const m of shuffle(inbox[k]).slice(0, int(1, inbox[k].length))) { inbox[k].splice(inbox[k].indexOf(m), 1); R[k].receive(clone(m)); }
  }
  for (let k = 0; k < 3; k++) for (const m of shuffle(inbox[k])) R[k].receive(clone(m));
  const res = R.map(canon); assert.ok(res[0] === res[1] && res[1] === res[2], "seed " + seed); A.validate(JSON.parse(res[0]));
  const ops = all.flatMap(b => b.ops.map(op => ({from: b.from, ops: [op]})));
  for (let t = 0; t < 3; t++) { const f = rep("fresh" + t, base); for (const m of shuffle(ops)) f.receive(clone(m)); assert.equal(canon(f), res[0]); }
  const rev = rep("reverse", base); for (const m of [...all].reverse()) rev.receive(clone(m)); assert.equal(canon(rev), res[0]); return {counts, ops: ops.length};
}
{
  let total = 0; for (const seed of [1, 7, 42, 99, 2024, 31337]) total += converge(seed, 160).ops;
  for (const seed of [81, 104, 941]) { const r = converge(seed, 180, true); assert.ok(r.counts.undo && r.counts.redo); } assert.ok(total > 1000);
}

// ---- 2. Concurrent vertices, per-property LWW, and lost-edit reporting ----
{
  const [, a, b] = pair(); const ba = change(a, p => item(p, "poly").points.splice(1, 0, [5, -1]));
  const bb = change(b, p => { const poly = item(p, "poly"); poly.points.splice(3, 0, [-1, 5]); poly.points[2] = [11, 11]; }); a.receive(bb); b.receive(ba);
  assert.deepEqual(item(a.project(), "poly").points, [[0, 0], [5, -1], [10, 0], [11, 11], [-1, 5], [0, 10]]);
  assert.ok(canon(a) === canon(b) && bb.ops.some(op => op.t === "pset") && !bb.ops.some(op => op.t === "del"));
}
{
  const [, a, b] = pair(), ba = change(a, p => { via1(p).x = 7; }), bb = change(b, p => { via1(p).diameter = .8; }); a.receive(bb); b.receive(ba);
  assert.deepEqual([via1(a.project()).x, via1(a.project()).diameter, canon(a)], [7, .8, canon(b)]);
}
{
  for (let run = 0; run < 60; run++) {
    const names = ["a", "b", "c"], [, ...r] = pair(fixture(), names), said = [[], [], []], writes = [], mail = [];
    for (let step = 0; step < 40; step++) {
      const k = R0.int(0, 2), box = mail.filter(m => m.to === k);
      if (R0.rand() < .4 || !box.length) {
        const p = clone(r[k].project()), v = {n: writes.length, by: names[k]}, from = writes[p.documents[1].stackup?.n]; p.documents[1].stackup = {layers: [], ...v};
        const {ops: [op]} = r[k].commit(p), w = {...v, ts: op.ts, seen: new Set(from && [...from.seen, from.n])};
        writes.push(w); for (const to of [0, 1, 2]) if (to !== k) mail.push({to, w, batch: clone({ops: [op]})});
      } else {
        const m = box[0]; mail.splice(mail.indexOf(m), 1);
        for (const l of r[k].receive(m.batch, {author: m.w.by}).lost) { assert.deepEqual([l.o, l.k], ["doc-pcb", "stackup"]); said[k].push(l); }
      }
    }
    while (mail.length) { const m = mail.shift(); said[m.to].push(...r[m.to].receive(m.batch, {author: m.w.by}).lost); }
    assert.ok(canon(r[0]) === canon(r[1]) && canon(r[1]) === canon(r[2])); const over = (x, y) => x.ts.c > y.ts.c || x.ts.c === y.ts.c && x.ts.r > y.ts.r;
    for (const k of [0, 1, 2]) {
      const mine = writes.filter(w => w.by === names[k]); const want = mine.filter(w => writes.some(x => x.by !== w.by && over(x, w) && !x.seen.has(w.n))).map(w => w.n);
      const got = mine.filter(w => said[k].some(l => w.n <= l.after.n && (l.before === undefined || w.n > l.before.n))).map(w => w.n); for (const n of want) assert.ok(got.includes(n));
      assert.ok(new Set(said[k].map(l => l.after.n)).size === said[k].length && said[k].every(l => want.includes(l.after.n) && l.after.by === names[k]));
    }
  }
  const [base, a, b] = pair(), chDoc = (r, fn) => clone(change(r, p => fn(p.documents[1]))); chDoc(a, d => { d.grid = 2; d.items.find(i => i.id === "v1").x = 7; });
  const old = chDoc(b, d => { d.grid = 3; d.items.find(i => i.id === "v1").x = 8; }); for (const op of old.ops) delete op.base; assert.deepEqual(a.receive(old).lost, []);
  const [, host, guest] = pair(base, ["h", "g"]); host.receive(chDoc(guest, d => { d.grid = 5; })); chDoc(guest, d => { d.name = "Mine"; });
  for (let i = 0; i < 3; i++) chDoc(host, d => { d.name = "Theirs " + i; d.grid = 6; });
  assert.deepEqual(guest.merge(clone(host.snapshot())).lost.map(l => [l.k, l.after, l.by]), [["name", "Mine", "h"]]);
  assert.throws(() => a.receive({ops: [{...old.ops[0], n: 9, base: {c: "x"}}]}), /op clock/);
}

// ---- 3. Per-user undo, deletion ownership, snapshot replay, dependencies, legacy v1 & limits ----
function replay(base, batches, check) {
  const ops = batches.flatMap(b => b.ops);
  for (const order of [ops, [...ops].reverse(), R0.shuffle(ops)]) {
    let r = rep("observer", base); for (let i = 0; i < order.length; i++) { if (i === Math.floor(order.length / 2)) r = rep("observer", r.snapshot()); r.receive({ops: [order[i]]}); }
    A.validate(clone(r.project())); check(r);
  }
}
{
  const [, a, b, c] = pair(fixture(), ["a", "b", "c"]); const dropT0 = r => change(r, p => { p.documents[1].items = p.documents[1].items.filter(i => i.id !== "t0"); });
  const ba = dropT0(a); b.receive(ba); b.undo(); assert.ok(!item(b.project(), "t0")); const bc = dropT0(c), ua = a.undo();
  for (const r of [a, b, c]) { r.receive(ba); r.receive(bc); r.receive(ua); assert.ok(!item(r.project(), "t0")); }
  const uc = c.undo(); for (const r of [a, b, c]) { r.receive(uc); assert.ok(item(r.project(), "t0")); }
}
{
  const [, a, b] = pair(), ba = change(a, p => { via1(p).x = 20; }), bb = change(b, p => { item(p, "t1").width = .5; });
  a.receive(bb); b.receive(ba); const ua = a.undo(); assert.ok(ua?.ops.length); b.receive(ua);
  for (const r of [a, b]) assert.deepEqual([via1(r.project()).x, item(r.project(), "t1").width], [3, .5]); b.receive(a.redo()); assert.equal(via1(b.project()).x, 20);
  a.receive(change(b, p => { via1(p).x = 30; })); b.receive(a.undo()); assert.equal(via1(a.project()).x, 30);
  const ba3 = change(a, p => p.documents[1].items.push({id: "new-t", kind: "track", points: [[0, 0], [5, 0]], width: .2, layer: "Top"}));
  b.receive(ba3); a.receive(change(b, p => item(p, "new-t").points.splice(1, 0, [2, 2]))); b.receive(a.undo());
  for (const r of [a, b]) assert.deepEqual(item(r.project(), "new-t").points, [[0, 0], [2, 2], [5, 0]]);
}
{
  const [base, a, b] = pair(fixture(), ["zoe", "amy"]); const ed = (r, name, x) => change(r, p => { p.name = name; via1(p).x = x; item(p, "poly").points[0] = [x, x]; });
  const expect = (r, name, x) => assert.deepEqual([r.project().name, via1(r.project()).x, item(r.project(), "poly").points[0]], [name, x, [x, x]]);
  const mine = ed(a, "Zoe", 20), theirs = ed(b, "Amy", 40), undone = a.undo();
  a.receive(theirs); b.receive(mine); b.receive(undone); replay(base, [mine, theirs, undone], r => expect(r, "Amy", 40)); const later = ed(b, "Amy updated", 60), redone = a.redo();
  replay(base, [mine, theirs, undone, later, redone], r => expect(r, "Amy updated", 60));
  a.receive(later); b.receive(redone); const undoLater = b.undo(); a.receive(undoLater); expect(a, "Zoe", 20);
  replay(base, [mine, theirs, undone, later, redone, undoLater, a.undo()], r => expect(r, "Amy", 40));
}
{
  const [base, a, b] = pair();
  const created = change(a, p => {
    p.library.push({...clone(p.library[0]), id: "adopted-lib"});
    p.documents.push({...clone(p.documents[0]), id: "shared-sheet",
      items: [{id: "created-wire", kind: "wire", points: [[0, 0], [4, 0]]}, {id: "spare-wire", kind: "wire", points: [[0, 0], [0, 4]]}]});
  });
  b.receive(created);
  const adopted = change(b, p => { p.documents.at(-1).items.push({...clone(item(p, "p1")), id: "bob-part", def: "adopted-lib"}); item(p, "created-wire").points[1] = [8, 0]; });
  const withdrawn = a.undo();
  replay(base, [created, adopted, withdrawn], r => {
    const p = r.project();
    assert.ok(p.documents.some(d => d.id === "shared-sheet") && item(p, "bob-part").def === "adopted-lib" && p.library.some(d => d.id === "adopted-lib") && !item(p, "spare-wire"));
    assert.deepEqual(item(p, "created-wire").points, [[0, 0], [8, 0]]);
  });
  replay(base, [created, adopted, withdrawn, a.redo()], r => { assert.ok(item(r.project(), "spare-wire")); assert.deepEqual(item(r.project(), "created-wire").points, [[0, 0], [8, 0]]); });
}
{
  const [base, a, b] = pair(), added = change(a, p => item(p, "poly").points.splice(1, 0, [5, 1])); b.receive(added);
  const moved = change(b, p => { item(p, "poly").points[1] = [5, 3]; item(p, "poly").points.splice(2, 0, [7, 2]); }), undone = a.undo(), redone = a.redo();
  for (const ctrls of [[undone], [undone, redone]])
    replay(base, [added, moved, ...ctrls], r => assert.deepEqual(item(r.project(), "poly").points.slice(0, 4), [[0, 0], [5, 3], [7, 2], [10, 0]]));
  const cutA = change(a, p => item(p, "poly").points.splice(-1)), cutB = change(b, p => item(p, "poly").points.splice(-1)), uncutA = a.undo();
  replay(base, [added, moved, undone, redone, cutA, cutB, uncutA], r => assert.ok(!item(r.project(), "poly").points.some(p => p[0] === 0 && p[1] === 10)));
  replay(base, [added, moved, undone, redone, cutA, cutB, uncutA, b.undo()], r => assert.deepEqual(item(r.project(), "poly").points.at(-1), [0, 10]));
}
{
  const [base, a, b] = pair(); assert.ok(change(a, p => { p.name = "mine"; }) && change(b, p => { p.name = "other"; }));
  const startA = a.vv(), startB = b.vv(), snapA = clone(a.snapshot()), snapB = clone(b.snapshot()); assert.ok(a.merge(snapB).applied && b.merge(snapA).applied && !a.merge(snapB).applied);
  assert.deepEqual([a.project().name, b.project().name, a.since(startA), b.since(startB)], ["other", "other", null, null]);
  b.receive(a.undo()); assert.equal(b.project().name, "other"); a.receive(b.undo()); assert.equal(a.project().name, base.name);
  assert.throws(() => rep("a", a.snapshot()), /edits by this replica/); const restored = rep("a", a.snapshot(), {resume: true});
  assert.deepEqual([change(restored, p => { p.name = "restored"; }, {recordUndo: false}).ops[0].n, restored.undo(), restored.redo()], [(a.vv().a || 0) + 1, null, null]);
}
{
  const base = fixture(); base.library.push({id: "board-only", name: "Board only", footprint: clone(base.library[0].footprint)});
  const [, a, b] = pair(base), symbol = change(a, p => { p.library.at(-1).symbol = clone(p.library[0].symbol); }); b.receive(symbol);
  const part = change(b, p => p.documents[0].items.push({...clone(item(p, "p1")), id: "relying-on-symbol", def: "board-only"})), undone = a.undo();
  replay(base, [symbol, part, undone], r => assert.ok(item(r.project(), "relying-on-symbol")));
  const editor = clone(a.project()), related = a.receive(part); assert.ok(related.touched.has("board-only")); a.patch(editor, related.touched); assert.ok(editor.library.at(-1).symbol);
  b.receive(undone); const remove = change(b, p => { p.documents[0].items = p.documents[0].items.filter(it => it.id !== "relying-on-symbol"); });
  assert.ok(remove.related.includes("board-only")); replay(base, [symbol, part, undone, remove], r => assert.equal(r.project().library.at(-1).symbol, undefined));
}
{
  const [base, a, b] = pair(), added = change(a, p => item(p, "t0").points.push([5, 5])); b.receive(added);
  const cut = change(b, p => item(p, "t0").points.splice(0, 2)), undone = a.undo();
  replay(base, [added, cut, undone], r => assert.deepEqual(item(r.project(), "t0").points, [[3, 2], [5, 5]]));
  b.receive(undone); const more = change(b, p => item(p, "t0").points.push([8, 8]));
  assert.ok(more.related.includes("t0")); assert.deepEqual(item(b.project(), "t0").points, [[3, 2], [8, 8]]);
}
{
  const base = fixture(); base.documents.push({...clone(base.documents[1]), id: "other-board", items: []});
  const [, a, b] = pair(base), moved = change(a, p => { const items = p.documents[1].items; p.documents[2].items.push(items.splice(items.findIndex(i => i.id === "v1"), 1)[0]); });
  b.receive(moved); const updated = change(b, p => { via1(p).diameter = 1; }), undone = a.undo(), redone = a.redo();
  for (const [idx, hist] of [[1, [undone]], [2, [undone, redone]]])
    replay(base, [moved, updated, ...hist], r => assert.equal(r.project().documents[idx].items.find(i => i.id === "v1").diameter, 1));
}
{
  const legacy = clone(rep("a", fixture()).snapshot()), row = legacy.objs.find(([id]) => id === "v1");
  row[2] = []; row[3] = ["0@~"]; legacy.objs.find(([id]) => id === "poly")[5][0][1].e[0][4] = 1; const a = rep("a", legacy), old = canon(a);
  assert.ok(!via1(a.project())); assert.deepEqual(item(a.project(), "poly").points[0], [10, 0]); change(a, p => { p.name = "edit after join"; }); a.undo();
  assert.deepEqual([canon(a), canon(rep("b", a.snapshot()))], [old, old]);
}
{
  const a = rep("a", fixture()), kept = change(a, p => p.documents[1].items.push({...clone(via1(p)), id: "kept-by-host"}));
  const after = change(a, p => { p.name = "offline after checkpoint"; }); a.undo(); a.forgetHistoryThrough(kept.ops.at(-1).n);
  assert.ok(a.undo() === null && a.redo() && a.project().name === "offline after checkpoint" && a.undo() && item(a.project(), "kept-by-host"));
  a.forgetHistoryThrough(after.ops.at(-1).n); assert.equal(a.redo(), null);
}
{
  const [, a, b] = pair();
  for (const [r, actor, key] of [[a, "local-a", "localA"], [b, "local-b", "localB"]]) {
    r.receive({ops: Array.from({length: C.LIMITS.log + 1}, (_, i) => ({t: "meta", k: key, v: i, ts: {r: actor, c: i + 1}, n: i + 1}))}); assert.ok(r.trim() && r.since({}) === null);
  }
  change(a, p => { via1(p).x = 18; }); change(b, p => { via1(p).diameter = .9; }); const aB = clone(a.snapshot()), bB = clone(b.snapshot()); a.merge(bB); b.merge(aB);
  assert.deepEqual([canon(a), a.project().localA, a.project().localB], [canon(b), C.LIMITS.log, C.LIMITS.log]);
  b.receive(a.undo()); assert.deepEqual([via1(b.project()).x, via1(b.project()).diameter], [3, .9]);
}
{
  const r = rep("author", fixture()); for (let i = 1; i <= C.LIMITS.undo + 2; i++) change(r, p => { p.name = "name " + i; }); for (let i = 0; i < C.LIMITS.undo; i++) assert.ok(r.undo());
  assert.deepEqual([r.undo(), r.project().name, r.snapshot().meta.find(([k]) => k === "name")[1].writers.length], [null, "name 2", 2]);
}

// ---- 4. Untrusted ops, snapshots/log, in-place patch, scoped journal commit & audit ----
{
  const [, r, ok] = pair(fixture(), ["victim", "peer"]), before = canon(r), mOp = o => ({from: "m", ops: [{ts: {c: 5, r: "m"}, n: 1, ...o}]});
  for (const m of [mOp({t: "set", o: "v1", k: "__proto__", v: {polluted: 1}}),
    JSON.parse('{"from":"m","ops":[{"t":"set","o":"v1","k":"x","v":{"a":{"__proto__":{"polluted":1}}},"ts":{"c":5,"r":"m"},"n":1}]}'),
    mOp({t: "eval", o: "v1"}), mOp({t: "set", o: "v1", k: "x", v: 1, ts: {c: "5", r: "m"}}), mOp({t: "set", o: "v1", k: "x", v: "x".repeat(C.LIMITS.value + 10)}),
    {from: "m", ops: Array.from({length: C.LIMITS.ops + 1}, (_, i) => ({t: "pos", o: "v1", v: "V", ts: {c: i + 1, r: "m"}, n: i + 1}))},
    mOp({t: "ins", o: "t0", k: "points", e: "../x", v: [1, 1]}), mOp({t: "meta", k: "documents", v: []}),
    {ops: [{t: "undo", a: "ins", at: 1, on: false, o: "poly", k: "points", e: "1.someone-else.0", ts: {c: 5, r: "m"}, n: 1}]},
    {ops: [{t: "undo", a: "meta", at: 1, rank: 9, on: true, k: "name", v: "future", ts: {c: 5, r: "m"}, n: 1}]},
    {from: "m", ops: [{t: "set", o: "v1", k: "x", v: 1, ts: {c: 5, r: "m"}, n: 1}, {t: "set", o: "v1", k: "constructor", v: 1, ts: {c: 6, r: "m"}, n: 2}]}, "not a batch", {ops: "x"}
  ]) assert.throws(() => r.receive(m), /collaboration message/);
  assert.deepEqual([canon(r), ({}).polluted], [before, undefined]);
  const evil = {from: "m", ops: [{t: "set", o: "v1", k: "x", v: 1e12, ts: {c: 9, r: "m"}, n: 1}, {t: "set", o: "p1b", k: "def", v: "missing", ts: {c: 10, r: "m"}, n: 2}]};
  r.receive(clone(evil)); ok.receive(clone(evil)); const pr = r.project(); A.validate(clone(pr));
  assert.ok(!pr.documents[1].items.some(i => i.id === "v1" || i.id === "p1b") && C.canon(pr) === canon(ok) && r.stats().filtered >= 2);
  r.receive({from: "m", ops: [{t: "set", o: "v1", k: "x", v: 4, ts: {c: 11, r: "m"}, n: 3}]}); assert.equal(via1(r.project()).x, 4);
}
{
  R0.reset(5); const a = rep("a", fixture()); for (let i = 0; i < 40; i++) change(a, edit); const b = rep("b", a.snapshot()); assert.deepEqual([canon(b), b.vv()], [canon(a), a.vv()]);
  for (let i = 0; i < 10; i++) change(a, edit); const missing = a.since(b.vv()); assert.ok(missing.length > 0); b.receive({from: "a", ops: missing}); assert.equal(canon(b), canon(a));
  change(a, p => { p.name = "Offline A"; }); change(b, p => { p.documents[0].name = "Offline B"; });
  a.receive({from: "b", ops: b.since(a.vv())}); b.receive({from: "a", ops: a.since(b.vv())});
  assert.deepEqual([canon(a), a.project().name, a.project().documents[0].name], [canon(b), "Offline A", "Offline B"]); let trimmed = false;
  for (let i = 0; i < 400 && !trimmed; i++) {
    change(a, p => { const v = p.documents[1].items.find(x => x.kind === "via"); if (v) v.x = (v.x + 1) % 50; else edit(p); }); trimmed = a.trim() || trimmed;
  }
  for (let i = 0; i < C.LIMITS.log && !trimmed; i++) { change(a, p => { p.name = "n" + i; }); trimmed = a.trim(); }
  assert.ok(trimmed && a.stats().log <= C.LIMITS.log && a.since({a: 1}) === null && canon(rep("c", a.snapshot())) === canon(a));
}
{
  const [base, a, b] = pair(), ed = clone(base), keepT2 = item(ed, "t2"), keepDoc = ed.documents[0];
  const res = b.receive(change(a, p => {
    item(p, "t1").points.push([9, 9]); p.documents[1].items.push({id: "z", kind: "via", x: 1, y: 1, diameter: .5}); p.documents[1].items = p.documents[1].items.filter(i => i.id !== "v1");
  }));
  const obs = new Map(); b.patch(ed, res.touched, new Map([[base.documents[1].id, (bf, af) => obs.set((bf || af).id, [clone(bf), clone(af)])]]));
  assert.deepEqual([[...obs.keys()].sort(), obs.get("z")[0], obs.get("v1")[1], obs.get("t1")[1].points.length, C.canon(ed), item(ed, "t2"), ed.documents[0]],
    [["t1", "v1", "z"], null, null, obs.get("t1")[0].points.length + 1, canon(b), keepT2, keepDoc]);
}
{
  loadApp("undo-store"); const U = WaffleUndoStore, J = WaffleJournal, p = fixture(), [sheet, board] = p.documents, target = clone(p);
  const scoped = rep("mine", p), full = rep("mine", p), peer = rep("peer", p), keep = [target.library, target.documents[1].items, target.documents[0].items];
  U.reset(); U.mark(p); let cursor = J.itemEdits(p).cursor;
  const compare = () => {
    const range = J.itemEdits(p, cursor, true); cursor = range.cursor; const a = scoped.commit(p, {updates: range.updates}), b = full.commit(p); assert.deepEqual(a, b);
    if (a) { peer.patch(target, peer.receive(a, {author: "mine"}).touched); assert.equal(peer.receive(a, {author: "mine"}).applied, 0); }
    assert.deepEqual([scoped.vv(), scoped.raw(), target], [peer.vv(), full.raw(), scoped.project()]); return range.updates;
  };
  const trk = board.items[2], w0 = sheet.items[0], v = board.items.at(-1);
  v.x += 1; J.record(p, {doc: board, items: [v]}); trk.points.splice(1, 0, [2, 3], [3, 4]); J.record(p, {doc: board, items: [trk]});
  w0.points.splice(1, 1); J.record(p, {doc: sheet, items: [w0]}); v.x += 1; J.record(p, {doc: board, items: [v]});
  assert.deepEqual([compare().length, target.library, target.documents[1].items, target.documents[0].items, compare()], [3, ...keep, []]);
  const incoming = change(peer, q => { q.documents[0].items[2].points[0][1] += 2; }), received = scoped.receive(incoming, {author: "peer"}); full.receive(incoming, {author: "peer"});
  const effect = scoped.preparePatch(p, received.touched); assert.deepEqual(effect.scopes.map(s => [s.doc.id, s.items.map(it => it.id)]), [[sheet.id, [sheet.items[2].id]]]);
  effect.apply(); J.record(p, effect.scopes); cursor = J.itemEdits(p).cursor; peer.patch(target, peer.touches(incoming));
  for (const act of ["undo", "redo"]) {
    const a = scoped[act](), b = full[act](); assert.deepEqual(a, b);
    scoped.patch(p, scoped.touches(a)); J.record(p); cursor = J.itemEdits(p).cursor; peer.patch(target, peer.receive(a).touched);
    assert.deepEqual([scoped.raw(), target, target.documents[0].items[2]], [full.raw(), p, peer.project().documents[0].items[2]]);
  }
  v.y += 3; J.record(p, {doc: board, items: [v]}); const saved = clone(p), rg = J.itemEdits(p, cursor); v.y += 99;
  assert.deepEqual(scoped.commit(p, {updates: rg.updates}), full.commit(saved)); v.y -= 99; cursor = rg.cursor;
  board.items.reverse(); J.record(p); const reord = J.itemEdits(p, cursor); cursor = reord.cursor;
  assert.deepEqual([reord.updates, reord.structure.map(s => [s.doc, s.removed.length, s.added.length])], [[], [[board.id, 0, board.items.length]]]);
  assert.deepEqual(scoped.commit(p, {updates: reord.updates, structure: reord.structure}), full.commit(p));
  for (const mut of [() => { p.componentFamilies = [{id: "family"}]; }, () => { p.parameters = {test: "changed"}; }, () => { sheet.name += " renamed"; }]) {
    mut(); J.record(p); const r2 = J.itemEdits(p, cursor); cursor = r2.cursor; assert.equal(r2.updates, null); assert.deepEqual(scoped.commit(p, {updates: r2.updates}), full.commit(p));
  }
  const m = U.mark(p); v.x += 1; J.record(p, {doc: board, items: [v]}); const abandoned = J.itemEdits(p).cursor;
  U.rollback(m); v.y += 1; J.record(p, {doc: board, items: [v]}); assert.equal(J.itemEdits(p, abandoned).updates, null); U.reset();
}
{
  const U = WaffleUndoStore, J = WaffleJournal, p = fixture(), board = p.documents[1], seen = clone(p); const a = rep("alice", p), b = rep("bob", p);
  U.reset(); U.mark(p); const cursor = J.itemEdits(p).cursor, quiet = via1(p), hinted = item(p, "p1b");
  H.withGlobals({ATRIUM_UNDO_VERIFY: false}, () => {
    quiet.x += 5; hinted.x += 1; J.record(p, {doc: board, items: [hinted]}); const rg = J.itemEdits(p, cursor, true), sent = a.commit(p, {updates: rg.updates, structure: rg.structure});
    assert.deepEqual(sent.ops.map(o => o.o), ["p1b"]); b.patch(seen, b.receive(sent, {author: "alice"}).touched); assert.notEqual(via1(b.project()).x, quiet.x);
    const repair = a.audit(p); assert.deepEqual(repair.ops.map(o => [o.t, o.o, o.k]), [["set", "v1", "x"]]);
    b.patch(seen, b.receive(repair, {author: "alice"}).touched); assert.equal(a.audit(p), null); const {audits, repairs, repairedOps} = a.stats();
    assert.deepEqual([canon(b), C.canon(seen), {audits, repairs, repairedOps}], [C.canon(p), C.canon(p), {audits: 2, repairs: 1, repairedOps: 1}]);
  });
  U.reset();
}

// ---- 5. Fractional keys, authorship, counters, format compatibility & trim(keep) ----
{
  const [base, a, b] = pair(fixture(), ["alice", "bob"]), mkVia = id => ({id, kind: "via", x: 4, y: 5, diameter: .8});
  const first = change(a, p => p.documents[1].items.push(mkVia("alice-via"))), second = change(b, p => p.documents[1].items.push(mkVia("bob-via")));
  assert.equal(first.ops[0].pos, second.ops[0].pos); b.receive(first); a.receive(second); assert.equal(b.commit(b.project()), null);
  const p = b.project(), items = p.documents[1].items; items.find(v => v.id === "bob-via").x++; assert.deepEqual(b.diff(p).map(o => o.t), ["set"]);
  items.splice(items.findIndex(v => v.id === "bob-via"), 0, ...Array.from({length: 1500}, (_, i) => mkVia("pasted-" + i))); a.receive(b.commit(p)); assert.equal(canon(a), C.canon(p));
  let lo = "", hi = null; for (let i = 0; i < 200; i++) { const k = C.between(lo, hi); assert.ok(k > lo && (hi == null || k < hi)); if (i % 2) lo = k; else hi = k; }
  const keys = C.spread(1000); for (let i = 1; i < keys.length; i++) assert.ok(keys[i] > keys[i - 1]);
  for (const [l, h] of [["1", "10"], ["1", "100"], ["1", "1"], ["2", "1"], ["", "0"]]) assert.throws(() => C.between(l, h), RangeError);
  const mkPair = (l, h) => {
    const [, x, y] = pair(base, ["alice", "bob"]), batch = clone(change(y, q => q.documents[1].items.push(mkVia("lo"), mkVia("hi"))));
    const adds = batch.ops.filter(o => o.t === "add"); adds[0].pos = l; adds[1].pos = h; return {a: x, batch};
  };
  for (const bad of ["10", "0", "V0"]) { const {a: x, batch} = mkPair("1", bad); assert.throws(() => x.receive(batch), /op pos/); }
  const {a: x, batch} = mkPair("1", "2"); x.receive(batch); const px = x.project(); px.documents[1].items.splice(px.documents[1].items.findIndex(v => v.id === "hi"), 0, mkVia("between"));
  assert.ok(x.commit(px).ops.some(o => o.t === "add" && o.o === "between" && o.pos > "1" && o.pos < "2")); const snap = clone(x.snapshot()), row = snap.objs.find(o => o[0] === "hi");
  row[6] = {...row[6], v: "10", ...(row[6].writers && {writers: row[6].writers.map(w => ({...w, v: "10"}))})}; assert.throws(() => rep("carol", snap), /snapshot pos/);
}
{
  const [, a, b] = pair(fixture(), ["alice", "bob"]), batch = change(a, p => { p.name = "by alice"; via1(p).x = 7; });
  const forged = clone(batch); forged.from = "mallory"; for (const op of forged.ops) op.ts.r = "mallory";
  const stolen = clone(a.undo()); stolen.from = "bob"; for (const op of stolen.ops) op.ts.r = "bob";
  const added = clone(change(a, p => p.documents[1].items.push({id: "v-new", kind: "via", x: 1, y: 1, diameter: .6}))); added.ops.find(op => op.t === "add").tag = "1@bob";
  const ins = clone(change(a, p => item(p, "t1").points.splice(1, 0, [9, 9]))); ins.ops.find(op => op.t === "ins").e = "99.bob.0";
  checkThrows([[() => b.receive(clone(batch), {author: "mallory"}), /someone else|sender/], [() => b.receive(clone(forged), {author: "eve"}), /someone else|sender/],
    [() => b.receive(clone(stolen), {author: "mallory"}), /someone else|sender/], [() => b.receive(added), /op tag/], [() => b.receive(ins), /op element/]]);
  b.receive(clone(batch), {author: "alice"}); assert.equal(b.project().name, "by alice");
}
{
  const [, a, b] = pair(fixture(), ["alice", "bob"]), meta = (r, c, n) => ({ops: [{t: "meta", k: "name", v: "x", ts: {r, c}, n}]});
  checkThrows([[() => b.receive({from: "alice", ...meta("alice", C.LIMITS.skew + 50, 1)}, {author: "alice"}), /clock too far ahead/],
    [() => b.receive({from: "alice", ...meta("alice", 2 ** 53 - 1, 1)}, {author: "alice"}), /clock/],
    [() => b.receive(meta("alice", 5, C.LIMITS.gap + 10)), /sequence out of range/], [() => b.receive(meta("bob", 5, 3)), /sequence out of range/]]);
  assert.equal(b.stats().clock, 0); const snap = clone(a.snapshot()), mine = clone(snap), crowd = clone(snap);
  mine.vv.push(["bob", 40]); crowd.vv = Array.from({length: C.LIMITS.authors + 1}, (_, i) => ["r" + i, 1]);
  checkThrows([[() => b.merge({...clone(snap), clock: C.LIMITS.skew * 3}), /clock too far ahead/], [() => b.merge(mine), /sequence/],
    [() => b.merge(crowd), /too many authors|snapshot size/], [() => rep("bob", mine), /edits by this replica|snapshot sequence/],
    [() => b.receive({ops: Array.from({length: C.LIMITS.authors + 1}, (_, i) => ({t: "meta", k: "k" + (i % 5), v: i, ts: {r: "w" + i, c: i + 1}, n: 1}))}), /too many authors/]]);
  assert.deepEqual([b.stats().clock, b.vv()], [0, {}]);
}
{
  const base = fixture(), host = rep("host", clone(base)), editors = [];
  for (let i = 0; i < 33; i++) {
    const author = "writer-" + String(i).padStart(2, "0"), replica = rep(author, clone(base));
    host.receive(change(replica, p => { via1(p).x = 1000 + i; }), {author}); editors.push({author, replica});
  }
  assert.equal(via1(host.project())?.x, 1032); for (const {author, replica} of editors.slice(0, -1)) host.receive(replica.undo(), {author}); assert.equal(via1(host.project())?.x, 1032);
  const restored = rep("restored", host.snapshot()); assert.equal(via1(restored.project())?.x, 1032);
  const {author, replica} = editors.at(-1), undo = replica.undo(); host.receive(undo, {author}); restored.receive(undo, {author});
  assert.deepEqual([via1(host.project())?.x, via1(restored.project())?.x], [via1(base).x, via1(base).x]);
}
{
  const base = fixture(), W = C.LIMITS.authors;
  const ops = Array.from({length: W}, (_, i) => ({from: "w" + i, ops: [{t: "set", o: "v1", k: "x", v: i, ts: {r: "w" + i, c: 1 + (i * 7) % W}, n: 1}]}));
  const reps = [0, 1, 2].map(k => rep("obs" + k, base)); reps[0].receive({ops: ops.flatMap(b => b.ops)}); for (const b of R0.shuffle(ops)) reps[1].receive(clone(b), {author: b.from});
  for (const b of [...ops].reverse()) reps[2].receive(clone(b), {author: b.from});
  const states = reps.map(r => C.canon(r.snapshot().objs.find(o => o[0] === "v1")[4].find(([k]) => k === "x")[1]));
  assert.ok(states[0] === states[1] && states[1] === states[2] && JSON.parse(states[0]).writers.length === W + 1 && W + 1 <= C.LIMITS.writers);
  assert.equal(new Set(reps.map(r => via1(r.project()).x)).size, 1); const snap = clone(rep("pMAL", fixture()).snapshot()); snap.vv.push(["pHOST", 2 ** 40]);
  assert.throws(() => rep("pGUEST", snap), /snapshot sequence/);
}
{
  const base = fixture(), current = WaffleFormat2.FORMAT, [ma, mi] = current.split(".").map(Number), future = ma + "." + (mi + 1);
  base.formatVersion = future; base.documents[1].items.push({id: "holo-1", kind: "hologram", x: 1, y: 2, glow: 3});
  base.documents.push({id: "doc-harness", kind: "harness", name: "Harness", items: [{id: "wire-h1", kind: "harnesswire", gauge: 22}]});
  const newer = rep("pNEW", clone(base), {validate: null}), older = rep("pCUR", newer.snapshot()), view = clone(older.project());
  assert.ok(!view.documents.some(d => d.id === "doc-harness") && !item(view, "holo-1") && view.formatVersion === future && older.hiddenCount() >= 2);
  via1(view).x = 42; view.name = "Edited in the current format"; const ops = older.commit(view);
  assert.deepEqual([...new Set(ops.ops.map(op => op.t))].sort(), ["meta", "set"]); assert.ok(!ops.ops.some(op => op.k === "atriumCompat"));
  newer.receive(clone(ops), {author: "pCUR"}); const full = newer.project();
  assert.deepEqual([item(full, "holo-1").glow, full.documents.find(d => d.id === "doc-harness").items[0].gauge, via1(full).x, full.name], [3, 22, 42, "Edited in the current format"]);
  older.receive(clone(change(newer, p => { item(p, "holo-1").glow = 9; })), {author: "pNEW"});
  const seen = older.project(), saved = rep("pREJOIN", older.snapshot(), {validate: null}).project();
  assert.ok(item(saved, "holo-1").glow === 9 && saved.documents.some(d => d.id === "doc-harness") && older.commit(clone(seen)) === null); const b2 = fixture(); b2.formatVersion = current;
  const host = rep("pH", clone(b2), {owner: "pH"}), guest = rep("pG", host.snapshot(), {owner: "pH"}), other = rep("pO", host.snapshot(), {owner: "pH"});
  const gb = change(guest, p => { p.formatVersion = "3.0"; p.name = "renamed by guest"; }); host.receive(clone(gb), {author: "pG"}); other.receive(clone(gb), {author: "pG"});
  for (const r of [host, guest, other]) assert.deepEqual([r.project().formatVersion, r.project().name], [current, "renamed by guest"]);
  guest.receive(clone(change(host, p => { p.formatVersion = future; })), {author: "pH"}); assert.equal(guest.project().formatVersion, future);
  const q = clone(b2); q.formatVersion = future; q.documents[1].items.push({id: "odd", kind: "hologram"}); const n = rep("pN", q, {validate: null}), viewer = rep("pV", n.snapshot());
  assert.equal(viewer.hiddenCount(), 1); n.receive(clone(viewer.discardHidden()), {author: "pV"}); assert.ok(!item(n.project(), "odd") && viewer.hiddenCount() === 0);
}
{
  const host = rep("pH", fixture()), me = rep("pR", host.snapshot()); host.receive(clone(change(me, p => { p.name = "mine"; })), {author: "pR"}); const made = me.vv().pR;
  assert.throws(() => rep("pR", host.snapshot()), /edits by this replica/); const again = rep("pR", host.snapshot(), {ownSeq: made}), next = change(again, p => { p.name = "mine again"; });
  assert.equal(next.ops[0].n, made + 1); host.receive(clone(next), {author: "pR"}); assert.equal(host.project().name, "mine again");
}
{
  const host = rep("pH", fixture({extraVias: 4300})), guest = rep("pG", host.snapshot());
  host.receive(clone(change(guest, p => { p.name = "seen by host"; })), {author: "pG"}); const acked = host.vv().pG;
  guest.receive(clone(change(host, p => { via1(p).x = 7; })), {author: "pH"}); const twin = rep("pG", guest.snapshot(), {resume: true});
  const dropKv = r => change(r, p => { p.documents[1].items = p.documents[1].items.filter(i => !/^kv/.test(i.id)); }); const away = dropKv(guest), before = guest.stats().log;
  assert.ok(away.ops.length > C.LIMITS.log && guest.unsent(acked).ops === away.ops.length && guest.unsent(acked).bytes > away.ops.length * 20);
  assert.ok(guest.trim(acked) && guest.stats().log === away.ops.length && guest.since({pH: 0}) === null && before > guest.stats().log); const mine = guest.since({pG: acked}, "pG");
  assert.ok(mine.length === away.ops.length && mine.every(op => op.ts.r === "pG")); host.receive({from: "pG", ops: clone(mine)}, {author: "pG"});
  assert.deepEqual([host.vv().pG, canon(host)], [guest.vv().pG, canon(guest)]);
  assert.ok(guest.trim(host.vv().pG) && guest.stats().log <= C.LIMITS.log >> 1 && guest.unsent(host.vv().pG).ops === 0);
  assert.ok(dropKv(twin) && twin.trim() && twin.since({pG: acked}, "pG") === null);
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
  loadApp("kernel-host", "commit", "headless-keeper");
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

  // Falsy metadata array elements (e.g. doc.origin = [0, 0]) do not falsely flag an untouched PCB.
  U.reset();
  const p4 = fixture(), sch4 = p4.documents[0], board4 = p4.documents[1];
  board4.origin = [0, 0];
  const pos4 = U.mark(p4).pos;
  sch4.items[0].points[0] = [9, 9];
  const ch4 = J.changedIds(pos4);
  assert.ok(ch4.includes(sch4.items[0].id), "edited schematic item is reported");
  assert.ok(!ch4.includes(board4.id), "untouched PCB with origin: [0, 0] is NOT reported by changedIds()");
  assert.deepEqual(J.changedIds(pos4, [board4.id]), [], "untouched PCB with origin: [0, 0] is NOT reported by changedIds(onlyIds)");
  assert.deepEqual(J.changedIds(pos4, {documents: [board4.id]}), [], "untouched PCB with origin: [0, 0] is NOT reported by document-mode changedIds()");

  // In-place table cell mutation before sync() is detected by changedIds() (never bypassed by liveTables cache).
  U.reset();
  const p5 = fixture(), sch5 = p5.documents[0];
  const tbl = {id: "tbl1", kind: "textframe", x: 0, y: 0, width: 20, height: 10, widget: {type: "table", state: {tableVersion: 1, cells: [{row: 0, col: 0, text: "before"}]}}};
  sch5.items.push(tbl);
  const pos5 = U.mark(p5).pos;
  tbl.widget.state.cells[0].text = "mutated";
  assert.deepEqual(J.changedIds(pos5), ["tbl1"], "in-place table cell mutation before sync() returns ['tbl1']");
  assert.deepEqual(J.changedIds(pos5, ["tbl1"]), ["tbl1"], "in-place table cell mutation before sync() caught by onlyIds");
  assert.deepEqual(J.changedIds(pos5, {documents: id => id === sch5.id}), [sch5.id], "in-place table cell mutation caught by document-mode changedIds()");

  // Document-mode changedIds({documents}) catches item deletion inside a blocked doc without scanning unlocked docs.
  U.reset();
  const p5b = fixture(), sch5b = p5b.documents[0], board5b = p5b.documents[1];
  const pos5b = U.mark(p5b).pos;
  board5b.items = board5b.items.filter(i => i.id !== "v1");
  assert.deepEqual(J.changedIds(pos5b, {documents: id => id === board5b.id}), [board5b.id], "document-mode changedIds catches item deletion in blocked doc");
  assert.deepEqual(J.changedIds(pos5b, {documents: id => id === sch5b.id}), [], "document-mode changedIds ignores untouched doc");

  // Asymmetric samePcbDraw: doc.pcbDrawing = null -> doc.pcbDrawing = {} is detected by changedIds().
  U.reset();
  const p6 = fixture(), board6 = p6.documents[1];
  board6.pcbDrawing = null;
  const pos6 = U.mark(p6).pos;
  board6.pcbDrawing = {};
  assert.ok(J.changedIds(pos6).includes(board6.id), "doc.pcbDrawing = null -> {} is detected by changedIds()");
  assert.deepEqual(J.changedIds(pos6, [board6.id]), [board6.id], "doc.pcbDrawing = null -> {} is detected by changedIds(onlyIds)");
  J.record(p6);
  assert.ok(J.changedIds(pos6).includes(board6.id), "doc.pcbDrawing = null -> {} stays detected after sync()");
  assert.deepEqual(J.changedIds(pos6, {documents: [board6.id]}), [board6.id], "doc.pcbDrawing = null -> {} stays detected in document mode after sync()");
  // null -> delete (before and after sync)
  board6.pcbDrawing = null; J.record(p6);
  const pos6Del = U.mark(p6).pos;
  delete board6.pcbDrawing;
  assert.ok(J.changedIds(pos6Del).includes(board6.id), "doc.pcbDrawing = null -> delete is detected before sync()");
  assert.deepEqual(J.changedIds(pos6Del, {documents: [board6.id]}), [board6.id], "doc.pcbDrawing = null -> delete is detected in document mode before sync()");
  J.record(p6);
  assert.ok(J.changedIds(pos6Del).includes(board6.id), "doc.pcbDrawing = null -> delete stays detected after sync()");
  assert.deepEqual(J.changedIds(pos6Del, {documents: [board6.id]}), [board6.id], "doc.pcbDrawing = null -> delete stays detected in document mode after sync()");

  // WaffleCommit.diffProjectIds() skips derived PCB pour keys (pourUnverified, wafflePourUnverified1, importedPourSignature).
  const Commit = globalThis.WaffleCommit;
  const dWas = fixture(), dNow = clone(dWas);
  dNow.documents[1].pcbDrawing = {
    pourUnverified: ["poly"],
    wafflePourUnverified1: {format: "waffle.pour-unverified/1", owners: ["poly"]},
    importedPourSignature: "0123456789abcdef"
  };
  assert.deepEqual(Commit.diffProjectIds(dWas, dNow), [], "derived pourUnverified/wafflePourUnverified1/importedPourSignature do not report PCB in diffProjectIds()");
  H.withGlobals({WaffleCopper: undefined}, () => {
    assert.deepEqual(Commit.diffProjectIds(dWas, dNow), [], "fallback DERIVED_PCB_DRAWING matches WaffleCopper.isDerived() when WaffleCopper is unloaded");
  });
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
