"use strict";
// A board whose copper an earlier build of Waffle poured: its polygon rows name their inputs in that build's signature,
// as its file has them. Loads nothing: the suite brings the pour engine.
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const boardOf = project => project.documents.find(d => d.kind === "pcb");
const defsOf = project => new Map(project.library.map(d => [d.id, d]));

// Ground on both faces round one track of S, and a pad of S whose place the library says.
function project() {
  const p = Waffle.project("Earlier copper"), doc = boardOf(p);
  p.library.push({id: "land", kind: "component", name: "Land", prefix: "U", symbol: {pins: [], shapes: []},
    footprint: {name: "Land", pads: [{number: "1", x: -5, y: -5, w: 2, h: 2, shape: "rect", layer: "Top"}], shapes: []}});
  doc.outline = rect(-30, -20, 30, 20);
  const pour = (id, layer, pourIndex) => ({...WafflePolygonPour.make(rect(-28, -18, 28, 18), {net: "GND", layer, pourIndex, clearance: .2, removeDeadCopper: false}), id});
  doc.items.push(pour("top", "Top", 0), pour("bottom", "Bottom", 1),
    {id: "track", kind: "track", layer: "Top", net: "S", width: .3, points: [[-20, -12], [20, -12]]},
    {id: "part", kind: "part", def: "land", ref: "U1", value: "Land", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {1: "S"}});
  WaffleSignals.attach(p);
  WafflePolygonPour.apply(doc, defsOf(p), {project: p, reuse: false});
  return p;
}
// The same with a via, a cutout, a copper text and a pour that is filled first.
function crowded() {
  const p = project(), doc = boardOf(p), pour = (points, more) => ({...WafflePolygonPour.make(points, {layer: "Top", ...more}), id: more.id});
  doc.outline = rect(-30, -20, 30, 21);
  doc.items.push({id: "via", kind: "via", layer: "Multi", net: "S", x: -8, y: -8, diameter: .8, drill: .4},
    {id: "text", kind: "label", layer: "Top", x: 0, y: 6, text: "WAFFLE", size: 1.5, angle: 0},
    pour(rect(10, 4, 14, 8), {id: "cutout", cutout: true}),
    pour(rect(-16, 5, -12, 9), {id: "first", net: "V", pourIndex: -1, clearance: .2, removeDeadCopper: false}));
  WafflePolygonPour.apply(doc, defsOf(p), {project: p, reuse: false});
  return p;
}
// The evidence as that build wrote it. A file holds nothing else of it.
function sign(p, signatureVersion = 5) {
  const doc = boardOf(p), words = WafflePolygonPour.polygonSignatures(doc, defsOf(p), {project: p, signatureVersion});
  for (const row of doc.items) if (row.kind === "polygon") row.copperBasis = {...row.copperBasis, inputs: words[row.id]};
  delete doc.pcbDrawing.pourSignatures;
  delete doc.pcbDrawing.pourSignatureVersion;
  return p;
}
const inputs = doc => doc.items.filter(row => row.kind === "polygon").map(row => row.copperBasis?.inputs?.slice(0, 2) ?? null);
// Whether the board's stored copper on a layer covers a point: the area alone does not tell a mirrored pour.
function covers(doc, layer, x, y) {
  let inside = false;
  for (const region of WaffleCopper.regions(doc)) if (region.layer === layer) for (const g of WafflePolygonPour.rings(region))
    for (let i = 0, j = g.length - 2; i < g.length; j = i, i += 2)
      if ((g[i + 1] > y) !== (g[j + 1] > y) && x < g[i] + (y - g[i + 1]) * (g[j] - g[i]) / (g[j + 1] - g[i + 1])) inside = !inside;
  return inside;
}
module.exports = {rect, boardOf, defsOf, project, crowded, sign, inputs, covers};
