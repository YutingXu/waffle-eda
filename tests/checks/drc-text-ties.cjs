"use strict";
// What the design rule check reports for a pair of objects does not depend on the order it meets them in
// (app/packages/drc/rules.js pairGap and rank, drc-certs.js, drc-online.js). The strokes of a text that a track
// crosses are all at 0 mm: the place reported is chosen by position, so a check of the whole board, of the part near
// an edit and of the same board in another order all name the same one. And the part of the board an edit is checked
// on reaches as far as a pad's own mask expansion, and reads the board's copper layers.
// Run: node tests/checks/drc-text-ties.cjs [seed]
const assert = require("node:assert/strict"), root = require("node:path").resolve(__dirname, "../..");
require(root + "/tests/e2e/modules.cjs").load(root);
const {appFile} = require(root + "/tests/support/app-source-paths.cjs");
for (const m of ["nav-common", "spatial", "kernel/geometry/mask-openings", "drc-pours", "drc-certs", "drc-online", "drc-findings", "checks", "waivers", "drc-waivers"]) {
  const f = appFile(m + ".js"); delete require.cache[require.resolve(f)]; require(f);
}
const R = WaffleRules, O = WaffleDRCOnline, C = WaffleDRCCerts;
const only = process.argv[2] ? [+process.argv[2]] : null;
const rng = seed => () => (seed = (Math.imul(seed, 1103515245) + 12345 >>> 0) % 2147483648) / 2147483648;
const drain = it => { for (;;) { const r = it.next(); if (r.done) return r.value; } };
const rules = R.migrate(R.defaults()), TYPES = ["clearance", "silkToSilk", "silkToMask", "holeToHole"];
const check = (doc, defs, opts) => R.drc(doc, defs, rules, {types: TYPES, limit: Infinity, checkMode: "online", ...opts}).violations;
// A finding without the order its two objects are named in, which follows the board.
const fact = v => JSON.stringify([v.type, v.what ?? "", [v.id, v.otherId].sort(), v.actual, v.required, v.at]);
const facts = list => list.map(fact).sort();
const board = () => { const p = Waffle.project("Text ties"); return {p, doc: p.documents.find(d => d.kind === "pcb"), defs: new Map()}; };
function crowded(seed) {
  const r = rng(seed), {p, doc, defs} = board(), at = () => [r() * 30, r() * 20], id = k => k + Math.floor(r() * 1e9).toString(36);
  doc.outline = [[-5, -5], [35, -5], [35, 25], [-5, 25]];
  defs.set("d", {id: "d", name: "d", pins: [], footprint: {pads: [-1, 1].map((x, n) => ({number: String(n + 1), x, y: 0, w: .8, h: .8, shape: "rect", layer: "Top"})),
    shapes: [{kind: "text", layer: "Silk", text: "{Ref}", x: 0, y: -1.4, size: 1},
      {kind: "line", layer: "Silk", points: [[-2, -1], [2, -1], [2, 1], [-2, 1], [-2, -1]], width: .15}]}});
  for (let n = 0; n < 24; n++) {
    const [x, y] = at(), a = r() * Math.PI, end = [x + 5 * Math.cos(a), y + 5 * Math.sin(a)];
    doc.items.push({id: id("t"), kind: "track", layer: n % 2 ? "Top" : "Bottom", net: "N" + n % 5, width: .2, points: [[x, y], end]});
  }
  for (let n = 0; n < 16; n++) { const [x, y] = at(); doc.items.push({id: id("l"), kind: "label", layer: ["Top", "Bottom", "Silk"][n % 3], text: ["REV 3", "88", "A8"][n % 3], x, y, size: 1.5, net: ""}); }
  for (let n = 0; n < 10; n++) { const [x, y] = at(); doc.items.push({id: id("v"), kind: "via", layer: "Multi", net: "N" + n % 5, x, y, diameter: .6, drill: .3}); }
  for (let n = 0; n < 6; n++) { const [x, y] = at(); doc.items.push({id: id("p"), kind: "part", def: "d", ref: "R" + n, x, y, angle: 0, layer: "Top", pinNets: {1: "N0", 2: "N1"}});
    // An overlay line across the part's outline: its strokes all touch it.
    doc.items.push({id: id("o"), kind: "graphic", layer: "Silk", width: .15, points: [[x - 2.4, y + 1.3], [x + 2.4, y - .8], [x - 2.4, y - 1.2]]}); }
  // Two filled overlay shapes that overlap, and two slots side by side: where they meet is not one place, and the one
  // measured depends on which is measured from.
  for (const [n, w, h, x, y] of [[0, 2.9, 2.2, 21.3, 21.1], [1, 1.3, 3, 20, 22.5]]) {
    defs.set("f" + n, {id: "f" + n, name: "f", pins: [], footprint: {pads: [], shapes: [{kind: "line", layer: "Silk", fill: true, width: 0, points: [[0, 0], [w, 0], [w, h], [0, h], [0, 0]]}]}});
    doc.items.push({id: id("f"), kind: "part", def: "f" + n, ref: "F" + n, x, y, angle: 35, layer: "Top", pinNets: {}});
  }
  for (const [x, y, slotLength] of [[32, 2, 1.3], [32.3, 2.6, 1.8]]) doc.items.push({id: id("s"), kind: "pad", layer: "Multi", net: "N0", x, y, w: 3, h: .8, shape: "rect", drill: .7, slotLength});
  return {p, doc, defs};
}

for (const seed of only || [1, 2, 3, 4]) {
  const {doc, defs} = crowded(seed), want = check(doc, defs), r = rng(seed + 100);
  for (const type of TYPES) assert.ok(want.some(v => v.type === type), "seed " + seed + " has a " + type + " finding");
  assert.ok(want.filter(v => v.type === "clearance" && v.actual === 0).length > 5, "the board has overlaps, where the strokes tie");
  // The same objects in another order.
  for (let k = 0; k < 6; k++) {
    const items = doc.items.slice();
    for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [items[i], items[j]] = [items[j], items[i]]; }
    const other = {...doc, items};
    assert.deepEqual(facts(check(other, defs)), facts(want), "seed " + seed + " order " + k + ": the same findings at the same places");
    const store = C.create(other, defs, rules);
    assert.deepEqual(store.violations(), check(other, defs).filter(C.isPair), "seed " + seed + " order " + k + ": the store lists what the check does, in its order");
  }
  // The same objects among others far away, which give the search another grid and one object that covers many of its
  // cells: with 512 or more, the compiled search as well.
  for (const more of [40, 700]) {
    const far = Array.from({length: more}, (_, n) => ({id: "far" + n, kind: "via", layer: "Multi", net: "F", x: 200 + n % 40, y: 200 + Math.floor(n / 40), diameter: .2, drill: .1}));
    const long = {id: "a-long", kind: "track", layer: "Top", net: "LONG", width: .2, points: [[-4, 24], [400, 390]]};
    const near = items => facts(check({...doc, items}, defs).filter(v => !/^(far|a-long)/.test(v.id) && !/^(far|a-long)/.test(v.otherId)));
    assert.deepEqual(near([...far, ...doc.items, long]), facts(want), "seed " + seed + ": the same findings among " + more + " others");
  }
}
// A long object is named where the board has it, not first.
{
  const {doc, defs} = board();
  doc.items.push({id: "x", kind: "via", layer: "Multi", net: "A", x: 100, y: 100.2, diameter: .4, drill: .2}, {id: "a", kind: "track", layer: "Top", net: "B", width: .2, points: [[0, 0], [400, 400]]});
  assert.ok(globalThis.WaffleEngine?.gridPairs, "the compiled search is here");
  // (from 512 copper features the compiled search)
  for (const more of [60, 600]) {
    for (let n = doc.items.length - 2; n < more; n++) doc.items.push({id: "v" + n, kind: "via", layer: "Multi", net: "C", x: 300 + n, y: 0, diameter: .2, drill: .1});
    const found = check(doc, defs).filter(v => v.type === "clearance");
    assert.deepEqual(found.map(v => [v.id, v.otherId]), [["x", "a"]], "among " + more);
    assert.deepEqual(C.create(doc, defs, rules).violations(), found);
  }
}
console.log("ok - a finding and its place are the same in any order of the board, among any others, in the check and in the store");

// Two objects with a land on every layer tie on each at one point, under another rule on each. The topmost one's is
// reported, by the check in any order and by the store after any edit, so that a waiver of it holds.
const layered = seed => {
  const r = rng(seed * 31), {p, doc, defs} = board(), set = R.migrate(R.defaults()), at = () => Math.floor(r() * 5) * .8;
  const selector = layer => WaffleDesignQueryRecord.selector("layer", layer);
  for (const [layer, gap] of [["Top", .3], ["Inner 1", .5], ["Bottom", .4]]) R.placeRule(set.list, R.make("clearance", "On " + layer, {id: "on-" + layer, gap, scope: selector(layer), scope2: selector(layer)}), 1);
  doc.outline = [[-9, -9], [60, -9], [60, 60], [-9, 60]];
  for (let k = 0; k < 14; k++) doc.items.push({id: "v" + Math.floor(r() * 1e6) + "_" + k, kind: "via", layer: "Multi", net: "N" + k % 4, x: at(), y: at(), diameter: .6, drill: .3, stackMode: "full", padStack: {"Inner 1": {diameter: .6}, Bottom: {diameter: .6}}});
  for (let k = 0; k < 6; k++) doc.items.push({id: "p" + k, kind: "pad", layer: "Multi", number: "1", net: "M" + k % 3, x: at() + .4, y: at(), w: .6, h: .6, shape: "rect", drill: .3});
  doc.items.push({id: "tk", kind: "track", layer: "Inner 1", net: "Z", width: .2, points: [[30, 30], [31, 30]]});
  return {p, doc, defs, set, r};
};
const ruled = v => JSON.stringify([[v.id, v.otherId].sort(), v.ruleId, v.actual, v.required, v.at]), ruledList = list => list.filter(v => v.type === "clearance").map(ruled).sort();
const shuffled = (list, r) => { list = list.slice(); for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; } return list; };
for (const seed of only || [1, 2, 3]) {
  const {p, doc, defs, set, r} = layered(seed), fresh = d => R.drc(d, defs, set, {project: p, types: ["clearance"], limit: Infinity, checkMode: "online"}).violations;
  const want = ruledList(fresh(doc));
  for (const items of [doc.items.slice().reverse(), shuffled(doc.items, r), shuffled(doc.items, r)]) assert.deepEqual(ruledList(fresh({...doc, items})), want, "seed " + seed + ": another order of the board");
  const E = O.create(), hint = {project: p, outer: "o", pours: 0}; let at = 1;
  const first = E.update(doc, defs, set, {...hint, from: null, to: at, ids: null, items: null}).violations;
  drain(E.buildStore()); assert.ok(E.store());
  for (const v of first) if (v.type === "clearance") WaffleDRCWaivers.add(doc, v, {note: "accepted"});
  const step = (ids, items) => { const list = E.update(doc, defs, set, {...hint, from: at, to: ++at, ids, items}).violations; return list.filter(v => v.type === "clearance"); };
  for (let n = 0; n < 30; n++) {
    let held;
    if (n % 5 === 4) { const q = set.list.find(x => x.id === "clearance-1"); q.gap = q.gap === .2 ? .19 : .2; held = step(new Set(), new Map()); }
    else {
      // There and back, by a nanometre: the board is the same, the store's own list is not.
      const k = Math.floor(r() * doc.items.length), it = doc.items[k];
      for (const now of [it.points ? {...it, points: it.points.map(([x, y]) => [x, y + 1e-6])} : {...it, y: it.y + 1e-6}, it]) { doc.items[k] = now; held = step(new Set([it.id]), new Map([[it.id, now]])); }
      if (set.list.find(x => x.id === "clearance-1").gap === .2) assert.equal(WaffleDRCWaivers.split(doc, held).active.length, 0, "seed " + seed + " step " + n + ": a waived finding stays waived");
    }
    assert.deepEqual(ruledList(held), ruledList(fresh(doc)), "seed " + seed + " step " + n + ": online");
    assert.deepEqual(ruledList(E.store().violations()), ruledList(fresh(doc)), "seed " + seed + " step " + n + ": the store");
  }
}
// Hole cells: the hole of each of two pads to the other's copper is one finding, the same in any order.
for (const seed of only || [1, 2, 3]) {
  const {doc, defs, r} = layered(seed), set = R.migrate(R.defaults());
  set.list.find(x => x.type === "clearance").objects = {"via-hole": .5, "th-hole": .5, "track-hole": .4};
  const found = d => R.drc(d, defs, set, {types: ["clearance"], limit: Infinity, checkMode: "online"}).violations.filter(v => v.what === "Hole clearance");
  const facts = list => list.map(v => JSON.stringify([v.id, v.otherId, v.title, v.actual, v.required, v.at, v.otherAt, v.kinds])).sort(), want = facts(found(doc));
  assert.ok(want.length > 5);
  for (const items of [doc.items.slice().reverse(), shuffled(doc.items, r), shuffled(doc.items, r)]) assert.deepEqual(facts(found({...doc, items})), want, "seed " + seed + ": holes in another order of the board");
}
// The ranking itself: of all the places two objects come too close at, no two that differ rank the same, and the
// least is the one reported. (Every pair of features measured here, not by the check's own search.)
{
  const K = R.kit; let ties = 0;
  for (const seed of [1, 2]) {
    const {p, doc, defs, set} = layered(seed), F = K.extract(doc, defs, {project: p}).copper, C2 = K.compile(set, {doc, defs, project: p}), pairs = new Map();
    F.forEach((x, i) => F.forEach((y, j) => {
      if (j <= i || x.net === y.net || x.span[1] < y.span[0] || y.span[1] < x.span[0]) return;
      const [a, b, first, second] = x.id < y.id ? [x, y, i, j] : [y, x, j, i], rule = C2.clearanceRule(x, y), required = K.clearanceGap(rule, x.ck, y.ck), g = K.pieceGap(a, b, required);
      if (!(g.d + K.EPS < required)) return;
      const key = a.obj + "|" + b.obj; if (!pairs.has(key)) pairs.set(key, []);
      pairs.get(key).push({d: g.d, at: g.at, first, second, rule: rule.id, required, ids: [a.id, b.id].sort()});
    }));
    for (const list of pairs.values()) for (const x of list) for (const y of list) {
      const n = K.rank(x, y);
      if (x === y) assert.equal(n, 0); else assert.ok(n && Math.sign(n) === -Math.sign(K.rank(y, x)), "two places of a pair rank the same: " + JSON.stringify([x, y]));
      if (x !== y && x.d === y.d && String(x.at) === String(y.at) && x.rule !== y.rule) ties++;
    }
    const least = [...pairs.values()].map(list => list.sort(K.rank)[0]).map(c => JSON.stringify([c.ids, c.rule, c.d, c.required, c.at])).sort();
    // (An object lists its lands from the top, so the topmost of equal ones is the first.)
    const top = new Map(); for (const f of F) { assert.ok(f.span[0] >= (top.get(f.obj) ?? 0), f.label); top.set(f.obj, f.span[0]); }
    assert.deepEqual(least, ruledList(R.drc(doc, defs, set, {project: p, types: ["clearance"], limit: Infinity, checkMode: "online"}).violations));
  }
  assert.ok(ties > 20, "places that differ in the rule alone");
  const base = {d: 0, at: [1, 1], first: 5, second: 5};
  for (const less of [{d: -1, at: [9, 9]}, {at: [0, 9]}, {at: [1, 0], first: 9}, {first: 0, second: 9}, {second: 0}])
    assert.ok(K.rank({...base, ...less}, base) < 0 && K.rank(base, {...base, ...less}) > 0, JSON.stringify(less));
  assert.ok(K.rank(base, {...base, at: null}) < 0 && K.rank({...base, at: null}, base) > 0, "a place before none");
}
// By name: a line that crosses a track three times is marked at the least x, wherever it starts.
for (const points of [[[0, 0], [1, 2], [2, 0], [3, 2]], [[3, 2], [2, 0], [1, 2], [0, 0]]]) {
  const {doc, defs} = board();
  doc.items.push({id: "t", kind: "track", layer: "Top", net: "A", width: .1, points: [[-5, 1], [8, 1]]}, {id: "g", kind: "track", layer: "Top", net: "B", width: .1, points});
  const [v] = check(doc, defs).filter(v => v.type === "clearance");
  assert.equal(v.actual, 0); assert.ok(v.at[0] < .7, "at " + v.at);
}
console.log("ok - of equally close places one is reported, the topmost: in the check, in the store, and in the waiver of it");

// After each edit the online engine holds what a fresh check finds, with the certificate store and without.
for (const seed of only || [1, 2]) for (const stored of [true, false]) {
  const {p, doc, defs} = crowded(seed), r = rng(seed + 7), E = O.create(), hint = {project: p, outer: "o", pours: 0};
  let at = 1;
  let held = E.update(doc, defs, rules, {...hint, from: null, to: at, ids: null, items: null});
  if (stored) drain(E.buildStore());
  assert.equal(!!E.store(), stored);
  for (let n = 0; n < 40; n++) {
    const k = Math.floor(r() * doc.items.length), it = doc.items[k], dx = (r() - .5) * .4, dy = (r() - .5) * .4;
    const now = doc.items[k] = it.points ? {...it, points: it.points.map(q => [q[0] + dx, q[1] + dy])} : {...it, x: it.x + dx, y: it.y + dy};
    held = E.update(doc, defs, rules, {...hint, from: at, to: at + 1, ids: new Set([it.id]), items: new Map([[it.id, now]])}); at++;
    assert.equal(held.mode, "incremental");
    const types = new Set(TYPES), mine = held.violations.filter(v => types.has(v.type));
    assert.deepEqual(facts(mine), facts(check(doc, defs)), "seed " + seed + (stored ? " with" : " without") + " the store, move " + n + " of a " + it.kind);
  }
}
console.log("ok - after each move the online findings are a fresh check's, none lost, doubled or elsewhere");

// A pad's own mask expansion reaches farther than any rule says.
{
  const pad = (id, x, extra) => ({id, kind: "pad", layer: "Top", net: "N", x, y: 0, w: 1, h: 1, shape: "rect", ...extra});
  const text = {id: "txt", kind: "label", layer: "Silk", text: "I", x: 0, y: 0, size: 1, net: ""}, reach = O.reachOf(rules),
    // Farther than an edit's neighbours are looked for by the rules alone.
    wide = {maskExpansion: 2 * reach + 2}, far = wide.maskExpansion + .5;
  const mask = (list, id) => list.filter(v => v.type === "silkToMask" && (v.id === id || v.otherId === id)).map(fact).sort();
  const open = (...items) => { const {p, doc, defs} = board(); doc.items.push(...items); const E = O.create(); E.update(doc, defs, rules, {project: p, outer: "o", pours: 0, from: null, to: 1, ids: null, items: null}); return {p, doc, defs, E}; };
  const edit = ({p, doc, defs, E}, now) => { const k = doc.items.findIndex(i => i.id === now.id); if (k < 0) doc.items.push(now); else doc.items[k] = now;
    return E.update(doc, defs, rules, {project: p, outer: "o", pours: 0, from: E.at(), to: E.at() + 1, ids: new Set([now.id]), items: new Map([[now.id, now]])}).violations; };
  for (const [name, start, now] of [["the pad is added", [text], pad("pad", far, wide)], ["the pad's expansion grows", [text, pad("pad", far)], pad("pad", far, wide)],
    ["the text comes near", [{...text, x: -5 * far}, pad("pad", far, wide)], text], ["the expansion goes", [text, pad("pad", far, wide)], pad("pad", far)]]) {
    const b = open(...start), changed = new Set([now.id]);
    // While it is dragged, before the edit: the preview and the check before a commit.
    const dragged = b.E.preview(b.doc, b.defs, rules, {items: [now]}, {project: b.p}).local, alone = O.preview(b.doc, b.defs, rules, {items: [now]}, {project: b.p}).local;
    const held = edit(b, now), want = mask(check(b.doc, b.defs), "txt");
    assert.equal(want.length, name === "the expansion goes" ? 0 : 1, name + ": the fixture");
    assert.deepEqual(mask(held, "txt"), want, name + ": online");
    if (start.some(i => i.id === now.id)) for (const [how, list] of [["the engine's preview", dragged], ["a preview of its own", alone]]) assert.deepEqual(mask(list, "txt"), want, name + ": " + how);
    assert.deepEqual(mask(O.previewTentative(b.doc, b.defs, rules, [...changed], {project: b.p, budgetMs: 1e6}).violations, "txt"), want, name + ": before a commit");
  }
  // The same opening on a part's pad: found by an edit of the text, of the part, and of its neighbour.
  {
    const def = {id: "d", name: "d", pins: [], footprint: {pads: [{number: "1", x: 1, y: 0, w: 1, h: 1, shape: "rect", layer: "Top", ...wide}, {number: "2", x: 3, y: 0, w: 1, h: 1, shape: "rect", layer: "Top", maskExpansion: .05}], shapes: []}}, part = {id: "pad", kind: "part", def: "d", ref: "U1", x: far - 1, y: 0, angle: 0, layer: "Top", pinNets: {1: "N", 2: "N"}};
    const {p, doc, defs} = board(), E = O.create(); defs.set("d", def); doc.items.push({...text, x: -5 * far}, part);
    E.update(doc, defs, rules, {project: p, outer: "o", pours: 0, from: null, to: 1, ids: null, items: null});
    const b = {p, doc, defs, E};
    for (const [name, now] of [["the text comes near a part", text], ["the part moves", {...part, x: far - 1.1}], ["the text moves", {...text, x: .1}]]) {
      const dragged = E.preview(doc, defs, rules, {items: [now]}, {project: p}).violations, alone = O.preview(doc, defs, rules, {items: [now]}, {project: p}).local, held = edit(b, now), want = mask(check(doc, defs), "txt");
      assert.equal(want.length, 1, name);
      for (const [how, list] of [["online", held], ["the engine's preview", dragged], ["a preview of its own", alone], ["before a commit", O.previewTentative(doc, defs, rules, [now.id], {project: p, budgetMs: 1e6}).violations]]) assert.deepEqual(mask(list, "txt"), want, name + ": " + how);
    }
  }
  // The place reported lies midway between the text and the land, well off the text: an edit beside that place, too
  // far from the text to look at it, keeps the finding.
  for (const grown of [false, true]) {
    const b = open(text, pad("pad", far, grown ? null : wide), pad("by", -5 * far));
    if (grown) edit(b, pad("pad", far, wide));
    const [found] = check(b.doc, b.defs).filter(v => v.type === "silkToMask"), by = {...pad("by", found.at[0] + .9 * reach + .1), w: .2, h: .2};
    assert.ok(by.x - .1 - 2 * reach > .4, "the text is out of the edit's reach");
    const dragged = b.E.preview(b.doc, b.defs, rules, {items: [by]}, {project: b.p}).violations;
    const held = edit(b, by), want = mask(check(b.doc, b.defs), "txt");
    assert.equal(want.length, 1);
    assert.deepEqual(mask(held, "txt"), want, "an edit beside the place: online" + (grown ? ", the expansion from an edit" : ""));
    assert.deepEqual(mask(dragged, "txt"), want, "an edit beside the place: the engine's preview");
  }
  console.log("ok - a pad's own mask expansion is within reach of an edit of it, or of what lies near it");
}
// A board that stores no stack has the copper layers its objects use, here one far from the edit.
{
  const {p, doc, defs} = board();
  doc.items.push({id: "far", kind: "track", layer: "Inner 1", net: "B", width: .2, points: [[80, 80], [90, 80]]},
    {id: "via", kind: "via", x: 10, y: 10, diameter: 1, drill: .3, layer: "Multi", net: "A", stackMode: "full", padStack: {"Inner 1": {diameter: .34}}});
  const moved = {...doc.items[1], x: 10.1}, rings = list => list.filter(v => v.type === "annularRing" && v.id === "via").map(v => v.actual.toFixed(3));
  const E = O.create(); E.update(doc, defs, rules, {project: p, outer: "o", pours: 0, from: null, to: 1, ids: null, items: null});
  assert.deepEqual(rings(R.drc(doc, defs, rules, {checkMode: "online"}).violations), ["0.020"]);
  assert.deepEqual(rings(E.preview(doc, defs, rules, {items: [moved]}, {project: p}).local), ["0.020"], "the engine's preview");
  // (which has the board's layers from the check, and does not list them again for each step of a drag)
  let listed = 0;
  globalThis.WaffleRules = {...R, boardLayers: (...a) => (listed++, R.boardLayers(...a))};
  try { E.preview(doc, defs, rules, {items: [moved]}, {project: p}); } finally { globalThis.WaffleRules = R; }
  assert.equal(listed, 0, "the engine's preview reads the layers the check listed");
  assert.deepEqual(rings(O.preview(doc, defs, rules, {items: [moved]}, {project: p}).local), ["0.020"], "a preview of its own");
  assert.deepEqual(rings(O.previewTentative(doc, defs, rules, ["via"], {project: p, budgetMs: 1e6}).violations), ["0.020"], "before a commit");
  console.log("ok - a dragged via's land on an inner layer is checked as the committed one is");
}
// A waiver saved with another of the equally close places, or with its objects named the other way round, still holds.
{
  const {doc, defs} = crowded(1), found = check(doc, defs), W = WaffleDRCWaivers;
  let tried = 0;
  for (const v of found) {
    if (!v.at || !v.otherId || v.id === v.otherId) continue;
    const saved = {...doc, drcWaivers: []}, before = {...v, id: v.otherId, otherId: v.id, title: v.title.split(" ↔ ").reverse().join(" ↔ "), at: [v.at[0] + 1.5, v.at[1] - 1.5], otherAt: v.at};
    W.add(saved, before, {note: "accepted"});
    assert.ok(saved.drcWaivers[0].at.every((x, k) => Math.abs(x - before.at[k]) < .001), "the waiver records the place it was made at");
    const {active, waived} = W.split(saved, found);
    assert.ok(waived.some(x => x.violation === v), v.type + " " + v.title + " stays waived");
    assert.equal(active.includes(v), false);
    tried++;
  }
  assert.ok(tried > 20);
  console.log("ok - a waiver made at another place of the same overlap still holds (" + tried + " findings)");
}
