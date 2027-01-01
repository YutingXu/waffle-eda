"use strict";
// Margin certificates for copper Clearance (app/packages/drc/drc-certs.js): after
// every random edit the store's results equal WaffleRules.drc's copper-pair Clearance results, field
// for field (rule, objects, title, distance, location). Edits: small and large moves, part rotations,
// width, net, pin net and layer changes, deletes, re-adds (at the end and back in place), a reorder,
// footprint edits in the library, and rule edits (gaps up and down, a net-scoped rule on and off, a
// clearance matrix cell, a change beyond SLACK/2 that needs a rebuild). Several seeds; net ties too. The store
// holds the pairs whose boxes are nearer than the largest gap a rule has asked for, no more and no fewer: counted
// against every pair of the board, and seen by raising every gap to the most it answers after a run of edits. The
// rows an edit of vias through a plane reads and writes are counted, not timed. Pairs let go are swept between and
// during the edits, and by the edits when no idle time comes; a pair takes 31 bytes; more gaps than a 16-bit place holds are each kept.
// Then the real Altium board (PiDP-11) with its imported rules.
// Run: scripts/test-jsc.sh drc-certs   (or node tests/checks/drc-certs.cjs [edits=240])
const assert = require("node:assert/strict");
const path = require("node:path"), fs = require("node:fs");
const {appFile} = require("../support/app-source-paths.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
globalThis.CFB = require(appFile("shared/encoding-crypto/vendor/cfb.min.js"));
for (const m of ["model", "net-ties", "parts", "nav-common", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "viastack", "polygon-pour", "component-classes", "query",
  "import-link", "source-file", "sch-import", "altium-rules", "pcb-pours", "pcb-import", "io", "connectivity", "net-intent", "signals", "rules", "altium-rule-conversion", "import-rules", "drc-certs"]) require(appFile(m + ".js"));
require("../pcb/dense-board.js");
const R = WaffleRules, C = WaffleDRCCerts, X = R.kit;
const scope = WaffleDesignQueryRecord.selector;
const EDITS = Number(process.argv[2]) || 240;
const key = v => JSON.stringify(Object.keys(v).sort().map(k => [k, v[k]]));
const truth = (doc, defs, rules) => R.drc(doc, defs, rules, {types: ["clearance"], limit: 1e6}).violations.filter(C.isPair);
function same(store, doc, defs, rules, what) {
  const want = truth(doc, defs, rules).map(key).sort(), got = store.violations().map(key).sort();
  if (want.join("\n") === got.join("\n")) return want.length;
  const w = new Set(want), g = new Set(got);
  assert.fail(what + ": the store differs from WaffleRules.drc\n  missing " + (want.find(x => !g.has(x)) || "-") + "\n  extra   " + (got.find(x => !w.has(x)) || "-"));
}
const clone = x => JSON.parse(JSON.stringify(x));
const swept = store => {for (const _ of store.sweep()); assert.equal(store.memory().dead, 0, "a sweep leaves no pair let go");};

{
  require(appFile("undo-store.js"));
  const U = WaffleUndoStore, J = WaffleJournal, project = Waffle.project("Clearance order"), history = [], future = [];
  const doc = Waffle.sheet("pcb", "Clearance order"), defs = new Map();
  project.documents = [doc];
  const track = (id, x) => ({id, kind: "track", layer: "Top", width: .2, net: id, points: [[x, 0], [x, 1]]});
  const left = track("left", 0), right = track("right", 1.04);
  const target = {id: "target", kind: "via", net: "target", layer: "Top", drill: .2, diameter: .4, x: .52, y: .5};
  const distant = Array.from({length: 20}, (_, n) => track("distant-" + n, 5 + 2 * n));
  doc.items = [left, ...distant, target, right];
  let rules = X.migrate(R.defaults());
  const store = C.create(doc, defs, rules), selected = new Set([target.id]);
  U.reset(project);
  const mark = () => U.mark(project, {current: doc.id});
  mark();
  let seq = J.changed(doc, null).seq;
  const update = () => {
    const change = J.changed(doc, seq);
    assert.ok(change.ids?.has(target.id), "the journal reported the changed via");
    seq = change.seq;
    store.update(change.ids, change.items);
  };
  const edit = (label, apply) => {
    const before = mark();
    apply();
    U.checkpoint(history, future, before, label);
    J.record(project, {doc, items: [target]});
    update();
  };
  const travel = n => {assert.ok(U.jump(history, future, mark(), n)); update();};
  const compare = (expected, label) => {
    const full = truth(doc, defs, rules);
    assert.deepEqual(full.map(v => [v.id, v.otherId, v.ruleId]), expected, label + " full DRC");
    assert.equal(JSON.stringify(store.violationsFor(selected)), JSON.stringify(full), label + " local DRC");
    assert.equal(JSON.stringify(store.violations()), JSON.stringify(full), label + " stored DRC");
  };
  const tight = [["target", "right", "clearance-1"]];
  compare([], "initial clearances");
  edit("Move via", () => {target.x = .6;});
  compare(tight, "move creates a violation");
  travel(-1);
  compare([], "undo removes the violation");
  travel(1);
  compare(tight, "redo restores the violation");
  travel(-1);

  rules = clone(rules);
  const general = rules.list.find(r => r.id === "clearance-1");
  general.gap = .27;
  rules.list.unshift({...general, id: "left-first", name: "Left net", scope: scope("net", "left"), objects: {"track-via": .3}});
  rules.list.forEach((r, n) => {r.priority = n + 1;});
  assert.ok(!store.setRules(rules).rebuild);
  const ordered = [["left", "target", "left-first"], ...tight];
  compare(ordered, "stricter rule and higher-priority scoped matrix");
  edit("Reorder via", () => {doc.items.splice(doc.items.indexOf(target), 1); doc.items.push(target);});
  compare([["left", "target", "left-first"], ["right", "target", "clearance-1"]], "reorder changes pair orientation");
  travel(-1);
  compare(ordered, "undo restores pair orientation");
  edit("Delete via", () => {doc.items.splice(doc.items.indexOf(target), 1);});
  compare([], "delete removes violations");
  travel(-1);
  compare(ordered, "undo deletion restores the via in its original position");
  U.reset();
  console.log("ok - local clearance matches full DRC in order through a move, rule change, reorder, deletion and undo/redo");
}

{
  const doc = Waffle.sheet("pcb", "Dense clearance results"), defs = new Map(), rules = R.defaults();
  const track = (id, x) => ({id, kind: "track", layer: "Top", width: .2, net: id, points: [[x, 0], [x, 1]]});
  for (let n = 0; n < 12; n++) doc.items.push(track("a" + n, 2 * n), track("b" + n, 2 * n + .36));
  const items = new Map(doc.items.map(i => [i.id, i])), ids = new Set(items.keys());
  const store = C.create(doc, defs, rules);
  doc.items.reverse();
  store.update(ids, items);
  const full = truth(doc, defs, rules);
  assert.equal(full.length, 12, "the violating pairs touch every item");
  assert.equal(JSON.stringify(store.violationsFor(ids)), JSON.stringify(full), "dense local results follow current board order");
  assert.equal(JSON.stringify(store.violations()), JSON.stringify(full), "all stored results follow current board order");
  console.log("ok - dense clearance results match full DRC in the reversed board order");
}

{
  // Two slanted tracks whose boxes overlap and whose copper is far apart: measured once, not at each rule edit.
  const doc = Waffle.sheet("pcb", "Far"), rules = R.defaults(), track = (id, points) => ({id, kind: "track", layer: "Top", width: .2, net: id, points});
  doc.items = [track("a", [[0, 0], [10, 10]]), track("b", [[6, 0], [10, 4]])];
  const store = C.create(doc, new Map(), rules);
  assert.deepEqual([store.pairs(), store.stats.narrow], [1, 1]);
  assert.equal(store.setRules(clone(rules)).narrow, 0);
  assert.equal(same(store, doc, new Map(), rules, "slanted tracks"), 0);
  console.log("ok - a pair measured beyond the band is not measured again by a rule edit");
}

{
  // An arc is held as chords up to 1 um from it. A pair that close to its gap is decided along the arc, and again when
  // a rule edit gives it another gap: a gap passed at one limit fails at the next one 0.5 um up, on both sides of the arc.
  const doc = Waffle.sheet("pcb", "Arcs"), rules = R.defaults(), arc = {kind: "arc", c: [20, 20], r: 5, start: 0, end: 90, ccw: true};
  doc.items = [{id: "arc", kind: "track", layer: "Top", width: .2, net: "a", arc, points: Waffle.arcProjection(arc)}];
  for (let k = 0; k < 8; k++) for (const side of [-1, 1]) {
    const [x, y] = Waffle.arcPoint({c: arc.c, r: arc.r + side * .6}, 5.3 + k * 10.7);
    doc.items.push({id: "v" + k + side, kind: "via", net: "b" + k + side, x, y, diameter: .6, drill: .3, layer: "Multi"});
  }
  const set = R.migrate(rules), gap = v => {set.list.find(r => r.type === "clearance").gap = v; return clone(set);};
  const store = C.create(doc, new Map(), gap(.2)), count = (v, what) => {assert.ok(!store.setRules(gap(v)).rebuild); return same(store, doc, new Map(), gap(v), what);};
  assert.equal(same(store, doc, new Map(), gap(.2), "arcs at the limit"), 0);
  assert.deepEqual([.2005, .2, .21, .1995, .2005].map(v => count(v, "arcs at " + v)), [16, 0, 16, 0, 16]);
  console.log("ok - a gap beside an arc is decided along the arc, at each limit a rule edit sets");
}

{
  // A footprint's copper of no net takes the net of the part's pad it touches, in the store as in the batch DRC.
  const doc = Waffle.sheet("pcb", "Footprint copper"), rules = R.defaults(), pads = [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}, {number: "2", x: 5, y: 0, w: 2, h: 2, shape: "rect", layer: "Top"}];
  const defs = new Map([["F", {id: "F", footprint: {pads, shapes: [{kind: "track", layer: "Top", width: .2, points: [[0, 0], [0, -1.25], [6, -1.25]]},
    {kind: "graphic", layer: "Top", fill: true, points: [[4, .5], [8, .5], [8, 2], [4, 2]]}]}}]]);
  const part = {id: "u", kind: "part", def: "F", ref: "U1", x: 0, y: 0, pinNets: {1: "ANT", 2: "GND"}};
  doc.items = [part];
  const store = C.create(doc, defs, rules);
  assert.equal(same(store, doc, defs, rules, "footprint copper"), 1, "the feed passing the GND pad, and no finding against its own pads");
  part.pinNets = {1: "ANT", 2: "ANT"};
  store.update(new Set(["u"]), new Map([["u", part]]));
  assert.equal(same(store, doc, defs, rules, "footprint copper after a pin net edit"), 0);
  console.log("ok - footprint copper of no net takes its pad's net in the store and the batch DRC");
}

{
  // An edit of the copper alone (same net, layer and kind): a round pad's size, a fill's corners and their number.
  const doc = Waffle.sheet("pcb", "Shapes"), defs = new Map(), rules = R.defaults();
  const track = (id, x) => ({id, kind: "track", layer: "Top", width: .2, net: id, points: [[x, 0], [x, 8]]});
  doc.items = [track("a", 0), {id: "pad", kind: "pad", number: "1", net: "P", layer: "Top", x: 1, y: 2, w: .6, h: .6, shape: "round"},
    track("b", 5), {id: "fill", kind: "graphic", layer: "Top", net: "F", fill: true, points: [[6, 0], [9, 0], [9, 3], [7.5, 1.5], [6, 3]]}];
  const store = C.create(doc, defs, rules);
  assert.equal(same(store, doc, defs, rules, "shapes"), 0);
  const put = (id, change, n, what) => {
    const at = doc.items.findIndex(i => i.id === id), row = doc.items[at] = {...doc.items[at], ...change};
    store.update(new Set([id]), new Map([[id, row]]));
    assert.equal(same(store, doc, defs, rules, what), n, what);
  };
  put("pad", {w: 1.6, h: 1.6}, 1, "a larger round pad");
  put("pad", {w: .6, h: .6}, 0, "its size again");
  for (const points of [[[5.2, 0], [9, 0], [9, 3], [7.5, 1.5], [6, 3]], [[6, 0], [9, 0], [9, 3], [7.5, 1.5], [5.2, 3]], [[6, 0], [9, 0], [9, 3], [7.5, 1.5], [6, 3], [5.2, 1.5]]]) {
    const was = doc.items.find(i => i.id === "fill").points;
    put("fill", {points}, 1, "a fill corner beside the track");
    put("fill", {points: was}, 0, "the corner back");
  }
  put("fill", {points: [[6, 0], [9, 0], [9, 3], [6, 3]]}, 0, "a convex fill");
  put("fill", {points: [[6, 0], [9, 0], [9, 3], [6, 3], [5.2, 1.5]]}, 1, "a corner more");
  put("fill", {points: [[6, 0], [9, 0], [9, 3], [6, 3]]}, 0, "a corner fewer");
  console.log("ok - an edit of a pad's size or a fill's corners is measured again");

  // A track inside a pad's slot is measured to the slot's wall. The slot's length or turn is an edit of the hole
  // alone, as the place of a round hole is under lands with places of their own. On a pad of the board and on a part's.
  const slot = {kind: "pad", number: "1", net: "A", layer: "Multi", x: 0, y: 0, w: 5, h: 5, drill: 1.2, slotLength: 3, shape: "rect"};
  const at = {x: 0, y: 0, w: 5, h: 5}, offset = {drill: 4, slotLength: 0, stackMode: "tmb", padStack: {Top: at, Mid: at, Bottom: at}};
  for (const kind of ["pad", "part"]) {
    const pad = {...slot}, library = new Map([["slotted", {id: "slotted", footprint: {pads: [pad], shapes: []}}]]);
    doc.items = [{id: "t", kind: "track", layer: "Top", width: .1, net: "B", points: [[.8, 0], [.9, 0]]}, kind === "pad" ? {id: "p", ...pad} : {id: "p", kind: "part", def: "slotted", ref: "J1", x: 0, y: 0, pinNets: {1: "A"}}];
    const held = C.create(doc, library, rules);
    assert.equal(same(held, doc, library, rules, "a track in a slot"), 0);
    for (const [change, n] of [[{slotLength: 1.2}, 1], [{slotLength: 3}, 0], [{slotAngle: 90}, 1], [{slotAngle: 0}, 0], [offset, 0], [{x: -1}, 1], [{x: 0}, 0]]) {
      const row = doc.items[1] = kind === "pad" ? {...doc.items[1], ...change} : {...doc.items[1]};
      if (kind === "part") Object.assign(pad, change);
      held.update(new Set(["p"]), new Map([["p", row]]));
      assert.equal(same(held, doc, library, rules, kind + " " + JSON.stringify(change)), n, kind + " " + JSON.stringify(change));
    }
  }
  console.log("ok - an edit of a slot alone is measured again");

  // An edit that leaves the copper as it is: a field a rule reads, on a new row of the item, and the board order.
  const guard = X.migrate(R.defaults());
  guard.list.unshift({id: "guard", type: "clearance", name: "Guard", enabled: true, priority: 0, scope: WaffleDesignQueryRecord.create('track where comment = "guard"'), scope2: scope("all"), gap: .7});
  guard.list.forEach((r, n) => {r.priority = n + 1;});
  // With the worker's table too, which holds no feature between edits: the store reads the item's new row.
  for (const table of [null, X.featureTable()]) {
    doc.items = [track("a", 0), track("b", .8), track("c", 1.6)];
    const scopedStore = C.create(doc, defs, guard, {features: table});
    const edit = (id, change, n, what) => {
      table?.release();
      const at = doc.items.findIndex(i => i.id === id), row = doc.items[at] = {...doc.items[at], ...change};
      scopedStore.update(new Set([id]), new Map([[id, row]]));
      assert.equal(same(scopedStore, doc, defs, guard, what), n, what);
    };
    assert.equal(same(scopedStore, doc, defs, guard, "no guard"), 0);
    edit("b", {comment: "guard"}, 2, "a guard comment");
    edit("a", {width: .3}, 2, "its neighbour's width");
    edit("b", {comment: ""}, 0, "the comment removed");
  }
  const close = R.defaults();
  doc.items = [track("a", 0), track("b", .3)];
  const plain = C.create(doc, defs, close);
  assert.equal(same(plain, doc, defs, close, "two close tracks"), 1);
  doc.items.reverse();
  plain.update(new Set(["b"]), new Map([["b", doc.items[0]]]));
  assert.equal(JSON.stringify(plain.violations()), JSON.stringify(truth(doc, defs, close)), "a finding names its objects in the new board order");
  console.log("ok - an edit that leaves the copper as it is reads the rules and the board order again");
}

// The pairs of a board's features of different nets on a common layer whose boxes are nearer than reach.
function near(doc, defs, reach) {
  const F = X.extract(doc, defs).copper;
  let n = 0;
  for (let i = 0; i < F.length; i++) for (let j = i + 1; j < F.length; j++) {
    const a = F[i], b = F[j];
    if (a.net !== b.net && a.span[1] >= b.span[0] && b.span[1] >= a.span[0] &&
      Math.max(a.box[0] - b.box[2], b.box[0] - a.box[2], a.box[1] - b.box[3], b.box[1] - a.box[3]) < reach) n++;
  }
  return n;
}
const most = rules => Math.max(...rules.list.filter(r => r.type === "clearance" && r.enabled !== false).map(X.clearanceMax));
// raise: every so many edits, the largest gap the store answers without a new build, on every pair.
// table: the store reads its features from the worker's table, which holds none between edits, and an edit replaces
// the item's row as a board mirror does.
function fuzz(seed0, edits, raise = 0, table = null) {
  let seed = seed0;
  const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345 >>> 0) % 2147483648) / 2147483648;
  const {d: doc, defs: base} = makeWaffleBenchmarkBoard(36);
  // A private copy of the library: footprint edits below change it in place.
  const defs = new Map([...base].map(([id, def]) => [id, clone(def)]));
  const tie = WaffleParts.catalogue.find(x => x.id === "std-nettie-2"); defs.set(tie.id, clone(tie));
  let k = 0;
  for (const i of doc.items) {if (i.kind === "part") i.pinNets = {"1": "N" + (k % 12), "2": "N" + ((k + 1) % 12)}; else i.net = "N" + (k % 12); k++;}
  for (let t = 0; t < 4; t++) doc.items.push({id: "tie" + t, kind: "part", def: tie.id, ref: "NT" + t, x: 10 + t * 15, y: 20 + t * 5, angle: 0, layer: "Top", pinNets: {1: "N" + t, 2: "N" + (t + 1)}});
  let rules = X.migrate(R.defaults());
  rules.list.unshift({id: "clr-n3", type: "clearance", name: "N3", enabled: true, priority: 0, scope: scope("net", "N3"), scope2: scope("all"), gap: .3});
  rules.list.forEach((r, n) => { r.priority = n + 1; });
  const build = () => {const s = C.create(doc, defs, rules, {features: table}); table?.release(); return s;};
  let store = build();
  same(store, doc, defs, rules, "seed " + seed0 + " build");
  table?.release();
  const removed = [], kinds = {};
  let asked = most(rules);
  let rebuilds = 0;
  for (let n = 0; n < edits; n++) {
    const items = doc.items, at0 = Math.floor(rnd() * items.length), it = table ? items[at0] = clone(items[at0]) : items[at0], r = rnd();
    let kind, changed = [it.id];
    if (r < .3) {kind = "move"; const s = rnd() < .6 ? .1 : .8, dx = (rnd() - .5) * s, dy = (rnd() - .5) * s; if (it.points) it.points = it.points.map(q => [q[0] + dx, q[1] + dy]); else {it.x += dx; it.y += dy;}}
    else if (r < .36 && it.kind === "part") {kind = "rotate"; it.angle = ((it.angle || 0) + 90) % 360;}
    else if (r < .42 && it.kind === "track") {kind = "width"; it.width = Math.max(.1, it.width + (rnd() - .5) * .1);}
    else if (r < .5) {kind = "net"; if (it.kind === "part") it.pinNets = {...it.pinNets, "1": "N" + Math.floor(rnd() * 12)}; else it.net = "N" + Math.floor(rnd() * 12);}
    else if (r < .54 && it.kind === "track") {kind = "layer"; it.layer = it.layer === "Top" ? "Bottom" : "Top";}
    else if (r < .62) {kind = "delete"; const at = items.indexOf(it); items.splice(at, 1); removed.push([it, at]);}
    else if (r < .68 && removed.length) {const [back, at] = removed.pop(); changed = [back.id]; if (rnd() < .5) {kind = "re-add"; items.push(back);} else {kind = "undo delete"; items.splice(Math.min(at, items.length), 0, back);}}
    else if (r < .71) {kind = "reorder"; items.splice(items.indexOf(it), 1); items.unshift(it);} // Bring to Front: the item is in the journal, unchanged
    else if (r < .74) {
      kind = "footprint"; const def = defs.get("std-r"), pad = def.footprint.pads[Math.floor(rnd() * def.footprint.pads.length)];
      pad.x += (rnd() - .5) * .3; changed = items.filter(i => i.def === "std-r").map(i => i.id);
    } else {
      kind = "rules"; rules = clone(rules);
      const q = rnd(), main = rules.list.find(x => x.id === "clearance-1"), n3 = rules.list.find(x => x.id === "clr-n3");
      if (q < .4) main.gap = Math.round((.15 + rnd() * .2) * 1000) / 1000;
      else if (q < .6) n3.enabled = !n3.enabled;
      else if (q < .8) {if (main.objects) delete main.objects; else main.objects = {"track-via": Math.round((main.gap + .05) * 1000) / 1000};}
      else if (q < .9) n3.gap = Math.round((.2 + rnd() * .15) * 1000) / 1000;
      else main.gap = .9; // beyond SLACK/2: a rebuild
    }
    kinds[kind] = (kinds[kind] || 0) + 1;
    if (kind === "rules") {
      const s = store.setRules(rules);
      if (s.rebuild) {rebuilds++; store = build(); asked = 0;}
      asked = Math.max(asked, most(rules));
    } else if (table && kind === "footprint") {store = build(); asked = most(rules); // a library change: the worker builds the store again
    } else {
      const byId = new Map(doc.items.map(i => [i.id, i]));
      store.update(changed, new Map(changed.filter(id => byId.has(id)).map(id => [id, byId.get(id)])));
    }
    if (n % 7 === 6) swept(store);
    same(store, doc, defs, rules, "seed " + seed0 + " edit " + (n + 1) + " (" + kind + ")");
    if (n % 40 === 39) assert.equal(store.memory().live, near(doc, defs, asked), "seed " + seed0 + " edit " + (n + 1) + ": the pairs held");
    if (raise && n % raise === raise - 1) {
      const wide = clone(rules); for (const r of wide.list) if (r.type === "clearance") {r.gap = store.reach + store.slack / 2; delete r.objects;}
      assert.ok(!store.setRules(wide).rebuild);
      same(store, doc, defs, wide, "seed " + seed0 + " edit " + (n + 1) + ", every gap raised");
      store = build(); asked = most(rules);
    }
    table?.release();
  }
  return {kinds, rebuilds, stats: store.stats};
}
for (const seed of [1, 2, 3]) {
  const r = fuzz(seed, EDITS);
  assert.ok(r.stats.boxOnly > 0 && r.stats.requeries > 0 && r.stats.arithmetic > 0, "bounds, re-queries and arithmetic all ran: " + JSON.stringify(r.stats));
  fuzz(seed, EDITS, 0, R.kit.featureTable());
  console.log("ok - seed " + seed + ": twice " + EDITS + " random edits " + JSON.stringify(r.kinds) + ", " + r.rebuilds + " rebuilds, every result equal to WaffleRules.drc");
}
for (const seed of [4, 5, 6]) {fuzz(seed, EDITS, 20); fuzz(seed, EDITS, 20, R.kit.featureTable());}
console.log("ok - seeds 4 to 6: every gap raised to the most the store answers, after each 20 of " + EDITS + " random edits");

{
  // What the store holds does not grow with the edits, and no column is copied as it is built.
  const {d: doc, defs} = makeWaffleBenchmarkBoard(110);
  doc.items.forEach((i, k) => {if (i.kind === "part") i.pinNets = {"1": "N" + k % 12, "2": "N" + (k + 1) % 12}; else i.net = "N" + k % 12;});
  let rules = X.migrate(R.defaults());
  rules.list.find(r => r.id === "clearance-1").gap = 1;
  const typed = Object.getPrototypeOf(Int32Array).prototype, {set, slice} = typed;
  let copies = 0, store;
  typed.set = function (...a) {copies++; return set.apply(this, a);};
  typed.slice = function (...a) {copies++; return slice.apply(this, a);};
  try {store = C.create(doc, defs, rules);} finally {typed.set = set; typed.slice = slice;}
  assert.ok(store.pairs() > 8192, "more than a page of pairs: " + store.pairs());
  assert.equal(copies, 0, "columns copied while the store was built");
  const parts = doc.items.filter(i => i.kind === "part"), rows = store.pairs(), features = store.size();
  assert.ok(store.memory().bytes <= 31 * rows + 4 * features, "bytes held for " + rows + " pairs: " + store.memory().bytes);
  const moves = () => {
    for (let n = 0; n < 200; n++) {
      const it = parts[n % 5]; it.x += n % 2 ? .3 : -.3;
      store.update([it.id], new Map([[it.id, it]]));
      rules = clone(rules); rules.list.find(r => r.id === "clearance-1").gap = .9 + n / 2000;
      assert.ok(!store.setRules(rules).rebuild);
    }
  };
  moves();
  const grown = store.pairs(), {dead} = store.memory();
  assert.ok(dead > 64 && grown <= rows + 64 + dead, "rows after 200 moves: " + grown + " of " + rows + ", " + dead + " let go");
  swept(store);
  moves();
  assert.ok(store.pairs() <= grown + 64, "the rows swept are used again: " + store.pairs() + " of " + grown);
  assert.equal(store.size(), features);
  // (a pair measured again keeps the place of its distance, and so does its row when another pair takes it)
  assert.ok(store.memory().bytes <= 31 * store.pairs() + 4 * features, "bytes held for " + store.pairs() + " rows after the moves: " + store.memory().bytes);
  assert.ok(store.memory().gaps <= 1 + rules.list.length, "the gaps of the rules in force only: " + store.memory().gaps);
  same(store, doc, defs, rules, "after 400 moves and rule edits");
  console.log("ok - moves and rule edits between sweeps leave the store its size, and its columns are not copied as it is built");

  // Edits between the steps of a sweep, and one left partway. Enough pairs are let go for a sweep to be due.
  let steps = 0, seed = 3;
  const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345 >>> 0) % 2147483648) / 2147483648;
  const shift = count => {
    const moved = new Map();
    for (let n = 0; n < count; n++) {
      const it = doc.items[Math.floor(rnd() * doc.items.length)], dx = (rnd() - .5) * .3;
      if (it.points) it.points = it.points.map(q => [q[0] + dx, q[1]]); else it.x += dx;
      moved.set(it.id, it);
    }
    store.update([...moved.keys()], moved);
  };
  for (let round = 0; round < 3; round++) {
    assert.ok(!store.sweepDue());
    while (!store.sweepDue()) shift(200);
    const it = store.sweep();
    for (let n = 0; !it.next().done && (round !== 1 || n < 1); n++) {steps++; shift(30);}
    same(store, doc, defs, rules, "edits during a sweep, round " + round);
    swept(store);
    same(store, doc, defs, rules, "swept again, round " + round);
  }
  assert.ok(steps > 3, "steps of the sweeps: " + steps);
  console.log("ok - a sweep in steps, with edits between them or left partway, changes no result");
}

{
  // A sweep is due when over an eighth of the rows are dead, not at 4,096 of them on a large board. Without one, edits
  // sweep by themselves and the rows stay bounded. Each via of a row has a pair with the next; an edit moves one in 32,
  // the same each time, so no edit takes the dead pairs out of the lists of those beside them.
  const N = 40000, doc = Waffle.sheet("pcb", "Let go"), defs = new Map(), rules = R.defaults();
  doc.items = Array.from({length: N}, (_, i) => ({id: "v" + i, kind: "via", x: i * .5, y: 0, diameter: .4, drill: .2, layer: "Multi", net: "N" + i % 3}));
  const store = C.create(doc, defs, rules), live = store.pairs(), moved = new Map(doc.items.filter((_, i) => i % 32 === 1).map(i => [i.id, i]));
  let early = 0, rows = 0;
  const edit = () => {for (const i of moved.values()) i.y = i.y ? 0 : .01; store.update(moved.keys(), moved); return store.memory().dead;};
  for (let dead = 0; !store.sweepDue();) {
    dead = edit();
    assert.equal(store.sweepDue(), dead > store.pairs() / 8, dead + " dead of " + store.pairs() + " rows");
    if (dead >= 4096 && !store.sweepDue()) early++;
  }
  assert.ok(early > 0, "4,096 dead pairs before a sweep is due");
  for (let n = 0; n < 60; n++) {edit(); rows = Math.max(rows, store.pairs());}
  assert.ok(rows <= 2 * live + 2 * moved.size, "rows held after edits without idle time: " + rows + " for " + live + " pairs");
  assert.equal(store.memory().live, live);
  same(store, doc, defs, rules, "edits without idle time");
  console.log("ok - edits without idle time hold at most " + rows + " rows for " + live + " pairs, and a sweep is due at an eighth");
}

{
  // More pairs of a rule and a gap than 16 bits count: each via of a row against the next has a gap of its own.
  const N = 66000, doc = Waffle.sheet("pcb", "Gaps"), rules = R.defaults(), ids = Array.from({length: N}, (_, i) => "v" + String(i).padStart(5, "0"));
  doc.items = ids.map((id, i) => ({id, kind: "via", x: i * .5, y: 0, diameter: .4, drill: .2, layer: "Multi", net: "N" + i % 3}));
  const gapAt = i => .15 + i * 5e-7;
  let first = 0;
  globalThis.WaffleRules = {...R, compiled: (...a) => {
    const c = R.compiled(...a);
    return {...c, clearanceRule: (x, y) => {first = Math.min(+x.id.slice(1), +y.id.slice(1)); return c.clearanceRule(x, y);}};
  }, kit: {...X, clearanceGap: () => gapAt(first)}};
  try {
    const store = C.create(doc, new Map(), rules), wrong = [];
    assert.equal(store.memory().gaps, N, "a place for each pair's gap, and one for none");
    const found = store.violations();
    assert.equal(found.length, N - 1);
    found.forEach((v, i) => {if (v.id !== ids[i] || v.required !== gapAt(i)) wrong.push(i);});
    assert.deepEqual(wrong.slice(0, 5), [], "the pairs with another's gap");
  } finally {globalThis.WaffleRules = R;}
  console.log("ok - " + N + " gaps are each kept, past the places 16 bits count");
}

{
  // An edit of vias through one plane costs the same for each, however many pass through it: the rows read and
  // written are counted, with those of a sweep. Their pairs with the plane use the rows of those a sweep freed.
  const Real = globalThis.Int32Array, PAGE = 8192;
  const cost = count => {
    const doc = Waffle.sheet("pcb", "Plane"), side = Math.ceil(Math.sqrt(count)), defs = new Map(), rules = R.defaults();
    doc.items.push({id: "plane", kind: "graphic", layer: "Inner 1", net: "GND", fill: true, points: [[0, 0], [side, 0], [side, side], [0, side]]});
    for (let i = 0; i < count; i++) doc.items.push({id: "v" + i, kind: "via", x: i % side + .5, y: Math.floor(i / side) + .5, diameter: .4, drill: .2, layer: "Multi", net: "N" + i % 50});
    let used = 0;
    const page = T => new Proxy(function () {}, {get: (_, k) => T[k], construct: (_, a) => {
      const rows = new T(...a);
      return a[0] !== PAGE ? rows : new Proxy(rows, {get: (r, k) => {used++; return r[k];}, set: (r, k, v) => {used++; r[k] = v; return true;}});
    }});
    let store;
    globalThis.Int32Array = page(Real);
    try {store = C.create(doc, defs, rules);} finally {globalThis.Int32Array = Real;}
    assert.ok(used > count, "the rows are counted");
    const rows = store.pairs();
    assert.ok(rows >= count);
    const edit = diameter => {
      const changed = doc.items.slice(1).map(i => ({...i, diameter}));
      doc.items = [doc.items[0], ...changed];
      store.update(changed.map(i => i.id), new Map(changed.map(i => [i.id, i])));
      for (const _ of store.sweep());
    };
    edit(.42);
    const grown = store.pairs(); // (the plane's list still held the pairs let go, when the vias had theirs again)
    assert.ok(grown <= 2 * rows);
    used = 0;
    for (const diameter of [.44, .46]) edit(diameter);
    assert.equal(store.pairs(), grown);
    return used / count;
  };
  const few = cost(200), many = cost(3000);
  assert.ok(many < 1.5 * few, "rows read and written for each via: " + many + " of 3,000 in a plane, " + few + " of 200");
  console.log("ok - an edit of vias through a plane costs each the same, however many pass through it");
}

{
  // The real Altium board with its imported rules.
  const DIR = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
  const p = Waffle.project("PiDP-11 I/O Expander"); p.documents = []; p.library = [];
  for (const name of ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"]) {
    const r = WaffleAltiumIO.read(name, new Uint8Array(fs.readFileSync(path.join(DIR, name))));
    p.documents.push(...(r.documents || [])); p.library.push(...(r.library || []));
  }
  WaffleImportLink.reconcile(p, p.documents);
  const defs = new Map(p.library.map(x => [x.id, x])), doc = p.documents.find(x => x.kind === "pcb");
  assert.ok(WaffleImportRules.apply(doc, p, defs).converted > 0);
  const imported = p.rules.list.find(r => r.type === "clearance" && r.origin?.tool === "Altium" && r.origin.board === doc.id);
  assert.ok(imported && WaffleDesignQueryRecord.valid(imported.scope) && WaffleDesignQueryRecord.valid(imported.scope2));
  let rules = R.stored(doc, p);
  assert.equal(rules.list.find(r => r.id === imported.id)?.gap, .1524, "the certificate test uses the source's 6 mil clearance");
  assert.ok(C.supports(doc, rules, p), "the imported rules have no hole cells");
  const store = C.create(doc, defs, rules, {project: p});
  const n0 = same(store, doc, defs, rules, "PiDP-11 build");
  let seed = 7;
  const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345 >>> 0) % 2147483648) / 2147483648;
  for (let n = 0; n < 60; n++) {
    const it = doc.items.filter(i => i.kind === "track" || i.kind === "via" || i.kind === "part")[Math.floor(rnd() * 300)];
    if (!it) continue;
    const dx = (rnd() - .5) * .4, dy = (rnd() - .5) * .4;
    if (it.points) it.points = it.points.map(q => [q[0] + dx, q[1] + dy]); else {it.x += dx; it.y += dy;}
    store.update([it.id], new Map([[it.id, it]]));
    if (n % 6 === 5) same(store, doc, defs, rules, "PiDP-11 edit " + (n + 1));
  }
  rules = clone(X.migrate(rules)); for (const r of rules.list) if (r.type === "clearance") r.gap = Math.round((r.gap + .05) * 1e4) / 1e4;
  const s = store.setRules(rules);
  assert.ok(!s.rebuild, "a 0.05 mm change is answered from the store: " + s.reason);
  const n1 = same(store, doc, defs, rules, "PiDP-11 rule edit");
  console.log("ok - PiDP-11: " + n0 + " → " + n1 + " copper clearance results after 60 moves and a rule edit (" + s.arithmetic + " by arithmetic, " + s.narrow + " measured, " + s.ms.toFixed(2) + " ms)");
}
