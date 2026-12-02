"use strict";
// Materialised rule scopes (app/packages/drc/rules.js kit.membership): after any change, an object
// that was not edited gets a different scope answer only if the table names it (its net, its
// component, or everything). Seeded random edits on a board whose rules use every kind of scope
// check that claim against the rules themselves: every scope of every rule is asked about every
// rule subject of every object (a land, its hole, one layer of it) before and after each change.
// The table must also stay narrow: with scopes that read only the object and named sets, an edit of
// the board's items never answers "all", and a class edit names exactly the nets that moved.
// Run: node tests/checks/rule-scope-membership.cjs [--quick]
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "parts", "board-shape", "rooms", "stackup", "query-exchange", "altium-rules", "component-classes", "spatial", "connectivity",
  "net-intent", "signals", "pcb-appearance", "rules"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const R = WaffleRules, K = R.kit, quick = process.argv.includes("--quick");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
const rec = source => ({languageVersion: 1, source});
const TYPES = ["clearance", "polygonConnect", "width"], NETS = Array.from({length: 14}, (_, k) => "N" + k), LAYERS = ["Top", "Bottom", "Inner 1"];
const defs = new Map(WaffleParts.catalogue.map(p => [p.id, p])), templates = R.create().list;
const rule = (type, id, source, extra) => ({...templates.find(r => r.type === type), id, name: id, priority: 1, scope: rec(source), ...extra});

// Scopes that read the object and named sets only: every edit can be narrowed.
const narrow = () => [
  rule("clearance", "power-n3", 'object in class "Power"', {scope2: rec('object where net.name = "N3"'), gap: .3}),
  rule("clearance", "keepouts", "keepout", {scope2: rec("object"), gap: .4}),
  rule("clearance", "not-power-top", 'object where not in class "Power" and on layer "Top"', {scope2: rec('via in class "Fast"'), gap: .25}),
  rule("clearance", "pair", 'object in pair "DP"', {scope2: rec('pad where component.designator = "R2"'), gap: .22}),
  rule("polygonConnect", "supplies", 'object where (in component class "Supplies" or in component class "Loads")'),
  rule("width", "fast-thin", 'track in class "Fast" and width < 0.24 mm', {min: .1, preferred: .2, max: null}),
  rule("width", "inner", 'track on layer "Inner 1" and in class "Power"', {min: .2, preferred: .3, max: null})];

function board(r, list) {
  const doc = Waffle.sheet("pcb", "Board"), project = Waffle.project("Scopes");
  let uid = 0;
  const id = p => p + (++uid);
  doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
  doc.items = [];
  const make = {
    part: () => ({id: id("p"), kind: "part", def: "std-r", ref: "R" + uid, x: r() * 60, y: r() * 40, angle: 0, pinNets: {"1": pick(r, NETS), "2": pick(r, NETS)}}),
    track: () => { const x = r() * 55, y = r() * 38; return {id: id("t"), kind: "track", net: pick(r, NETS), layer: pick(r, LAYERS), width: pick(r, [.15, .2, .3]), points: [[x, y], [x + 1 + r() * 4, y + r() * 2]], ...(r() < .08 && {keepout: true})}; },
    via: () => ({id: id("v"), kind: "via", net: pick(r, NETS), layer: "Multi", x: r() * 60, y: r() * 40, diameter: .6, drill: .3})};
  for (let k = 0; k < 24; k++) doc.items.push(make.part());
  for (let k = 0; k < 70; k++) doc.items.push(make.track());
  for (let k = 0; k < 30; k++) doc.items.push(make.via());
  doc.items.push({id: id("g"), kind: "polygon", net: "N0", layer: "Top", name: "GND fill", points: [[1, 1], [59, 1], [59, 39], [1, 39]]});
  doc.componentClasses = {Supplies: ["R1", "R2", "R3"], Loads: ["R7", "R8"]};
  doc.rooms = [{id: "room-a", name: "A", points: [[0, 0], [30, 0], [30, 20], [0, 20]], layer: "Top"}];
  doc.rules = {...R.create(), netClasses: {Power: ["N0", "N1", "N2"], Fast: ["N5", "N6", "N7", "N8"]}, diffPairs: [{name: "DP", positive: "N9", negative: "N10"}], list: typeof list === "function" ? list(doc) : list};
  project.documents = [doc]; project.library = [...defs.values()];
  return {doc, project, make};
}

// Every rule subject an object can be asked about: itself, its hole, and one layer of it at a time.
function subjects(doc) {
  const out = new Map();
  const variants = (key, item, parent, kind) => {
    const base = K.copperSubject(item, parent, kind);
    // Where it is, for a room scope: a checker hands the rules a feature with its place.
    const at = parent ? [parent.x, parent.y] : item.points ? item.points[0] : [item.x, item.y];
    if (!base.box) Object.assign(base, {at, box: [at[0], at[1], at[0], at[1]]});
    const list = [base];
    if (item.drill > 0) list.push({...base, ck: "hole"});
    if (base.span && base.span[0] !== base.span[1]) for (const n of [0, 127]) list.push({...base, span: [n, n], layer: n ? "Bottom" : "Top"});
    list.forEach((s, k) => out.set(key + "#" + k, {subject: s, item: parent || item}));
  };
  for (const i of doc.items) {
    if (i.kind === "part") for (const p of defs.get(i.def)?.footprint?.pads || []) variants(i.id + "/" + p.number, {...p, kind: "pad"}, i, "pad");
    else variants(i.id, i, null, i.kind === "polygon" ? "polygon" : undefined);
  }
  return out;
}
function answers(doc, project) {
  const compiled = R.compiled(doc, {rules: doc.rules, project, defs}), rows = TYPES.flatMap(t => compiled.byType[t]), out = new Map();
  for (const [key, {subject, item}] of subjects(doc)) out.set(key, {item, value: rows.map(row => (row.m1(subject) ? "1" : "0") + (row.m2 ? row.m2(subject) ? "1" : "0" : "")).join("")});
  return {compiled, out, rows: rows.length};
}

// One change: [name, apply(state, r) → {ids, items} for an edit of the board's items, or null]
function operations(S, r) {
  const {doc, make} = S;
  const kinds = k => doc.items.filter(i => i.kind === k);
  const edited = (...items) => ({ids: new Set(items.map(i => i.id)), items: new Map(items.map(i => [i.id, i]))});
  const removed = item => ({ids: new Set([item.id]), items: new Map()});
  const rules = change => { doc.rules = {...doc.rules, ...change}; return null; };
  return [
    ["move part", () => { const p = pick(r, kinds("part")); p.x = r() * 60; p.y = r() * 40; return edited(p); }],
    ["rename part", () => { const p = pick(r, kinds("part")), taken = new Set(kinds("part").map(x => x.ref)), free = ["R1", "R2", "R3", "R7", "R8", "R90", "R91"].filter(x => !taken.has(x)); if (!free.length) return undefined; p.ref = pick(r, free); return edited(p); }],
    ["part pin net", () => { const p = pick(r, kinds("part")); p.pinNets = {...p.pinNets, [pick(r, ["1", "2"])]: pick(r, NETS)}; return edited(p); }],
    ["track net", () => { const t = pick(r, kinds("track")); t.net = pick(r, NETS); return edited(t); }],
    ["track width", () => { const t = pick(r, kinds("track")); t.width = pick(r, [.1, .2, .24, .3]); return edited(t); }],
    ["track layer", () => { const t = pick(r, kinds("track")); t.layer = pick(r, LAYERS); return edited(t); }],
    ["track keepout", () => { const t = pick(r, kinds("track")); if (t.keepout) delete t.keepout; else t.keepout = true; return edited(t); }],
    ["two edits", () => { const t = pick(r, kinds("track")), v = pick(r, kinds("via")); t.net = pick(r, NETS); v.net = pick(r, NETS); return edited(t, v); }],
    ["add track", () => { const t = make.track(); doc.items.push(t); return edited(t); }],
    ["add via", () => { const v = make.via(); doc.items.push(v); return edited(v); }],
    ["add part", () => { const p = make.part(); doc.items.push(p); return edited(p); }],
    ["remove track", () => { const t = pick(r, kinds("track")); doc.items.splice(doc.items.indexOf(t), 1); return removed(t); }],
    ["remove part", () => { const p = pick(r, kinds("part")); if (kinds("part").length < 8) return undefined; doc.items.splice(doc.items.indexOf(p), 1); return removed(p); }],
    ["net class", () => { const name = pick(r, ["Power", "Fast"]), net = S.toggled = pick(r, NETS), now = doc.rules.netClasses[name]; return rules({netClasses: {...doc.rules.netClasses, [name]: now.includes(net) ? now.filter(n => n !== net) : [...now, net]}}); }],
    ["component class", () => { const name = pick(r, ["Supplies", "Loads"]), ref = S.toggled = pick(r, kinds("part")).ref, now = doc.componentClasses[name]; doc.componentClasses = {...doc.componentClasses, [name]: now.includes(ref) ? now.filter(n => n !== ref) : [...now, ref]}; return null; }],
    ["differential pair", () => rules({diffPairs: [{name: "DP", positive: pick(r, NETS.slice(0, 7)), negative: pick(r, NETS.slice(7))}]})],
    ["room", () => { const x = r() * 30; doc.rooms = [{...doc.rooms[0], points: [[x, 0], [x + 30, 0], [x + 30, 20], [x, 20]]}]; return null; }],
    ["nothing", () => ({ids: new Set(), items: new Map()})]];
}

// Runs `steps` random changes; returns how each kind of change was answered.
function run(seed, list, steps, check = () => {}) {
  const r = rng(seed), S = board(r, list), table = K.membership(TYPES), ops = operations(S, r), told = new Map();
  let before = answers(S.doc, S.project);
  assert.equal(table.update(S.doc, before.compiled, null).all, true, "the first update of a board answers all");
  assert.deepEqual(table.update(S.doc, before.compiled, {ids: new Set(), items: new Map()}), {all: false, nets: new Set(), components: new Set()});
  for (let step = 0; step < steps; step++) {
    const [name, apply] = pick(r, ops), changes = apply();
    if (changes === undefined) continue;
    const after = answers(S.doc, S.project), answer = table.update(S.doc, after.compiled, changes);
    const row = told.get(name) || {runs: 0, all: 0, nets: 0, components: 0};
    row.runs++; row.all += +answer.all; row.nets += answer.nets.size; row.components += answer.components.size; told.set(name, row);
    for (const [key, now] of after.out) {
      const was = before.out.get(key);
      if (!was || was.value === now.value || changes?.ids.has(now.item.id)) continue;
      assert.ok(table.touches(answer, now.item), "seed " + seed + " step " + step + " (" + name + "): " + key + " changed " + was.value + " → " + now.value +
        " and the table did not name it: " + JSON.stringify({all: answer.all, nets: [...answer.nets], components: [...answer.components]}));
    }
    check(name, changes, answer, before, after, S);
    before = after;
  }
  return told;
}
const seeds = quick ? 4 : 24, steps = quick ? 120 : 300;

test("scopes on the object and on named sets: every change is narrowed, and nothing unnamed changes", () => {
  const total = new Map();
  for (let seed = 1; seed <= seeds; seed++) {
    const told = run(seed, narrow(), steps, (name, changes, answer, before, after, S) => {
      assert.equal(answer.all, false, name + " answered all (" + answer.why + ")");
      // Exact, not only safe: an edit of one set names the one net or component that moved.
      if (name === "net class") assert.deepEqual([[...answer.nets], [...answer.components]], [[S.toggled], []]);
      if (name === "component class") assert.deepEqual([[...answer.nets], [...answer.components]], [[], [S.toggled]]);
    });
    for (const [k, v] of told) { const t = total.get(k) || {runs: 0, all: 0, nets: 0, components: 0}; for (const f of Object.keys(t)) t[f] += v[f]; total.set(k, t); }
  }
  for (const [k, v] of [...total].sort()) console.log("  " + k.padEnd(18) + String(v.runs).padStart(5) + " changes, " + v.all + " answered all, " + v.nets + " nets and " + v.components + " components named");
  for (const k of ["move part", "track net", "net class", "component class"]) assert.ok(total.get(k)?.runs, k + " ran");
  assert.ok(total.get("net class").nets > 0 && total.get("component class").components > 0, "set edits name what moved");
});

test("a scope that reads other objects answers all on every edit, and still misses nothing", () => {
  // Bound to the first part, as the rule editor stores a picked object.
  const source = "object near origin of R1 within 2 mm", at = source.indexOf("R1");
  const list = doc => [...narrow(), rule("clearance", "near", source, {scope2: rec("object"), gap: .5,
    scope: {...rec(source), bindings: [{id: "anchor", name: "R1", span: [at, at + 2], target: {scope: "item", docId: doc.id, itemId: doc.items[0].id}}]}})];
  const near = board(rng(1), list), compiled = R.compiled(near.doc, {rules: near.doc.rules, project: near.project, defs});
  assert.ok(compiled.byType.clearance.some(x => x.id === "near"), "the distance scope compiled: " + JSON.stringify(compiled.diagnostics));
  // The rule lasts until its part is deleted; from then on its scope is broken and the rule is out.
  const live = c => c.compiled.byType.clearance.some(x => x.id === "near");
  let checked = 0;
  for (let seed = 1; seed <= Math.min(seeds, 6); seed++) run(seed, list, quick ? 40 : 80, (name, changes, answer, before, after) => {
    if (!live(before) && !live(after) || changes && !changes.ids.size) return;
    checked++; assert.equal(answer.all, true, name + " was narrowed under a distance scope");
  });
  assert.ok(checked > 20, "edits under the distance scope: " + checked);
});

test("a room scope: item edits are narrowed, a reshaped room answers all", () => {
  const list = [...narrow(), rule("clearance", "room", 'object in room "A"', {scope2: rec("object"), gap: .35})];
  const roomy = board(rng(1), list), compiled = R.compiled(roomy.doc, {rules: roomy.doc.rules, project: roomy.project, defs});
  assert.ok(compiled.byType.clearance.some(x => x.id === "room"), "the room scope compiled: " + JSON.stringify(compiled.diagnostics));
  let rooms = 0;
  for (let seed = 1; seed <= Math.min(seeds, 6); seed++) run(seed, list, quick ? 60 : 150, (name, changes, answer) => {
    if (name === "room") { rooms++; assert.equal(answer.all, true, "a reshaped room was narrowed"); }
    else if (changes) assert.equal(answer.all, false, name + " answered all (" + answer.why + ")");
  });
  assert.ok(rooms > 0);
});

test("new scoped rules start again; unscoped rules name nothing", () => {
  const S = board(rng(7), narrow()), table = K.membership(TYPES), c = () => R.compiled(S.doc, {rules: S.doc.rules, project: S.project, defs});
  table.update(S.doc, c(), null);
  S.doc.rules = {...S.doc.rules, list: [...S.doc.rules.list, rule("width", "more", 'object in class "Fast"', {min: .1, preferred: .2, max: null})]};
  const a = table.update(S.doc, c(), null);
  assert.equal(a.all, true); assert.equal(a.why, "rules");
  const plain = board(rng(7), [{...templates.find(x => x.type === "clearance"), id: "plain"}]), t2 = K.membership(TYPES), cp = () => R.compiled(plain.doc, {rules: plain.doc.rules, project: plain.project, defs});
  t2.update(plain.doc, cp(), null);
  plain.doc.rules = {...plain.doc.rules, netClasses: {Power: ["N4"], Fast: []}};
  assert.deepEqual(t2.update(plain.doc, cp(), null), {all: false, nets: new Set(), components: new Set()});
  // Rule types the holder did not ask for stay out of its table.
  const other = K.membership(["polygonConnect"]);
  other.update(S.doc, c(), null);
  S.doc.rules = {...S.doc.rules, netClasses: {...S.doc.rules.netClasses, Power: ["N11"]}};
  assert.deepEqual(other.update(S.doc, c(), null), {all: false, nets: new Set(), components: new Set()});
});

test("a signals store: a part edit that reroutes a signal names the nets that joined or left its sets", () => {
  // An AC-coupled pair (tests/core/signals.cjs): each leg spans its series capacitor, the tag follows
  // the span, and the tag is a net class. Moving a capacitor's pin to another net changes which nets
  // the signal, the pair stages and the class hold, while the tracks on those nets are untouched.
  const S = WaffleSignals, r = rng(11);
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
    const narrow = widths.update(doc, after.compiled, changes);
    assert.equal(answer.all, false, answer.why); assert.equal(narrow.all, false, narrow.why);
    named += answer.nets.size;
    for (const [key, now] of after.out) {
      const was = before.out.get(key);
      if (!was || was.value === now.value || now.item === cap) continue;
      moved++;
      assert.ok(table.touches(answer, now.item), "step " + step + ": " + key + " changed " + was.value + " → " + now.value + " and the table named only " + [...answer.nets]);
      if (was.width === now.width) continue;
      polarity++;
      assert.ok(widths.touches(narrow, now.item), "step " + step + ": " + key + " changed polarity and the Width table named only " + [...narrow.nets]);
    }
    before = after;
  }
  assert.ok(named > 0 && moved > 0 && polarity > 0, "the edits moved nets between sets (" + named + " named, " + moved + " answers changed, " + polarity + " by polarity)");
});

console.log(passed + " tests passed");
