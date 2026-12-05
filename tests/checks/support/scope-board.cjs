"use strict";
// A random board whose rules use each kind of scope, and the changes a test makes to it one at a
// time through the undo journal (rule-scope-membership.cjs, edit-summary.cjs).
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "parts", "board-shape", "rooms", "stackup", "query-exchange", "altium-rules", "component-classes", "spatial", "connectivity",
  "net-intent", "signals", "pcb-appearance", "rules", "length-tuning", "design-query-record", "design-query-parser", "design-query-geometry", "design-query-context", "design-query-index", "design-query", "undo-store"]) require(require("../../support/app-source-paths.cjs").appFile(m + ".js"));
const R = WaffleRules;
function rng(seed) { return () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (r, list) => list[Math.floor(r() * list.length)];
const rec = source => ({languageVersion: 1, source});
const TYPES = ["clearance", "polygonConnect", "width"], NETS = Array.from({length: 14}, (_, k) => "N" + k), LAYERS = ["Top", "Bottom", "Inner 1"];
const defs = new Map(WaffleParts.catalogue.map(p => [p.id, p])), templates = R.create().list;
const rule = (type, id, source, extra) => ({...templates.find(r => r.type === type), id, name: id, priority: 1, scope: rec(source), ...extra});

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

module.exports = {rng, pick, rec, TYPES, NETS, LAYERS, defs, templates, rule, narrow, board, operations};
