"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const {parseExcellon,holeShapes,bboxOf,compareDrills,flatShapes,rasterize} = require("./gerber-compare.cjs");
const R = require("../support/odb-read.cjs"), parseGerber = text => require("./gerber-compare.cjs").parseGerber(text, {chord: R.CHORD});
const date = new Date("2026-11-22T12:00:00Z");
const fixtures = process.argv.includes("--public") || process.argv.includes("--ipc356") ? JSON.parse(fs.readFileSync(0,"utf8")) : null;
const names = ["uuid-v7","model","parts","source-file","spatial","connectivity","pcb-pours","pcb-appearance","zip",
  "vectorize","pcb-text-rich","pcb-text","stackup","impedance","rigid-flex","rules","viastack","board-shape",
  "board-shape-editing","board-shape-sources","polygon-pour","bom","netlist","variants","fab-outputs","board-edit","panel","shared/encoding-crypto/vendor/zipjs-deflate","odb-eda","odb"];

if (fixtures) for (const [name, file] of fixtures.modules) {
  if (name === "cfb") globalThis.CFB = require(file);
  else require(file);
}
for (const name of names) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const G = globalThis, F = G.WaffleFabOutputs, A = G.Waffle;
const sorted = (values) => values.map(value => JSON.stringify(value)).sort();
const matrixName = name => name.toLowerCase().replace(/[^a-z0-9_+.-]+/g, "_").replace(/^[^a-z0-9]+|[._-]+$/g, "");
const byRole = {"outline":"profile_rout","Top mask":"solder_mask_top","Bottom mask":"solder_mask_bottom",
  "Top paste":"paste_top","Bottom paste":"paste_bottom","Silk":"silk_top","Bottom silk":"silk_bottom"};
const toArray = view => Buffer.from(view.buffer,view.byteOffset,view.byteLength);

// A pixel center within coordinate rounding (<= 50 nm, vs 1 nm metric / 25.4 nm imperial) of an
// edge in both plots can land on opposite sides of the boundary at one raster offset. Verify on a
// 3x3 micro-grid of step eps around each differing pixel that both plots agree on a lit sample and
// on a clear sample within +-eps (same edge, same polarity, within eps). Any interior defect,
// missing hole, nested-cutout sliver, opposite-polarity edge, or edge shifted beyond eps fails.
const EDGE_TIE_EPS = 5e-5; // 50 nm = 0.05 um (1% of the 5 um comparison pixel)
const EDGE_TIE_MAX = 256;

function isBoundaryTie(outputShapes, knownShapes, [x, y], eps = EDGE_TIE_EPS) {
  const pad = 2 * eps;
  const near = shapes => shapes.filter(([b]) => b[0] <= x + pad && b[2] >= x - pad && b[1] <= y + pad && b[3] >= y - pad).map(([, s]) => s);
  const micro = {x0: x - 1.5 * eps, y0: y - 1.5 * eps, s: eps, w: 3, h: 3};
  const a = rasterize(near(outputShapes), micro), b = rasterize(near(knownShapes), micro);
  let bothLit = false, bothClear = false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === 1 && b[i] === 1) bothLit = true;
    else if (a[i] === 0 && b[i] === 0) bothClear = true;
  }
  return bothLit && bothClear;
}

function bitmapDiff(output, known, name) {
  const diff = R.layerXor(output, known, {collect: EDGE_TIE_MAX});
  if (diff.differ > 0 && diff.differ <= EDGE_TIE_MAX && diff.points.length === diff.differ) {
    const prep = plot => flatShapes(plot.shapes).map(shape => [bboxOf([{...shape, dark: true}]), shape]).filter(([b]) => b);
    const outputShapes = prep(output), knownShapes = prep(known);
    const real = diff.points.filter(pt => !isBoundaryTie(outputShapes, knownShapes, pt));
    if (real.length === 0) return;
    diff.realDiffer = real.length;
    diff.firstReal = real[0];
  }
  if (diff.differ && process.env.WAFFLE_ODB_TRACE) {
    const [x,y] = diff.firstReal || diff.first;
    const nearby = plot => plot.shapes.map(shape => [bboxOf([{...shape,dark:true}]),shape]).filter(([b]) => b && b[0] < x + .001 && b[2] > x - .001 &&
      b[1] < y + .001 && b[3] > y - .001).map(([b,shape]) => shape.k === "poly" ? {b,k:shape.k,dark:shape.dark} : shape);
    console.error(JSON.stringify({name,diff,odb:nearby(output),gerber:nearby(known)}));
  }
  assert.equal(diff.differ, 0, name + " XOR mismatch " + JSON.stringify(diff));
}

function drillsFromExcellon(plan, model) {
  const groups = new Map();
  for (const file of plan.files.filter(row => row.kind === "drill")) {
    const {content} = F.generate(model,plan,file), data = parseExcellon(content);
    assert.ok(data.units && !data.warnings.length, [file.name,data.warnings].join(": "));
    const span = /;LAYER_PAIR=(.+) - (.+)\n/.exec(content);
    assert.ok(span, "The Excellon output needs its actual layer pair");
    const backdrill = /;BACKDRILL=from (top|bottom); keep ([^;]+);/.exec(content);
    const back = backdrill?.[1] ?? "", laser = /;LASER=microvia/.test(content);
    const plated = /;TYPE=PLATED/.test(content);
    const first = back === "bottom" ? backdrill[2] : span[1];
    const last = back === "top" ? backdrill[2] : span[2];
    const key = JSON.stringify([matrixName(first),matrixName(last),back,laser,plated]);
    const old = groups.get(key) ?? {hits:[],slots:[]};
    old.hits.push(...data.hits);
    old.slots.push(...data.slots);
    groups.set(key,old);
  }
  return groups;
}

function drillsFromOdb(assembly, step) {
  const groups = new Map();
  for (const [name,layer] of assembly.matrix.layers) {
    if (!layer.start || !step.layers.has(name)) continue;
    const plot = step.layers.get(name);
    if (!plot.features.length) continue;
    assert.ok(plot.drill, "Missing tool inventory for " + name);
    const back = layer.subtype === "BACKDRILL" ? (plot.drillDirection === "bottom2top" ? "bottom" : "top") : "";
    for (const [kind, list] of Object.entries(plot.drill)) for (const feature of list) {
      const key = JSON.stringify([layer.start,layer.end,back,feature.subtype === "LASER",feature.plated]);
      if (!groups.has(key)) groups.set(key,{hits:[],slots:[]});
      groups.get(key)[kind].push(feature);
    }
  }
  return groups;
}

function nativeConnectivity(project, board, pcbStep) {
  const reference = G.WaffleNetlist.extract(project,{source:"pcb",board:board.id});
  // Compare pin identity and logical partitioning even when a native net label must
  // be encoded to a restricted ODB++ identifier. Check its CAD testpoint as well.
  const names = reference.nets.filter(net => net.nodes.length).map(net => sorted(net.nodes.map(node => [node.ref,node.pin])).join("|")).sort();
  const actual = new Map(), physical = new Set(pcbStep.electrical.points.map(p => [p.net,p.x.toFixed(5),p.y.toFixed(5)].join("|")));
  for (const component of [...pcbStep.components.T,...pcbStep.components.B]) for (const pin of component.pins.values()) {
    if (pin.net === "$NONE$") continue;
    const identity = [decodeURIComponent(component.ref),pin.name === "$NONE$" ? "" : decodeURIComponent(pin.name)];
    assert.ok(physical.has([pin.net,pin.x.toFixed(5),pin.y.toFixed(5)].join("|")), "Missing CADNET test point " + JSON.stringify(identity));
    if (!actual.has(pin.net)) actual.set(pin.net,new Map());
    actual.get(pin.net).set(JSON.stringify(identity),identity);
  }
  assert.deepEqual([...actual.values()].map(net => sorted([...net.values()]).join("|")).sort(),names,
    "ODB++ connectivity differs from the native board");
  return {componentNets:names.length,cadPoints:physical.size};
}

function verify(project, board, extra = {}) {
  const model = F.analyse(project,board.id), layers = F.gerberLayers(model);
  const options = {date,origin:"absolute",drillOrigin:"shared",drillDrawing:false,drillReport:false,
    pnp:false,assemblyTop:false,assemblyBottom:false,readme:false,layers:Object.fromEntries(layers.map(l => [l.ext,true])),...extra};
  const plan = F.plan(model,options), started = performance.now();
  const built = G.WaffleODB.build(project,board.id,options), ms = performance.now() - started, result = R.read(built.bytes);
  if (process.env.WAFFLE_ODB_ARTIFACTS) {
    const folder = path.join(process.env.WAFFLE_ODB_ARTIFACTS,matrixName(board.name));
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,built.name),built.bytes);
    for (const file of plan.files) fs.writeFileSync(path.join(folder,file.name),F.generate(model,plan,file).content);
  }
  assert.ok(built.name.endsWith(".tgz"));
  assert.ok(result.entries.has("matrix/stackup.xml"), "Missing manufacturing stackup");
  const pcb = result.steps.get("pcb"), checked = new Set();
  for (const file of plan.files.filter(row => row.kind === "gerber")) {
    const {content} = F.generate(model,plan,file);
    const parsed = parseGerber(content), name = byRole[file.layer.key] ??
      (model.stack.includes(file.layer.key) ? "" : "document_") + matrixName(file.layer.key);
    assert.ok(pcb.layers.has(name) && !parsed.warnings.length, "Missing or unreadable geometry: " + name);
    // These features represent copper, paste, legend, or the mask openings.
    // ODB++ layer polarity is independent of the Gerber artwork polarity.
    assert.equal(result.matrix.layers.get(name).polarity,"POSITIVE",name + " ODB++ feature polarity");
    bitmapDiff(pcb.layers.get(name),parsed,board.name + " " + file.name);
    checked.add(name);
  }
  const gerberDrill = drillsFromExcellon(plan,model), odbDrill = drillsFromOdb(result,pcb);
  assert.deepEqual([...odbDrill.keys()].sort(),[...gerberDrill.keys()].sort(),"Plating, laser and entry/exit spans");
  for (const [group,expected] of gerberDrill) {
    const actual = odbDrill.get(group);
    const result = compareDrills(expected,actual,.001);
    assert.equal(result.missing.length + result.extra.length + result.wrong.length,0,group + " drill dimensions");
    assert.equal(actual.slots.length,expected.slots.length,group + " slot inventory");
    const plot = drill => {const shapes = holeShapes([drill]);return {shapes,bbox:bboxOf(shapes)};};
    bitmapDiff(plot(actual),plot(expected),group + " drill/rout");
  }
  const electrical = nativeConnectivity(project,board,pcb);
  const same = G.WaffleODB.build(project,board.id,options);
  assert.ok(toArray(same.bytes).equals(toArray(built.bytes)), "Identical input and creation date must be byte deterministic");
  const revisited = R.unpack(G.WaffleODB.build(project,board.id,{...options,date:new Date(+date+1000)}).bytes);
  const withoutTimestamps = items => [...items].map(([name,value]) => [name,name === "misc/info" ?
    value.replace(/^(CREATION_DATE|SAVE_DATE)=\d{8}\.\d{6}$/gm,"$1=TIME") : value]);
  assert.notEqual(revisited.entries.get("misc/info"),result.entries.get("misc/info"),"Writer must accept the explicit creation date");
  assert.deepEqual(withoutTimestamps(revisited.entries),withoutTimestamps(result.entries),"Creation date changed fabrication data");
  return {result,model,checked:checked.size,drillGroups:odbDrill.size,ms:+ms.toFixed(2),bytes:built.bytes.length,...electrical};
}

function synthetic() {
  const project = A.project("ODB verification",G.WaffleParts.catalogue), board = project.documents.find(doc => doc.kind === "pcb");
  board.outline = [[0,0],[18,0],[18,12],[0,12]];
  board.stackup = {version:1,layers:G.WaffleStackup.preset("4").layers};
  board.items.push(
    {id:"arc",kind:"track",layer:"Top",net:"ARC",width:.25,maskExpansion:.15,pasteExpansion:.05,
      points:[[5,4],[4,3]],arc:{kind:"arc",c:[4,4],r:1,start:0,end:90,ccw:true}},
    {id:"slot",kind:"pad",layer:"Multi",x:14,y:6,w:2,h:1,angle:27,shape:"rect",drill:.6,slotLength:1.1,plated:false},
    {id:"plated-slot",kind:"pad",layer:"Multi",x:14,y:4,w:2,h:1,angle:31,shape:"rect",drill:.55,slotLength:1.1,plated:true,net:"PLATED_SLOT"},
    {id:"through",kind:"via",layer:"Multi",x:6.5,y:8,diameter:.6,drill:.3,net:"ARC"},
    {id:"blind",kind:"via",layer:"Multi",x:7,y:9,diameter:.6,drill:.3,fromLayer:"Top",toLayer:"Inner 1",net:"BLIND"},
    {id:"buried",kind:"via",layer:"Multi",x:9,y:9,diameter:.6,drill:.3,fromLayer:"Inner 1",toLayer:"Inner 2",net:"BURIED"},
    {id:"laser",kind:"via",layer:"Multi",x:11,y:9,diameter:.27,drill:.12,fromLayer:"Top",toLayer:"Inner 1",microvia:true,net:"LASER"},
    {id:"bottom-blind",kind:"via",layer:"Multi",x:14,y:9,diameter:.6,drill:.3,fromLayer:"Inner 2",toLayer:"Bottom",net:"BLIND"},
    {id:"bottom-bd",kind:"via",layer:"Multi",x:6,y:3,diameter:.6,drill:.3,net:"BOTTOM_BD",backdrill:{from:"bottom",toLayer:"Inner 2",diameter:.42,stubMax:.14}},
    {id:"top-bd",kind:"via",layer:"Multi",x:8,y:3,diameter:.6,drill:.3,net:"TOP_BD",backdrill:{from:"top",toLayer:"Inner 1",diameter:.43,stubMax:.18}},
    {id:"top-bd-2",kind:"via",layer:"Multi",x:8,y:5,diameter:.6,drill:.3,net:"TOP_BD",backdrill:{from:"top",toLayer:"Inner 1",diameter:.43,stubMax:.11}},
    {id:"part",kind:"part",def:"std-r",ref:"R1",value:"1k",x:5,y:7,angle:31,layer:"Bottom",pinNets:{"1":"ARC","2":"OTHER"}},
    {id:"custom",kind:"pad",layer:"Top",x:10,y:4,w:1.2,h:.7,angle:27,shape:"roundrect",round:.2,net:"ARC"});
  return {project,board};
}

function routedFilms(project, board, model, pcb) {
  require(require("../support/app-source-paths.cjs").appFile("ipc2581.js"));
  const settings = {date, origin:"absolute"};
  const xml = G.WaffleIPC2581.build(project, board, {...settings, model}).content;
  for (const [layer, odbLayer, ipcLayer, width] of [
    ["Top", "top", "TOP", .25], ["Top mask", "solder_mask_top", "SOLDERMASK_TOP", .55],
    ["Top paste", "paste_top", "SOLDERPASTE_TOP", .35]
  ]) {
    const catalogue = F.gerberLayers(model).find(row => row.key === layer);
    const gerber = parseGerber(F.gerber(model, catalogue, F.settle(settings)).content);
    const draw = gerber.draws.find(row => row.arc && row.points[0][0] === 5);
    assert.ok(draw, layer + " preserves the routed arc in Gerber");
    assert.deepEqual([draw.points[0], draw.points.at(-1)], [[5,-4],[4,-3]], layer);
    assert.ok(Math.abs(draw.width - width) < 1e-9, layer + " Gerber width");
    const arc = pcb.layers.get(odbLayer).features.find(row => row.op === "A" && row.first[0] === 5);
    assert.ok(arc, layer + " preserves the routed arc in ODB++");
    assert.deepEqual([arc.first, arc.end], [[5,-4],[4,-3]], layer);
    assert.ok(Math.abs(arc.tool.round * 2 - width) < 1e-9, layer + " ODB++ width");
    const ipc = new RegExp('<LayerFeature layerRef="' + ipcLayer + '">([\\s\\S]*?)</LayerFeature>').exec(xml)?.[1];
    assert.match(ipc, /<Arc startX="5" startY="-4" endX="4" endY="-3" centerX="4" centerY="-4" clockwise="false"/);
  }
}

function nativeFilmNoop() {
  const {nativeCAD} = require("../support/native-cad.cjs");
  const project = nativeCAD("source-geometry"), board = project.documents.find(doc => doc.kind === "pcb");
  // Use the polygon outline because ODB++ rejects the fixture's independent nested profile island.
  delete board.boardShape;
  const nativeBytes = () => {
    let next = 0;
    return G.WaffleFormat2.serialize(G.WaffleFormat2Model.createDocument(board, {allocate: () => "film-noop-" + (++next)}));
  };
  const before = nativeBytes(), resolver = require("../../app/kernel/geometry/resolved-geometry.js");
  let views = 0;
  G.WaffleResolvedGeometry = {...resolver, read(...args) { views++; return resolver.read(...args); }};
  try {
    const model = F.analyse(project, board), settings = {date, origin:"absolute", model};
    const layer = F.gerberLayers(model).find(row => row.key === "Bottom");
    assert.equal(parseGerber(F.gerber(model, layer, F.settle(settings)).content).arcDrawCount, 0,
      "a legacy Boolean arc annotation is plotted with its authored chords");
    G.WaffleODB.build(project, board, settings);
    G.WaffleIPC2581.build(project, board, settings);
    assert.equal(views, 1, "Gerber, ODB++ and IPC-2581 reuse the manufacturing snapshot");
    assert.deepEqual(nativeBytes(), before, "plotting preserves the native serialized board");
  } finally { G.WaffleResolvedGeometry = resolver; }
}

function signedFilms() {
  const project = A.project("Signed film"), board = project.documents.find(doc => doc.kind === "pcb");
  const face = (id, x0, y0, x1, y1, polarity) => ({id, kind:"graphic", layer:"Top", fill:true, polarity,
    points:[[x0,y0],[x1,y0],[x1,y1],[x0,y1]]});
  board.outline = [[0,0],[25,0],[25,15],[0,15]];
  board.items.push(face("sheet", 3, 3, 22, 12), face("knockout", 17, 6, 21, 10, "clear"), face("island", 19, 7, 20, 9),
    {id:"bore", kind:"pad", layer:"Multi", x:16.5, y:8.5, w:1, h:1, drill:1, plated:false});
  const model = F.analyse(project, board), settings = {date, origin:"absolute", model};
  const layer = F.gerberLayers(model).find(row => row.key === "Top");
  const gerber = parseGerber(F.gerber(model, layer, F.settle(settings)).content);
  const odb = R.read(G.WaffleODB.build(project, board, settings).bytes).steps.get("pcb");
  for (const {shapes} of [gerber, odb.layers.get("top")]) {
    const lit = (x, y) => rasterize(shapes, {x0:x-.05, y0:-y-.05, w:1, h:1, s:.1})[0];
    assert.deepEqual([lit(16.5,8.5), lit(18.5,8.5), lit(19.5,8.5)], [1,0,1], "authored clear removes copper until a later feature adds it again");
  }
  const ipc = G.WaffleIPC2581.build(project, board, settings).content;
  const layerXml = /<LayerFeature layerRef="TOP">([\s\S]*?)<\/LayerFeature>/.exec(ipc)[1];
  const sets = [...layerXml.matchAll(/<Set([^>]*)>\s*([\s\S]*?)<\/Set>/g)].map(([,attrs, body]) =>
    [attrs.includes('polarity="NEGATIVE"'), /<PolyBegin x="(\d+)"/.exec(body)?.[1]]);
  assert.deepEqual(sets, [[false,"3"],[true,"17"],[false,"19"]], "IPC sets retain authored add/clear/add order");
  const plan = F.plan(model, settings), drill = F.generate(model, plan, plan.files.find(file => file.kind === "drill"));
  const at = ({x,y}) => x === 16.5 && y === -8.5;
  assert.ok(parseExcellon(drill.content).hits.some(at), "Excellon carries the separate bore through positive film");
  assert.ok([...odb.layers.values()].some(layer => layer.drill?.hits.some(at)), "ODB++ carries the separate bore through positive film");
  assert.match(ipc, /<Hole name="H1" diameter="1" platingStatus="NONPLATED"[^>]* x="16.5" y="-8.5"/);
}

// An area inside any cutout of a region or glyph is open, however the cutouts lie, and keeps the artwork drawn before.
function overlappingCutouts() {
  const S = G.WaffleBoardShape, project = A.project("Overlapping cutouts"), board = project.documents.find(doc => doc.kind === "pcb");
  const rect = (x, y, X, Y) => [[x,y],[X,y],[X,Y],[x,Y]], lines = points => points.map((a, i) => S.line(a, points[(i + 1) % points.length]));
  const cases = [
    {cutouts:[rect(2,2,7,6), rect(3.5,3,5.5,5)], open:[[4.5,4],[2.5,4]]},
    {cutouts:[rect(2,2,5,5), rect(4,4,7,6)], open:[[4.5,4.5],[3,3],[6,5]]},
    {cutouts:[rect(2,2,7,6), rect(3.5,3,5.5,5), rect(0,3,1,5)], open:[[4.5,4],[2.5,4],[.5,4]]},
    {cutouts:[rect(2,5,7,9)], open:[[4.5,6],[4.5,8.5]], ink:[[1.5,1],[8.5,4]]},
    {cutouts:[rect(-1,3,1,5)], open:[[.5,4],[-.5,4]]},
    {cutouts:[rect(6,3,13.5,5)], open:[[7,4],[13.3,4]], ink:[[1.5,1],[4.5,7]]}];
  const solid = [[1.5,1],[8.5,4],[4.5,7]], drawn = [4.5,5.5], samples = [];
  board.outline = rect(0, 0, 200, 40);
  for (const [row, layer] of ["Top", "Silk"].entries()) for (const [column, {cutouts, open, ink = solid}] of cases.entries()) for (const curved of [false, true]) {
    const [x, y] = [2 + 16 * (2 * column + curved), 2 + 12 * row], move = ([px, py]) => [px + x, py + y], id = [layer,column,curved].join("-");
    const sides = lines(rect(0,0,9,8).map(move)), contour = curved ? [S.line(move([0,0]), move([9,0])), S.arc(move([9,4]), 4, 90, 270, false), ...sides.slice(2)] : sides;
    const points = S.flattenContour(contour);
    board.items.push({id:id + "-line", kind:"graphic", layer, width:.2, points:[[4,5.5],[5,5.5]].map(move)},
      {id, kind:"graphic", layer, fill:true, closed:true, width:0, points,
        regionShape:{version:1, contour, cutouts:cutouts.map(c => lines(c.map(move))), sig:S.signature(points)}});
    samples.push({id, layer, open:open.map(move), ink:[...ink, drawn].map(move)});
  }
  const glyph = {outer:rect(0,-.8,.9,0), holes:cases[0].cutouts.map(c => c.map(([x, y]) => [x / 10, y / 10 - .8]).reverse())};
  G.WafflePCBTextRich.setGlyphSource({available:() => true, metrics:() => ({cap:.8, descent:.2, cell:1}), advance:() => .9, glyph:() => [glyph]});
  board.items.push({id:"logo", kind:"label", text:"i", layer:"Silk", x:4, y:38, size:8, font:"truetype", family:"Logo"});
  const {result, model} = verify(project, board), step = result.steps.get("pcb");
  G.WafflePCBTextRich.setGlyphSource(null);
  const logo = model.layers.get("Silk").at(-1).points, [left, top] = [0, 1].map(k => Math.min(...logo.map(p => p[k])));
  samples.push({id:"logo", layer:"Silk", open:cases[0].open.map(([x, y]) => [left + x, top + y]), ink:solid.map(([x, y]) => [left + x, top + y])});
  for (const [name, odbName] of [["Top","top"],["Silk","silk_top"]]) {
    const film = F.gerberLayers(model).find(row => row.key === name), gerber = parseGerber(F.gerber(model, film, F.settle({date, origin:"absolute"})).content);
    for (const [format, {shapes}] of [["Gerber", gerber], ["ODB++", step.layers.get(odbName)]]) {
      const lit = ([x, y]) => rasterize(shapes, {x0:x-.005, y0:-y-.005, w:1, h:1, s:.01})[0];
      for (const {id, open, ink} of samples.filter(row => row.layer === name))
        assert.deepEqual([open.map(lit), ink.map(lit)], [open.map(() => 0), ink.map(() => 1)], format + " " + id + ": open cutouts, then ink");
    }
  }
  const ipc = G.WaffleIPC2581.build(project, board, {date, origin:"absolute", model}).content;
  const copper = /<LayerFeature layerRef="TOP">([\s\S]*?)<\/LayerFeature>/.exec(ipc)[1];
  assert.equal(copper.match(/<Cutout>/g).length, 6, "IPC-2581 has one cutout for each region that holds its cutouts");
}
// Board-level and footprint-level clear regions with nested/overlapping/crossing cutouts, multi-island split,
// full coverage, and curved cutouts stay consistent across Gerber, ODB++ and IPC-2581.
function clearAndSplitCutouts() {
  const S = G.WaffleBoardShape, project = A.project("Clear and split cutouts"), board = project.documents.find(doc => doc.kind === "pcb");
  const rect = (x, y, X, Y) => [[x,y],[X,y],[X,Y],[x,Y]], lines = pts => pts.map((a, i) => S.line(a, pts[(i + 1) % pts.length]));
  const disk = (cx, cy, r) => [S.arc([cx, cy], r, 0, 180, true), S.arc([cx, cy], r, 180, 360, true)];
  const makeShape = (contour, cutouts) => {
    const points = S.flattenContour(contour);
    return {points, regionShape:{version:1, contour, cutouts, sig:S.signature(points)}};
  };
  const dShape = (move, curved) => {
    const sides = lines(rect(0, 0, 9, 8).map(move));
    return curved ? [S.line(move([0,0]), move([9,0])), S.arc(move([9,4]), 4, 90, 270, false), ...sides.slice(2)] : sides;
  };
  board.outline = rect(0, 0, 160, 60);
  // 1. Positive sheet on Top for clear-region tests (y: 1..25)
  board.items.push({id:"sheet", kind:"graphic", layer:"Top", fill:true, closed:true, width:0, points:rect(1, 1, 155, 25)});
  const clearCases = [
    {cutouts:[rect(2,2,7,6), rect(3.5,3,5.5,5)], lit:[[4.5,4],[2.5,4]], dark:[[1,1],[8,4],[4.5,7],[.5,4]]},
    {cutouts:[rect(2,2,5,5), rect(4,4,7,6)], lit:[[4.5,4.5],[3,3],[6,5]], dark:[[1,1],[8,4],[4.5,7]]},
    {cutouts:[rect(2,5,7,9)], lit:[[4.5,6],[4.5,8.5]], dark:[[1.5,1],[8.5,4]]}
  ];
  const samples = [];
  // Board-level polarity:"clear" regions (straight and curved)
  for (const [col, {cutouts, lit, dark}] of clearCases.entries()) for (const curved of [false, true]) {
    const [x, y] = [4 + 16 * (2 * col + curved), 4], move = ([px, py]) => [px + x, py + y], id = "board-clear-" + col + "-" + curved;
    const contour = dShape(move, curved);
    board.items.push({id, kind:"graphic", layer:"Top", fill:true, closed:true, width:0, polarity:"clear",
      ...makeShape(contour, cutouts.map(c => lines(c.map(move))))});
    samples.push({id, layer:"Top", open:dark.map(move), ink:lit.map(move)});
  }
  // Footprint-level polarity:"clear" regions (straight, curved, and plain polygon without regionShape) with rotated placement
  const fpShapes = [];
  for (const [idx, curved] of [false, true].entries()) {
    const move = ([px, py]) => [px + idx * 14, py];
    const contour = dShape(move, curved);
    const cutouts = [rect(2,2,7,6), rect(3.5,3,5.5,5), rect(2,2,5,5), rect(4,4,7,6)].slice(idx * 2, idx * 2 + 2);
    fpShapes.push({kind:"path", layer:"Top", fill:true, closed:true, polarity:"clear",
      ...makeShape(contour, cutouts.map(c => lines(c.map(move))))});
  }
  fpShapes.push({kind:"path", layer:"Top", fill:true, closed:true, polarity:"clear", points:rect(30, 1, 35, 7)});
  project.library.push({id:"fp-clear", name:"Clear footprint", footprint:{pads:[], shapes:fpShapes}});
  const part = {id:"u-clear", kind:"part", def:"fp-clear", ref:"U1", value:"", layer:"Top", x:140, y:20, angle:180};
  board.items.push(part);
  const place = pt => A.world(pt, part);
  samples.push(
    {id:"fp-clear-straight", layer:"Top", open:[[1,1],[8,4],[4.5,7]].map(place), ink:[[4.5,4],[2.5,4]].map(place)},
    {id:"fp-clear-curved", layer:"Top", open:[[1,1],[8,4],[4.5,7]].map(([px, py]) => place([px + 14, py])),
      ink:[[4.5,4.5],[3,3],[6,5]].map(([px, py]) => place([px + 14, py]))},
    {id:"fp-clear-plain", layer:"Top", open:[[32.5,4]].map(place), ink:[[29,4],[36,4]].map(place)}
  );
  // 2. Multi-island split, full coverage, and curved cutouts on Top (y: 30..50, outside the sheet)
  const addPos = (id, x, y, contour, cutouts, open, ink, priorLine) => {
    const move = ([px, py]) => [px + x, py + y];
    if (priorLine) board.items.push({id:id + "-prior", kind:"graphic", layer:"Top", width:.2, points:priorLine.map(move)});
    board.items.push({id, kind:"graphic", layer:"Top", fill:true, closed:true, width:0, ...makeShape(contour(move), cutouts(move))});
    samples.push({id, layer:"Top", open:open.map(move), ink:ink.map(move)});
  };
  // Split into 2 disjoint islands by a vertical cutout strip
  addPos("split-two", 4, 32, m => lines(rect(0, 0, 10, 8).map(m)), m => [lines(rect(4, -1, 6, 9).map(m))],
    [[5, 4], [5, 0.5]], [[2, 4], [8, 4]]);
  // Full coverage: cutout completely covers region -> 0 islands, prior artwork preserved
  addPos("full-cover", 20, 32, m => lines(rect(0, 0, 8, 8).map(m)), m => [lines(rect(-1, -1, 9, 9).map(m))],
    [[1, 1], [7, 7]], [[4, 4]], [[3.5, 4], [4.5, 4]]);
  // Curved cutouts: overlapping circles, nested circles, and edge-crossing circle
  addPos("curved-overlap", 36, 32, m => lines(rect(0, 0, 12, 10).map(m)),
    m => [disk(...m([4.5, 5]), 2), disk(...m([7.5, 5]), 2)],
    [[6, 5], [4.5, 5], [7.5, 5]], [[1, 1], [11, 9], [6, 1.5]]);
  addPos("curved-nested", 54, 32, m => lines(rect(0, 0, 12, 10).map(m)),
    m => [disk(...m([6, 5]), 3), disk(...m([6, 5]), 1.2)],
    [[6, 5], [4, 5], [8, 5]], [[1, 1], [11, 9]]);
  addPos("curved-edge", 72, 32, m => lines(rect(0, 0, 12, 10).map(m)),
    m => [disk(...m([11, 5]), 2.5)],
    [[10, 5], [12.5, 5]], [[2, 2], [2, 8], [8, 1]]);
  // Stroked split and fully-erased regions (with maskExpansion): strokeOutline must follow carved islands, never bridge
  // across a splitting cutout or emit strokes around an erased region, and resolved-geometry must assign distinct keys.
  {
    const mv = (x, y) => ([px, py]) => [px + x, py + y];
    const mSplit = mv(92, 32), mErase = mv(108, 32);
    board.items.push(
      {id:"stroked-split", kind:"graphic", layer:"Top", fill:true, closed:true, strokeOutline:true, width:.2, maskExpansion:.1,
        ...makeShape(lines(rect(0, 0, 10, 8).map(mSplit)), [lines(rect(4, -1, 6, 9).map(mSplit))])},
      {id:"erased-stroked", kind:"graphic", layer:"Top", fill:true, closed:true, strokeOutline:true, width:.2, maskExpansion:.1,
        ...makeShape(lines(rect(0, 0, 8, 8).map(mErase)), [lines(rect(-1, -1, 9, 9).map(mErase))])}
    );
    samples.push(
      {id:"stroked-split", layer:"Top", open:[[5, 0], [5, 4], [5, 8]].map(mSplit), ink:[[2, 4], [8, 4]].map(mSplit)},
      {id:"erased-stroked", layer:"Top", open:[[0, 0], [4, 0], [4, 4], [8, 8]].map(mErase), ink:[]}
    );
  }
  const {result, model} = verify(project, board), step = result.steps.get("pcb");
  const maskFilm = F.gerberLayers(model).find(row => row.key === "Top mask");
  const maskGerber = parseGerber(F.gerber(model, maskFilm, F.settle({date, origin:"absolute"})).content);
  for (const [format, {shapes}] of [["Gerber mask", maskGerber], ["ODB++ mask", step.layers.get("solder_mask_top")]]) {
    const lit = ([x, y]) => rasterize(shapes, {x0:x-.005, y0:-y-.005, w:1, h:1, s:.01})[0];
    assert.deepEqual([[97, 32], [97, 36], [97, 40], [108, 32], [112, 32], [112, 36]].map(lit), [0, 0, 0, 0, 0, 0],
      format + ": split/erased mask strokes stay open");
    assert.deepEqual([[94, 36], [100, 36]].map(lit), [1, 1], format + ": split islands open solder mask");
  }
  const view = G.WaffleResolvedGeometry.read({kind:"snapshot", project, root:board,
    revision:{kind:"snapshot", projectId:project.id, rootId:board.id, generation:"split-cutouts"}});
  const splitFeatures = view.owner({kind:"item", id:"stroked-split", documentId:board.id, instancePath:[]}).features;
  assert.equal(splitFeatures.filter(f => f.key.role === "drawing" && f.ink.kind === "stroke").length, 2,
    "resolved geometry emits one distinct outline stroke per carved island");
  assert.equal(splitFeatures.filter(f => f.key.role === "mask" && f.ink.kind === "stroke").length, 2,
    "resolved geometry emits one distinct mask stroke per carved island");
  assert.equal(view.owner({kind:"item", id:"erased-stroked", documentId:board.id, instancePath:[]}).features.length, 0,
    "resolved geometry emits nothing for a region erased by a cutout");
  const film = F.gerberLayers(model).find(row => row.key === "Top");
  const gerber = parseGerber(F.gerber(model, film, F.settle({date, origin:"absolute"})).content);
  for (const [format, {shapes}] of [["Gerber", gerber], ["ODB++", step.layers.get("top")]]) {
    const lit = ([x, y]) => rasterize(shapes, {x0:x-.005, y0:-y-.005, w:1, h:1, s:.01})[0];
    for (const {id, open, ink} of samples)
      assert.deepEqual([open.map(lit), ink.map(lit)], [open.map(() => 0), ink.map(() => 1)], format + " " + id);
  }
  const ipc = G.WaffleIPC2581.build(project, board, {date, origin:"absolute", model}).content;
  const copper = /<LayerFeature layerRef="TOP">([\s\S]*?)<\/LayerFeature>/.exec(ipc)[1];
  const negSets = [...copper.matchAll(/<Set[^>]*polarity="NEGATIVE"[^>]*>([\s\S]*?)<\/Set>/g)].map(m => m[1]);
  assert.equal(negSets.length, 9, "IPC-2581 emits a negative set for each board-level and footprint-level clear region");
  // Nested (2) + overlapping (2) + crossing (0) for board-clear = 4 cutouts; fp-clear straight (1) + curved (1) + plain (0) = 2 cutouts
  assert.equal(negSets.reduce((n, body) => n + (body.match(/<Cutout>/g)?.length || 0), 0), 6,
    "IPC-2581 normalizes clear-region cutouts across board and footprint shapes");
  // Contourless polarity:"clear" region with a protruding hole (direct plotRegion N path): ODB++ must not erase outside the island.
  const directProject = A.project("Contourless clear hole"), directBoard = directProject.documents.find(doc => doc.kind === "pcb");
  directBoard.outline = rect(0, 0, 20, 16);
  directBoard.items.push({id:"sheet", kind:"graphic", layer:"Top", fill:true, closed:true, width:0, points:rect(1, 1, 19, 15)});
  const directModel = F.analyse(directProject, directBoard);
  directModel.layers.get("Top").push({t:"region", polarity:"clear", points:rect(4, 4, 12, 12), holes:[rect(10, 6, 16, 10)]});
  const directOpts = {date, origin:"absolute", model:directModel};
  const directGerber = parseGerber(F.gerber(directModel, F.gerberLayers(directModel).find(row => row.key === "Top"), F.settle(directOpts)).content);
  const directOdb = R.read(G.WaffleODB.build(directProject, directBoard, directOpts).bytes).steps.get("pcb").layers.get("top");
  bitmapDiff(directOdb, directGerber, "contourless clear protruding hole");
  for (const [format, {shapes}] of [["Gerber", directGerber], ["ODB++", directOdb]]) {
    const lit = ([x, y]) => rasterize(shapes, {x0:x-.005, y0:-y-.005, w:1, h:1, s:.01})[0];
    assert.deepEqual([lit([8, 8]), lit([11, 8]), lit([14, 8])], [0, 1, 1], format + " contourless clear protruding hole");
  }
  // Curved polarity:"clear" region whose holeContours include an empty degenerate ring alongside a valid square hole:
  // profile() drops the empty ring and retains the arc edges; ODB++ must not crash and must preserve the curved clear + hole.
  const curvedClear = disk(10, 8, 4), validHole = lines(rect(9, 7, 11, 9));
  directModel.layers.get("Top").splice(1, 1, {t:"region", polarity:"clear", points:S.flattenContour(curvedClear),
    contour:curvedClear, holes:[rect(9, 7, 11, 9)], holeContours:[[], validHole]});
  const curvedOdb = R.read(G.WaffleODB.build(directProject, directBoard, directOpts).bytes);
  const curvedTop = curvedOdb.steps.get("pcb").layers.get("top");
  const litCurved = ([x, y]) => rasterize(curvedTop.shapes, {x0:x-.005, y0:-y-.005, w:1, h:1, s:.01})[0];
  assert.deepEqual([litCurved([10, 8]), litCurved([12.5, 8]), litCurved([14.5, 8])], [1, 0, 1],
    "curved clear with empty hole contour keeps valid hole and curved clearing");
  assert.match(curvedOdb.entries.get("steps/pcb/layers/top/features"), /\nOC /, "curved clear retains native ODB++ arc records");
}
// Overlapping pours of a net, each with a hole over the other's copper: verify() compares both films.
function overlappingPours() {
  const project = A.project("Overlapping pours"), board = project.documents.find(doc => doc.kind === "pcb"), P = G.WafflePolygonPour;
  const rect = (x, y, X, Y) => [[x,y],[X,y],[X,Y],[x,Y]];
  board.outline = rect(0, 0, 50, 40);
  board.items.push({id:"pad",kind:"pad",layer:"Top",net:"GND",x:14,y:20,w:2,h:2,shape:"rect",angle:0},
    {id:"via",kind:"via",layer:"Multi",net:"SIG",x:24,y:20,diameter:.8,drill:.3},
    P.make(rect(16,14,20,17), {id:"cutout",layer:"Top",cutout:true}),
    P.make(rect(2,2,48,38), {id:"large",net:"GND",layer:"Top",pourIndex:0,clearance:.2}),
    P.make(rect(10,10,30,30), {id:"small",net:"GND",layer:"Top",pourIndex:1,clearance:.6,connectStyle:"direct"}));
  P.apply(board, new Map(), {project});
  const {result, model} = verify(project, board), {shapes} = result.steps.get("pcb").layers.get("top");
  assert.deepEqual(model.layers.get("Top").filter(f => f.t === "pour").map(f => [f.cut?.size, f.rings.length - 1]), [[undefined, 6], [1, 2]]);
  const lit = (x, y) => rasterize(shapes, {x0:x-.005, y0:-y-.005, w:1, h:1, s:.01})[0];
  assert.deepEqual([lit(14, 21.1), lit(24, 20.8), lit(24, 20.5), lit(18, 15.5)], [1, 1, 0, 0], "the relief and the wide clearance are filled, the narrow clearance and the cutout are not");
}

function analyticFilms(outlineOrder, positiveOutline = false) {
  const S = G.WaffleBoardShape, project = A.project("Placed circular artwork"), board = project.documents.find(doc => doc.kind === "pcb");
  board.outline = [[0,0],[30,0],[30,20],[0,20]];
  const region = (id, shape, polarity) => {
    const points = S.flattenContour(shape.contour);
    return {id,kind:"graphic",layer:"Top",fill:true,closed:true,points,polarity,regionShape:{...shape,sig:S.signature(points)}};
  };
  const disk = {version:1,contour:[S.arc([22,10],3,0,180,true),S.line([19,10],[25,10])],
    cutouts:[[S.arc([22,9],.5,0,-180,false),S.arc([22,9],.5,-180,-360,false)]]};
  if (outlineOrder === "line-first") disk.contour.reverse();
  const restored = S.circle(positiveOutline ? .6 : .3,[24,9]);
  if (positiveOutline) restored.cutouts = [[S.arc([24,9],.1,0,0,false)]];
  board.items.push(region("sheet",S.fromPolygon([[17,5],[28,5],[28,15],[17,15]])),region("clear",disk,"clear"),
    region("restore",restored));
  if (outlineOrder) Object.assign(board.items[1],{width:.6,strokeOutline:true});
  if (positiveOutline) Object.assign(board.items[2],{width:.2,strokeOutline:true});
  const arc = {kind:"arc",c:[1,4],r:1,start:0,end:90,ccw:true};
  project.library.push({id:"placed",name:"Placed artwork",footprint:{pads:[],shapes:[
    {kind:"circle",layer:"Bottom",x:1,y:1,r:1,fill:true,width:.4},
    {kind:"circle",layer:"Bottom",x:4,y:1,r:.8,width:.2},
    {kind:"path",layer:"Bottom",arc,points:[[2,4],[1,3]],r:9,width:.15}
  ]}});
  board.items.push({id:"part",kind:"part",def:"placed",ref:"A1",value:"",layer:"Bottom",x:20,y:11,angle:90,mirror:true},
    {id:"two-point-fill",kind:"graphic",layer:"Bottom",fill:true,width:.2,points:[[10,7],[7,4]],
      arc:{kind:"arc",c:[7,7],r:3,start:0,end:90,ccw:true}},
    {id:"half-tick",kind:"graphic",layer:"Bottom",width:.2,points:[[4,1.0000005],[5,.0000005]],
      arc:{kind:"arc",c:[4,.0000005],r:1,start:270,end:0,ccw:true}});
  const saved = A.validate(A.clone(project)).documents.find(doc => doc.id === board.id).items.find(item => item.id === "two-point-fill");
  assert.ok(saved.fill && A.pathArc(saved),"two-point filled graphic with arc metadata survives project validation");
  const model = F.analyse(project,board), options = {date,origin:"absolute",model};
  const artwork = name => {
    const layer = F.gerberLayers(model).find(row => row.key === name);
    return F.gerber(model,layer,F.settle(options)).content;
  };
  const bottomGerber = artwork("Bottom");
  const top = parseGerber(artwork("Top")), bottom = parseGerber(bottomGerber), odb = R.read(G.WaffleODB.build(project,board,options).bytes);
  const step = odb.steps.get("pcb"), topODB = step.layers.get("top"), bottomODB = step.layers.get("bottom");
  const sample = (shapes, points) => points.map(([x,y]) => rasterize(shapes,{x0:x-.025,y0:-y-.025,w:1,h:1,s:.05})[0]);
  for (const {shapes} of [top,topODB])
    assert.deepEqual(sample(shapes,[[18,9],[20,9],[22,9],[24,9],[24.6,9],[23,10.2],[23,10.4],[24.35,9],[24.45,9]]),
      [1,0,1,positiveOutline ? 0 : 1,0,outlineOrder ? 0 : 1,1,positiveOutline ? 1 : 0,0],
      "curved clear preserves its hole, restored copper and every authored outline edge");
  for (const {shapes} of [bottom,bottomODB])
    assert.deepEqual(sample(shapes,[[19,10],[19,8.85],[19,7],[19.8,7],[16.707,9.293],[17,11],[8.5,5.5],[9.121,4.879]]),
      [1,1,0,1,1,0,1,0],"rotated mirrored disk, ring and quarter arc with the straight two-point fill fallback");
  assert.ok(top.arcRegionCount >= 3 && top.warnings.length === 0,"Gerber retains circular signed boundaries");
  assert.equal(top.arcDrawCount, (outlineOrder ? 1 : 0) + (positiveOutline ? 2 : 0),"curved outlines stay analytic");
  assert.equal(topODB.features.some(f => f.op === "A" && !f.dark),Boolean(outlineOrder));
  assert.equal(topODB.features.filter(f => f.op === "A" && f.dark).length,positiveOutline ? 2 : 0);
  assert.deepEqual([bottom.flashCount,bottom.arcDrawCount,bottom.warnings.length],[1,3,0],"Gerber retains a circular flash and three native circular strokes");
  assert.match(bottomGerber, /G03X5000000Y0I0J\d+D01\*/, "authored zero-degree endpoint keeps its native Gerber half-tick");
  assert.ok(bottomODB.features.some(f => f.op === "A" && f.first[0] === 16 && f.first[1] === -9 && f.end[0] === 17 && f.end[1] === -10));
  assert.ok(bottomODB.features.some(f => f.op === "A" && f.first[0] === 4 && f.end[0] === 5 && f.end[1] === 0));
  assert.match(odb.entries.get("steps/pcb/layers/top/features"), /\nOC /,"ODB encodes native region arcs");
  const ipc = G.WaffleIPC2581.build(project,board,options).content;
  const layer = name => new RegExp('<LayerFeature layerRef="'+name+'">([\\s\\S]*?)</LayerFeature>').exec(ipc)[1];
  assert.match(layer("TOP"), /polarity="NEGATIVE"[\s\S]*?<PolyStepCurve[\s\S]*?<Cutout>[\s\S]*?<PolyStepCurve/);
  if (outlineOrder) {
    assert.match(layer("TOP"), /polarity="NEGATIVE"[\s\S]*?<Line startX="19" startY="-10" endX="25" endY="-10"/);
    assert.match(layer("TOP"), /polarity="NEGATIVE"[\s\S]*?<Arc [^>]*centerX="22" centerY="-10"/);
  }
  if (positiveOutline) assert.match(layer("TOP"), /<Arc [^>]*centerX="24" centerY="-9"/);
  assert.match(layer("BOTTOM"), /<Arc startX="16" startY="-9" endX="17" endY="-10" centerX="16" centerY="-10" clockwise="true"/);
  assert.match(layer("BOTTOM"), /<Arc startX="4"[^>]* endX="5" endY="0"/);
  const view = G.WaffleResolvedGeometry.read({kind:"snapshot",project,root:board,
    revision:{kind:"snapshot",projectId:project.id,rootId:board.id,generation:"placed-artwork"}});
  const {features} = view.owner({kind:"item",id:"part",documentId:board.id,instancePath:[]});
  const placedArc = features.find(f => f.key.member[1] === "2").ink.centerline[0];
  assert.deepEqual(placedArc,{kind:"arc",center:[16,10],radius:1,start:90,sweep:-90},"resolved footprint uses the exact placed film arc");
}

function signedFootprints() {
  const S = G.WaffleBoardShape, project = A.project("Signed footprint"), board = project.documents.find(doc => doc.kind === "pcb");
  board.outline = [[0,0],[34,0],[34,20],[0,20]];
  const box = (x0,y0,x1,y1) => ({kind:"path",fill:true,closed:true,points:[[x0,y0],[x1,y0],[x1,y1],[x0,y1]]});
  const disk = S.circle(3,[0,0]), points = S.flattenContour(disk.contour);
  disk.cutouts = [[S.arc([0,0],.35,0,0,false)]];
  const shapes = [box(-4,-3,4,3),
    {kind:"path",fill:true,closed:true,points,polarity:"clear",regionShape:{...disk,sig:S.signature(points)}},
    {kind:"circle",fill:true,x:2.8,y:1.8,r:.45,polarity:"clear"},
    {kind:"path",width:.2,points:[[2,0],[0,-2]],arc:{kind:"arc",c:[0,0],r:2,start:0,end:90,ccw:true},
      polarity:"clear",net:"NON_CONDUCTIVE",maskExpansion:.08,pasteExpansion:.08},
    box(.85,-.175,1.15,.175)];
  project.library.push({id:"cut",name:"Signed aperture",footprint:{shapes,pads:[]}});
  board.items.push({kind:"part",id:"upper",ref:"A1",value:"",def:"cut",layer:"Top",x:10,y:10},
    {kind:"part",id:"lower",ref:"A2",value:"",def:"cut",layer:"Bottom",x:25,y:10,angle:90,mirror:true},
    {...box(23.7,9.7,24.1,10.3),kind:"graphic",id:"restore",layer:"Bottom"});
  assert.equal(A.validate(A.clone(project)).library[0].footprint.shapes[3].polarity,"clear","the authored source polarity survives project validation");
  const attribution = [];
  const model = F.analyse(project,board,{featureSource:(f,owner,member,layer) => {
    if (layer === "Top" || layer === "Bottom")
      attribution.push([owner.id,layer,shapes.indexOf(member),f.polarity === "clear",f.net ?? null]);
  }});
  const options = {model,date,origin:"absolute"};
  const gerber = name => {
    const layer = F.gerberLayers(model).find(row => row.key === name);
    return parseGerber(F.gerber(model,layer,F.settle(options)).content);
  };
  const odb = R.read(G.WaffleODB.build(project,board,options).bytes).steps.get("pcb");
  const sample = ({shapes}, points) => points.map(([x,y]) => rasterize(shapes,{x0:x-.025,y0:-y-.025,w:1,h:1,s:.05})[0]);
  const local = [[3,0],[0,1.1],[0,0],[1,0],[1.3,0],[2.8,1.8],[Math.SQRT2,-Math.SQRT2]];
  for (const [face,projectPoint,expected] of [
    ["Top",([x,y]) => [10+x,10+y],[1,0,1,1,0,0,0]],
    ["Bottom",([x,y]) => [25-y,10-x],[1,1,1,1,0,0,0]]
  ]) {
    for (const film of [gerber(face),odb.layers.get(face.toLowerCase())])
      assert.deepEqual(sample(film,local.map(projectPoint)),expected,"signed footprint preserves mask-out order, holes and later restore on " + face);
    assert.equal(gerber(face).arcDrawCount,1,"the negative quarter is a native draw");
    assert.equal(odb.layers.get(face.toLowerCase()).features.filter(f => f.op === "A" && !f.dark).length,1);
  }
  assert.deepEqual(attribution,[
    ...["upper","lower"].flatMap((owner,index) => [false,true,true,true,false].map((clear,member) =>
      [owner,index === 0 ? "Top" : "Bottom",member,clear,null])),
    ["restore","Bottom",-1,false,null]
  ],"output source attribution retains shape order, owner and resolved face without a conductive clear net");
  for (const name of ["Top mask","Top paste"])
    assert.deepEqual(sample(gerber(name),[[10+Math.SQRT2,10-Math.SQRT2]]),[1],"derived openings keep their native positive default");
  const xml = G.WaffleIPC2581.build(project,board,options).content;
  for (const [name,expected] of [["TOP",[false,true,true,true,false]],["BOTTOM",[false,true,true,true,false,false]]]) {
    const layer = new RegExp('<LayerFeature layerRef="'+name+'">([\\s\\S]*?)</LayerFeature>').exec(xml)[1];
    assert.deepEqual([...layer.matchAll(/<Set([^>]*)>/g)].map(([,attrs]) => attrs.includes('polarity="NEGATIVE"')),expected);
    assert.match(layer,/polarity="NEGATIVE"[\s\S]*?<Arc /);
  }
}

function polygonalFilms() {
  const project = A.project("Polygonal film"), board = project.documents.find(doc => doc.kind === "pcb");
  const graphic = (id, points, extra) => ({id, kind:"graphic", layer:"Top", points, ...extra});
  board.outline = [[0,0],[20,0],[20,10],[0,10]];
  board.items.push(
    graphic("outlined",[[3,2],[6,2],[6,5],[3,5]],{fill:true,strokeOutline:true,width:.22}),
    graphic("default-pen",[[8,2],[10,2]],{width:0}),
    graphic("omitted",[[12,2],[14,2]],{layer:"Mechanical 1",width:.22})
  );
  const native = JSON.stringify(project), settings = {date, origin:"absolute"};
  const {files, warnings} = F.build(project, board, settings);
  assert.ok(warnings.some(note => note.includes("Zero-width lines were plotted at the default width")));
  const film = parseGerber(files.find(file => file.name.endsWith(".GTL")).content);
  const odb = R.read(G.WaffleODB.build(project,board,settings).bytes).steps.get("pcb").layers.get("top");
  for (const {shapes} of [film, odb]) {
    const lit = (x,y) => rasterize(shapes,{x0:x-.005,y0:-y-.005,w:1,h:1,s:.01})[0];
    assert.deepEqual([lit(2.92,3),lit(2.86,3),lit(4,3),lit(9,2.08),lit(13,2)], [1,0,1,1,0]);
  }
  assert.equal(JSON.stringify(project),native);
}

function panelCheck() {
  const {project,board} = synthetic(), P = G.WafflePanel;
  // Use one rotated instance and one unrotated instance, with panel-local rails
  // and their independent fiducials and unplated tooling holes.
  const panel = P.create(project,{board:board.id,rows:1,cols:2,cells:{"0,1":{rotation:90}}});
  project.documents.push(panel);
  const V = G.WaffleVariants, fitted = V.create(project,{name:"Production"}), unpopulated = V.create(project,{name:"Diagnostics"});
  V.setParts(project,unpopulated.id,[V.keyOf(board.items.find(row => row.kind === "part"))],{fitted:false});
  V.setActive(project,fitted.id);
  const options = {date,origin:"absolute",drillOrigin:"shared",panelId:panel.id};
  const archive = G.WaffleODB.build(project,board.id,options), product = R.read(archive.bytes);
  const result = product.steps.get("panel"), single = product.steps.get("pcb");
  assert.deepEqual(result.repeat.map(row => [row.child,row.angle]),[["pcb",0],["pcb",90]]);
  assert.ok(result.profile.features[0].contours.length > 1,"Routed channels must remain profile cutouts");
  assert.ok(single.components.B.length > 0 && !result.components?.B?.length,"Component placement belongs to the reusable board step");
  const boms = [...product.entries].filter(([name]) => /^steps\/pcb\/boms\/.+\/bom$/.test(name));
  assert.equal(boms.length,2);
  assert.equal(boms.filter(([,text]) => /^REF R1$/m.test(text)).length,1,"The right variant omitted the unfitted component");
  assert.match(product.entries.get("steps/pcb/layers/comp_+_bot/components"),/\.comp_variant_list/);
  const gerbers = P.build(project,panel,{...options,drillDrawing:false,drillReport:false});
  for (const [ext, name] of [["GTL","top"],["GBL","bottom"],["GTS","solder_mask_top"],["GM1","profile_rout"]]) {
    const expected = gerbers.files.find(file => file.name.endsWith("." + ext));
    assert.ok(expected,"Missing reference panel film " + ext);
    bitmapDiff(R.panelLayer(product,name),parseGerber(expected.content),"Panel " + ext);
  }
  const nonPlated = gerbers.files.filter(file => /-NonPlated.*\.TXT$/.test(file.name)).map(file => parseExcellon(file.content));
  const nonPlatedLayers = [...product.matrix.layers.values()].filter(layer => {
    const holes = [result,single].flatMap(step => {
      const drill = step.layers.get(layer.name)?.drill;
      return drill ? [...drill.hits,...drill.slots] : [];
    });
    return layer.subtype !== "BACKDRILL" && holes.length && holes.every(hole => !hole.plated);
  });
  const shapes = nonPlatedLayers.flatMap(layer => R.panelLayer(product,layer.name).shapes), expected = holeShapes(nonPlated);
  bitmapDiff({shapes,bbox:bboxOf(shapes)},{shapes:expected,bbox:bboxOf(expected)},"Panel non-plated tooling and slots");
  // Flipped boards are drawn in the panel step itself, where each keeps nets of its own.
  Object.assign(panel.panel,{cols:3,cells:{"0,0":{mirror:true},"0,1":{mirror:true}}});
  const flipped = R.read(G.WaffleODB.build(project,board.id,options).bytes), nets = step => flipped.entries.get("steps/"+step+"/netlists/cadnet/netlist").match(/^\$\d+ \S+/gm).map(row => row.split(" ")[1]).filter(name => name !== "$NONE$");
  const own = R.read(G.WaffleODB.build(project,board.id,{...options,panelId:undefined}).bytes).entries.get("steps/pcb/netlists/cadnet/netlist").match(/^\$\d+ \S+/gm).length - 1;
  assert.ok(own > 1); assert.equal(nets("panel").length, 2*own, "two flipped boards, two sets of nets");
  assert.ok(nets("panel").every(name => /^B[12]_/.test(name)));
  assert.deepEqual([...flipped.entries].filter(([name]) => /^steps\/panel\/boms\/.+\/bom$/.test(name)).map(([,text]) => (text.match(/^REF R1_[12]$/gm) || []).length).sort(),[0,2],"each variant lists the parts of both");
  console.log("Panel STEP-REPEAT, mixed rotation, rails/cutouts, unplated tooling and four artwork films verified");
}

function matrixCheck(product) {
  const {layers,uid} = product.matrix, step = product.steps.get("pcb");
  for (const [film,copper] of [["solder_mask_top","top"],["solder_mask_bottom","bottom"]]) {
    const mask = layers.get(film);
    assert.equal(mask.type,"SOLDER_MASK");
    assert.equal(mask.polarity,"POSITIVE");
    assert.equal(uid.get(mask.reference).name,copper);
    assert.ok(step.layers.get(film).features.length,"Uncovered pads must be emitted as mask clearances");
  }
  const backdrills = [...layers.values()].filter(layer => layer.subtype === "BACKDRILL");
  const actual = backdrills.map(row => {
    const plot = step.layers.get(row.name);
    return [row.start,row.end,plot.drillDirection,plot.stop,plot.drill.hits.map(hit => +hit.stub.toFixed(6)).sort()];
  }).sort();
  assert.deepEqual(actual,[
    ["inner_2","bottom","bottom2top","inner_2",[.14]],
    ["top","inner_1","top2bottom","inner_1",[.11,.18]]
  ]);
  assert.ok([...layers.values()].some(row => row.type === "DRILL" && !row.subtype && row.start === "inner_2" &&
    row.end === "bottom" && step.layers.get(row.name).drillDirection === "bottom2top"));
  const route = [...layers.values()].find(row => row.type === "ROUT" &&
    step.layers.get(row.name).drill?.slots.some(slot => slot.plated));
  assert.equal(step.layers.get(route.name).features[0].attributes[".rout_plated"],true);
  const dielectric = [...layers.values()].filter(layer => layer.type === "DIELECTRIC");
  assert.equal(dielectric.length,3);
  assert.equal(step.attributes.get(dielectric[0].name).get(".dielectric_constant"),"4.2");
  assert.equal(product.stack.layers.get(dielectric[0].name).thickness,.2);
}

function flexAndMixedStacks() {
  const {project,board}=synthetic(), O=G.WaffleODB, S=G.WaffleStackup;
  const other = JSON.parse(JSON.stringify(board));
  other.id="different-odb-board";
  other.name="Thicker dielectric";
  other.stackup.layers.find(layer => layer.type==="Dielectric").thickness = .36;
  project.documents.push(other);
  const panel = G.WafflePanel.create(project,{board:board.id,rows:1,cols:2,cells:{"0,1":{board:other.id}}});
  project.documents.push(panel);
  assert.throws(() => O.build(project,board.id,{date,panelId:panel.id}), /Thicker dielectric have different physical stacks at layer/);
  other.stackup.layers.find(layer => layer.type==="Dielectric").thickness = .2;
  const panelModel = G.WafflePanel.analyse(project,panel.id,{date,odbRepeat:true});
  assert.equal(panelModel.physicalStack,panelModel.odbBoards.get(board.id).physicalStack,"Panel foils use their base board's stack");
  assert.notEqual(panelModel.physicalStack,panelModel.odbBoards.get(other.id).physicalStack,"Each board resolves its own physical stack");
  const compatible = R.read(O.build(project,board.id,{date,panelId:panel.id}).bytes);
  assert.ok(compatible.steps.has("pcb_2"),"Distinct compatible boards share one panel stack");
  assert.notEqual(compatible.steps.get("pcb").layers.get("top").id,compatible.steps.get("pcb_2").layers.get("top").id);
  const savedStack=board.stackup;
  delete board.stackup;
  delete other.stackup;
  const derivedPanel=G.WafflePanel.analyse(project,panel.id,{date,odbRepeat:true});
  assert.ok([...derivedPanel.odbBoards.values()].every(model=>model.physicalStack.derived));
  assert.notEqual(derivedPanel.odbBoards.get(board.id).physicalStack,derivedPanel.odbBoards.get(other.id).physicalStack);
  board.stackup=savedStack;

  const flex = S.flexLayers(["Top","Bottom"],S.stored(board).layers);
  const flexWithStiffener = [...flex, {type:"Stiffener",name:"Bottom Stiffener",material:"FR-4",thickness:.25}];
  board.stackup.substacks = [{id:"tail",name:"Tail",flex:true,layers:flexWithStiffener}];
  board.stackup.regions = [
    {id:"rigid",name:"Body",stack:"main",points:[[0,0],[9,0],[9,12],[0,12]]},
    {id:"flex",name:"Tail",stack:"tail",points:[[9,0],[18,0],[18,12],[9,12]]}
  ];
  board.stackup.bends = [
    {id:"bend1",name:"Main Bend",a:[12,0],b:[12,12],angle:90,radius:1.2,width:2,dynamic:false,order:1}
  ];
  board.items.push(
    {id:"rf-rigid-pad",kind:"pad",layer:"Top",x:4,y:6,w:1,h:.6,shape:"rect",net:"RF_R"},
    {id:"rf-flex-pad",kind:"pad",layer:"Top",x:15,y:6,w:1,h:.6,shape:"rect",net:"RF_F"}
  );
  const rfBytes = O.build(project,board.id,{date,origin:"absolute"}).bytes;
  const rf = R.read(rfBytes), rfStep = rf.steps.get("pcb");
  // Matrix layers: solder mask, coverlay, stiffener, adhesive dielectrics, rigid_flex_zones, bend_area.
  assert.equal(rf.matrix.layers.get("coverlay_top").subtype,"COVERLAY");
  assert.equal(rf.matrix.layers.get("coverlay_bottom").subtype,"COVERLAY");
  assert.equal(rf.matrix.layers.get("stiffener_bottom").type,"MASK");
  assert.equal(rf.matrix.layers.get("stiffener_bottom").subtype,"STIFFENER");
  assert.equal(rf.matrix.layers.get("rigid_flex_zones").subtype,"RIGID_FLEX");
  assert.equal(rf.matrix.layers.get("bend_area").subtype,"BEND_AREA");
  assert.equal(rf.matrix.layers.get("top").subtype,"SIGNAL_FLEX");
  assert.equal(rf.matrix.layers.get("bottom").subtype,"SIGNAL_FLEX");
  assert.equal(rf.matrix.layers.get("inner_1").subtype,"","Rigid-only inner plane stays rigid");
  assert.ok(rf.entries.get("matrix/matrix").includes("DIELECTRIC_TYPE=ADHESIVE"),"Adhesive dielectric type emitted");
  // Stackup XML: primary rigid + flex tail substack (no duplicate main), zones aligned with stackup thickness, bend areas.
  assert.deepEqual([rf.stack.name,rf.stack.type],["Rigid","RIGID"]);
  assert.equal(rf.stack.substacks.length,1,"Flex tail substack without duplicate main stackup");
  assert.deepEqual(rf.stack.substacks.map(s=>[s.name,s.type]),[["Tail","FLEX"]]);
  assert.equal(rf.stack.zones.length,2);
  assert.deepEqual(rf.stack.zones.map(z=>[z.name,z.type]),[["Body","RIGID"],["Tail","FLEX"]]);
  assert.equal(rf.stack.zones[0].thickness,rf.stack.total,"Main zone thickness matches primary stackup");
  assert.equal(rf.stack.zones[1].thickness,rf.stack.substacks[0].total,"Substack zone thickness matches substack");
  assert.equal(rf.stack.bends.length,1);
  assert.deepEqual([rf.stack.bends[0].name,rf.stack.bends[0].angle,rf.stack.bends[0].radius,rf.stack.bends[0].order],
    ["Main Bend",90,1.2,1]);
  // Rigid-flex feature attributes and geometry.
  const zonesPlot = rfStep.layers.get("rigid_flex_zones");
  assert.equal(zonesPlot.features.length,2);
  assert.ok(zonesPlot.features.some(f=>f.attributes[".rigid_region"]===true));
  assert.ok(zonesPlot.features.some(f=>f.attributes[".flex_region"]===true));
  const bendPlot = rfStep.layers.get("bend_area");
  assert.ok(bendPlot.features.some(f=>f.op==="S" && f.attributes[".bend_area"]===true && f.attributes[".bend_angle"]==="90"));
  assert.ok(bendPlot.features.some(f=>f.op==="L" && f.attributes[".bend_line"]===true && f.attributes[".bend_radius"]==="1.2"));
  const stiffPlot = rfStep.layers.get("stiffener_bottom");
  assert.equal(stiffPlot.features.length,1,"One stiffener outline surface on Tail");
  assert.equal(stiffPlot.features[0].attributes[".stiffener"],true);
  assert.ok(rfStep.layers.get("coverlay_top").features.length>=1,"Flex pad opening emitted in coverlay_top");
  // Step attrlist carries rigid-flex summary attributes.
  assert.match(rf.entries.get("steps/pcb/attrlist"),/\.rigid_flex=yes/);
  assert.match(rf.entries.get("steps/pcb/attrlist"),/\.stackup_zones=2/);
  assert.match(rf.entries.get("steps/pcb/attrlist"),/\.bend_count=1/);
  // CADNET exposes pads open in EITHER solder_mask_top (rigid) OR coverlay_top (flex).
  assert.equal(rfStep.electrical.points.find(p=>p.net==="RF_R")?.exposed,"e","Rigid pad open through solder mask");
  assert.equal(rfStep.electrical.points.find(p=>p.net==="RF_F")?.exposed,"e","Flex pad open through coverlay");
  // Deterministic rigid-flex bytes.
  assert.ok(toArray(O.build(project,board.id,{date,origin:"absolute"}).bytes).equals(toArray(rfBytes)));

  board.stackup = {version:1,main:{name:"Flex",flex:true},layers:flex};
  board.items = [
    {id:"t",kind:"pad",layer:"Top",x:4,y:3,w:1,h:.6,shape:"rect",net:"T"},
    {id:"b",kind:"pad",layer:"Bottom",x:5,y:7,w:1,h:.6,shape:"rect",net:"B"}
  ];
  const result = R.read(O.build(project,board.id,{date,origin:"absolute"}).bytes);
  assert.equal(result.stack.total,.195,"The polyimide, adhesive, coverlay and copper thicknesses all contribute");
  assert.equal(result.matrix.layers.get("top").subtype,"SIGNAL_FLEX");
  assert.equal(result.matrix.layers.get("bottom").subtype,"SIGNAL_FLEX");
  assert.ok([...result.matrix.layers.values()].filter(layer=>layer.type==="DIELECTRIC").every(layer=>layer.form==="FLEX"));
  for (const [side,opening] of [["top",[3.4,-3.4,4.6,-2.6]],["bottom",[4.4,-7.4,5.6,-6.6]]]) {
    const name = "coverlay_"+side, layer = result.matrix.layers.get(name), plot = result.steps.get("pcb").layers.get(name);
    assert.equal(layer.type,"SOLDER_MASK");
    assert.equal(layer.subtype,"COVERLAY");
    assert.equal(layer.polarity,"POSITIVE");
    assert.equal(plot.features.length,1,"Only the pad opening belongs in the coverlay film");
    assert.deepEqual(plot.bbox,opening);
    assert.equal(result.stack.layers.get(name).thickness,.0125);
    assert.ok(!result.matrix.layers.has("solder_mask_"+side),"No solder resist row in this stack");
  }
  assert.deepEqual(result.steps.get("pcb").electrical.points.map(row=>[row.net,row.exposed]).sort(),[["B","e"],["T","e"]]);

  // One copper layer: a substack is the whole board, and the main stack with the second layer is nowhere on it.
  const two = board.stackup, holes = board.items;
  board.stackup = {...two,substacks:[{id:"one",name:"One",flex:true,layers:S.flexLayers(["Top"],two.layers.filter(S.isCopper))}],regions:[{id:"r",name:"All",stack:"one",points:board.outline}]};
  board.items = [{id:"h",kind:"pad",layer:"Multi",x:4,y:3,w:1,h:1,shape:"circle",drill:.5,net:"T"}];
  const single = R.read(O.build(project,board.id,{date,origin:"absolute"}).bytes).matrix.layers;
  assert.ok(single.has("top") && !single.has("bottom"));
  assert.deepEqual([...single.values()].filter(l=>l.type==="DRILL").map(l=>[l.start,l.end]),[["top","top"]]);
  board.stackup = two; board.items = holes;

  // A stiffener with its own outline, on a board without regions.
  board.stackup.stiffeners = [{id:"s1",name:"Tail",side:"Bottom",material:"FR-4",thickness:.2,points:[[1,1],[6,1],[6,4],[1,4]]}];
  S.touch(board);
  {
    const own = R.read(O.build(project,board.id,{date,origin:"absolute"}).bytes), plot = own.steps.get("pcb").layers.get("stiffener_bottom");
    assert.equal(own.matrix.layers.get("stiffener_bottom").subtype,"STIFFENER");
    assert.equal(plot.features.length,1);
    assert.deepEqual([plot.bbox[2]-plot.bbox[0],plot.bbox[3]-plot.bbox[1]],[5,3]);
    assert.ok(!own.matrix.layers.has("stiffener_top"));
  }
  delete board.stackup.stiffeners;
  S.touch(board);

  // Regression: stepped 4L+2L rigid board + shared Top Stiffener/Bottom Solder Mask across main and substacks (Finding 1).
  {
    const base4 = S.preset("4").layers;
    const step2 = [
      {type:"Overlay",name:"Top Overlay",material:"",thickness:0},
      {type:"Solder Mask",name:"Top Solder",material:"Solder Resist",thickness:.01016,dk:3.5},
      {...base4.find(l=>l.key==="Top"),key:"Top"},
      {type:"Dielectric",name:"Step Core",material:"FR-4",thickness:.4,dielectric:"Core",dk:4.5,df:.02},
      {...base4.find(l=>l.key==="Inner 1"),key:"Inner 1"},
      {type:"Solder Mask",name:"Bottom Solder",material:"Solder Resist",thickness:.01016,dk:3.5},
      {type:"Overlay",name:"Bottom Overlay",material:"",thickness:0}
    ];
    board.stackup = {
      version:1, main:{name:"Rigid 4L",flex:false}, layers:base4,
      substacks:[{id:"step2",name:"Step 2L",flex:false,layers:step2}],
      regions:[
        {id:"r1",name:"Main",stack:"main",points:[[0,0],[10,0],[10,12],[0,12]]},
        {id:"r2",name:"Pocket",stack:"step2",points:[[10,0],[18,0],[18,12],[10,12]]}
      ]
    };
    const stepped = R.read(O.build(project,board.id,{date,origin:"absolute"}).bytes);
    assert.equal(stepped.stack.name,"Rigid 4L");
    assert.deepEqual(stepped.stack.substacks.map(s=>s.name),["Step 2L"]);

    // Board with bends (rigid-flex metadata without split/coverlay/stiffener) in a panel:
    // panel step must not carry .rigid_flex attributes, while board step does (Finding 8f).
    board.stackup = {
      version:1, main:{name:"Rigid 4L",flex:false}, layers:base4,
      bends:[{id:"b-panel",name:"Panel Bend",a:[6,0],b:[6,12],angle:45,radius:1.5,width:1,dynamic:false,order:1}]
    };
    const otherBend = JSON.parse(JSON.stringify(board));
    otherBend.id = "bend-clone";
    project.documents.push(otherBend);
    const bendPanel = G.WafflePanel.create(project,{board:board.id,rows:1,cols:2,cells:{"0,1":{board:otherBend.id}}});
    project.documents.push(bendPanel);
    const panelOut = R.read(O.build(project,board.id,{date,panelId:bendPanel.id}).bytes);
    assert.match(panelOut.entries.get("steps/pcb/attrlist"),/\.rigid_flex=yes/);
    assert.ok(!panelOut.entries.get("steps/panel/attrlist")?.includes(".rigid_flex=yes"),"Panel step omits .rigid_flex");
    project.documents = project.documents.filter(d=>d.id!==otherBend.id && d.id!==bendPanel.id);
  }

  // Regression: monotonic matrix/stackup order for full top+bottom stiffener/coverlay + adhesives,
  // shared Top Stiffener on main+sub, duplicate StackupNames, and sanitized &N/attrlist strings (Findings 1, 2, 3, 8a, 8f).
  {
    const base4 = JSON.parse(JSON.stringify(S.preset("4").layers));
    const mainWithStiff = [
      base4[0],
      {type:"Stiffener",name:"Main Top Stiffener",material:"FR-4; Main\nStiff™",thickness:.2},
      ...base4.slice(1)
    ];
    const inner1 = base4.find(l=>l.key==="Inner 1"), inner2 = base4.find(l=>l.key==="Inner 2");
    const fullFlex = [
      {type:"Stiffener",name:"Top Stiffener",material:"PI; Top\nLine2",thickness:.15},
      {type:"Adhesive",name:"Top Stiffener Adhesive",material:"PSA Top",thickness:.025,dk:3.5,df:.02},
      {type:"Coverlay",name:"Top Coverlay",material:"Polyimide",thickness:.0125,dk:3.4,df:.004},
      {type:"Adhesive",name:"Top Coverlay Adhesive",material:"Acrylic Top",thickness:.025,dk:3.6,df:.02},
      {...inner1,key:"Inner 1"},
      {type:"Dielectric",name:"Flex Core",material:"Polyimide",thickness:.05,dielectric:"Core",dk:3.4,df:.004},
      {...inner2,key:"Inner 2"},
      {type:"Adhesive",name:"Bottom Coverlay Adhesive",material:"Acrylic Bot",thickness:.025,dk:3.6,df:.02},
      {type:"Coverlay",name:"Bottom Coverlay",material:"Polyimide",thickness:.0125,dk:3.4,df:.004},
      {type:"Adhesive",name:"Bottom Stiffener Adhesive",material:"PSA Bot",thickness:.025,dk:3.5,df:.02},
      {type:"Stiffener",name:"Bottom Stiffener",material:"FR-4; Bot\r\nGrade©",thickness:.25}
    ];
    const flexCopy = JSON.parse(JSON.stringify(fullFlex));
    board.stackup = {
      version:1, main:{name:"Flex",flex:false}, layers:mainWithStiff,
      substacks:[
        {id:"tail-a",name:"Flex",flex:true,layers:fullFlex},
        {id:"tail-b",name:"Flex",flex:true,layers:flexCopy}
      ],
      regions:[
        {id:"r-main",name:"Body; Main\nRow2",stack:"main",points:[[0,0],[6,0],[6,12],[0,12]]},
        {id:"r-a",name:"Tail; A\r\n©",stack:"tail-a",points:[[6,0],[12,0],[12,12],[6,12]]},
        {id:"r-b",name:"Tail B",stack:"tail-b",points:[[12,0],[18,0],[18,12],[12,12]]}
      ],
      bends:[
        {id:"b-semi",name:"Bend; 1\nFold™",a:[9,0],b:[9,12],angle:90,radius:1.5,width:2,dynamic:false,order:1}
      ]
    };
    const out = R.read(O.build(project,board.id,{date,origin:"absolute"}).bytes);
    // Strict monotonic order verified by R.read; also verify physical order of tail-a's 11 layers in matrix.
    const subA = out.stack.substacks[0];
    const subNums = [...subA.layers.keys()].map(name=>out.matrix.layers.get(name).num);
    assert.equal(subNums.length,11);
    for (let i=1;i<subNums.length;i++) assert.ok(subNums[i]>subNums[i-1],"Strict monotonic matrix order at index "+i);
    assert.deepEqual([subA.layers.keys().next().value,[...subA.layers.keys()].at(-1)],["stiffener_top","stiffener_bottom"]);
    // Deduplicated StackupNames and aligned Zone references/thicknesses.
    assert.equal(out.stack.name,"Flex");
    assert.deepEqual(out.stack.substacks.map(s=>s.name),["Flex_2","Flex_3"]);
    assert.deepEqual(out.stack.zones.map(z=>z.stackup),["Flex","Flex_2","Flex_3"]);
    assert.equal(out.stack.zones[1].thickness,out.stack.substacks[0].total);
    // Sanitized &N strings and attrlist values: no raw semicolons, CR/LF or non-ASCII.
    for (const layerName of ["rigid_flex_zones","bend_area","stiffener_top","stiffener_bottom"]) {
      const plot = out.steps.get("pcb").layers.get(layerName);
      for (const s of plot.strings.values()) assert.ok(!/[;\r\n]/.test(s) && /^[\x20-\x7e]*$/.test(s),"Sanitized &N string: "+s);
    }
    const stiffAttr = out.entries.get("steps/pcb/layers/stiffener_top/attrlist");
    assert.match(stiffAttr,/\.stiffener_material=FR-4_ Main Stiff\?/);
    assert.ok(!stiffAttr.includes(";"));

    // Panel export rejects boards with coverlay or stiffeners (Finding 8f).
    board.stackup = {version:1, main:{name:"Stiffened",flex:false}, layers:mainWithStiff};
    const panelStiff = G.WafflePanel.create(project,{board:board.id,rows:1,cols:2});
    project.documents.push(panelStiff);
    assert.throws(()=>O.build(project,board.id,{date,panelId:panelStiff.id}),/does not support boards with coverlay or stiffeners/);
    project.documents = project.documents.filter(d=>d.id!==panelStiff.id);
  }
  console.log("ODB++ matrix stack, backdrill spans, plated routs, rigid-flex zones/bends/stiffeners/coverlays and mixed-stack checks verified");
}

function manufacturingReuse() {
  require("../../app/shell/project-io-staging/output-jobs.js");
  const {project,board}=synthetic(), settings={date}, J=G.WaffleOutputJobs;
  const gerber={kind:"gerber",options:{drill:false,readme:false}};
  const odb={kind:"odb",options:{}};
  const calls=[];
  G.WaffleFabOutputs={...F,analyse(project,board,options) {
    const model=F.analyse(project,board,options);
    calls.push(model);
    return model;
  }};
  function run(gerberOptions,odbOptions,context=settings) {
    calls.length=0;
    const job={name:"Combined fabrication",board:board.id,outputs:[
      {...gerber,options:{...gerber.options,...gerberOptions}},{...odb,options:odbOptions}
    ]};
    const result=J.run(project,job,context);
    assert.ok(result.report.ok,result.report.outputs.map(row=>row.message).join(" "));
  }
  try {
    for (const mode of [false,true]) {
      run({omitUnconnectedMidLayerPads:mode},{omitUnconnectedMidLayerPads:mode});
      assert.equal(calls.length,1,"Matching native fabrication outputs share one model");
      assert.equal(calls[0].physicalStack.layers.filter(G.WaffleStackup.isCopper).length,4);
      assert.ok(F.gerberLayers(calls[0]).some(layer=>layer.fileFunction==="Copper,L2,Inr,Plane"));
    }
    run({omitUnconnectedMidLayerPads:true},{omitUnconnectedMidLayerPads:false});
    assert.equal(calls.length,2,"Different isolated-land settings need separate models");
    run({},{},{...settings,provenance:{}});
    assert.equal(calls.length,2,"The retained-source ODB path owns its analysis");
    const variant=G.WaffleVariants.create(project,{name:"Different assembly"});
    const part=board.items.find(row=>row.kind==="part"), V=G.WaffleVariants;
    V.setParts(project,variant.id,[V.keyOf(part)],{fitted:false});
    run({variant:variant.id},{variant:variant.id});
    assert.equal(calls.length,1,"Matching variants may share the model");
    assert.equal(calls[0].dnp.size,1);
    run({variant:variant.id},{variant:""});
    assert.equal(calls.length,2,"Assembly variants use separate models");
    assert.equal(calls[1].dnp.size,0);

    delete board.stackup;
    run({},{});
    assert.equal(calls.length,1);
    assert.equal(calls[0].physicalStack.derived,true);
    const outer=F.gerberLayers(calls[0]).find(layer=>layer.ext==="GTL");
    assert.equal(outer.fileFunction,"Copper,L1,Top","Derived stacks omit the optional copper type in Gerber");
  } finally {
    G.WaffleFabOutputs=F;
  }
}

function negativeReader() {
  assert.throws(() => R.profileOrFeatures("F 0\n"), /UNITS/);
  assert.throws(() => R.profileOrFeatures("UNITS=MM\nF 1\nP 0 0 5 P 0 0\n"), /Missing symbol index/);
  assert.throws(() => R.profileOrFeatures("UNITS=MM\n$0 r500\nA 1 0 0 1 0 0 0 P 0 X"), /Invalid arc direction/);
  assert.throws(() => R.profileOrFeatures("UNITS=MM\nF 1\nS P 0\nOB 0 0 I\nOS 2 0\nOS 2 2\nOE\nSE"), /Unclosed feature polygon/);
  assert.throws(() => R.profileOrFeatures("UNITS=MM\nF 2\n$0 r300\nP 0 0 0 P 0 0"), /feature count/);
  const actual = R.profileOrFeatures("UNITS=MM\n$0 r500\nA 1 0 0 1 0 0 0 P 0 N");
  const known = parseGerber("%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,0.5*%\nD10*\nG75*\nX1000000Y0D02*\nG03X0Y1000000I-1000000J0D01*\nM02*");
  bitmapDiff(actual,known,"ODB++ CCW true arc against independent Gerber input");
  const opposite = R.profileOrFeatures("UNITS=MM\n$0 r500\nA 1 0 0 1 0 0 0 P 0 Y");
  assert.ok(R.layerXor(opposite,known).differ > 100,"Changing true arc direction escapes the oracle");
}

function archiveStreaming() {
  const vm = require("node:vm"), {createHash} = require("node:crypto");
  const readApp = name => fs.readFileSync(require("../support/app-source-paths.cjs").appFile(name+".js"),"utf8");
  const zip = readApp("zip"), source = readApp("odb");
  const isolatedArchive = TextEncoder => {
    const sandbox = vm.createContext({TextEncoder,WaffleZipDeflate:G.WaffleZipDeflate});
    vm.runInContext(zip,sandbox);
    vm.runInContext(source.replace("Object.freeze({build})","Object.freeze({build,tgz})"),sandbox);
    return sandbox;
  };
  // Split an astral character across an encoding-window boundary and another
  // across a 1 MiB deflate boundary. Include both kinds of lone surrogate.
  const prefix = "0".repeat(65535)+"🚀\0é中\ud800";
  const aligned = 1024*1024-1024-2-Buffer.byteLength(prefix);
  const data = prefix+"x".repeat(aligned)+"🌐\udc00";
  const longPath = "z/"+"a".repeat(95);
  const files = new Map([[longPath,"µ tall text\n"],["empty",""],["empty-folder",null],["a",data]]);
  const normal = isolatedArchive(TextEncoder);
  const bytes = normal.WaffleODB.tgz("archive",files);
  assert.equal(createHash("sha256").update(bytes).digest("hex"),
    "8fff4a101189cfe76a3e6a261970bb560e17efbab9a245ecf51518bb2ec5e67f","gzip bytes from the buffered 0a34b69c writer");
  const {entries} = R.unpack(bytes);
  assert.deepEqual([...entries],[["a",Buffer.from(data).toString("utf8")],["empty",""],[longPath,"µ tall text\n"]]);
  class EncodeOnly {
    encode(text) {return new TextEncoder().encode(text);}
  }
  for (const Encoder of [undefined,EncodeOnly]) {
    const fallback = isolatedArchive(Encoder).WaffleODB.tgz("archive",files);
    assert.ok(toArray(fallback).equals(toArray(bytes)),"The UTF-8 fallback must produce identical archive bytes");
  }
  assert.throws(() => normal.WaffleODB.tgz("archive",new Map([["x".repeat(101),""]])),/archive member name is too long/);
  const block = "x".repeat(1024*1024), oversized = new Map(Array.from({length:192},(_,i)=>["member-"+i,block]));
  normal.WaffleZipDeflate = class {
    constructor() {throw Error("The size guard must run before allocating the compressor.");}
  };
  assert.throws(() => normal.WaffleODB.tgz("archive",oversized),/exceeds the archive byte limit/);
}

function fontCheck(product) {
  const {metrics,glyphs} = product.font;
  assert.deepEqual(metrics,[.4,.9,.2]);
  assert.equal(glyphs.size,94);
  assert.deepEqual(glyphs.get("\\")[0],{start:[0,.8],end:[.4,.2],polarity:"P",ends:"R",width:.03});
  assert.ok(glyphs.get("A").some(stroke=>stroke.end[0]===.2 && stroke.end[1]===.8));
  assert.ok(glyphs.get("g").some(stroke=>stroke.end[1]===0),"A lowercase descender reaches the font origin");
  for (const character of ["!","\"","#",";","_","~"]) assert.ok(glyphs.get(character).length,character);
  const source = product.entries.get("fonts/standard");
  assert.equal(G.WaffleZip.crc32(G.WaffleZip.utf8(source)),0x2af003b2,"The complete ODB++ font keeps its established bytes");
  assert.throws(() => R.standardFont(source.replace(/CHAR ~\n[\s\S]+$/,"")),/all 94/);
  assert.throws(() => R.standardFont(source.replace(" P R "," P X ")),/Invalid font line/);
  assert.throws(() => R.standardFont(source.trimEnd().replace(/\nECHAR$/,"")),/Invalid font line/);
}

function ipc356(project, board, source, pcbSource) {
  const result = R.read(G.WaffleODB.build(project,board.id,{date,origin:"absolute"}).bytes), step = result.steps.get("pcb");
  const unit = /^P\s+UNITS CUST ([01])$/m.exec(source)?.[1];
  assert.equal(unit,"0","The pinned external netlist uses 0.0001-inch coordinate increments");
  assert.ok(/^999$/m.test(source),"The external IPC-D-356 payload is complete");
  const [ox,oy] = [40.9,173.1]; // aux_axis_origin in the independently published PCB fixture.
  const records = source.split(/\r?\n/).filter(row => /^(317|327|367)/.test(row)).map(row => {
    const coord = /X([+-]\d{6})Y([+-]\d{6})/.exec(row);
    assert.ok(coord,"IPC-D-356 missing a fixed-width coordinate pair");
    const tool = /D(\d{4})([PU])/.exec(row.slice(31,41));
    return {net:row.slice(3,17).trim(),ref:row.slice(20,26).trim(),pin:row.slice(27,31).trim(),
      x:ox + Number(coord[1]) * .00254,y:-oy + Number(coord[2]) * .00254,
      tool:tool && {diameter:Number(tool[1]) * .00254,plated:tool[2] === "P"}};
  });
  assert.ok(records.length > 1000,"The exported reference must contain real fabrication test points");
  const actual = new Map();
  for (const part of [...step.components.T,...step.components.B]) for (const pin of part.pins.values()) {
    const key = decodeURIComponent(part.ref)+"/"+decodeURIComponent(pin.name);
    if (!actual.has(key)) actual.set(key,[]);
    actual.get(key).push(pin);
  }
  const noConnect = new Set(Array.from(pcbSource.matchAll(/\(net \d+ "unconnected-\(([^-]+)-[^"]*-Pad([^)"\s]+)\)"\)/g),
    ([_,ref,pin]) => ref+"/"+pin));
  const names = new Map(), inverse = new Map(), vias = [];
  let checks = 0, unassigned = 0, unassignedCad = 0, mechanical = 0, maxError = 0;
  const drilled = [...step.layers.values()].flatMap(layer => layer.drill?.hits ?? []);
  const error = (a,b) => Math.hypot(a.x-b.x,a.y-b.y);
  for (const test of records) {
    if (test.ref === "VIA") { vias.push(test); continue; }
    if (!test.ref || !test.pin) {
      assert.ok(test.net === "N/C" && test.tool && drilled.some(row => error(row,test) < .0037 &&
        row.plated === test.tool.plated && Math.abs(row.d-test.tool.diameter) < .002),
      "Unnumbered IPC-D-356 drill was not preserved: " + JSON.stringify(test));
      mechanical++;
      continue;
    }
    const key = test.ref+"/"+test.pin, hits = actual.get(key) ?? [];
    const point = hits.find(row => error(row,test) < .0037);
    assert.ok(point, "IPC-D-356 endpoint missing from ODB++: " + JSON.stringify({test,hits}));
    maxError = Math.max(maxError,error(point,test));
    if (test.net === "N/C" || noConnect.has(key)) {
      assert.equal(point.net,"$NONE$","Unconnected source contact acquired a real net: " + key);
      if (!test.tool || test.tool.plated) {
        const contact = step.electrical.points.find(row => row.net === "$NONE$" && error(row,test) < .0037 &&
          !row.flags.includes("v") && (!test.tool || Math.abs(row.r * 2 - test.tool.diameter) < .002));
        assert.ok(contact,"Unassigned IPC-D-356 contact missing from CADNET: " + JSON.stringify(test));
        unassignedCad++;
      }
      unassigned++;
      continue;
    }
    assert.notEqual(point.net,"$NONE$","Assigned IPC-D-356 contact lost its net: " + key);
    assert.ok(!names.has(test.net) || names.get(test.net) === point.net, "IPC-D-356 net was split: " + test.net);
    assert.ok(!inverse.has(point.net) || inverse.get(point.net) === test.net, "Two IPC-D-356 nets were shorted");
    names.set(test.net,point.net);
    inverse.set(point.net,test.net);
    checks++;
  }
  let viaChecks = 0;
  for (const test of vias) {
    const net = names.get(test.net);
    if (!net || test.net === "N/C") continue;
    const point = step.electrical.points.find(row => row.net === net && row.flags.includes("v") && error(row,test) < .0037);
    assert.ok(point,"IPC-D-356 plated via missing from ODB++: " + JSON.stringify(test));
    maxError = Math.max(maxError,error(point,test));
    viaChecks++;
  }
  assert.ok(checks > 100 && viaChecks > 100);
  assert.equal(checks+unassigned+viaChecks+mechanical, records.length, "Unclassified IPC-D-356 contact");
  console.log(JSON.stringify({reference:"KiCad 9.0.9 video.d356",records:records.length,componentPins:checks,
    vias:viaChecks,unassigned,unassignedCad,mechanical,netGroups:names.size,maxPositionErrorMm:maxError}));
}

function profileNormalization() {
  const O = G.WaffleODB, S = G.WaffleBoardShape;
  const poly = pts => S.polySegments(pts, true);
  const sample = (shapes, x, y) => rasterize(shapes, {x0:x-.005, y0:-y-.005, w:1, h:1, s:.01})[0];

  // 1. Micro-hairpin corner artifact (7.8 um x 15 nm) + degenerate zero-length closing segment (oak-ng2092).
  {
    const {project, board} = synthetic();
    const contour = [
      S.line([0,2], [0,10]),
      S.arc([2,10], 2, 180, 270, true),
      S.line([2,12], [18,12]),
      S.arc([18,10], 2, 270, 0, true),
      S.line([20,10], [19.999985,10.0078]),
      S.line([19.999985,10.0078], [19.999985,2]),
      S.arc([18,2], 2, 0, 90, true),
      S.line([18,0], [2,0]),
      S.arc([2,2], 2, 90, 180, true),
      {kind:"line", a:[0,2], b:[0,2]}
    ];
    board.outline = S.flattenContour(contour);
    board.boardShape = {version:1, contour, sig:S.signature(board.outline)};
    for (const units of ["mm", "in"]) {
      const built = O.build(project, board.id, {date, origin:"absolute", units});
      const read = R.read(built.bytes);
      const contours = read.steps.get("pcb").profile.features[0].contours;
      assert.equal(contours.length, 1);
      assert.equal(contours[0].kind, "I");
      assert.ok(Math.abs(Math.abs(S.polyArea(contours[0].points)) - Math.abs(S.signedArea(contour))) < 0.05, units);
    }
  }

  // 2. Flush edge notches (mosaic-g5-smart) + overhanging edge cutout (antmicro-usp) + strictly-interior arc hole.
  {
    const {project, board} = synthetic();
    board.outline = [[0,0],[24,0],[24,14],[0,14]];
    const flushArcNotch = [
      S.line([5,0], [8,0]),
      S.arc([6.5,0], 1.5, 0, 180, false),
    ];
    // In Y-down: center [6.5,0], start=0 is [8,0], end=180 is [5,0], ccw=false goes through 270 ([6.5,1.5]) inside the board!
    const flushRectNotch = poly([[10,14],[13,14],[13,11.5],[10,11.5]]);
    const overhangCutout = poly([[-0.5,3.8],[3,3.8],[3,8.2],[-0.5,8.2]]);
    const interiorCircle = [S.arc([18,7], 1.2, 0, 0, false)];
    board.boardShape = S.normalize({
      version:1,
      contour:poly(board.outline),
      cutouts:[flushArcNotch, flushRectNotch, overhangCutout, interiorCircle],
      sig:S.signature(board.outline)
    });
    for (const units of ["mm", "in"]) {
      const built = O.build(project, board.id, {date, origin:"absolute", units});
      assert.ok(!built.warnings.some(w => w.includes("Intersecting cutout paths")), units);
      const read = R.read(built.bytes);
      const step = read.steps.get("pcb");
      assert.deepEqual(step.profile.features[0].contours.map(c => c.kind), ["I", "H"], units);
      assert.equal(read.entries.get("steps/pcb/profile").match(/^OC .* N$/gm)?.length, 3, "interior hole keeps 3 exact arcs");
      const expectedIslandArea = 24 * 14 - (Math.PI * 1.5 * 1.5 / 2) - (3 * 2.5) - (3 * 4.4);
      const actualIslandArea = Math.abs(S.polyArea(step.profile.features[0].contours[0].points));
      assert.ok(Math.abs(actualIslandArea - expectedIslandArea) < 0.05, units + " notched island area: " + actualIslandArea);
      const shapes = step.profile.shapes;
      assert.deepEqual([
        sample(shapes, 6.5, 0.8),  // inside flush arc notch -> void
        sample(shapes, 11.5, 13),  // inside flush rect notch -> void
        sample(shapes, 1.5, 6),    // inside overhanging cutout -> void
        sample(shapes, 18, 7),     // inside circular hole -> void
        sample(shapes, 15, 7),     // solid board interior
      ], [0, 0, 0, 0, 1], units + " notches and interior hole are all void");
    }
  }

  // 3. Genuine bowtie/figure-8 self-intersecting outline still throws.
  {
    const {project, board} = synthetic();
    delete board.boardShape;
    board.outline = [[0,0],[18,12],[18,0],[0,12]];
    assert.throws(() => O.build(project, board.id, {date}), /The ODB\+\+ board outline crosses or touches itself/);
  }

  // 4. Loop-de-loop self-intersecting outline still throws (both opposite-handed and same-handed loops).
  {
    const {project, board} = synthetic();
    delete board.boardShape;
    board.outline = [[0,0],[20,0],[20,14],[0,14],[0,8],[10,8],[10,4],[6,4],[6,10],[0,10]];
    assert.throws(() => O.build(project, board.id, {date}), /The ODB\+\+ board outline crosses or touches itself/);
    board.outline = [[0,0],[20,0],[20,14],[0,14],[0,10],[6,10],[6,4],[10,4],[10,8],[0,8]];
    assert.throws(() => O.build(project, board.id, {date}), /The ODB\+\+ board outline crosses or touches itself/);
    board.outline = [[0,0],[20,0],[20,14],[0,14],[0,8.001],[9.8,8.001],[9.8,7.801],[10,7.801],[10,8.000],[0,8.000]];
    assert.throws(() => O.build(project, board.id, {date}), /The ODB\+\+ board outline crosses or touches itself/);
  }

  // 5. Cutout bisecting the board into two material islands still throws.
  {
    const {project, board} = synthetic();
    board.outline = [[0,0],[20,0],[20,12],[0,12]];
    board.boardShape = S.normalize({
      version:1, contour:poly(board.outline), cutouts:[poly([[9,-1],[11,-1],[11,13],[9,13]])], sig:S.signature(board.outline)
    });
    assert.throws(() => O.build(project, board.id, {date}), /material island/);
  }

  // 6. Stray cutout completely outside (or only grazing from outside) still throws.
  {
    const {project, board} = synthetic();
    board.outline = [[0,0],[20,0],[20,12],[0,12]];
    board.boardShape = S.normalize({
      version:1, contour:poly(board.outline), cutouts:[poly([[25,2],[28,2],[28,6],[25,6]])], sig:S.signature(board.outline)
    });
    assert.throws(() => O.build(project, board.id, {date}), /An ODB\+\+ profile cutout must be inside the board outline/);
    board.boardShape = S.normalize({
      version:1, contour:poly(board.outline), cutouts:[poly([[20,2],[23,2],[23,6],[20,6]])], sig:S.signature(board.outline)
    });
    assert.throws(() => O.build(project, board.id, {date}), /An ODB\+\+ profile cutout must be inside the board outline/);
  }

  // 7. Transitive edge-notch cluster is folded into I without warning, while separate intersecting interior cutouts stay on profile_rout.
  {
    const {project, board} = synthetic();
    board.outline = [[0,0],[24,0],[24,14],[0,14]];
    const notch = poly([[3,-1],[7,-1],[7,4],[3,4]]);
    const notchExtension = poly([[5,3],[9,3],[9,6],[5,6]]);
    const interiorHole = [S.arc([13,7], 1, 0, 0, false)];
    const pairA = poly([[17,3],[20,3],[20,6],[17,6]]);
    const pairB = poly([[19,5],[22,5],[22,8],[19,8]]);
    board.boardShape = S.normalize({
      version:1, contour:poly(board.outline), cutouts:[notch, notchExtension, interiorHole, pairA, pairB], sig:S.signature(board.outline)
    });
    const built = O.build(project, board.id, {date, origin:"absolute"});
    assert.equal(built.stats.steps.pcb.routedCutouts, 2);
    assert.ok(built.warnings.some(w => w.includes("Intersecting cutout paths")));
    const contours = R.read(built.bytes).steps.get("pcb").profile.features[0].contours;
    assert.deepEqual(contours.map(c => c.kind), ["I", "H"]);
  }

  // 8. Wraparound duplicate vertices under imperial quantization do not drop both corner endpoints.
  {
    const {project, board} = synthetic();
    board.outline = [[0,0],[100,0],[100,50],[0,50]];
    board.boardShape = S.normalize({
      version:1, contour:poly(board.outline),
      cutouts:[poly([[-1,51],[-1,1e-5],[1e-5,1e-5],[20,20],[20,51]])],
      sig:S.signature(board.outline)
    });
    for (const units of ["in", "mm"]) {
      const built = O.build(project, board.id, {date, origin:"absolute", units});
      const contours = R.read(built.bytes).steps.get("pcb").profile.features[0].contours;
      assert.deepEqual(contours.map(c => c.kind), ["I"], units);
      const area = Math.abs(S.polyArea(contours[0].points));
      assert.ok(Math.abs(area - 4200) < 0.05, units + " area: " + area);
    }
  }
  // Pass-2 regression: Unicode names collapsing under ascii() and duplicate display names stay unique and agree across stackup.xml and rigid_flex_zones.
  {
    const ST = G.WaffleStackup;
    const {project: pDup, board: bDup} = synthetic();
    bDup.outline = [[0,0],[40,0],[40,12],[0,12]];
    const base = ST.stored(bDup).layers;
    const fl = ST.flexLayers(["Top","Bottom"], base);
    bDup.stackup = {
      version: 1,
      main: {name: "Stack™", flex: false},
      layers: base,
      substacks: [
        {id: "sub-copy", name: "Stack©", flex: true, layers: JSON.parse(JSON.stringify(fl))},
        {id: "flex-a", name: "Flex", flex: true, layers: JSON.parse(JSON.stringify(fl))},
        {id: "flex-b", name: "Flex", flex: true, layers: JSON.parse(JSON.stringify(fl))}
      ],
      regions: [
        {id: "r0", name: "R0", stack: "main", points: [[0,0],[10,0],[10,12],[0,12]]},
        {id: "r1", name: "R1", stack: "sub-copy", points: [[10,0],[20,0],[20,12],[10,12]]},
        {id: "r2", name: "R2", stack: "flex-a", points: [[20,0],[30,0],[30,12],[20,12]]},
        {id: "r3", name: "R3", stack: "flex-b", points: [[30,0],[40,0],[40,12],[30,12]]}
      ]
    };
    const out = R.read(O.build(pDup, bDup.id, {date, origin:"absolute"}).bytes);
    const xmlNames = [out.stack.name, ...out.stack.substacks.map(s => s.name)];
    assert.deepEqual(xmlNames, ["Stack?", "Stack?_2", "Flex", "Flex_2"], "post-ascii deduplicated stackup names in stackup.xml");
    assert.deepEqual(out.stack.zones.map(z => z.stackup), xmlNames, "stackup.xml zones match canonical stackup names");
    const rfFeat = out.entries.get("steps/pcb/layers/rigid_flex_zones/features");
    assert.ok(rfFeat, "rigid_flex_zones features present");
    for (const name of xmlNames) {
      assert.ok(rfFeat.includes(" " + name + "\n"), "rigid_flex_zones .stackup_name contains canonical name " + name);
    }
    const zoneStrs = [...rfFeat.matchAll(/^&\d+ (.+)$/gm)].map(m => m[1]);
    for (const name of xmlNames) assert.ok(zoneStrs.includes(name), "string table includes " + name);
  }
}

function boundaryTieChecks() {
  const plot = shapes => ({shapes, bbox: bboxOf(shapes)});
  const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  // 1. 1-nm arc-edge coordinate rounding tie (reproducing midas-communication GM1):
  //    default grid differs by >= 1 pixel, yet every differing pixel lies within 1 nm of both edges.
  {
    const baseArc = {k:"arc", x1:57.399987, y1:57.900011, x2:55.899999, y2:59.399983,
      cx:55.90001, cy:57.900006, R:1.4999770000083348, a0:0.0000033333844462738727, da:1.5708003268562303, r:0.05, dark:true};
    const shiftedArc = {...baseArc, x1:baseArc.x1 + 1e-6, y1:baseArc.y1 + 1e-6, x2:baseArc.x2 + 1e-6, y2:baseArc.y2 + 1e-6,
      cx:baseArc.cx + 1e-6, cy:baseArc.cy + 1e-6};
    const a = plot([baseArc]), b = plot([shiftedArc]);
    assert.ok(R.layerXor(a, b).differ > 0, "1-nm shifted arc should trigger a raw pixel tie on the default grid");
    bitmapDiff(a, b, "1-nm arc boundary tie");
  }
  // 2. Real 1-2 px nested-cutout sliver defect (like snes-tap's 31 x 8 um silkscreen sliver) MUST fail loudly.
  {
    const outer = rect(0, 0, 2, 2), hole = rect(0.5, 0.5, 1.5, 1.5).reverse();
    const sliver = rect(0.995, 0.996, 1.005, 1.004); // 10 x 8 um -> 1-2 pixels inside the open cutout
    const clean = plot([{k:"poly", rings:[outer, hole], dark:true}]);
    const buggy = plot([{k:"poly", rings:[outer, hole, sliver], dark:true}]);
    const raw = R.layerXor(buggy, clean);
    assert.ok(raw.differ >= 1 && raw.differ <= 6, "nested-cutout sliver produces a small pixel mismatch, got " + raw.differ);
    assert.throws(() => bitmapDiff(buggy, clean, "nested-cutout sliver"), /XOR mismatch/);
  }
  // 3. Single-pixel interior missing hole (1 px difference) MUST fail loudly.
  {
    const solid = plot([{k:"poly", rings:[rect(0, 0, 1, 1)], dark:true}]);
    const dot = plot([{k:"poly", rings:[rect(0, 0, 1, 1), rect(0.498, 0.498, 0.503, 0.503).reverse()], dark:true}]);
    assert.ok(R.layerXor(dot, solid).differ >= 1, "1-pixel interior hole differs");
    assert.throws(() => bitmapDiff(dot, solid, "1-px interior hole"), /XOR mismatch/);
  }
  // 4. Edge shifted beyond rounding tolerance (0.5 um = 500 nm, 10x EDGE_TIE_EPS) MUST fail loudly.
  {
    const a = plot([{k:"poly", rings:[rect(0, 0, 0.500395, 0.5)], dark:true}]);
    const b = plot([{k:"poly", rings:[rect(0, 0, 0.500895, 0.5)], dark:true}]);
    assert.ok(R.layerXor(a, b).differ > 0, "0.5 um shifted edge differs");
    assert.throws(() => bitmapDiff(a, b, "shifted edge"), /XOR mismatch/);
  }
  // 5. Opposite-polarity edge meeting within 1 nm MUST fail loudly.
  {
    const left = plot([{k:"poly", rings:[rect(0, 0, 0.5, 0.5)], dark:true}]);
    const right = plot([{k:"poly", rings:[rect(0.5 + 1e-6, 0, 1.0, 0.5)], dark:true}]);
    assert.throws(() => bitmapDiff(left, right, "opposite polarity"), /XOR mismatch/);
  }
}

function main() {
  negativeReader();
  if (!fixtures) { archiveStreaming(); boundaryTieChecks(); }
  if (process.argv.includes("--ipc356")) {
    const boardSource = path.join(fixtures.directory,"video.kicad_pcb");
    const bytes = fs.readFileSync(boardSource);
    const initial = G.WaffleTranslators.import([{name:"video.kicad_pcb",bytes}],{name:"Video"});
    const project = A.validate(G.WaffleTranslatorProvenance.toLegacy(initial.model,initial.provenance));
    ipc356(project,project.documents.find(doc => doc.kind === "pcb"),fs.readFileSync(path.join(fixtures.directory,"video.d356"),"ascii"),bytes.toString("utf8"));
    return;
  }
  const designs = fixtures ? fixtures.projects.map(({fixture,directory,resources}) => {
    const files = resources.filter(file => file.role === "source").map(file => ({name:file.name,bytes:fs.readFileSync(path.join(directory,file.name))}));
    const opened = G.WaffleTranslators.import(files,{name:fixture.name,source_rules:"use"});
    const project = A.validate(G.WaffleTranslatorProvenance.toLegacy(opened.model,opened.provenance));
    return {project,board:project.documents.find(doc => doc.kind === "pcb")};
  }) : [synthetic()];
  let metricFont;
  for (const {project,board} of designs) {
    const {result,model,...metrics} = verify(project,board);
    assert.ok(metrics.checked >= 9);
    if (!fixtures) {
      const pcb = result.steps.get("pcb"), drills = [...pcb.layers.values()].flatMap(row => row.drill ? [...row.drill.hits,...row.drill.slots] : []);
      routedFilms(project, board, model, pcb);
      assert.ok(drills.some(row => row.subtype === "LASER") && drills.some(row => row.a && !row.plated),"Laser span and NPTH slot");
      matrixCheck(result);
      fontCheck(result);
      metricFont = result.entries.get("fonts/standard");
    }
    console.log(JSON.stringify({project:project.name,items:board.items.length,...metrics}));
  }
  if (!fixtures) {
    nativeFilmNoop();
    signedFilms();
    overlappingCutouts();
    clearAndSplitCutouts();
    overlappingPours();
    analyticFilms();
    analyticFilms("arc-first");
    analyticFilms("line-first");
    analyticFilms(undefined, true);
    signedFootprints();
    polygonalFilms();
    const {project,board} = synthetic();
    const imperial = verify(project,board,{units:"in",drillUnits:"in"});
    assert.equal(imperial.result.steps.get("pcb").profile.unit,"INCH");
    assert.equal(imperial.result.entries.get("fonts/standard"),metricFont);
    matrixCheck(imperial.result);
    panelCheck();
    flexAndMixedStacks();
    manufacturingReuse();
    profileNormalization();
  }
}

if (require.main === module) main();
module.exports = {verify, synthetic, negativeReader};
