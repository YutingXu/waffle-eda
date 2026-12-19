"use strict";
// One property, every route: Properties (one and several), the List, Find and Replace and the edit_components
// command set the same thing on the same object, refuse the same things for the same reason, and leave a locked
// object alone. Then what fabrication sees of the edits that once made a wrong board.
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "sch-objects", "spatial", "pcb-pours", "pcb-appearance", "stackup", "viastack", "polygon-pour", "wire-edit", "rules", "pcb-edit", "pcb-list", "find-replace",
  "erc", "legacy-command-contract", "commands-headless", "zip", "fab-outputs"])
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, E = WafflePCBEdit, L = WafflePCBList, F = WaffleFindReplace, H = WaffleCommandsHeadless;

const base = A.project("Property edits", WaffleParts.catalogue), R = base.library.find(d => d.id === "std-r");
for (const d of base.documents) d.items = [];
base.documents.find(d => d.kind === "pcb").stackup = WaffleStackup.preset("4");
const square = [[42, 10], [45, 10], [45, 13], [42, 13]];
const ITEMS = {
  track: {kind: "track", points: [[0, 0], [5, 0]], width: .25, layer: "Top", net: "A"},
  via: {kind: "via", x: 16, y: 10, diameter: 1.6, drill: .6, layer: "Multi", net: "A"},
  stacked: {kind: "via", x: 16, y: 20, diameter: 1.6, drill: .6, layer: "Multi", net: "A", stackMode: "tmb", template: "t1", padStack: {Top: {diameter: 1.6}, Mid: {diameter: 1.2}, Bottom: {diameter: 1.6}}},
  pad: {kind: "pad", x: 25, y: 10, w: 1, h: 1.2, layer: "Top", net: "A", number: "1"},
  drilled: {kind: "pad", x: 29, y: 10, w: 1.6, h: 1.6, drill: .8, layer: "Multi", net: "A", number: "2"},
  pour: {kind: "polygon", points: square, layer: "Top", net: "A"},
  cutout: {kind: "polygon", points: square, layer: "Top", cutout: true},
  silk: {kind: "graphic", points: square, layer: "Silk", width: .15},
  copper: {kind: "graphic", points: square, layer: "Top", fill: true, width: 0, net: "A"},
  keepout: {kind: "graphic", points: square, layer: "Keepout", fill: true, width: 0},
  keepline: {kind: "graphic", points: [[1, 1], [4, 1]], layer: "Keepout", width: .2},
  text: {kind: "label", x: 36, y: 12, text: "REV A", size: 1, layer: "Silk"},
  part: {kind: "part", def: R.id, x: 10, y: 10, ref: "R1", value: "1k"},
  symbol: {kind: "part", def: R.id, x: 25.4, y: 25.4, ref: "R1", value: "1k", sheet: true},
  netlabel: {kind: "netlabel", x: 5.08, y: 5.08, text: "SDA", sheet: true}
};
// A clone of `name` (with a twin of its kind, and for a part a neighbour whose designator is taken) in its document.
function scene(name, locked) {
  const p = A.clone(base), {sheet, ...item} = ITEMS[name], d = p.documents.find(x => x.kind === (sheet ? "schematic" : "pcb"));
  const own = {...A.clone(item), id: "own", ...(locked ? {locked: true} : {})}, twin = {...A.clone(item), id: "twin"};
  if (item.kind === "part") { twin.ref = "R2"; twin.x += 15.24; }
  d.items.push(own, twin);
  return {p, d, own, twin, defs: new Map(p.library.map(x => [x.id, x]))};
}
const host = s => {
  const h = {said: "", doc: () => s.d, defs: () => s.defs, project: () => s.p, selection: () => [s.own.id], info: m => { h.said = m; }, inspect() {}, edit(fn) { fn(); return true; }};
  return h;
};
// Each route sets `row` on own and returns what the person or the script is told.
const ROUTES = {
  Properties(s, row) { const h = host(s); E.setField(h, [s.own], row.key, row.value); return h.said; },
  "Properties, several"(s, row) { const h = host(s); E.setField(h, [s.own, s.twin], row.key, row.value, row.values && {values: new Map([["own", row.value], ["twin", "R9"]])}); return h.said; },
  List(s, row) { const r = L.apply(s.d, s.defs, ["own"], row.list, row.typed ?? String(row.value), {unit: "mm"}); return r.errors[0] || E.resultText(r); },
  "Find and Replace"(s, row) {
    const o = {scope: "document", docId: s.d.id, query: String(s.own[row.key])};
    return E.resultText({notes: [], ...F.replace(s.p, F.search(s.p, o).filter(h => h.id === "own"), row.value, o)});
  },
  edit_components(s, row) {
    try { H.run(s.p, "edit_components", {document_id: s.d.id, changes: [{component_id: "own", ...row.mcp}]}); return ""; } catch (e) { return e.message; }
  }
};
const MCP = "edit_components", FIND = "Find and Replace", LIST = "List";
const COPPER = /only copper/i, NO_HOLE = /no hole/, FILLED = /filled shape has no line width/;
const tmb = (outer, mid) => ({Top: {diameter: outer}, Mid: {diameter: mid}, Bottom: {diameter: outer}});
// kind, property and value; list: the List's column (typed: the text); find: also by Find and Replace; mcp: the
// edit_components fields. becomes: what changes on the object (undefined removes), or refused: why nothing does.
const TABLE = [
  {on: "track", key: "width", value: .5, list: "width", becomes: {width: .5}},
  {on: "track", key: "layer", value: "Bottom", list: "layer", becomes: {layer: "Bottom"}},
  {on: "track", key: "layer", value: "Silk", list: "layer", refused: /copper layer/},
  {on: "track", key: "net", value: "Q", list: "net", becomes: {net: "Q"}},
  {on: "via", key: "diameter", value: 2, list: "size", becomes: {diameter: 2}},
  {on: "via", key: "diameter", value: .5, list: "size", refused: /exceed drill size/},
  {on: "via", key: "drill", value: 1, list: "drill", becomes: {drill: 1}},
  {on: "via", key: "drill", value: 1.6, list: "drill", refused: /smallest land/},
  {on: "via", key: "x", value: 30, list: "x", becomes: {x: 30}},
  {on: "stacked", key: "diameter", value: 2.4, list: "size", becomes: {diameter: 2.4, padStack: tmb(2.4, 1.2), template: undefined}},
  {on: "stacked", key: "diameter", value: 1, list: "size", becomes: {diameter: 1, padStack: tmb(1, 1), template: undefined}},
  {on: "stacked", key: "drill", value: 1.1, list: "drill", becomes: {drill: 1.1, template: undefined}},
  {on: "stacked", key: "drill", value: 1.3, list: "drill", refused: /smallest land/},
  {on: "pad", key: "drill", value: .5, list: "drill", becomes: {drill: .5, layer: "Multi"}},
  {on: "pad", key: "drill", value: 1.1, list: "drill", refused: /must fit inside the pad/},
  {on: "pad", key: "size", value: 2, list: "size", becomes: {w: 2, h: 2.4}},
  {on: "pad", key: "plated", value: false, refused: NO_HOLE},
  {on: "drilled", key: "plated", value: false, becomes: {plated: false}},
  {on: "drilled", key: "layer", value: "Top", list: "layer", becomes: {layer: "Top"}, told: /land on the other side is removed/},
  {on: "pour", key: "layer", value: "Bottom", list: "layer", becomes: {layer: "Bottom"}},
  {on: "pour", key: "net", value: "Q", list: "net", becomes: {net: "Q"}},
  {on: "cutout", key: "layer", value: "Multi", list: "layer", becomes: {layer: "Multi"}},
  {on: "cutout", key: "net", value: "Q", refused: COPPER},
  {on: "silk", key: "width", value: .3, list: "width", becomes: {width: .3}},
  {on: "silk", key: "net", value: "Q", refused: COPPER},
  {on: "copper", key: "layer", value: "Silk", list: "layer", becomes: {layer: "Silk", net: undefined}},
  {on: "copper", key: "width", value: .3, list: "width", refused: FILLED},
  {on: "keepout", key: "layer", value: "Top", list: "layer", becomes: {layer: "Top", keepout: true}},
  {on: "keepout", key: "layer", value: "Silk", list: "layer", refused: /copper layers only/},
  {on: "keepout", key: "width", value: .3, list: "width", refused: FILLED},
  {on: "keepline", key: "layer", value: "Bottom", list: "layer", becomes: {layer: "Bottom", keepout: true}},
  {on: "keepline", key: "width", value: .5, list: "width", becomes: {width: .5}},
  {on: "text", key: "size", value: 2, list: "size", becomes: {size: 2}},
  {on: "text", key: "y", value: 30, list: "y", becomes: {y: 30}},
  {on: "text", key: "text", value: "REV B", list: "name", find: true, becomes: {text: "REV B"}},
  {on: "part", key: "x", value: 30, list: "x", mcp: {x: 30}, becomes: {x: 30}},
  {on: "part", key: "angle", value: 45, list: "rotation", mcp: {angle: 45}, becomes: {angle: 45}},
  {on: "part", key: "mirror", value: true, mcp: {mirror: true}, refused: /not mirrored in place/},
  {on: "part", key: "value", value: "2k", list: "value", find: true, mcp: {value: "2k"}, becomes: {value: "2k"}},
  {on: "part", key: "ref", value: "R7", values: true, list: "name", find: true, mcp: {ref: "R7"}, becomes: {ref: "R7"}},
  {on: "symbol", key: "x", value: 50.8, list: "x", mcp: {x: 50.8}, becomes: {x: 50.8}},
  {on: "symbol", key: "angle", value: 90, list: "rotation", mcp: {angle: 90}, becomes: {angle: 90}},
  {on: "symbol", key: "mirror", value: true, list: "mirrored", typed: "Yes", mcp: {mirror: true}, becomes: {mirror: true}},
  {on: "symbol", key: "ref", value: "R2", list: "name", find: true, mcp: {ref: "R2"}, only: ["Properties", LIST, FIND, MCP], refused: /already in use/},
  {on: "netlabel", key: "text", value: "SCL", list: "schNet", find: true, becomes: {text: "SCL"}}
];
const failures = [];
let checks = 0;
const check = (what, fn) => { checks++; try { fn(); } catch (e) { failures.push(what + ": " + e.message.split("\n").filter(Boolean).slice(0, 6).join(" ")); } };
const offered = (row, route) => row.only ? row.only.includes(route) : route === LIST ? row.list : route === FIND ? row.find : route === MCP ? row.mcp : true;
for (const row of TABLE) for (const route of Object.keys(ROUTES)) {
  if (!offered(row, route)) continue;
  for (const locked of [false, true]) check([row.on, row.key + " = " + row.value, route, locked ? "locked" : "unlocked"].join(" · "), () => {
    const s = scene(row.on, locked), was = A.clone(s.own), said = ROUTES[route](s, row), is = s.d.items.find(i => i.id === "own");
    const want = {...was};
    if (!locked) for (const [k, v] of Object.entries(row.becomes || {})) if (v === undefined) delete want[k]; else want[k] = v;
    assert.deepEqual(is, want);
    if (locked) assert.match(said, /is locked/);
    else if (row.refused) assert.match(said, row.refused);
    else if (row.told) assert.match(said, row.told);
    else assert.equal(said, "");
  });
}
// Unlocking is the one edit a locked object takes.
for (const [name, set] of [["Properties", s => E.setField(host(s), [s.own], "locked", false)], [LIST, s => L.apply(s.d, s.defs, ["own"], "locked", "No")]])
  check("unlock · " + name, () => { const s = scene(name === LIST ? "symbol" : "via", true); set(s); assert.equal("locked" in s.own, false); });
// Several objects, one locked: the rest change, and the status says which did not.
check("several, one locked", () => {
  const s = scene("via", true), h = host(s);
  E.setField(h, [s.own, s.twin], "diameter", 2);
  assert.deepEqual([s.own.diameter, s.twin.diameter], [1.6, 2]); assert.match(h.said, /A via is locked/);
});
// Designators are judged together, so two parts can trade names, by the owner and by the command.
check("traded designators", () => {
  const s = scene("symbol"), t = scene("symbol");
  assert.deepEqual(E.applyField(s.d, s.p, ["own", "twin"], "ref", "", s.defs, {values: new Map([["own", "R2"], ["twin", "R1"]])}).skipped, []);
  H.run(t.p, MCP, {document_id: t.d.id, changes: [{component_id: "own", ref: "R2"}, {component_id: "twin", ref: "R1"}]});
  for (const x of [s, t]) assert.deepEqual([x.own.ref, x.twin.ref], ["R2", "R1"]);
});

// ------------------------------------------------------------------ what fabrication sees
const fab = (s, ext) => {
  const f = WaffleFabOutputs.build(s.p, s.d.id, {}).files.filter(x => x.name.endsWith(ext));
  assert.ok(f.length, "no " + ext);
  return f.map(x => typeof x.content === "string" ? x.content : new TextDecoder().decode(x.content)).join("\n");
};
const alone = name => { const s = scene(name); s.d.items = [s.own]; return s; };
const list = (s, column, text) => L.apply(s.d, s.defs, ["own"], column, text, {unit: "mm"});
const flashes = text => (text.match(/D03\*/g) || []).length;
check("a keep-out on one copper layer draws no copper", () => {
  for (const name of ["keepout", "keepline"]) {
    const s = alone(name); list(s, "layer", "Top");
    assert.doesNotMatch(fab(s, ".GTL"), /G36|D01\*|D03\*/, name);
  }
});
check("a stacked via's new size reaches the outer copper, and its drill stays inside every land", () => {
  const s = alone("stacked"); list(s, "size", "2.4");
  for (const layer of [".GTL", ".GBL"]) assert.match(fab(s, layer), /%ADD\d+C,2\.4\*%/, layer);
  assert.match(fab(s, ".G1"), /%ADD\d+C,1\.2\*%/);
  list(s, "drill", "1.3");
  assert.match(fab(s, ".TXT"), /^T\d+.*C0\.60*\b/m); assert.doesNotMatch(fab(s, ".TXT"), /C1\.3/);
});
check("a drilled pad on one layer keeps its hole and loses the other land", () => {
  const s = alone("drilled"), before = [".GTL", ".GBL"].map(x => flashes(fab(s, x))), holes = fab(s, ".TXT").match(/^X.*$/gm);
  const r = list(s, "layer", "Top");
  assert.deepEqual(r.notes, ["The land on the other side is removed; the hole stays"]);
  assert.deepEqual([...before, ...[".GTL", ".GBL"].map(x => flashes(fab(s, x)))], [1, 1, 1, 0]);
  assert.deepEqual(fab(s, ".TXT").match(/^X.*$/gm), holes);
});

for (const f of failures) console.error("FAIL " + f);
assert.equal(failures.length, 0, failures.length + " of " + checks + " checks failed");
console.log("PASS property-edits: " + checks + " checks, one result from every route, and what fabrication sees");
