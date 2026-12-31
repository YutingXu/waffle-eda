"use strict";
// The islands the incremental connectivity keeps between edits (connectivity-live.js, kept islands):
// seeded random edits run through the real undo journal (moves, new and removed objects, nets
// renamed, objects replaced, layers changed, groups, shorts made and cleared, net ties placed, moved,
// re-netted and removed, undo and redo), on a small board and on one of thousands of objects. After every step the kept answer must equal the
// full inspection of a copy of the board, an answer already given must not have changed, and most
// steps must have been answered from what was kept (one slice). Some passes are cut short by the next
// edit first, at any slice.
// Run: node tests/checks/connectivity-kept.cjs [--quick]
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const f of ["model", "parts", "board-shape", "net-ties", "undo-store", "engine-core", "connectivity", "connectivity-live"]) require(appFile(f + ".js"));
require("../pcb/dense-board.js");
const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, C = WaffleConnectivity, L = WaffleConnectivityLive, quick = process.argv.includes("--quick");
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const fields = r => [r.nets, r.airwires, r.shorts, r.excluded, r.unassigned, r.stats.objects, r.stats.features, r.sourceNotes, r.ties ?? null];

function run(size, steps, seed, label, ties = false) {
  const r = rng(seed), pick = list => list[Math.floor(r() * list.length)];
  const {d, defs: catalogue} = makeWaffleBenchmarkBoard(size);
  // Copper of one row band carries one net, so contacts along a row short nothing; bands that share a
  // net are islands of it, with airwires between them.
  const NETS = 9, netAt = y => "N" + (Math.floor(y / 1.72 / 2) % NETS);
  for (const i of d.items) { const net = netAt(i.y ?? i.points[0][1]); if (i.kind === "part") i.pinNets = {"1": net, "2": r() < .2 ? "" : net}; else i.net = r() < .04 ? "" : net; }
  const library = [...new Set(d.items.filter(i => i.kind === "part").map(i => i.def))].map(id => A.clone(catalogue.get(id)));
  // Net ties (net-ties.js): parts whose copper joins two nets on purpose, some on the board's copper.
  if (ties) library.push(A.clone(WaffleNetTies.make({id: "tie", gap: .9})));
  const tie = n => { const x = r() * size * 2.3, y = r() * size * 1.72; return {id: "tie" + n, kind: "part", def: "tie", ref: "NT" + n, x, y, angle: pick([0, 90]), pinNets: {"1": netAt(y), "2": pick(["N" + Math.floor(r() * NETS), netAt(y), ""])}}; };
  if (ties) for (let n = 0; n < Math.max(3, size / 2); n++) d.items.push(tie("s" + n));
  const defs = new Map(library.map(x => [x.id, x])), project = {documents: [d], library}, history = [], future = [], spare = [];
  U.reset(); U.mark(project);
  let uid = 0, last = null, lastBytes = "", kept = 0, passes = 0, shorts = 0, pairs = 0, bridged = 0, cold = 0, cut = 0, tied = 0, withTies = 0;
  const kinds = k => d.items.filter(i => i.kind === k), w = size * 2.3, h = size * 1.72;
  const via = (x, y, net) => ({id: "nv" + (++uid), kind: "via", x, y, net, diameter: .6, drill: .3, layer: "Multi"});
  const shift = (t, dx, dy) => { t.points = t.points.map(p => [p[0] + dx, p[1] + dy]); };
  // [name, change, declared?]: a declared change names its objects to the journal.
  const ops = [
    ["nudge a via", () => { const v = pick(kinds("via")); v.x += (r() - .5) * .2; return [v]; }],
    ["move a via along its row", () => { const v = pick(kinds("via")); v.x = r() * w; return [v]; }],
    ["move a via anywhere", () => { if (r() < .8) return undefined; const v = pick(kinds("via")); v.x = r() * w; v.y = r() * h; return [v]; }],
    ["put a via on its net again", () => { const v = pick(kinds("via")); v.net = netAt(v.y); return [v]; }],
    ["nudge a track", () => { const t = pick(kinds("track")); shift(t, (r() - .5) * .3, 0); return [t]; }],
    ["move a track end", () => { const t = pick(kinds("track")); t.points[t.points.length - 1] = [t.points.at(-1)[0] + (r() - .5), t.points.at(-1)[1]]; return [t]; }],
    ["move a track to another row of its net", () => { const t = pick(kinds("track")); shift(t, 0, (r() < .5 ? 1 : -1) * 1.72 * 2 * NETS); return [t]; }],
    ["move a part", () => { const p = pick(kinds("part")); p.x += (r() - .5) * 2; if (r() < .3) p.angle = pick([0, 90, 180, 270]); return [p]; }],
    ["part nets", () => { const p = pick(kinds("part")); const net = netAt(p.y); p.pinNets = {"1": net, "2": r() < .1 ? "N" + Math.floor(r() * NETS) : pick([net, net, ""])}; return [p]; }],
    ["part value", () => { const p = pick(kinds("part")); p.value = "v" + (++uid); return [p]; }],
    ["a via comes", () => { const y = r() * h, v = via(r() * w, y, r() < .9 ? netAt(y) : pick(["", "", "N" + Math.floor(r() * NETS)])); d.items.push(v); return [v]; }],
    ["a via comes in the middle of the list", () => { const y = r() * h, v = via(r() * w, y, netAt(y)); d.items.splice(Math.floor(r() * d.items.length), 0, v); return [v]; }],
    ["a track comes between two vias of a row", () => { const a = pick(kinds("via")), row = kinds("via").filter(v => v !== a && Math.abs(v.y - a.y) < .1); if (!row.length) return undefined; const b = pick(row); const t = {id: "nt" + (++uid), kind: "track", layer: "Top", width: .2, net: a.net, points: [[a.x, a.y], [b.x, b.y]]}; d.items.push(t); return [t]; }],
    ["an object goes", () => { if (d.items.length < 40) return undefined; const i = pick(d.items); d.items.splice(d.items.indexOf(i), 1); spare.push(i); return [i]; }],
    // (An undo may have put it back already: the board holds no object twice.)
    ["an object comes back", () => { const i = spare.pop(); if (!i || d.items.some(x => x.id === i.id)) return undefined; d.items.push(i); return [i]; }],
    ["rename a net of a track", () => { const t = pick(kinds("track")); t.net = r() < .1 ? pick(["N" + Math.floor(r() * NETS), "X" + Math.floor(r() * 3)]) : pick(["", netAt(t.points[0][1])]); return [t]; }],
    ["replace an object under its id", () => { const k = Math.floor(r() * d.items.length), was = d.items[k]; if (was.kind === "part") return undefined; const now = {...A.clone(was)}; if (now.kind === "track") shift(now, .1, 0); else now.x += .1; d.items[k] = now; return [was, now]; }],
    ["a track leaves copper, or returns", () => { const t = pick(kinds("track")); t.layer = t.layer === "Mechanical 2" ? "Top" : r() < .5 ? "Mechanical 2" : pick(["Top", "Bottom"]); return [t]; }],
    ["a pad grows", () => { const p = pick(kinds("pad")); p.w = .6 + r(); return [p]; }],
    ["a group moves", () => { const first = Math.floor(r() * (d.items.length - 12)), list = d.items.slice(first, first + 12); for (const i of list) { if (i.kind === "track") shift(i, .07, 0); else i.x += .07; } return list; }],
    ["a group too large to keep moves", () => { if (r() < .8 || d.items.length < 400) return undefined; const list = d.items.slice(0, 300); for (const i of list) { if (i.kind === "track") shift(i, .01, 0); else i.x += .01; } return list; }],
    // (a field of the board with an object: the pass is a whole one, and the object's record is not trusted)
    ["a field of the board and an object", () => { if (r() < .6) return undefined; d.note = "n" + (++uid); const v = pick(kinds("via")); v.x += (r() - .5) * .2; return null; }],
    ["the order of the list", () => { if (r() < .7) return undefined; const k = Math.floor(r() * (d.items.length - 1)); [d.items[k], d.items[k + 1]] = [d.items[k + 1], d.items[k]]; return null; }],
    ["a library pad", () => { if (r() < .8) return undefined; const def = pick(library); def.footprint.pads[0].w = .7 + r() * .6; return null; }],
    // (the journal names a definition changed in place: only its parts are read again, none when the change is not of copper)
    ["a definition's lifecycle", () => { if (r() < .7) return undefined; const def = pick(library); def.state = pick(["active", "nrnd", "obsolete"]); return null; }],
    ["a library pad and a lifecycle", () => { if (r() < .8) return undefined; const a = pick(library), b = pick(library); a.footprint.pads[1].h = .5 + r() * .6; b.state = "nrnd"; return null; }],
    // Copper dropped over the rows: a fill of one net, or a fill or track of no net, across the rows
    // of several nets (a short per pair of nets in contact, and per run of copper of no net that joins
    // nets); it moves, changes net and goes.
    ["a fill of one net comes over several rows", () => { if (r() < .5) return undefined; const x = r() * w, y = r() * h, s = 2 + r() * 6; const f = {id: "nf" + (++uid), kind: "graphic", layer: pick(["Top", "Bottom"]), net: pick(["N" + Math.floor(r() * NETS), ""]), fill: true, closed: true, width: 0, points: [[x, y], [x + s, y], [x + s, y + s * 1.5], [x, y + s * 1.5]]}; d.items.push(f); return [f]; }],
    ["copper of no net comes across rows", () => { if (r() < .5) return undefined; const x = r() * w, y = r() * h; const t = {id: "nn" + (++uid), kind: "track", layer: pick(["Top", "Bottom"]), width: .2, net: "", points: [[x, y], [x + (r() - .5) * 2, y + 2 + r() * 6]]}; d.items.push(t); return [t]; }],
    ["a dropped fill moves", () => { const f = pick(kinds("graphic")); if (!f) return undefined; shift(f, (r() - .5) * 2, (r() - .5) * 2); return [f]; }],
    ["a dropped fill changes net", () => { const f = pick(kinds("graphic")); if (!f) return undefined; f.net = pick(["N" + Math.floor(r() * NETS), ""]); return [f]; }],
    ["a dropped fill goes", () => { const f = pick(kinds("graphic")); if (!f) return undefined; d.items.splice(d.items.indexOf(f), 1); return [f]; }],
    // One object of each short leaves the board.
    ["clear the shorts", () => { const ids = new Set(last.shorts.map(x => x.toId)), list = d.items.filter(i => ids.has(i.id)); if (!list.length) return undefined; d.items = d.items.filter(i => !ids.has(i.id)); return null; }],
    ["clear a short", () => { const x = last.shorts[0], i = x && d.items.find(i => i.id === x.toId); if (!i) return undefined; d.items.splice(d.items.indexOf(i), 1); return [i]; }],
    ...ties ? [
      ["a tie comes", () => { const t = tie(++uid); d.items.push(t); return [t]; }],
      ["a tie moves", () => { const t = pick(d.items.filter(i => i.def === "tie")); if (!t) return undefined; t.x += (r() - .5) * 2; return [t]; }],
      ["a tie's nets change", () => { const t = pick(d.items.filter(i => i.def === "tie")); if (!t) return undefined; t.pinNets = {...t.pinNets, "2": pick(["N" + Math.floor(r() * NETS), t.pinNets["1"], ""])}; return [t]; }],
      ["a tie goes", () => { const t = pick(d.items.filter(i => i.def === "tie")); if (!t) return undefined; d.items.splice(d.items.indexOf(t), 1); return [t]; }]] : [],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  function check(name) {
    const work = L.stages(d, defs, J);
    let s = work.next(), slices = 0;
    while (!s.done) { slices++; s = work.next(); }
    const result = s.value, copy = A.clone(d), fresh = new Map(library.map(x => [x.id, A.clone(x)]));
    copy.id += "-copy";
    assert.deepEqual(fields(result), fields(C.inspectFull(copy, fresh)), label + ", " + name + ": the kept answer is the full inspection's");
    // The contacts are counted by a pass that keeps nothing (every touching pair, as the kept graph holds them).
    if (size < 20 || ++cold % 25 === 0) assert.equal(result.stats.contacts, L.inspect(copy, fresh).stats.contacts, label + ", " + name + ": contacts");
    if (last && size < 20) assert.equal(JSON.stringify(fields(last)), lastBytes, label + ", " + name + ": an answer already given stands");
    last = result; if (size < 20) lastBytes = JSON.stringify(fields(result));
    passes++; if (slices === 1) kept++;
    if (result.shorts.length) shorts++;
    if (result.shorts.length > 1) pairs++;
    if (result.shorts.some(x => x.bridge)) bridged++;
    if (result.ties?.length) tied++;
    if (d.items.some(i => i.def === "tie")) withTies++;
    // The answer does not depend on the order of the board's list (nor so on the order contacts are found in).
    if (size < 20 || cold % 25 === 0) {
      const shuffled = A.clone(d); shuffled.id += "-shuffled";
      for (let k = shuffled.items.length - 1; k > 0; k--) { const j = Math.floor(r() * (k + 1)); [shuffled.items[k], shuffled.items[j]] = [shuffled.items[j], shuffled.items[k]]; }
      assert.deepEqual(fields(C.inspectFull(shuffled, new Map(library.map(x => [x.id, A.clone(x)])))), fields(result), label + ", " + name + ": the answer of the board's objects in another order");
    }
    return slices;
  }
  check("first");
  // The random board starts with no short.
  for (let n = 0; last.shorts.length && n < 50; n++) { const ids = new Set(last.shorts.map(x => x.toId)); d.items = d.items.filter(i => !ids.has(i.id)); J.record(project); check("clearing"); }
  assert.equal(last.shorts.length, 0, label + ": the board starts with no short");
  for (let n = 0; n < steps; n++) {
    const [name, apply] = pick(ops), before = U.mark(project), told = apply();
    if (told === undefined) continue;
    if (told !== "jump") U.checkpoint(history, future, before, name);
    // Half of the edits that can name their objects do; the others leave the journal to compare.
    if (Array.isArray(told) && r() < .5) J.record(project, {doc: d, items: told}); else J.record(project);
    // A pass cut short by the next edit (the canvas starts again): what it changed stays consistent.
    if (r() < .3) { const work = L.stages(d, defs, J); for (let k = Math.floor(r() * (size < 20 ? 6 : 60)); k > 0; k--) if (work.next().done) break; work.return(); cut++; }
    check(name + " (step " + n + ")");
  }
  console.log("ok - " + label + ": " + d.items.length + " objects, " + passes + " passes equal the full inspection, " + kept + " from the kept islands, " + shorts + " with a short (" + pairs + " with several, " + bridged + " through copper of no net), " + tied + " with a net tie that joins two nets, " + cut + " cut short before");
  assert.ok(pairs > 0 && bridged > 0, label + ": some steps short several pairs of nets, some through copper of no net");
  assert.ok(kept > passes * (ties ? .3 : .5), label + ": most passes are answered from the kept islands (" + kept + " of " + passes + ")");
  if (ties) assert.ok(withTies > passes * .5 && tied > passes * .2, label + ": the board has net ties (" + withTies + " passes), most joining two nets (" + tied + ")");
  assert.ok(shorts > 0 && shorts < passes, label + ": some steps short two nets, most do not");
  U.reset();
}
// The first pass of a board of thousands, cut short by an edit again and again (after 1, 2, 3, …
// slices, up to one less than a pass takes), as edits that arrive faster than it runs cut it: each pass
// goes on from where the last stopped (the objects it read, the contacts it found), so the pass that
// finishes tests a few pairs of features where a pass from nothing tests them all, and equals the full
// inspection.
function firstPass(size, seed) {
  const r = rng(seed), {d, defs: catalogue} = makeWaffleBenchmarkBoard(size);
  const NETS = 9, netAt = y => "N" + (Math.floor(y / 1.72 / 2) % NETS);
  for (const i of d.items) { const net = netAt(i.y ?? i.points[0][1]); if (i.kind === "part") i.pinNets = {"1": net, "2": net}; else i.net = net; }
  const library = [...new Set(d.items.filter(i => i.kind === "part").map(i => i.def))].map(id => A.clone(catalogue.get(id)));
  // Parts of forty pads in a touching row, apart from the board's copper: a pass cut short in the
  // contacts of their features stops inside a record, and a contact lost splits a part's island.
  const big = A.clone(library[0]), pad = big.footprint.pads[0], step = Math.min(pad.w || 1, pad.h || 1) * .6;
  big.id = "forty"; big.footprint.pads = Array.from({length: 40}, (_, k) => ({...A.clone(pad), number: String(k + 1), x: k * step, y: 0}));
  library.push(big);
  const all = Object.fromEntries(big.footprint.pads.map(p => [p.number, "N1"]));
  // (first in the list, enough of them that the pass's slices of contacts end inside them)
  for (let k = 0; k < 60; k++) d.items.unshift({id: "forty" + k, kind: "part", def: "forty", ref: "U" + (900 + k), x: 0, y: -30 - 4 * k, angle: 0, pinNets: {...all}});
  const defs = new Map(library.map(x => [x.id, x])), project = {documents: [d], library};
  U.reset(); U.mark(project);
  const count = (doc, cache) => { const w = L.stages(doc, defs, J, cache); let n = 0, s = w.next(); while (!s.done) { n++; s = w.next(); } return [n, s.value]; };
  const [whole, fresh] = count(A.clone(d), new WeakMap()), vias = d.items.filter(i => i.kind === "via");
  let s = null, last = 0, cuts = 0;
  for (let cut = 1; cut < whole && !s; cut++) {
    const work = L.stages(d, defs, J);
    for (let k = 0; k < cut && !s; k++) { const step = work.next(); last = k + 1; if (step.done) s = step; }
    if (s) break;
    work.return(); cuts++;
    const v = vias[Math.floor(r() * vias.length)]; v.x += (r() - .5) * .02;
    // (a via that comes stands apart from the board's copper: a short would make the last pass a longer one)
    if (r() < .3) { const t = {id: "cut" + cut, kind: "via", x: -5 - cut, y: -5, net: "N1", diameter: .6, drill: .3, layer: "Multi"}; d.items.push(t); J.record(project, {doc: d, items: [v, t]}); }
    else J.record(project, {doc: d, items: [v]});
  }
  if (!s) { const work = L.stages(d, defs, J); s = work.next(); last = 1; while (!s.done) { s = work.next(); last++; } }
  const copy = A.clone(d); copy.id += "-copy";
  assert.deepEqual(fields(s.value), fields(C.inspectFull(copy, new Map(library.map(x => [x.id, A.clone(x)])))), "the first pass that finishes equals the full inspection");
  // (stats.candidates: the pairs of features this pass tested for contact)
  assert.ok(s.value.stats.candidates * 10 < fresh.stats.candidates, "the pass that finishes goes on from the passes cut short: it tested " + s.value.stats.candidates + " pairs, a pass from nothing " + fresh.stats.candidates);
  assert.ok(cuts >= 3, "the first pass was cut short (" + cuts + " times)");
  console.log("ok - first pass of " + d.items.length + " objects cut short " + cuts + " times: the last tested " + s.value.stats.candidates + " pairs in " + last + " slices, one from nothing " + fresh.stats.candidates + " in " + whole);
  U.reset();
}
// Two vias under one id on a track of another net: the short names the least by key, then by label and
// place (they compare equal by key). A move that keeps their contacts can change which is least, so
// an island with two entities of one key is found again rather than keeping the entity in its place.
function sameKeys() {
  const d = A.sheet("pcb", "Same keys"), defs = new Map(), project = {documents: [d], library: []};
  const via = x => ({id: "twin", kind: "via", x, y: 0, net: "A", diameter: .6, drill: .3, layer: "Multi"});
  const a = via(1), b = via(2);
  d.items.push({id: "t", kind: "track", layer: "Top", width: .3, net: "B", points: [[0, 0], [5, 0]]}, a, b);
  U.reset(); U.mark(project);
  const check = label => { const w = L.stages(d, defs, J); let s = w.next(); while (!s.done) s = w.next(); const copy = A.clone(d); copy.id += "-copy"; assert.deepEqual(fields(s.value), fields(C.inspectFull(copy, new Map())), label); return s.value; };
  assert.deepEqual(check("first").shorts[0].to, [1, 0]);
  a.x = 3; J.record(project, {doc: d, items: [a]});
  assert.deepEqual(check("the least of the two moves past the other").shorts[0].to, [2, 0]);
  b.x = 4; J.record(project, {doc: d, items: [b]});
  assert.deepEqual(check("and the other past it").shorts[0].to, [3, 0]);
  U.reset();
  console.log("ok - two entities of one key on a shorted island");
}
// What a pass keeps is compact: an object's print is a number, not its text; a feature is its box, layers
// and contacts, with none of the geometry the passes test (but for regions of many corners, slow to cut
// in pieces again), whose reading outside a pass is an error; a net of one island has no airwire tree; a
// contact is the two features listing each other, with no object of its own; an anchor makes its key text
// when it is first read. In Node, the heap the kept board holds stays under a bound per feature (the
// geometry and the trees held about a seventh more), and goes with the board.
function compact() {
  const {d, defs: catalogue} = makeWaffleBenchmarkBoard(64);
  for (let k = 0; k < 40; k++) { const x = (k % 8) * 18, y = Math.floor(k / 8) * 20; d.items.push({id: "fill" + k, kind: "graphic", layer: "Top", net: "F" + (k ? k % 3 : "alone"), fill: true, closed: true, width: 0, points: [[x, y], [x + 6, y], [x + 6, y + 1], [x + 1, y + 1], [x + 1, y + 6], [x + 6, y + 6], [x + 6, y + 7], [x, y + 7]]}); }
  const star = (n, x, y, a, b) => Array.from({length: n}, (_, k) => { const t = 2 * Math.PI * k / n, r = k % 2 ? a : b; return [x + r * Math.cos(t), y + r * Math.sin(t)]; });
  d.items.push({id: "logo", kind: "graphic", layer: "Top", net: "F0", fill: true, closed: true, width: 0, points: star(120, -40, 0, 8, 9)});
  // (one that crosses itself is its edges; a pad's outline is cut in pieces too)
  const crossed = star(120, -80, 0, 8, 9); [crossed[5], crossed[60]] = [crossed[60], crossed[5]];
  d.items.push({...d.items.at(-1), id: "crossed", points: crossed}, {id: "outlined", kind: "pad", number: "1", layer: "Top", net: "F0", shape: "custom", poly: star(120, 0, 0, 1, 2), x: -60, y: 0, w: 4, h: 4, angle: 0, drill: 0});
  const slow = ["logo", "crossed", "outlined"];
  const library = [...new Set(d.items.filter(i => i.kind === "part").map(i => i.def))].map(id => A.clone(catalogue.get(id))), defs = new Map(library.map(x => [x.id, x])), project = {documents: [d], library};
  U.reset(); U.mark(project);
  const cache = new WeakMap(), pass = () => { const w = L.stages(d, defs, J, cache); let s = w.next(); while (!s.done) s = w.next(); return s.value; };
  const gc = process.versions?.node && globalThis.gc;
  const heap = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
  pass(); cache.delete(d);
  const before = gc && heap(), result = pass(), held = gc && heap() - before;
  const copy = A.clone(d); copy.id += "-copy";
  assert.deepEqual(fields(result), fields(C.inspectFull(copy, new Map(library.map(x => [x.id, A.clone(x)])))), "compact: the answer is the full inspection's");
  const c = cache.get(d);
  let links = 0, entities = 0, materialized = 0, anchors = 0, texts = 0;
  const linkList = l => !l ? [] : Array.isArray(l) ? l : [l];
  assert.equal(c.hot.length, 0, "compact: no record is left with its geometry");
  assert.ok(c.builder === null, "compact: nothing builds geometry after a pass");
  for (const [i, r] of c.items) {
    assert.equal(typeof r.print, "number", "compact: the print of " + i.id + " is a number");
    assert.ok(slow.includes(i.id) ? r.shapes : r.shapes === null, "compact: the geometry of " + i.id + " went with the pass, or stays when it is slow to make");
    for (const f of r.feats) {
      assert.deepEqual(Object.keys(f), ["bi", "ls", "e", "ord", "links", "q", "placed"], "compact: what a feature keeps");
      for (const g of linkList(f.links)) { links++; assert.ok(g.e && Number.isFinite(c.boxes[g.bi * 4]) && linkList(g.links).includes(f), "compact: a contact is two features listing each other"); }
    }
    for (const e of r.ents) {
      entities++;
      if (e._anchors) {
        materialized++;
        for (const a of e._anchors) { anchors++; assert.ok(!Object.hasOwn(a, "key"), "compact: an anchor's key is made when read"); if (a.text !== undefined) texts++; }
      }
    }
  }
  for (const i of [d.items[0], d.items.at(-1)]) assert.throws(() => c.items.get(i).feats[0].shape, /outside a connectivity pass/, "compact: geometry read after the pass is an error (" + i.id + ")");
  let joined = 0;
  for (const N of c.kept.nets.values()) { if (N.groups.size < 2) joined++; assert.equal(!!N.wires, N.groups.size > 1, "compact: net " + N.name + " of " + N.groups.size + " islands has a tree only when it has airwires"); }
  assert.ok(joined, "compact: the board has nets of one island");
  // (a filled region is one feature of packed pieces, as the builder makes it)
  const B = C.kit.builder(d, defs, false);
  for (const i of d.items) if (i.id.startsWith("fill")) B.item(i);
  assert.equal(B.features.length, 40, "compact: every fill is one feature");
  for (const f of B.features) assert.ok(f.flat instanceof Float64Array && f.flat[0] >= 2, "compact: a concave region is several packed pieces");
  assert.equal(links, 2 * result.stats.contacts, "compact: each contact is listed by both its features");
  assert.ok(materialized < entities / 2, "compact: most entities never made Anchor objects (" + materialized + " of " + entities + ")");
  assert.ok(texts < entities / 2, "compact: most entities never made anchor key text (" + texts + " of " + entities + ")");
  if (gc) {
    assert.ok(held / result.stats.features < 900, "compact: the kept board holds " + Math.round(held / result.stats.features) + " bytes per feature (at most 900)");
    // (the board let go before was still counted if something held it)
    assert.ok(held / result.stats.features > 200, "compact: a board let go is held by nothing (" + Math.round(held / result.stats.features) + " bytes per feature came with the next)");
  }
  // A concave fill with a stroke reaches half its width past its outline, through every packed piece.
  const reach = A.sheet("pcb", "Reach");
  reach.items.push({id: "fill", kind: "graphic", layer: "Top", net: "F", fill: true, closed: true, width: .4, points: [[0, 0], [6, 0], [6, 1], [1, 1], [1, 6], [0, 6]]},
    {id: "near", kind: "track", layer: "Top", net: "T", width: .2, points: [[2, 1.25], [5, 1.25]]}, {id: "apart", kind: "track", layer: "Top", net: "U", width: .2, points: [[1.35, 2], [1.35, 5]]});
  for (const answer of [C.inspectFull(reach, new Map()), L.inspect(reach, new Map())]) assert.deepEqual(answer.shorts.map(x => [x.fromId, x.toId]), [["fill", "near"]], "compact: a fill's stroke reaches a track by its half width, not one beyond it");
  U.reset();
  console.log("ok - compact kept board: " + result.stats.features + " features" + (gc ? ", " + Math.round(held / result.stats.features) + " bytes each" : ""));
}
// Net ties that join islands of one net (a tie whose two pads carry one net, each pad on its own
// island of copper), ties of two nets, netless copper between ties and copper of other nets on a tie's
// bridge, under seeded random edits through the journal (copper of the islands moved in and out of
// touch, ties moved, re-netted, added and removed, undo and redo), on a row of a few ties and on one of
// hundreds: every pass equals the full inspection, an edit of an island a tie reads is answered from
// what was kept (one slice), and the ties' groups of islands (tops) are kept between edits.
function tieGroups(cells, steps, seed, label) {
  const r = rng(seed), pick = list => list[Math.floor(r() * list.length)];
  const d = A.sheet("pcb", "Tie groups"), def = A.clone(WaffleNetTies.make({id: "tie", gap: .9})), library = [def], defs = new Map([[def.id, def]]), project = {documents: [d], library};
  const NETS = ["A", "B", "C"];
  let uid = 0;
  const track = (net, x0, y, x1) => ({id: "t" + (++uid), kind: "track", layer: "Top", width: .2, net, points: [[x0, y], [x1, y]]});
  for (let k = 0; k < cells; k++) {
    const x = (k % 20) * 8, y = Math.floor(k / 20) * 4, net = NETS[k % 3], other = r() < .7 ? net : pick(NETS);
    d.items.push({id: "tie" + k, kind: "part", def: "tie", ref: "NT" + k, x, y, angle: 0, pinNets: {"1": net, "2": other}});
    d.items.push(track(net, x - 3, y, x - .75), track(other, x + .75, y, x + 3));
    if (r() < .3) d.items.push(track("", x + 3, y, x + 5.25));
  }
  U.reset(); U.mark(project);
  const history = [], future = [], cache = new WeakMap(), w = 20 * 8;
  let passes = 0, kept = 0, withTops = 0, keptWithTops = 0;
  const tops = () => { let n = 0; for (const N of cache.get(d)?.kept?.nets.values() || []) for (const key of N.groups.keys()) if (key.isl) n++; return n; };
  const check = name => {
    const work = L.stages(d, defs, J, cache); let s = work.next(), slices = 0;
    while (!s.done) { slices++; s = work.next(); }
    const copy = A.clone(d); copy.id += "-copy";
    assert.deepEqual(fields(s.value), fields(C.inspectFull(copy, new Map([[def.id, A.clone(def)]]))), label + ", " + name + ": the kept answer is the full inspection's");
    passes++; if (slices === 1) kept++;
    const t = tops(); if (t) { withTops++; if (slices === 1) keptWithTops++; }
    // (and the board's objects in another order give the same answer)
    if (passes % 10 === 0) {
      const shuffled = A.clone(d); shuffled.id += "-shuffled";
      for (let k = shuffled.items.length - 1; k > 0; k--) { const j = Math.floor(r() * (k + 1)); [shuffled.items[k], shuffled.items[j]] = [shuffled.items[j], shuffled.items[k]]; }
      assert.deepEqual(fields(C.inspectFull(shuffled, new Map([[def.id, A.clone(def)]]))), fields(s.value), label + ", " + name + ": the answer of the board's objects in another order");
    }
  };
  const parts = () => d.items.filter(i => i.kind === "part"), tracks = () => d.items.filter(i => i.kind === "track");
  const ops = [
    ["nudge a track", () => { const t = pick(tracks()); const dx = (r() - .5) * .3; t.points = t.points.map(p => [p[0] + dx, p[1]]); return [t]; }],
    ["pull a track off its pad, or back", () => { const t = pick(tracks()); t.points = t.points.map(p => [p[0] + (r() < .5 ? -1 : 1) * .9, p[1]]); return [t]; }],
    ["move a tie", () => { const t = pick(parts()); if (!t) return undefined; t.x += (r() - .5) * 1.2; return [t]; }],
    ["re-net a tie's pad", () => { const t = pick(parts()); if (!t) return undefined; t.pinNets = {...t.pinNets, [pick(["1", "2"])]: pick([...NETS, ""])}; return [t]; }],
    ["re-net a track", () => { const t = pick(tracks()); t.net = pick([...NETS, ""]); return [t]; }],
    ["a via on a bridge", () => { const t = pick(parts()); if (!t) return undefined; const v = {id: "v" + (++uid), kind: "via", x: t.x + (r() - .5) * .4, y: t.y, net: pick([...NETS, ""]), diameter: .3, drill: .15, layer: "Multi"}; d.items.push(v); return [v]; }],
    ["a tie comes", () => { const x = r() * w, y = Math.floor(r() * Math.ceil(cells / 20)) * 4, net = pick(NETS); const t = {id: "tie" + (++uid), kind: "part", def: "tie", ref: "NT" + uid, x, y, angle: 0, pinNets: {"1": net, "2": net}}; d.items.push(t); return [t]; }],
    ["an object goes", () => { if (d.items.length < 4) return undefined; const i = pick(d.items); d.items.splice(d.items.indexOf(i), 1); return [i]; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  check("first");
  for (let n = 0; n < steps; n++) {
    const [name, apply] = pick(ops), before = U.mark(project), told = apply();
    if (told === undefined) continue;
    if (told !== "jump") U.checkpoint(history, future, before, name);
    if (Array.isArray(told) && r() < .7) J.record(project, {doc: d, items: told}); else J.record(project);
    check(name + " (step " + n + ")");
  }
  U.reset();
  console.log("ok - " + label + ": " + passes + " passes equal the full inspection, " + kept + " from what was kept; " + withTops + " with islands a tie joins, " + keptWithTops + " of them kept");
  assert.ok(kept > passes * .7, label + ": most passes are answered from what was kept (" + kept + " of " + passes + ")");
  assert.ok(withTops > passes * .5 && keptWithTops > withTops * .7, label + ": ties join islands, and those boards are kept (" + keptWithTops + " of " + withTops + ")");
}
// Edits a tie's answer turns on, each answered from what was kept and equal to the full inspection:
// copper that touches only a tie's bridge comes and goes; a tie leaves the copper it shared with another
// tie (whose answer stands); a definition stops and starts being a net tie, its parts read again in place;
// the net-ties module is away for a pass and back.
function tieCases() {
  const d = A.sheet("pcb", "Tie cases"), def = A.clone(WaffleNetTies.make({id: "tie", gap: .9})), defs = new Map([[def.id, def]]), project = {documents: [d], library: [def]};
  const t = {id: "t", kind: "part", def: "tie", ref: "NT1", x: 0, y: 0, angle: 0, pinNets: {"1": "A", "2": "A"}}, u = {id: "u", kind: "part", def: "tie", ref: "NT2", x: 8, y: 0, angle: 0, pinNets: {"1": "B", "2": "C"}};
  d.items.push(t, u, {id: "x", kind: "track", layer: "Top", width: .2, net: "", points: [[0, 0], [0, 3], [7.25, 3], [7.25, 0]]},
    {id: "a1", kind: "track", layer: "Top", width: .2, net: "A", points: [[-3, 0], [-.75, 0]]}, {id: "a2", kind: "track", layer: "Top", width: .2, net: "A", points: [[.75, 0], [.75, -3]]});
  U.reset(); U.mark(project);
  const cache = new WeakMap(), check = (label, kept = true) => {
    const work = L.stages(d, defs, J, cache); let s = work.next(), slices = 0;
    while (!s.done) { slices++; s = work.next(); }
    const copy = A.clone(d); copy.id += "-copy";
    assert.deepEqual(fields(s.value), fields(C.inspectFull(copy, new Map([...defs].map(([k, x]) => [k, A.clone(x)])))), "tie cases, " + label + ": the kept answer is the full inspection's");
    if (kept) assert.equal(slices, 1, "tie cases, " + label + ": answered from what was kept");
    const c = cache.get(d);
    if (c.kept) {
      let n = 0, m = 0;
      for (const r of c.items.values()) for (const e of r.ents) if (e.tie) n++;
      for (const list of c.kept.ties.parts.values()) m += list.size;
      assert.equal(m, n, "tie cases, " + label + ": the kept ties list the tie entities on the board");
    }
    return s.value;
  };
  const edit = (items, label, kept) => { if (items) J.record(project, {doc: d, items}); else J.record(project); return check(label, kept); };
  let r = check("first", false);
  assert.deepEqual(r.ties.map(a => a.nets), [["B", "C"]], "tie cases: NT2 ties B and C");
  assert.ok(r.shorts.some(s => s.netTie === "NT1"), "tie cases: NT1's bridge touches copper of B");
  const v = {id: "v", kind: "via", x: -.3, y: 0, net: "C", diameter: .2, drill: .1, layer: "Multi"};
  d.items.push(v); r = edit([v], "a via of another net on a bridge");
  const viaShort = r.shorts.find(s => s.netTie === "NT1" && s.nets.includes("C"));
  assert.ok(viaShort, "tie cases: the via shorts C through NT1");
  assert.ok(Math.hypot(viaShort.at[0] + .3, viaShort.at[1]) < 1e-9, "tie cases: the short through NT1 is marked where the via meets the bridge (" + viaShort.at + ")");
  d.items.splice(d.items.indexOf(v), 1); r = edit([v], "the via goes");
  assert.ok(!r.shorts.some(s => s.nets.includes("C")), "tie cases: the short through NT1 goes with the via");
  // A short whose objects stay but meet elsewhere is marked where they meet now.
  const sq = {id: "sq", kind: "pad", number: "1", net: "D", x: 20, y: 0, w: 1, h: 1, angle: 0, shape: "rect", layer: "Top", drill: 0}, into = {id: "zz", kind: "track", layer: "Top", width: .2, net: "E", points: [[17, .2], [20, .2]]};
  d.items.push(sq, into); r = edit([sq, into], "a track into a square pad");
  into.points = [[17, .2], [20.2, .2]]; r = edit([into], "the track's end moves inside the pad");
  assert.deepEqual(r.shorts.find(s => s.toId === "zz").at, [20.2, .2], "tie cases: the short is marked at the track's end now");
  d.items.splice(d.items.indexOf(sq), 1); d.items.splice(d.items.indexOf(into), 1); edit([sq, into], "the pad and the track go");
  t.x = -20; r = edit([t], "NT1 leaves the copper it shares with NT2");
  assert.deepEqual(r.ties.map(a => a.nets), [["B", "C"]], "tie cases: NT2's answer stands");
  t.x = 0; edit([t], "NT1 back");
  def.footprint.netTie = false; edit(null, "the definition is no net tie");
  def.footprint.netTie = true; edit(null, "the definition is a net tie again");
  const module = globalThis.WaffleNetTies;
  delete globalThis.WaffleNetTies; u.x += .01; edit([u], "without the net-ties module", false);
  globalThis.WaffleNetTies = module; u.x -= .01; edit([u], "the module back", false);
  t.x += .01; edit([t], "a tie nudged");
  // A tie whose bridge touches nothing until two vias of two nets come onto it.
  const lone = A.clone(WaffleNetTies.make({id: "lone"}));
  lone.footprint.shapes[0].points = lone.footprint.shapes[0].points.map(([x, y]) => [x, y + 2]);
  project.library.push(lone); defs.set(lone.id, lone);
  const w = {id: "w", kind: "part", def: "lone", ref: "NT3", x: 30, y: 0, angle: 0, pinNets: {"1": "D", "2": "D"}};
  d.items.push(w); edit(null, "a tie whose bridge touches nothing", false);
  const c1 = {id: "c1", kind: "via", x: 30, y: 2, net: "C", diameter: .2, drill: .1, layer: "Multi"}, c2 = {id: "c2", kind: "via", x: 30.3, y: 2, net: "E", diameter: .2, drill: .1, layer: "Multi"};
  d.items.push(c1); edit([c1], "a via onto the bridge");
  d.items.push(c2); r = edit([c2], "a via of another net onto the bridge");
  assert.ok(r.shorts.some(s => s.netTie === "NT3" && s.nets.join() === "C,E"), "tie cases: two nets meet on NT3's bridge");
  U.reset();
  console.log("ok - tie cases: copper on a bridge, ties apart, a definition re-read, the module away and back, a bridge apart");
}
// Objects changed in place that the journal does not name yet (a drag), beside an edit it does: the edit's
// pass builds the neighbours' geometry again, and must not read a changed one as it is now against
// neighbours as they were. Every answer is the full inspection's of the board as it is, or as recorded,
// never of a mixture; and once the change is recorded, or put back unrecorded, of the board as it is.
// Some changes leave every box as it was (a diagonal turned over, a square pad made round).
function drags(size, steps, seed) {
  const r = rng(seed), pick = list => list[Math.floor(r() * list.length)], NETS = 4;
  const d = A.sheet("pcb", "Drags"), w = size * 2, project = {documents: [d], library: []}, defs = new Map();
  const net = () => pick(["", "N0", "N1", "N2", "N3"]);
  for (let n = 0; n < size * size; n++) {
    const x = (n % size) * 2, y = Math.floor(n / size) * 2;
    d.items.push(n % 3 === 0 ? {id: "t" + n, kind: "track", layer: "Top", width: .2, net: "N" + n % NETS, points: [[x, y], [x + 1.6, y + 1.6]]}
      : n % 3 === 1 ? {id: "p" + n, kind: "pad", number: "1", layer: "Top", shape: "rect", x: x + .8, y: y + .8, w: 1.6, h: 1.6, angle: 0, drill: 0, net: "N" + n % NETS}
      // (one fill in four has the corners that keep its geometry after a pass)
      : {id: "g" + n, kind: "graphic", layer: "Top", net: "N" + n % NETS, fill: true, closed: true, width: 0, points: [[x, y], [x + 1.6, y], ...n % 4 ? [] : Array.from({length: 90}, (_, k) => [x + 1.6 - k / 1000, y + .1 + k / 500 + k % 2 / 100]), [x + 1.6, y + .3], [x + .3, y + .3], [x + .3, y + 1.6], [x, y + 1.6]]});
  }
  for (let n = 0; n < size; n++) d.items.push({id: "v" + n, kind: "via", x: r() * w, y: r() * w, net: net(), diameter: 1.2, drill: .2, layer: "Multi"});
  U.reset(); U.mark(project);
  const cache = new WeakMap(), full = doc => { const copy = A.clone(doc); copy.id += "-copy"; return fields(C.inspectFull(copy, defs)); };
  const pass = () => { const work = L.stages(d, defs, J, cache); let s = work.next(); while (!s.done) s = work.next(); return s.value; };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // (the contacts too: a pass that met an unrecorded change left none of a feature it had not placed)
  const settled = label => {
    const got = pass(), copy = A.clone(d); copy.id += "-copy";
    assert.ok(same(fields(got), full(d)), label); assert.equal(got.stats.contacts, L.inspect(copy, defs).stats.contacts, label + ": contacts");
    for (const x of cache.get(d).items.values()) if (x.item.points?.length !== 96) assert.ok(x.shapes === null, label + ": geometry built again went with the pass");
  };
  settled("drags: first");
  const c = cache.get(d), vias = d.items.filter(i => i.kind === "via"), still = d.items.filter(i => i.kind !== "via");
  let asRecorded = 0, asNow = 0;
  for (let n = 0; n < steps; n++) {
    const t = pick(still), v = pick(vias), was = A.clone(t), box = r() < .6;
    const [x, y] = t.points ? [Math.min(...t.points.map(p => p[0])), Math.min(...t.points.map(p => p[1]))] : [t.x - .8, t.y - .8];
    const recorded = A.clone(d);
    if (!box) { if (t.points) t.points = t.points.map(p => [p[0] + .7, p[1]]); else t.x += .7; }
    else if (t.kind === "pad") t.shape = t.shape === "rect" ? "circle" : "rect";
    else t.points = t.points.map(p => [2 * x + 1.6 - p[0], p[1]]);
    v.x = x + pick([0, .15, .8, 1.45, 1.6]); v.y = y + pick([0, .15, .8, 1.45, 1.6]);
    Object.assign(recorded.items.find(i => i.id === v.id), {x: v.x, y: v.y});
    J.record(project, {doc: d, items: [v]});
    if (r() < .3) { const work = L.stages(d, defs, J, cache); work.next(); work.return(); }
    const got = fields(pass()), before = full(recorded), now = full(d);
    if (same(got, now)) { if (!same(before, now)) asNow++; }
    else { assert.ok(same(got, before), "drags, step " + n + ": an unrecorded change of " + t.id + " beside an edit of " + v.id + " is read whole or not at all"); asRecorded++; }
    if (r() < .5) Object.assign(t, was); else J.record(project, {doc: d, items: [t]});
    settled("drags, step " + n + ": the change of " + t.id + " put back or recorded");
    assert.ok(cache.get(d) === c, "drags, step " + n + ": the graph outlives the unrecorded change");
  }
  U.reset();
  assert.ok(asNow > steps * .5 && asRecorded > 0, "drags: most unrecorded changes send the pass to the full inspection (" + asNow + " of " + steps + "), those of kept geometry do not (" + asRecorded + ")");
  console.log("ok - drags: " + steps + " unrecorded changes beside an edit, " + asNow + " answered by the full inspection, " + asRecorded + " as recorded");
}
// A part U1 (a pad of net A at 0, one of net C at 5) and a via of net B at 9, their passes against the full inspection.
function partAndVia() {
  const d = A.sheet("pcb", "Definition"), pad = (n, x) => ({number: String(n), kind: "pad", shape: "rect", x, y: 0, w: 1, h: 1, layer: "Top"}), def = {id: "def", name: "def", footprint: {pads: [pad(1, 0), pad(2, 5)], shapes: []}};
  const defs = new Map([["def", def]]), project = {documents: [d], library: [def]}, cache = new WeakMap();
  const u = {id: "u", kind: "part", def: "def", ref: "U1", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {"1": "A", "2": "C", "3": "D"}}, v = {id: "v", kind: "via", x: 9, y: 0, net: "B", diameter: .6, drill: .3, layer: "Multi"};
  d.items.push(u, v); U.reset(); U.mark(project);
  const check = label => {
    const work = L.stages(d, defs, J, cache); let s = work.next(), slices = 0;
    while (!s.done) { slices++; s = work.next(); }
    const copy = A.clone(d); copy.id += "-copy";
    assert.deepEqual(fields(s.value), fields(C.inspectFull(copy, new Map([["def", A.clone(def)]]))), "definition, " + label);
    return [s.value.shorts.length, slices];
  };
  check("first");
  return {d, u, v, def, defs, project, cache, pad, check, open: () => L.stages(d, defs, J, cache)};
}
// A definition changed in place and not recorded: its parts' prints stand and their copper does not. The
// pass that meets one is answered whole, and the outdated graph goes: the passes after it are kept again.
function changedDefinition() {
  const {d, v, def, project, cache, check} = partAndVia(), c = cache.get(d);
  def.footprint.pads[0].x = .4; v.x = -.7; J.record(project, {doc: d, items: [v]});
  assert.equal(check("its pad moved off the via, unrecorded")[0], 0);
  assert.ok(cache.get(d) !== c, "definition: the outdated graph went");
  J.record(project); check("recorded");
  v.x = .2; J.record(project, {doc: d, items: [v]});
  assert.deepEqual(check("the via on the pad"), [1, 1], "definition: kept again");
  // (a change that leaves the box of every pad there was; the via comes onto the pads of nets A and D)
  for (const [label, change, shorts] of [["a pad more", (pads, pad) => pads.push(pad(3, 1.05)), 2], ["a pad fewer", pads => pads.pop(), 1], ["a pad on the other side", pads => { pads[0].layer = "Bottom"; }, 0]]) {
    const s = partAndVia();
    if (label === "a pad on the other side") Object.assign(s.v, {kind: "track", layer: "Top", width: .2, points: [[9, 0], [12, 0]]}), J.record(s.project), s.check("a track");
    change(s.def.footprint.pads, s.pad);
    if (s.v.points) s.v.points = [[.4, 0], [.4, 3]]; else s.v.x = .4;
    J.record(s.project, {doc: s.d, items: [s.v]});
    assert.equal(s.check(label + ", unrecorded")[0], shorts, "definition: " + label);
  }
  // Recorded, and its part gone before the next pass: the part's copper is not read again.
  let s = partAndVia();
  s.v.x = 0; J.record(s.project); assert.equal(s.check("the via on the part")[0], 1);
  s.def.footprint.pads[0].w = 1.1; J.record(s.project); s.d.items.shift(); J.record(s.project);
  assert.equal(s.check("the definition changed and the part gone")[0], 0);
  // Recorded, read by a pass cut short, and put back: the parts that pass read are read again.
  s = partAndVia();
  s.v.x = 1.2; J.record(s.project); assert.equal(s.check("the via beside the part")[0], 0);
  s.def.footprint.pads[0].w = 2; J.record(s.project); const work = s.open(); work.next(); work.return();
  s.def.footprint.pads[0].w = 1; J.record(s.project);
  assert.equal(s.check("the definition put back after a pass cut short")[0], 0);
  U.reset();
  console.log("ok - a definition changed in place beside an edit, with its part gone, and put back after a pass cut short");
}
// A pass left open while the board is edited and then run on (its answer is of no board, and may be missing):
// it never ends with an error, and the passes after it are the full inspection's.
function lateRun() {
  const twin = (v, id, x) => ({...v, id, x}), edits = {
    comes: ({d, v}) => { const n = twin(v, "n", 9.1); d.items.push(n); return [n]; },
    goes: ({d}) => d.items.splice(1, 1),
    "goes and another comes": ({d, v}) => { const n = twin(v, "n", 5); d.items.splice(1, 1); d.items.push(n); return [v, n]; },
    "is replaced": ({d, v}) => { const n = twin(v, "v", .1); d.items[1] = n; return [v, n]; },
    moves: ({v}) => { v.x = 5; return [v]; }};
  for (const [name, change] of Object.entries(edits)) {
    const s = partAndVia(), {d, u, v, project} = s, record = items => J.record(project, {doc: d, items});
    v.x = .2; record([v]); let work = s.open(); work.next(); work.return();   // (nothing is kept: the next pass assembles the board)
    work = s.open(); work.next();
    record(change(s));
    while (!work.next().done);
    s.check("a via " + name + " during a pass"); u.x += .01; record([u]); s.check("the edit after a via " + name);
  }
  U.reset();
  console.log("ok - a pass run on after an edit made while it waited");
}
// Only the two endings of a pass that met a change give way to the full inspection: any other error surfaces.
function errorsSurface() {
  const {d, v, project, open, check} = partAndVia();
  v.x = 8; J.record(project, {doc: d, items: [v]});
  v.toJSON = () => { throw Error("not to be read"); };   // (the pass prints an object it reads; the full inspection does not)
  assert.throws(() => { const work = open(); while (!work.next().done); }, /not to be read/, "an error in a pass surfaces");
  delete v.toJSON; check("after the error");
  U.reset();
  console.log("ok - an error in a pass surfaces");
}
// A joined net of thousands of anchors has no airwire tree; the edit that splits it makes the tree and is
// answered from what was kept, as are the edits after it, Undo and Redo among them.
function joinedNet(count) {
  const d = A.sheet("pcb", "Joined net"), defs = new Map(), project = {documents: [d], library: []}, cache = new WeakMap(), history = [], future = [];
  for (let n = 0; n < count; n++) { const x = n % 60, y = Math.floor(n / 60); d.items.push({id: "v" + n, kind: "via", x, y, net: "J", diameter: .4, drill: .2, layer: "Multi"}); if (n) d.items.push({id: "t" + n, kind: "track", layer: "Top", width: .2, net: "J", points: [[(n - 1) % 60, Math.floor((n - 1) / 60)], [x, y]]}); }
  U.reset(); U.mark(project);
  const check = (label, islands, tree) => {
    const work = L.stages(d, defs, J, cache); let s = work.next(), slices = 0;
    while (!s.done) { slices++; s = work.next(); }
    const copy = A.clone(d); copy.id += "-copy";
    assert.deepEqual(fields(s.value), fields(C.inspectFull(copy, defs)), "joined net, " + label);
    assert.equal(s.value.nets[0].islands, islands, "joined net, " + label + ": islands");
    assert.equal(!!cache.get(d).kept.nets.get("J").wires, tree, "joined net, " + label + ": " + (tree ? "a tree" : "no tree"));
    if (label !== "first") assert.equal(slices, 1, "joined net, " + label + ": answered from what was kept");
  };
  const edit = (label, items, islands, tree, change) => { const before = U.mark(project); change(); U.checkpoint(history, future, before, label); J.record(project, {doc: d, items}); check(label, islands, tree); };
  const jump = (label, way, islands) => { assert.ok(U.jump(history, future, U.mark(project), way)); check(label, islands, true); };
  const at = id => d.items.findIndex(i => i.id === id), mid = d.items[at("t" + (count >> 1))], v = d.items[at("v7")];
  check("first", 1, false);
  edit("a via nudged on its tracks", [v], 1, false, () => { v.x += .05; });
  edit("the edit that splits it", [mid], 2, true, () => { d.items.splice(d.items.indexOf(mid), 1); });
  edit("a via moved away", [v], 3, true, () => { v.y -= 5; });
  jump("undo", -1, 2); jump("undo the split", -1, 1); jump("redo the split", 1, 2);
  // Multi-net board: initial kept pass leaves every net's wire tree lazy (ready === false); editing
  // one net materialises edit structures only for that net while untouched nets stay lazy.
  const d2 = A.sheet("pcb", "Lazy nets"), p2 = {documents: [d2], library: []}, cache2 = new WeakMap();
  d2.items.push(
    {id: "a1", kind: "via", x: 0, y: 0, net: "A", diameter: .4, drill: .2, layer: "Multi"},
    {id: "a2", kind: "via", x: 5, y: 0, net: "A", diameter: .4, drill: .2, layer: "Multi"},
    {id: "b1", kind: "via", x: 0, y: 5, net: "B", diameter: .4, drill: .2, layer: "Multi"},
    {id: "b2", kind: "via", x: 5, y: 5, net: "B", diameter: .4, drill: .2, layer: "Multi"}
  );
  U.reset(); U.mark(p2);
  const run2 = () => { const w = L.stages(d2, defs, J, cache2); let s = w.next(); while (!s.done) s = w.next(); return s.value; };
  assert.deepEqual(fields(run2()), fields(C.inspectFull(A.clone(d2), defs)), "lazy nets: first pass equals full");
  assert.equal(cache2.get(d2).kept.nets.get("A").wires.ready, false, "net A starts lazy");
  assert.equal(cache2.get(d2).kept.nets.get("B").wires.ready, false, "net B starts lazy");
  d2.items[0].x = 1; J.record(p2, {doc: d2, items: [d2.items[0]]});
  assert.deepEqual(fields(run2()), fields(C.inspectFull(A.clone(d2), defs)), "lazy nets: edit equals full");
  assert.equal(cache2.get(d2).kept.nets.get("A").wires.ready, true, "edited net A prepared its tree");
  assert.equal(cache2.get(d2).kept.nets.get("B").wires.ready, false, "untouched net B stays lazy");
  U.reset();
  console.log("ok - a joined net of " + d.items.length + " objects: the edit that splits it makes its airwire tree");
}
// WaffleHoldings keeps the graph of the project at hand while there is room, and lets go of it for room, with its
// project, or at rest once another project is at hand. The next pass builds it again.
function holdingsRelease() {
  if (!globalThis.WaffleHoldingsHost) require(appFile("holdings-host.js"));
  const d = A.sheet("pcb", "Holdings"), defs = new Map(), project = {documents: [d], library: []};
  d.items.push(
    {id: "v1", kind: "via", x: 0, y: 0, net: "N", diameter: .6, drill: .3, layer: "Multi"},
    {id: "v2", kind: "via", x: 5, y: 0, net: "N", diameter: .6, drill: .3, layer: "Multi"}
  );
  U.reset(); U.mark(project); J.touch(project); J.sync(project);
  const first = L.inspect(d, defs, J, {project});
  assert.ok(L.kept(d), "cache is held after inspect");
  assert.ok(WaffleHoldings.list().some(h => h.id === "connectivity-live"), "registered with WaffleHoldings");
  const later = () => performance.now() + WaffleHoldings.WARM + 1000;
  WaffleHoldings.look(later());
  assert.ok(L.kept(d), "a board of the project at hand keeps its graph at rest");
  WaffleHoldings.look(later(), 0);
  assert.equal(L.kept(d), null, "the graph goes when there is no room");
  const after = L.inspect(d, defs, J, {project});
  assert.deepEqual(fields(after), fields(first), "next inspect after release rebuilds identically");
  assert.ok(WaffleHoldings.list().some(h => h.id === "connectivity-live"), "re-registers holding after rebuild");
  // Updating cutouts replaces c without leaking the previous WaffleHoldings entry.
  const countConn = () => WaffleHoldings.list().filter(h => h.id === "connectivity-live").length;
  assert.equal(countConn(), 1, "exactly one connectivity-live holding");
  d.items.push({id: "cut1", kind: "graphic", layer: "Outline", cutout: true, closed: true, points: [[10, 10], [12, 10], [12, 12], [10, 12]]});
  J.touch(project); J.sync(project);
  L.inspect(d, defs, J, {project});
  assert.equal(countConn(), 1, "cutouts change ends prior holding without leaking");
  // bytes() includes the slab buffer (at least 8192 bytes for initial Float64Array(1024)).
  const entry = WaffleHoldings.list().find(h => h.id === "connectivity-live");
  assert.ok(entry.bytes >= 8192, "bytes() includes c.boxes slab (" + entry.bytes + ")");
  // First inspect without options.project, then second inspect with {project}: WaffleHoldings.shown(other) evicts "left".
  WaffleHoldings.look(later(), 0);
  L.inspect(d, defs, J);
  L.inspect(d, defs, J, {project});
  WaffleHoldings.shown({documents: [], library: []});
  assert.equal(L.kept(d), null, "shown(otherProject) evicts connectivity-live when project was supplied on later pass");
  L.inspect(d, defs, J, {project});
  U.reset(); const other = {documents: [], library: []}; U.mark(other); J.touch(other); J.sync(other);
  WaffleHoldings.look(later());
  assert.equal(L.kept(d), null, "a board of a project no longer at hand lets go at rest");
  U.reset();
  console.log("ok - the kept graph is held for the project at hand, goes for room or with its project, and is built again");
}
// The heap is measured in a process of its own, started without compilation in the background: on a busy machine that
// still holds the board of the pass before, and V8 does not take the flag once it runs.
if (process.argv.includes("--compact")) return compact();
if (process.versions?.node) require("node:child_process").execFileSync(process.execPath, ["--expose-gc", "--no-concurrent-recompilation", __filename, "--compact"], {stdio: "inherit"});
else compact();
joinedNet(3000);
holdingsRelease();
const verify = globalThis.ATRIUM_UNDO_VERIFY;
globalThis.ATRIUM_UNDO_VERIFY = false; // These two leave changes unrecorded on purpose, which a strict run (scripts/test-undo-verified.py) throws.
drags(12, quick ? 150 : 400, 21);
changedDefinition();
globalThis.ATRIUM_UNDO_VERIFY = verify;
lateRun();
errorsSurface();
tieCases();
tieGroups(6, quick ? 200 : 600, 31, "a row of ties");
tieGroups(300, quick ? 120 : 300, 32, "hundreds of ties");
sameKeys();
firstPass(64, 5);
firstPass(120, 6);
run(12, quick ? 250 : 900, 11, "small board");
run(12, quick ? 250 : 900, 4242, "small board, another seed");
run(64, quick ? 150 : 260, 7, "board of thousands");
run(12, quick ? 250 : 700, 77, "small board with net ties", true);
run(64, quick ? 150 : 260, 78, "board of thousands with net ties", true);
console.log("PASS kept islands: every pass equals the full inspection");
