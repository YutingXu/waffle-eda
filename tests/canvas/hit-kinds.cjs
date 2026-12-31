"use strict";
// view.hit(..., {kinds}) picks only those item kinds: a track running inside a footprint's
// courtyard is found by the track tools (round 3, bug 2), and view.resized() maps with the new
// canvas size at once, keeping the world point at the centre (Messages dock, round-2 bug 9).
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/packages/connectivity/connectivity.js");
require("../../app/kernel/model/spatial.js");
require("../../app/kernel/geometry/geometry-material.js");
require("../../app/packages/pcb-editing/pcb-appearance.js");
require("../../app/shell/canvas-host/canvas.js");
const ctx = new Proxy({}, {get(o, k) { return o[k] ?? (() => ({width: 0})); }, set(o, k, v) { o[k] = v; return true; }});
let size = {width: 800, height: 600};
const canvas = {getContext: () => ctx, getBoundingClientRect: () => size};
const view = WaffleCanvas.create(canvas);
// A 4-pad footprint with a courtyard; a track crosses it between the pads.
const fp = {pads: [[-2, -2], [2, -2], [-2, 2], [2, 2]].map(([x, y], n) => ({number: String(n + 1), x, y, w: 1, h: 1, shape: "rect", layer: "Top"})),
  shapes: [{kind: "line", layer: "Top Courtyard", width: .05, points: [[-3, -3], [3, -3], [3, 3], [-3, 3], [-3, -3]]}], courtyard: [[-3, -3], [3, -3], [3, 3], [-3, 3]]};
const defs = new Map([["d", {id: "d", name: "QFN", footprint: fp}]]);
const doc = Waffle.sheet("pcb", "Hit");
doc.items.push({id: "u1", kind: "part", def: "d", ref: "U1", x: 0, y: 0, angle: 0},
  {id: "t1", kind: "track", net: "A", layer: "Top", width: .2, points: [[-2, -2], [-2, 0], [6, 0]]});
view.fit(doc, defs);
view.render(doc, defs, {grid: false});
const opts = {layer: "Top", layerMode: "all", hidden: new Set()};
const atPad = [-2, -1.6];
assert.equal(view.hit(doc, defs, atPad, opts)?.id, "u1", "the generic pick prefers the footprint (unchanged)");
for (const flipped of [false,true]) {
  view.setFlipped(flipped);
  for (const layerMode of ["single","dim"]) {
    const mode={...opts,layerMode};
    assert.equal(view.hit(doc,defs,atPad,mode)?.id,"t1",layerMode+": active-layer copper wins over a footprint pad");
    assert.deepEqual(view.hits(doc,defs,atPad,mode).slice(0,2).map(i=>i.id),["t1","u1"]);
  }
}
view.setFlipped(false);
assert.equal(view.hit(doc, defs, atPad, {...opts, kinds: ["track"]})?.id, "t1", "kinds: tracks only");
assert.equal(view.hit(doc, defs, atPad, {...opts, kinds: new Set(["track", "via"])})?.id, "t1", "a Set works too");
assert.equal(view.hit(doc, defs, [0, 5], {...opts, kinds: ["track"]}), null, "nothing there");
assert.equal(view.hit(doc, defs, [-2, -2], {...opts, kinds: ["part"]})?.id, "u1");
// Every segment of the track is found, inside and outside the courtyard.
for (const p of [[-2, -1], [-1, 0], [1, 0], [5, 0]]) assert.equal(view.hit(doc, defs, p, {...opts, kinds: ["track"]})?.id, "t1", "segment at " + p);

// A click inside a part's body (courtyard, else its footprint box) away from pads and outline
// strokes picks the part, as Altium does (preview-uiux P1-14); a track, via or smaller part drawn
// over the body still wins.
{
  const small = {pads: [[-.5, 0], [.5, 0]].map(([x, y], n) => ({number: String(n + 1), x, y, w: .4, h: .4, shape: "rect", layer: "Top"})), shapes: []};
  const bodyDefs = new Map([...defs, ["s", {id: "s", name: "0402", footprint: small}]]);
  const b = Waffle.sheet("pcb", "Body");
  b.items.push({id: "u1", kind: "part", def: "d", ref: "U1", x: 0, y: 0, angle: 0},
    {id: "t1", kind: "track", net: "A", layer: "Top", width: .2, points: [[-2, -2], [-2, 0], [6, 0]]},
    {id: "v1", kind: "via", net: "A", x: 1, y: 1.5, diameter: .6, drill: .3},
    {id: "c1", kind: "part", def: "s", ref: "C1", x: 1, y: -1.5, angle: 0},
    {id: "c2", kind: "part", def: "s", ref: "C2", x: 20, y: 0, angle: 0});
  view.fit(b, bodyDefs);
  view.render(b, bodyDefs, {grid: false});
  const at = q => view.hit(b, bodyDefs, q, opts)?.id ?? null;
  assert.equal(at([-1, -1]), "u1", "inside the courtyard, away from pads and outline");
  assert.equal(at([0, 2]), "u1");
  assert.equal(at([1, 0]), "t1", "a track over the body wins");
  assert.equal(at([1, 1.5]), "v1", "a via over the body wins");
  assert.equal(at([1, -1.5]), "c1", "a smaller part inside the body wins");
  assert.equal(at([1.2, -1.5]), "c1");
  assert.equal(at([-2, -2]), "u1", "pads still pick the part");
  assert.equal(at([20, .1]), "c2", "no courtyard: the footprint box");
  assert.equal(at([20, 1]), null, "outside the box");
  assert.equal(at([4.5, 4.5]), null, "outside the courtyard");
  assert.equal(view.hit(b, bodyDefs, [-1, -1], {...opts, kinds: ["track"]}), null, "kinds still filter");
  assert.equal(view.hit(b, bodyDefs, [-1, -1], {...opts, kinds: ["part"]})?.id, "u1");
  view.fit(doc, defs);
  view.render(doc, defs, {grid: false});
}

// The screen and hit geometry both respect the pad's saved corner radius.
{
  const b=Waffle.sheet("pcb","Rounded pads");
  const pad=(id,x,fields)=>({kind:"pad",id,x,y:0,w:2,h:2,shape:"roundrect",layer:"Top",...fields});
  const square=pad("square",0,{roundrectRadiusRatio:0});
  const legacy=pad("legacy",4);
  const round=pad("round",8,{roundrectRadiusRatio:.5});
  const turned=pad("turned",12,{roundrectRadiusRatio:.5,w:2.4,angle:35,drill:.4});
  b.items=[square,legacy,round,turned];
  function pick(land,local,scale=100){
    const p=Waffle.world(local,land);
    view.restoreCamera({cx:p[0],cy:p[1],scale,referenceScale:scale});
    view.render(b,defs,{...opts,grid:false});
    return view.hit(b,defs,p,{...opts,kinds:["pad"]})?.id??null;
  }
  assert.equal(pick(square,[.98,.98]),"square","square corner stays selectable");
  assert.equal(pick(square,[1.1,1.1]),null,"outside the square's hit tolerance");
  assert.equal(pick(legacy,[.9,.9]),"legacy","the default corner is within five screen pixels");
  assert.equal(pick(legacy,[.9,.9],1000),null,"zoom tightens the default corner tolerance");
  assert.equal(pick(round,[.66,.68]),"round","inside the maximum-radius land");
  assert.equal(pick(round,[.9,.9]),null,"outside the maximum-radius corner");
  assert.equal(pick(turned,[.85,.62]),"turned","inside the rotated non-square land");
  assert.equal(pick(turned,[1.1,.9]),null,"outside the rotated round corner");
  assert.equal(pick(turned,[0,0]),"turned","drill centre still picks its pad");
  view.fit(doc,defs);
  view.render(doc,defs,{grid:false});
}

// A flipped board selects copper and silk painted underneath
{
  const doc = Waffle.sheet("pcb", "Flipped overlap");
  doc.items = [
    {id: "silk", kind: "graphic", layer: "Silk", fill: true, closed: true, width: 0, points: [[0, 0], [4, 0], [4, 4], [0, 4]]},
    {id: "bsilk", kind: "graphic", layer: "Bottom silk", fill: true, closed: true, width: 0, points: [[1, 1], [3, 1], [3, 3], [1, 3]]},
    {id: "in1", kind: "track", net: "A", layer: "Inner 1", width: 1, points: [[-2, 10], [6, 10]]},
    {id: "in126", kind: "track", net: "B", layer: "Inner 126", width: 1, points: [[-2, 10], [6, 10]]}
  ];
  const opts = {layer: "Top", layerMode: "all", hidden: new Set(), grid: false};
  view.restoreCamera({cx: 2, cy: 6, scale: 30, referenceScale: 30});
  view.setFlipped(true);
  view.render(doc, defs, opts);
  const order = view.internals().paintOrder(doc, defs, opts);
  const silk = order.filter(l => l === "Silk" || l === "Bottom silk");
  assert.deepEqual(silk, ["Silk", "Bottom silk"], "Bottom silk is painted above Silk");
  assert.ok(order.indexOf("Inner 126") > order.indexOf("Inner 1"), "Inner 126 is painted above Inner 1");
  assert.equal(view.hit(doc, defs, [2, 2], opts)?.id, "bsilk", "the silk click selects the layer on top");
  assert.equal(view.hit(doc, defs, [2, 10], opts)?.id, "in126", "the inner click selects the layer on top");
  assert.deepEqual(view.hits(doc, defs, [2, 10], opts).map(i => i.id), ["in126", "in1"]);
  view.setFlipped(false);
  assert.equal(view.hit(doc, defs, [2, 10], opts)?.id, "in1");
}

// Arc hits follow the chord samples
{
  const arc = {kind: "arc", c: [0, 0], r: 10, start: 0, end: 90, ccw: true};
  const stroke = {id: "q", kind: "graphic", layer: "Top", width: .2, points: [Waffle.arcPoint(arc, 0), Waffle.arcPoint(arc, 90)], arc};
  const opts = {layer: "Top", layerMode: "all", hidden: new Set()};
  assert.equal(Waffle.pathArc(stroke), arc);
  const mid = Waffle.arcPoint(arc, 45);
  const chord = [(stroke.points[0][0] + stroke.points[1][0]) / 2, (stroke.points[0][1] + stroke.points[1][1]) / 2];
  const doc = Waffle.sheet("pcb", "Arc stroke");
  doc.items = [stroke];
  view.restoreCamera({cx: 5, cy: -5, scale: 30, referenceScale: 30});
  view.render(doc, defs, {...opts, grid: false});
  assert.equal(view.hit(doc, defs, mid, opts)?.id, "q", "drawn arc centerline");
  assert.equal(view.hit(doc, defs, chord, opts)?.id ?? null, null, "the chord is 2.9 mm off the stroke");
  const filled = {...stroke, id: "f", fill: true, width: 0};
  const seg = Waffle.sheet("pcb", "Arc fill");
  seg.items = [filled];
  const inside = [(mid[0] * 2 + chord[0]) / 3, (mid[1] * 2 + chord[1]) / 3];
  view.render(seg, defs, {...opts, grid: false});
  assert.equal(view.hit(seg, defs, inside, opts)?.id, "f", "inside the filled circular segment");
  const wide = {kind: "arc", c: [0, 0], r: 80, start: 0, end: 30, ccw: true};
  const points = Waffle.arcProjection(wide, 5);
  const track = {id: "arc", kind: "track", net: "A", layer: "Top", width: .2, points, arc: wide};
  const step = Waffle.arcSweep(wide) / (points.length - 1);
  const on = Waffle.arcPoint(wide, wide.start + step / 2);
  const rim = [on[0] * (1 + .09 / 80), on[1] * (1 + .09 / 80)];
  const board = Waffle.sheet("pcb", "Arc rim");
  board.items = [track];
  view.restoreCamera({cx: on[0], cy: on[1], scale: 80, referenceScale: 80});
  view.render(board, defs, {...opts, grid: false});
  assert.equal(view.hit(board, defs, rim, opts)?.id, "arc", "outer copper of a 5° projection");
  const shallow = {...arc, start:-12, end:12};
  const extrema = Waffle.sheet("pcb", "Arc extrema");
  extrema.items = [{...stroke,id:"extrema",arc:shallow,points:[Waffle.arcPoint(shallow,-12),Waffle.arcPoint(shallow,12)]}];
  assert.equal(view.hit(extrema, defs, [10,0], opts)?.id, "extrema", "unsampled arc extremum");
  const stale = Waffle.sheet("pcb", "Stale arc");
  stale.items = [{...stroke,id:"stale",points:[[0,0],[5,0]]}];
  assert.equal(view.hit(stale, defs, [2,0], opts)?.id, "stale", "edited chords are still selectable");
  assert.equal(view.hit(stale, defs, mid, opts), null);
}

// A mask opening selects nothing, or the track underneath
{
  const track = {id: "t", kind: "track", net: "A", layer: "Top", width: .2, maskExpansion: .4, points: [[0, 0], [10, 0]]};
  const under = {id: "b", kind: "track", net: "B", layer: "Bottom", width: .4, points: [[0, .3], [10, .3]]};
  const alone = Waffle.sheet("pcb", "Mask");
  alone.items = [track];
  const single = {layer: "Top mask", layerMode: "single", hidden: new Set()};
  view.restoreCamera({cx: 5, cy: 0, scale: 80, referenceScale: 80});
  view.render(alone, defs, {...single, grid: false});
  assert.equal(view.hit(alone, defs, [5, .3], single)?.id, "t", "single-layer mask opening");
  const both = Waffle.sheet("pcb", "Mask over copper");
  both.items = [track, under];
  const opts = {layer: "Top", layerMode: "all", hidden: new Set()};
  view.render(both, defs, {...opts, grid: false});
  assert.equal(view.hit(both, defs, [5, .3], opts)?.id, "t", "the opening is painted above the bottom track");
  assert.deepEqual(view.hits(both, defs, [5, .3], opts).map(i => i.id), ["t", "b"], "one result per copper owner");
  assert.equal(view.hit(both, defs, [5, .3], {...opts, hidden:new Set(["Top mask"])})?.id, "b");
  assert.equal(view.hit(both, defs, [5, .3], {...opts, contactOnly:true, layer:"Bottom"})?.id, "b", "routing contacts ignore film strokes");
}

// A region cutout is filled for picking
{
  const S = WaffleBoardShape;
  const disk = {version: 1, contour: [S.arc([0, 0], 5, 0, 180, true), S.line([-5, 0], [5, 0])],
    cutouts: [[S.arc([0, -2], .8, 0, 0, true)]]};
  const points = S.flattenContour(disk.contour);
  const doc = Waffle.sheet("pcb", "Region hole");
  doc.items = [{id: "disk", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, points,
    regionShape: {...disk, sig: S.signature(points)}}];
  const opts = {layer: "Top", layerMode: "all", hidden: new Set()};
  view.restoreCamera({cx: 0, cy: -2, scale: 40, referenceScale: 40});
  view.render(doc, defs, {...opts, grid: false});
  assert.equal(view.hit(doc, defs, [0, -4], opts)?.id, "disk", "copper in the semicircle");
  assert.equal(view.hit(doc, defs, [0, -2], opts)?.id ?? null, null, "the drawn cutout is empty");
}

// Cutouts of a region add up, on the board and in a part's artwork
{
  const S = WaffleBoardShape;
  const box = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]], loop = points => points.map((p, i) => S.line(p, points[(i + 1) % points.length]));
  const points = box(-5, -5, 5, 5), cutouts = [box(-3, -3, 3, 3), box(-1, -1, 1, 1), box(2, -2, 4, 2), box(-7, 3.5, -4, 4.5)];
  const region = {layer: "Top", fill: true, closed: true, width: 0, points,
    regionShape: {version: 1, contour: loop(points), cutouts: cutouts.map(loop), sig: S.signature(points)}};
  const outline = {kind: "path", layer: "Top", closed: true, width: .1, points: box(-.8, -.8, .8, .8)};
  const def = (id, shape) => [id, {id, footprint: {pads: [], shapes: [shape]}}], parts = new Map([def("copper", {kind: "path", ...region}), def("small", outline)]);
  const doc = Waffle.sheet("pcb", "Region cutouts"), opts = {layer: "Top", layerMode: "all", hidden: new Set()};
  const at = p => { view.render(doc, parts, {...opts, grid: false}); return view.hit(doc, parts, p, opts)?.id ?? null; };
  view.restoreCamera({cx: 0, cy: 0, scale: 40, referenceScale: 40});
  doc.items = [{id: "r", kind: "graphic", ...region}];
  for (const p of [[-4.5, 0], [4.5, 0], [0, 4]]) assert.equal(at(p), "r", "copper at " + p);
  for (const p of [[0, 0], [2, 0], [2.5, 0], [-6, 4]]) assert.equal(at(p), null, "no copper at " + p);
  const part = id => ({id, kind: "part", def: id, layer: "Top", x: 0, y: 0, angle: 0});
  doc.items = [part("small"), part("copper")];
  assert.equal(at([0, 0]), "small", "a part in the cutout of another part's copper");
  assert.equal(at([-4.5, 0]), "copper");
  // Clicking right on an unfilled region's edge keeps edge priority over a filled region underneath
  const arcContour = [S.line([5, 5], [-5, 5]), S.line([-5, 5], [-5, -5]), S.line([-5, -5], [5, -5]), S.arc([5, 0], 5, 90, 270, false)];
  const arcPts = S.flattenContour(arcContour);
  doc.items = [
    {id: "edge", kind: "graphic", layer: "Top", fill: false, closed: true, width: .2, points: arcPts,
      regionShape: {version: 1, contour: arcContour, cutouts: [], sig: S.signature(arcPts)}},
    {id: "bg", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, points: box(-10, -10, 10, 10)}
  ];
  assert.equal(at([-5, 0]), "edge", "exact edge hit beats underlying fill");
  // Unfilled shape carrying regionShape.cutouts is not carved away by cutouts
  doc.items = [{id: "open", kind: "graphic", layer: "Top", fill: false, closed: true, width: .2, points,
    regionShape: {version: 1, contour: loop(points), cutouts: [loop(box(-6, -6, 6, 6))], sig: S.signature(points)}}];
  assert.equal(at([-5, 0]), "open", "unfilled shape keeps its outline despite regionShape cutouts");
}

// A mil dimension is picked with the millimetre leader
require("../../app/packages/pcb-editing/pcb-draw.js");
{
  let displayUnits = "mil";
  globalThis.WaffleNavHost = {units: () => displayUnits};
  const item = WafflePCBDraw.dimensionItem("radial", [[0, 0], [25.4, 0]], {id: "dim", units: "auto", textHeight: 2, layer: "Mechanical 2"});
  const doc = Waffle.sheet("pcb", "Dimension units");
  doc.items = [item];
  const end = WafflePCBDraw.dimensionGeometry(item, {units: "mil"}).lines.at(-1).at(-1);
  const opts = {layer: "Mechanical 2", layerMode: "all", hidden: new Set()};
  view.restoreCamera({cx: end[0], cy: end[1], scale: 8, referenceScale: 8});
  view.render(doc, defs, {...opts, grid: false});
  assert.equal(view.hit(doc, defs, end, opts)?.id, "dim", "mil leader end");
  displayUnits = "mm";
  const mmEnd = WafflePCBDraw.dimensionGeometry(item, {units: "mm"}).lines.at(-1).at(-1);
  view.render(doc, defs, {...opts, grid: false});
  assert.equal(view.hit(doc, defs, end, opts), null);
  assert.equal(view.hit(doc, defs, mmEnd, opts)?.id, "dim", "millimetre leader end");
}

// Default wires are drawn 0.254 mm wide and picked as hairlines
{
  const doc = Waffle.sheet("schematic", "Wire width");
  doc.items = [{id: "w", kind: "wire", points: [[0, 0], [30, 0]]}];
  const opts = {hidden: new Set()};
  view.restoreCamera({cx: 15, cy: 0, scale: 60, referenceScale: 60});
  view.render(doc, defs, {grid: false, hidden: opts.hidden});
  assert.equal(view.hit(doc, defs, [15, 0], opts)?.id, "w", "centerline");
  assert.equal(view.hit(doc, defs, [15, .1], opts)?.id, "w", "inside the 0.127 mm half-stroke");
  assert.equal(view.hit(doc, defs, [15, .25], opts), null);
  for (const style of [{width:.6}, {schPaint:{width:.6}}]) {
    const wide=Waffle.sheet("schematic", "Wide wire");
    wide.items=[{...doc.items[0],...style}];
    assert.equal(view.hit(wide, defs, [15, .29], opts)?.id, "w");
    assert.equal(view.hit(wide, defs, [15, .42], opts), null);
  }
}

// Hop-over arcs fall out of the pick once zoomed
require("../../app/packages/schematic-authoring/sch-appearance.js");
require("../../app/packages/schematic-authoring/sch-objects.js");
{
  const doc = Waffle.sheet("schematic", "Hop");
  doc.hopOvers = true;
  doc.items = [
    {id: "h", kind: "wire", points: [[0, 0], [20, 0]]},
    {id: "v", kind: "wire", points: [[10, -10], [10, 10]]}
  ];
  const ang = Math.PI * 1.25, hop = .7, at = [10 + Math.cos(ang) * hop, Math.sin(ang) * hop];
  const opts = {hidden: new Set()};
  view.restoreCamera({cx: 10, cy: 0, scale: 20, referenceScale: 20});
  view.render(doc, defs, {grid: false, hidden: opts.hidden});
  assert.equal(view.hit(doc, defs, at, opts)?.id, "h", "shoulder of the drawn hop");
  view.restoreCamera({cx: 10, cy: 0, scale: 80, referenceScale: 80});
  assert.equal(view.hit(doc, defs, [9.6, 0], opts), null, "the hop replaces the straight centreline");
  doc.hopOvers=false;
  assert.equal(view.hit(doc, defs, [9.6, 0], opts)?.id, "h", "turning the option off restores the straight stroke");
  assert.equal(view.hit(doc, defs, at, opts), null);
}

// The current layer decides between the board's sides, as in Altium: a top and a bottom part
// stacked at one spot pick by the current layer's side, and a part on the other side loses to a
// primitive on the current layer.
{
  const two = {pads: [[-1, 0], [1, 0]].map(([x, y], n) => ({number: String(n + 1), x, y, w: .8, h: .8, shape: "rect"})), shapes: [],
    courtyard: [[-2, -1], [2, -1], [2, 1], [-2, 1]]};
  const sideDefs = new Map([["r", {id: "r", name: "0805", footprint: two}]]);
  const s = Waffle.sheet("pcb", "Sides");
  s.items.push({id: "top", kind: "part", def: "r", ref: "R1", x: 0, y: 0, angle: 0, layer: "Top"},
    {id: "bot", kind: "part", def: "r", ref: "R2", x: 0, y: 0, angle: 0, layer: "Bottom", mirror: true},
    {id: "tb", kind: "track", net: "B", layer: "Bottom", width: .2, points: [[1, -3], [1, 3]]},
    {id: "far", kind: "part", def: "r", ref: "R3", x: 10, y: 0, angle: 0, layer: "Bottom", mirror: true},
    {id: "tt", kind: "track", net: "C", layer: "Top", width: .2, points: [[11, -3], [11, 3]]});
  view.fit(s, sideDefs);
  view.render(s, sideDefs, {grid: false});
  const at = (q, layer) => view.hit(s, sideDefs, q, {...opts, layer})?.id ?? null;
  for (const layer of ["Top", "Silk", "Top paste", "Top mask"]) {
    assert.equal(at([-1, 0], layer), "top", "pad, " + layer);
    assert.equal(at([0, .5], layer), "top", "body, " + layer);
    assert.equal(at([1, 0], layer), "top", "a current-side part beats an other-side track, " + layer);
  }
  for (const layer of ["Bottom", "Bottom silk", "Bottom paste", "Bottom mask"]) {
    assert.equal(at([-1, 0], layer), "bot", "pad, " + layer);
    assert.equal(at([0, .5], layer), "bot", "body, " + layer);
  }
  assert.equal(at([11, 0], "Top"), "tt", "a current-layer track beats the other side's pad");
  assert.equal(at([11, .5], "Top"), "tt", "and the other side's body");
  assert.equal(at([11, 0], "Bottom"), "far", "from the part's own side its pad wins");
  assert.equal(at([10, 0], "Top"), "far", "an other-side part alone is still picked");
  assert.equal(at([10, .5], "Top"), "far", "and its body");
  // The other side's own silk or mask over its pad does not take the click from that part, from the
  // top side or from a layer with no side; a primitive on the current layer still does.
  const square = (id, layer, x) => ({id, kind: "graphic", layer, fill: true, closed: true, width: 0, points: [[x - .3, -.3], [x + .3, -.3], [x + .3, .3], [x - .3, .3]]});
  s.items.push(square("bsilk", "Bottom silk", 9), square("bmask", "Bottom mask", 9));
  view.render(s, sideDefs, {grid: false});
  for (const layer of ["Top", "Silk", "Inner 1", "Multi"]) assert.equal(at([9, 0], layer), "far", "other-side silk and mask over its pad, " + layer);
  s.items.push(square("tsilk", "Silk", 9));
  view.render(s, sideDefs, {grid: false});
  assert.equal(at([9, 0], "Silk"), "tsilk", "current-layer silk over an other-side pad");
  assert.deepEqual(view.hits(s, sideDefs, [9, 0], {...opts, layer: "Top"}).slice(0, 2).map(i => i.id), ["far", "tsilk"], "the stack lists the other-side part first, then the silk");
  // A current-layer track under silk, or hit through its own mask opening, still keeps the other-side
  // part behind it: the pick and the stack follow paint order (silk, then the track), then the part.
  const stack = () => view.hits(s, sideDefs, [9, 0], {...opts, layer: "Top"}).map(i => i.id);
  for (const track of [{id: "ttrack"}, {id: "mtrack", maskExpansion: .05}]) {
    s.items.push({kind: "track", net: "D", layer: "Top", width: .2, points: [[9, -3], [9, 3]], ...track});
    view.render(s, sideDefs, {grid: false});
    assert.equal(at([9, 0], "Top"), "tsilk", "the pick follows paint order, " + track.id);
    assert.ok(stack().indexOf("far") > stack().indexOf(track.id), "the other-side part comes after the current-layer track, " + track.id + ": " + stack());
    s.items.pop();
  }
  // A shorter stack is the start of a longer one, wherever the cut falls among the current-layer hits.
  s.items.push({id: "via9", kind: "via", x: 9, y: 0, diameter: .6}, {id: "ttrack", kind: "track", net: "D", layer: "Top", width: .2, points: [[9, -3], [9, 3]]});
  view.render(s, sideDefs, {grid: false});
  const full = view.hits(s, sideDefs, [9, 0], {...opts, layer: "Top"}, 8).map(i => i.id);
  for (let n = 1; n < full.length; n++) assert.deepEqual(view.hits(s, sideDefs, [9, 0], {...opts, layer: "Top"}, n).map(i => i.id), full.slice(0, n), "a stack of " + n);
  s.items.splice(-2);
  view.fit(doc, defs);
  view.render(doc, defs, {grid: false});
}

// Resize keeps the centre.
const centre = () => view.screenToWorld([size.width / 2, size.height / 2]);
const c0 = centre();
size = {width: 800, height: 380};
view.resized();
const c1 = centre();
assert.ok(Math.hypot(c1[0] - c0[0], c1[1] - c0[1]) < 1e-9, "centre kept: " + c0 + " -> " + c1);
// ResizeObserver already measured the pane. Use its dimensions even if a layout read
// would still return the old ones, and update both coordinate conversions immediately.
const observed = {width: 640, height: 420};
canvas.getBoundingClientRect = () => { throw Error("Unexpected layout read during the observer update"); };
view.resized(observed);
const observedCentre = [observed.width / 2, observed.height / 2];
assert.deepEqual(view.screenToWorld(observedCentre), c1);
assert.deepEqual(view.worldToScreen(c1), observedCentre);
const source = file => require("fs").readFileSync(__dirname + "/../../app/" + file, "utf8"), ed = source("shell/workbench/editor.js");
assert.ok(ed.includes('function trackHit(p){return view.hit(doc(),defs,p,{...lineOpts(),kinds:["track"]});}'), "track tools pick tracks only");
for (const tool of ["diffpair-retrace", "diffpair-gloss", "route-tabs"]) assert.ok(ed.includes(tool), tool);
for (const [file, by] of [["length-tuning-ui.js", "H.trackHit(point)"], ["route-feel.js", "ui.trackHit(host.pointer() || point)"]])
  assert.ok(source("packages/pcb-routing/" + file).includes(by), file + " uses trackHit");
console.log("hit-kinds: ok");
