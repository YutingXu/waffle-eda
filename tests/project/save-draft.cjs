"use strict";
// Recovery drafts made from the previous one (save-cache.js draft()) against drafts made whole
// (job(), chunks(), records(), as autosave made them before drafts): seeded random edits run through
// the real undo journal (moves, objects that come and go anywhere in the list, first and last
// included, objects replaced under their id, objects that change places, two documents, fields of a
// board, definitions of the library changed in place, the library, undo and redo, some declared and
// some left to the journal to find), on a small
// board and on boards of thousands of objects, with several edits between two drafts at times.
// After every draft the two must cut the same chunks, keep the same keys, and write the same
// records, byte for byte; the draft's text is the canonical text; a draft after declared edits
// of items or definitions only is made from the previous draft; and a written draft keeps no item's
// text (it is laid out again from the compact text, which is the journal's own string).
// Run: node tests/project/save-draft.cjs [--quick]   (or scripts/test-jsc.sh save-draft)
const assert = require("node:assert/strict");
for (const f of ["model", "parts", "eco", "save-cache", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
require("../pcb/dense-board.js");
const ECO = WaffleECO, SC = WaffleSaveCache, U = WaffleUndoStore, J = WaffleJournal, quick = typeof process !== "undefined" && process.argv?.includes("--quick");
const rng = seed => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

function run(size, steps, seed, label, options) {
  const r = rng(seed), pick = list => list[Math.floor(r() * list.length)];
  // (definitions as a library holds them: fields, and objects deep enough to be nodes of their own)
  const def = k => ({id: "def" + k, name: "Part " + k, state: "active", footprint: {name: "FP" + k, pads: [{number: "1", x: 0, w: 1}, {number: "2", x: 2, w: 1}], shapes: k % 2 ? [] : [{kind: "line", points: [[0, 0], [k, 1]]}]}, symbol: {pins: [{number: "1", name: "A"}]}});
  // (the last definition, which no edit changes, holds a node whose compact text does not give its
  // canonical text back, as a Date does: its entry keeps its canonical text)
  const dated = {id: "dated", name: "Dated", footprint: {name: "FPD", meta: {a: 1, when: new Date(86400000)}, pads: [{number: "1", x: 0, w: 1}]}};
  const {d} = makeWaffleBenchmarkBoard(size), p = {name: "Drafts", documents: [d], library: [{id: "lib", pads: [{n: 1}]}, ...Array.from({length: 30}, (_, k) => def(k)), dated]};
  const defs = () => p.library.slice(1, -1);
  // Items longer than a line, laid out over several lines (their text is laid out again at its depth).
  for (let k = 0; k < 6; k++) d.items.splice(Math.floor(d.items.length * k / 6), 0, {id: "long" + k, kind: "polygon", layer: "Top", net: "GND", points: Array.from({length: 160}, (_, j) => [j * 1.25, (j * 7919 % 13) * .5])});
  const sheet = Waffle.sheet("schematic", "Other");
  for (let k = 0; k < 40; k++) sheet.items.push({id: "s" + k, kind: "label", text: "A" + k, x: k, y: 0});
  p.documents.push(sheet);
  U.reset(); J.touch(p); J.sync(p);
  const A = SC.create(options?.chunks), B = SC.create(options?.chunks), history = [], future = [];
  let uid = 0, drafts = 0, patched = 0, written = 0, prevA = null, prevB = null, keysA = 0, keysB = 0, items = true, itemDrafts = 0, unrecorded = 0;
  // What recovery storage holds for A: every record written, by key (a chunk not written again is read from here).
  const storedA = new Map();
  const list = () => r() < .2 ? sheet.items : d.items, docOf = items => items === d.items ? d : sheet;
  const fresh = items => { const v = items === d.items ? {id: "n" + (++uid), kind: "via", x: r() * 9, y: r() * 9, diameter: .6, drill: .3, layer: "Multi"} : {id: "n" + (++uid), kind: "label", text: "é𝄞" + uid, x: uid, y: 1}; return v; };
  const ops = [
    ["move", () => { const items = list(), i = pick(items); if (i.points) i.points = i.points.map(q => [q[0] + .1, q[1]]); else i.x += .1; return [docOf(items), [i]]; }],
    ["two change", () => { const a = pick(d.items), b = pick(d.items); a.note = "n" + (++uid); b.note = "m" + uid; return [d, [a, b]]; }],
    ["one comes anywhere", () => { const items = list(), v = fresh(items); items.splice(Math.floor(r() * (items.length + 1)), 0, v); return [docOf(items), [v]]; }],
    ["one comes first", () => { const items = list(), v = fresh(items); items.unshift(v); return [docOf(items), [v]]; }],
    ["one comes last", () => { const items = list(), v = fresh(items); items.push(v); return [docOf(items), [v]]; }],
    ["several come together", () => { const items = list(), at = Math.floor(r() * (items.length + 1)), vs = [fresh(items), fresh(items), fresh(items)]; items.splice(at, 0, ...vs); return [docOf(items), vs]; }],
    ["one goes", () => { const items = list(); if (items.length < 8) return undefined; const i = pick(items); items.splice(items.indexOf(i), 1); return [docOf(items), [i]]; }],
    ["the first goes", () => { const items = list(); if (items.length < 8) return undefined; return [docOf(items), [items.shift()]]; }],
    ["the last goes", () => { const items = list(); if (items.length < 8) return undefined; return [docOf(items), [items.pop()]]; }],
    ["one is replaced under its id", () => { const items = list(), k = Math.floor(r() * items.length), was = items[k], now = {...was, note: "r" + (++uid)}; items[k] = now; return [docOf(items), [was, now]]; }],
    // (near each other: the journal names the items between two far apart one by one, past what it lists)
    ["two change places", () => { const items = list(); if (items.length < 3) return undefined; const a = Math.floor(r() * items.length), b = Math.min(items.length - 1, a + 1 + Math.floor(r() * 20)); if (a === b) return undefined; const x = items[a], y = items[b]; items[a] = y; items[b] = x; return [docOf(items), [x, y]]; }],
    ["one moves far in the list", () => { const items = list(); if (items.length < 3) return undefined; const i = items.splice(Math.floor(r() * items.length), 1)[0]; items.splice(Math.floor(r() * (items.length + 1)), 0, i); return [docOf(items), [i]]; }],
    ["a field of the board", () => { d.grid = pick([.5, 1, 2.54]); return null; }],
    ["the library", () => { if (r() < .7) return undefined; p.library[0].pads[0].n = ++uid; return null; }],
    // A definition changed in place, named: it is laid out again alone.
    ["a definition's lifecycle", () => { const x = pick(defs()); x.state = x.state === "active" ? "obsolete" : "active"; return [{library: [x]}]; }],
    ["a definition's pad", () => { const x = pick(defs()); x.footprint.pads[0].w = .5 + r(); if (r() < .3) x.footprint.pads.push({number: String(x.footprint.pads.length + 1), x: 4, w: 1}); return [{library: [x]}]; }],
    ["two definitions", () => { const x = pick(defs()), y = pick(defs()); x.name += "a"; y.symbol.pins[0].name += "b"; return [{library: [x, y]}]; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(p), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(p), 1)); return "jump"; }]];
  const draft = name => {
    // A: drafts made from the previous one where they can be; B: made whole, as before drafts.
    const ja = A.draft(p, prevA, {journal: true}); while (!ja.step(0.5)) { /* sliced, as autosave runs it */ }
    const relaid = A.stats().relaid, da = ja.result(), ra = A.records(da, da, () => "a" + keysA++);
    for (const x of ra.fresh) storedA.set(x.id, x.text);
    const jb = B.job(p, {journal: true}); while (!jb.step(0.5)) { /* sliced */ }
    const sb = jb.result(), lb = B.chunks(sb, prevB), rb = B.records(sb, lb, () => "b" + keysB++);
    const where = label + ", " + name;
    const canonical = ECO.serialize(p);
    assert.equal(SC.draftText(da), canonical, where + ": the draft is the canonical text");
    assert.equal(da.list.map(c => storedA.get(c.key)).join(""), canonical, where + ": what storage holds for the draft's keys is the canonical text");
    // The first draft lays out no text twice, and shares every item's compact text with the journal.
    if (name === "first") {
      assert.equal(A.stats().relaid, relaid, where + ": the first draft lays out each text once");
      assert.ok(A.stats().shared >= d.items.length, where + ": every item's compact text is the journal's (" + A.stats().shared + ")");
    }
    assert.equal(da.total, sb.total, where + ": its size");
    assert.equal(da.list.length, lb.list.length, where + ": as many chunks");
    da.list.forEach((c, k) => {
      const o = lb.list[k];
      assert.equal(c.size, o.bytes, where + ": chunk " + k + " has the same bytes");
      assert.equal(A.chunkText(da, c), B.chunkText(sb, o), where + ": chunk " + k + " has the same text");
      assert.equal(c.key.slice(1), o.key.slice(1), where + ": chunk " + k + " has the same key");
    });
    assert.deepEqual(ra.fresh.map(x => [x.id.slice(1), x.text]), rb.fresh.map(x => [x.id.slice(1), x.text]), where + ": the same records are written");
    assert.equal(ra.written, rb.written, where + ": the same bytes are written");
    // A written draft keeps no document item's text: its entry gives it again when a chunk is rewritten.
    for (const c of da.list) for (let i = 0; i < c.segs.length; i++) if (c.ents[i] && !c.ents[i].t) assert.equal(c.segs[i], null, where + ": a written draft keeps no item text");
    drafts++; written += ra.written;
    if (A.stats().patched) patched++;
    // After declared edits of items or definitions only, since a draft that was written, the draft is made from it.
    if (items && name !== "first") { itemDrafts++; assert.ok(A.stats().patched, where + ": a draft after edits of items only is made from the previous one"); }
    prevA = da; prevB = lb; items = true;
  };
  draft("first");
  for (let k = 0; k < steps; k++) {
    const [name, apply] = pick(ops), before = U.mark(p), told = apply();
    if (told === undefined) continue;
    if (told !== "jump") U.checkpoint(history, future, before, name);
    // (the journal may record a move far in a long list as the items between, past what it keeps)
    if (!told || told === "jump" || name === "one moves far in the list") items = false;
    // (an edit left to the journal to find can read as many items: the draft may then be made whole)
    if (Array.isArray(told) && told[0]?.library) J.record(p, told);
    else if (Array.isArray(told) && r() < .6) J.record(p, {doc: told[0], items: told[1]}); else { J.record(p); items = false; }
    // Several edits between two drafts, as a burst before the autosave runs.
    if (r() < .3) continue;
    // An edit the journal has not recorded yet when the draft runs: its text of the item is older.
    // (the journal cannot certify that draft, so the one after it is made whole too)
    if (r() < .15) { const i = pick(d.items); i.note = "u" + (++uid); J.touch(p); items = false; unrecorded++; draft(name + " (step " + k + ", unrecorded)"); items = false; continue; }
    // A draft that is not written: the next one is made against the one written before it.
    if (options?.unwritten && r() < .1) { const j = A.draft(p, prevA, {journal: true}); while (!j.step(0.5)); items = false; }
    draft(name + " (step " + k + ")");
  }
  assert.ok(itemDrafts > drafts * .1, label + ": drafts after edits of items only are tested (" + itemDrafts + " of " + drafts + ")");
  assert.ok(unrecorded > 0, label + ": drafts over an unrecorded edit are tested");
  // The cache keeps canonical texts for nodes that are not document items only (the library's), and an
  // item's compact text is the journal's string for it.
  const kept = A.stats();
  assert.ok(kept.texts <= p.library.length * 4 + 8, label + ": the cache keeps no item's canonical text (" + kept.texts + " kept)");
  assert.ok(kept.shared > 0, label + ": items' texts are the journal's");
  console.log("ok - " + label + ": " + d.items.length + " objects, " + drafts + " drafts equal drafts made whole, " + patched + " made from the previous one (" + itemDrafts + " after declared edits of items or definitions only), " + written + " bytes written");
  U.reset();
}
// The journal builds its shadow after the recovery draft read the board: it keeps the draft cache's
// strings, and only where they are an item's text now (an item changed since the cache read it keeps
// its own, which an undo puts back).
{
  const {d} = makeWaffleBenchmarkBoard(8), p = {name: "Order", documents: [d], library: []};
  U.reset(); SC.reset();
  const j = SC.draft(p, null, {journal: true}); while (!j.step(1)); const first = j.result(); SC.records(first, first, () => "first");
  const moved = d.items[3], kept = d.items[5];
  moved.x = (moved.x ?? 0) + 5;
  assert.equal(SC.textOf(kept), JSON.stringify(kept), "the cache holds the compact text of an item it read");
  assert.notEqual(SC.textOf(moved), JSON.stringify(moved), "and an older one of an item changed since");
  J.touch(p); J.sync(p);
  const before = JSON.stringify(p), history = [], future = [], m = U.mark(p);
  moved.x += 1; kept.x = (kept.x ?? 0) + 1;
  U.checkpoint(history, future, m, "move"); J.record(p, {doc: d, items: [moved, kept]});
  U.jump(history, future, U.mark(p), -1);
  assert.equal(JSON.stringify(p), before, "undo puts each item back as it was when the journal read it");
  U.reset(); SC.reset();
  console.log("ok - a journal that reads the board after the draft cache shares its texts where they are the items' own");
}
run(3, quick ? 200 : 600, 3, "small board");
run(5, quick ? 200 : 500, 11, "small board, drafts not written", {unwritten: true});
run(70, quick ? 60 : 200, 9, "board of thousands");
// Small chunks that a hash seldom ends: most end at their size, and a chunk cut again often ends
// elsewhere than it did, so the cut goes on into the chunks after it.
run(30, quick ? 120 : 400, 13, "board of hundreds, chunks of 3000 bytes", {chunks: {chunkMask: 0x3ff, chunkBytes: 3000}});
run(120, quick ? 30 : 100, 5, "board of tens of thousands", {unwritten: true});
console.log("PASS recovery drafts: every draft made from the previous one writes what a draft made whole writes");
