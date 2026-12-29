"use strict";
// One property, every route: Properties (one and several), the List, Find and Replace and the edit_components
// command set the same thing on the same object, refuse the same things for the same reason, and leave alone
// what a lock holds. Then what fabrication sees of the edits that once made a wrong board.
const assert = require("node:assert/strict");
const WaffleCommandsHeadless = require("../support/command-host.cjs");
for (const m of ["model", "parts", "sch-objects", "spatial", "pcb-pours", "pcb-appearance", "stackup", "viastack", "polygon-pour", "pour-manager", "wire-edit", "auto-wire", "edit-selection", "sch-place", "rules", "pcb-edit", "pcb-list", "find-replace", "sch-fields",
  "erc", "legacy-command-contract", "proposal", "commit", "headless-keeper", "commands-headless", "zip", "fab-outputs"])
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, B = WaffleBoardEdit, E = WafflePCBEdit, L = WafflePCBList, F = WaffleFindReplace, H = WaffleCommandsHeadless;

const base = A.project("Property edits", WaffleParts.catalogue), R = base.library.find(d => d.id === "std-r");
for (const d of base.documents) d.items = [];
base.documents.find(d => d.kind === "pcb").stackup = WaffleStackup.preset("4");
const lands = (outer, shape = "rect", mid = 1.2, inner = "round") => ({Top: {w: outer, h: outer, shape}, Mid: {w: mid, h: mid, shape: inner}, Bottom: {w: outer, h: outer, shape}});
const square = [[42, 10], [45, 10], [45, 13], [42, 13]];
const ITEMS = {
  track: {kind: "track", points: [[0, 0], [5, 0]], width: .25, layer: "Top", net: "A"},
  via: {kind: "via", x: 16, y: 10, diameter: 1.6, drill: .6, layer: "Multi", net: "A"},
  stacked: {kind: "via", x: 16, y: 20, diameter: 1.6, drill: .6, layer: "Multi", net: "A", stackMode: "tmb", template: "t1", padStack: {Top: {diameter: 1.6}, Mid: {diameter: 1.2}, Bottom: {diameter: 1.6}}},
  pad: {kind: "pad", x: 25, y: 10, w: 1, h: 1.2, layer: "Top", net: "A", number: "1"},
  drilled: {kind: "pad", x: 29, y: 10, w: 1.6, h: 1.6, drill: .8, layer: "Multi", net: "A", number: "2"},
  "stacked pad": {kind: "pad", x: 29, y: 20, w: 2, h: 2, drill: .8, shape: "rect", layer: "Multi", net: "A", number: "3", stackMode: "tmb", padStack: {Top: {w: 2, h: 2, shape: "rect"}, Mid: {w: 1.2, h: 1.2, shape: "round"}, Bottom: {w: 2, h: 2, shape: "rect"}}},
  "outer pad": {kind: "pad", x: 29, y: 20, w: 2, h: 2, drill: .8, layer: "Multi", net: "A", number: "4", stackMode: "tmb", padStack: {Top: {w: 2, h: 2}, Mid: {w: 0, h: 0}, Bottom: {w: 2, h: 2}}},
  "wide inside": {kind: "pad", x: 29, y: 20, w: 1.2, h: 1.2, drill: .6, shape: "round", layer: "Multi", net: "A", number: "5", stackMode: "tmb", padStack: lands(1.2, "round", 2)},
  "no land": {kind: "pad", x: 29, y: 30, w: 0, h: 0, drill: 3, layer: "Multi", plated: false},
  hole: {kind: "pad", x: 29, y: 30, w: 3, h: 3, drill: 3, layer: "Multi", plated: false, holeOnly: true},
  "small pad": {kind: "pad", x: 29, y: 30, w: 1, h: 1, drill: 3, layer: "Multi", plated: false},
  "outer via": {kind: "via", x: 16, y: 20, diameter: 1.6, drill: .6, layer: "Multi", net: "A", stackMode: "tmb", padStack: {Top: {diameter: 1.6}, Mid: {diameter: 0}, Bottom: {diameter: 1.6}}},
  "back-drilled": {kind: "via", x: 16, y: 20, diameter: 1.6, drill: .6, layer: "Multi", net: "A", backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: .2, diameter: .8}},
  pour: {kind: "polygon", points: square, layer: "Top", net: "A"},
  cutout: {kind: "polygon", points: square, layer: "Top", cutout: true},
  silk: {kind: "graphic", points: square, layer: "Silk", width: .15},
  copper: {kind: "graphic", points: square, layer: "Top", fill: true, width: 0, net: "A"},
  keepout: {kind: "graphic", points: square, layer: "Keepout", fill: true, width: 0},
  keepline: {kind: "graphic", points: [[1, 1], [4, 1]], layer: "Keepout", width: .2},
  text: {kind: "label", x: 36, y: 12, text: "REV A", size: 1, layer: "Silk"},
  "keep-out text": {kind: "label", x: 36, y: 12, text: "REV A", size: 1, layer: "Keepout"},
  part: {kind: "part", def: R.id, x: 10, y: 10, ref: "R1", value: "1k"},
  symbol: {kind: "part", def: R.id, x: 25.4, y: 25.4, ref: "R1", value: "1k", refAt: [0, -2.54], valueAt: [0, 2.54], sheet: true},
  netlabel: {kind: "netlabel", x: 5.08, y: 5.08, text: "SDA", sheet: true}
};
// A clone of `name` (with a twin of its kind, and for a part a neighbour whose designator is taken) in its document.
function scene(name, locked) {
  const p = A.clone(base), {sheet, ...item} = ITEMS[name], d = p.documents.find(x => x.kind === (sheet ? "schematic" : "pcb"));
  const own = {...A.clone(item), id: "own", ...(locked ? {locked: true} : {})}, twin = {...A.clone(item), id: "twin"};
  if (item.kind === "part") { twin.ref = "R2"; twin.x += 15.24; twin.y += 15.24; }
  d.items.push(own, twin);
  return {p, d, own, twin, defs: new Map(p.library.map(x => [x.id, x]))};
}
const host = s => {
  const h = {said: "", doc: () => s.d, defs: () => s.defs, project: () => s.p, selection: () => [s.own.id], info: m => { h.said = m; }, inspect() {}, followDesignators: () => [], edit(fn) { fn(); return true; }};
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
  // Properties of a part's text on the sheet (sch-fields.js), and the Pours panel.
  "Part text"(s, row) {
    const h = host(s), fields = {};
    const ctx = {doc: h.doc, defs: h.defs, edit: fn => h.edit(fn), set: (part, key, v) => E.setField(h, [part], key, v), section: () => ({append() {}}), row() {}, field(_, label, value, update) { fields[label] = update; }};
    globalThis.WaffleNavCommon = {appendSwitchRow() {}}; globalThis.document = {createElement: () => ({})};
    WaffleSchFields.inspect(null, ctx, {id: "own", key: row.key}); fields.Text(row.value);
    delete globalThis.document;
    return h.said;
  },
  "Pours panel"(s, row) { try { WafflePourManager.setField(s.d, "own", row.key, row.value, undefined, s.defs); return ""; } catch (e) { return e.message; } },
  edit_components(s, row) {
    try { H.run(s.p, "edit_components", {document_id: s.d.id, changes: [{component_id: "own", ...row.mcp}]}); return ""; } catch (e) { return e.message; }
  }
};
const MCP = "edit_components", FIND = "Find and Replace", LIST = "List";
const PART_TEXT = "Part text", POURS = "Pours panel";
const COPPER = /only copper/i, NO_LAYER = /board has no layer/, NO_HOLE = /no hole/, FILLED = /filled shape has no line width/;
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
  // A land larger than the size shown (imported) is not cut by a larger size.
  {on: "wide inside", key: "size", value: 1.5, list: "size", becomes: {w: 1.5, h: 1.5, padStack: lands(1.5, "round", 2)}},
  {on: "wide inside", key: "size", value: 1, list: "size", becomes: {w: 1, h: 1, padStack: lands(1, "round", 1)}},
  {on: "stacked", key: "drill", value: 1.1, list: "drill", becomes: {drill: 1.1, template: undefined}},
  {on: "stacked", key: "drill", value: 1.3, list: "drill", refused: /smallest land/},
  {on: "pad", key: "drill", value: .5, list: "drill", becomes: {drill: .5, layer: "Multi"}},
  {on: "pad", key: "drill", value: 1.1, list: "drill", refused: /must fit inside the pad/},
  {on: "pad", key: "size", value: 2, list: "size", becomes: {w: 2, h: 2.4}},
  {on: "pad", key: "plated", value: false, refused: NO_HOLE},
  {on: "drilled", key: "plated", value: false, becomes: {plated: false}},
  {on: "drilled", key: "layer", value: "Top", list: "layer", becomes: {layer: "Top"}, told: /land on the other side is removed/},
  // A pad with a land per layer follows a new size and shape as a via does, and its hole fits every land.
  {on: "stacked pad", key: "size", value: 3, list: "size", becomes: {w: 3, h: 3, padStack: lands(3)}},
  {on: "stacked pad", key: "size", value: 1, list: "size", becomes: {w: 1, h: 1, padStack: lands(1, "rect", 1)}},
  {on: "stacked pad", key: "shape", value: "oval", becomes: {shape: "oval", padStack: lands(2, "oval")}},
  {on: "stacked pad", key: "drill", value: 1.1, list: "drill", becomes: {drill: 1.1}},
  {on: "stacked pad", key: "drill", value: 1.2, list: "drill", refused: /ring on every layer/},
  {on: "drilled", key: "drill", value: 1.6, list: "drill", refused: /ring on every layer/},
  {on: "outer pad", key: "drill", value: 1.5, list: "drill", becomes: {drill: 1.5}},
  {on: "outer pad", key: "size", value: 3, list: "size", becomes: {w: 3, h: 3, padStack: {Top: {w: 3, h: 3}, Mid: {w: 0, h: 0}, Bottom: {w: 3, h: 3}}}},
  {on: "outer via", key: "drill", value: 1.3, list: "drill", becomes: {drill: 1.3}},
  {on: "outer via", key: "diameter", value: 2, list: "size", becomes: {diameter: 2, padStack: tmb(2, 0)}},
  {on: "back-drilled", key: "drill", value: .8, list: "drill", refused: /smaller than the back-drill/},
  {on: "hole", key: "size", value: 3.2, list: "size", becomes: {w: 3.2, h: 3.2}},
  {on: "hole", key: "drill", value: 2.8, list: "drill", becomes: {drill: 2.8}},
  {on: "hole", key: "drill", value: 3.2, list: "drill", becomes: {drill: 3.2, w: 3.2, h: 3.2}},
  {on: "no land", key: "drill", value: 2.5, list: "drill", becomes: {drill: 2.5}},
  {on: "small pad", key: "w", value: 4, becomes: {w: 4}},
  {on: "small pad", key: "drill", value: 2, list: "drill", becomes: {drill: 2}},
  {on: "small pad", key: "h", value: .9, refused: /must fit inside the pad/},
  {on: "pour", key: "layer", value: "Bottom", list: "layer", pours: true, becomes: {layer: "Bottom"}},
  {on: "pour", key: "layer", value: "Silk", list: "layer", pours: true, refused: /copper layer/},
  {on: "pour", key: "layer", value: "Inner 9", list: "layer", pours: true, refused: NO_LAYER},
  {on: "pour", key: "net", value: "Q", list: "net", pours: true, becomes: {net: "Q"}},
  {on: "pour", key: "name", value: "Supply", pours: true, only: ["Properties", POURS], becomes: {name: "Supply"}},
  {on: "track", key: "layer", value: "Inner 9", list: "layer", refused: NO_LAYER},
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
  {on: "text", key: "layer", value: "Top", list: "layer", becomes: {layer: "Top"}},
  {on: "text", key: "layer", value: "Nope", list: "layer", refused: NO_LAYER},
  {on: "keep-out text", key: "layer", value: "Top", list: "layer", becomes: {layer: "Top"}},
  {on: "keep-out text", key: "layer", value: "Silk", list: "layer", becomes: {layer: "Silk"}},
  {on: "part", key: "x", value: 30, list: "x", mcp: {x: 30}, becomes: {x: 30}},
  {on: "part", key: "angle", value: 45, list: "rotation", mcp: {angle: 45}, becomes: {angle: 45}},
  {on: "part", key: "mirror", value: true, mcp: {mirror: true}, refused: /not mirrored in place/},
  {on: "part", key: "value", value: "2k", list: "value", find: true, mcp: {value: "2k"}, becomes: {value: "2k"}},
  {on: "part", key: "ref", value: "R7", values: true, list: "name", find: true, mcp: {ref: "R7"}, becomes: {ref: "R7"}},
  {on: "symbol", key: "x", value: 63.5, list: "x", mcp: {x: 63.5}, becomes: {x: 63.5}},
  {on: "symbol", key: "angle", value: 90, list: "rotation", mcp: {angle: 90}, becomes: {angle: 90}},
  {on: "symbol", key: "mirror", value: true, list: "mirrored", typed: "Yes", mcp: {mirror: true}, becomes: {mirror: true}},
  {on: "symbol", key: "ref", value: "R2", list: "name", find: true, mcp: {ref: "R2"}, only: ["Properties", LIST, FIND, MCP, PART_TEXT], refused: /already in use/},
  {on: "symbol", key: "value", value: "2k", list: "value", find: true, text: true, mcp: {value: "2k"}, becomes: {value: "2k"}},
  {on: "netlabel", key: "text", value: "SCL", list: "schNet", find: true, becomes: {text: "SCL"}}
];
const failures = [];
let checks = 0;
const check = (what, fn) => { checks++; try { fn(); } catch (e) { failures.push(what + ": " + e.message.split("\n").filter(Boolean).slice(0, 6).join(" ")); } };
const offered = (row, route) => row.only ? row.only.includes(route) : route === LIST ? row.list : route === FIND ? row.find : route === MCP ? row.mcp : route === PART_TEXT ? row.text : route === POURS ? row.pours : true;
for (const row of TABLE) for (const route of Object.keys(ROUTES)) {
  if (!offered(row, route)) continue;
  for (const locked of [false, true]) check([row.on, row.key + " = " + row.value, route, locked ? "locked" : "unlocked"].join(" · "), () => {
    const s = scene(row.on, locked), was = A.clone(s.own), said = ROUTES[route](s, row), is = s.d.items.find(i => i.id === "own");
    const want = {...was};
    const held = locked && A.locks.holds(row.key.split(".")[0]);
    if (!held) for (const [k, v] of Object.entries(row.becomes || {})) if (v === undefined) delete want[k]; else want[k] = v;
    assert.deepEqual(is, want);
    // (The twin beside a locked object takes the value, so that is counted. Where nothing changes, the reason is named.)
    if (held && route === "Properties, several" && row.becomes) { assert.match(said, row.told ? /^1 object changed \(1 locked kept\) · / : /^1 object changed \(1 locked kept\)$/); if (row.told) assert.match(said, row.told); }
    else if (held) assert.match(said, /is locked/);
    else if (row.refused) assert.match(said, row.refused);
    else if (row.told) assert.match(said, row.told);
    else assert.equal(said, "");
  });
}
// Unlocking is an edit a locked object always takes.
for (const [name, set] of [["Properties", s => E.setField(host(s), [s.own], "locked", false)], [LIST, s => L.apply(s.d, s.defs, ["own"], "locked", "No")]])
  check("unlock · " + name, () => { const s = scene(name === LIST ? "symbol" : "via", true); set(s); assert.equal("locked" in s.own, false); });
check("an unknown power-port style names the styles", () => {
  const s = scene("netlabel"); Object.assign(s.own, {kind: "power", style: "gnd"});
  assert.match(E.resultText(L.apply(s.d, s.defs, ["own"], "style", "foo")), /^Use one of: .*\bgnd\b/);
});
// Several objects, one locked: the rest change, and the status counts it. All locked: the reason.
check("several, one locked", () => {
  const s = scene("via", true), h = host(s);
  E.setField(h, [s.own, s.twin], "diameter", 2);
  assert.deepEqual([s.own.diameter, s.twin.diameter], [1.6, 2]); assert.equal(h.said, "1 object changed (1 locked kept)");
  s.twin.locked = true;
  assert.equal(E.setField(h, [s.own, s.twin], "diameter", 3), false);
  assert.deepEqual([s.own.diameter, s.twin.diameter, h.said], [1.6, 2, "2 objects are locked — unlock in Inspector"]);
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
check("a stacked pad's new size and shape reach the outer copper, and its hole stays inside every land", () => {
  const s = alone("stacked pad"); list(s, "size", "3");
  for (const layer of [".GTL", ".GBL"]) assert.match(fab(s, layer), /%ADD\d+R,3X3\*%/, layer);
  E.applyField(s.d, s.p, ["own"], "shape", "round", s.defs);
  for (const layer of [".GTL", ".GBL"]) assert.match(fab(s, layer), /%ADD\d+C,3\*%/, layer);
  list(s, "drill", "1.5");
  assert.match(fab(s, ".G1"), /%ADD\d+C,1\.2\*%/); assert.doesNotMatch(fab(s, ".TXT"), /C1\.5/);
});
check("text moved off the Keep-Out Layer is plotted", () => {
  for (const [layer, file] of [["Top", ".GTL"], ["Silk", ".GTO"]]) {
    const s = alone("keep-out text"); list(s, "layer", layer);
    assert.match(fab(s, file), /D01\*|G36/, layer);
  }
});
// The fields place a part as Rotate, Flip and a drag do: a dimension attached to it keeps hold of the same point.
check("a part's X, Rotation and Side go through the shared placement", () => {
  for (const [key, value, at] of [["x", 15, [17, 10]], ["angle", 90, [10, 12]], ["side", "Bottom", [8, 10]]]) {
    const s = alone("part"), touched = new Set();
    s.d.items.push({id: "dim", kind: "graphic", layer: "Mechanical", width: .1, points: [[12, 10], [30, 10]], dimension: {type: "aligned", offset: 2, refs: [{id: "own", local: [2, 0], at: [12, 10]}, null]}});
    E.applyField(s.d, s.p, ["own"], key, value, s.defs, {touched});
    assert.deepEqual(s.d.items.find(i => i.id === "dim").dimension.refs[0].at, at, key);
    assert.ok([...touched].some(i => i.id === "dim"), key + ": the undo step holds the dimension");
  }
});
// Side means the same as the Flip command, whichever way it is set: where every pad is and on which layer.
const lopsided = {...A.clone(R), id: "lopsided", name: "Lopsided", footprint: {name: "Lopsided", shapes: [], pads: [
  {number: "1", x: -1.5, y: .4, w: 1.4, h: .6, shape: "rect", layer: "Top"}, {number: "2", x: 1.1, y: -.7, w: .8, h: .8, shape: "round", layer: "Top"},
  {number: "3", x: .2, y: 1.3, w: .5, h: 1, shape: "rect", layer: "Bottom"}, {number: "4", x: 2.4, y: .9, w: 1.2, h: 1.2, drill: .6, shape: "round", layer: "Multi"}]}};
const placed = s => ["own", "twin"].map(id => {
  const i = s.d.items.find(x => x.id === id), T = A.boardTransform([0, 0], [i.x, i.y], i.angle || 0);
  return {side: i.layer || "Top", angle: i.angle || 0, at: [i.x, i.y], pads: A.placedFootprint(s.defs, i, s.d).pads.map(q => [q.number, q.layer, T.at([q.x, q.y])])};
});
const SIDE = {
  Properties: (s, side) => { for (const i of [s.own, s.twin]) E.setField(host(s), [i], "side", side); },
  "Properties, several": (s, side) => E.setField(host(s), [s.own, s.twin], "side", side),
  "layer of a component": (s, side) => E.applyField(s.d, s.p, ["own", "twin"], "layer", side, s.defs),
  edit_components: (s, side) => H.run(s.p, MCP, {document_id: s.d.id, changes: ["own", "twin"].map(id => ({component_id: id, layer: side}))})
};
for (const angle of [0, 90, 180, 270, 33.3]) for (const side of ["Bottom", "Top"]) for (const [route, set] of Object.entries(SIDE)) check(["side", side, "at " + angle, route].join(" · "), () => {
  const make = () => {
    const s = scene("part"); s.p.library.push(A.clone(lopsided)); s.defs.set("lopsided", s.p.library.at(-1));
    for (const i of [s.own, s.twin]) Object.assign(i, {def: "lopsided", angle});
    if (side === "Top") for (const id of ["own", "twin"]) B.flip(s.d, s.p, [id]);
    s.defs = new Map(s.p.library.map(x => [x.id, x])); return s;
  };
  const by = make(), flip = make(); set(by, side);
  for (const id of ["own", "twin"]) B.flip(flip.d, flip.p, [id]);
  for (const s of [by, flip]) s.defs = new Map(s.p.library.map(x => [x.id, x]));
  assert.deepEqual(placed(by), placed(flip));
  assert.equal(placed(by)[0].side, side);
});
check("a component goes on no other layer, and the List, which has no Side column, does not set one", () => {
  const s = alone("part"), was = A.clone(s.own);
  assert.equal(E.resultText(list(s, "layer", "Bottom")), E.NOT_HERE);
  assert.match(E.resultText(E.applyField(s.d, s.p, ["own"], "layer", "Inner 1", s.defs)), /Top or the Bottom side/);
  assert.deepEqual(s.own, was);
});
// Without a stored stack-up the board's layers are derived from all its objects: once per edit, not once per via.
check("the layers are read once for any number of vias", () => {
  const reads = (n, name, edit) => {
    const s = scene(name); delete s.d.stackup;
    const items = Array.from({length: n}, (_, k) => ({...A.clone(ITEMS[name]), id: "v" + k})); let count = 0;
    Object.defineProperty(s.d, "items", {get() { count++; return items; }});
    edit(s, items.map(i => i.id)); return count;
  };
  for (const [name, edit] of [["stacked", (s, ids) => E.applyField(s.d, s.p, ids, "diameter", 2, s.defs)], ["stacked", (s, ids) => E.applyField(s.d, s.p, ids, "drill", .7, s.defs)],
    ["stacked", (s, ids) => E.ruleCheck(s.d, s.p, ids, "drill", .7)], ["via", (s, ids) => E.ruleCheck(s.d, s.p, ids, "drill", .7)], ["track", (s, ids) => E.applyField(s.d, s.p, ids, "layer", "Bottom", s.defs)]])
    assert.equal(reads(60, name, edit), reads(3, name, edit), name);
});
check("a layer that only a component's chosen footprint draws on is one of the board's", () => {
  const s = alone("part"), part = s.d.items.find(i => i.id === "own"), def = s.defs.get(part.def);
  def.footprints = [{name: "Alternate", pads: A.clone(def.footprint.pads), shapes: [{type: "line", layer: "Courtyard notes", points: [[0, 0], [1, 0]], width: .1}]}];
  s.d.items.push({id: "text", kind: "label", text: "T", x: 2, y: 2, layer: "Top Overlay", size: 1});
  const set = () => E.applyField(s.d, s.p, ["text"], "layer", "Courtyard notes", s.defs).changed;
  assert.equal(set(), 0, "not while the default footprint is placed");
  part.footprintName = "Alternate";
  assert.equal(set(), 1);
});
check("another footprint takes the place of the body, the height and the pads of the old one", () => {
  for (const route of ["Properties", "Properties, several"]) {
    const s = scene("part"), def = s.defs.get(R.id), [pad] = def.footprint.pads;
    def.footprints = [{name: "Small", pads: [{...pad, w: pad.w / 2}], shapes: []}];
    Object.assign(s.own, {height: 7, bodies3d: [{type: "extruded", side: "Top", minZ: 0, maxZ: 7}], pinNets: {[pad.number]: "A", gone: "B"}});
    const was = A.clone(s.own), said = ROUTES[route](s, {key: "footprintName", value: "Small"});
    assert.deepEqual(s.own, {...A.clone(ITEMS.part), id: "own", footprintName: "Small", pinNets: {[pad.number]: "A"}}, route);
    assert.match(said, /Removed the 3D body or height that R1 had of its own/, route);
    ROUTES[route](s, {key: "footprintName", value: def.footprint.name});
    assert.equal(s.own.footprintName, undefined, "the default footprint needs no name");
    Object.assign(s.own, was);
    assert.equal(ROUTES[route](s, {key: "footprintName", value: def.footprint.name}), "");
    assert.deepEqual([s.own.height, s.own.bodies3d.length], [7, 1], "the footprint it has already");
  }
});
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
