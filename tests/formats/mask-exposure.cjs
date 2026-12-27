"use strict";
// The electrical test outputs (IPC-D-356A, IPC-2581, ODB++) say of each hole what the plotted solder mask Gerbers
// show at its centre: also in an opening of another object, past a round corner, under an arc and where artwork closes the
// mask again. Run: node tests/formats/mask-exposure.cjs, or scripts/test-jsc.sh mask-exposure
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "connectivity", "pcb-pours", "pcb-appearance", "zip", "vectorize", "pcb-text-rich", "pcb-text", "stackup", "rigid-flex", "rules", "viastack", "board-shape", "polygon-pour",
  "bom", "netlist", "variants", "fab-outputs", "ipc356", "ipc2581", "shared/encoding-crypto/vendor/zipjs-deflate", "odb-eda", "odb", "panel"]) require(appFile(m + ".js"));
const {parseGerber, rasterize} = require("./gerber-compare.cjs");
const A = Waffle, date = new Date(Date.UTC(2026, 11, 27)), HEIGHT = 30, BOTH = {tent: {top: true, bottom: true}};

const EP = {id: "ep", name: "EP", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "EP", pads: [{number: "1", x: 0, y: 0, w: 2.75, h: 2.75, shape: "rect", drill: 0}], shapes: []}};
const via = (id, x, y, more = BOTH) => ({id, kind: "via", layer: "Multi", x, y, diameter: .6, drill: .3, net: id, ...more});
const part = (id, x, y, more) => ({id, kind: "part", def: "ep", ref: id, value: "", x, y, angle: 0, layer: "Top", pinNets: {}, ...more});
const pad = (id, x, y, more) => ({id, kind: "pad", layer: "Top", x, y, w: 2, h: 2, shape: "round", drill: 0, net: id, ...more});
function board(items) {
  const p = A.project("Mask exposure", []), d = p.documents.find(x => x.kind === "pcb");
  p.library.push(EP);
  d.outline = [[0, 0], [40, 0], [40, HEIGHT], [0, HEIGHT]]; d.items = items;
  return {p, d};
}
const codes = content => Object.fromEntries(content.split(/\r?\n/).filter(l => /^3[01]7/.test(l)).map(l => [l.slice(3, 17).trim(), l.slice(72, 74)]));
// Each output's answer for the holes, by net: [open on Top, open on Bottom].
function ipc356({p, d}) {
  return Object.fromEntries(Object.entries(codes(WaffleIPC356.build(p, d, {date}).content)).map(([net, code]) => [net, {S0: [true, true], S1: [false, true], S2: [true, false], S3: [false, false]}[code]]));
}
function ipc2581({p, d}) {
  return Object.fromEntries([...WaffleIPC2581.build(p, d, {date}).content.matchAll(/<PhyNet name="(\w+)"[^>]*>([\s\S]*?)<\/PhyNet>/g)]
    .map(([, net, points]) => [net, ["TOP", "BOTTOM"].map(layer => points.match(/<PhyNetPoint[^>]*>/g).find(tag => tag.includes(`layerRef="${layer}"`))?.includes('"EXPOSED"'))]));
}
function odb({p, d}) {
  const data = WaffleODBData, names = [], out = {}; let files;
  globalThis.WaffleODBData = {...data, electrical(...a) { const w = data.electrical(...a); return {...w, write(to, root) { files = to; return w.write(to, root); }}; }};
  try { WaffleODB.build(p, d.id, {date: date.toISOString()}); } finally { globalThis.WaffleODBData = data; }
  for (const line of files.get("steps/pcb/netlists/cadnet/netlist").split("\n")) {
    const f = line.split(" ");
    if (/^\$\d/.test(line)) names[f[0].slice(1)] = f[1];
    else if (/^\d+ /.test(line)) out[names[f[0]]] = {e: [true, true], s: [true, false], p: [false, true], c: [false, false]}[f[6]];
  }
  return out;
}
function gerber({p, d}) {
  const {files} = WaffleFabOutputs.build(p, d, {date}), films = ["GTS", "GBS"].map(end => parseGerber(files.find(f => f.name.endsWith("." + end)).content).shapes);
  return Object.fromEntries(d.items.filter(i => i.drill > 0).map(v => [v.net, films.map(shapes => rasterize(shapes, {x0: v.x - .001, y0: HEIGHT - v.y - .001, w: 1, h: 1, s: .002})[0] === 1)]));
}
function agree(b, film) {
  for (const read of [ipc356, ipc2581, odb]) {
    const said = read(b);
    assert.deepEqual(Object.fromEntries(Object.keys(film).map(net => [net, said[net]])), film, read.name);
  }
}

// A 2.75 mm pad with a covered via off its centre, one outside its opening, and the pad again on the bottom side.
{
  const items = [part("U1", 10, 10), via("IN", 9.39, 9.4), via("OUT", 13, 10), part("U2", 20, 10, {layer: "Bottom"}), via("BELOW", 20.61, 9.4)];
  const expected = {IN: [true, false], OUT: [false, false], BELOW: [false, true]};
  const redundant = {id: "own", kind: "graphic", layer: "Top mask", fill: true, closed: true, width: 0, points: [[9.24, 9.25], [9.54, 9.25], [9.54, 9.55], [9.24, 9.55]]};
  for (const b of [board(items), board([...items, redundant])]) {
    assert.deepEqual(gerber(b), expected, "the Gerbers");
    agree(b, expected);
  }
  assert.deepEqual(codes(WaffleIPC356.build(board(items).p, board(items).d, {date}).content), {IN: "S2", OUT: "S3", BELOW: "S1"});
  // Each board of a panel says the same.
  const b = board(items), panel = WafflePanel.create(b.p, {board: b.d.id, rows: 1, cols: 2}); b.p.documents.push(panel);
  assert.deepEqual(codes(WafflePanel.build(b.p, panel, {date, ipc356: true}).files.find(f => f.kind === "ipc356").content),
    {B1_IN: "S2", B1_OUT: "S3", B1_BELOW: "S1", B2_IN: "S2", B2_OUT: "S3", B2_BELOW: "S1"});
}

// Openings of every shape, each with a covered via inside it and one that only its bounds hold.
{
  const arc = {kind: "arc", c: [30, 20], r: 3, start: 0, end: 90, ccw: true}, at = angle => A.arcPoint(arc, angle);
  const b = board([
    pad("round", 5, 5), via("ROUND_IN", 5.5, 5.5), via("ROUND_CORNER", 5.95, 5.95),
    pad("oval", 12, 5, {w: 4, h: 2, angle: 30}), via("OVAL_IN", 13, 5.5), via("OVAL_CORNER", 13.3, 6.85),
    pad("custom", 20, 5, {w: 3, h: 3, shape: "custom", poly: [[-1.5, -1.5], [1.5, -1.5], [-1.5, 1.5]]}), via("CUSTOM_IN", 19.2, 4.2), via("CUSTOM_CORNER", 21, 6),
    part("U3", 30, 5, {angle: 45}), via("TURNED_IN", 31.6, 5), via("TURNED_CORNER", 31.3, 6.3),
    part("U4", 5, 15), {id: "shut", kind: "graphic", layer: "Top mask", polarity: "clear", fill: true, closed: true, width: 0, points: [[4, 14], [5, 14], [5, 16], [4, 16]]}, via("SHUT", 4.5, 15), via("BESIDE_SHUT", 5.5, 15),
    {id: "arc", kind: "graphic", layer: "Top mask", width: 1, arc, points: A.arcProjection(arc)}, via("ARC_IN", ...at(45)), via("ARC_END", at(0)[0], at(0)[1] + .3), via("ARC_OFF", ...at(135)),
    {id: "ring", kind: "graphic", layer: "Bottom mask", width: .5, closed: true, points: [[12, 14], [18, 14], [18, 20], [12, 20]]}, via("RING_LINE", 12.1, 17), via("RING_MIDDLE", 15, 17),
    via("OWN", 35, 25, {tent: {top: false, bottom: true}}),
    via("OWN_SHUT", 35, 20, {tent: {top: false, bottom: true}}), {id: "shut2", kind: "graphic", layer: "Top mask", polarity: "clear", fill: true, closed: true, width: 0, points: [[34, 19], [36, 19], [36, 21], [34, 21]]},
    pad("OFFSET", 25, 25, {layer: "Multi", drill: .8, stackMode: "custom", padStack: {Top: {w: 2, h: 2, shape: "round", x: 25.4, y: 25}, Bottom: {w: 2, h: 2, shape: "round", x: 24.6, y: 25}}})
  ]);
  const film = gerber(b), open = Object.keys(film).filter(net => film[net].some(Boolean)).sort();
  assert.deepEqual(open, ["ARC_END", "ARC_IN", "BESIDE_SHUT", "CUSTOM_IN", "OFFSET", "OVAL_IN", "OWN", "RING_LINE", "ROUND_IN", "TURNED_IN"], "the Gerbers");
  agree(b, film);
}

// A free-form pad whose centre is outside its own opening is open.
{
  const b = board([pad("L", 10, 10, {w: 4, h: 4, shape: "custom", poly: [[-2, -2], [-1, -2], [-1, 1], [2, 1], [2, 2], [-2, 2]]})]);
  assert.match(WaffleIPC356.build(b.p, b.d, {date}).content, /^327L .* S0 *$/m);
}

console.log("mask-exposure: every output agrees with the solder mask Gerbers");
