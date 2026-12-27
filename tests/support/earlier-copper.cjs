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
// The crowded board with a hole whose land is on the other face, a via of ground that is all hole, and a region at its
// right end that has no top layer.
function flexible() {
  const p = crowded(), doc = boardOf(p), S = WaffleStackup, stackup = S.preset(2);
  doc.items.push({id: "hole", kind: "pad", layer: "Bottom", net: "S", x: 0, y: 14, w: 2, h: 2, shape: "rect", drill: 1},
    {id: "barrel", kind: "via", layer: "Multi", net: "GND", x: 6, y: -4, diameter: .5, drill: .5});
  stackup.substacks = [{id: "flex", name: "Flex", flex: true, layers: S.flexLayers(["Bottom"], stackup.layers.filter(S.isCopper))}];
  stackup.regions = [{id: "rigid", name: "Rigid", stack: "main", points: rect(-30, -20, 20, 21)}, {id: "tail", name: "Tail", stack: "flex", points: rect(20, -20, 30, 21)}];
  doc.stackup = JSON.parse(JSON.stringify(stackup));
  S.touch(doc);
  WafflePolygonPour.apply(doc, defsOf(p), {project: p, reuse: false});
  return p;
}
// The same with a clearance rule for nets of some length.
function longNets() {
  const p = project(), rules = WaffleRules.create(), query = source => ({languageVersion: 1, source});
  WaffleProjectRules.store(p, boardOf(p), {...rules, list: [...rules.list, {...rules.list.find(rule => rule.type === "clearance"), id: "long", name: "Long", enabled: true, priority: 1,
    scope: query("net where length > 14 mm"), scope2: query("object"), gap: .8}]});
  WafflePolygonPour.apply(boardOf(p), defsOf(p), {project: p, reuse: false});
  return p;
}
// The evidence as that build wrote it. A file holds nothing else of it.
function sign(p, signatureVersion = 5) {
  const doc = boardOf(p), words = WafflePolygonPour.polygonSignatures(doc, defsOf(p), {project: p, signatureVersion});
  for (const row of doc.items) if (row.kind === "polygon" && row.copperBasis) row.copperBasis = {...row.copperBasis, inputs: words[row.id]};
  delete doc.pcbDrawing.pourSignatures;
  delete doc.pcbDrawing.pourSignatureVersion;
  return p;
}
// The files of a project as an earlier build wrote them: its evidence is of the project as read from them.
function written(entry = "pcb", p = project()) {
  const {manifestPath, files} = WaffleFormat2Model.fromEditor(p, {entryDocument: p.documents.find(d => d.kind === entry).id});
  const read = sign(open(new Map(files.map(m => [m.path, WaffleFormat2.serialize(m.file)])), manifestPath)), rows = boardOf(read).items.filter(i => i.kind === "polygon" && i.copperBasis);
  const bytes = files.map(({path: name, file}) => [name, WaffleFormat2.serialize(file.header.kind !== "pcb" ? file :
    WaffleFormat2.applyDelta(file, {put: rows.map(row => ({...file.get(row.id), copperBasis: row.copperBasis}))}).file)]);
  return {manifestPath, files: new Map(bytes)};
}
function open(files, manifestPath) {
  const p = WaffleFormat2Model.projectOfFiles(files, manifestPath);
  WaffleSignals.attach(p);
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
module.exports = {rect, boardOf, defsOf, project, crowded, flexible, longNets, sign, written, open, inputs, covers};
