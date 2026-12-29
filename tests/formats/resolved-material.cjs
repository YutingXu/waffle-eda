"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "pcb-appearance", "board-shape", "panel", "pcb-edit", "fab-outputs", "step-export", "view3d",
  "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model"]) require(appFile(name + ".js"));

require("../support/3d-geometry.cjs");
const A = Waffle, S = WaffleSTEP, F = WaffleFabOutputs, Native = WaffleFormat2Model;
function design() {
  const project = A.project("Physical bores", []), doc = project.documents.find(d => d.kind === "pcb");
  doc.outline = [[0,0],[22,0],[22,10],[0,10]];
  doc.stackup = WaffleStackup.build(Array(4).fill("Signal"));
  const dielectrics = doc.stackup.layers.filter(l => l.type === "Dielectric");
  dielectrics.forEach((row, i) => { row.thickness = i === 1 ? .73 : .4; });
  const place = (x, y, values) => ({id: A.id(), kind: "pad", x, y, layer: "Multi", w: 2, h: 2, shape: "round", ...values});
  const annulus = place(3, 4, {drill: 1, plated: true, stackMode: "full", padStack: {Top: {w: 2, h: 2}}});
  const slot = place(8, 4, {w: 0, h: 0, drill: .5, plated: false, slotLength: 2, angle: 30, slotAngle: 60});
  const via = (x, fields) => ({id: A.id(), kind: "via", layer: "Multi", x, y: 4, diameter: 1.4, drill: .4, ...fields});
  const blind = via(12, {fromLayer: "Inner 1", toLayer: "Top", microvia: false});
  const back = via(16, {backdrill: {from: "top", toLayer: "Inner 2", stubMax: .1, diameter: .9}});
  const noDepth = via(20, {fromLayer: "Top", toLayer: "Inner 5"});
  doc.items = [annulus, slot, blind, back, noDepth, ...[8, 12, 16, 20].flatMap(x =>
    ["Top", "Bottom"].map(layer => place(x, 4, {layer, w: 3, h: 3, shape: "rect"})))];
  return {project, doc, annulus, slot, blind, back, noDepth};
}

function occupied(mesh, [x, y], z) {
  const p = mesh.positions, indices = mesh.indices;
  const edge = (a, b) => (p[b] - p[a]) * (-y - p[a+1]) - (p[b+1] - p[a+1]) * (x - p[a]);
  for (let i = 0; i < indices.length; i += 3) {
    const a = 3 * indices[i], b = 3 * indices[i+1], c = 3 * indices[i+2];
    if (Math.abs(p[a+2] - z) > 1e-6 || Math.abs(p[b+2] - z) > 1e-6 || Math.abs(p[c+2] - z) > 1e-6) continue;
    const signs = [edge(a,b), edge(b,c), edge(c,a)];
    if (signs.every(n => n >= -1e-7) || signs.every(n => n <= 1e-7)) return true;
  }
  return false;
}
function capFaces(step, suffix) {
  const E = S.parse(step).entities, get = ref => E.get(ref.ref);
  return [...E.values()].filter(e => e.type === "MANIFOLD_SOLID_BREP" && e.args[0].str.replace(/ \d+$/, "").endsWith(suffix)).map(e =>
    get(e.args[1]).args[1].map(get).filter(f => {
      const p = get(f.args[2]);
      return p.type === "PLANE" && Math.abs(get(get(p.args[1]).args[2]).args[1][2]) === 1;
    }).map(f => f.args[1].map(get).filter(b => b.type === "FACE_BOUND").length));
}
function films(project, doc) {
  const output = F.analyse(project, doc, {pourFill:"stored", pourCheck:false});
  const plan = F.plan(output, {date:new Date("2026-01-01T00:00:00Z"), origin:"absolute"});
  const copper = side => F.generate(output, plan, plan.files.find(file => file.layer?.key === side)).content;
  const drill = plan.files.filter(file => file.kind === "drill").map(file => F.generate(output, plan, file).content).join("\n");
  return {copper, drill};
}
const sceneOf = (project, doc) => S.model(project, doc, {copper:true, components:false, fab:{pourFill:"stored", pourCheck:false}});
const {project, doc, annulus, slot, blind, back, noDepth} = design();
const authored = films(project, doc);
const originFlash = /X3000000Y-4000000D03\*/;
assert.match(authored.copper("Top"), originFlash);
assert.match(authored.copper("Bottom"), originFlash);
assert.match(authored.drill, /X3\.0Y-4\.0/);
assert.match(authored.drill, /X8\.0Y-3\.25G85X8\.0Y-4\.75/);

const meshScene = sceneOf(project, doc), meshed = S.mesh(meshScene);
const top = 1.635, bottom = -.035;
assert.equal(meshScene.board.thickness, 1.6, "datum starts at the lowest dielectric's bottom face");
const covered = (parts, side, point) => parts.some(part => part.kind === "copper" && part.side === side &&
  occupied(part, point, side === "Top" ? top : bottom));
const checkCoverage = parts => {
  for (const side of ["Top", "Bottom"]) {
    assert.equal(covered(parts, side, [3,4]), false, side + " annulus has an open bore");
    assert.equal(covered(parts, side, [3.75,4]), true, side + " retains finished copper outside its drill");
    assert.equal(covered(parts, side, [8,4.65]), false, side + " cross-owner plated film has the rotated NPTH slot");
    assert.equal(covered(parts, side, [8.4,4.65]), true, side + " slot preserves adjacent copper");
    assert.equal(covered(parts, side, [12,4]), side === "Bottom", side + " blind span clips its reached exterior only");
    assert.equal(covered(parts, side, [16.33,4]), side === "Bottom", side + " oversize backdrill clips the entry side");
    assert.equal(covered(parts, side, [20,4]), true, side + " keeps copper when authored drill depth is unresolved");
  }
};
checkCoverage(meshed.parts);
checkCoverage(Waffle3D.meshFor(project, doc, 0, true).layers);

{
  // A fab's stack repeats its material names. The live view keeps every dielectric, on the board and on a panel of it.
  const {project, doc} = design(), alike = "Prepreg 2116";
  for (const row of doc.stackup.layers) if (row.type === "Dielectric") row.name = alike;
  assert.equal(Waffle3D.meshFor(project, doc, 0, true).model.board.thickness, 1.6, "the 3D board is as thick as its stack");
  const panel = A.sheet("panel", "Array");
  panel.panel = {rows: 1, cols: 2, board: doc.id};
  project.documents.push(panel);
  const layers = root => WaffleResolvedGeometry.read({kind: "snapshot", project, root,
    revision: {kind: "snapshot", projectId: project.id, rootId: root.id, generation: "alike"}}).layers;
  for (const root of [doc, panel]) assert.equal(layers(root).filter(row => row.name === alike).length, 3, root.kind + " lists each dielectric once");
}

{
  const {project, doc, slot} = design();
  const pad = {...slot, x:0, y:0};
  const def = {id:A.id(), name:"Slotted opening", footprint:{pads:[pad], shapes:[]}};
  project.library = [def];
  doc.items = [{kind:"part", id:A.id(), def:def.id, ref:"J1", x:8, y:4, showRef:true}];
  const mark = "X8000000Y-4000000D03*";
  const apertureAtSlot = text => {
    const lines = text.split(/\r?\n/), at = lines.indexOf(mark);
    if (at < 0) return null;
    const tool = lines.slice(0, at).reverse().find(line => /^D\d+\*$/.test(line)).slice(1, -1);
    return Number(lines.find(line => line.startsWith("%ADD" + tool + "C,")).split(",")[1].slice(0, -2));
  };
  for (const [revision, [expansion, radius]] of [[undefined,.1016],[.35,.35],[0,0]].entries()) {
    if (expansion !== undefined) pad.maskExpansion = expansion;
    const layerMesh = Waffle3D.meshFor(project, doc, revision, true).layers;
    const generated = films(project, doc);
    for (const [side,z] of [["Top",top],["Bottom",bottom]]) {
      const covers = point => layerMesh.some(part => part.layerKey === side + " mask" && occupied(part, point, z));
      assert.equal(apertureAtSlot(generated.copper(side + " mask")), radius ? 2 * radius : null);
      assert.equal(covers([8,4]), radius > 0, side + " mask follows the plotted slot opening");
      if (radius) {
        assert.equal(covers([8 + radius * .5,4]), true);
        assert.equal(covers([8 + radius + .05,4]), false);
      }
    }
    assert.match(generated.drill, /X8\.0Y-3\.25G85X8\.0Y-4\.75/);
  }
}
const viaOff = S.mesh(S.model(project, doc, {copper:true, components:false, vias:false}));
assert.equal(covered(viaOff.parts, "Top", [12,4]), false, "substrate display options preserve finished copper");
assert.ok(viaOff.parts.some(p => p.kind === "board" && occupied(p, [12,4], 1.6)),
  "disabling via holes leaves the substrate solid for a blind via");

const glb = S.build(project, doc, {format:"glb", copper:true, components:false}).data;
const binary = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
const jsonBytes = binary.getUint32(12, true), binStart = 28 + jsonBytes;
const gltf = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonBytes)));
const readAccessor = (id, read, width) => {
  const a = gltf.accessors[id], v = gltf.bufferViews[a.bufferView], from = binStart + v.byteOffset + (a.byteOffset || 0);
  return Array.from({length:a.count * width}, (_, i) => read.call(binary, from + i * 4, true));
};
const glbLayers = gltf.nodes.filter(node => /^(Top|Bottom) copper$/.test(node.name)).map(node => {
  const p = gltf.meshes[node.mesh].primitives[0];
  return {kind:"copper", side:node.name.split(" ")[0],
    positions:readAccessor(p.attributes.POSITION, binary.getFloat32, 3),
    indices:readAccessor(p.indices, binary.getUint32, 1)};
});
checkCoverage(glbLayers);
const boardHas = (pt, z) => meshed.parts.some(p => p.kind === "board" && occupied(p, pt, z));
assert.equal(boardHas([3,4], 1.6), false);
assert.equal(boardHas([3,4], 0), false);
assert.equal(boardHas([8,4.65], 0), false, "the substrate keeps the slot's axis");
assert.equal(boardHas([12,4], 0), true, "substrate stays solid below a blind bore");
assert.equal(boardHas([16.33,4], 1.6), false, "upper substrate follows the backdrill");
assert.equal(boardHas([16.33,4], 0), true, "lower substrate keeps material outside the primary tool");
assert.ok(meshScene.notes.some(s => s.includes(noDepth.id) && s.includes("unknown-bore-depth")));
{
  const geometryView = WaffleResolvedGeometry.read({kind:"snapshot", project, root:doc,
    revision:{kind:"snapshot", projectId:project.id, rootId:doc.id, generation:"body diagnostics"}});
  const body = S.model(project, doc, {components:false, geometryView});
  const unresolved = [...geometryView.bores()].find(bore => bore.key.owner.id === noDepth.id);
  assert.equal(unresolved.z, null);
  assert.ok(!body.board.bores.includes(unresolved), "an unknown depth cannot cut a board solid");
  assert.deepEqual(body.notes, S.model(project, doc, {components:false}).notes, "body-only diagnostics retain their text and order");
  const blindBore = body.board.bores.find(bore => bore.key.owner.id === blind.id);
  assert.equal(blindBore, geometryView.owner(blindBore.key.owner).bores[0], "full owner and body share the same immutable cutter");
  assert.ok(Object.isFrozen(blindBore));
}

const text = S.step(meshScene);
for (const side of ["Top", "Bottom"]) assert.ok(capFaces(text, side + " copper").some(faces => faces.every(n => n > 0)),
  side + " STEP copper has explicit inner face wires");
for (const [{id, kind}, expected] of [[slot, "slot"], [blind, "round"], [back, "round"]]) {
  assert.ok(meshScene.board.bores.some(bore => bore.operation === "primary" && bore.cutter.kind === expected &&
    (bore.cutter.at?.[0] ?? bore.cutter.centerline[0].a[0]) === doc.items.find(i => i.id === id && i.kind === kind).x));
}

const nativeBefore = Native.fromEditor(project);
const nativeBoards = nativeBefore.files.filter(({file}) => file.header.kind === "pcb");
for (const {file} of nativeBoards) {
  const bytes = WaffleFormat2.serialize(file), read = Native.parse(bytes);
  assert.deepEqual(WaffleFormat2.serialize(read), bytes, "native source retains its bytes after physical projection");
  const reopened = Native.document(read);
  assert.deepEqual(reopened.items.find(i => i.id === annulus.id).padStack, annulus.padStack);
  assert.match(films({...project, documents:[reopened]}, reopened).drill, /X8\.0Y-3\.25G85X8\.0Y-4\.75/);
}

annulus.padStack.Top = {w:0, h:0};
assert.doesNotMatch(films(project, doc).copper("Top"), originFlash);
assert.equal(films(project, doc).drill, authored.drill);
delete annulus.padStack.Top;
assert.match(films(project, doc).copper("Top"), originFlash);
assert.equal(films(project, doc).drill, authored.drill);
annulus.drill = 0;
const undrilled = S.mesh(sceneOf(project, doc));
for (const side of ["Top", "Bottom"]) assert.equal(covered(undrilled.parts, side, [3,4]), true, side + " drill-off control");
assert.doesNotMatch(films(project, doc).drill, /X3\.0Y-4\.0/);
annulus.drill = 1;

const panel = WafflePanel.create(project, {rows:1, cols:2, alternate:"cols"});
project.documents.push(panel);
const flat = WafflePanel.stepInput(project, panel), layout = WafflePanel.layout(project, panel);
assert.equal(layout.instances.length, 2);
const repeatedMesh = S.mesh(sceneOf(flat.project, flat.doc)), copies = layout.instances.map(occurrence => occurrence.T([3,4]));
assert.notDeepEqual(copies[0], copies[1]);
for (const center of copies) for (const side of ["Top", "Bottom"])
  assert.equal(covered(repeatedMesh.parts, side, center), false, "a rotated panel copy preserves each exterior bore");
{
  const {project, doc} = design();
  const def = {id:A.id(), name:"Bore footprint", footprint:{shapes:[], pads:[{
    x:1, y:.5, w:3, h:2.5, number:"1", shape:"rect", layer:"Multi", angle:21, slotAngle:27, slotLength:2, drill:.5
  }]}};
  const part = {kind:"part", id:A.id(), def:def.id, x:9, y:5, angle:20, ref:"J1"};
  project.library = [def];
  doc.items = [part];
  const radians = n => n * Math.PI / 180;
  const center = [9 + Math.cos(radians(20)) - .5 * Math.sin(radians(20)),
    5 + Math.sin(radians(20)) + .5 * Math.cos(radians(20))];
  const nearEnd = [center[0] + .65 * Math.cos(radians(68)), center[1] + .65 * Math.sin(radians(68))];
  const preview = () => S.mesh(sceneOf(project, doc)).parts;
  assert.equal(covered(preview(), "Top", nearEnd), false, "original slot axis");
  assert.equal(WaffleBoardEdit.flip(doc, project, [part.id]).length, 1);
  const mirrored = [18 - nearEnd[0], nearEnd[1]];
  assert.equal(covered(preview(), "Bottom", mirrored), false, "physical flip mirrors the slot axis");
  const offAxis = [18 - center[0] + .65 * Math.cos(radians(68)), nearEnd[1]];
  assert.equal(covered(preview(), "Bottom", offAxis), true, "unflipped winding would remove the wrong point");
}
{
  const directory = path.join(__dirname, "../fixtures/mcad/native");
  const native = file => Native.parse(fs.readFileSync(path.join(directory, file), "utf8"));
  const board = Native.document(native("Board.wpcb"));
  const design = A.project("Native QFN receipt", [Native.library(native("libraries/QFN16.wlib"))]);
  design.documents = [board];
  let walks = 0, plotHits = 0, itemArtwork = 0;
  const material = WaffleGeometryMaterial, mask = WaffleMaskOpenings, text = WafflePCBText;
  globalThis.WaffleGeometryMaterial = {...material,
    collect(ctx) { walks++; return material.collect(ctx); },
    visitPad(...args) { plotHits++; return material.visitPad(...args); }
  };
  globalThis.WaffleMaskOpenings = {...mask, collect(ctx) { if (ctx.item) itemArtwork++; return mask.collect(ctx); }};
  const wrappedText = {...text, collect(ctx) { if (ctx.item) itemArtwork++; return text.collect(ctx); }};
  globalThis.WafflePCBText = wrappedText;
  WaffleKernelHost.provide("pcbText", wrappedText);
  try {
    const body = Waffle3D.meshFor(design, board, 0, false), initialWalks = walks;
    assert.equal(itemArtwork, 0, "a cold body build does not materialize item artwork");
    const viewer = Waffle3D.meshFor(design, board, 0, true);
    assert.equal(viewer, body, "copper uses the already prepared 3D body receipt");
    assert.ok(initialWalks > 0 && itemArtwork > 0, "the body asks for drills and the subsequent film asks for artwork");
    assert.equal(walks, initialWalks, "late copper builds no new drill walk");
    assert.equal(plotHits, 0, "viewer asks fabrication for film without rebuilding drill machine data");
    const pad = [39.25, 13.4], moved = [42.25, 13.4];
    assert.equal(covered(viewer.layers, "Bottom", pad), true);
    const part = board.items.find(i => i.id === "pU1");
    part.x += 3;
    const edited = Waffle3D.meshFor(design, board, 1, true);
    assert.notEqual(edited, viewer);
    assert.equal(covered(edited.layers, "Bottom", pad), false);
    assert.equal(covered(edited.layers, "Bottom", moved), true);
    part.x -= 3;
    const restored = Waffle3D.meshFor(design, board, 2, true);
    assert.equal(covered(restored.layers, "Bottom", pad), true);
    assert.equal(covered(restored.layers, "Bottom", moved), false);
  } finally {
    globalThis.WaffleGeometryMaterial = material;
    globalThis.WaffleMaskOpenings = mask;
    globalThis.WafflePCBText = text;
    WaffleKernelHost.provide("pcbText", text);
  }
}
{
  const {project, doc} = design();
  doc.items = [];
  const material = WaffleGeometryMaterial, layers = material.layers(doc, project);
  const owner = {kind:"board", documentId:doc.id, instancePath:[]};
  const disk = (at, r) => [{outer:[{kind:"arc", center:at, radius:r, start:0, sweep:360}], holes:[]}];
  const feature = (layer, member, polarity, islands) => ({key:{owner, member:[member], role:"drawing", layer},
    ink:{kind:"region", islands}, polarity, net:null});
  const features = [
    feature("Top", "annulus", "add", disk([3,4], 1)),
    feature("Top", "clear", "clear", disk([3.7,4], .12)),
    feature("Bottom", "annulus", "add", disk([3,4], 1))
  ];
  const bores = [{key:{owner, member:["test hole"]}, operation:"primary", plated:true, treatment:null,
    cutter:{kind:"round", at:[3,4], diameter:1}, z:[-.035,1.635], from:"Top", to:"Bottom"}];
  let reads = [], boreReads = 0, compositions = 0, stale = false;
  const view = {
    revision:{rootId:doc.id}, layers, bores() { boreReads++; return bores; }, diagnostics:() => [],
    assertCurrent() { if (stale) throw Error("stale test read"); },
    features({layer}) { reads.push(layer); return features.filter(f => f.key.layer === layer); },
    area(key, stage) { assert.equal(stage, "film"); return features.find(f => f.key === key).ink.islands; },
    layerArea(layer, stage) {
      compositions++;
      assert.equal(stage, "film");
      return material.layerArea(features, bores, layer, stage, null, null, {layers});
    }
  };
  const resolved = S.model(project, doc, {copper:true, components:false, geometryView:view});
  const mesh = S.mesh(resolved);
  assert.equal(resolved.board.holes.length, 1, "bore came from the supplied read");
  assert.deepEqual(reads, ["Top", "Bottom"]);
  assert.equal(covered(mesh.parts, "Top", [3,4]), false);
  assert.equal(covered(mesh.parts, "Top", [3.7,4]), false, "the ordered clear film removes a second point");
  assert.equal(covered(mesh.parts, "Bottom", [3.7,4]), true, "that clear belongs to Top only");
  assert.equal(covered(mesh.parts, "Top", [3,4.8]), true);
  reads = [];
  const partial = S.layersFor(project, doc, resolved, {geometryView:view, layerKeys:["Bottom"], copper:true});
  assert.deepEqual(reads, ["Bottom"], "requesting one dirty layer resolves no other film");
  assert.deepEqual(partial.layers.map(l => l.key), ["Bottom"]);
  assert.equal(boreReads, 1, "the same view reuses the body's physical bores");
  S.layersFor(project, doc, resolved, {geometryView:{...view}, layerKeys:["Bottom"], copper:true});
  assert.equal(boreReads, 2, "another view needs its own bores");
  const undrilled = S.model(project, doc, {geometryView:view, holes:false});
  S.layersFor(project, doc, undrilled, {geometryView:view, layerKeys:["Bottom"], copper:true});
  assert.equal(boreReads, 3, "a body built without drilling has no receipt to reuse");
  reads = []; compositions = 0;
  const options = {geometryView:view,copper:true};
  const steps = S.layerStepsFor(project,doc,resolved,options,()=>true);
  assert.equal(steps.next().done,false,"the first physical feature yields before preparing all artwork");
  assert.deepEqual(reads,["Top"],"a paused first face leaves the later face cold");
  assert.equal(compositions,0,"the feature scan yields before starting the signed composition");
  let step;
  while (!(step=steps.next()).done);
  assert.deepEqual(step.value,S.layersFor(project,doc,resolved,options),"the synchronous and sliced encoders return the same geometry");
  const cancelled = S.layerStepsFor(project,doc,resolved,options,()=>true);
  assert.equal(cancelled.next().done,false);
  stale = true;
  assert.throws(() => cancelled.next(), /stale test read/, "a suspended job cannot continue to a stale physical layer");
  assert.throws(() => S.layersFor(project, doc, resolved, {geometryView:view, copper:true}), /stale test read/);
  assert.throws(() => S.model(project, doc, {geometryView:{...view, revision:{rootId:"other"}}}), /different PCB/);
}
{
  const {project, doc}=design();
  doc.items=[
    {id:"elbow",kind:"track",layer:"Top",width:.8,points:[[4,4],[8,4],[8,8]]},
    {id:"tool",kind:"pad",layer:"Multi",x:8,y:4,w:0,h:0,drill:.4,plated:false}
  ];
  const scene=S.model(project,doc,{copper:true,components:false,holes:false});
  const outer=S.mesh(scene).parts.filter(part=>part.kind==="copper"&&part.side==="Top");
  const cap=point=>outer.some(part=>occupied(part,point,1.635));
  assert.ok(cap([7.72,4.2]),"the elbow retains the additive overlap just outside its drill");
  assert.ok(cap([8.3,7]) && cap([5,4.3]),"both legs retain their width");
  assert.equal(cap([8,4]),false,"neither solid can plug the cross-owner hole");
  assert.equal(cap([7.2,4.45]),false,"the fillet cannot spill outside the authored stroke");
  assert.deepEqual(capFaces(S.step(scene),"Top copper"),[[1,1],[1,1]],"both true STEP shells have separate open bores");
}
{
  require("../../app/kernel/transactions/undo-store.js");
  const R = WaffleResolvedGeometry, U = WaffleUndoStore, J = WaffleJournal;
  const {project, doc} = design();
  const track = {id:"moved",kind:"track",layer:"Top",width:.2,points:[[2,3],[6,3]]};
  const stable = {id:"steady",kind:"track",layer:"Bottom",width:.3,points:[[4,6],[9,6]]};
  const land = {number:"1",x:0,y:0,w:1,h:1,shape:"rect",layer:"Top"};
  const def = {id:"pkg",footprint:{pads:[land],shapes:[]}};
  const part = {id:"placed",kind:"part",def:def.id,ref:"U1",x:12,y:7};
  project.library = [def];
  project.parameters = {job:"initial"};
  doc.items.push(track, stable, part);
  const history = [], future = [], read = () => R.readEditor(project, doc);
  const owner = item => ({kind:"item",documentId:doc.id,instancePath:[],id:item.id});
  function checkFresh(view) {
    const fresh = R.read({kind:"snapshot",project,root:doc,revision:view.revision});
    assert.deepEqual([...view.features()], [...fresh.features()], "current ink equals a fresh snapshot in board order");
    assert.deepEqual([...view.bores()], [...fresh.bores()]);
  }

  U.reset(project);
  const initial = read(), steady = initial.owner(owner(stable)), initialRevision = initial.revision;
  assert.equal(J.root(), null, "reading verified geometry leaves the Undo shadow deferred");
  assert.equal(U.stats().shadow, 0);
  assert.equal(U.stats().records, 0);
  const before = U.mark(project);
  track.points[0] = [2.25,3];
  U.checkpoint(history,future,before,"Move endpoint");
  J.record(project,{doc,items:[track]});
  let revision = initialRevision;
  function checkEndpoint(x) {
    const view = read(), changes = view.changes(revision);
    assert.equal(changes.kind,"incremental");
    assert.deepEqual(changes.owners,[owner(track)],"only the touched owner is dirty");
    assert.equal(view.owner(owner(stable)),steady,"retains the untouched physical row");
    assert.equal(view.owner(owner(track)).features[0].ink.centerline[0].a[0],x);
    checkFresh(view);
    revision = view.revision;
  }
  checkEndpoint(2.25);
  U.jump(history,future,U.mark(project),-1);
  checkEndpoint(2);
  U.jump(history,future,U.mark(project),1);
  checkEndpoint(2.25);

  U.reset(project);
  const libraryView = read(), libraryBefore = libraryView.revision;
  const oldLands = libraryView.owner(owner(part)).nominalLands;
  U.mark(project);
  assert.equal(read(),libraryView,"an unchanged verified floor retains its binding when the Undo shadow is first marked");
  land.w = 1.75;
  J.record(project,{library:true});
  const libraryAfter = read();
  assert.deepEqual(libraryAfter.changes(libraryBefore).owners,[owner(part)],"a first definition edit reaches its placed owner");
  assert.notDeepEqual(libraryAfter.owner(owner(part)).nominalLands,oldLands);
  checkFresh(libraryAfter);
  U.reset(project);
  const paramsBefore = read().revision;
  U.mark(project);
  project.parameters.job = "edited";
  J.record(project);
  const paramsAfter = read();
  assert.ok(paramsAfter.changes(paramsBefore).owners.some(row => row.id===stable.id),
    "a first project parameter edit still takes the broad dependency path");
  checkFresh(paramsAfter);

  U.reset(project);
  const prior = read().revision, other = {...project,documents:[...project.documents]};
  assert.equal(R.readEditor(other,doc),null,"a foreign project cannot borrow a verified document object");
  J.touch(project,{doc,items:[track]});
  assert.equal(read(),null,"unrecorded changes cannot reuse the verified snapshot");
  U.reset();
  assert.equal(read(),null,"an unverified folder has no edit certificate");
  U.reset(project);
  const afterReset = read();
  assert.equal(afterReset.changes(prior).kind,"cold","a different journal floor cannot use prior owner changes");
  checkFresh(afterReset);
  U.reset();
}
// Contours cut from an area: what meets nothing stays as given, and what is merged keeps its arcs. The ground left is that
// of one boolean over everything, whether the contours overlap, hold each other, cross an edge or split the area.
{
  const M = WaffleGeometryMaterial, C = WaffleGeometryCurves, B = WaffleBoardShape;
  const circle = (x, y, r) => [0, 180].map(start => ({kind: "arc", center: [x, y], radius: r, start, sweep: 180}));
  const box = (x, y, w, h) => [[x,y],[x+w,y],[x+w,y+h],[x,y+h]].map((a, i, all) => ({kind: "line", a, b: all[(i + 1) % 4]}));
  const points = loop => C.project(loop, 1e-5, {closed: true}).slice(0, -1), size = p => Math.abs(B.polyArea(p));
  const ground = area => area.reduce((sum, i) => sum + size(points(i.outer)) - i.holes.reduce((n, h) => n + size(points(h)), 0), 0);
  const directed = p => B.polyArea(p) > 0 ? p : p.slice().reverse(), back = p => directed(p).slice().reverse();
  const whole = (area, cuts) => WafflePolygonPour.boolean([area.flatMap(i => [directed(points(i.outer)), ...i.holes.map(h => back(points(h)))]), cuts.map(c => directed(points(c)))],
    w => w[0] !== 0 && w[1] === 0, 1e7).reduce((sum, r) => sum + size(r.outline) - r.holes.reduce((n, h) => n + size(h), 0), 0);
  const board = [{outer: box(0, 0, 40, 20), holes: [circle(5, 5, 2)]}], far = [circle(20, 5, 1.6), circle(30, 5, .2)], arcs = loop => loop.filter(e => e.kind === "arc").length;
  // A slot over a round hole, a hole over the edge, one inside an opening and one beside it by less than a micrometre.
  const cuts = [...far, circle(10, 12, 1), box(10, 11.5, 4, 1), circle(0, 15, .5), circle(5, 5, .5), circle(20, 15, 1), circle(22.0005, 15, 1)];
  const [only, ...rest] = M.carve(board, cuts);
  assert.equal(rest.length, 0);
  for (const loop of [...far, board[0].holes[0]]) assert(only.holes.includes(loop), "a contour that meets nothing is untouched");
  assert.equal(only.holes.length, 6);
  assert.deepEqual(only.holes.map(arcs).sort(), [1, 2, 2, 2, 2, 2], "the merged holes keep their arcs");
  assert.equal(only.outer.length, 6);
  assert(Math.abs(Math.abs(only.outer.find(e => e.kind === "arc").sweep) - 180) < 1e-3);
  let seed = 7;
  const random = (a, b) => a + (b - a) * ((seed = seed * 16807 % 2147483647) / 2147483647);
  for (let n = 0; n < 60; n++) {
    const area = [{outer: n % 3 ? box(0, 0, 40, 20) : circle(20, 10, 14), holes: [circle(12, 9, 2.5), box(24, 6, 6, 6)]}, {outer: box(25, 7, 4, 4), holes: []}];
    const cuts = Array.from({length: 14}, (_, i) => i % 3 ? circle(random(0, 40), random(0, 20), random(.2, 3)) : box(random(-2, 36), random(-2, 18), random(.3, 9), random(.3, 9)));
    assert(Math.abs(ground(M.carve(area, cuts)) - whole(area, cuts)) < .08, "case " + n + ": " + ground(M.carve(area, cuts)) + " for " + whole(area, cuts));
  }
  // Of a land no wider than its hole nothing is left, not a ring as thin as the clearing of a cut that touches a side.
  const land = (r, hole) => M.carve([{outer: circle(3, 4, r), holes: []}], [[{kind: "arc", center: [3, 4], radius: hole, start: 0, sweep: 360}]]).map(i => i.holes.length);
  assert.deepEqual([land(.7874, .7874), land(.7, .7874), land(.8, .7874)], [[], [], [1]]);
  // What a hole leaves of a land's rim may be thinner than the chords' error. Every shape that stays can be drawn, by its arcs or by chords.
  for (const [r, hole, at] of [[.385, .494, [2.8933, 4.0275]], [.406, .447, [3.0232, 4.0357]], [.546, .618, [2.9298, 3.9791]]]) {
    const left = M.carve([{outer: circle(3, 4, r), holes: []}], [circle(...at, hole)]);
    assert(left.length);
    for (const {outer} of left) for (const tol of [.0005, .0001]) {
      const p = WaffleGeometryCurves.project(outer, tol, {closed: true}).slice(0, -1);
      assert(p.length > 2 && WaffleBoardShape.polyArea(p) > 1e-6 && !(WaffleGeometry.selfCrossing(p) > 1e-7), "a rim of " + r + " with a hole of " + hole);
    }
  }
  // Arcs closer together than the chords' error turn the other way (the first) or cross each other, some only as fine chords
  // and some only as those of a mesh: such a contour keeps its chords.
  for (const [land, ...holes] of [[circle(3, 4, .7919), [2.9865, 3.9258, .8657]], [box(0, 0, 4, 4), [2, 2, .2149], [1.7826, 1.0171, .7932]],
    [box(0, 0, 4, 4), [2, 2, .1783], [1.925, 3.0294, .8547]], [circle(3, 4, .72), [2.9284, 4.0682, .8174], [2.9949, 4.001, .7235]]])
    for (const {outer, holes: openings} of M.carve([{outer: land, holes: []}], holes.map(h => circle(...h)))) for (const loop of [outer, ...openings]) for (const tol of [.0005, .0001]) {
      const p = C.project(loop, tol, {closed: true}).slice(0, -1);
      assert((loop !== outer || B.polyArea(p) > 0) && !(WaffleGeometry.selfCrossing(p) > 1e-7), "chords of " + tol + " beside " + holes);
    }
  // Two circles that nearly touch have no crossing for the arcs to meet at: every contour that stays is closed all the same.
  const end = (e, last) => e.kind === "line" ? last ? e.b : e.a : WaffleBoardShape.pointAt(e.center, e.radius, e.start + (last ? e.sweep : 0));
  for (const [r, ...holes] of [[.124, [3.1983, 3.8575, .367], [3.0001, 3.9956, .125]], [.208, [2.8885, 4.0286, .32], [3.0177, 3.9864, .187]]]) {
    const left = M.carve([{outer: circle(3, 4, r), holes: []}], holes.map(h => circle(...h)));
    assert(left.length);
    for (const loop of left.flatMap(i => [i.outer, ...i.holes])) loop.forEach((e, i) =>
      assert(Math.hypot(...end(loop.at(i - 1), true).map((v, k) => v - end(e)[k])) < 2e-6, "the contour is closed"));
  }
  // A round cut that touches a side, give or take the chords' error, stays a whole circle that keeps clear of it.
  for (const slip of [0, .5e-3, -.5e-3, 2e-3, -2e-3]) {
    const [island, ...others] = M.carve([{outer: box(0, 0, 40, 20), holes: []}], [circle(1.6 + slip, 10, 1.6)]), hole = island.holes[0];
    assert.equal(others.length, 0); assert.equal(island.outer.length, 4); assert.equal(arcs(hole), 2);
    assert(hole[0].center[0] - hole[0].radius > 0 && hole[0].radius > 1.59, "a hole " + slip + " from the edge: " + hole[0].radius);
  }
  // A notch leaves the board's round corners round.
  const corner = (x, y, start) => ({kind: "arc", c: [x, y], r: 3, start, end: start + 90, ccw: true}), side = (a, b) => ({kind: "line", a, b});
  const outline = [side([0,17],[0,3]), corner(3, 3, 90), side([3,0],[37,0]), corner(37, 3, 0), side([40,3],[40,17]), corner(37, 17, 270), side([37,20],[3,20]), corner(3, 17, 180)];
  for (const s of outline) if (s.kind === "arc" && s.c[1]) [s.start, s.end, s.ccw] = [s.end, s.start, false];
  const [notched] = M.profile(outline, [[[18,-1],[22,-1],[22,4],[18,4]]]);
  assert.equal(notched.outer.filter(e => e.kind === "arc" && e.radius === 3).length, 4);
  // Regression: a circular cut with radius <= CLEAR (0.002 mm) near an edge must never produce negative/zero-radius arcs.
  const tinyCarved = M.carve([{outer: box(0, 0, 10, 10), holes: []}], [circle(0.001, 5, 0.001)]);
  for (const island of tinyCarved) for (const loop of [island.outer, ...island.holes]) for (const seg of loop) {
    if (seg.kind === "arc") assert.ok(seg.radius > 0, "carve must not emit non-positive arc radius: " + seg.radius);
  }
}
{
  const M = WaffleGeometryMaterial, B = WaffleBoardShape;
  const rect = (x, y, X, Y) => [[x,y],[X,y],[X,Y],[x,Y]];
  const circle = (cx, cy, r, phase = 0) => [B.arc([cx, cy], r, phase, phase + 180, true), B.arc([cx, cy], r, phase + 180, phase + 360, true)];
  const outer = rect(0, 0, 20, 12);
  assert.equal(M.cutoutsClear(outer, []), true, "empty cutout list is trivially clear");
  assert.equal(M.cutoutsClear([], []), true, "empty cutout list skips contour checks");
  assert.equal(M.cutoutsClear(outer, [rect(2, 2, 6, 6), rect(8, 2, 12, 6)]), true, "disjoint interior cutouts are clear");
  assert.equal(M.cutoutsClear(outer, [rect(2, 2, 10, 10), rect(4, 4, 8, 8)]), false, "nested cutouts are not clear");
  assert.equal(M.cutoutsClear(outer, [rect(2, 2, 7, 7), rect(6, 5, 11, 9)]), false, "overlapping cutouts are not clear");
  assert.equal(M.cutoutsClear(outer, [rect(18, 2, 22, 6)]), false, "edge-crossing cutout is not clear");
  assert.equal(M.cutoutsClear([], [rect(2, 2, 6, 6)]), false, "empty outer contour with cutout is not clear");
  assert.equal(M.cutoutsClear([[0,0],[10,0]], [rect(2, 2, 6, 6)]), false, "degenerate outer contour with cutout is not clear");
  assert.equal(M.cutoutsClear(outer, [[]]), false, "empty cutout ring is rejected instead of throwing");
  assert.equal(M.cutoutsClear(outer, [[[2, 2], [4, 2]]]), false, "two-point degenerate cutout ring is rejected");
  const dropped = M.profile(outer, [[], rect(2, 2, 6, 6)]);
  assert.equal(dropped.length, 1, "profile drops empty cutout ring and keeps valid cutout");
  assert.equal(dropped[0].holes.length, 1, "valid cutout survives alongside empty ring");
  // Two tangent circular cutouts rotated by half a chord step so the tangent point sits at both chord midpoints
  // (chord-to-chord distance is ~1.97*TOL, which must still be flagged as meeting).
  const phase = 180 / B.flattenContour(circle(0, 0, 2, 0), .001).length;
  assert.equal(M.cutoutsClear(outer, [circle(6, 6, 2, phase), circle(10, 6, 2, phase)]), false,
    "tangent circular cutouts within chord-sagitta tolerance are not clear");
  assert.equal(M.cutoutsClear(outer, [circle(6, 6, 2, phase), circle(10.02, 6, 2, phase)]), true,
    "circular cutouts separated by more than 2*TOL stay clear");
}
console.log("Resolved material: authored fabrication, native bytes, independent STEP cap and viewer triangles, slots and physical depth, unknown span, panel repeats");
