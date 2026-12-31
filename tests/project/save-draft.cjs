"use strict";
// Incremental recovery drafts (save-cache.js draft()) vs whole drafts (job/chunks/records).
// Run: node tests/project/save-draft.cjs [--quick]   (or scripts/test-jsc.sh save-draft)
const assert = require("node:assert/strict"), {loadApp, mulberry32} = require("../support/project-test.cjs"); loadApp("model", "parts", "eco", "save-cache", "undo-store");
require("../pcb/dense-board.js"); const ECO = WaffleECO, SC = WaffleSaveCache, U = WaffleUndoStore, J = WaffleJournal;
const quick = typeof process !== "undefined" && process.argv?.includes("--quick");
function run(size, steps, seed, label, options) {
  const r = mulberry32(seed), pick = l => l[Math.floor(r() * l.length)];
  const def = k => ({id: "def" + k, name: "Part " + k, state: "active", symbol: {pins: [{number: "1", name: "A"}]},
    footprint: {name: "FP" + k, pads: [{number: "1", x: 0, w: 1}, {number: "2", x: 2, w: 1}], shapes: k % 2 ? [] : [{kind: "line", points: [[0, 0], [k, 1]]}]}});
  const dated = {id: "dated", name: "Dated", footprint: {name: "FPD", meta: {a: 1, when: new Date(86400000)}, pads: [{number: "1", x: 0, w: 1}]}};
  const {d} = makeWaffleBenchmarkBoard(size), sheet = Waffle.sheet("schematic", "Other");
  for (let k = 0; k < 40; k++) sheet.items.push({id: "s" + k, kind: "label", text: "A" + k, x: k, y: 0});
  for (let k = 0; k < 6; k++) d.items.splice(Math.floor(d.items.length * k / 6), 0,
    {id: "long" + k, kind: "polygon", layer: "Top", net: "GND", points: Array.from({length: 160}, (_, j) => [j * 1.25, (j * 7919 % 13) * .5])});
  const p = {name: "Drafts", documents: [d, sheet], library: [{id: "lib", pads: [{n: 1}]}, ...Array.from({length: 30}, (_, k) => def(k)), dated]};
  const defs = () => p.library.slice(1, -1); U.reset(); J.touch(p); J.sync(p);
  const A = SC.create(options?.chunks), B = SC.create(options?.chunks), history = [], future = [], storedA = new Map();
  let uid = 0, drafts = 0, patched = 0, written = 0, prevA = null, prevB = null, keysA = 0, keysB = 0, items = true, itemDrafts = 0, unrecorded = 0;
  const list = () => r() < .2 ? sheet.items : d.items, docOf = its => its === d.items ? d : sheet;
  const fresh = its => its === d.items ? {id: "n" + (++uid), kind: "via", x: r() * 9, y: r() * 9, diameter: .6, drill: .3, layer: "Multi"}
    : {id: "n" + (++uid), kind: "label", text: "é𝄞" + uid, x: uid, y: 1};
  const ops = [["move", () => { const its = list(), i = pick(its); if (i.points) i.points = i.points.map(q => [q[0] + .1, q[1]]); else i.x += .1; return [docOf(its), [i]]; }],
    ["two change", () => { const a = pick(d.items), b = pick(d.items); a.note = "n" + (++uid); b.note = "m" + uid; return [d, [a, b]]; }],
    ["one comes anywhere", () => { const its = list(), v = fresh(its); its.splice(Math.floor(r() * (its.length + 1)), 0, v); return [docOf(its), [v]]; }],
    ["one comes first", () => { const its = list(), v = fresh(its); its.unshift(v); return [docOf(its), [v]]; }],
    ["one comes last", () => { const its = list(), v = fresh(its); its.push(v); return [docOf(its), [v]]; }],
    ["several come", () => { const its = list(), vs = [fresh(its), fresh(its), fresh(its)]; its.splice(Math.floor(r() * (its.length + 1)), 0, ...vs); return [docOf(its), vs]; }],
    ["one goes", () => { const its = list(); if (its.length < 8) return undefined; const i = pick(its); its.splice(its.indexOf(i), 1); return [docOf(its), [i]]; }],
    ["first goes", () => { const its = list(); return its.length < 8 ? undefined : [docOf(its), [its.shift()]]; }],
    ["last goes", () => { const its = list(); return its.length < 8 ? undefined : [docOf(its), [its.pop()]]; }],
    ["replaced under id", () => { const its = list(), k = Math.floor(r() * its.length), was = its[k], now = {...was, note: "r" + (++uid)}; its[k] = now; return [docOf(its), [was, now]]; }],
    ["two swap", () => {
      const its = list(); if (its.length < 3) return undefined; const a = Math.floor(r() * its.length), b = Math.min(its.length - 1, a + 1 + Math.floor(r() * 20));
      if (a === b) return undefined; [its[a], its[b]] = [its[b], its[a]]; return [docOf(its), [its[b], its[a]]];
    }], ["one moves far in the list", () => {
      const its = list(); if (its.length < 3) return undefined;
      const i = its.splice(Math.floor(r() * its.length), 1)[0]; its.splice(Math.floor(r() * (its.length + 1)), 0, i); return [docOf(its), [i]];
    }], ["board field", () => { d.grid = pick([.5, 1, 2.54]); return null; }], ["library", () => r() < .7 ? undefined : (p.library[0].pads[0].n = ++uid, null)],
    ["def lifecycle", () => { const x = pick(defs()); x.state = x.state === "active" ? "obsolete" : "active"; return [{library: [x]}]; }], ["def pad", () => {
      const x = pick(defs()); x.footprint.pads[0].w = .5 + r(); if (r() < .3) x.footprint.pads.push({number: String(x.footprint.pads.length + 1), x: 4, w: 1}); return [{library: [x]}];
    }], ["two defs", () => { const x = pick(defs()), y = pick(defs()); x.name += "a"; y.symbol.pins[0].name += "b"; return [{library: [x, y]}]; }],
    ["undo", () => history.length ? (assert.ok(U.jump(history, future, U.mark(p), -1)), "jump") : undefined],
    ["redo", () => future.length ? (assert.ok(U.jump(history, future, U.mark(p), 1)), "jump") : undefined]];
  const draft = name => {
    const ja = A.draft(p, prevA, {journal: true}); while (!ja.step(.5)); const relaid = A.stats().relaid, da = ja.result(), ra = A.records(da, da, () => "a" + keysA++);
    for (const x of ra.fresh) storedA.set(x.id, x.text); const jb = B.job(p, {journal: true}); while (!jb.step(.5));
    const sb = jb.result(), lb = B.chunks(sb, prevB), rb = B.records(sb, lb, () => "b" + keysB++); const canonical = ECO.serialize(p), where = label + ", " + name;
    assert.deepEqual([SC.draftText(da), da.list.map(c => storedA.get(c.key)).join(""), da.total, da.list.length], [canonical, canonical, sb.total, lb.list.length], where);
    if (name === "first") assert.ok(A.stats().relaid === relaid && A.stats().shared >= d.items.length);
    da.list.forEach((c, k) => { const o = lb.list[k]; assert.deepEqual([c.size, A.chunkText(da, c), c.key.slice(1)], [o.bytes, B.chunkText(sb, o), o.key.slice(1)], where + " #" + k); });
    assert.deepEqual([ra.fresh.map(x => [x.id.slice(1), x.text]), ra.written], [rb.fresh.map(x => [x.id.slice(1), x.text]), rb.written], where);
    for (const c of da.list) for (let i = 0; i < c.segs.length; i++) if (c.ents[i] && !c.ents[i].t) assert.equal(c.segs[i], null);
    drafts++; written += ra.written; if (A.stats().patched) patched++; if (items && name !== "first") { itemDrafts++; assert.ok(A.stats().patched, where); }
    prevA = da; prevB = lb; items = true;
  };
  draft("first");
  for (let k = 0; k < steps; k++) {
    const [name, fn] = pick(ops), before = U.mark(p), told = fn(); if (told === undefined) continue; if (told !== "jump") U.checkpoint(history, future, before, name);
    if (!told || told === "jump" || name === "one moves far in the list") items = false;
    if (Array.isArray(told) && told[0]?.library) J.record(p, told);
    else if (Array.isArray(told) && r() < .6) J.record(p, {doc: told[0], items: told[1]});
    else { J.record(p); items = false; }
    if (r() < .3) continue; if (r() < .15) { pick(d.items).note = "u" + (++uid); J.touch(p); items = false; unrecorded++; draft(name + "#" + k + " unrec"); items = false; continue; }
    if (options?.unwritten && r() < .1) { const j = A.draft(p, prevA, {journal: true}); while (!j.step(.5)); items = false; } draft(name + "#" + k);
  }
  const kept = A.stats(); assert.ok(itemDrafts > drafts * .1 && unrecorded > 0 && kept.texts <= p.library.length * 4 + 8 && kept.shared > 0); U.reset();
}

// Journal built after draft cache shares unchanged item texts only
{
  const {d} = makeWaffleBenchmarkBoard(8), p = {name: "Order", documents: [d], library: []}; U.reset(); SC.reset();
  const j = SC.draft(p, null, {journal: true}); while (!j.step(1)); SC.records(j.result(), j.result(), () => "first");
  const moved = d.items[3], kept = d.items[5]; moved.x = (moved.x ?? 0) + 5; assert.equal(SC.textOf(kept), JSON.stringify(kept)); assert.notEqual(SC.textOf(moved), JSON.stringify(moved));
  J.touch(p); J.sync(p); const before = JSON.stringify(p), history = [], future = [], m = U.mark(p);
  moved.x += 1; kept.x = (kept.x ?? 0) + 1; U.checkpoint(history, future, m, "move"); J.record(p, {doc: d, items: [moved, kept]});
  U.jump(history, future, U.mark(p), -1); assert.equal(JSON.stringify(p), before); U.reset(); SC.reset();
}
for (const [size, full, fast, seed, label, opts] of [[3, 600, 200, 3, "small board"], [5, 500, 200, 11, "small unwritten", {unwritten: true}],
  [70, 200, 60, 9, "thousands"], [30, 400, 120, 13, "3k chunks", {chunks: {chunkMask: 0x3ff, chunkBytes: 3000}}], [120, 100, 30, 5, "tens of thousands", {unwritten: true}]])
  run(size, quick ? fast : full, seed, label, opts);
console.log("save-draft: ok");
