"use strict";
// Materialised rule scopes (app/packages/drc/rules.js kit.membership): after any change, an object
// that was not edited is treated differently by a rule only if the table names it (its net, its
// component, its id, a box it lies in, or everything). Seeded random changes on a board whose rules
// use every kind of scope check that claim against the rules themselves: every scope of every rule
// is asked about every rule subject of every object (a land, its hole, one layer of it) before and
// after each change, and every rule that was added, removed, reordered or given another value must
// have the objects it governs named. The table must also stay narrow: each test says which changes
// may answer "all".
// Run: node tests/checks/rule-scope-membership.cjs [--quick]
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "parts", "board-shape", "rooms", "stackup", "query-exchange", "altium-rules", "component-classes", "spatial", "connectivity",
  "net-intent", "signals", "pcb-appearance", "rules", "length-tuning", "design-query-record", "design-query-parser", "design-query-geometry", "design-query-context", "design-query-index", "design-query", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const R = WaffleRules, K = R.kit, Q = WaffleDesignQuery, U = WaffleUndoStore, quick = process.argv.includes("--quick");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
const rec = source => ({languageVersion: 1, source});
const TYPES = ["clearance", "polygonConnect", "width"], NETS = Array.from({length: 14}, (_, k) => "N" + k), LAYERS = ["Top", "Bottom", "Inner 1"];
const defs = new Map(WaffleParts.catalogue.map(p => [p.id, p])), templates = R.create().list;
const rule = (type, id, source, extra) => ({...templates.find(r => r.type === type), id, name: id, priority: 1, scope: rec(source), ...extra});
const none = {all: false, nets: new Set(), components: new Set(), ids: new Set(), boxes: []};

// Scopes that read the object and named sets only.
const narrow = () => [
  rule("clearance", "power-n3", 'object in class "Power"', {scope2: rec('object where net.name = "N3"'), gap: .3}),
  rule("clearance", "keepouts", "keepout", {scope2: rec("object"), gap: .4}),
  rule("clearance", "not-power-top", 'object where not in class "Power" and on layer "Top"', {scope2: rec('via in class "Fast"'), gap: .25}),
  rule("clearance", "pair", 'object in pair "DP"', {scope2: rec('pad where component.designator = "R2"'), gap: .22}),
  rule("clearance", "everything", "object", {scope2: rec("object"), gap: .2, priority: 9}),
  rule("polygonConnect", "supplies", 'object where (in component class "Supplies" or in component class "Loads" or component.designator = "r5")'),
  rule("polygonConnect", "not-n4", 'object where net.name != "N4" and not in class "Fast"', {priority: 2}),
  rule("width", "fast-thin", 'track in class "Fast" and width < 0.24 mm', {min: .1, preferred: .2, max: null}),
  rule("width", "inner", 'track on layer "Inner 1" and in class "Power"', {min: .2, preferred: .3, max: null}),
  // A track's own length is its own field: it changes only when the track does.
  rule("width", "long-tracks", "track where length > 3 mm", {min: .12, preferred: .2, max: null})];

function board(r, list) {
  const doc = Waffle.sheet("pcb", "Board"), project = Waffle.project("Scopes");
  let uid = 0;
  const id = p => p + (++uid);
  doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
  doc.items = [];
  const make = {
    part: () => ({id: id("p"), kind: "part", def: "std-r", ref: "R" + uid, value: pick(r, ["100", "2.2k", "47k"]), x: r() * 60, y: r() * 40, angle: 0, pinNets: {"1": pick(r, NETS), "2": pick(r, NETS)}}),
    track: () => { const x = r() * 55, y = r() * 38; return {id: id("t"), kind: "track", net: pick(r, NETS), layer: pick(r, LAYERS), width: pick(r, [.15, .2, .3]), points: [[x, y], [x + 1 + r() * 4, y + r() * 2]], ...(r() < .08 && {keepout: true})}; },
    via: () => ({id: id("v"), kind: "via", net: pick(r, NETS), layer: "Multi", x: r() * 60, y: r() * 40, diameter: .6, drill: .3})};
  for (let k = 0; k < 24; k++) doc.items.push(make.part());
  for (let k = 0; k < 70; k++) doc.items.push(make.track());
  for (let k = 0; k < 30; k++) doc.items.push(make.via());
  doc.items.push({id: id("g"), kind: "polygon", net: "N0", layer: "Top", name: "GND fill", points: [[1, 1], [59, 1], [59, 39], [1, 39]]});
  doc.componentClasses = {Supplies: ["R1", "R2", "R3"], Loads: ["R7", "R8"]};
  doc.rooms = [{id: "room-a", name: "A", points: [[0, 0], [30, 0], [30, 20], [0, 20]], layer: "Top"}];
  project.documents = [doc]; project.library = [...defs.values()];
  project.parameters = {MinTrace: {id: "p-min", unit: "mm", value: "0.18"}};
  doc.rules = {...R.create(), netClasses: {Power: ["N0", "N1", "N2", "N20"], Fast: ["N5", "N6", "N7", "N8", "N21"]}, diffPairs: [{name: "DP", positive: "N9", negative: "N10"}],
    list: typeof list === "function" ? list(doc, project) : list};
  return {doc, project, make};
}

// Where an object is: its own extent, as a holder knows it.
function extent(item) {
  const pts = item.points || [[item.x, item.y]], r = item.kind === "part" ? 1.5 : (item.width || item.diameter || 0) / 2;
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  return [Math.min(...xs) - r, Math.min(...ys) - r, Math.max(...xs) + r, Math.max(...ys) + r];
}
// Every rule subject an object can be asked about: the kit's own, and one layer of it at a time.
function subjects(doc) {
  const out = new Map();
  for (const i of doc.items) K.ruleSubjects(i, defs, doc).forEach((base, k) => {
    // Where it is, for a room scope: a checker hands the rules a feature with its place.
    const at = i.kind === "part" ? [i.x, i.y] : i.points ? i.points[0] : [i.x, i.y];
    if (!base.box) Object.assign(base, {at, box: [at[0], at[1], at[0], at[1]]});
    const list = [base];
    if (base.span && base.span[0] !== base.span[1]) for (const n of [0, 127]) list.push({...base, span: [n, n], layer: n ? "Bottom" : "Top"});
    list.forEach((s, v) => out.set(i.id + "#" + k + "." + v, {subject: s, item: i}));
  });
  return out;
}
const rowJSON = row => JSON.stringify(row, (k, v) => k === "m1" || k === "m2" || k === "scopePlan" || k === "scope2Plan" ? undefined : v);
function answers(doc, project, types = TYPES) {
  const compiled = R.compiled(doc, {rules: doc.rules, project, defs}), rows = types.flatMap(t => compiled.byType[t]), out = new Map();
  for (const [key, {subject, item}] of subjects(doc)) out.set(key, {item, bits: rows.map(row => [row.m1(subject), row.m2 ? row.m2(subject) : null])});
  return {compiled, out, rows: rows.map(row => ({id: row.id, type: row.type, json: rowJSON(row), two: !!row.m2}))};
}

// One change: [name, apply() → {ids, items} for an edit of the board's items, null for anything
// else, undefined when it cannot be made]
function operations(S, r) {
  const {doc, project, make} = S;
  const kinds = k => doc.items.filter(i => i.kind === k);
  const edited = (...items) => ({ids: new Set(items.map(i => i.id)), items: new Map(items.map(i => [i.id, i]))});
  const removed = item => ({ids: new Set([item.id]), items: new Map()});
  const rules = change => { doc.rules = {...doc.rules, ...change}; return null; };
  const list = fn => rules({list: fn(doc.rules.list.slice())});
  const scoped = () => doc.rules.list.filter(x => x.id !== "everything");
  return [
    ["move part", () => { const p = pick(r, kinds("part")); p.x = r() * 60; p.y = r() * 40; return edited(p); }],
    ["move anchor", () => { const p = doc.items[0]; if (p.kind !== "part") return undefined; p.x = r() * 60; p.y = r() * 40; return edited(p); }],
    ["rename anchor", () => { const p = doc.items[0]; if (p.kind !== "part") return undefined; p.ref = p.ref !== "R1" && !kinds("part").some(x => x.ref === "R1") ? "R1" : p.ref === "R1" ? "RX1" : p.ref; return edited(p); }],
    ["rename part", () => { const p = pick(r, kinds("part")), taken = new Set(kinds("part").map(x => x.ref)), free = ["R1", "R2", "R3", "R7", "R8", "R90", "R91"].filter(x => !taken.has(x)); if (!free.length) return undefined; p.ref = pick(r, free); return edited(p); }],
    ["part pin net", () => { const p = pick(r, kinds("part")); p.pinNets = {...p.pinNets, [pick(r, ["1", "2"])]: pick(r, NETS)}; return edited(p); }],
    ["part value", () => { const p = pick(r, kinds("part")); p.value = pick(r, ["100", "2.2k", "47k", "1M"]); return edited(p); }],
    // N20 and N21 are in a class from the start, but on no object until an edit puts one there.
    ["track net", () => { const t = pick(r, kinds("track")); t.net = pick(r, [...NETS, "N20", "N21"]); return edited(t); }],
    ["track width", () => { const t = pick(r, kinds("track")); t.width = pick(r, [.1, .2, .24, .3]); return edited(t); }],
    ["track layer", () => { const t = pick(r, kinds("track")); t.layer = pick(r, LAYERS); return edited(t); }],
    ["track keepout", () => { const t = pick(r, kinds("track")); if (t.keepout) delete t.keepout; else t.keepout = true; return edited(t); }],
    ["move track", () => { const t = pick(r, kinds("track")), dx = (r() - .5) * 20, dy = (r() - .5) * 12; t.points = t.points.map(q => [q[0] + dx, q[1] + dy]); return edited(t); }],
    ["two edits", () => { const t = pick(r, kinds("track")), v = pick(r, kinds("via")); t.net = pick(r, NETS); v.net = pick(r, NETS); return edited(t, v); }],
    ["add track", () => { const t = make.track(); doc.items.push(t); return edited(t); }],
    ["add via", () => { const v = make.via(); doc.items.push(v); return edited(v); }],
    ["add part", () => { const p = make.part(); doc.items.push(p); return edited(p); }],
    ["remove track", () => { const t = pick(r, kinds("track")); doc.items.splice(doc.items.indexOf(t), 1); return removed(t); }],
    ["remove part", () => { const p = pick(r, kinds("part").slice(1)); if (kinds("part").length < 8) return undefined; doc.items.splice(doc.items.indexOf(p), 1); return removed(p); }],
    ["net class", () => { const name = S.set = pick(r, ["Power", "Fast"]), net = S.toggled = pick(r, NETS), now = doc.rules.netClasses[name]; return rules({netClasses: {...doc.rules.netClasses, [name]: now.includes(net) ? now.filter(n => n !== net) : [...now, net]}}); }],
    ["component class", () => { const name = S.set = pick(r, ["Supplies", "Loads"]), ref = S.toggled = pick(r, kinds("part")).ref, now = doc.componentClasses[name]; doc.componentClasses = {...doc.componentClasses, [name]: now.includes(ref) ? now.filter(n => n !== ref) : [...now, ref]}; return null; }],
    ["differential pair", () => rules({diffPairs: [{name: "DP", positive: pick(r, NETS.slice(0, 7)), negative: pick(r, NETS.slice(7))}]})],
    ["room", () => { const x = r() * 30; doc.rooms = [{...doc.rooms[0], points: [[x, 0], [x + 30, 0], [x + 30, 20], [x, 20]]}]; return null; }],
    ["parameter", () => { project.parameters = {...project.parameters, MinTrace: {...project.parameters.MinTrace, value: pick(r, ["0.12", "0.18", "0.22", "0.28"])}}; return null; }],
    ["scoped rule value", () => { const x = pick(r, scoped()); return list(l => l.map(y => y === x ? {...y, ...(y.type === "width" ? {min: pick(r, [.08, .12, .16])} : y.type === "clearance" ? {gap: pick(r, [.21, .27, .33])} : {comment: "c" + r()})} : y)); }],
    ["default rule value", () => list(l => l.map(y => y.id === "everything" ? {...y, gap: pick(r, [.15, .2, .25])} : y))],
    ["rule priority", () => { const x = pick(r, scoped()); return list(l => l.map(y => y === x ? {...y, priority: pick(r, [1, 2, 3])} : y)); }],
    ["rule off and on", () => { const x = pick(r, scoped()); return list(l => l.map(y => y === x ? {...y, enabled: y.enabled === false} : y)); }],
    ["rule order", () => list(l => { const k = Math.floor(r() * (l.length - 1)); [l[k], l[k + 1]] = [l[k + 1], l[k]]; return l; })],
    ["add rule", () => { if (doc.rules.list.length > 14) return undefined; const net = pick(r, NETS); return list(l => [...l, rule("width", "extra-" + net + "-" + (S.extra = (S.extra || 0) + 1), pick(r, ['object where net.name = "' + net + '"', 'track in class "Power"', "via"]), {min: .1, preferred: .2, max: null})]); }],
    ["remove rule", () => { const extra = doc.rules.list.filter(x => x.id.startsWith("extra-")); if (!extra.length) return undefined; const x = pick(r, extra); return list(l => l.filter(y => y !== x)); }],
    ["nothing", () => ({ids: new Set(), items: new Map()})]];
}

// The rules that differ between two readings, found without the table: changed, added and removed
// ones, and every rule of a type whose remaining rules changed order.
function ruleChanges(before, after) {
  const a = new Map(before.rows.map(x => [x.id, x])), b = new Map(after.rows.map(x => [x.id, x])), ids = new Set();
  for (const [id, x] of a) if (b.get(id)?.json !== x.json) ids.add(id);
  for (const id of b.keys()) if (!a.has(id)) ids.add(id);
  for (const type of new Set([...before.rows, ...after.rows].map(x => x.type))) {
    const order = rows => rows.filter(x => x.type === type && !ids.has(x.id)).map(x => x.id).join();
    if (order(before.rows) !== order(after.rows)) for (const x of [...before.rows, ...after.rows]) if (x.type === type) ids.add(x.id);
  }
  return ids;
}
// The claim, checked against the rules: nothing unedited is treated differently unless named.
function verify(label, table, answer, changes, before, after) {
  const told = item => changes?.ids.has(item.id) || table.touches(answer, item, extent(item));
  const show = () => JSON.stringify({all: answer.all, why: answer.why, nets: [...answer.nets], components: [...answer.components], ids: [...answer.ids], boxes: answer.boxes});
  const changed = ruleChanges(before, after);
  // An object that moved in or out of the scope of a rule that is otherwise the same.
  const at = new Map(after.rows.map((x, k) => [x.id, k]));
  before.rows.forEach((row, k) => {
    const n = at.get(row.id);
    if (n == null || changed.has(row.id)) return;
    for (const [key, now] of after.out) {
      const was = before.out.get(key);
      if (!was || was.bits[k][0] === now.bits[n][0] && was.bits[k][1] === now.bits[n][1]) continue;
      assert.ok(told(now.item), label + ": " + key + " moved in " + row.id + " (" + was.bits[k] + " → " + now.bits[n] + ") and the table did not name it: " + show());
    }
  });
  // A rule that was added, removed, reordered or changed: one of its sides has all its objects named.
  for (const [reading, other] of [[before, after], [after, before]]) reading.rows.forEach((row, k) => {
    if (!changed.has(row.id)) return;
    const missed = [[], []];
    for (const [key, x] of reading.out) {
      if (!other.out.has(key) || told(x.item)) continue;
      if (x.bits[k][0]) missed[0].push(key);
      if (x.bits[k][1]) missed[1].push(key);
    }
    assert.ok(!missed[0].length || row.two && !missed[1].length, label + ": rule " + row.id + " changed and governs " + (missed[0][0] || missed[1][0]) + ", which the table did not name: " + show());
  });
}
// Runs `steps` random changes; returns how each kind of change was answered.
function run(seed, list, steps, check = () => {}, types = TYPES, options = {boxes: true}) {
  const r = rng(seed), S = board(r, list), table = K.membership(types, options), ops = operations(S, r), told = new Map();
  // The editor's journal: a distance scope reads the board's geometry at the journal's position.
  U.reset(); U.touch(S.project); U.sync(S.project);
  let before = answers(S.doc, S.project, types);
  const first = table.update(S.doc, before.compiled, null);
  assert.equal(first.all, true, "the first update of a board answers all"); assert.equal(first.why, "first");
  assert.deepEqual(table.update(S.doc, before.compiled, {ids: new Set(), items: new Map()}), none);
  for (let step = 0; step < steps; step++) {
    const [name, apply] = pick(r, ops), changes = apply();
    if (changes === undefined) continue;
    U.touch(S.project); U.sync(S.project);
    const after = answers(S.doc, S.project, types), answer = table.update(S.doc, after.compiled, changes);
    const row = told.get(name) || {runs: 0, all: 0, nets: 0, components: 0, ids: 0, boxes: 0};
    row.runs++; row.all += +answer.all; row.nets += answer.nets.size; row.components += answer.components.size; row.ids += answer.ids.size; row.boxes += answer.boxes.length; told.set(name, row);
    verify("seed " + seed + " step " + step + " (" + name + ")", table, answer, changes, before, after);
    check(name, changes, answer, before, after, S, table);
    before = after;
  }
  return told;
}
const seeds = quick ? 4 : 24, steps = quick ? 150 : 400;
const sum = (total, told) => { for (const [k, v] of told) { const t = total.get(k) || {runs: 0, all: 0, nets: 0, components: 0, ids: 0, boxes: 0}; for (const f of Object.keys(t)) t[f] += v[f]; total.set(k, t); } };
const report = total => { for (const [k, v] of [...total].sort()) console.log("  " + k.padEnd(20) + String(v.runs).padStart(5) + " changes, " + String(v.all).padStart(4) + " all, named: " + v.nets + " nets, " + v.components + " components, " + v.ids + " objects, " + v.boxes + " boxes"); };
const RULE_OPS = new Set(["scoped rule value", "default rule value", "rule priority", "rule off and on", "rule order", "add rule", "remove rule"]);

test("scopes on the object and on named sets: every change but a rule edit is narrowed, and nothing unnamed changes", () => {
  const total = new Map();
  for (let seed = 1; seed <= seeds; seed++) sum(total, run(seed, narrow(), steps, (name, changes, answer, before, after, S) => {
    if (!RULE_OPS.has(name)) assert.equal(answer.all, false, name + " answered all (" + answer.why + ")");
    // Exact, not only safe: an edit of one set names the one net or component that moved, when a
    // rule that is in force names that set, and nothing otherwise.
    const used = after.rows.some(x => x.json.includes('class \\"' + S.set + '\\"'));
    if (name === "net class") assert.deepEqual([[...answer.nets], [...answer.components], [...answer.ids], answer.boxes], [used ? [S.toggled] : [], [], [], []]);
    if (name === "component class") assert.deepEqual([[...answer.nets], [...answer.components], [...answer.ids], answer.boxes], [[], used ? [S.toggled] : [], [], []]);
    // A rule that holds every object can only be redone for every object.
    if (name === "default rule value" && ruleChanges(before, after).size) { assert.equal(answer.all, true); assert.deepEqual(answer.rules, ["everything"], JSON.stringify([answer.why, [...ruleChanges(before, after)]])); }
  }));
  report(total);
  for (const k of ["move part", "track net", "net class", "component class", "scoped rule value", "add rule", "remove rule", "rule order"]) assert.ok(total.get(k)?.runs, k + " ran");
  assert.ok(total.get("net class").nets > 0 && total.get("component class").components > 0, "set edits name what moved");
  // A scoped rule's own change names what it holds: its nets, its components, or the objects one by one.
  const v = total.get("scoped rule value");
  assert.ok(v.all < v.runs / 2 && v.nets + v.components + v.ids > 0, "a scoped rule's new value was narrowed (" + v.all + " of " + v.runs + " answered all)");
});

test("a distance scope: only its anchor matters, and then only what lies within its old or new reach", () => {
  // Bound to the first part, as the rule editor stores a picked object.
  const source = "object near origin of R1 within 6 mm", at = source.indexOf("R1");
  const list = doc => [...narrow(), rule("clearance", "near", source, {scope2: rec("object"), gap: .5,
    scope: {...rec(source), bindings: [{id: "anchor", name: "R1", span: [at, at + 2], target: {scope: "item", docId: doc.id, itemId: doc.items[0].id}}]}})];
  const live = c => c.compiled.byType.clearance.some(x => x.id === "near"), total = new Map();
  let inside = 0, moved = 0;
  for (let seed = 1; seed <= Math.min(seeds, 8); seed++) sum(total, run(seed, list, quick ? 80 : 200, (name, changes, answer, before, after, S) => {
    if (!live(before) || !live(after)) return;
    const k = after.rows.findIndex(x => x.id === "near");
    for (const x of after.out.values()) inside += +(x.bits[k][0] === true);
    // Any edit of the anchor counts: the table does not know which of its fields place it.
    if (changes?.ids.has(S.doc.items[0].id)) { moved++; assert.equal(answer.all, false, answer.why); assert.equal(answer.boxes.length, 2, "the old reach and the new"); }
    else if (changes && !RULE_OPS.has(name)) { assert.equal(answer.all, false, name + " answered all (" + answer.why + ")"); assert.equal(answer.boxes.length, 0, name + " named a region"); }
  }));
  report(new Map([...total].filter(([k]) => ["move anchor", "move part", "move track", "net class", "room"].includes(k))));
  assert.ok(inside > 50 && moved > 3, "the scope held objects (" + inside + ") and its anchor moved (" + moved + ")");
  // A holder that does not look at boxes is told everything instead.
  let regions = 0;
  for (let seed = 1; seed <= 4; seed++) run(seed, list, 80, (name, changes, answer, before, after, S) => {
    if (changes?.ids.has(S.doc.items[0].id) && live(before) && live(after)) { regions++; assert.deepEqual([answer.all, answer.why], [true, "region"]); }
  }, TYPES, {});
  assert.ok(regions > 0, "anchor edits seen by a holder without boxes: " + regions);
});

test("an anchor found by name: renaming it away, or deleting it, names the reach it had", () => {
  // No stored binding: the name is looked up again each time the rules are compiled.
  const list = [...narrow(), rule("clearance", "near", "object near origin of R1 within 6 mm", {scope2: rec("object"), gap: .5})];
  const live = c => c.compiled.byType.clearance.some(x => x.id === "near");
  let lost = 0, found = 0;
  for (let seed = 1; seed <= Math.min(seeds, 8); seed++) run(seed, list, quick ? 80 : 200, (name, changes, answer, before, after) => {
    if (RULE_OPS.has(name)) return;
    assert.equal(answer.all, false, name + " answered all (" + answer.why + ")");
    if (live(before) && !live(after)) { lost++; assert.ok(answer.boxes.length > 0, name + " lost the anchor and named no region"); }
    if (!live(before) && live(after)) { found++; assert.ok(answer.boxes.length > 0, name + " found an anchor and named no region"); }
  });
  assert.ok(lost > 0 && found > 0, "the name stopped resolving " + lost + " times and resolved again " + found + " times");
});

test("a scope that cannot be followed answers all on every change, and says which rule", () => {
  // No scope the compiler accepts today is like this: a comparison that reads something the reader
  // does not know, or one that mixes a parameter with a field that differs between the rule subjects
  // of one object. The reader marks such a rule; here one is marked by hand.
  const S = board(rng(3), narrow()), table = K.membership(TYPES), track = S.doc.items.find(i => i.kind === "track");
  const marked = () => { const c = R.compiled(S.doc, {rules: S.doc.rules, project: S.project, defs}); return {members: types => ({...c.members(types), forced: ["keepouts"]})}; };
  table.update(S.doc, marked(), null);
  assert.deepEqual(table.update(S.doc, marked(), {ids: new Set(), items: new Map()}), none, "nothing was edited");
  track.width = .31;
  const edit = table.update(S.doc, marked(), {ids: new Set([track.id]), items: new Map([[track.id, track]])});
  assert.deepEqual([edit.all, edit.why, edit.rules], [true, "reads other objects", ["keepouts"]]);
  const other = table.update(S.doc, marked(), null);
  assert.deepEqual([other.all, other.why, other.rules], [true, "reads other objects", ["keepouts"]]);
});

test("a room scope: item edits are narrowed, a reshaped room names its old and new outline", () => {
  const list = [...narrow(), rule("clearance", "room", 'object in room "A"', {scope2: rec("object"), gap: .35})];
  let rooms = 0, held = 0;
  for (let seed = 1; seed <= Math.min(seeds, 8); seed++) run(seed, list, quick ? 80 : 200, (name, changes, answer, before, after) => {
    const k = after.rows.findIndex(x => x.id === "room");
    if (k < 0) return;
    for (const x of after.out.values()) held += +(x.bits[k][0] === true);
    if (name === "room") { rooms++; assert.equal(answer.all, false, answer.why); assert.equal(answer.boxes.length, 2); }
    else if (!RULE_OPS.has(name)) assert.equal(answer.all, false, name + " answered all (" + answer.why + ")");
  });
  assert.ok(rooms > 3 && held > 50, "rooms reshaped: " + rooms + ", objects held: " + held);
});

test("a scope that reads a parameter or another object's field: the objects that changed are named one by one", () => {
  const list = (doc, project) => {
    const bound = Q.bind("track where width < project.MinTrace", Q.context(project, doc));
    assert.ok(bound.ok, JSON.stringify(bound.diagnostics));
    return [...narrow(), rule("width", "below-min", bound.record.source, {scope: bound.record, min: .1, preferred: .2, max: null}),
      rule("polygonConnect", "small-parts", "part where value < 1 kΩ")];
  };
  const start = board(rng(1), list), compiled = R.compiled(start.doc, {rules: start.doc.rules, project: start.project, defs});
  assert.deepEqual(["below-min", "small-parts"].filter(id => !TYPES.some(t => compiled.byType[t].some(x => x.id === id))), [], "both scopes compiled: " + JSON.stringify(compiled.diagnostics));
  const read = compiled.members(TYPES);
  assert.deepEqual([read.objects, read.forced], [true, []], "both are followed object by object");
  const total = new Map();
  let below = 0;
  for (let seed = 1; seed <= Math.min(seeds, 8); seed++) sum(total, run(seed, list, quick ? 80 : 200, (name, changes, answer, before, after) => {
    const k = after.rows.findIndex(x => x.id === "below-min");
    if (k >= 0) for (const x of after.out.values()) below += +(x.bits[k][0] === true);
    if (!RULE_OPS.has(name)) assert.equal(answer.all, false, name + " answered all (" + answer.why + ")");
  }));
  report(new Map([...total].filter(([k]) => ["parameter", "part value", "track width", "net class"].includes(k))));
  assert.ok(total.get("parameter").ids > 0 && below > 20, "a parameter edit named tracks (" + total.get("parameter").ids + "), tracks below the minimum: " + below);
});

test("a scope about nets with a measured length: the nets whose answer changed are named", () => {
  const types = ["length"], long = (id, source) => ({id, name: id, type: "length", priority: 1, enabled: true, scope: rec(source), min: 6, max: null});
  const list = [long("long-power", 'net in class "Power" and length > 4 mm'), long("long", "net where length > 14 mm")];
  // Yes, no, or not known (a net with nothing routed has no length): a check reports the third apart.
  const ask = (plan, subject) => { const v = plan.test(subject); return v === true ? "1" : v === false || !plan.requiredMissing?.(subject) ? "0" : "?"; };
  let flips = 0, runs = 0;
  for (let seed = 1; seed <= Math.min(seeds, 8); seed++) {
    const r = rng(seed), S = board(r, list), table = K.membership(types), ops = operations(S, r).filter(([name]) => !RULE_OPS.has(name) && name !== "parameter");
    const read = () => { const compiled = R.compiled(S.doc, {rules: S.doc.rules, project: S.project, defs}); assert.equal(compiled.byType.length.length, 2, JSON.stringify(compiled.diagnostics)); return {compiled, nets: new Map([...NETS, "N20", "N21"].map(n => [n, compiled.byType.length.map(x => ask(x.scopePlan, {kind: "net", name: n, net: n})).join("")]))}; };
    let before = read();
    table.update(S.doc, before.compiled, null);
    for (let step = 0; step < (quick ? 80 : 200); step++) {
      const [name, apply] = pick(r, ops), changes = apply();
      if (changes === undefined) continue;
      const after = read(), answer = table.update(S.doc, after.compiled, changes);
      runs++; assert.equal(answer.all, false, name + " answered all (" + answer.why + ")");
      for (const [net, now] of after.nets) {
        if (before.nets.get(net) === now) continue;
        flips++; assert.ok(answer.nets.has(net), "seed " + seed + " step " + step + " (" + name + "): " + net + " became " + now + " and was not named: " + [...answer.nets]);
      }
      // Exact: a named net is one whose answer changed.
      for (const net of answer.nets) assert.notEqual(before.nets.get(net), after.nets.get(net), name + " named " + net + ", whose answer is the same");
      before = after;
    }
  }
  assert.ok(flips > 10, "net answers changed " + flips + " times in " + runs + " changes");
});

test("the digest follows what the scopes hold; other rule types stay out of a holder's table", () => {
  const S = board(rng(7), narrow()), table = K.membership(TYPES), c = () => R.compiled(S.doc, {rules: S.doc.rules, project: S.project, defs});
  table.update(S.doc, c(), null);
  const d0 = table.digest();
  assert.match(d0, /^[0-9a-f]{16}\//);
  table.update(S.doc, c(), null);
  assert.equal(table.digest(), d0, "nothing changed");
  const again = K.membership(TYPES); again.update(S.doc, c(), null);
  assert.equal(again.digest(), d0, "a new table of the same board");
  S.doc.rules = {...S.doc.rules, netClasses: {...S.doc.rules.netClasses, Power: ["N0", "N1", "N4"]}};
  assert.deepEqual([...table.update(S.doc, c(), null).nets].sort(), ["N2", "N4"]);
  assert.notEqual(table.digest(), d0, "a class changed");
  S.doc.rules = {...S.doc.rules, netClasses: {...S.doc.rules.netClasses, Power: ["N0", "N1", "N2"]}};
  table.update(S.doc, c(), null);
  assert.equal(table.digest(), d0, "and changed back");
  // Unscoped rules name nothing, whatever the classes do.
  const plain = board(rng(7), [{...templates.find(x => x.type === "clearance"), id: "plain"}]), t2 = K.membership(TYPES), cp = () => R.compiled(plain.doc, {rules: plain.doc.rules, project: plain.project, defs});
  t2.update(plain.doc, cp(), null);
  plain.doc.rules = {...plain.doc.rules, netClasses: {Power: ["N4"], Fast: []}};
  assert.deepEqual(t2.update(plain.doc, cp(), null), none);
  const other = K.membership(["polygonConnect"]);
  other.update(S.doc, c(), null);
  S.doc.rules = {...S.doc.rules, netClasses: {...S.doc.rules.netClasses, Power: ["N11"]}};
  assert.deepEqual(other.update(S.doc, c(), null), none);
  S.doc.rules = {...S.doc.rules, list: S.doc.rules.list.map(x => x.id === "power-n3" ? {...x, gap: .9} : x)};
  assert.deepEqual(other.update(S.doc, c(), null), none, "a Clearance rule's value is not a Polygon Connect holder's concern");
});

test("a signals store: a part edit that reroutes a signal names the nets that joined or left its sets", () => {
  // An AC-coupled pair (tests/core/signals.cjs): each leg spans its series capacitor, the tag follows
  // the span, and the tag is a net class. Moving a capacitor's pin to another net changes which nets
  // the signal, the pair stages and the class hold, while the tracks on those nets are untouched.
  const r = rng(11);
  const part = (ref, pinNets) => ({id: "p-" + ref, kind: "part", ref, def: "std-r", x: 0, y: 0, angle: 0, pinNets});
  const doc = Waffle.sheet("pcb", "Lane"), project = Waffle.project("Lane");
  const nets = ["TX_P", "TX_N", "TX_P_C", "TX_N_C", "GND", "3V3", "ALT"];
  doc.items = [part("U1", {1: "TX_P", 2: "TX_N", 3: "GND", 4: "3V3", 5: "X5", 6: "X6", 7: "X7", 8: "X8"}), part("C1", {1: "TX_P", 2: "TX_P_C"}), part("C2", {1: "TX_N", 2: "TX_N_C"}),
    part("J1", {1: "TX_P_C", 2: "TX_N_C", 3: "GND"}),
    ...nets.flatMap((net, k) => [0, 1].map(n => ({id: "t-" + net + n, kind: "track", net, layer: n ? "Bottom" : "Top", width: .2, points: [[k, n], [k + 5, n]]})))];
  project.documents = [doc]; project.library = [...defs.values()];
  project.signals = {version: 1, signals: [{id: "s-1", name: "PCIE_TX0", kind: "diff", tags: ["PCIe"], legs: [{polarity: 1, nets: ["TX_P"]}, {polarity: -1, nets: ["TX_N"]}]}], tags: [], nets: {}};
  R.store(doc, project, {...R.create(), list: [
    rule("clearance", "tagged", 'object in class "PCIe"', {scope2: rec("object"), gap: .3}),
    rule("clearance", "signal", 'object in signal "PCIE_TX0" and on layer "Top"', {scope2: rec('object in pair "PCIE_TX0.1"'), gap: .25}),
    rule("width", "plus", 'track where polarity = "+"', {min: .1, preferred: .2, max: null})]});
  const read = () => {
    const compiled = R.compiled(doc, {project, defs}), rows = TYPES.flatMap(t => compiled.byType[t]), out = new Map();
    for (const [key, {subject, item}] of subjects(doc)) out.set(key, {item, value: rows.map(row => (row.m1(subject) ? "1" : "0") + (row.m2 ? row.m2(subject) ? "1" : "0" : "")).join(""),
      width: compiled.byType.width.map(row => row.m1(subject) ? "1" : "0").join("")});
    return {compiled, out};
  };
  let before = read();
  assert.deepEqual(TYPES.flatMap(t => before.compiled.byType[t]).map(x => x.id).filter(id => ["tagged", "signal", "plus"].includes(id)).sort(), ["plus", "signal", "tagged"], JSON.stringify(before.compiled.diagnostics));
  assert.ok(new Set([...before.out.values()].map(x => x.value)).size > 3, "the scopes tell the nets apart");
  // A holder that reads only the Width rules: its one scope compares a signal field, with no named set.
  const table = K.membership(TYPES), widths = K.membership(["width"]);
  table.update(doc, before.compiled, null); widths.update(doc, before.compiled, null);
  let named = 0, moved = 0, polarity = 0;
  for (let step = 0; step < (quick ? 60 : 200); step++) {
    const cap = pick(r, doc.items.filter(i => /^C/.test(i.ref || "")));
    cap.pinNets = {...cap.pinNets, [pick(r, ["1", "2"])]: pick(r, nets)};
    const after = read(), changes = {ids: new Set([cap.id]), items: new Map([[cap.id, cap]])}, answer = table.update(doc, after.compiled, changes);
    const narrowed = widths.update(doc, after.compiled, changes);
    assert.equal(answer.all, false, answer.why); assert.equal(narrowed.all, false, narrowed.why);
    named += answer.nets.size;
    for (const [key, now] of after.out) {
      const was = before.out.get(key);
      if (!was || was.value === now.value || now.item === cap) continue;
      moved++;
      assert.ok(table.touches(answer, now.item), "step " + step + ": " + key + " changed " + was.value + " → " + now.value + " and the table named only " + [...answer.nets]);
      if (was.width === now.width) continue;
      polarity++;
      assert.ok(widths.touches(narrowed, now.item), "step " + step + ": " + key + " changed polarity and the Width table named only " + [...narrowed.nets]);
    }
    before = after;
  }
  assert.ok(named > 0 && moved > 0 && polarity > 0, "the edits moved nets between sets (" + named + " named, " + moved + " answers changed, " + polarity + " by polarity)");
});

console.log(passed + " tests passed");
