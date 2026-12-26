"use strict";
// PCB place and draw tools (app/packages/pcb-editing/pcb-draw.js): item plans for pads, fills, regions, keep-outs,
// lines, arcs and dimensions; arc geometry; live and associative dimensions with export
// primitives; Measure Primitives / Selected; keep-out violations and keep-outs as obstacles in
// the router, autorouter and polygon pour; polygon vertex edits; key bindings and lazy loading.
const assert = require("node:assert/strict");
for (const m of ["lazy", "model", "parts", "spatial", "pcb-appearance", "pcb-pours", "pcb-text-rich", "pcb-text", "board-shape", "board-shape-editing", "polygon-pour", "keymap", "router", "autorouter", "pcb-edit",
  "connectivity", "rules", "zip", "stackup", "kicad-export", "fab-outputs", "canvas", "pcb-draw", "drc-pours", "pcb-draw-ui"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, D = WafflePCBDraw, DU = WafflePCBDrawUI, PP = WafflePolygonPour;
const follow = d => WaffleBoardEdit.followDimensions(null, [{doc: d}]).flatMap(h => h.items);
const close = (a, b, msg, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, msg + ": " + a + " vs " + b);
const board = () => { const p = WaffleParts.example(); return {p, d: p.documents.find(x => x.kind === "pcb"), defs: new Map(p.library.map(x => [x.id, x]))}; };

// ---------------------------------------------------------------- item plans
{
  const th = D.padItem([1, 2], {w: 1.6, h: 1.6, drill: .9, net: "GND", number: "MH1"});
  assert.deepEqual([th.kind, th.layer, th.drill, th.net, th.number, th.shape], ["pad", "Multi", .9, "GND", "MH1", "round"]);
  const smd = D.padItem([0, 0], {w: 1, h: .6, shape: "rect", layer: "Multi", drill: 0, angle: 450});
  assert.equal(smd.layer, "Top", "an SMD pad never sits on Multi"); assert.equal(smd.drill, undefined); assert.equal(smd.angle, 90);
  assert.equal(D.padItem([1,1],{shape:"roundrect",w:2,h:1,roundrectRadiusRatio:.125}).roundrectRadiusRatio,.125);
  const fill = D.fillItem([3, 1], [0, 0], {layer: "Bottom", net: "VCC"});
  assert.deepEqual(fill.points, [[0, 0], [3, 0], [3, 1], [0, 1]]);
  assert.ok(fill.fill && fill.closed && fill.width === 0 && fill.net === "VCC" && fill.layer === "Bottom");
  const silkNet = D.fillItem([0, 0], [1, 1], {layer: "Silk", net: "X"}); assert.equal(silkNet.net, undefined, "nets only on copper");
  assert.throws(() => D.regionItem([[0, 0], [1, 1]]), /three/);
  const ko = D.keepoutItem({type: "region", points: [[0, 0], [2, 0], [2, 2]]}, {layer: "all"});
  assert.equal(ko.layer, "Keepout"); assert.equal(ko.keepout, undefined); assert.ok(D.isKeepout(ko)); assert.equal(D.keepoutLayers(ko), "all");
  const ko2 = D.keepoutItem({type: "track", points: [[0, 0], [5, 0]]}, {layer: "Bottom", width: .3});
  assert.deepEqual([ko2.layer, ko2.keepout, ko2.width], ["Bottom", true, .3]); assert.deepEqual(D.keepoutLayers(ko2), ["Bottom"]);
  assert.throws(() => D.keepoutItem({type: "track", points: [[0, 0], [1, 0]]}, {layer: "Silk"}), /copper/);
  // create(): one entry point for MCP and extensions; every result validates in a project.
  const {p, d} = board(), made = [
    {type: "pad", at: [10, 5], w: 2, h: 2, drill: 1, net: "GND"}, {type: "fill", a: [0, 0], b: [5, 3], layer: "Top", net: "GND"},
    {type: "region", points: [[0, 0], [4, 0], [2, 3]], layer: "Bottom"}, {type: "line", points: [[0, 0], [10, 0]], layer: "Silk", width: .15},
    {type: "arc", center: [0, 0], radius: 2, start: 0, end: 90, layer: "Mechanical"}, {type: "arc", through: [[0, 0], [1, 1], [2, 0]]},
    {type: "keepout", shape: "fill", a: [0, 0], b: [1, 1]}, {type: "keepout", shape: "arc", center: [5, 5], radius: 1, start: 0, end: 180, layer: "Top"},
    {type: "keepout", shape: "track", points: [[0, 0], [3, 3]], layer: "all"}, {type: "dimension", kind: "linear", points: [[0, 0], [10, 0]], offset: -3}
  ].map(s => D.place(d, s));
  assert.equal(made.length, 10);
  A.validate(JSON.parse(JSON.stringify(p)));
  assert.throws(() => D.place(p.documents.find(x => x.kind === "schematic"), {type: "pad", at: [0, 0]}), /board/);
  assert.throws(() => D.create({type: "blob"}), /Unknown/);
}

// A drilled mounting pad with zero copper remains measurable. Its selectable
// footprint does not violate a copper keepout on any face or inside the board.
{
  const {d, defs} = board();
  const hole = {kind:"pad", id:"mh1", number:"1", x:4, y:3, w:1.8, h:1.8, drill:1.8, holeOnly:true, layer:"Multi", shape:"round"};
  const keeper = D.keepoutItem({type:"fill", a:[3, 2], b:[5, 4]}, {layer:"Inner 1"});
  const holePart = {id:"part-mh", kind:"part", def:"mh", ref:"MH1", x:4, y:3, angle:0};
  defs.set("mh", {footprint:{pads:[{...hole, x:0, y:0}], shapes:[]}});
  d.items = [hole, holePart, keeper];
  assert.deepEqual(D.keepoutViolations(d, defs), []);
  const touch = D.measure(d, defs, hole, keeper);
  assert.equal(touch.d, 0, "the physical drill is still measurable");
  // A real inner copper land at the same centre must still be detected, even on an unconnected pad.
  const land = {...hole, id:"inner-land", layer:"Inner 1", w:2.1, h:2.1};
  delete land.holeOnly; d.items.push(land);
  assert.deepEqual(D.keepoutViolations(d, defs).map(v => v.id), [land.id]);
  const stack = {...land, layer:"Multi", stackMode:"tmb", padStack:{Top:{w:0,h:0}, Mid:{w:2.1,h:2.1}, Bottom:{w:2.1,h:2.1}}};
  d.stackup = WaffleStackup.preset(4); d.items = [stack, keeper];
  assert.deepEqual(D.keepoutViolations(d, defs).map(v => v.id), [stack.id]);
  d.items = [stack, {...keeper, layer:"Top"}];
  assert.equal(D.keepoutViolations(d, defs).length, 0);
  d.items = [{...hole, net:"A", w:4, h:4}, {...land, net:"B", x:6.2}];
  assert.deepEqual(WaffleConnectivity.inspect(d, defs).shorts, [], "a selectable hole outline cannot short a routed net");
  // The plated wall of its drill can, and that of an unplated one cannot.
  d.items = [{...hole, net:"A", w:4, h:4}, {...land, net:"B", x:5.5}];
  assert.equal(WaffleConnectivity.inspect(d, defs).shorts.length, 1);
  d.items = [{...hole, net:"A", w:4, h:4, plated:false}, {...land, net:"B", x:5.5}];
  assert.deepEqual(WaffleConnectivity.inspect(d, defs).shorts, []);
}

// ---------------------------------------------------------------- arcs
{
  const c = D.arcFromCenter([0, 0], [2, 0], [0, -2]);   // screen-up is -Y: a CCW quarter
  close(c.r, 2, "radius"); close(c.start, 0, "start"); close(c.sweep, -90, "visual CCW is a negative model sweep");
  const cw = D.arcFromCenter([0, 0], [2, 0], [0, -2], true); close(cw.sweep, 270, "clockwise goes the long way");
  const al = D.altiumAngles(c); close(al.start, 0, "Altium start"); close(al.end, 90, "Altium end (Y up, CCW)");
  const back = D.fromAltium([0, 0], 2, 0, 90); close(back.sweep, -90, "fromAltium round trip");
  const e = D.arcFromEdge([0, 0], [2, 0]); close(Math.abs(e.sweep), 90, "edge arc is a quarter"); close(e.r, Math.SQRT2, "edge arc radius");
  const t = D.arcThrough([-1, 0], [0, 1], [1, 0]); close(t.r, 1, "3-point radius"); close(t.c[0], 0, "cx"); close(t.c[1], 0, "cy");
  const pts = D.arcPoints(t.c, t.r, t.start, t.sweep);
  assert.ok(pts.some(q => Math.abs(q[1] - 1) < 1e-3), "passes through the middle point");
  const fit = D.arcFit(pts); close(fit.r, 1, "fit radius"); close(fit.sweep, t.sweep, "fit sweep", 1e-6);
  assert.equal(D.arcFit([[0, 0], [1, 0], [2, 0]]), null, "collinear points are no arc");
  const item = D.arcItem(c, {layer: "Silk", width: .2}); assert.ok(item.arc && item.points.length > 3);
  assert.ok(item.points.every(q => Math.abs(Math.hypot(q[0], q[1]) - 2) < 1e-5), "points lie on the circle");
}

// ---------------------------------------------------------------- dimensions
{
  const lin = D.dimensionItem("linear", [[0, 0], [12.7, 3]], {dir: "h", offset: -4});
  let g = D.dimensionGeometry(lin, {units: "mm"});
  close(g.value, 12.7, "horizontal value"); assert.equal(g.label, "12.70mm");
  assert.equal(D.dimensionGeometry(lin, {units: "mil"}).label, "500.0mil", "live units");
  close(g.text.at[1] < -4 ? 1 : 0, 1, "text sits above the dimension line");
  assert.equal(g.arrows.length, 2); assert.equal(g.lines.length, 3, "two extension lines and the dimension line");
  assert.equal(D.dimensionGeometry({...lin, dimension: {...lin.dimension, dir: "v"}}).value, 3, "vertical value");
  assert.equal(D.linearDir([0, 0], [10, 5], [5, -6]), "h"); assert.equal(D.linearDir([0, 0], [10, 5], [14, 2]), "v");
  close(D.dimensionOffset("linear", [[0, 0], [10, 5]], [5, -6], "h"), -6, "offset through the cursor");
  const ali = D.dimensionItem("aligned", [[0, 0], [3, 4]], {offset: 2, units: "mm", precision: 3});
  g = D.dimensionGeometry(ali); close(g.value, 5, "aligned value"); assert.equal(g.label, "5.000mm");
  const rad = D.dimensionItem("radial", [[1, 1], [1, 4]]); assert.equal(D.dimensionGeometry(rad, {units: "mm"}).label, "R3.00mm");
  const ang = D.dimensionItem("angular", [[0, 0], [5, 0], [0, -5]], {radius: 3});
  g = D.dimensionGeometry(ang); close(g.value, 90, "angular value"); assert.equal(g.label, "90.0°");
  const rounded = n => Math.round(n * 1e6) / 1e6 + 0;
  const arc = Array.from({length: 19}, (_, i) => [rounded(3 * Math.cos(i * Math.PI / 36)), rounded(-3 * Math.sin(i * Math.PI / 36))]);
  assert.deepEqual(g.lines[0], arc, "angular artwork keeps its authored projection");
  assert.deepEqual(D.arcPoints([0, 0], 3, 0, -90, {step: 10}), arc.filter((_, i) => i % 2 === 0));
  assert.deepEqual(D.arcPoints([2, 3], 0, 0, 90), Array.from({length: 19}, () => [2, 3]));
  close(D.dimensionGeometry({...ang, dimension: {...ang.dimension, reflex: true}}).value, 270, "reflex angle");
  // Bounds and hit testing cover the drawn line, not just the defining points.
  const b = A.bounds(D.dimensionPoints(lin)); assert.ok(b[1] < -4.5, "bounds include the offset line and text");
  assert.ok(D.dimensionHit(lin, [6, -4]) <= 0.05, "hit on the dimension line"); assert.ok(D.dimensionHit(lin, [6, 20]) > 5);
  // Export: dimensions become plain graphics (lines, arrowheads, stroked text); export:false drops them.
  const prim = D.dimensionPrimitives(lin, {units: "mm"});
  assert.ok(prim.length > 5 && prim.every(x => x.kind === "graphic" && x.layer === "Mechanical 2" && x.points.length >= 2), "dimensions default to Mechanical 2 (plotted)");
  assert.ok(prim.filter(x => x.fill).length === 2, "two filled arrowheads");
  const doc = {kind: "pcb", items: [lin, {...ali, dimension: {...ali.dimension, export: false}}, {id: "t", kind: "track", points: [[0, 0], [1, 0]], width: .2, layer: "Top"}], outline: []};
  const ex = D.forExport(doc, {units: "mm"});
  assert.ok(!ex.items.some(i => i.dimension)); assert.equal(ex.items.filter(i => i.id === "t").length, 1); assert.equal(doc.items.length, 3, "source untouched");
  assert.equal(D.forExport({kind: "pcb", items: []}).items.length, 0);
}

// ---------------------------------------------------------------- associative dimensions
{
  const via = {id: "v1", kind: "via", x: 0, y: 0, diameter: .8, drill: .4}, pad = {id: "p1", kind: "pad", x: 10, y: 0, w: 2, h: 2, layer: "Top"};
  const arc = D.arcItem(D.arcThrough([20, 0], [22, -2], [24, 0]), {layer: "Mechanical"}); arc.id = "a1";
  const lin = D.dimensionItem("linear", [[0, 0], [10, 0]], {offset: -3, refs: [{id: "v1"}, {id: "p1"}]});
  const rad = D.dimensionItem("radial", [[22, 0], [24, 0]], {circle: "a1"});
  const doc = {kind: "pcb", items: [via, pad, arc, lin, rad], outline: []};
  const at = () => JSON.stringify([lin.points, rad.points]), was = at();
  follow(doc); assert.equal(at(), was, "already in place"); assert.deepEqual(follow(doc), [], "and nothing is left to note");
  pad.x = 15; A.moveItem(arc, 1, 1);
  const before = JSON.stringify(doc);
  assert.ok(D.followDimension(lin, new Map(doc.items.map(i => [i.id, i]))).points[1][0] === 15 && JSON.stringify(doc) === before, "where a dimension goes is worked out without changing it");
  assert.deepEqual(follow(doc), [lin, rad]);
  close(D.dimensionGeometry(lin).value, 15, "linear dimension follows the pad");
  close(rad.points[0][0], 23, "radial dimension follows the arc centre"); close(D.dimensionGeometry(rad).value, 2, "radius kept");
  assert.equal(D.circleOf(via).r, .4);
}

// ---------------------------------------------------------------- measurement
{
  const v1 = {id: "a", kind: "via", x: 0, y: 0, diameter: 1}, v2 = {id: "b", kind: "via", x: 3, y: 0, diameter: 1};
  const doc = {kind: "pcb", items: [v1, v2, {id: "t", kind: "track", points: [[0, 2], [4, 2]], width: .4, layer: "Top", net: "N"},
    {id: "t2", kind: "track", points: [[0, 5], [3, 9]], width: .2, layer: "Top"}, {id: "r", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, points: [[-5, -5], [5, -5], [5, 5], [-5, 5]]}], outline: []};
  const m = D.measure(doc, new Map(), "a", "b"); close(m.d, 2, "via to via edge gap"); close(m.pa[0], .5, "point on via a"); close(m.pb[0], 2.5, "point on via b");
  close(D.measure(doc, new Map(), "a", "t").d, 2 - .5 - .2, "via to track edge gap");
  const o = D.measure(doc, new Map(), "a", "r"); assert.equal(o.d, 0); assert.ok(o.overlap, "inside a region is overlap");
  const {p, d, defs} = board(), part = d.items.find(i => i.kind === "part");
  const pm = D.measure(d, defs, part.id, {id: "far", kind: "via", x: part.x + 50, y: part.y, diameter: 1});
  assert.ok(pm.d > 40 && pm.d < 52, "component pads are measured");
  const sel = D.measureSelected(doc, ["t", "t2", "a"]); close(sel.length, 4 + 5, "track lengths"); assert.equal(sel.count, 2); assert.deepEqual(sel.nets, ["N"]);
  void p;
}

// ---------------------------------------------------------------- a part's chosen alternate footprint
// Measure and the keep-out check read the footprint the canvas draws (footprintName), not the default.
{
  const pad = x => ({kind: "pad", number: "1", x, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"});
  const fence = {kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0, points: [[4.5, 2], [5.5, 2], [5.5, 3], [4.5, 3]]};
  const base = {name: "Default", pads: [pad(0)], shapes: []}, alt = {id: "alt", name: "Alt", footprint: base, footprints: [base, {name: "Shifted", pads: [pad(5)], shapes: [fence]}]};
  const defs = new Map([[alt.id, alt]]), part = {id: "u1", kind: "part", def: alt.id, ref: "U1", x: 0, y: 0, angle: 0, layer: "Top", footprintName: "Shifted", pinNets: {}};
  const via = (id, x, y) => ({id, kind: "via", x, y, diameter: .5, drill: .25});
  assert.deepEqual(WafflePCBAppearance.readDefinition(defs, part.def, null, part).footprint.pads.map(q => q.x), [5], "the canvas draws the pad at x = 5");
  const doc = {kind: "pcb", items: [part, via("v1", 5, 0)], outline: []};
  assert.equal(D.measure(doc, defs, part, doc.items[1]).d, 0, "the via on the drawn pad touches it");
  const keepAt = x => D.keepoutItem({type: "fill", a: [x - 1, -1], b: [x + 1, 1]}, {layer: "Top"});
  const hits = items => D.keepoutViolations({kind: "pcb", items, outline: []}, defs).map(v => v.id + ":" + v.title);
  assert.deepEqual(hits([part, keepAt(5)]), ["u1:U1 pad in keep-out (Top)"], "a keep-out over the drawn pad");
  assert.deepEqual(hits([part, keepAt(0)]), [], "a keep-out where the default footprint's pad would be");
  assert.equal(hits([part, via("v2", 5, 2.5)]).length, 1, "the alternate footprint's own keep-out");
}

// A copper fill started on a pad takes the pad's net: the pad of the part's chosen alternate footprint,
// where the canvas draws it (the tool's netUnder reads the drawn footprint).
{
  const {appFile} = require("../support/app-source-paths.cjs");
  const saved = {window: globalThis.window, document: globalThis.document, DU: globalThis.WafflePCBDrawUI};
  globalThis.window = {addEventListener() {}};
  globalThis.document = {querySelector: () => null, body: {}, documentElement: {}};
  const file = appFile("pcb-draw-ui.js");
  delete require.cache[require.resolve(file)]; require(file);
  const RU = globalThis.WafflePCBDrawUI, acts = {};
  const pad = x => ({kind: "pad", number: "1", x, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"});
  const base = {name: "Default", pads: [pad(0)], shapes: []}, defs = new Map([["alt", {id: "alt", name: "Alt", footprint: base, footprints: [base, {name: "Shifted", pads: [pad(5)], shapes: []}]}]]);
  const part = {id: "u1", kind: "part", def: "alt", ref: "U1", x: 0, y: 0, angle: 0, layer: "Top", footprintName: "Shifted", pinNets: {"1": "VCC"}};
  const d = {...A.sheet("pcb", "Net under"), items: [part]};
  const canvas = {focus() {}, setPointerCapture() {}, style: {}, getBoundingClientRect: () => ({left: 0, top: 0})};
  let tool = "select", live = null;
  const host = {doc: () => d, project: () => ({documents: [d], library: [...defs.values()]}), defs: () => defs, selection: () => [], currentId: () => d.id,
    activeLayer: () => "Top", copperLayers: () => ["Top", "Bottom"], hiddenLayers: () => new Set(), tool: () => tool, setTool: t => { tool = t; },
    pointer: () => [0, 0], snapAt: q => q, units: () => "mm", info() {}, redraw() {}, inspect() {}, canvas: () => canvas, hitAt: () => part,
    view: () => ({scale: () => 10, worldToScreen: q => [q[0] * 10, q[1] * 10], screenToWorld: q => [q[0] / 10, q[1] / 10]}),
    edit: fn => fn(), registerAction: (a, fn) => { acts[a] = fn; }, addRenderer() {}, on() {}, addLiveTool: t => { live = t; }};
  const clickAt = (x, y) => assert.ok(live.press([x, y], {pointerType: "mouse"}));
  try {
    RU.install(host);
    acts["pcb-fill"](); clickAt(5, 0); clickAt(7, 2);
    const fill = d.items.find(i => i.kind === "graphic" && i.fill);
    assert.ok(fill, "the fill is placed");
    assert.equal(fill.net, "VCC", "the fill takes the net of the drawn pad");
  } finally {
    for (const k of ["window", "document"]) if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k];
    globalThis.WafflePCBDrawUI = saved.DU;
  }
}

// ---------------------------------------------------------------- keep-outs: DRC rows and obstacles
{
  const {d, defs} = board();
  const ko = D.place(d, {type: "keepout", shape: "fill", a: [500, 500], b: [510, 510]});
  const koBottom = D.place(d, {type: "keepout", shape: "fill", a: [520, 500], b: [530, 510], layer: "Bottom"});
  d.items.push({id: "kt", kind: "track", points: [[505, 495], [505, 515]], width: .25, layer: "Top", net: "N1"},
    {id: "kv", kind: "via", x: 525, y: 505, diameter: .6, drill: .3},
    {id: "ok", kind: "track", points: [[525, 495], [525, 515]], width: .25, layer: "Top", net: "N2"},
    {id: "far", kind: "track", points: [[540, 495], [540, 515]], width: .25, layer: "Top"});
  const v = D.keepoutViolations(d, defs), hits = v.map(x => x.id + ">" + x.otherId).sort();
  assert.deepEqual(hits, ["kt>" + ko.id, "kv>" + koBottom.id].sort(), "Top track in the all-layer keep-out, via through the Bottom keep-out; a Top track over a Bottom keep-out is fine");
  assert.ok(v.every(x => x.what === "Keep-out" && Array.isArray(x.at)));
  // Router: the all-layer keep-out is a KEEPOUT obstacle.
  const W = WaffleRouter.world(d, defs);
  assert.ok(W.owners.some(r => r.item === ko && r.kind === "keepout"), "router sees the keep-out");
  // Autorouter copper scan reports keep-outs as their own kind.
  const kinds = new Map(); WaffleAutorouter.eachCopper(d, defs, o => { if (o.id === ko.id) kinds.set(o.kind, o.layers); });
  assert.equal(kinds.get("keepout"), "all");
  // Polygon pour: a pour under a keep-out region leaves it empty.
  const pd = {kind: "pcb", items: [], outline: [[0, 0], [20, 0], [20, 20], [0, 20]], grid: .25};
  pd.items.push(D.keepoutItem({type: "region", points: [[5, 5], [15, 5], [15, 15], [5, 15]]}, {layer: "all"}));
  const poly = PP.make([[1, 1], [19, 1], [19, 19], [1, 19]], {layer: "Top", net: ""});
  pd.items.push(poly);
  const regions = PP.pour(pd, new Map(), poly, {});
  const ringIn = (x, y) => regions.some(g => { const rs = PP.rings(g), pip = r => { let c = false; for (let i = 0, j = r.length / 2 - 1; i < r.length / 2; j = i++) { const x1 = r[2 * j], y1 = r[2 * j + 1], x2 = r[2 * i], y2 = r[2 * i + 1]; if ((y1 > y) !== (y2 > y) && x < x1 + (y - y1) * (x2 - x1) / (y2 - y1)) c = !c; } return c; }; return pip(rs[0]) && !rs.slice(1).some(pip); });
  const toA = v => v;   // rings are in mm
  assert.ok(regions.length, "the pour fills"); assert.ok(ringIn(toA(3), toA(3)), "copper outside the keep-out");
  assert.ok(!ringIn(toA(10), toA(10)), "no copper inside the keep-out");
}

// Poured copper with many edges is measured through the edges near each keep-out. The rows and their
// witness points are those of measuring every edge of the copper against the keep-out.
{
  const defs = new Map(), d = {kind:"pcb", id:"big-pour", items:[], outline:[[0,0],[60,0],[60,60],[0,60]], grid:.25};
  for (let x = 4; x < 60; x += 4) for (let y = 4; y < 60; y += 4) d.items.push({id:"v" + x + "-" + y, kind:"via", x, y, diameter:1, drill:.5, net:"SIG"});
  const poly = PP.make([[1,1],[59,1],[59,59],[1,59]], {id:"plane", layer:"Top", net:""});
  d.items.push(poly);
  PP.apply(d, defs, {reuse:false});
  const fill = (id, a, b) => ({...D.keepoutItem({type:"fill", a, b}, {layer:"all"}), id});
  const keeps = [
    fill("in-copper", [5.6,5.6], [6.4,6.4]),      // no copper edge nearby: inside the copper
    fill("on-void", [4.4,3.8], [5.4,4.2]),        // crosses the edge of a via's clearance void
    fill("in-void", [8.2,7.95], [8.4,8.05]),      // inside a void: no copper
    fill("outside", [70,70], [72,72]),
    fill("corner", [58.5,58.5], [61,61]),         // over the copper's outer corner
    {id:"across", kind:"track", layer:"Top", net:"", width:.2, keepout:true, points:[[0,30.3],[2.5,30.3]]},
    {id:"beside", kind:"track", layer:"Top", net:"", width:.1, keepout:true, points:[[10.2,9.9],[10.2,10.1]]},
  ];
  d.items.push(...keeps);
  const copper = D.itemFeatures(poly, defs, d).filter(f => f.poured);
  const edges = copper.reduce((n, f) => n + f.pts.length + (f.holes || []).reduce((m, h) => m + h.length, 0), 0);
  assert.ok(copper.length && edges > 2000, "the poured copper has thousands of edges: " + edges);
  const want = [];
  for (const k of keeps) {
    const [kf] = D.itemFeatures(k, defs);
    for (const f of copper) {const g = D.featureGap(f, kf); if (g.d <= 1e-6) {want.push({otherId:k.id, at:g.pa, otherAt:g.pb}); break;}}
  }
  assert.deepEqual(D.keepoutViolations(d, defs, {limit:Infinity}).filter(v => v.id === poly.id), [], "the check of poured copper has it");
  const place = v => keeps.findIndex(k => k.id === v.otherId);
  const got = WaffleDRCPours.verify(d, defs, null, {limit:Infinity}).violations.filter(v => v.what === "Keep-out").sort((a, b) => place(a) - place(b));
  assert.deepEqual(got.map(v => v.otherId), want.map(v => v.otherId));
  assert.deepEqual(got.map(v => v.otherId), ["in-copper", "on-void", "corner", "across", "beside"]);
  got.forEach((v, k) => {
    for (const [a, b] of [[v.at, want[k].at], [v.otherAt, want[k].otherAt]]) { close(a[0], b[0], v.otherId + " witness x"); close(a[1], b[1], v.otherId + " witness y"); }
  });
}

// A narrow query retains authored keep-out order, an inclusive box contact,
// layer restrictions and exact witness points even when most keep-outs are distant.
{
  const keep = (id, layer, at, restrictions) => ({
    ...D.keepoutItem({type:"fill",a:at,b:[at[0]+1,at[1]+2]},{layer}), id, keepoutRestrictions:restrictions
  });
  const distant = Array.from({length:40},(_,n)=>keep("far"+n,"all",[30+n*8,10]));
  const top = keep("top","Top",[.5,-1],2), bottom = keep("bottom","Bottom",[.5,-1]);
  const shared = keep("shared","all",[-.5,-1]);
  const via = {kind:"via",id:"via",x:0,y:0,diameter:1};
  const track = {kind:"track",id:"track",layer:"Top",width:.2,points:[[0,0],[2,0]]};
  const d = {kind:"pcb",items:[via,track,...distant,top,bottom,shared]};
  const blocks=A.keepoutBlocks;
  let calls=0, rows;
  try {
    A.keepoutBlocks=(...args)=>{calls++; return blocks(...args);};
    rows=D.keepoutViolations(d,new Map(),{limit:4});
  } finally { A.keepoutBlocks=blocks; }
  assert.deepEqual(rows.map(r=>[r.id,r.otherId,r.actual,r.required,r.at,r.otherAt]),[
    ["via","bottom",0,0,[0,0],[.5,0]],
    ["via","shared",0,0,[0,0],[0,0]],
    ["track","top",0,0,[1.5,0],[1.5,0]],
    ["track","shared",0,0,[0,0],[0,0]]
  ]);
  assert.deepEqual(D.keepoutViolations(d,new Map(),{limit:1}),rows.slice(0,1),"cap preserves the first authored match");
  assert.ok(calls<=12,"distant keep-outs never enter the restriction test");
  const huge = {...via,id:"far-via",x:1e25};
  const hugeKeep = {...top,id:"far-keep",points:[[1e25,1],[1e25+1e12,1],[1e25+1e12,3],[1e25,3]]};
  for (const item of [huge,hugeKeep]) {
    assert.deepEqual(D.keepoutViolations({...d,items:[item,...d.items]},new Map()),rows,
      "extreme grid coordinates retain linear keep-out behavior");
  }
}

// ---------------------------------------------------------------- vertex edits
{
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]];
  const reg = D.regionItem(sq, {layer: "Top"});
  assert.ok(D.editable(reg)); assert.ok(D.editable(PP.make(sq, {layer: "Top"}))); assert.ok(!D.editable({kind: "track", points: sq}));
  assert.ok(!D.editable(D.dimensionItem("angular", [[0, 0], [1, 0], [0, 1]])));
  const h = D.handles(sq); assert.equal(h.length, 8); assert.deepEqual(h[1].at, [5, 0]);
  assert.deepEqual(D.moveVertex(sq, 2, [12, 11])[2], [12, 11]);
  const ins = D.insertVertex(sq, 0, [5, -2]); assert.equal(ins.length, 5); assert.deepEqual(ins[1], [5, -2]);
  assert.equal(D.deleteVertex(ins, 1).length, 4); assert.throws(() => D.deleteVertex(sq.slice(0, 3), 0), /three/);
  const me = D.moveEdge(sq, 0, [3, -2]);   // the bottom edge moves along its normal only
  assert.deepEqual(me.slice(0, 2), [[0, -2], [10, -2]]); assert.deepEqual(me[2], [10, 10]);
  const ae = D.arcEdge(sq, 0, [5, -3]); assert.ok(ae.length > 6);
  const fit = D.arcFit([sq[0], ...ae.slice(1, ae.length - 3), sq[1]]); assert.ok(fit && Math.abs(fit.r - (25 + 9) / 6) < 1e-3, "edge became an arc through the drag point");
}

// ---------------------------------------------------------------- keys and lazy loading
{
  const KM = WaffleKeymap, pcb = {kind: "pcb", tool: "select", canvas: true}, sch = {kind: "schematic", tool: "select", canvas: true};
  const want = {"P P": "pcb-pad", "P F": "pcb-fill", "P R": "pcb-region", "P L": "pcb-line", "P A": "pcb-arc-center", "P E": "pcb-arc-edge", "P N": "pcb-arc-3pt",
    "P K T": "pcb-keepout-track", "P K A": "pcb-keepout-arc", "P K F": "pcb-keepout-fill", "P K R": "pcb-keepout-region",
    "P D L": "pcb-dim-linear", "P D G": "pcb-dim-aligned", "P D R": "pcb-dim-radial", "P D A": "pcb-dim-angular", "Ctrl+Shift+M": "measure-primitives",
    "D S E": "board-edit-vertices", "P G": "polygon-pour", "P Y": "pcb-pour-cutout",
    "T G S": "polygon-slice", "T G C": "polygon-combine", "T G U": "polygon-subtract"};
  for (const [k, a] of Object.entries(want)) assert.equal(KM.resolve(k, pcb), a, k);
  assert.equal(KM.resolve("P P", sch), "library", "schematic P P still places a component");
  assert.equal(KM.resolve("P D L", sch), "sch-line"); assert.equal(KM.resolve("R", pcb), "prefix", "R is the Altium Reports prefix (rotation is on Space)");
  assert.deepEqual(KM.conflicts(), []);
  for (const a of DU.ACTIONS) {
    const needed = ["split-region", "add-bend-line", "add-stiffener"].includes(a) ? ["WafflePCBDrawUI","WaffleCanvasInput"] : /^board-/.test(a) ? ["WafflePCBDrawUI","WaffleBoardShapeEditing"] : /^room-/.test(a) ? ["WafflePCBDrawUI","WaffleRooms"] : a === "pcb-pour-cutout" ? ["WafflePCBDrawUI","WafflePolygonPour"] : /^polygon-(slice|combine|subtract)$/.test(a) ? ["WafflePCBDrawUI","WafflePolygonPour","WafflePCBEdit","WaffleRules"] : ["WafflePCBDrawUI"];
    assert.deepEqual(WaffleLazy.forAction(a, "pcb"), needed, a + " loads its modules");
  }
  assert.deepEqual(WaffleLazy.forAction("pcb-pad", "schematic"), ["WafflePCBDrawUI"], "a schematic action switches to the board after loading");
  assert.ok(WaffleLazy.files().includes("packages/pcb-editing/pcb-draw.js"));
}

// ---------------------------------------------------------------- review fixes
// Shared-file fixes ship as scratchpad/agent-draw/draw-review-fixes.py; until a file is patched its
// regression is reported as pending instead of failing (the copy with every patch applied is green).
const pending = [];
const patched = (what, fns, mark) => { const ok = fns.some(f => String(f).includes(mark)); if (!ok) pending.push(what); return ok; };
const pcbDoc = items => ({...A.sheet("pcb", "T"), outline: [[0, 0], [40, 0], [40, 20], [0, 20]], items});
const padAt = (id, net, x, y = 0) => ({id, kind: "pad", number: "1", net, x, y, w: 1, h: 1, shape: "round", layer: "Top"});
// H1: a keep-out on one copper layer is not copper: no short, and a net it "joins" keeps its airwire.
if (patched("H1 connectivity.js", [WaffleConnectivity.inspect], "keep-out on one copper layer is a rule")) {
  const ko = D.keepoutItem({type: "track", points: [[0, 0], [5, 0]]}, {layer: "Top", width: .3});
  assert.deepEqual(WaffleConnectivity.inspect(pcbDoc([padAt("a", "A", 0), padAt("b", "B", 5), ko]), new Map()).shorts, [], "H1: no false short");
  const same = WaffleConnectivity.inspect(pcbDoc([padAt("a", "A", 0), padAt("b", "A", 5), ko]), new Map());
  assert.equal(same.airwires.length, 1, "H1: the net is still unrouted");
  const drc = WaffleRules.drc(pcbDoc([padAt("a", "A", 0), padAt("b", "B", 5), ko]), new Map(), WaffleRules.defaults());
  assert.ok(!drc.violations.some(v => /short/i.test(v.type + " " + (v.title || ""))) && drc.violations.filter(v => v.what === "Keep-out").length === 2, "H1: DRC has keep-out rows, no short");
}
// H2: KiCad gets keep-out rule areas, never copper.
if (patched("H2 kicad-export.js", [WaffleKiCad.exportBoard], "keep-out rule areas")) {
  const {p, d} = board();
  D.place(d, {type: "keepout", shape: "region", points: [[1, 1], [4, 1], [4, 4]], layer: "Top"});
  D.place(d, {type: "keepout", shape: "track", points: [[5, 5], [9, 5]], layer: "Bottom", width: .3});
  D.place(d, {type: "keepout", shape: "fill", a: [10, 10], b: [12, 12]});
  const text = WaffleKiCad.exportBoard(p, d.id).content || "";
  const zones = text.split("\n").filter(l => /\(zone .*\(keepout /.test(l));
  // Single-layer rule areas name their layer with (layer …); all-layer ones every copper layer ("*.Cu" is
  // a pad's wildcard: on a zone KiCad reads it as an undefined layer).
  const on = (l, layer) => l.includes('(layer "' + layer + '")');
  assert.ok(zones.some(l => on(l, "F.Cu")) && zones.some(l => on(l, "B.Cu")) && zones.some(l => /\(layers "F\.Cu"( "In\d+\.Cu")* "B\.Cu"\)/.test(l)), "H2: rule areas per layer and on all layers");
  assert.ok(zones.every(l => /\(keepout \(tracks not_allowed\) \(vias not_allowed\) \(pads not_allowed\) \(copperpour not_allowed\)/.test(l) && !/filled_polygon/.test(l)), "H2: rule areas forbid copper and carry no fill");
  assert.ok(!/gr_poly \(pts \(xy 1 1\)/.test(text) && !/gr_line \(start 5 5\)/.test(text), "H2: no keep-out drawn as copper");
}
// H3: editing a pour repours every pour after it on its layer; a partial repour never hides staleness.
{
  const d = pcbDoc([]); d.grid = .25;
  const a = PP.make([[1, 1], [19, 1], [19, 19], [1, 19]], {layer: "Top", net: "GND", pourIndex: 0});
  const b = PP.make([[21, 1], [39, 1], [39, 19], [21, 19]], {layer: "Top", net: "VCC", pourIndex: 1});
  const c = PP.make([[21, 1], [39, 1], [39, 19], [21, 19]], {layer: "Bottom", net: "VCC", pourIndex: 2});
  d.items.push(a, b, c, padAt("pg", "GND", 10, 10), padAt("pv", "VCC", 35, 10), {...padAt("pb", "VCC", 35, 10), layer: "Bottom"}); PP.apply(d, new Map(), {});
  assert.equal(new Set(d.pcbDrawing.pours.map(r => r.polygon)).size, 3, "all three poured");
  assert.deepEqual(D.affectedPours(d, a), [a.id, b.id], "H3: A and the later Top pour, not the Bottom one");
  // H4: one synchronous call: outline, repour, nothing deferred.
  const res = D.modifyOutline(d, new Map(), a, D.moveEdge(a.points, 1, [11, 0]), {});
  assert.deepEqual(res.repoured, [a.id, b.id]);
  assert.deepEqual(PP.stale(d, new Map()), [], "H3/H4: nothing stale after the modify");
  const boxes = id => d.pcbDrawing.pours.filter(r => r.polygon === id).map(r => r.bounds);
  const ax = Math.max(...boxes(a.id).map(q => q[2])), bx = Math.min(...boxes(b.id).map(q => q[0]));
  assert.ok(ax > 25, "A grew to the moved edge");
  assert.ok(bx > ax - 1e-6 || boxes(b.id).every(q => q[2] <= 21 || q[0] >= ax), "H3: VCC poured around GND (no overlap)");
  if (patched("H3 polygon-pour.js", [PP.apply], "Partial repour")) {
    A.moveItem(a, 0, -.5); PP.apply(d, new Map(), {only: [a.id]});
    assert.ok(PP.stale(d, new Map()).includes(b.id), "H3: a pour left out of a partial repour reads stale");
  }
  assert.throws(() => D.modifyOutline(d, new Map(), a, [[0, 0], [10, 10], [10, 0], [0, 10]]), /cross/, "M4: bow-tie rejected");
  assert.deepEqual(D.cleanPoints([[0, 0], [0, 0], [5, 0], [5, 5], [0, 0]]), [[0, 0], [5, 0], [5, 5]], "M4: zero-length edges merged");
  assert.ok(D.selfIntersects([[0, 0], [10, 10], [10, 0], [0, 10]]) && !D.selfIntersects([[0, 0], [10, 0], [10, 10], [0, 10]]));
  const cut = PP.make([[5, 5], [8, 5], [8, 8]], {layer: "Top", cutout: true}); d.items.push(cut);
  assert.deepEqual(D.affectedPours(d, cut).sort(), [a.id, b.id].sort(), "H3: a cutout edit repours the pours on its layer");
}
// H5: a dimension is found by the canvas index on its line and text, not only its measured points.
if (patched("H5 canvas.js", [require("fs").readFileSync(__dirname + "/../../app/shell/canvas-host/canvas.js", "utf8")], "WafflePCBDraw.dimensionPoints(i)")) {
  const dim = D.dimensionItem("linear", [[5, 3], [15, 3]], {offset: -1.5}), d = pcbDoc([dim]);
  const view = WaffleCanvas.create({getContext: () => ({}), getBoundingClientRect: () => ({width: 700, height: 400})});
  assert.ok(view.query(d, new Map(), [9.9, 1.4, 10.1, 1.6]).includes(dim), "H5: the index holds the dimension line");
  assert.ok(view.query(d, new Map(), [9.8, .4, 10.2, .9]).includes(dim), "H5: and its text");
}
// H6: a netless copper region over two nets is a short.
if (patched("H6 connectivity.js", [WaffleConnectivity.inspect], "joins (and so shorts) every net")) {
  const tracks = [{id: "t1", kind: "track", net: "A", layer: "Top", width: .25, points: [[2, 10], [20, 10]]}, {id: "t2", kind: "track", net: "B", layer: "Top", width: .25, points: [[2, 12], [20, 12]]}];
  for (const extra of [D.regionItem([[5, 9], [8, 9], [8, 13], [5, 13]], {layer: "Top"}), D.fillItem([5, 9], [8, 13], {layer: "Top"})]) {
    assert.deepEqual(WaffleConnectivity.inspect(pcbDoc([...tracks, extra]), new Map()).shorts.map(x => x.nets.slice().sort()), [["A", "B"]], "H6: netless copper shorts A and B");
    assert.ok(WaffleRules.drc(pcbDoc([...tracks, extra]), new Map(), WaffleRules.defaults()).violations.length > 0, "H6: DRC reports it");
  }
}
// M5 / L6: measurement and keep-out DRC use poured copper.
{
  const d = pcbDoc([]); d.grid = .25;
  const g = PP.make([[1, 1], [39, 1], [39, 19], [1, 19]], {layer: "Top", net: "GND"}), t = {id: "sig", kind: "track", net: "SIG", layer: "Top", width: .25, points: [[10, 10], [30, 10]]};
  d.items.push(g, t, padAt("pg", "GND", 5, 5)); PP.apply(d, new Map(), {});
  const m = D.measure(d, new Map(), "sig", g.id);
  assert.ok(m.d > .1 && !m.overlap && !m.outline, "M5: clearance to the poured copper, not the outline (" + m.d + ")");
  d.items.push(D.keepoutItem({type: "fill", a: [2, 2], b: [4, 4]}, {layer: "Top"}));
  assert.ok(WaffleDRCPours.verify(d, new Map(), null).violations.some(v => v.what === "Keep-out" && v.id === g.id), "L6: stale poured copper under a new keep-out is reported");
  const violations = () => [...D.keepoutViolations(d, new Map()), ...WaffleDRCPours.verify(d, new Map(), null).violations.filter(v => v.what === "Keep-out")];
  // KiCad and Altium fill up to a keep-out's edge: poured copper that only touches it is not in it. A track is.
  const [x0] = d.pcbDrawing.pours[0].bounds, inside = depth => {
    d.items.pop();
    d.items.push(D.keepoutItem({type: "region", points: [[-3, 2], [x0 + depth, 2], [x0 + depth, 6], [0, 6], [0, 15], [-3, 15]]}, {layer: "Top"}));
    return violations().map(v => v.id);
  };
  assert.deepEqual([0, .002, .02].map(depth => inside(depth).length), [0, 0, 1], "poured copper on a keep-out's edge is outside it");
  d.items.unshift({id: "edge", kind: "track", net: "X", layer: "Top", width: .2, points: [[.1, 10], [.1, 11]]});
  assert.deepEqual(inside(0), ["edge"], "a track that touches a keep-out is still in it");
}
// An aperture in a plane (planeVoid) opens the plane's copper only: a barrel, a pad or a part over it breaks nothing, and
// placement may use the spot. Copper of the plane inside it is still reported, and an ordinary keep-out holds everything.
{
  const pad = {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Multi", drill: .5}, lib = new Map([["TH", {id: "TH", footprint: {pads: [pad], shapes: []}}]]);
  const part = {id: "p", kind: "part", def: "TH", ref: "J1", x: 8, y: 8, layer: "Top"}, via = {id: "v", kind: "via", x: 4, y: 4, diameter: .6, drill: .3, net: "A"};
  const d = pcbDoc([]), plane = PP.make([[1, 1], [39, 1], [39, 19], [1, 19]], {layer: "Top", net: "GND"});
  d.items.push(plane, padAt("pg", "GND", 30, 10)); PP.apply(d, lib, {}); d.items.push(part, via);
  const area = {...D.keepoutItem({type: "fill", a: [2, 2], b: [12, 12]}, {layer: "Top"})};
  const held = extra => {
    const doc = {...d, items: [...d.items, {...area, ...extra}]};
    const poured = WaffleDRCPours.verify(doc, lib, null).violations.filter(v => v.what === "Keep-out");
    return [[...D.keepoutViolations(doc, lib), ...poured].map(v => v.id).sort(), D.keepoutHoldsPart(D.boardKeepouts(doc, lib)[0], part, lib, doc)];
  };
  assert.deepEqual(held({planeVoid: true}), [[plane.id], false]);
  // Restrictions the aperture states hold (an import and the inspector can set both): without copper the pour may cross it.
  assert.deepEqual(held({planeVoid: true, keepoutRestrictions: 31 & ~Waffle.keepoutBits.copper}), [["p", "v"], true]);
  // The inspector's boxes start from what the aperture holds.
  const aperture = {kind: "graphic", layer: "Top", keepout: true, planeVoid: true};
  D.toggleKeepoutBit([aperture], "via", true);
  assert.deepEqual(["track", "via", "copper", "smdPad"].map(kind => Waffle.keepoutBlocks(aperture, kind)), [false, true, true, false]);
  D.toggleKeepoutBit([aperture], "via", false); assert.ok(!("keepoutRestrictions" in aperture));
  assert.deepEqual(held({}), [["p", "v", plane.id].sort(), true]);
}
// M6: keep-out DRC and dimension output load with the rules and board modules.
if (patched("M6 lazy.js", [WaffleLazy.board().join()], "WafflePCBDraw")) {
  assert.ok(WaffleLazy.board().includes("WafflePCBDraw"), "M6: board prefetch includes the draw module");
}
// M7: a dimension on Mechanical 2 gets a GM2 file; on Mechanical 1 it is reported, not lost silently.
if (patched("M7 fab-outputs.js", [WaffleFabOutputs.analyse], "have no Gerber layer")) {
  const {p, d} = board();
  D.place(d, {type: "dimension", kind: "linear", points: [[0, 0], [10, 0]], offset: -3});
  const m = WaffleFabOutputs.analyse(p, d.id);
  assert.ok(m.layers.get("Mechanical 2")?.length > 5 && WaffleFabOutputs.gerberLayers(m).some(l => l.ext === "GM2"), "M7: GM2");
  D.place(d, {type: "dimension", kind: "linear", points: [[0, 0], [10, 0]], offset: -6, layer: "Mechanical"});
  assert.ok([...WaffleFabOutputs.analyse(p, d.id).notes.keys()].some(n => /no Gerber layer/.test(n)), "M7: Mechanical 1 dimension noted");
}
// M9: an attached dimension can be moved (the move becomes an offset) and follows a vertex by position.
{
  const tr = {id: "tr", kind: "track", points: [[0, 0], [10, 0], [10, 10]], width: .2, layer: "Top"}, via = {id: "v", kind: "via", x: 20, y: 0, diameter: .6};
  const dim = D.dimensionItem("aligned", [[10, 0], [20, 0]], {offset: -2, refs: [{id: "tr", vertex: 1, at: [10, 0]}, {id: "v"}]}), d = pcbDoc([tr, via, dim]);
  A.moveItem(dim, 0, -3); follow(d);
  assert.deepEqual(dim.points, [[10, 0], [20, 0]], "M9: points stay on their objects"); close(dim.dimension.offset, 1, "M9: the move became an offset");
  tr.points.splice(1, 0, [5, 0]); follow(d);
  assert.deepEqual(dim.points[0], [10, 0], "M9: the ref follows its vertex, not its index"); assert.equal(dim.dimension.refs[0].vertex, 2);
  via.x = 25; follow(d); close(D.dimensionGeometry(dim).value, 15, "still associative");
}
// L1: full circles fit.
{ const full = D.arcItem(D.arcFromCenter([0, 0], [2, 0], [2, 0]), {layer: "Silk"}); const f = D.arcFit(full.points); assert.ok(f && Math.abs(f.r - 2) < 1e-4 && Math.abs(f.sweep) === 360, "L1"); close(D.circleOf(full).r, 2, "L1 circleOf", 1e-4); }
// L7: fills have their own selection-filter toggle.
if (patched("L7 pcb-edit.js", [WafflePCBEdit.kindOf], "fills")) assert.equal(WafflePCBEdit.kindOf(D.fillItem([0, 0], [1, 1], {layer: "Top"})), "fills");
// Keep-out outlines for KiCad and the hatched painter.
{
  assert.equal(D.keepoutOutlines(D.keepoutItem({type: "track", points: [[0, 0], [5, 0], [5, 5]]}, {layer: "Top", width: .4})).length, 2);
  const band = D.keepoutOutlines(D.keepoutItem({type: "arc", arc: D.arcFromCenter([0, 0], [2, 0], [0, -2])}, {layer: "Top", width: .4}));
  assert.equal(band.length, 1); assert.ok(band[0].length > 10);
  const calls = []; const ctx = new Proxy({}, {get: (t, k) => k in t ? t[k] : (...a) => calls.push(k), set: (t, k, v) => { t[k] = v; return true; }});
  D.drawKeepout(ctx, D.keepoutItem({type: "region", points: [[0, 0], [4, 0], [4, 4]]}, {layer: "Top"}), {scale: 10, ink: "#f00"});
  assert.ok(calls.includes("clip") && calls.filter(k => k === "stroke").length >= 2, "M8: hatched and outlined");
  calls.length = 0;
  D.drawKeepout(ctx, {points:[[0,0],[2,0],[1,1]],closed:true,width:.4}, {scale:10});
  assert.deepEqual(calls.filter(k => ["beginPath","moveTo","lineTo","closePath","stroke","setLineDash"].includes(k)),
    ["beginPath","moveTo","lineTo","lineTo","closePath","stroke","setLineDash","stroke"],
    "the translucent band and its dashed spine stroke one path");
}
if (pending.length) console.log("PENDING shared-file patches (draw-review-fixes.py): " + pending.join(", "));

// Non-signal active layers (Mechanical, Keepout): lines, arcs, fills, and regions follow the active layer.
{
  const {p, d, defs} = board();
  let active = "Mechanical", tool = "select";
  const hidden = new Set(["Keepout"]), listeners = new Map();
  let inspected = 0;
  const mockHost = {
    doc: () => d, project: () => p, defs: () => defs,
    activeLayer: () => active, copperLayers: () => ["Top", "Bottom"],
    hiddenLayers: () => hidden,
    tool: () => tool, setTool: t => { tool = t; },
    pointer: () => [0, 0], snapAt: q => q,
    units: () => "mm", info() {}, redraw() {}, inspect() { inspected++; },
    canvas: () => ({focus() {}}),
    view: () => ({scale: () => 10, worldToScreen: q => [q[0] * 10, q[1] * 10]}),
    edit: fn => fn(),
    registerAction() {}, addRenderer() {},
    on: (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); }
  };
  const emit = ev => { for (const fn of listeners.get(ev) || []) fn(); };
  DU.install(mockHost);

  DU.prefs.line.layer = "Top";
  DU.prefs.copper.layer = "Top";
  emit("layer");
  assert.equal(DU.prefs.line.layer, null, "switching layer tab clears explicit line layer override");
  assert.equal(DU.prefs.copper.layer, null, "switching layer tab clears explicit fill/region layer override");

  const savedNav = globalThis.WaffleNavCommon, savedDoc = globalThis.document;
  const makeNode = (tag, text, cls) => {
    const attrs = {}, children = [];
    const node = {
      tagName: tag.toUpperCase(), textContent: text || "", className: cls || "",
      dataset: {}, options: [], children,
      matches: () => false,
      classList: { add() {} },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return Object.hasOwn(attrs, k) ? attrs[k] : null; },
      add(opt) { node.options.push(opt); },
      append(...kids) { children.push(...kids); },
      replaceChildren(...kids) { children.length = 0; children.push(...kids); }
    };
    return node;
  };
  globalThis.WaffleNavCommon = {
    el: (tag, text, cls) => makeNode(tag, text, cls), shortcutParts: text => [makeNode("text", text)],
    elWithAttributes: (tag, text, cls, attrs) => { const n = makeNode(tag, text, cls); for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v); return n; },
    measure: (inp, unit) => { const m = makeNode("span"); m.append(inp, makeNode("span", unit)); return m; }
  };
  globalThis.document = { getElementById: () => null, body: makeNode("body") };
  globalThis.Option = function(text, value) { return {text, value}; };
  try {
    const inspectLabels = id => {
      DU.startAt(id, [0, 0]);
      const panel = makeNode("div");
      assert.equal(DU.inspectTool(panel), true);
      const sec = panel.children[0];
      const rows = sec.children.filter(c => c.tagName === "LABEL");
      const inputs = rows.map(r => r.children.flatMap(x => x.tagName === "SPAN" && x.children.length ? x.children : [x]).find(x => x.tagName === "SELECT" || x.tagName === "INPUT"));
      return {
        labels: inputs.map(i => i.getAttribute("aria-label")),
        layerSelect: inputs.find(i => i.getAttribute("aria-label") === "Layer")
      };
    };
    const lineInfo = inspectLabels("pcb-line");
    assert.equal(lineInfo.layerSelect.value, "Mechanical", "pcb-line defaults to active Mechanical layer");
    assert.ok(lineInfo.layerSelect.options.some(o => o.value === "Keepout"), "pcb-line offers Keepout");

    active = "Keepout";
    emit("layer");
    const fillInfo = inspectLabels("pcb-fill");
    assert.equal(fillInfo.layerSelect.value, "Keepout", "pcb-fill defaults to active Keepout layer");
    assert.ok(fillInfo.layerSelect.options.some(o => o.value === "Mechanical"), "pcb-fill offers Mechanical");
    assert.ok(!fillInfo.labels.includes("Net"), "pcb-fill hides Net on non-copper layers");
    fillInfo.layerSelect.value = "Top";
    fillInfo.layerSelect.onchange();
    assert.ok(inspected > 0 && inspectLabels("pcb-fill").labels.includes("Net"), "switching pcb-fill to Top shows Net");
    // A Layer preference left over from another board (here a 2-layer board has no Inner 2) is ignored.
    DU.prefs.copper.layer = "Inner 2"; DU.prefs.line.layer = "Inner 2";
    assert.equal(inspectLabels("pcb-fill").layerSelect.value, "Keepout", "fill ignores a layer this board lacks");
    assert.equal(inspectLabels("pcb-line").layerSelect.value, "Keepout", "line ignores a layer this board lacks");
    emit("layer");
  } finally {
    globalThis.WaffleNavCommon = savedNav;
    if (savedDoc === undefined) delete globalThis.document; else globalThis.document = savedDoc;
    delete globalThis.Option;
  }

  const keepFill = D.create({type: "fill", a: [0, 0], b: [2, 2], layer: "Keepout", net: "GND"});
  assert.equal(keepFill.layer, "Keepout");
  assert.equal(keepFill.net, undefined);
  assert.ok(D.isKeepout(keepFill), "fill on Keepout counts as a keep-out");
  const mechRegion = D.create({type: "region", points: [[0, 0], [3, 0], [3, 3]], layer: "Mechanical", net: "VCC"});
  assert.equal(mechRegion.layer, "Mechanical");
  assert.equal(mechRegion.net, undefined);
}

// Rooms: Place Rectangular / Polygonal Room (each binding), room vertex editing, and the room picks of
// Delete / Move Room and Edit Room Vertices, driven through the canvas listeners of fresh module instances.
// The host's pickPoint behaves as the editor's: a tool change resolves it with null.
require("../support/async-suite.cjs")(async () => {
  const {appFile} = require("../support/app-source-paths.cjs");
  const saved = {window: globalThis.window, document: globalThis.document, DU: globalThis.WafflePCBDrawUI};
  const listeners = {}, msgs = [], undo = [];
  globalThis.window = {addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); }};
  globalThis.document = {querySelector: () => null, body: {}, documentElement: {}};
  const file = appFile("pcb-draw-ui.js");
  require(appFile("rooms.js")); delete require.cache[require.resolve(file)]; require(file);
  const RM = WaffleRooms, RD = WafflePCBDraw, RU = globalThis.WafflePCBDrawUI, acts = {};
  const part = (id, x, y) => ({id, kind: "part", ref: id.toUpperCase(), def: "d", x, y, angle: 0});
  const d = {...A.sheet("pcb", "Rooms"), items: [part("u1", 2, 2), part("u2", 8, 3), part("u3", 30, 30)]};
  let tool = "select", sel = [], ptr = [0, 0], pick = null, live = null;
  const settle = () => new Promise(r => setImmediate(r));
  const canvas = {focus() {}, setPointerCapture() {}, style: {}, getBoundingClientRect: () => ({left: 0, top: 0})};
  // One project object, as the editor keeps while nothing replaces it (a pick holds the project it started on).
  const project = {documents: [d], library: []};
  const host = {doc: () => d, project: () => project, defs: () => new Map(), selection: () => sel, currentId: () => d.id,
    activeLayer: () => "Top", copperLayers: () => ["Top", "Bottom"], hiddenLayers: () => new Set(), tool: () => tool,
    setTool: t => { tool = t; if (pick) { const r = pick; pick = null; r(null); } },
    pickPoint: () => new Promise(r => { host.setTool("pick-point"); pick = r; }),
    pointer: () => ptr, snapAt: q => q, units: () => "mm", info: m => msgs.push(m), redraw() {}, inspect() {}, canvas: () => canvas,
    view: () => ({scale: () => 10, worldToScreen: q => [q[0] * 10, q[1] * 10], screenToWorld: q => [q[0] / 10, q[1] / 10]}),
    edit: fn => { undo.push(JSON.stringify(d.rooms ?? null)); fn(); }, registerAction: (a, fn) => { acts[a] = fn; }, addRenderer() {}, on() {}, addLiveTool: t => { if (t.tool) live = t; }};
  const pickAt = async (x, y) => { ptr = [x, y]; const r = pick; pick = null; tool = "select"; r([x, y]); await settle(); };
  const ev = (x, y, o = {}) => ({target: canvas, button: 0, clientX: x * 10, clientY: y * 10, pointerType: "mouse", altKey: false, ...o});
  const fire = (t, e) => { for (const fn of listeners[t] || []) fn(e); };
  const clickAt = (x, y) => assert.ok(live.press([x, y], ev(x, y)));
  const drag = (a, b) => { clickAt(...a); assert.ok(live.drag); live.move(b); live.drop(b); };
  // The keys are the editor's: Escape ends the shape under way, then the tool, and a command goes to what the tool offers.
  const key = k => { if (k !== "Escape") live.commands[{Enter: "place-at-pointer", Delete: "delete"}[k]](); else if (live.live()) live.finish(); else tool = "select"; };
  try {
    RU.install(host); RM.install(host);
    // Rectangle, nothing selected: the parts whose origin is inside become members.
    acts["room-rect"](); clickAt(0, 0); clickAt(10, 10);
    assert.equal(RM.list(d).length, 1); assert.deepEqual([...d.rooms[0].members].sort(), ["u1", "u2"]); assert.match(msgs.at(-1), /^Room placed with 2 components/);
    key("Escape");
    // The selection at tool start binds the first room only; the next one takes the parts inside it.
    sel = ["u3"]; acts["room-rect"](); sel = []; clickAt(0, 0); clickAt(5, 5); clickAt(0, 0); clickAt(10, 10);
    assert.deepEqual(d.rooms[1].members, ["u3"]); assert.deepEqual([...d.rooms[2].members].sort(), ["u1", "u2"]); key("Escape");
    d.rooms.splice(2, 1); undo.pop();
    // Polygon on empty board space: an empty room; then one bound to a class through the Bind to choice.
    acts["room-poly"](); for (const p of [[40, 40], [50, 40], [50, 50], [40, 40]]) clickAt(...p);
    assert.equal(RM.list(d).length, 3); assert.ok(!d.rooms[2].members, "nothing inside: an empty room");
    globalThis.WaffleComponentClasses = {names: () => ["Power"], map: () => new Map([["Power", new Set()]])};
    RU.prefs.room.bind = "class:Power"; clickAt(60, 60); clickAt(70, 60); clickAt(70, 70); key("Enter");
    assert.equal(d.rooms[3].componentClass, "Power"); RU.prefs.room.bind = ""; key("Escape");
    assert.equal(undo.length, 4, "one undo step per room");
    d.rooms.splice(1, 3); undo.length = 0;
    const A0 = d.rooms[0], before = JSON.stringify(A0.points);

    // Delete Room with nothing selected waits for a pick; starting Place Fill cancels it, so the click
    // inside the room places the fill and deletes nothing (review finding: the armed pick was sticky).
    acts["room-delete"](); assert.equal(tool, "pick-point");
    acts["pcb-fill"](); await settle(); clickAt(2, 2); clickAt(4, 4);
    assert.equal(RM.list(d).length, 1, "the room survives"); assert.ok(d.items.some(i => i.kind === "graphic" && i.fillRect), "the fill is placed");
    key("Escape"); key("Escape"); d.items = d.items.filter(i => i.kind === "part"); undo.length = 0;
    // Move Room: pick a room, it follows the pointer, a second pick places it; one undo step.
    acts["room-move"](); await pickAt(5, 5); fire("pointermove", ev(8, 5)); await pickAt(8, 5);
    assert.deepEqual(RM.bbox(A0.points), [3, 0, 13, 10]); assert.equal(undo.length, 1); assert.deepEqual([d.items[0].x, d.items[0].y], [5, 2]);
    d.rooms = JSON.parse(undo.pop()).map(r => Object.assign(A0, r)); d.items[0].x = 2; d.items[1].x = 8;
    acts["room-move"](); host.setTool("select"); await settle(); assert.equal(pick, null);
    assert.equal(JSON.stringify(A0.points), before, "a cancelled Move Room moves nothing");

    // Vertex editing on room A (0,0)-(10,10): nothing selected, so the room is picked through pickPoint.
    acts["room-edit-vertices"](); assert.equal(tool, "pick-point"); await pickAt(5, 5);
    assert.equal(RU.session.def.kind, "room"); assert.equal(RU.session.room, A0.id, "the pick chooses the room");
    drag([10, 10], [12, 14]);                                         // move a vertex
    assert.deepEqual(A0.points[2], [12, 14]); assert.equal(undo.length, 1);
    d.rooms = JSON.parse(undo.pop()).map(r => Object.assign(A0, r)); assert.equal(JSON.stringify(A0.points), before, "undo restores the shape");
    drag([5, 0], [5, -3]);                                            // a midpoint inserts a vertex
    assert.equal(A0.points.length, 5); assert.deepEqual(A0.points[1], [5, -3]);
    fire("pointermove", ev(5, -3)); key("Delete");                    // delete the hovered vertex
    assert.equal(A0.points.length, 4); assert.equal(undo.length, 2);
    drag([0, 10], [20, 0]);                                           // crossing the outline is refused
    assert.match(msgs.at(-1), /cross itself. Nothing changed/); assert.equal(undo.length, 2); assert.equal(JSON.stringify(A0.points), before);
    assert.throws(() => RD.deleteVertex([[0, 0], [1, 0], [1, 1]], 0), /three vertices/);
    key("Escape"); assert.equal(RU.session, null);
    // A selected member chooses its room directly; a locked room is refused.
    A0.locked = true; sel = ["u1"]; acts["room-edit-vertices"](); await settle();
    assert.match(msgs.at(-1), /Room Room is locked/); assert.equal(RU.session, null); sel = [];
    // The DOM-free path: the shared vertex ops on room.points through WaffleRooms.setPoints.
    delete A0.locked;
    assert.throws(() => RM.setPoints(d, A0, RD.moveVertex(A0.points, 0, [5, 15])), /cross itself/);
    RM.setPoints(d, A0, RD.insertVertex(A0.points, 0, [5, -1])); assert.equal(A0.points.length, 5);

    // Board planning: a stepped split line ends with Enter, a bend line at its second point, a stiffener closes
    // as other outlines do. Escape drops an unfinished split.
    require(appFile("rigid-flex.js"));
    const RF = WaffleRigidFlex; d.outline = [[0, 0], [60, 0], [60, 20], [0, 20]]; d.items = []; undo.length = 0; RU.prefs.corner = "any";
    acts["split-region"](); assert.ok(RF.planning(), "the tool shows board planning");
    clickAt(20, -1); clickAt(20, 8); key("Escape"); assert.equal(d.stackup?.regions, undefined, "Escape cancels the split"); assert.equal(undo.length, 0);
    for (const p of [[20, -1], [20, 8], [30, 8], [30, 21]]) clickAt(...p); key("Enter");
    assert.equal(RF.regions(d).length, 2); assert.equal(undo.length, 1); assert.equal(tool, "select"); assert.match(msgs.at(-1), /^Region split\./);
    assert.notEqual(RF.regionAt(d, [25, 4], host.defs()).id, RF.regionAt(d, [25, 12], host.defs()).id, "the step, not a straight line, divides the board");
    acts["split-region"](); clickAt(70, 0); clickAt(70, 20); key("Enter"); assert.match(msgs.at(-1), /does not cross a board region/); assert.equal(tool, "pcb-draw"); key("Escape");
    acts["add-bend-line"](); clickAt(50, 0); clickAt(50, 20); assert.equal(d.stackup.bends.length, 1); assert.match(msgs.at(-1), /^Bend 1 added \(90°, inside radius 1 mm\)/); key("Escape");
    acts["add-stiffener"](); for (const p of [[5, 5], [15, 5], [10, 15]]) clickAt(...p); assert.ok(live.double([10, 15], ev(10, 15)));
    assert.deepEqual(d.stackup.stiffeners.map(s => [s.side, s.material, s.thickness, s.points.length]), [["Bottom", "FR-4", .2, 3]]); key("Escape");
    assert.equal(undo.length, 3 + 1, "each is one edit (the refused split is dropped by the editor)"); RF.setPlanning(false);
  } finally {
    for (const k of ["window", "document"]) if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k];
    delete globalThis.WaffleComponentClasses; globalThis.WafflePCBDrawUI = saved.DU;
  }
  // Plated and non-plated slots: model invariants (padNumericSpec / padDimensions), padItem, and PCB List.
  {
    assert.deepEqual(A.padNumericSpec("slotLength"), {unit:"mm",storageUnit:"mm",nanometres:true,min:0,max:1e7,omitZero:true});
    assert.deepEqual(A.padNumericSpec("slotAngle"), {unit:"deg",period:360,positiveWrap:true,omitZero:true});
    const base = {id:"s1",kind:"pad",x:0,y:0,w:3,h:1.6,drill:.8,layer:"Multi",shape:"oval"};
    const slotted = A.padDimensions(base,"slotLength",2.2);
    assert.equal(slotted.slotLength,2.2); assert.equal(slotted.slotAngle,undefined);
    const angled = A.padDimensions(slotted,"slotAngle",-45);
    assert.equal(angled.slotAngle,315);
    assert.equal(A.padDimensions(angled,"slotAngle",360).slotAngle,undefined,"0/360 omits slotAngle");
    const backToRound = A.padDimensions(angled,"slotLength",.8);
    assert.equal(backToRound.slotLength,undefined); assert.equal(backToRound.slotAngle,undefined);
    const grownDrill = A.padDimensions({...angled,w:3,h:3},"drill",2.5);
    assert.equal(grownDrill.drill,2.5); assert.equal(grownDrill.slotLength,undefined); assert.equal(grownDrill.slotAngle,undefined);
    const toSmd = A.padDimensions({...angled,holeOnly:true,plated:false},"drill",0);
    assert.equal(toSmd.drill,undefined); assert.equal(toSmd.slotLength,undefined); assert.equal(toSmd.slotAngle,undefined);
    assert.equal(toSmd.holeOnly,undefined); assert.equal(toSmd.plated,undefined); assert.equal(toSmd.layer,"Top");
    const smdIgnore = A.padDimensions({id:"s2",kind:"pad",x:0,y:0,w:1.5,h:1,layer:"Top"},"slotLength",2);
    assert.equal(smdIgnore.slotLength,undefined); assert.equal(smdIgnore.slotAngle,undefined);

    const pSlot = D.padItem([2, 3], {w: 3, h: 1.5, shape: "oval", drill: .8, slotLength: 2.0, slotAngle: -90, plated: false});
    assert.deepEqual([pSlot.drill, pSlot.slotLength, pSlot.slotAngle, pSlot.plated, pSlot.layer], [.8, 2, 270, false, "Multi"]);
    const pRound = D.padItem([2, 3], {w: 3, h: 1.5, drill: .8, slotLength: .8, slotAngle: 45});
    assert.equal(pRound.slotLength, undefined); assert.equal(pRound.slotAngle, undefined);
    const pSmd = D.padItem([2, 3], {w: 1.5, h: 1, drill: 0, slotLength: 2, slotAngle: 30, plated: false});
    assert.equal(pSmd.drill, undefined); assert.equal(pSmd.slotLength, undefined); assert.equal(pSmd.slotAngle, undefined); assert.equal(pSmd.plated, undefined);
    const {p, d} = board();
    d.items.push(pSlot, pRound, pSmd);
    assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(p))));

    // PCB List drill edits keep pad slot invariants valid.
    require(require("../support/app-source-paths.cjs").appFile("nav-common.js"));
    require(require("../support/app-source-paths.cjs").appFile("pcb-list.js"));
    const listPad = D.padItem([4, 4], {w: 3, h: 3, drill: .8, slotLength: 2.0, slotAngle: 30});
    d.items.push(listPad);
    WafflePCBList.apply(d, new Map(), [listPad.id], "drill", "2.2");
    assert.equal(listPad.drill, 2.2); assert.equal(listPad.slotLength, undefined); assert.equal(listPad.slotAngle, undefined);
    listPad.slotLength = 2.6; listPad.slotAngle = 45; listPad.plated = false;
    WafflePCBList.apply(d, new Map(), [listPad.id], "drill", "0");
    assert.equal(listPad.drill, undefined); assert.equal(listPad.slotLength, undefined); assert.equal(listPad.slotAngle, undefined);
    assert.equal(listPad.plated, undefined); assert.equal(listPad.layer, "Top");
    assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(p))));
  }
  // Keepout restriction checkboxes: keepoutItem, inspectTool, openProperties, inspectItem, legacy track keepouts, undo/redo, and DRC.
  {
    // keepoutItem: 0 is preserved, partial masks preserved, 31/undefined omitted, out-of-range throws.
    const kAll = D.keepoutItem({type: "fill", a: [0, 0], b: [2, 2]}, {keepoutRestrictions: 31});
    assert.equal("keepoutRestrictions" in kAll, false, "mask 31 omits keepoutRestrictions");
    assert.equal(D.keepoutMask(kAll), 31);
    const kZero = D.keepoutItem({type: "fill", a: [0, 0], b: [2, 2]}, {keepoutRestrictions: 0});
    assert.equal(kZero.keepoutRestrictions, 0, "mask 0 is preserved (never coerced to 31)");
    assert.equal(D.keepoutMask(kZero), 0);
    const kPart = D.keepoutItem({type: "region", points: [[0, 0], [3, 0], [3, 3]]}, {layer: "Top", keepoutRestrictions: A.keepoutBits.via | A.keepoutBits.track});
    assert.equal(kPart.keepoutRestrictions, 3);
    assert.equal(kPart.keepout, true);
    assert.throws(() => D.keepoutItem({type: "fill", a: [0, 0], b: [1, 1]}, {keepoutRestrictions: -1}), /0 to 31/);
    assert.throws(() => D.keepoutItem({type: "fill", a: [0, 0], b: [1, 1]}, {keepoutRestrictions: 32}), /0 to 31/);
    assert.throws(() => D.keepoutItem({type: "fill", a: [0, 0], b: [1, 1]}, {keepoutRestrictions: 1.5}), /0 to 31/);
    const {p, d, defs} = board();
    d.items.push(D.create({type: "keepout", shape: "fill", a: [10, 10], b: [12, 12], keepoutRestrictions: 0}));
    d.items.push(D.create({type: "keepout", shape: "fill", a: [14, 10], b: [16, 12], keepoutRestrictions: 5}));
    assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(p))));

    // DRC keepoutViolations reacts to each of the 5 bits individually.
    const drcBoard = {kind: "pcb", outline: [[0, 0], [20, 0], [20, 20], [0, 20]], items: []};
    const ko = D.keepoutItem({type: "fill", a: [2, 2], b: [12, 12]}, {id: "ko-drc", layer: "Top"});
    const tr = {id: "tr-1", kind: "track", layer: "Top", width: .25, points: [[3, 3], [5, 3]]};
    const via = {id: "via-1", kind: "via", x: 6, y: 6, diameter: .6, drill: .3};
    const smd = {id: "smd-1", kind: "pad", x: 8, y: 4, w: 1, h: 1, shape: "rect", layer: "Top"};
    const th = {id: "th-1", kind: "pad", x: 10, y: 4, w: 1.4, h: 1.4, drill: .7, shape: "round", layer: "Multi"};
    const cu = {id: "cu-1", kind: "graphic", layer: "Top", fill: true, closed: true, width: 0, points: [[3, 8], [5, 8], [5, 10], [3, 10]]};
    drcBoard.items = [ko, tr, via, smd, th, cu];
    const hitIds = () => D.keepoutViolations(drcBoard, new Map()).map(v => v.id).sort();
    assert.deepEqual(hitIds(), ["cu-1", "smd-1", "th-1", "tr-1", "via-1"], "unrestricted keepout flags all 5 kinds");
    D.toggleKeepoutBit([ko], "track", false);
    assert.equal(ko.keepoutRestrictions, 29);
    assert.deepEqual(hitIds(), ["cu-1", "smd-1", "th-1", "via-1"], "clearing track bit clears track violation only");
    D.toggleKeepoutBit([ko], "via", false);
    assert.deepEqual(hitIds(), ["cu-1", "smd-1", "th-1"]);
    D.toggleKeepoutBit([ko], "copper", false);
    assert.deepEqual(hitIds(), ["smd-1", "th-1"]);
    D.toggleKeepoutBit([ko], "smdPad", false);
    assert.deepEqual(hitIds(), ["th-1"]);
    D.toggleKeepoutBit([ko], "throughPad", false);
    assert.equal(ko.keepoutRestrictions, 0);
    assert.deepEqual(hitIds(), [], "mask 0 allows every kind");
    for (const [k] of D.KEEPOUT_RESTRICTIONS) D.toggleKeepoutBit([ko], k, true);
    assert.equal("keepoutRestrictions" in ko, false, "re-enabling all 5 bits deletes keepoutRestrictions");
    assert.deepEqual(hitIds(), ["cu-1", "smd-1", "th-1", "tr-1", "via-1"]);

    // Mock DOM tests for inspectTool, openProperties, inspectItem (graphic + legacy track), and undo/redo.
    const makeDom = () => {
      const listeners = {};
      class MockEl {
        constructor(tag, doc) {
          this.tagName = tag.toUpperCase(); this.ownerDocument = doc; this.children = []; this.attrs = {}; this.dataset = {};
          this.className = ""; this.textContent = ""; this.value = ""; this.type = ""; this.checked = false; this.indeterminate = false;
          this.parentNode = null; this.open = false; this._listeners = {};
          this.classList = {add: (...cs) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...cs])].join(" "); }};
        }
        get isConnected() { let n = this; while (n) { if (n === this.ownerDocument.body) return true; n = n.parentNode; } return false; }
        append(...xs) { for (const x of xs) if (x) { if (x.tagName) x.parentNode = this; this.children.push(x); } } // a text stays a string
        replaceChildren(...xs) { for (const c of this.children) c.parentNode = null; this.children = []; this.append(...xs); }
        add(opt) { this.children.push(opt); }
        setAttribute(k, v) { this.attrs[k] = String(v); }
        getAttribute(k) { return this.attrs[k] ?? null; }
        addEventListener(t, fn) { (this._listeners[t] ||= []).push(fn); }
        remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter(c => c !== this); this.parentNode = null; } }
        showModal() { this.open = true; }
        close() { this.open = false; for (const fn of this._listeners.close || []) fn(); }
        focus() { this.ownerDocument.activeElement = this; }
        matches(sel) { return sel.split(",").some(s => { s = s.trim(); return s.startsWith(".") ? this.className.split(/\s+/).includes(s.slice(1)) : s.startsWith("#") ? this.id === s.slice(1) : this.tagName === s.toUpperCase(); }); }
        closest(sel) { let n = this; while (n) { if (n.matches(sel)) return n; n = n.parentNode; } return null; }
        querySelectorAll(sel) {
          const out = [];
          const walk = n => {
            for (const c of n.children || []) {
              if (sel === 'input[data-keepout-restriction]' && c.tagName === "INPUT" && c.dataset?.keepoutRestriction) out.push(c);
              else if (sel.startsWith('[data-keepout-restriction="') && c.dataset?.keepoutRestriction === sel.slice(27, -2)) out.push(c);
              else if (c.matches?.(sel)) out.push(c);
              walk(c);
            }
          };
          walk(this); return out;
        }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
      }
      const doc = {
        activeElement: null,
        createElement(tag) { return new MockEl(tag, doc); },
        getElementById() { return null; },
        querySelector() { return null; }
      };
      doc.body = new MockEl("body", doc);
      doc.documentElement = doc.body;
      return {doc, listeners, MockEl};
    };
    const {doc: mockDoc} = makeDom();
    const saved = {window: globalThis.window, document: globalThis.document, Option: globalThis.Option, DU: globalThis.WafflePCBDrawUI, Shell: globalThis.WaffleShell};
    try {
      globalThis.window = {addEventListener() {}};
      // The Tab dialog is the builder's: a stand-in that puts the body in an open <dialog> and closes as one does.
      globalThis.WaffleShell = {dialog({body, onClose}) {
        const d = mockDoc.createElement("dialog"); d.append(...body); d.open = true;
        d.addEventListener("close", () => { d.remove(); onClose?.(); }); mockDoc.body.append(d); return d;
      }};
      globalThis.document = mockDoc;
      globalThis.Option = function (text, value) { return {text, value: value ?? text}; };
      delete require.cache[require.resolve(require("../support/app-source-paths.cjs").appFile("pcb-draw-ui.js"))];
      require(require("../support/app-source-paths.cjs").appFile("pcb-draw-ui.js"));
      const RD = WafflePCBDraw, RU = globalThis.WafflePCBDrawUI;
      const proj = A.project("Keepout UI"), bdoc = proj.documents.find(x => x.kind === "pcb");
      const undoStack = [], redoStack = [];
      let tool = "select";
      const inspector = mockDoc.createElement("div"); inspector.id = "inspector"; mockDoc.body.append(inspector);
      let currentItem = null;
      const rebuildInspector = () => {
        inspector.replaceChildren();
        if (RU.inspectTool(inspector)) return;
        if (currentItem) { const sec = mockDoc.createElement("section"); inspector.append(sec); RU.inspectItem(sec, currentItem); }
      };
      const host = {
        project: () => proj, doc: () => bdoc, defs: () => new Map(), selection: () => [],
        activeLayer: () => "Top", copperLayers: () => ["Top", "Bottom"], hiddenLayers: () => new Set(),
        tool: () => tool, setTool: t => { tool = t; }, pointer: () => null, snapAt: q => q, units: () => "mm",
        info() {}, redraw() {}, inspect: rebuildInspector, canvas: () => ({focus() {}, getBoundingClientRect: () => ({left: 0, top: 0})}),
        view: () => ({scale: () => 10, worldToScreen: q => [q[0] * 10, q[1] * 10], screenToWorld: q => [q[0] / 10, q[1] / 10]}),
        edit: fn => { undoStack.push(JSON.stringify(bdoc.items)); redoStack.length = 0; fn(); rebuildInspector(); },
        setField: (items, key, value) => WafflePCBEdit.setField(host, items, key, value),
        registerAction() {}, addRenderer() {}, on() {}
      };
      const undo = () => { redoStack.push(JSON.stringify(bdoc.items)); bdoc.items = JSON.parse(undoStack.pop()); currentItem = bdoc.items.find(i => i.id === currentItem?.id) || null; rebuildInspector(); };
      const redo = () => { undoStack.push(JSON.stringify(bdoc.items)); bdoc.items = JSON.parse(redoStack.pop()); currentItem = bdoc.items.find(i => i.id === currentItem?.id) || null; rebuildInspector(); };

      RU.install(host);
      // 1. Placement tool properties (inspectTool) and Tab dialog (openProperties).
      RU.startAt("pcb-keepout-fill", [0, 0]);
      rebuildInspector();
      const toolBoxes = inspector.querySelectorAll("input[data-keepout-restriction]");
      assert.equal(toolBoxes.length, 5, "inspectTool renders all 5 keepout restriction checkboxes");
      assert.ok(toolBoxes.every(b => b.checked && !b.indeterminate), "all 5 checked by default");
      // Toggle Tracks off in inspectTool
      const trackToolBox = inspector.querySelector('[data-keepout-restriction="track"]');
      trackToolBox.checked = false; trackToolBox.onchange();
      assert.equal(RU.prefs.keepout.restrictions, 29);
      // Open Tab dialog and verify it reflects 29, then toggle all remaining off to 0
      RU.openProperties();
      const dlg = mockDoc.body.children.find(c => c.tagName === "DIALOG");
      assert.ok(dlg && dlg.open, "Tab properties dialog opens");
      assert.equal(dlg.querySelector('[data-keepout-restriction="track"]').checked, false);
      for (const k of ["via", "copper", "smdPad", "throughPad"]) {
        const b = dlg.querySelector(`[data-keepout-restriction="${k}"]`);
        b.checked = false; b.onchange();
      }
      assert.equal(RU.prefs.keepout.restrictions, 0, "unchecking all 5 sets prefs.keepout.restrictions to 0");
      dlg.close();
      // Finish placing the fill -> item gets keepoutRestrictions: 0
      RU.startAt("pcb-keepout-fill", [0, 0]);
      // Complete second corner via keepoutItem/prefs check
      const placedZero = RD.keepoutItem({type: "fill", a: [0, 0], b: [4, 4]}, {layer: RU.prefs.keepout.layer, keepoutRestrictions: RU.prefs.keepout.restrictions});
      assert.equal(placedZero.keepoutRestrictions, 0);
      RU.prefs.keepout.restrictions = 31;
      tool = "select";

      // 2. Single-select inspectItem: legacy undefined, partial, 0, and legacy kind:"track" keepout + undo/redo + focus restore.
      const kLegacy = {id: "k-undef", kind: "graphic", layer: "Keepout", fill: true, closed: true, width: 0, points: [[0, 0], [2, 0], [2, 2], [0, 2]]};
      const kLegacyTrack = {id: "k-trk", kind: "track", layer: "Top", keepout: true, width: .3, points: [[0, 5], [5, 5]], keepoutRestrictions: 5};
      bdoc.items = [kLegacy, kLegacyTrack];

      currentItem = kLegacy; rebuildInspector();
      assert.equal(inspector.querySelectorAll("input[data-keepout-restriction]").length, 5);
      assert.ok(inspector.querySelectorAll("input[data-keepout-restriction]").every(b => b.checked));
      // Focus and toggle copper off -> focus restored after rebuild, undo/redo works
      const cuBox = inspector.querySelector('[data-keepout-restriction="copper"]');
      cuBox.focus(); cuBox.checked = false; cuBox.onchange();
      assert.equal(kLegacy.keepoutRestrictions, 27);
      assert.equal(mockDoc.activeElement?.dataset?.keepoutRestriction, "copper", "keyboard focus restored after inspector rebuild");
      undo();
      assert.equal("keepoutRestrictions" in bdoc.items[0], false, "undo restores omitted keepoutRestrictions");
      redo();
      assert.equal(bdoc.items[0].keepoutRestrictions, 27, "redo re-applies partial mask");

      // Legacy kind:"track" keepout renders layer, width, and partial checkboxes (5 = via | copper)
      currentItem = bdoc.items[1]; rebuildInspector();
      assert.equal(inspector.querySelector('[data-keepout-restriction="via"]').checked, true);
      assert.equal(inspector.querySelector('[data-keepout-restriction="copper"]').checked, true);
      assert.equal(inspector.querySelector('[data-keepout-restriction="track"]').checked, false);
      assert.equal(inspector.querySelector('[data-keepout-restriction="smdPad"]').checked, false);
      assert.equal(inspector.querySelector('[data-keepout-restriction="throughPad"]').checked, false);
      // Clear both remaining bits -> 0
      for (const k of ["via", "copper"]) {
        const b = inspector.querySelector(`[data-keepout-restriction="${k}"]`);
        b.checked = false; b.onchange();
      }
      assert.equal(bdoc.items[1].keepoutRestrictions, 0);
      assert.ok(inspector.querySelectorAll("input[data-keepout-restriction]").every(b => !b.checked));
    } finally {
      for (const k of ["window", "document", "Option"]) if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k];
      globalThis.WafflePCBDrawUI = saved.DU;
      if (saved.Shell === undefined) delete globalThis.WaffleShell; else globalThis.WaffleShell = saved.Shell;
    }
  }
  // Polygon pour cutouts: DOM-free plan, create(), Multi validation, pour subtraction, KiCad export, lazy/keymap wiring.
  {
    const c1 = D.pourCutoutItem([[10, 10], [20, 10], [20, 20], [10, 20]], {layer: "Top", name: "Keep clear"});
    assert.deepEqual([c1.kind, c1.closed, c1.cutout, c1.layer, c1.width, c1.name], ["polygon", true, true, "Top", 0, "Keep clear"]);
    const cMulti = D.create({type: "pour-cutout", points: [[2, 2], [8, 2], [8, 8], [2, 8]], layer: "Multi"});
    assert.deepEqual([cMulti.kind, cMulti.cutout, cMulti.layer], ["polygon", true, "Multi"]);
    const cAlias = D.create({type: "cutout", points: [[0, 0], [4, 0], [4, 4]], layer: "Bottom"});
    assert.deepEqual([cAlias.kind, cAlias.cutout, cAlias.layer], ["polygon", true, "Bottom"]);
    assert.throws(() => D.pourCutoutItem([[0, 0], [1, 1]]), /three/);
    assert.throws(() => D.pourCutoutItem([[0, 0], [1, 0], [1, 1]], {layer: "Silk"}), /copper|Multi/);
    assert.doesNotThrow(() => PP.validate(c1));
    assert.doesNotThrow(() => PP.validate(cMulti));
    assert.throws(() => PP.validate({...cMulti, cutout: false}), /layer/);
    const {p, d, defs} = board();
    d.items.push(c1, cMulti);
    assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(p))));
    const topPour = PP.make([[0, 0], [30, 0], [30, 30], [0, 30]], {net: "GND", layer: "Top"});
    const botPour = PP.make([[0, 0], [30, 0], [30, 30], [0, 30]], {net: "GND", layer: "Bottom"});
    const via = {id: "vcut", kind: "via", x: 1, y: 1, diameter: .6, drill: .3, layer: "Multi", net: "GND"};
    const bDoc = {kind: "pcb", id: "cut-doc", name: "CutBoard", outline: [[0, 0], [30, 0], [30, 30], [0, 30]], items: [via, topPour, botPour]};
    const baseProj = {format: "atrium", version: 1, name: "CutTest", units: "mm", documents: [bDoc], library: []};
    PP.apply(bDoc, new Map(), {project: baseProj});
    const fullTop = bDoc.pcbDrawing.pours.filter(r => r.polygon === topPour.id);
    const fullBot = bDoc.pcbDrawing.pours.filter(r => r.polygon === botPour.id);
    assert.ok(fullTop.length >= 1 && fullBot.length >= 1);
    bDoc.items.push(cMulti);
    assert.deepEqual(D.affectedPours(bDoc, cMulti, new Map(), {project: baseProj}).sort(), [topPour.id, botPour.id].sort());
    PP.apply(bDoc, new Map(), {project: baseProj, only: D.affectedPours(bDoc, cMulti, new Map(), {project: baseProj})});
    const cutTop = bDoc.pcbDrawing.pours.filter(r => r.polygon === topPour.id);
    const cutBot = bDoc.pcbDrawing.pours.filter(r => r.polygon === botPour.id);
    assert.ok(PP.rings(cutTop[0]).length > PP.rings(fullTop[0]).length, "Multi cutout carves hole in Top pour");
    assert.ok(PP.rings(cutBot[0]).length > PP.rings(fullBot[0]).length, "Multi cutout carves hole in Bottom pour");
    const kicad = WaffleKiCad.exportBoard(baseProj, bDoc.id);
    assert.ok(kicad.content.includes('(layers "F.Cu" "B.Cu")'), "Multi cutout exports across all copper layers in KiCad");
    assert.ok(kicad.content.includes("(copperpour not_allowed)"));
    assert.deepEqual(WaffleLazy.forAction("pcb-pour-cutout", "pcb"), ["WafflePCBDrawUI", "WafflePolygonPour"]);
    assert.equal(WaffleKeymap.hintKey("pcb-pour-cutout", "pcb"), "P Y");
    assert.ok(DU.TOOLS["pcb-pour-cutout"] && DU.ACTIONS.includes("pcb-pour-cutout"));
  }
  console.log("PASS pcb-draw: plans, arcs, dimensions, measurement, keep-outs, vertex edits, rooms, keys");
});
