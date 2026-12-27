"use strict";
// A small board of two layer stacks, and the same board of one, for the suites of holes on a rigid-flex board. The caller
// loads the modules it needs first.
const A = Waffle, S = WaffleStackup;
const copy = v => JSON.parse(JSON.stringify(v)), rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const part = (id, pads) => ({id, name: id, prefix: "U", pins: pads.map((p, i) => ({number: p.number, name: p.number, x: 0, y: i * 2.54, side: "left"})), shapes: [], footprint: {name: id, pads, shapes: []}});
const pin = (number, x) => ({number, x, y: 0, w: 1.2, h: 1.2, drill: .6, shape: "circle"});
const LIBRARY = [part("PTH", [pin("1", 0)]), part("SIDE", [pin("1", 4)]), part("TWO", [pin("1", 0), pin("2", 6)]), part("CHIP", [{number: "1", x: 0, y: 0, w: .8, h: .8, shape: "rect"}])];
const via = (id, x, y, more = {}, net = id) => ({id, kind: "via", layer: "Multi", x, y, net, diameter: .6, drill: .3, ...more});
const pad = (id, x, y, more = {}, net = id) => ({id, kind: "pad", layer: "Multi", x, y, net, number: "1", w: 1.2, h: 1.2, drill: .6, shape: "circle", ...more});
const comp = (id, def, x, y, more = {}, net = id) => ({id, kind: "part", def, ref: id, value: "", x, y, angle: 0, layer: "Top", pinNets: {1: net}, ...more});
const track = (id, layer, net, points, width = .2) => ({id, kind: "track", layer, net, width, points});
const pour = (id, layer, net, points = rect(1, 1, 59, 29), more = {}) => ({id, kind: "polygon", layer, net, points, closed: true, clearance: .2, removeDeadCopper: false, ...more});
// 60 x 30 mm, four copper layers; right of `seam` the board has the layers of `flex` alone. one: a board of one stack.
// planes: {layer: net} of the plane layers, whose names tell their nets.
const INNER = ["Inner 1", "Inner 2"];
function board(items = [], {seam = 30, flex = INNER, stacks = {flex}, one = false, regions = null, library = LIBRARY, planes = {}} = {}) {
  const p = A.project("Lands", copy(library)), d = p.documents.find(x => x.kind === "pcb"), s = S.preset(4);
  Object.assign(d, {id: "board", name: "lands", outline: rect(0, 0, 60, 30), items: copy(items)});
  delete s.derived; for (const l of s.layers) if (planes[l.key]) Object.assign(l, {type: "Plane", name: planes[l.key]}); else if (l.type === "Plane") l.type = "Signal";
  if (!one) {
    s.substacks = Object.entries(stacks).map(([id, keys]) => ({id, name: id, flex: true, layers: S.flexLayers(keys, s.layers.filter(S.isCopper))}));
    s.regions = (regions || [["main", rect(0, 0, seam, 30)], [Object.keys(stacks)[0], rect(seam, 0, 60, 30)]]).map(([stack, points], k) => ({id: "r" + k, name: "Region " + k, stack, points}));
  }
  d.stackup = copy(s); S.touch(d);
  return {p, d, defs: new Map(p.library.map(x => [x.id, x]))};
}
const nets = b => Object.fromEntries(WaffleConnectivity.inspect(b.d, b.defs, undefined, {project: b.p}).nets.map(n => [n.name, n.islands]));
const rules = b => WaffleRules.stored(b.d, b.p) || WaffleRules.defaults();
const check = (b, book = rules(b)) => WaffleDRC.batch(b.d, b.defs, book, {limit: Infinity, project: b.p, checkMode: "all", connections: () => WaffleConnectivity.inspect(b.d, b.defs, undefined, {project: b.p})}).violations;
const moveSeam = (b, from, to) => { for (const r of b.d.stackup.regions) r.points = r.points.map(([x, y]) => [x === from ? to : x, y]); S.touch(b.d); };
module.exports = {copy, rect, LIBRARY, via, pad, comp, track, pour, INNER, board, nets, rules, check, moveSeam};
