"use strict";
// One change summary per edit (app/kernel/transactions/edit-summary.js). Seeded random changes run
// through the real undo journal, undo and redo among them, and after every step the summary is
// checked against what it replaces:
//   - each object as it was, read from the journal, equals what a snapshot of the board before the
//     step says of it, for a reader that follows every step and for readers several steps behind;
//   - its nets and boxes agree with each consumer's own reading of an object where one is left,
//     restated here with its source (equal, equal once "" is dropped, or contained: a larger box
//     only widens a re-check);
//   - the rule scope answer equals a table the test keeps itself, also for a reader that lags;
//   - a worker's mirror of the board gives the same summary as the editor.
// Run: node tests/checks/edit-summary.cjs [--quick]
const assert = require("node:assert/strict");
// The worker's mirror runs in a global of its own, which only Node offers; JavaScriptCore runs the rest.
let fs = null, vm = null, path = null;
try { fs = require("node:fs"); vm = require("node:vm"); path = require("node:path"); if (typeof vm.createContext !== "function" || typeof structuredClone !== "function") vm = null; } catch { vm = null; }
const B = require("./support/scope-board.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["geometry", "land-contours", "nav-common", "edit-summary"]) require(appFile(m + ".js"));
const {rng, pick, defs, TYPES, NETS} = B;
const U = WaffleUndoStore, J = WaffleJournal, E = WaffleEditSummary, R = WaffleRules, K = R.kit, A = Waffle, quick = process.argv.includes("--quick");
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log("ok - " + name); };
const sorted = list => [...list].sort();
const inside = (a, b, eps = 1e-9) => !a || !!b && a[0] >= b[0] - eps && a[1] >= b[1] - eps && a[2] <= b[2] + eps && a[3] <= b[3] + eps;

// A board with every kind of object a consumer reads, and its changes through the journal.
function setup(seed, list = B.narrow()) {
  const r = rng(seed), S = B.board(r, list), {doc, project} = S;
  let uid = 0;
  const id = p => p + "x" + (++uid);
  const arc = () => { const s = {kind: "arc", c: [8 + r() * 40, 8 + r() * 24], r: 1 + r() * 3, start: r() * 360, end: r() * 360, ccw: r() < .5}; return {id: id("a"), kind: "track", net: pick(r, NETS), layer: "Top", width: .2, arc: s, points: A.arcProjection(s, 30)}; };
  const extra = {
    arc,
    pad: () => ({id: id("d"), kind: "pad", net: r() < .3 ? "" : pick(r, NETS), layer: pick(r, ["Top", "Multi"]), x: r() * 60, y: r() * 40, w: 1, h: .6, shape: "rect", ...(r() < .5 && {drill: .3})}),
    graphic: () => ({id: id("g"), kind: "graphic", layer: pick(r, ["Top", "Top Silk"]), width: .15, points: [[r() * 50, r() * 30], [r() * 50, r() * 30], [r() * 50, r() * 30]], ...(r() < .4 && {fill: true, net: pick(r, NETS)})}),
    label: () => ({id: id("l"), kind: "label", layer: "Top Silk", x: r() * 60, y: r() * 40, text: "T" + uid, size: 1})};
  for (const make of Object.values(extra)) for (let k = 0; k < 4; k++) doc.items.push(make());
  assert.ok(doc.items.some(i => i.arc && A.pathArc(i)), "the board has a true arc");
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [], parked = [];
  const kinds = k => doc.items.filter(i => i.kind === k);
  const ops = [...B.operations(S, r),
    ["add arc", () => { doc.items.push(extra.arc()); }], ["add pad", () => { doc.items.push(extra.pad()); }],
    ["add graphic", () => { doc.items.push(extra.graphic()); }], ["add label", () => { doc.items.push(extra.label()); }],
    ["move via", () => { const v = pick(r, kinds("via")); v.x = r() * 60; v.y = r() * 40; }],
    ["pad net", () => { const p = pick(r, kinds("pad")); if (!p) return undefined; p.net = r() < .3 ? "" : pick(r, NETS); }],
    ["unconnect pin", () => { const p = pick(r, kinds("part")); p.pinNets = {...p.pinNets, [pick(r, ["1", "2"])]: pick(r, ["", null])}; }],
    ["move graphic", () => { const g = pick(r, kinds("graphic")); if (!g) return undefined; g.points = g.points.map(q => [q[0] + 1, q[1] - 1]); }],
    ["remove via", () => { const v = pick(r, kinds("via")); if (kinds("via").length < 6) return undefined; doc.items.splice(doc.items.indexOf(v), 1); }],
    // The same object leaves the board and comes back in a later step.
    ["park track", () => { const t = pick(r, kinds("track")); if (parked.length > 2) return undefined; doc.items.splice(doc.items.indexOf(t), 1); parked.push(t); }],
    // (An undo may already have put it back.)
    ["return track", () => { const t = parked.pop(); if (!t || doc.items.includes(t) || doc.items.some(i => i.id === t.id)) return undefined; t.width = pick(r, [.15, .25]); doc.items.splice(Math.floor(r() * doc.items.length), 0, t); }],
    ["rename id", () => { const t = pick(r, kinds("track")); t.id = id("t"); }],
    // Another object put in place of one, under its id (as a paste over, or an import, does).
    ["replace via", () => { const v = pick(r, kinds("via")); doc.items[doc.items.indexOf(v)] = {...v, x: r() * 60}; }],
    ["replace part", () => { const p = pick(r, kinds("part")); if (!p) return undefined; doc.items[doc.items.indexOf(p)] = {...p, y: r() * 40}; }],
    ["many", () => { for (let k = 0; k < 12; k++) { const t = pick(r, kinds("track")); t.net = pick(r, NETS); const v = pick(r, kinds("via")); v.x = r() * 60; } }],
    ["outline", () => { doc.outline = [[0, 0], [60 + r(), 0], [60, 40], [0, 40]]; }],
    ["undo", () => { if (!history.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), -1)); return "jump"; }],
    ["redo", () => { if (!future.length) return undefined; assert.ok(U.jump(history, future, U.mark(project), 1)); return "jump"; }]];
  function step() {
    for (;;) {
      const [name, apply] = pick(r, ops), before = U.mark(project), result = apply();
      if (result === undefined && ["remove part", "add rule", "remove rule", "move anchor", "rename anchor", "rename part"].includes(name) && JSON.stringify(U.mark(project)) === JSON.stringify(before)) { J.record(project); continue; }
      if (result !== "jump") U.checkpoint(history, future, before, name);
      J.record(project);
      return name;
    }
  }
  return {S, doc, project, r, step, env: {defs, project}};
}
const read = side => side && {kind: side.kind, nets: sorted(side.nets), ref: side.ref, layers: side.layers, copper: side.box("copper"), extent: side.box("extent")};
function snapshot(doc) {
  const out = new Map(), copper = WaffleLandContours.copperLookup(doc, defs);
  for (const i of doc.items) out.set(i.id, {json: JSON.stringify(i), facts: read(E.facts(i, doc, defs, copper))});
  return out;
}
// What a pair of snapshots says changed: id -> [was, now] facts.
function differences(a, b) {
  const out = new Map();
  for (const [id, x] of a) if (b.get(id)?.json !== x.json) out.set(id, [x.facts, b.get(id)?.facts ?? null]);
  for (const [id, x] of b) if (!a.has(id)) out.set(id, [null, x.facts]);
  return out;
}
function same(label, S, a, b) {
  const want = differences(a, b);
  for (const id of want.keys()) assert.ok(S.objects.has(id), label + ": " + id + " differs and is not listed");
  for (const [id, o] of S.objects) {
    // An object edited and put back within the range is listed with two equal sides.
    if (!want.has(id)) assert.equal(a.get(id)?.json, b.get(id)?.json, label + ": " + id + " is listed and did not change");
    const [was, now] = want.get(id) ?? [a.get(id).facts, b.get(id).facts];
    assert.deepEqual(read(o.was), was, label + ": " + id + " as it was");
    assert.deepEqual(read(o.now), now, label + ": " + id + " as it is");
  }
}

const main = async () => {
await test("each object as it was comes from the journal, for a reader at every step and for readers behind", () => {
  const seeds = quick ? 3 : 12, steps = quick ? 120 : 400, told = new Map();
  let edits = 0, removed = 0, added = 0, renamed = 0, shared = 0, replaced = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    const T = setup(seed), {doc, env} = T;
    // Three readers: every step, every third, and at random.
    const readers = [1, 3, 0].map(every => ({every, cursor: E.cursor(doc, env), snap: snapshot(doc)}));
    for (let k = 1; k <= steps; k++) {
      const name = T.step(), now = snapshot(doc);
      told.set(name, (told.get(name) || 0) + 1);
      for (const reader of readers) {
        if (reader.every ? k % reader.every : T.r() < .7) continue;
        const S = E.of(doc, reader.cursor, env), label = "seed " + seed + " step " + k + " (" + name + ", reader " + reader.every + ")";
        assert.ok(S, label + ": the journal covers the range");
        same(label, S, reader.snap, now);
        // The shape of WaffleJournal.changed, for a consumer that needs only that.
        const ch = J.changed(doc, S.from);
        // (changed() also lists an id an object bore only in between: on the board at neither end.)
        for (const id of ch.ids) assert.ok(S.ids.has(id) || !reader.snap.has(id) && !now.has(id), label + ": " + id);
        for (const id of S.ids) assert.ok(ch.ids.has(id), label + ": " + id);
        assert.deepEqual(sorted(S.items.keys()), sorted(ch.items.keys()));
        for (const [id, item] of S.items) assert.equal(item, ch.items.get(id));
        // Readers at one position share one summary.
        if (E.of(doc, reader.cursor, env) === S) shared++;
        for (const [id, o] of S.objects) {
          edits++; if (!o.now) removed++; if (!o.was) added++;
          // The object on the board under the id, and the one that left it for another.
          assert.equal(o.live, o.now ? doc.items.find(i => i.id === id) : null, label + ": " + id + " is the object on the board");
          if (o.left) { assert.ok(o.was && o.now && o.left !== o.live && !doc.items.includes(o.left), label + ": " + id + " left for another"); replaced++; }
        }
        if ([...S.objects.values()].some(o => !o.was) && [...S.objects.values()].some(o => !o.now) && name === "rename id") renamed++;
        reader.cursor = S.cursor; reader.snap = now;
      }
    }
  }
  for (const k of ["undo", "redo", "park track", "return track", "rename id", "replace via", "replace part", "many", "add arc", "remove part", "unconnect pin"]) assert.ok(told.get(k) > 0, k + " ran");
  assert.ok(edits > 500 && removed > 20 && added > 20 && renamed > 0 && shared > 100 && replaced > 20, JSON.stringify({edits, removed, added, renamed, shared, replaced}));
  console.log("  " + edits + " edited objects checked (" + added + " added, " + removed + " removed)");
});

await test("a side read later still describes its own position", () => {
  const T = setup(41), {doc, env} = T, c = E.cursor(doc, env), before = snapshot(doc);
  const via = doc.items.find(i => i.kind === "via"), part = doc.items.find(i => i.kind === "part");
  via.x += 3; part.pinNets = {...part.pinNets, "1": "N13"};
  J.touch(T.project); J.sync(T.project);
  const S = E.of(doc, c, env), at = snapshot(doc);
  // The board moves on before anything of the summary is read.
  via.x += 7; part.pinNets = {...part.pinNets, "1": "N2"}; doc.items.splice(doc.items.indexOf(part), 1);
  J.touch(T.project); J.sync(T.project);
  same("read after a later edit", S, before, at);
  assert.equal(S.scope(TYPES).why, "stale", "the scope table follows the board as it is, so a summary the journal has left cannot ask");
});

await test("an object edited step after step is read once per step", () => {
  const T = setup(43), {doc, project, env} = T;
  const via = doc.items.find(i => i.kind === "via"), part = doc.items.find(i => i.kind === "part"), track = doc.items.find(i => i.kind === "track" && !i.arc);
  E.reset(doc);
  let cursor = E.cursor(doc, env), snap = snapshot(doc);
  const stepOf = (k, outside) => {
    via.x += 1; part.x += .5; track.points = track.points.map(q => [q[0] + .25, q[1]]);
    if (k === 3) part.pinNets = {...part.pinNets, "1": "N7"};
    if (outside) doc.outline = [[0, 0], [61 + k, 0], [61, 40], [0, 40]];
    J.touch(project); J.sync(project);
    const now = snapshot(doc), before = E.stats(), S = E.of(doc, cursor, env);
    same("drag step " + k, S, snap, now);
    const after = E.stats(), d = key => after[key] - before[key];
    cursor = S.cursor; snap = now;
    return {S, d, now};
  };
  stepOf(0);
  for (let k = 1; k <= 5; k++) {
    const {d} = stepOf(k);
    // As it was is what the step before found it to be: nothing is parsed, and only the new side is worked out.
    assert.deepEqual([d("carried"), d("parses"), d("boxes")], [3, 0, 6], "step " + k);
  }
  // A reader two steps behind starts where the first reader's last summary ended.
  {
    const mid = E.cursor(doc, env), midSnap = snap;
    stepOf(6); const {now} = stepOf(7);
    const before = E.stats(), S = E.of(doc, mid, env);
    same("a reader behind", S, midSnap, now);
    assert.equal(E.stats().carried - before.carried, 3);
  }
  // A change outside the items (here the outline) may change what an object's facts are read
  // against, so nothing is taken over across it.
  const {d} = stepOf(8, true);
  assert.deepEqual([d("carried"), d("parses")], [0, 3]);
  // A summary that ended before this one starts does not describe its start.
  {
    via.x += 2; J.touch(project); J.sync(project);   // a step nobody reads
    const c = E.cursor(doc, env), at = snapshot(doc);
    via.x += 2; J.touch(project); J.sync(project);
    const before = E.stats(), S = E.of(doc, c, env);
    snap = snapshot(doc); cursor = S.cursor;
    same("after an unread step", S, at, snap);
    assert.equal(E.stats().carried - before.carried, 0);
  }
  // Two objects under one id: what the last summary knew of one is not the other's.
  {
    const other = doc.items.find(i => i.kind === "via" && i !== via);
    other.id = via.id; J.touch(project); J.sync(project);
    cursor = E.cursor(doc, env);
    via.x += 1; J.touch(project); J.sync(project);
    const first = E.of(doc, cursor, env);
    read(first.objects.get(via.id).now);
    const was = read(E.facts(other, doc, defs));
    other.y += 3; J.touch(project); J.sync(project);
    const S = E.of(doc, first.cursor, env), o = S.objects.get(via.id);
    assert.equal(o.live, other);
    assert.deepEqual(read(o.was), was);
  }
});

await test("the board's copper layers are read again when the stack-up changes", () => {
  const T = setup(44), {doc, project, env} = T, layers = n => WaffleStackup.preset(n);
  // A land that is wider on inner layers: its copper box depends on which layers the board has.
  const pad = {id: "stacked", kind: "pad", net: "N1", layer: "Multi", x: 20, y: 20, w: 1, h: 1, shape: "rect", drill: .3, stackMode: "topMiddleBottom",
    padStack: {Top: {w: 1, h: 1}, Mid: {w: 3, h: 3}, Bottom: {w: 1, h: 1}}};
  doc.items.push(pad); doc.stackup = layers(2);
  J.touch(project); J.sync(project);
  const width = b => Math.round((b[2] - b[0]) * 100) / 100, edit = () => { pad.x += 1; J.touch(project); J.sync(project); };
  edit();
  const first = E.of(doc, E.cursor(doc, env), env), c = first.cursor;
  edit();
  const two = E.of(doc, c, env), narrow = two.objects.get(pad.id).now.box("copper");
  assert.deepEqual(narrow, E.facts(pad, doc, defs).box("copper"));
  doc.stackup = layers(4);
  edit();
  const three = E.of(doc, two.cursor, env), wide = three.objects.get(pad.id).now.box("copper");
  assert.deepEqual(wide, E.facts(pad, doc, defs).box("copper"));
  assert.ok(width(wide) > width(narrow), "the inner land is wider: " + width(narrow) + " then " + width(wide));
  assert.ok(three.outside.keys.has("stackup"));
});

await test("on a list of thousands, an object added, edited and removed is still covered", () => {
  // (The store looks positions up differently in lists of 512 elements and more.)
  const project = A.project("Large"), doc = project.documents.find(d => d.kind === "pcb") || project.documents[0];
  doc.kind = "pcb"; doc.items = Array.from({length: 2000}, (_, k) => ({id: "v" + k, kind: "via", x: k % 50, y: Math.floor(k / 50), net: "N" + k % 7, layer: "Multi", diameter: .6, drill: .3}));
  U.reset(); J.touch(project); J.sync(project);
  const env = {defs, project}, record = () => { J.touch(project); J.sync(project); };
  let cursor = E.cursor(doc, env), snap = snapshot(doc);
  const step = (label, change) => { change(); record(); const S = E.of(doc, cursor, env), now = snapshot(doc); assert.ok(S, label + ": the journal covers it"); same(label, S, snap, now); cursor = S.cursor; snap = now; return S; };
  for (let k = 0; k < 6; k++) step("warm " + k, () => { doc.items[k * 300].x += 1; });
  const added = {id: "added", kind: "via", x: 3, y: 3, net: "N1", layer: "Multi", diameter: .6, drill: .3}, mid = {id: "mid", kind: "via", x: 4, y: 4, net: "N2", layer: "Multi", diameter: .6, drill: .3};
  assert.equal(step("append", () => { doc.items.push(added); }).objects.get("added").was, null);
  step("edit the added object", () => { added.x = 9; doc.items[10].x += 1; });
  step("insert in the middle", () => { doc.items.splice(700, 0, mid); });
  step("edit after an insertion", () => { mid.net = "N3"; doc.items[1500].x += 1; doc.items[5].x += 1; });
  assert.equal(step("remove", () => { doc.items.splice(doc.items.indexOf(added), 1); doc.items.splice(3, 1); }).objects.get("added").now, null);
  step("edit after a removal", () => { doc.items[900].x += 1; mid.x += 1; });
  {
    const old = doc.items[1200], put = {...old, x: old.x + 2}, o = step("replace under the id", () => { doc.items[1200] = put; }).objects.get(old.id);
    assert.ok(o.was && o.now && o.live === put && o.left === old, "one entry for the id: the object that left and the one that came");
  }
  step("replace the list", () => { doc.items = doc.items.filter(i => i !== mid); doc.items[40].x += 1; });
});

await test("a part's lands are those of the footprint it is placed with", () => {
  const lands = at => [{number: "1", x: -at, y: 0, w: .6, h: .6, shape: "rect"}, {number: "2", x: at, y: 0, w: .6, h: .6, shape: "rect"}];
  const def = {id: "two-fp", name: "Two", prefix: "U", footprint: {name: "narrow", shapes: [], pads: lands(1)}, footprints: [{name: "narrow", shapes: [], pads: lands(1)}, {name: "wide", shapes: [], pads: lands(6)}]};
  const doc = A.sheet("pcb", "Board"), own = new Map([[def.id, def]]);
  const part = {id: "u1", kind: "part", def: "two-fp", ref: "U1", x: 20, y: 10, angle: 0, pinNets: {"1": "A", "2": "B"}};
  doc.items = [part];
  const narrow = E.box("copper", part, doc, own);
  assert.ok(narrow[0] > 18 && narrow[2] < 22, "the definition's first footprint: " + JSON.stringify(narrow));
  part.footprintName = "wide";
  const wide = E.box("copper", part, doc, own), extent = E.box("extent", part, doc, own);
  assert.ok(wide[0] < 14.5 && wide[2] > 25.5, "the lands of the footprint named by the part: " + JSON.stringify(wide));
  assert.ok(inside(wide, extent));
  assert.deepEqual(E.facts(part, doc, own).box("copper"), wide);
});

await test("summaries of one range read an object once between them, each with its own definitions", () => {
  const T = setup(44), {doc, project} = T, part = doc.items.find(i => i.kind === "part"), track = doc.items.find(i => i.kind === "track");
  const c = E.cursor(doc, {project, defs});
  part.x += 1; track.width = .37;
  J.touch(project, {doc, items: [part, track]}); J.sync(project);
  // The same definition with larger lands, as a reader with definitions of its own holds it.
  const other = new Map(defs), std = defs.get(part.def);
  other.set(part.def, {...std, footprint: {...std.footprint, pads: std.footprint.pads.map(p => ({...p, w: p.w + 4, h: p.h + 4}))}});
  const before = E.stats();
  const S = E.of(doc, c, {project, defs}), R = E.of(doc, c, {project, defs: other}), bare = E.of(doc, c.seq, {project, defs});
  assert.ok(S !== R && S !== bare && R !== bare);
  for (const X of [S, R, bare]) for (const o of X.objects.values()) { void o.was.nets; void o.was.kind; void o.now.nets; o.was.box("extent"); o.now.box("extent"); }
  assert.equal(E.stats().parses - before.parses, 2, "each object as it was is parsed once for the three");
  const o = S.objects.get(part.id), q = R.objects.get(part.id), b = bare.objects.get(part.id);
  assert.equal(q.was.item, o.was.item); assert.equal(b.was.item, o.was.item);
  assert.deepEqual(b.was.box("copper"), o.was.box("copper"), "the same definitions: the same box");
  assert.ok(!inside(q.was.box("copper"), o.was.box("copper")) && inside(o.was.box("copper"), q.was.box("copper")), "other definitions: a box of their own");
  assert.deepEqual(q.now.box("copper"), E.box("copper", part, doc, other));
  assert.deepEqual(o.now.box("copper"), E.box("copper", part, doc, defs));
  assert.equal(bare.outside, null); assert.ok(S.outside && R.outside);
});

await test("the journal says when it cannot tell", () => {
  const T = setup(42), {doc, project, env} = T, c = E.cursor(doc, env);
  const track = doc.items.find(i => i.kind === "track");
  track.width = .31; J.touch(project);
  assert.equal(E.of(doc, c, env), null, "an edit that is not recorded yet");
  assert.ok(E.of(doc, c, {...env, settle: true}), "settle records it first");
  doc.items.filter(i => i.kind === "via").slice(0, 6).forEach((via, k) => { via.x = k; J.touch(project); J.sync(project); });
  assert.equal(E.of(doc, c, {...env, limit: 3}), null, "more items than the reader allows");
  assert.equal(E.of(doc, c, env).objects.size > 3, true);
  // An object replaced by a new one under its id is that id as it was and as it is.
  {
    const old = doc.items.find(i => i.kind === "via"), at = doc.items.indexOf(old), fresh = {...old, x: old.x + 3}, c1 = E.of(doc, c, env).cursor;
    doc.items[at] = fresh;
    J.touch(project, {doc, items: [old, fresh]}); J.sync(project);
    const o = E.of(doc, c1, env)?.objects.get(old.id);
    assert.ok(o?.was && o.now, "a replaced object has both sides");
    assert.equal(o.was.item.x, old.x); assert.equal(o.now.item, fresh); assert.equal(o.live, fresh);
    assert.equal(E.of(doc, c1, env).items.get(old.id), fresh);
    // The same where the new object was on the board first, under an id of its own.
    const gone = doc.items.find(i => i.kind === "via" && i !== fresh), late = {...gone, id: "late-arrival", x: gone.x + 7}, c2 = E.of(doc, c, env).cursor, goneId = gone.id, goneX = gone.x;
    const record = (...items) => { J.touch(project, {doc, items}); J.sync(project); };
    doc.items.push(late); record(late);
    doc.items.splice(doc.items.indexOf(gone), 1); record(gone);
    late.id = goneId; record(late);
    const S = E.of(doc, c2, env), e = S?.objects.get(goneId);
    assert.ok(e?.was && e.now, "an object that took the id of one that left");
    assert.equal(e.was.item.x, goneX); assert.equal(e.now.item, late); assert.equal(S.items.get(goneId), late);
    assert.equal(S.objects.has("late-arrival"), false, "the id it arrived under is not on either side");
  }
  // Two objects under one id.
  const twin = doc.items.find(i => i.kind === "via"), other = doc.items.find(i => i.kind === "via" && i !== twin), c2 = E.of(doc, c, env).cursor;
  other.id = twin.id; other.x = 55; twin.x = 54;
  J.touch(project); J.sync(project);
  assert.equal(E.of(doc, c2, env), null, "two edited objects share an id");
  // A change of the document list starts the journal afresh.
  const c3 = E.cursor(doc, env);
  project.documents.push(A.sheet("schematic", "Later"));
  J.touch(project); J.sync(project);
  assert.equal(E.of(doc, c3, env), null, "a journal gap");
  assert.equal(E.of(doc, null, env), null); assert.equal(E.of(doc, 1e9, env), null);
});

await test("what changed outside the items is named", () => {
  const T = setup(43), {doc, project, env} = T;
  const sheet = A.sheet("schematic", "Sheet"); sheet.items = [{id: "w1", kind: "wire", points: [[0, 0], [1, 0]]}];
  project.documents.push(sheet);
  J.touch(project); J.sync(project);
  let c = E.cursor(doc, env);
  const after = change => { change(); J.touch(project); J.sync(project); const S = E.of(doc, c, env); assert.ok(S); c = S.cursor; const {definitionsBefore, ...o} = S.outside; return {...o, keys: sorted(S.outside.keys), definitions: S.outside.definitions && sorted(S.outside.definitions), size: S.objects.size}; };
  const quiet = {library: false, project: false, parameters: false, pours: false, documents: false, documentFields: false, keys: [], definitions: [], any: false, size: 0};
  assert.deepEqual(after(() => {}), quiet);
  assert.deepEqual(after(() => { doc.items.find(i => i.kind === "track").width = .33; }), {...quiet, size: 1});
  assert.deepEqual(after(() => { doc.rules = {...doc.rules, netClasses: {...doc.rules.netClasses, Power: ["N0"]}}; }), {...quiet, keys: ["rules"], any: true});
  assert.deepEqual(after(() => { doc.rules.list[0].gap = .31; }), {...quiet, keys: ["rules"], any: true});
  assert.deepEqual(after(() => { doc.rooms = [{...doc.rooms[0], name: "B"}]; }), {...quiet, keys: ["rooms"], any: true});
  assert.deepEqual(after(() => { doc.outline = [[0, 0], [61, 0], [61, 40], [0, 40]]; doc.stackup = {layers: [{key: "Top"}, {key: "Bottom"}]}; }), {...quiet, keys: ["outline", "stackup"], any: true});
  assert.deepEqual(after(() => { project.parameters = {...project.parameters, Extra: {id: "p-x", value: "1"}}; }), {...quiet, parameters: true, any: true});
  // The display units are a change of the project, not a gap in the journal (which would leave no summary).
  assert.deepEqual(after(() => { project.units = "mil"; }), {...quiet, project: true, any: true}, "the units");
  assert.deepEqual(after(() => { delete project.units; }), {...quiet, project: true, any: true}, "the units back");
  // The definitions a library change changed are named, from the journal's records of the library.
  assert.deepEqual(after(() => { project.library[0].name += " "; }), {...quiet, library: true, definitions: [project.library[0].id], any: true});
  {
    const [a, b] = project.library, added = {...JSON.parse(JSON.stringify(b)), id: "added-def"};
    assert.deepEqual(after(() => { b.name += " "; project.library.push(added); }), {...quiet, library: true, definitions: sorted([b.id, "added-def"]), any: true}, "changed and added");
    const old = a.id;
    assert.deepEqual(after(() => { a.id = "renamed-def"; project.library.splice(project.library.indexOf(added), 1); }), {...quiet, library: true, definitions: sorted([old, "renamed-def", "added-def"]), any: true}, "an id changed, one removed");
    // A reader several library changes behind is given every definition changed since.
    const behind = c;
    after(() => { a.id = old; }); after(() => { b.name = b.name.trim(); });
    const S = E.of(doc, behind, env);
    assert.deepEqual(sorted(S.outside.definitions), sorted([old, "renamed-def", b.id]));
    // A key of the project set: the journal has a gap there, and cannot name what changed the library.
    project.memo = "x"; J.touch(project); J.sync(project); project.library[1].name += "!"; J.touch(project); J.sync(project);
    assert.equal(E.of(doc, behind, env), null, "across a gap there is no summary");
    c = E.cursor(doc, env);
    assert.deepEqual(after(() => { b.name += "?"; }), {...quiet, library: true, definitions: [b.id], any: true}, "after the gap");
  }
  // The definitions changed in place are also given as they were (definitionsBefore); one that comes or goes is not named there (null).
  const before = change => { change(); J.touch(project); J.sync(project); const S = E.of(doc, c, env); assert.ok(S); c = S.cursor; const m = S.outside.definitionsBefore; return m && [...m.keys()].map(d => d.id); };
  assert.deepEqual(before(() => { project.library[0].name += " "; }), [project.library[0].id]);
  assert.deepEqual(before(() => { project.library[0].name += " "; project.library[1].name += " "; }), [project.library[0].id, project.library[1].id]);
  assert.equal(before(() => { project.library.push({...A.clone(project.library[0]), id: "copy"}); }), null);
  assert.deepEqual(before(() => { project.library[0].name += " "; }), [project.library[0].id], "after a definition came, the next change is named again");
  project.library.pop(); J.touch(project); J.sync(project); c = E.cursor(doc, env);
  assert.deepEqual(after(() => { sheet.items[0].points = [[0, 0], [2, 0]]; }), {...quiet, documents: true, any: true}, "an object of another document");
  assert.deepEqual(after(() => { sheet.name = "Renamed"; }), {...quiet, documents: true, documentFields: true, any: true}, "a field of another document");
  // A position reads the journal's count for the other documents, not the documents: a folder project
  // holds them unread, and reading one would load it.
  {
    const at = project.documents.indexOf(sheet), slot = Object.getOwnPropertyDescriptor(project.documents, at);
    assert.ok(at > project.documents.indexOf(doc));
    doc.items.find(i => i.kind === "track").width = .34; J.touch(project); J.sync(project);
    Object.defineProperty(project.documents, at, {configurable: true, get() { throw Error("a position read another document"); }});
    try {
      assert.ok(E.cursor(doc, env)?.stamp);
      const S = E.of(doc, c, env); assert.ok(S); c = S.cursor;
      assert.equal(S.outside.documents, false);
      assert.equal(S.objects.size, 1);
    } finally { Object.defineProperty(project.documents, at, slot); }
  }
  assert.deepEqual(after(() => { doc.pcbDrawing = {pours: []}; }), {...quiet, keys: ["pcbDrawing"], any: true});
  assert.deepEqual(after(() => { doc.pcbDrawing.pours = [{id: "r1", polygon: "x", layer: "Top", net: "N0", data: "0"}]; }), {...quiet, pours: true}, "a refill alone is not an outside change");
  // A refill after a summary of the same range was made: the next summary of that range says so,
  // and its cursor is past it.
  {
    const quietly = E.of(doc, c, env);
    assert.equal(quietly.outside.pours, false); assert.equal(quietly.objects.size, 0);
    doc.pcbDrawing.pours = [{id: "r2", polygon: "x", layer: "Top", net: "N0", data: "1"}]; J.touch(project); J.sync(project);
    const refilled = E.of(doc, c, env);
    assert.notEqual(refilled, quietly); assert.equal(refilled.outside.pours, true); assert.equal(refilled.outside.any, false);
    assert.equal(E.of(doc, c, env), refilled, "asked again, the same summary");
    assert.equal(E.of(doc, refilled.cursor, env).outside.pours, false, "a reader past the refill");
    c = refilled.cursor;
  }
  // A bare journal position cannot say.
  assert.equal(E.of(doc, c.seq, env).outside, null);
});

// ------------------------------------------------------------------ each consumer's own reading
// Design Insights and the DRC fix extras take an object's nets from the summary (netsOf), so no
// reading of nets of their own is left to agree with. What their checks read of an object's shape
// is still their own, and must lie in the box the summary finds the object by.
const copperOf = doc => WaffleLandContours.copperLookup(doc, defs);
const union = (a, b) => !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const own = {
  // Design Insights: insights.js itemBox, a check's reading of an object's outline (the navigation
  // module is loaded, as in the editor).
  insightsBox(doc, i, copper) {
    let box = null;
    try { const b = WaffleNavCommon?.itemBox?.(doc, defs, i); if (b && b.every(Number.isFinite)) box = b; } catch { /* fall back */ }
    if (!box && Array.isArray(i.points) && i.points.length) { for (const p of i.points) box = union(box, [p[0], p[1], p[0], p[1]]); const d = (+i.width || 0) / 2; box = [box[0] - d, box[1] - d, box[2] + d, box[3] + d]; }
    if (!box && i.kind === "part") { try { for (const p of A.pins(i, defs.get(i.def), doc.kind)) { const r = Math.max(+p.w || 0, +p.h || 0, +p.diameter || 0) / 2 || .3; box = union(box, [p.at[0] - r, p.at[1] - r, p.at[0] + r, p.at[1] + r]); } } catch { box = null; } }
    if (doc.kind === "pcb" && (i.kind === "part" || i.kind === "pad")) {
      const C = WaffleLandContours, part = i.kind === "part" ? i : null, pads = i.kind === "pad" ? [i] : WafflePCBAppearance.readDefinition(defs, i.def, doc, i)?.footprint?.pads || [];
      for (const p of pads) if (p.padStack || p.poly) for (const q of C.placedCopper(p, part, copper)) box = union(box, C.contactBox(q));
    }
    if (box || !Number.isFinite(i.x)) return box;
    const r = i.kind === "part" ? 2 : Math.max(+i.diameter || 0, +i.w || 0, +i.h || 0) / 2 || .5;
    return [i.x - r, i.y - r, i.x + r, i.y + r];
  },
  // DRC fix extras: what a dangling track end can touch of an object (drc-fixes.js danglingEnds: a
  // track's stroke, the lands of contactsOf, an area's outline).
  fixBox(doc, i, copper) {
    let b = null;
    const C = WaffleLandContours, PCB = WafflePCBAppearance, add = (x0, y0, x1, y1) => { b = union(b, [x0, y0, x1, y1]); };
    const contacts = i.kind === "pad" || i.kind === "via" ? C.placedCopper(i, null, copper) : i.kind === "part" ? (PCB.readDefinition(defs, i.def, doc, i)?.footprint?.pads || []).flatMap(p => C.placedCopper(p, i, copper)) : [];
    if (i.kind === "track" && i.points?.length) { const w = (i.width || 0) / 2; for (const q of i.points) add(q[0] - w, q[1] - w, q[0] + w, q[1] + w); }
    else if (i.kind === "via" || i.kind === "pad" || i.kind === "part") for (const p of contacts) add(...C.contactBox(p));
    else if (i.points?.length) for (const q of i.points) add(q[0], q[1], q[0], q[1]);
    return b && b.every(Number.isFinite) ? b : null;
  },
  // The query index: design-query-context.js netNames on a board (a part's terminals read its pinNets).
  queryNets: i => !i.net && !i.pinNets ? [] : [...new Set([i.net, ...Object.values(i.pinNets || {})])].filter(n => typeof n === "string" && n),
  // Signals: signals.js addPart.
  signalNets: i => i.kind !== "part" ? null : Object.values(i.pinNets || {}).filter(Boolean),
  // The scope table: rules.js membership collect.
  scopeNets: i => [i.net, ...(i.kind === "part" ? Object.values(i.pinNets || {}) : [])].filter(Boolean)};

await test("one definition of an object's nets and boxes covers each consumer's own", () => {
  const seeds = quick ? 2 : 6, steps = quick ? 60 : 150, count = {objects: 0, fixEqual: 0, fixBoxes: 0, insightsEqual: 0, insightsBoxes: 0, pourInside: 0, pourBoxes: 0, arcs: 0};
  let pour = null;
  try { require(appFile("polygon-pour.js")); pour = globalThis.WafflePolygonPour?._internal?.itemBox; } catch { pour = null; }
  for (let seed = 1; seed <= seeds; seed++) {
    const T = setup(100 + seed), {doc} = T;
    for (let k = 0; k <= steps; k++) {
      if (k) T.step();
      if (k % 10) continue;
      const copper = copperOf(doc);
      for (const i of doc.items) {
        const f = E.facts(i, doc, defs, copper), named = sorted(f.nets.filter(Boolean)), label = "seed " + seed + " step " + k + " " + i.kind + " " + i.id;
        count.objects++;
        // Nets. "" is kept: the DRC fix extras need it for copper without a net, the scope table for
        // an object asked about without one.
        assert.deepEqual(sorted(new Set(own.queryNets(i))), named, label + ": the query index's nets are the named ones");
        assert.deepEqual(sorted(new Set(own.scopeNets(i))), named, label + ": the scope table's nets are the named ones");
        if (i.kind === "part") assert.deepEqual(sorted(new Set(own.signalNets(i))), named, label + ": signals' nets are the named ones");
        assert.equal(f.nets.length, new Set(f.nets).size);
        // Boxes: a consumer's own box lies inside the one it would read.
        const copperBox = f.box("copper"), extent = f.box("extent"), fb = own.fixBox(doc, i, copper), ib = own.insightsBox(doc, i, copper);
        assert.ok(inside(fb, copperBox), label + ": what a track end can touch " + JSON.stringify(fb) + " lies in the copper box " + JSON.stringify(copperBox));
        assert.ok(inside(ib, extent), label + ": Design Insights' box " + JSON.stringify(ib) + " lies in the extent " + JSON.stringify(extent));
        assert.ok(inside(copperBox, extent), label + ": the copper box lies in the extent");
        if (fb) { count.fixBoxes++; if (inside(copperBox, fb)) count.fixEqual++; }
        if (ib) { count.insightsBoxes++; if (inside(extent, ib)) count.insightsEqual++; }
        if (i.arc && A.pathArc(i)) {
          // A true arc bulges past its chords: every point of it lies in the copper box.
          count.arcs++;
          for (const q of A.arcProjection(i.arc, .5)) assert.ok(inside([q[0] - i.width / 2, q[1] - i.width / 2, q[0] + i.width / 2, q[1] + i.width / 2], copperBox, 1e-6), label + ": an arc point lies in the copper box");
        }
        // Reported, not required: the pour engine's box is a looser estimate of its own.
        if (pour) { const pb = pour(i, defs); if (pb?.every(Number.isFinite)) { count.pourBoxes++; if (inside(extent, pb, 1e-6)) count.pourInside++; } }
        assert.deepEqual(f.layers, typeof i.layer === "string" && i.layer && i.layer !== "Multi" && !i.keepout && (["track", "graphic", "label", "polygon"].includes(i.kind) || i.kind === "pad" && !(i.drill > 0)) ? [i.layer] : null, label + ": layers");
      }
    }
  }
  assert.ok(count.objects > 1000 && count.arcs > 10);
  console.log("  " + count.objects + " objects: copper box equals what a track end can touch on " + count.fixEqual + " of " + count.fixBoxes + ", extent equals Design Insights' on " + count.insightsEqual + " of " + count.insightsBoxes +
    (pour ? ", extent lies in the pour engine's box on " + count.pourInside + " of " + count.pourBoxes : ""));
});

// ------------------------------------------------------------------ rule scopes
const plain = a => ({all: !!a.all, why: a.all ? a.why : undefined, rules: a.all ? a.rules : undefined, nets: sorted(a.nets), components: sorted(a.components), ids: sorted(a.ids), boxes: a.boxes.map(b => b.join()).sort()});
function join(list) {
  const out = {all: false, nets: new Set(), components: new Set(), ids: new Set(), boxes: []};
  for (const a of list) {
    if (a.all) return a;
    for (const k of ["nets", "components", "ids"]) for (const n of a[k]) out[k].add(n);
    out.boxes.push(...a.boxes);
  }
  return out;
}
await test("the scope answer is the membership table's, joined over a reader's range", () => {
  const seeds = quick ? 2 : 8, steps = quick ? 100 : 300, seen = {steps: 0, all: 0, named: 0, lag: 0, lagNamed: 0, touched: 0};
  const source = "object near origin of R1 within 6 mm";
  const lists = [B.narrow, doc => [...B.narrow(), B.rule("clearance", "near", source, {scope2: B.rec("object"), gap: .5})]];
  for (let seed = 1; seed <= seeds; seed++) {
    const T = setup(200 + seed, lists[seed % 2]), {doc, project, env} = T;
    E.reset(doc);
    // The test's own table, stepped with what the journal and the versions say, as a holder would.
    // The test board keeps its rules on the board itself, so they are handed over, as its own test does.
    const mine = K.membership(TYPES, {boxes: true}), compiled = () => R.compiled(doc, {rules: doc.rules, defs, project}), given = () => ({rules: doc.rules});
    // A reader that starts here has an empty range: nothing changed in it. (Its first pass reads
    // the whole board anyway.) The table's own first update has nothing to compare with.
    let cursor = E.cursor(doc, env), first = E.of(doc, cursor, env);
    assert.equal(mine.update(doc, compiled(), null).why, "first");
    assert.deepEqual(plain(first.scope(TYPES, given())), plain(join([])), "an empty range");
    assert.deepEqual(first.touched(TYPES, given()), []);
    cursor = first.cursor;
    const lag = {cursor, answers: [], every: 2 + seed % 4};
    for (let k = 1; k <= steps; k++) {
      const name = T.step(), S = E.of(doc, cursor, env), label = "seed " + seed + " step " + k + " (" + name + ")";
      assert.ok(S, label);
      const hint = S.outside.any ? null : {ids: S.ids, items: S.items}, want = mine.update(doc, compiled(), hint), got = S.scope(TYPES, given());
      assert.deepEqual(plain(got), plain(want), label + ": the answer");
      assert.equal(S.scope(TYPES, given()), got, "asked twice, answered once");
      seen.steps++; if (got.all) seen.all++; else if (got.nets.size + got.components.size + got.ids.size + got.boxes.length) seen.named++;
      // The objects the answer names beyond the edited ones, as the table reads its own answer.
      const touched = S.touched(TYPES, given()), copper = copperOf(doc);
      if (got.all) assert.equal(touched, null);
      else {
        const expect = doc.items.filter(i => !S.objects.has(i.id) && mine.touches(want, i, E.facts(i, doc, defs, copper).box("extent"))).map(i => i.id);
        assert.deepEqual(sorted(touched), sorted(expect), label + ": the objects named");
        seen.touched += touched.length;
      }
      cursor = S.cursor;
      lag.answers.push(want);
      if (k % lag.every === 0) {
        const L = E.of(doc, lag.cursor, env), joined = join(lag.answers);
        assert.ok(L, label + ": the lagging reader's range");
        assert.deepEqual(plain(L.scope(TYPES, given())), plain(joined), label + ": " + lag.every + " steps joined");
        seen.lag++; if (!joined.all && joined.nets.size + joined.components.size + joined.ids.size + joined.boxes.length) seen.lagNamed++;
        lag.cursor = L.cursor; lag.answers = [];
      }
    }
    // A reader with a bare journal position, or one the table's memory no longer reaches, is told all.
    const bare = E.of(doc, cursor.seq, env).scope(TYPES, given());
    assert.deepEqual([bare.all, bare.why], [true, "cursor"]);
  }
  assert.ok(seen.named > 20 && seen.lagNamed > 5 && seen.touched > 50 && seen.all < seen.steps / 2, JSON.stringify(seen));
  console.log("  " + seen.steps + " steps: " + seen.all + " answered all, " + seen.named + " named something, " + seen.touched + " objects named; " + seen.lag + " joined ranges");
});

await test("a reader the table's memory no longer reaches is told all", () => {
  const T = setup(301), {doc, env} = T;
  E.reset(doc);
  const old = E.cursor(doc, env);
  // The table did not exist yet at the reader's position.
  doc.items.find(i => i.kind === "track").net = "N12"; J.touch(T.project); J.sync(T.project);
  const early = E.of(doc, old, env).scope(TYPES);
  assert.deepEqual([early.all, early.why], [true, "first"]);
  let cursor = E.cursor(doc, env);
  for (let k = 0; k < 40; k++) { doc.items.find(i => i.kind === "via").x = k; J.touch(T.project); J.sync(T.project); const S = E.of(doc, cursor, env); S.scope(TYPES); cursor = S.cursor; }
  const late = E.of(doc, old, env).scope(TYPES);
  assert.equal(late.all, true);
  assert.equal(E.of(doc, cursor, env).scope(TYPES).all, false);
});

// ------------------------------------------------------------------ a worker's mirror
// The design worker's source runs in its own global, fed by the editor's client through a pool
// that hands each message over as a worker would receive it.
if (!vm) console.log("skipped - the design worker's mirror (needs Node's vm)");
else await test("the design worker's mirror gives the same summary as the editor", async () => {
  const ctx = vm.createContext({console, setTimeout, clearTimeout, performance, structuredClone});
  ctx.globalThis = ctx; ctx.self = ctx;
  const run = file => vm.runInContext(fs.readFileSync(file, "utf8"), ctx, {filename: file});
  ctx.importScripts = (...files) => { for (const f of files) run(path.resolve(path.dirname(appFile("design-worker.js")), f)); };
  ctx.require = undefined;
  const replies = [];
  ctx.postMessage = m => replies.push(m);
  vm.runInContext(require("../support/packed-mirror.cjs").prelude, ctx);
  for (const m of ["kernel-host", "geometry", "uuid-v7", "layers", "sch-semantics", "model", "resolved-land", "pcb-appearance", "land-contours", "design-worker", "edit-summary"]) run(appFile(m + ".js"));
  let jobs = 0;
  globalThis.WaffleWorkerPool = {start: file => WaffleWorkerPool.script(file), script() {
    const worker = {terminate() {}, postMessage(packet) {
      if (packet.type === "run") { jobs++; Promise.resolve().then(() => worker.onmessage({data: {type: "result", id: packet.id, generation: packet.generation, result: packet.generation}})); return; }
      ctx.onmessage({data: structuredClone(packet)});
    }};
    return worker;
  }};
  require(appFile("job-host.js")); require(appFile("design-worker-client.js"));
  const T = setup(401), {doc, project, env} = T;
  let revision = 1;
  const host = {revision: () => revision, project: () => project};
  const settle = async () => { for (let k = 0; k < 4; k++) await new Promise(done => setTimeout(done, 0)); };
  const sync = async () => { revision++; await WaffleDesignWorker.run(host, "find-search", {}); await settle(); assert.deepEqual(replies.filter(m => m.type === "sync-error"), []); };
  await sync();
  // In the worker: the summary since a position, as plain data.
  vm.runInContext(`globalThis.__summary = at => {
    const store = WaffleJournal, project = store.root(), doc = project.documents[0], defs = new Map(project.library.map(d => [d.id, d]));
    const S = WaffleEditSummary.of(doc, at, {store, defs, project});
    const read = x => x && {kind: x.kind, nets: [...x.nets].sort(), ref: x.ref, layers: x.layers, copper: x.box("copper"), extent: x.box("extent")};
    return JSON.stringify(S && {to: S.to, objects: [...S.objects].map(([id, o]) => [id, read(o.was), read(o.now)]).sort((a, b) => a[0] < b[0] ? -1 : 1)});
  };
  globalThis.__position = () => WaffleJournal.recordedChanges(WaffleJournal.root().documents[0], null).seq;`, ctx);
  const here = S => JSON.stringify({objects: [...S.objects].map(([id, o]) => [id, read(o.was), read(o.now)]).sort((a, b) => a[0] < b[0] ? -1 : 1)});
  let cursor = E.cursor(doc, env), there = ctx.__position(), checked = 0, objects = 0;
  const behind = {cursor, there, every: 4};
  for (let k = 1; k <= (quick ? 60 : 200); k++) {
    const name = T.step();
    await sync();
    const S = E.of(doc, cursor, env);
    if (!S) { cursor = E.cursor(doc, env); there = ctx.__position(); behind.cursor = cursor; behind.there = there; continue; }
    const remote = JSON.parse(ctx.__summary(there));
    // An outline, rule or room edit sends the board whole: the mirror then starts afresh, as after a gap.
    if (remote) { assert.equal(JSON.stringify({objects: remote.objects}), here(S), "step " + k + " (" + name + ")"); checked++; objects += S.objects.size; there = remote.to; }
    else { there = ctx.__position(); behind.cursor = S.cursor; behind.there = there; }
    cursor = S.cursor;
    if (k % behind.every === 0) {
      const L = E.of(doc, behind.cursor, env), far = L && JSON.parse(ctx.__summary(behind.there));
      if (L && far) { assert.equal(JSON.stringify({objects: far.objects}), here(L), "step " + k + ": a reader " + behind.every + " steps behind"); checked++; }
      behind.cursor = cursor; behind.there = there;
    }
  }
  assert.ok(checked > (quick ? 20 : 80) && objects > 30 && jobs > 20, JSON.stringify({checked, objects, jobs}));
  console.log("  " + checked + " ranges compared, " + objects + " edited objects");
});

await test("escaped ids and nested kind fields are read accurately without misparsing", () => {
  const project = A.project("Escaped and nested"), doc = project.documents.find(d => d.kind === "pcb");
  const esc = {id: "a\\", kind: "via", x: 1, y: 2};
  const nested = {id: "x1", kind: null, sub: {kind: "part"}};
  doc.items = [esc, nested];
  U.reset(); J.touch(project); J.sync(project);
  const env = {defs, project};
  const c0 = E.cursor(doc, env);
  esc.id = "a\\\\";
  nested.kind = "track";
  J.record(project, {doc, items: [esc, nested]});
  const S = E.of(doc, c0, env);
  assert.ok(S);
  const oOld = S.objects.get("a\\"), oNew = S.objects.get("a\\\\");
  assert.ok(oOld && oOld.was && !oOld.now, "escaped old id reported as removed");
  assert.ok(oNew && !oNew.was && oNew.now, "escaped new id reported as added");
  const oNested = S.objects.get("x1");
  assert.ok(oNested && oNested.was && oNested.now);
  assert.equal(oNested.was.kind, null, "nested sub.kind does not override null top-level kind");
  assert.equal(oNested.now.kind, "track");
  // A store that keeps text (a worker's mirror): the id is the object's own, not one that ends alike or lies inside it.
  const inner = {id: "x2", kind: "via", from: {id: "x1"}}, text = [[esc, "a\\"], [nested, "x2"]].map(([item, id]) => ({item, was: JSON.stringify({...inner, id}), now: undefined, present: true}));
  const told = E.of(doc, 1, {store: {recordedChanges: () => ({seq: 2}), recordedSides: () => ({seq: 2, sides: text})}, project});
  assert.deepEqual([...told.objects].map(([id, o]) => [id, !!o.was, !!o.now]), [["a\\", true, false], ["a\\\\", false, true], ["x2", true, false], ["x1", false, true]]);
});

await test("extent box fast paths match uncached itemPoints union and lazy recordedSides stay exact strings", () => {
  const T = setup(409), {doc, project, env} = T, copper = WaffleLandContours.copperLookup(doc, defs);
  const rotatedPad = {id: "rot-pad", kind: "pad", net: "N1", layer: "Top", x: 15, y: 12, w: 2.4, h: .8, angle: 37, shape: "rect"};
  const strSizePad = {id: "str-pad", kind: "pad", net: "N1", layer: "Top", x: 10, y: 20, w: "4", h: "2", shape: "rect"};
  const negTrack = {id: "neg-trk", kind: "track", net: "N2", layer: "Top", width: -.5, points: [[1, 2], [4, 6]]};
  doc.items.push(rotatedPad, strSizePad, negTrack);
  J.touch(project); J.sync(project);
  for (const item of doc.items) {
    const got = E.box("extent", item, doc, defs, copper);
    const pts = A.bounds(A.itemPoints(item, defs.get(item.def), doc.kind));
    const lands = E.box("copper", item, doc, defs, copper);
    const want = !pts ? lands : !lands ? pts : [Math.min(pts[0], lands[0]), Math.min(pts[1], lands[1]), Math.max(pts[2], lands[2]), Math.max(pts[3], lands[3])];
    if (want) for (let k = 0; k < 4; k++) assert.ok(Math.abs(got[k] - want[k]) < 1e-12, item.id + " extent[" + k + "]: " + got[k] + " vs " + want[k]);
  }
  // Repeated edits of the same object serialize nothing for recordedSides when carried over,
  // yet reading .was / .now directly still returns exact JSON strings.
  let c = E.cursor(doc, env);
  const v = doc.items.find(i => i.kind === "via");
  v.x += 1; J.record(project, {doc, items: [v]});
  const s1 = E.of(doc, c, env);
  void s1.objects.get(v.id).now.box("extent");
  c = s1.cursor;
  v.x += 1; J.record(project, {doc, items: [v]});
  const sides = J.recordedSides(doc, c.seq).sides;
  assert.equal(sides.length, 1);
  assert.equal(typeof sides[0].was, "string");
  assert.equal(typeof sides[0].now, "string");
  assert.equal(JSON.parse(sides[0].now).x, v.x);
  assert.equal(JSON.parse(sides[0].was).x, v.x - 1);
});

console.log(passed + " tests passed");
};
require("../support/async-suite.cjs")(main, {exit: true}); // the design worker client waits 30 s to let its worker go
