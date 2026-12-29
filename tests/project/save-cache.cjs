"use strict";
// Save cache byte-identity, patches, chunks, large copper segments, scoped native folder saves,
// chunked autosave, and undo-journal certification. Runs under Node and JSC.
const assert = require("node:assert/strict"); const {loadApp, encode, decode, fakeIDB, fakeStorage, mulberry32} = require("../support/project-test.cjs");
loadApp("model", "parts", "eco", "save-cache", "project-session", "nav-common", "autosave", "undo-store"); require("../pcb/dense-board.js"); const ECO = WaffleECO, SC = WaffleSaveCache;
function apply(oldText, patch) {
  const old = encode(oldText), parts = []; let at = 0, size = 0;
  for (const [start, del, text] of patch.hunks) { assert.ok(start >= at && start + del <= old.length); parts.push(old.subarray(at, start), encode(text)); at = start + del; }
  parts.push(old.subarray(at)); const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); for (const p of parts) { out.set(p, size); size += p.length; }
  assert.deepEqual([old.length, out.length], [patch.size, patch.length]); return decode(out);
}

// Byte identity, patches, undo-style clone reuse, sliced jobs, chunks
{
  const S = SC.create(), sample = WaffleParts.example(), prev = S.state(sample); assert.deepEqual([S.text(prev), prev.total], [ECO.serialize(sample), encode(S.text(prev)).length]);
  const {d} = makeWaffleBenchmarkBoard(), big = WaffleParts.example(); big.documents.push(d); const b0 = S.state(big), ref = ECO.serialize(big); assert.equal(S.text(b0), ref);
  d.items[12800].points[0][0] += .1; const b1 = S.state(big), p1 = S.diff(b0, b1);
  assert.ok(S.text(b1) === ECO.serialize(big) && p1.hunks.length === 1 && p1.bytes < 1024 && apply(ref, p1) === S.text(b1));
  const S2 = SC.create(); S2.state(big); const copy = JSON.parse(JSON.stringify(big)), b2 = S2.state(copy); assert.deepEqual([S2.stats().made, S2.text(b2)], [0, ECO.serialize(copy)]);
  const j = S.job(big); let steps = 0; while (!j.step(.2)) steps++; assert.ok(steps > 1 && S.text(j.result()) === S.text(b1));
  const c0 = S.chunks(b1, null); c0.list.forEach((c, i) => { c.key = "k" + i; }); assert.equal(c0.list.map(c => S.chunkText(b1, c)).join(""), S.text(b1));
  d.items[100].x = (d.items[100].x ?? 0) + 1; const b3 = S.state(big), c1 = S.chunks(b3, c0); assert.ok(c1.list.filter(c => !c.key).length <= 2);
  d.items.splice(5000, 0, {id: "new-1", kind: "via", x: 1, y: 2, diameter: .6, drill: .3, layer: "Multi"});
  const b4 = S.state(big), c2 = S.chunks(b4, S.chunks(b3, c0)), p4 = S.diff(b3, b4);
  assert.ok(c2.list.filter(c => !c.key).length <= 3 && p4.bytes < 1024 && p4.hunks.length === 1 && apply(S.text(b3), p4) === ECO.serialize(big));
}

// Large stored copper segments, superseded large-text eviction, randomised awkward edits, alike-starting chunks
{
  const S = SC.create(), wide = "A".repeat(310000), odd = 'x"\\\n𝄞\ud800'.repeat(300);
  const regions = [{data: wide, bounds: [0, 0, 1, 1], polygon: "a"}, {data: "B".repeat(310000), polygon: "b"},
    {data: odd, "10": "ten", "2": "two", polygon: "odd"}, {data: "small", other: {b: .1234567891234567, a: 4}}, null];
  const p = {documents: [{pcbDrawing: {pours: regions}}]}, before = S.state(p), orig = ECO.serialize(p), oldChunks = S.chunks(before);
  assert.ok(S.text(before) === orig && before.segs.includes(wide) && S.stats().cacheChars < 16000); oldChunks.list.forEach((c, i) => { c.key = "k" + i; });
  regions[1].data = "C".repeat(310000); regions[2].polygon = "mutated"; const job = S.job(p); while (!job.step(0));
  const after = job.result(), patch = S.diff(before, after), want = ECO.serialize(p);
  assert.ok(S.text(after) === want && apply(orig, patch) === want && patch.bytes < 320000 && S.text(before) === orig);
  assert.ok(S.chunks(after, oldChunks).list.filter(c => !c.key).reduce((n, c) => n + c.bytes, 0) < 320000);
  const prior = S.chunks(after); prior.list.forEach((c, i) => { c.key = "m" + i; }); regions[0].bounds[0] = 1;
  assert.ok(S.chunks(S.state(p), prior).list.filter(c => !c.key).reduce((n, c) => n + c.bytes, 0) < 16000);
}
{
  const S = SC.create(), entry = {id: "old-drawing", values: Array.from({length: 4000}, (_, i) => i)};
  const p = {documents: [{items: [entry]}]}, before = S.state(p), orig = S.text(before); entry.values[2000] = -1;
  assert.deepEqual([S.stats().byText, apply(orig, S.diff(before, S.state(p)))], [1, ECO.serialize(p)]);
}
{
  let seed = 7; const rand = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const S = SC.create(), p = {name: "Rand ✓", version: 2, documents: [{id: "d", kind: "pcb", name: "B", items: [], rules: {clearance: .2, nested: {deep: [1, {b: 2, a: 1}]}}},
    {id: "s", kind: "schematic", name: "S", items: [], empty: {}, list: []}], library: [{id: "lib", pads: [{n: 1}, {n: 2}]}]};
  for (let i = 0; i < 60; i++) p.documents[i % 2].items.push({id: "i" + i, kind: "label", x: i, text: i % 7 ? "t" + i : 'Ωmega 𝄞 "q" \\ \n', extra: i % 5 ? undefined : null});
  let st = S.state(p), text = S.text(st); assert.equal(text, ECO.serialize(p));
  for (let round = 0; round < 300; round++) {
    const docItems = p.documents[rand(2)].items, k = rand(8);
    if (k === 0 && docItems.length) docItems.splice(rand(docItems.length), 1);
    else if (k === 1) docItems.splice(rand(docItems.length + 1), 0, {id: "n" + round, kind: "wire", points: [[rand(9), 1], [2, rand(9)]], z: "é" + round});
    else if (k === 2 && docItems.length > 2) { const a = rand(docItems.length), b = rand(docItems.length); [docItems[a], docItems[b]] = [docItems[b], docItems[a]]; }
    else if (k === 3) p.documents[0].rules.nested.deep.push(rand(100));
    else if (k === 4) p.name = "Rand " + round;
    else if (k === 5 && docItems.length) { const it = docItems[rand(docItems.length)]; it.fn = () => 1; it.u = undefined; it.later = round; }
    else if (k === 6) Object.assign(p, JSON.parse(JSON.stringify(p)));
    else if (docItems.length) docItems[rand(docItems.length)].x = rand(1000) / 7; const next = S.state(p), want = ECO.serialize(p);
    assert.deepEqual([S.text(next), apply(text, S.diff(st, next))], [want, want]); st = next; text = want;
  }
}
{
  const S = SC.create(), rows = Array.from({length: 40}, (_, k) => k % 2 ? {own: k, note: "y".repeat(110)} : {nets: ["A"]});
  const p = {documents: [{classes: rows}]}, first = S.state(p), c0 = S.chunks(first, null, {mask: 0xffffffff, maxBytes: 150});
  const starts = new Set(c0.list.map(c => first.ents[c.first + 1] || first.ents[c.first] || first.segs[c.first]));
  assert.ok(c0.list.length > 15 && starts.size < 5); c0.list.forEach((c, i) => { c.key = "k" + i; }); rows[21].own = -1;
  const next = S.state(p), c1 = S.chunks(next, c0, {mask: 0xffffffff, maxBytes: 150}); assert.ok(S.text(next) === ECO.serialize(p) && c1.list.filter(c => !c.key).length <= 1);
}

// Undo-journal-certified autosave passes
{
  const U = WaffleUndoStore, J = WaffleJournal;
  for (const [size, steps, seed, label] of [[5, 300, 3, "small"], [70, 120, 9, "thousands"]]) {
    const r = mulberry32(seed), pick = l => l[Math.floor(r() * l.length)], S = SC.create(); const {d} = makeWaffleBenchmarkBoard(size), sheet = Waffle.sheet("schematic", "Other");
    sheet.items.push({id: "s1", kind: "label", text: "A", x: 0, y: 0}); const p = {name: "Certified", documents: [d, sheet], library: []}, history = [], future = [];
    U.reset(); J.touch(p); J.sync(p); let uid = 0, read = 0, kept = 0;
    const ops = [["move", () => { const i = pick(d.items); if (i.points) i.points = i.points.map(q => [q[0] + .1, q[1]]); else i.x += .1; return [i]; }],
      ["two", () => { const a = pick(d.items), b = pick(d.items); a.note = "n" + (++uid); b.note = "m" + uid; return [a, b]; }], ["add", () => {
        const v = {id: "n" + (++uid), kind: "via", x: r() * 9, y: r() * 9, diameter: .6, drill: .3, layer: "Multi"};
        d.items.splice(Math.floor(r() * (d.items.length + 1)), 0, v); return [v];
      }], ["del", () => { if (d.items.length < 8) return undefined; const i = pick(d.items); d.items.splice(d.items.indexOf(i), 1); return [i]; }],
      ["rep", () => { const k = Math.floor(r() * d.items.length), was = d.items[k], now = {...was, note: "r" + (++uid)}; d.items[k] = now; return [was, now]; }],
      ["other", () => { sheet.items[0].text = "T" + (++uid); return null; }], ["field", () => { d.grid = pick([.5, 1, 2.54]); return null; }],
      ["undo", () => history.length ? (assert.ok(U.jump(history, future, U.mark(p), -1)), "jump") : undefined],
      ["redo", () => future.length ? (assert.ok(U.jump(history, future, U.mark(p), 1)), "jump") : undefined]];
    const pass = tag => {
      const job = S.job(p, {journal: true}); while (!job.step(.5)); assert.equal(S.text(job.result()), ECO.serialize(p), label + " " + tag);
      const st = S.stats(); read += st.nodes - st.certified; kept += st.certified; return st;
    };
    pass("first");
    for (let k = 0; k < steps; k++) {
      const [name, fn] = pick(ops), before = U.mark(p), told = fn(); if (told === undefined) continue; if (told !== "jump") U.checkpoint(history, future, before, name);
      if (Array.isArray(told) && r() < .6) J.record(p, {doc: d, items: told}); else J.record(p); if (r() < .3) continue; const st = pass(name + "#" + k);
      if (told !== "jump" && Array.isArray(told)) assert.ok(st.nodes - st.certified <= 12 + sheet.items.length);
    }
    assert.ok(kept > read * 3); U.reset();
  }
}
async function folderSaves() {
  const fixture = require("../support/native-save-session.cjs"); let rejectNext = false;
  const a = await fixture.open({name: "First", beforeCommit() { if (rejectNext) { rejectNext = false; throw Error("The expected file changed."); } }});
  const b = await fixture.open({name: "Second"});
  try {
    await a.session.activate("Control"); a.edit("Power", "UNSAVED"); a.edit("Control", "ACCEPTED"); rejectNext = true;
    await assert.rejects(a.session.save({documentId: "Control"}), /expected file changed/);
    assert.deepEqual([await a.read("Control.wsch"), a.session.modified("Power"), a.session.modified("Control")], [a.originals.get("Control.wsch"), true, true]);
    await a.session.save({documentId: "Control"});
    assert.deepEqual([a.session.modified("Power"), a.session.modified("Control"), a.commits.map(r => r.plan.map(row => row.path))], [true, false, [["Control.wsch"], ["Control.wsch"]]]);
    const row = a.commits[1].plan[0], committed = await a.read("Control.wsch");
    assert.deepEqual([row.expected, row.splice.base, row.splice.edits.length, WaffleFormat2.parse(committed).get("n").text],
      [WaffleFormat2.sha256(a.originals.get("Control.wsch")), row.expected, 1, "ACCEPTED"]);
    assert.throws(() => a.folder.host.folderCommit(a.commits[1]), /changed before Save/);
    assert.deepEqual([await a.read("Control.wsch"), await a.read("Power.wsch"), await a.read("First.waffle")], [committed, a.originals.get("Power.wsch"), a.originals.get("First.waffle")]);
    assert.throws(() => b.host.folderReadLease({grant: a.folder.grant}), /closed/); assert.deepEqual(await b.read("Control.wsch"), b.originals.get("Control.wsch"));
    a.edit("Control", "A SECOND REVISION"); await a.session.save({documentId: "Control"}); assert.equal(a.commits[2].plan[0].expected, WaffleFormat2.sha256(committed));
  } finally { await a.session.close(); await b.session.close(); }
  let release, enter; const held = new Promise(r => { release = r; }), entered = new Promise(r => { enter = r; });
  const prev = await fixture.open({name: "Previous", beforeCommit: async () => { enter(); await held; }}), next = await fixture.open({name: "Next"});
  try {
    prev.edit("Power", "PRIOR WINDOW"); const saving = prev.session.save({documentId: "Power"}); await entered;
    const closing = prev.session.close(); next.edit("Power", "CURRENT WINDOW"); await next.session.save({documentId: "Power"}); release(); assert.ok((await saving).saved); await closing;
    assert.equal(WaffleFormat2.parse(await next.read("Power.wsch")).get("n").text, "CURRENT WINDOW"); assert.notEqual(prev.commits[0].grant, next.commits[0].grant);
  } finally { release(); await prev.session.close(); await next.session.close(); }
}
async function autosave() {
  const {d} = makeWaffleBenchmarkBoard(80), p = WaffleParts.example(); p.name = "Chunky"; p.documents.push(d);
  const x0 = d.items[3000].x, idb = fakeIDB(), S = SC.create(); let clock = 1e12, rev = 1;
  const A = WaffleAutosave.create({indexedDB: idb, localStorage: fakeStorage(), now: () => clock, schedule: cb => cb(), serializer: S, locks: null});
  const host = {p, project: () => host.p, isDirty: () => true, revision: () => rev, info() {}, registerAction() {}, async replaceProject(q) { host.p = q; return true; }};
  A.attach(host); await A.boot(); const m1 = await A.save("auto", true), full = idb.chars; assert.ok(m1.keys?.length > 10 && full >= ECO.serialize(p).length);
  d.items[3000].x = 99; rev++; clock += 2 * 60000; const before = idb.chars, m2 = await A.save("auto", true), want = ECO.serialize(p), r2 = await A.read(m2.id);
  assert.ok(m2.id !== m1.id && idb.chars - before < full / 20 && A.stats().fresh === 1);
  assert.deepEqual([r2.meta.id, r2.text, await A.restore(m1.id, {force: true}), host.p.documents.at(-1).items[3000].x,
    await A.restore(m2.id, {force: true}), ECO.serialize(host.p)], [m2.id, want, true, x0, true, want]);
  await A.remove([m1.id]); const live = new Set((await A.list()).flatMap(m => m.keys || [])); for (const k of idb.data.get("data").keys()) assert.ok(live.has(k));
  assert.equal(await A.restore(m2.id, {force: true}), true);
}
require("../support/async-suite.cjs")(async () => { await folderSaves(); await autosave(); console.log("save-cache: ok"); });
