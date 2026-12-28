"use strict";
// Online DRC and pour DRC decide what an edit affects from the change summary (edit-summary.js): the
// journal says which objects were edited, and the rule scope table says which other objects a rule may
// now treat differently. Seeded random changes run on boards whose rules use each kind of scope (a net
// name, a designator, a net class, a component class, a pair, a room, a distance from an anchor found
// by name and from one bound by id, a parameter, another object's field, a keep-out, a layer), small
// boards and one of thousands of objects. After every step:
//   - online DRC, reading the undo journal from its own position, equals a full check by a fresh engine;
//   - online DRC without a journal (the engine compares the objects with what it last saw) equals it too;
//   - the pour session, reading the journal from its own position, equals WaffleDRCPours.verify():
//     the same findings in the same order;
//   - an edit of the board's objects makes neither of them check the whole board, unless a scope table
//     the test keeps itself answers all for that step, or a rule's scope cannot be read (a diagnostic).
// Run: node tests/checks/drc-scope-summary.cjs [--quick]   SEEDS=n adds seeds.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "net-ties", "parts", "nav-common", "spatial", "board-shape", "rooms", "stackup", "pcb-pours", "pcb-appearance", "query-exchange", "altium-rules", "pcb-draw",
  "component-classes", "net-intent", "signals", "rules", "length-tuning", "design-query-record", "design-query-parser", "design-query-geometry", "design-query-context", "design-query-index",
  "design-query", "viastack", "polygon-pour", "connectivity", "drc", "drc-pours", "drc-findings", "checks", "drc-view", "drc-certs", "undo-store", "geometry", "land-contours", "edit-summary"]) require(appFile(m + ".js"));
require("../support/drc-geometry.cjs");
require("../pcb/dense-board.js");
const A = Waffle, R = WaffleRules, K = R.kit, V = WaffleDRCView, U = WaffleUndoStore, J = WaffleJournal, PP = WafflePolygonPour, DP = WaffleDRCPours, E = WaffleEditSummary, Q = WaffleDesignQuery;
const quick = process.argv.includes("--quick");
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
const rec = source => ({languageVersion: 1, source});
const key = v => JSON.stringify(Object.keys(v).sort().map(k => [k, v[k]]));
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const NETS = Array.from({length: 12}, (_, k) => "N" + k), LAYERS = ["Top", "Bottom"];
const templates = R.create().list;
const rule = (type, id, source, extra) => ({...templates.find(x => x.type === type), id, name: id, priority: 1, scope: rec(source), ...extra});
const clear = (id, source, gap, other = "object") => rule("clearance", id, source, {scope2: rec(other), gap});

// ------------------------------------------------------------------ rules, by kind of scope
const LISTS = {
  sets: () => [
    clear("power", 'object in class "Power"', .3, 'object where net.name = "N3"'),
    clear("keepouts", "keepout", .4),
    clear("not-power-top", 'object where not in class "Power" and on layer "Top"', .26, 'via in class "Fast"'),
    clear("pair", 'object in pair "DP"', .24, 'pad where component.designator = "R2"'),
    clear("supplies", 'object in component class "Supplies"', .33),
    rule("polygonConnect", "loads", 'object where (in component class "Loads" or component.designator = "R5")'),
    rule("width", "fast-thin", 'track in class "Fast" and width < 0.24 mm', {min: .21, preferred: .24, max: null}),
    rule("width", "long-tracks", "track where length > 3 mm", {min: .16, preferred: .2, max: null}),
    // (A pair whose net joins the class is held to a shorter uncoupled length: its tracks are not edited.)
    rule("diffPairsRouting", "pair-power", 'object in class "Power"', {maxUncoupled: 2})],
  // (The mask openings near the anchor are wider: an object's extent follows the anchor.)
  near: () => [clear("near", "object near origin of R1 within 6 mm", .5), clear("power", 'object in class "Power"', .3), rule("solderMask", "mask-near", "object near origin of R1 within 6 mm", {expansion: 1.5})],
  bound: (doc) => {
    const source = "object near origin of R1 within 6 mm", at = source.indexOf("R1");
    return [{...clear("near", source, .5), scope: {...rec(source), bindings: [{id: "anchor", name: "R1", span: [at, at + 2], target: {scope: "item", docId: doc.id, itemId: doc.items[0].id}}]}}];
  },
  room: () => [clear("room", 'object in room "A"', .35), rule("width", "fast-thin", 'track in class "Fast"', {min: .21, preferred: .24, max: null})],
  values: (doc, project) => {
    const bound = Q.bind("track where width < project.MinTrace", Q.context(project, doc));
    assert.ok(bound.ok, JSON.stringify(bound.diagnostics));
    return [rule("width", "below-min", bound.record.source, {scope: bound.record, min: .22, preferred: .24, max: null}),
      rule("polygonConnect", "small-parts", "part where value < 1 kΩ"), clear("supplies", 'object in component class "Supplies"', .33)];
  }};
LISTS.every = (doc, project) => { const seen = new Set(); return ["sets", "near", "room", "values"].flatMap(k => LISTS[k](doc, project)).filter(x => !seen.has(x.id) && seen.add(x.id)); };

// ------------------------------------------------------------------ boards
// A small board: parts, tracks, vias, keep-outs, two pours (one with a clearance below the rules).
function small(r, kind) {
  const doc = A.sheet("pcb", "Board"), project = A.project("Scopes"), defs = new Map(WaffleParts.catalogue.map(p => [p.id, structuredCloneish(p)]));
  let uid = 0;
  const id = p => p + (++uid);
  doc.outline = rect(0, 0, 60, 40); doc.items = [];
  const make = {
    part: () => ({id: id("p"), kind: "part", def: "std-r", ref: "R" + uid, value: pick(r, ["100", "2.2k", "47k"]), x: 3 + r() * 54, y: 3 + r() * 34, angle: 0, layer: "Top", pinNets: {"1": pick(r, NETS), "2": pick(r, NETS)}}),
    track: () => { const x = 2 + r() * 52, y = 2 + r() * 35; return {id: id("t"), kind: "track", net: pick(r, NETS), layer: pick(r, LAYERS), width: pick(r, [.15, .2, .3]), points: [[x, y], [x + 1 + r() * 4, y + r() * 2]], ...(r() < .06 && {keepout: true})}; },
    via: () => ({id: id("v"), kind: "via", net: pick(r, NETS), layer: "Multi", x: 2 + r() * 56, y: 2 + r() * 36, diameter: .6, drill: .3})};
  for (let k = 0; k < 20; k++) doc.items.push(make.part());
  for (let k = 0; k < 60; k++) doc.items.push(make.track());
  for (let k = 0; k < 26; k++) doc.items.push(make.via());
  doc.items.push({...PP.make(rect(1, 1, 59, 39), {net: "N0", layer: "Top", pourIndex: 0}), id: "fill-top"});
  // (Half the board: an anchor that crosses its edge moves the pour itself in or out of a distance scope.)
  doc.items.push({...PP.make(rect(1, 1, 29, 39), {net: "N1", layer: "Bottom", pourIndex: 1, clearance: .1}), id: "fill-bottom"});
  return finish({doc, project, defs, make}, kind);
}
// A board of thousands of objects (tests/pcb/dense-board.js).
let doc_objects = 0;
function large(r, kind, n) {
  const {d: doc, defs} = makeWaffleBenchmarkBoard(n), project = A.project("Dense");
  doc_objects = doc.items.length;
  let k = 0, uid = 0;
  for (const i of doc.items) { if (i.kind === "part") { i.pinNets = {"1": NETS[k % 12], "2": NETS[(k + 1) % 12]}; i.layer = "Top"; } else i.net = NETS[k % 12]; k++; }
  const w = doc.outline[1][0], h = doc.outline[2][1];
  doc.items.push({...PP.make(rect(1, 1, w - 1, h - 1), {net: "N0", layer: "Top", pourIndex: 0}), id: "fill-top"});
  doc.items.push({...PP.make(rect(1, 1, w / 2, h / 2), {net: "N1", layer: "Bottom", pourIndex: 1, clearance: .1}), id: "fill-bottom"});
  const id = p => p + "x" + (++uid);
  const make = {
    part: () => ({id: id("p"), kind: "part", def: "std-r", ref: "RX" + uid, value: "100", x: 3 + r() * (w - 6), y: 3 + r() * (h - 6), angle: 0, layer: "Top", pinNets: {"1": pick(r, NETS), "2": pick(r, NETS)}}),
    track: () => { const x = 2 + r() * (w - 8), y = 2 + r() * (h - 5); return {id: id("t"), kind: "track", net: pick(r, NETS), layer: pick(r, LAYERS), width: pick(r, [.15, .2, .3]), points: [[x, y], [x + 1 + r() * 4, y + r() * 2]]}; },
    via: () => ({id: id("v"), kind: "via", net: pick(r, NETS), layer: "Multi", x: 2 + r() * (w - 4), y: 2 + r() * (h - 4), diameter: .6, drill: .3})};
  // The first part is the anchor, as on the small board; the classes name parts that exist.
  const parts = doc.items.filter(i => i.kind === "part");
  doc.items.splice(doc.items.indexOf(parts[0]), 1); doc.items.unshift(parts[0]);
  parts[0].ref = "R1"; parts[1].ref = "R2"; parts[2].ref = "R3"; parts[3].ref = "R5"; parts[4].ref = "R7";
  return finish({doc, project, defs, make}, kind);
}
// (The library is edited in a test: each board has its own copy of the definitions.)
function structuredCloneish(v) { return JSON.parse(JSON.stringify(v)); }
// The default rules. Differential Pairs Routing measures a whole pair (its uncoupled length): a track
// joining or leaving the pair's nets anywhere on the board changes it.
const base = templates.map(x => x.type === "clearance" ? {...x, gap: .2, priority: 9} : x);
function finish(S, kind) {
  const {doc, project, defs} = S;
  doc.componentClasses = {Supplies: ["R1", "R2", "R3"], Loads: ["R7", "R8"]};
  const w = doc.outline[1][0], h = doc.outline[2][1];
  doc.rooms = [{id: "room-a", name: "A", points: rect(0, 0, w / 2, h / 2), layer: "Top"}];
  project.documents = [doc]; project.library = [...defs.values()];
  project.parameters = {MinTrace: {id: "p-min", unit: "mm", value: "0.18"}};
  WaffleSignals.attach(project);
  R.store(doc, project, {...R.create(), netClasses: {Power: ["N0", "N1", "N2", "N20"], Fast: ["N5", "N6", "N7", "N21"]}, diffPairs: [{name: "DP", positive: "N9", negative: "N10"}],
    list: [...base, ...LISTS[kind](doc, project)]});
  PP.apply(doc, defs, {project, reuse: false});
  S.kind = kind;
  return S;
}

// An AC-coupled pair (tests/core/signals.cjs): each leg of the signal spans its series capacitor, the
// tag follows the span, and the tag is a net class. Moving a capacitor's pin to another net changes
// which nets the class holds, while the tracks on those nets, and the pour they run through, are untouched.
function lane() {
  const doc = A.sheet("pcb", "Lane"), project = A.project("Lane"), defs = new Map(WaffleParts.catalogue.map(p => [p.id, structuredCloneish(p)]));
  const nets = ["TX_P", "TX_N", "TX_P_C", "TX_N_C", "GND", "3V3", "ALT"];
  const part = (ref, x, y, pinNets) => ({id: "p-" + ref, kind: "part", ref, def: "std-r", x, y, angle: 0, layer: "Top", pinNets});
  doc.outline = rect(0, 0, 40, 30);
  doc.items = [part("C1", 6, 26, {1: "TX_P", 2: "TX_P_C"}), part("C2", 14, 26, {1: "TX_N", 2: "TX_N_C"}), part("J1", 22, 26, {1: "TX_P_C", 2: "TX_N_C"}), part("U1", 30, 26, {1: "TX_P", 2: "TX_N"}),
    // Two tracks a net: the second runs 0.25 mm from the next net's first, which only the class's rule forbids.
    ...nets.flatMap((net, k) => [0, 1].map(n => ({id: "t-" + net + n, kind: "track", net, layer: "Top", width: .2, points: [[3 + n * 6, 3 + (k + n) % 7 * 3 + n * .45], [3 + n * 6 + 24, 3 + (k + n) % 7 * 3 + n * .45]]}))),
    {...PP.make(rect(1, 1, 39, 23), {net: "GND", layer: "Top", pourIndex: 0, clearance: .1}), id: "fill-top"}];
  project.documents = [doc]; project.library = [...defs.values()];
  project.signals = {version: 1, signals: [{id: "s-1", name: "PCIE_TX0", kind: "diff", tags: ["PCIe"], legs: [{polarity: 1, nets: ["TX_P"]}, {polarity: -1, nets: ["TX_N"]}]}], tags: [], nets: {}};
  WaffleSignals.attach(project);
  R.store(doc, project, {...R.create(), list: [...base, clear("tagged", 'object in class "PCIe"', .3), rule("diffPairsRouting", "tagged-pair", 'object in class "PCIe"', {maxUncoupled: 2})]});
  PP.apply(doc, defs, {project, reuse: false});
  const S = {doc, project, defs, kind: "lane"};
  S.custom = r => [
    ["capacitor pin", () => { const cap = pick(r, doc.items.filter(i => /^C/.test(i.ref || ""))); cap.pinNets = {...cap.pinNets, [pick(r, ["1", "2"])]: pick(r, nets)}; }, true],
    ["capacitor pin back", () => { const cap = pick(r, doc.items.filter(i => /^C/.test(i.ref || ""))), n = cap.ref === "C1" ? "P" : "N"; cap.pinNets = {1: "TX_" + n, 2: "TX_" + n + "_C"}; }, true],
    ["move track", () => { const t = pick(r, doc.items.filter(i => i.kind === "track")), dy = pick(r, [.05, -.05]); t.points = t.points.map(q => [q[0], q[1] + dy]); }, true]];
  return S;
}

// ------------------------------------------------------------------ changes, one at a time
// [name, apply() → false when it cannot be made, objects: whether it edits the board's objects only]
function operations(S, r, journal) {
  const {doc, project, defs, make} = S;
  const kinds = k => doc.items.filter(i => i.kind === k);
  const rules = () => R.stored(doc, project);
  // (The classes and pairs are kept in the project's signal model: they are handed back with every change.)
  const classes = () => R.netClasses(doc, project), pairs = () => R.diffPairs(doc, project);
  const store = change => { R.store(doc, project, {...rules(), netClasses: classes(), diffPairs: pairs(), ...change}); };
  const list = fn => store({list: fn(rules().list.slice())});
  const scoped = () => rules().list.filter(x => x.scope && !K.allScope(x.scope));
  const w = doc.outline[1][0], h = doc.outline[2][1];
  const O = (name, apply, objects = true) => [name, apply, objects];
  return [
    O("move part", () => { const p = pick(r, kinds("part")); p.x = 3 + r() * (w - 6); p.y = 3 + r() * (h - 6); }),
    O("nudge part", () => { const p = pick(r, kinds("part")); p.x += (r() - .5); p.y += (r() - .5); }),
    O("move anchor", () => { const p = doc.items[0]; if (p.kind !== "part") return false; p.x = 3 + r() * (w - 6); p.y = 3 + r() * (h - 6); }),
    O("rename anchor", () => { const p = doc.items[0]; if (p.kind !== "part") return false; p.ref = p.ref === "R1" ? "RX1" : kinds("part").some(x => x.ref === "R1") ? p.ref : "R1"; }),
    // (An anchor found by name is missing while no part bears the name: the rule then has a diagnostic.)
    O("name anchor", () => { const p = doc.items[0]; if (p.kind !== "part" || kinds("part").some(x => x.ref === "R1")) return false; p.ref = "R1"; }),
    O("name anchor", () => { const p = doc.items[0]; if (p.kind !== "part" || kinds("part").some(x => x.ref === "R1")) return false; p.ref = "R1"; }),
    O("rename part", () => { const p = pick(r, kinds("part").slice(1)), taken = new Set(kinds("part").map(x => x.ref)), free = ["R2", "R3", "R5", "R7", "R8", "R90", "R91"].filter(x => !taken.has(x)); if (!free.length) return false; p.ref = pick(r, free); }),
    O("part pin net", () => { const p = pick(r, kinds("part")); p.pinNets = {...p.pinNets, [pick(r, ["1", "2"])]: pick(r, NETS)}; }),
    O("part value", () => { const p = pick(r, kinds("part")); p.value = pick(r, ["100", "2.2k", "47k", "1M"]); }),
    // N20 and N21 are in a class from the start, but on no object until an edit puts one there.
    O("track net", () => { const t = pick(r, kinds("track")); t.net = pick(r, [...NETS, "N20", "N21"]); }),
    O("track width", () => { const t = pick(r, kinds("track")); t.width = pick(r, [.1, .2, .24, .3]); }),
    O("track layer", () => { const t = pick(r, kinds("track")); t.layer = pick(r, LAYERS); }),
    O("track keepout", () => { const t = pick(r, kinds("track")); if (t.keepout) delete t.keepout; else t.keepout = true; }),
    O("move track", () => { const t = pick(r, kinds("track")), dx = (r() - .5) * 12, dy = (r() - .5) * 8; t.points = t.points.map(q => [q[0] + dx, q[1] + dy]); }),
    O("move via", () => { const v = pick(r, kinds("via")); v.x = 2 + r() * (w - 4); v.y = 2 + r() * (h - 4); }),
    O("via net", () => { const v = pick(r, kinds("via")); v.net = pick(r, NETS); }),
    O("two edits", () => { const t = pick(r, kinds("track")), v = pick(r, kinds("via")); t.net = pick(r, NETS); v.x += .4; }),
    O("many", () => { for (let k = 0; k < 10; k++) { pick(r, kinds("track")).net = pick(r, NETS); pick(r, kinds("via")).x += .2; } }),
    O("add track", () => { doc.items.push(make.track()); }),
    O("add via", () => { doc.items.push(make.via()); }),
    O("add part", () => { doc.items.push(make.part()); }),
    O("insert via", () => { doc.items.splice(1 + Math.floor(r() * (doc.items.length - 1)), 0, make.via()); }),
    O("remove track", () => { const t = pick(r, kinds("track")); doc.items.splice(doc.items.indexOf(t), 1); }),
    O("remove via", () => { const v = pick(r, kinds("via")); if (kinds("via").length < 8) return false; doc.items.splice(doc.items.indexOf(v), 1); }),
    O("remove part", () => { const p = pick(r, kinds("part").slice(1)); if (kinds("part").length < 8) return false; doc.items.splice(doc.items.indexOf(p), 1); }),
    O("pour clearance", () => { const p = doc.items.find(i => i.id === "fill-bottom"); p.clearance = pick(r, [.1, .15, .12].filter(x => x !== p.clearance)); }),
    O("net class", () => { const name = pick(r, ["Power", "Fast"]), net = pick(r, NETS), now = classes()[name] || []; store({netClasses: {...classes(), [name]: now.includes(net) ? now.filter(n => n !== net) : [...now, net]}}); }, false),
    O("component class", () => { const name = pick(r, ["Supplies", "Loads"]), ref = pick(r, kinds("part")).ref, now = doc.componentClasses[name]; doc.componentClasses = {...doc.componentClasses, [name]: now.includes(ref) ? now.filter(n => n !== ref) : [...now, ref]}; }, false),
    O("differential pair", () => { store({diffPairs: [{name: "DP", positive: pick(r, NETS.slice(0, 6)), negative: pick(r, NETS.slice(6))}]}); }, false),
    O("room", () => { const x = r() * w / 2; doc.rooms = [{...doc.rooms[0], points: rect(x, 0, x + w / 2, h / 2)}]; }, false),
    O("parameter", () => { project.parameters = {...project.parameters, MinTrace: {...project.parameters.MinTrace, value: pick(r, ["0.12", "0.18", "0.22", "0.28"])}}; }, false),
    O("scoped rule value", () => { const x = pick(r, scoped()); if (!x) return false; list(l => l.map(y => y.id === x.id ? {...y, ...(y.type === "width" ? {min: pick(r, [.12, .16, .2])} : y.type === "clearance" ? {gap: pick(r, [.24, .3, .36])} : {comment: "c" + r()})} : y)); }, false),
    O("default rule value", () => { list(l => l.map(y => y.type === "clearance" && K.allScope(y.scope) ? {...y, gap: pick(r, [.15, .2, .22])} : y)); }, false),
    O("rule off and on", () => { const x = pick(r, scoped()); if (!x) return false; list(l => l.map(y => y.id === x.id ? {...y, enabled: y.enabled === false} : y)); }, false),
    O("rule order", () => { list(l => { const k = Math.floor(r() * (l.length - 1)); [l[k], l[k + 1]] = [l[k + 1], l[k]]; return l; }); }, false),
    O("add rule", () => { if (rules().list.length > templates.length + 12) return false; const net = pick(r, NETS); S.extra = (S.extra || 0) + 1; list(l => [...l, rule("width", "extra-" + S.extra, pick(r, ['object where net.name = "' + net + '"', 'track in class "Power"', "via"]), {min: .17, preferred: .2, max: null})]); }, false),
    O("remove rule", () => { const extra = rules().list.filter(x => x.id.startsWith("extra-")); if (!extra.length) return false; const x = pick(r, extra); list(l => l.filter(y => y.id !== x.id)); }, false),
    // A land of every part changes: the library, not the board.
    O("library", () => { const def = project.library.find(x => x.id === "std-r"), pads = def.footprint.pads; def.footprint = {...def.footprint, pads: pads.map(p => ({...p, w: Math.round(((p.w || .9) + pick(r, [.05, -.05])) * 100) / 100}))}; }, false),
    O("undo", () => journal.go(-1), null), O("redo", () => journal.go(1), null), O("undo", () => journal.go(-1), null)];
}

// ------------------------------------------------------------------ one run
const how = new Map();
function note(engine, name, mode, why) {
  const k = engine + " | " + name;
  let m = how.get(k); if (!m) how.set(k, m = {});
  const label = mode + (why ? " (" + why + ")" : "");
  m[label] = (m[label] || 0) + 1;
}
// limit: the findings each check keeps per rule (WaffleDRCOnline.create's), for every engine of the run.
// undone: every change is an edit of the board's objects and its undo, which no engine is asked between.
function run(label, S, {seed, steps, only, noJournal = true, limit, undone}) {
  const r = rng(seed * 7919 + 13), {doc, project, defs} = S;
  U.reset(); J.touch(project); J.sync(project);
  const history = [], future = [];
  const journal = {go(n) { if (!U.jump(history, future, U.mark(project), n)) return false; J.touch(project); J.sync(project); return true; }};
  let ops = (S.custom ? S.custom(r, journal) : operations(S, r, journal)).filter(([name]) => !only || only.includes(name));
  if (undone) ops = ops.filter(op => op[2] === true).map(([name, apply]) => [name + ", undone", () => {
    const before = U.mark(project);
    if (apply() === false) return false;
    U.checkpoint(history, future, before, name); J.record(project);
    return journal.go(-1);
  }, null]);
  const rulesNow = () => R.stored(doc, project) || R.defaults();
  // The engines, as drc-view.js drives them: online DRC and the pour session each read the journal
  // from their own position. A second engine is handed no journal at all.
  const online = () => limit ? WaffleDRCOnline.create({limit}) : V.online();
  const engine = online(), bare = noJournal ? online() : null, session = DP.session();
  const version = () => J.documentVersions(doc, project, true);
  const hint = from => { const ch = J.changed(doc, from, 8192), v = version(); return {from, to: ch.seq, ids: from == null ? null : ch.ids, items: from == null ? null : ch.items,
    outer: [v.floor, v.outer - (v.meanders || 0), v.project, v.parameters, v.library].join("/"), library: v.library, pours: v.pours, floor: v.floor, project, journal: J}; };
  // The test's own scope tables, stepped with what the journal says, as a holder would.
  const env = {defs, project}, types = engine.types(doc);
  const own = {online: K.membership(types, {boxes: true}), pours: K.membership(["clearance"], {boxes: true})};
  let cursor = null, unreadBefore = false, polygonsBefore = null, stats = {steps: 0, objects: 0, onlineFull: 0, pourFull: 0, named: 0, pourNamed: 0, stores: 0, found: {drc: 0, pours: 0}, pairs: 0, capped: 0};
  const drain = g => { for (;;) { const x = g.next(); if (x.done) return x.value; } };
  const refill = () => {
    const stale = PP.inspectCopper(doc, defs, {project}).stale.slice();
    if (!stale.length) return;
    PP.apply(doc, defs, {project, only: stale, derived: true});
    J.touch(project); J.sync(project);
  };
  const check = (step, name, objects) => {
    const rules = rulesNow(), where = label + " seed " + seed + " step " + step + " (" + name + ")";
    // What the scope tables say of this step.
    const compiled = R.compiled(doc, {rules, defs, project});
    const S0 = cursor && E.of(doc, cursor, env), changes = S0 && !S0.outside.any ? {ids: S0.ids, items: S0.items} : null;
    const says = {online: own.online.update(doc, compiled, changes), pours: own.pours.update(doc, compiled, changes)};
    cursor = S0?.cursor ?? E.cursor(doc, env);
    const edited = objects === true && !!changes && changes.ids.size > 0;
    const told = a => a.all ? "all (" + a.why + ")" : a.nets.size + a.components.size + a.ids.size + a.boxes.length ? "names objects" : "nothing";
    if (step) { note("scope table, online rules", name, told(says.online)); note("scope table, Clearance", name, told(says.pours)); }
    // Online DRC from the journal.
    const h = hint(engine.at()), res = engine.update(doc, defs, rules, h);
    const fullEngine = online(), full = fullEngine.update(doc, defs, rules, {...h, from: null, ids: null, items: null});
    full.engine = fullEngine;
    assert.equal(full.mode, "full");
    const want = full.violations.filter(x => x.type !== "short").map(key).sort(), have = res.violations.filter(x => x.type !== "short").map(key).sort();
    const differs = (a, b) => { const sa = new Set(a), sb = new Set(b); return "\n  missing " + (b.filter(x => !sa.has(x)).slice(0, 2).join("\n          ") || "-") + "\n  extra   " + (a.filter(x => !sb.has(x)).slice(0, 2).join("\n          ") || "-"); };
    if (want.join("\n") !== have.join("\n")) assert.fail(where + ", online " + res.mode + (res.why ? " " + res.why : "") + ": online DRC differs from a fresh engine's full check" + differs(have, want));
    note("online", name, res.mode, res.why);
    // The extent of every object, kept from pass to pass, equals the fresh engine's.
    const mine = engine.extents(), fresh = full.engine.extents();
    if (mine || fresh) {
      assert.equal(mine?.size, fresh?.size, where + ": the engine keeps as many extents as a fresh one");
      for (const [id, b] of fresh) assert.deepEqual(mine.get(id), b, where + ": the extent of " + id);
    }
    // A rule whose scope cannot be read (a diagnostic) makes the check incomplete, before or after the edit.
    const unread = compiled.diagnostics.length > 0 || full.complete === false, wasUnread = unreadBefore;
    unreadBefore = unread;
    if (edited && res.mode === "full") {
      stats.onlineFull++;
      assert.ok(res.why === "rule scope incomplete" && (unread || wasUnread) || says.online.all && res.why === "rule scopes: " + says.online.why,
        where + ": an edit of objects made online DRC check the whole board (" + res.why + ") and the scope table says " + JSON.stringify({all: says.online.all, why: says.online.why}));
    }
    const names = a => !a.all && a.nets.size + a.components.size + a.ids.size + a.boxes.length > 0;
    if (edited && res.mode !== "full" && names(says.online)) stats.named++;
    // Online DRC with no journal to read: the engine compares the board's objects with what it last saw
    // of them. (It is told the versions of everything else, as it cannot see the project's own fields.)
    if (bare) {
      const got = bare.update(doc, defs, rules, {project, outer: h.outer, library: h.library, pours: h.pours}).violations.filter(x => x.type !== "short").map(key).sort();
      if (want.join("\n") !== got.join("\n")) assert.fail(where + ": online DRC without a journal differs from a full check" + differs(got, want));
    }
    // The pour session from the journal, with the engine's objects (an even seed: as the board worker's) or its own.
    const it = WaffleDRCOnline.pourSteps(session, doc, defs, rules, project, version(), J, null, seed % 2 ? null : engine.board(doc, version().seq));
    let pr = it.next(); while (!pr.done) pr = it.next();
    const ref = DP.verify(doc, defs, rules, {project}), a = pr.value.violations.map(key), b = ref.violations.map(key);
    if (a.join("\n") !== b.join("\n")) assert.fail(where + ", pours " + pr.value.mode + ": pour clearance differs from a full check" + differs(a, b) +
      (a.length === b.length && a.every(x => b.includes(x)) ? "\n  (same violations, different order)" : ""));
    note("pours", name, pr.value.mode, pr.value.why);
    // A full run after an edit of objects: the scope table says all, a pour polygon was edited or is
    // named by a scope, the refill replaced copper in a way the session cannot follow, or a rule
    // came or went with a scope that cannot be read.
    const polygons = JSON.stringify(doc.items.filter(i => i.kind === "polygon"));
    if (edited && pr.value.mode === "full" && step > 1) {
      stats.pourFull++;
      const why = pr.value.why, ok = why === "rule scopes: " + says.pours.why && says.pours.all || why === "polygons changed" && polygons !== polygonsBefore ||
        why === "a rule scope names a pour" && !says.pours.all || why === "poured copper replaced" ||
        // A rule whose scope stops or starts being readable leaves or joins the rules, and with it their reach.
        why === "clearance reach changed" && (unread || wasUnread);
      assert.ok(ok, where + ": an edit of objects made the pour session check every region (" + why + ") and the scope table says " + JSON.stringify({all: says.pours.all, why: says.pours.why}));
    }
    polygonsBefore = polygons;
    if (edited && pr.value.mode === "incremental" && names(says.pours)) stats.pourNamed++;
    // The certificate store for Clearance, built as idle work builds it: later edits are answered from it.
    if (step % 2 === 0 && engine.wantsStore() && drain(engine.buildStore())) stats.stores++;
    stats.found = {drc: Math.max(stats.found.drc, want.length), pours: Math.max(stats.found.pours, b.length)};
    // How often the pair-wide finding was there to compare, and a rule held more findings than are kept.
    if (full.violations.some(v => v.what === "Uncoupled length")) stats.pairs++;
    if (limit) { const n = new Map(); for (const v of full.violations) n.set(v.ruleId, (n.get(v.ruleId) || 0) + 1); if ([...n.values()].some(x => x >= limit)) stats.capped++; }
    stats.steps++; if (edited) stats.objects++;
    return {res, pours: pr.value, says, edited};
  };
  check(0, "open");
  for (let s = 1; s <= steps; s++) {
    let op, guard = 0, before;
    for (;;) {
      op = pick(r, ops); before = U.mark(project);
      const done = op[1]();
      if (done !== false) break;
      if (++guard > 40) throw Error("no change could be made");
    }
    if (op[2] !== null) { U.checkpoint(history, future, before, op[0]); J.record(project); }
    refill();
    check(s, op[0], op[2]);
  }
  return stats;
}

// ------------------------------------------------------------------ tests
const more = (from, n = +(process.env.SEEDS || 0)) => Array.from({length: n}, (_, i) => from + i);
const steps = quick ? 25 : 60;
for (const [n, kind] of ["sets", "near", "bound", "room", "values", "every"].entries()) test("scopes by " + kind + ": incremental equals full after every random change", () => {
  let total = {steps: 0, objects: 0, onlineFull: 0, pourFull: 0, named: 0, pourNamed: 0, stores: 0, found: {drc: 0, pours: 0}};
  for (const seed of [1, 2, ...(quick ? [] : [3]), ...more(100)].map(x => x + 10 * n)) {
    const st = run(kind, small(rng(seed), kind), {seed, steps});
    for (const k of ["steps", "objects", "onlineFull", "pourFull", "named", "pourNamed", "stores"]) total[k] += st[k];
    total.found = {drc: Math.max(total.found.drc, st.found.drc), pours: Math.max(total.found.pours, st.found.pours)};
  }
  assert.ok(total.found.drc > 0 && total.found.pours > 0, "the board has findings to compare " + JSON.stringify(total.found));
  console.log("  " + JSON.stringify(total));
});

test("an edit undone before the engines read the board: a scope that measures from an anchor still holds", () => {
  for (const kind of ["near", "bound"]) for (const seed of [71, 72]) run(kind, small(rng(seed), kind), {seed, steps: quick ? 12 : 25, undone: true});
});

test("a board of thousands of objects with every kind of scope", () => {
  for (const seed of [5, ...more(300)]) {
    const only = ["move part", "nudge part", "move anchor", "rename part", "part pin net", "track net", "track width", "move track", "move via", "via net", "many", "add track", "add via",
      "insert via", "remove track", "remove via", "net class", "room", "scoped rule value", "undo", "redo"];
    const st = run("dense", large(rng(seed), "every", quick ? 36 : 48), {seed, steps: quick ? 12 : 30, only, noJournal: !quick});
    assert.ok(st.found.drc > 0 && st.objects > (quick ? 2 : 8) && doc_objects > 1000, JSON.stringify(st));
    console.log("  " + JSON.stringify(st));
  }
});

test("a pair's uncoupled length follows a track that joins or leaves its nets anywhere on the board", () => {
  let pairs = 0;
  for (const seed of [41, 42, ...more(500)]) {
    const only = ["track net", "move track", "track width", "track layer", "add track", "remove track", "differential pair", "net class", "undo", "redo"];
    const st = run("pairs", small(rng(seed), "sets"), {seed, steps: quick ? 20 : 50, only, noJournal: !quick});
    pairs += st.pairs;
  }
  assert.ok(pairs > 10, "the pair had an uncoupled length to compare: " + pairs);
});

test("a rule with more findings than a check keeps: incremental equals full", () => {
  let capped = 0;
  for (const [seed, limit] of [[51, 4], [52, 9], ...more(600).map(x => [x, 3 + x % 7])]) {
    const st = run("limit " + limit, small(rng(seed), "every"), {seed, steps: quick ? 20 : 50, limit, noJournal: !quick});
    capped += st.capped;
  }
  for (const seed of [53, ...more(700)]) {
    const only = ["move part", "move track", "track width", "move via", "add track", "remove track", "many", "track net", "undo", "redo"];
    const st = run("dense limit", large(rng(seed), "sets", 36), {seed, steps: quick ? 8 : 20, only, limit: 60, noJournal: false});
    capped += st.capped;
  }
  assert.ok(capped > 20, "a rule was at the limit: " + capped);
  // A rule that passes the limit with an edit, and drops back under it.
  {
    const doc = A.sheet("pcb", "Thin"), project = A.project("Thin"), defs = new Map();
    const track = (k, w) => ({id: "t" + k, kind: "track", net: "N" + k, layer: "Top", width: w, points: [[k * 3, 0], [k * 3, 2]]});
    doc.outline = rect(-2, -2, 40, 10); doc.items = [0, 1, 2, 3, 4, 5].map(k => track(k, k < 3 ? .1 : .3));
    project.documents = [doc]; project.library = [];
    WaffleSignals.attach(project);
    R.store(doc, project, {...R.create(), list: [...base.filter(x => x.type !== "width"), rule("width", "thin", "track", {min: .2, preferred: .25, max: null})]});
    U.reset(); J.touch(project); J.sync(project);
    const rules = R.stored(doc, project), engine = WaffleDRCOnline.create({limit: 3}), v = () => J.documentVersions(doc, project, true);
    const hint = from => { const ch = J.changed(doc, from, 8192); return {from, to: ch.seq, ids: from == null ? null : ch.ids, items: from == null ? null : ch.items,
      outer: [v().floor, v().outer, v().project, v().parameters, v().library].join("/"), library: v().library, pours: v().pours, floor: v().floor, project, journal: J}; };
    const widths = r => r.violations.filter(x => x.type === "width").map(x => x.id).sort().join(",");
    assert.equal(widths(engine.update(doc, defs, rules, hint(null))), "t0,t1,t2");
    for (const [k, w, want] of [[3, .1, "t0,t1,t2"], [0, .3, "t1,t2,t3"], [4, .1, "t1,t2,t3"], [1, .3, "t2,t3,t4"], [2, .3, "t3,t4"]]) {
      doc.items[k].width = w; J.touch(project); J.sync(project);
      const res = engine.update(doc, defs, rules, hint(engine.at())), full = WaffleDRCOnline.create({limit: 3}).update(doc, defs, rules, hint(null));
      assert.notEqual(res.mode, "full");
      assert.equal(widths(full), want);
      assert.equal(widths(res), want, "track " + k + " at " + w + " mm: as a full check keeps them");
    }
  }
  // Seeded from a batch check that kept fewer findings per rule than the engine does.
  for (const seed of [54, 55, 56, ...more(750)]) {
    const r = rng(seed), {doc, project, defs, make} = small(r, "every"), rules = R.stored(doc, project);
    U.reset(); J.touch(project); J.sync(project);
    const engine = WaffleDRCOnline.create({limit: 6}), v = () => J.documentVersions(doc, project, true);
    const batch = WaffleDRC.batch(doc, defs, rules, {project, limit: 3});
    assert.ok(batch.rules.some(x => x.count > 3), "a rule found more than the batch kept");
    const at = J.changed(doc, null).seq;
    engine.seed(doc, defs, rules, batch.violations, at, [v().floor, v().outer, v().project, v().parameters, v().library].join("/"), v().library, v().pours, project,
      {project, limit: 3, summary: batch.rules, journal: J}, undefined, v().floor);
    for (let k = 0; k < 4; k++) {
      const t = pick(r, doc.items.filter(i => i.kind === "track")); t.points = t.points.map(q => [q[0] + .3, q[1]]);
      if (k === 2) doc.items.push(make.track());
      J.touch(project); J.sync(project);
      const stale = PP.inspectCopper(doc, defs, {project}).stale.slice();
      if (stale.length) { PP.apply(doc, defs, {project, only: stale, derived: true}); J.touch(project); J.sync(project); }
      const ch = J.changed(doc, engine.at(), 8192), hint = {from: engine.at(), to: ch.seq, ids: ch.ids, items: ch.items, outer: [v().floor, v().outer, v().project, v().parameters, v().library].join("/"),
        library: v().library, pours: v().pours, floor: v().floor, project, journal: J};
      const res = engine.update(doc, defs, rules, hint), full = WaffleDRCOnline.create({limit: 6}).update(doc, defs, rules, {...hint, from: null, ids: null, items: null});
      assert.notEqual(res.mode, "full", "seed " + seed + " edit " + k);
      assert.deepEqual(res.violations.filter(x => x.type !== "short").map(key).sort(), full.violations.filter(x => x.type !== "short").map(key).sort(), "seed " + seed + " edit " + k + ": seeded, then incremental, equals full");
    }
  }
});

// Each kind of scope, one change at a time: what the engines re-check.
test("an edit that moves a scope's answer re-checks the objects the table names, not the board", () => {
  const scripted = (kind, only, expect) => {
    const S = small(rng(11), kind), seen = {online: {}, pours: {}};
    const before = new Map(how);
    how.clear();
    const st = run("scripted " + kind, S, {seed: 11, steps: quick ? 12 : 30, only, noJournal: false});
    for (const [k, m] of how) { const [engine] = k.split(" | "); if (seen[engine]) for (const [mode, n] of Object.entries(m)) seen[engine][mode.split(" ")[0]] = (seen[engine][mode.split(" ")[0]] || 0) + n; }
    for (const [k, m] of how) { const old = before.get(k) || {}; for (const [mode, n] of Object.entries(m)) old[mode] = (old[mode] || 0) + n; before.set(k, old); }
    how.clear(); for (const [k, m] of before) how.set(k, m);
    expect(st, seen);
  };
  // Moving a part with scopes that read parts: nothing a scope holds changes, so nothing else is re-checked.
  scripted("sets", ["move part", "nudge part", "move track", "move via"], (st, seen) => {
    assert.equal(st.onlineFull, 0, JSON.stringify(seen)); assert.equal(seen.online.full, 1, "only the first check is a full one: " + JSON.stringify(seen));
    assert.ok(seen.pours.incremental > st.steps - 6, "the pour session runs incrementally: " + JSON.stringify(seen));
  });
  // Moving the anchor of a distance scope: the objects within its old and new reach are named.
  scripted("bound", ["move anchor", "nudge part", "move track"], (st, seen) => {
    assert.equal(st.onlineFull, 0, JSON.stringify(seen)); assert.equal(seen.online.full, 1, JSON.stringify(seen));
    assert.ok(st.named > 0, "the anchor's moves named objects: " + JSON.stringify(st));
  });
  // Renaming parts in and out of a component class and a designator scope, and moving nets between objects.
  scripted("sets", ["rename part", "part pin net", "track net", "via net", "track layer", "track keepout"], (st, seen) => {
    assert.equal(st.onlineFull, 0, JSON.stringify(seen)); assert.equal(seen.online.full, 1, JSON.stringify(seen));
  });
  scripted("values", ["part value", "track width", "move part"], (st, seen) => {
    assert.equal(st.onlineFull, 0, JSON.stringify(seen)); assert.equal(seen.online.full, 1, JSON.stringify(seen));
  });
});

test("a signal rerouted by a part edit: the nets that joined or left a class are re-checked, their tracks and pour findings too", () => {
  for (const seed of [1, 2, ...more(400)]) {
    const st = run("lane", lane(), {seed, steps: quick ? 20 : 40, noJournal: false});
    assert.equal(st.onlineFull, 0, JSON.stringify(st));
    assert.ok(st.named > 1 && st.pourNamed > 1 && st.stores > 0 && st.found.pours > 0 && st.found.drc > 0, "part edits named nets for both checkers, with the certificate store built: " + JSON.stringify(st));
    console.log("  " + JSON.stringify(st));
  }
});

test("a net that joins a class by a part's edit has its pour findings, with no copper refilled and no track edited", () => {
  const {doc, project, defs} = lane(), rules = R.stored(doc, project), cap = doc.items.find(i => i.ref === "C1"), nets = cap.pinNets;
  for (const given of [true, false]) {
    const engine = V.online(), session = DP.session();
    cap.pinNets = {...nets, 2: "ALT"}; U.reset(); J.touch(project); J.sync(project);
    const check = () => {
      J.touch(project); J.sync(project);
      const v = J.documentVersions(doc, project, true), ch = J.changed(doc, engine.at(), 8192);
      engine.update(doc, defs, rules, {from: engine.at(), to: ch.seq, ids: ch.ids, items: ch.items, outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"), library: v.library, pours: v.pours, floor: v.floor, project, journal: J});
      const it = WaffleDRCOnline.pourSteps(session, doc, defs, rules, project, {...v, seq: ch.seq}, J, null, given ? engine.board(doc, ch.seq) : null);
      let x = it.next(); while (!x.done) x = it.next();
      assert.deepEqual(x.value.violations.map(key), DP.verify(doc, defs, rules, {project}).violations.map(key));
      return x.value;
    };
    check(); const before = check().violations.map(key);
    cap.pinNets = nets;
    const r = check();
    assert.equal(r.mode, "incremental");
    assert.notDeepEqual(r.violations.map(key), before);
    assert.ok(r.violations.some(v => v.otherId === "t-TX_P_C0" && v.ruleId === "tagged"), JSON.stringify(r.violations.map(v => [v.otherId, v.ruleId])));
  }
});

test("a reader the scope table's memory no longer reaches checks the whole board, and says why", () => {
  const S = small(rng(21), "bound"), {doc, project, defs} = S;
  U.reset(); J.touch(project); J.sync(project);
  const rules = R.stored(doc, project), version = () => J.documentVersions(doc, project, true);
  const hint = from => { const ch = J.changed(doc, from, 8192), v = version(); return {from, to: ch.seq, ids: from == null ? null : ch.ids, items: from == null ? null : ch.items,
    outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"), library: v.library, pours: v.pours, floor: v.floor, project, journal: J}; };
  const pours = session => { const it = WaffleDRCOnline.pourSteps(session, doc, defs, rules, project, version(), J); let x = it.next(); while (!x.done) x = it.next(); return x.value; };
  // Two readers of one journal: one follows every edit, the other comes back after forty.
  const steady = V.online(), late = V.online(), steadyPours = DP.session(), latePours = DP.session();
  for (const e of [steady, late]) assert.equal(e.update(doc, defs, rules, hint(e.at())).mode, "full");
  for (const s of [steadyPours, latePours]) { pours(s); pours(s); }
  const anchor = doc.items[0], via = doc.items.find(i => i.kind === "via");
  for (let k = 0; k < 40; k++) {
    if (k === 20) { anchor.x = 40; anchor.y = 30; } else via.x += .01;
    J.touch(project); J.sync(project);
    assert.equal(steady.update(doc, defs, rules, hint(steady.at())).mode, "incremental", "step " + k);
    assert.equal(pours(steadyPours).mode, k === 20 ? "full" : "incremental", "step " + k);
  }
  const res = late.update(doc, defs, rules, hint(late.at())), ran = pours(latePours);
  assert.deepEqual([res.mode, res.why], ["full", "rule scopes: history"]);
  assert.deepEqual([ran.mode, ran.why], ["full", "rule scopes: history"]);
  const want = V.online().update(doc, defs, rules, hint(null)).violations.map(key).sort();
  assert.deepEqual(res.violations.map(key).sort(), want);
  assert.deepEqual(steady.update(doc, defs, rules, hint(steady.at())).violations.map(key).sort(), want);
  assert.deepEqual(ran.violations.map(key), DP.verify(doc, defs, rules, {project}).violations.map(key));
});

test("an edit that leaves a scope without its measurement is reported by a whole-board pass", () => {
  // The Clearance scope compares a track's width with its Width rule; the only Width rule holds the Power class.
  const doc = A.sheet("pcb", "Measured"), project = A.project("Measured"), defs = new Map();
  const track = (id, net, y) => ({id, kind: "track", net, layer: "Top", width: .2, points: [[0, y], [8, y]]});
  doc.outline = rect(-2, -2, 12, 12); doc.items = [track("a", "N0", 0), track("b", "N1", .45), track("c", "N2", .9), track("d", "N0", 6)];
  project.documents = [doc]; project.library = [];
  WaffleSignals.attach(project);
  R.store(doc, project, {...R.create(), netClasses: {Power: ["N0", "N1", "N2"]}, list: [
    {...clear("thin", "track where width < rule(MinWidth)", .3), priority: 1},
    rule("width", "power", 'track in class "Power"', {min: .25, preferred: .3, max: null})]});
  U.reset(); J.touch(project); J.sync(project);
  const rules = R.stored(doc, project), engine = V.online();
  const hint = from => { const ch = J.changed(doc, from, 8192), v = J.documentVersions(doc, project, true); return {from, to: ch.seq, ids: from == null ? null : ch.ids, items: from == null ? null : ch.items,
    outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"), library: v.library, pours: v.pours, floor: v.floor, project, journal: J}; };
  const first = engine.update(doc, defs, rules, hint(engine.at()));
  assert.deepEqual([first.mode, first.complete], ["full", true], "every track has a Width rule to compare with");
  doc.items[3].points = [[0, 6.5], [8, 6.5]]; J.touch(project); J.sync(project);
  assert.equal(engine.update(doc, defs, rules, hint(engine.at())).mode, "incremental");
  // Two neighbours leave the class: no Width rule holds them any more, so the scope cannot be answered for the pair.
  doc.items[1].net = "N9"; doc.items[2].net = "N8"; J.touch(project); J.sync(project);
  const res = engine.update(doc, defs, rules, hint(engine.at())), fresh = V.online().update(doc, defs, rules, hint(null));
  assert.equal(fresh.complete, false);
  assert.deepEqual([res.mode, res.why, res.complete], ["full", "rule scope incomplete", false]);
  assert.deepEqual(res.violations.map(key).sort(), fresh.violations.map(key).sort());
});

test("a board first checked before its journal knew it: the journal takes over at the next edit", () => {
  const S = small(rng(31), "sets"), {doc, project, defs} = S, rules = R.stored(doc, project);
  U.reset();
  const engine = V.online(), fresh = () => V.online().update(doc, defs, rules, {project}).violations.filter(x => x.type !== "short").map(key).sort();
  const got = r => r.violations.filter(x => x.type !== "short").map(key).sort();
  // No project in the journal yet (the undo store records it at the first edit).
  const first = engine.update(doc, defs, rules, {from: null, to: 0, ids: null, items: null, outer: 0, project, journal: J});
  assert.equal(first.mode, "full");
  const via = doc.items.find(i => i.kind === "via"), part = doc.items.find(i => i.kind === "part" && i !== doc.items[0]);
  via.x += .3;
  J.touch(project); J.sync(project);
  const hint = from => { const ch = J.changed(doc, from, 8192), v = J.documentVersions(doc, project, true); return {from, to: ch.seq, ids: ch.ids, items: ch.items,
    outer: [v.floor, v.outer, v.project, v.parameters, v.library].join("/"), library: v.library, pours: v.pours, floor: v.floor, project, journal: J}; };
  // The journal has versions now, and no item list since the first check: the engine compares the board itself, once.
  let r = engine.update(doc, defs, rules, hint(0));
  assert.deepEqual([r.mode, r.tracked], ["incremental", false], "the first edit: " + r.why);
  assert.deepEqual(got(r), fresh());
  // From here on the journal says what changed, whatever the caller's own reading of it.
  part.x += .4; J.touch(project); J.sync(project);
  r = engine.update(doc, defs, rules, {...hint(engine.at()), ids: undefined, items: undefined});
  assert.deepEqual([r.mode, r.tracked, r.dirty], ["incremental", true, 1], "the second edit: " + r.why);
  assert.deepEqual(got(r), fresh());
});

test("the negative-plane summary and the board's order, kept from edit to edit, equal a fresh reading of the board", () => {
  const O = WaffleDRCOnline;
  for (const seed of [61, 62, ...more(800)]) {
    // (An even seed: a board of thousands of objects, whose journal indexes its list differently.)
    const r = rng(seed), S = seed % 2 ? small(r, "sets") : large(r, "sets", 36), {doc, project, defs, make} = S;
    doc.stackup = {version: 1, layers: WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]).layers};
    const planes = WaffleStackup.get(doc, defs).layers.filter(l => l.type === "Plane").map(l => l.key);
    assert.equal(planes.length, 2);
    // One plane is named after a net only one object carries at first.
    doc.layerNames = {...doc.layerNames, [planes[0]]: "N11"};
    for (const i of doc.items) { if (i.net === "N11") i.net = "N4"; if (i.pinNets) for (const k of Object.keys(i.pinNets)) if (i.pinNets[k] === "N11") i.pinNets[k] = "N4"; }
    doc.items.find(i => i.kind === "via").net = "N11";
    U.reset(); J.touch(project); J.sync(project);
    const env = {defs, project};
    let cursor = E.cursor(doc, env);
    const keeper = O.planeKeeper(doc, defs), order = WaffleSpatial.boardOrder(doc);
    const fill = layer => ({...PP.make(rect(5 + r() * 20, 5 + r() * 10, 35 + r() * 20, 25 + r() * 10), {net: pick(r, NETS), layer, pourIndex: 3}), id: "plane-fill-" + Math.floor(r() * 1e9)});
    const ops = [
      () => doc.items.push(fill(pick(r, planes))),
      () => { const f = doc.items.filter(i => i.id.startsWith("plane-fill")); if (!f.length) return false; pick(r, f).net = pick(r, [...NETS, ""]); },
      () => { const f = doc.items.filter(i => i.id.startsWith("plane-fill")); if (!f.length) return false; const x = pick(r, f); x.layer = x.layer === planes[0] ? planes[1] : planes[0]; },
      () => { const f = doc.items.filter(i => i.id.startsWith("plane-fill")); if (!f.length) return false; doc.items.splice(doc.items.indexOf(pick(r, f)), 1); },
      () => { const f = doc.items.filter(i => i.id.startsWith("plane-fill")); if (!f.length) return false; pick(r, f).shelved = r() < .5; },
      () => { doc.items.push({...make.track(), layer: pick(r, planes), fill: true, closed: true, points: rect(10, 10, 12 + r() * 4, 12)}); },
      () => { const v = pick(r, doc.items.filter(i => i.kind === "via")); v.net = v.net === "N11" ? "N4" : "N11"; },
      () => { const p = pick(r, doc.items.filter(i => i.kind === "part")); p.pinNets = {...p.pinNets, 1: pick(r, ["N11", "N4"])}; },
      () => { doc.items.push(make.via()); },
      () => { doc.items.splice(1 + Math.floor(r() * (doc.items.length - 1)), 0, make.track()); },
      () => { const t = pick(r, doc.items.filter(i => i.kind === "track")); doc.items.splice(doc.items.indexOf(t), 1); },
      () => { const t = pick(r, doc.items.filter(i => i.kind === "track")); t.width = pick(r, [.1, .2, .3]); }];
    const history = [], future = [];
    let reordered = 0, kept = 0;
    for (let step = 0; step < (quick ? 60 : 160); step++) {
      const before = U.mark(project), u = r();
      if (u < .12 && U.jump(history, future, U.mark(project), u < .06 ? -1 : 1)) { J.touch(project); J.sync(project); }
      else { let done; do done = pick(r, ops)(); while (done === false); U.checkpoint(history, future, before, "edit"); J.record(project); }
      // A refill now and then: the plane without a name takes the net of its poured regions.
      if (step % 3 === 0) { const stale = PP.inspectCopper(doc, defs, {project}).stale.slice(); if (stale.length) { PP.apply(doc, defs, {project, only: stale, derived: true}); J.touch(project); J.sync(project); } }
      const Sx = E.of(doc, cursor, env);
      assert.ok(Sx, "the journal reads the step");
      const ordered = J.orderedItemChanges(doc, cursor.seq, id => order.has(id));
      if (ordered) kept++; else reordered++;
      keeper.follow(Sx.objects, !Sx.outside || Sx.outside.pours); order.follow(Sx.objects, ordered);
      cursor = Sx.cursor;
      assert.equal(keeper.text(), O.planeState(doc, defs), "seed " + seed + " step " + step + ": the kept plane summary");
      const some = new Set(doc.items.filter(() => r() < .3).map(i => i.id));
      assert.deepEqual(order.pick(some), doc.items.filter(i => some.has(i.id)), "seed " + seed + " step " + step + ": objects in board order");
      assert.ok(order.pick(new Set(doc.items.map(i => i.id))).every((x, k) => x === doc.items[k]), "seed " + seed + " step " + step + ": the live objects");
    }
    assert.ok(kept > 10 && reordered > 0, JSON.stringify({kept, reordered}));
  }
});

console.log("how each change reached the engines:");
for (const [k, m] of [...how].sort()) console.log("  " + k.padEnd(30) + JSON.stringify(m));
console.log(passed + " scope summary tests passed");
