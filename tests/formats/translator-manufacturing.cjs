"use strict";
// Run the worker contract against the existing manufacturing, STEP and MCAD geometry oracles.
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
for (const m of ["model","parts","spatial","net-intent","signals","altium-rules","component-classes","query","pcb-appearance",
  "pcb-draw","pcb-pours","board-shape","board-shape-sources","stackup","viastack","engine-core","rules","project-rules","polygon-pour","drc-pours",
  "vectorize","pcb-text-rich","pcb-text","designator-place","rigid-flex","flex-fold","zip","variants","bom","fab-outputs",
  "shared/encoding-crypto/vendor/zipjs-deflate","panel","odb-eda","odb",
  "sexpr", "import-formats","step-import","step-export","ipc2581","dxf","mcad-xml","mcad","mcad-idx","mcad-idf","mcad-step","source-file",
  "translator-table","translator-registry","translator-provenance","translator-manufacturing","translators"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const T = WaffleTranslators, GC = require("./gerber-compare.cjs");
const date = "2026-06-15T12:00:00.000Z", p = WaffleParts.example(), doc = p.documents.find(d => d.kind === "pcb");
const original = JSON.stringify(p), opts = {documentId:doc.id, date, fileStem:"Sensor board"};
const direct = WaffleFabOutputs.build(p, doc, {...opts, date:new Date(date)});
const fab = T.export("fabrication", p, opts);
assert.deepEqual(fab.files, direct.files.map(f => ({name:f.name, text:f.content})));
assert.equal(fab.details.stem, opts.fileStem);
assert.equal(fab.details.files.length, direct.files.length);
assert.equal(fab.details.options.date, date);
const row = (r, kind) => r.report.kinds.find(k => k.kind === kind);
const allRefs = r => r.report.kinds.flatMap(k => k.references.map(x => x.source));
const top = fab.files.find(f => f.name.endsWith(".GTL"));
const only = T.export("gerber", p, {...opts, fileName:top.name});
const topFilm = GC.parseGerber(only.files[0].text);
assert.ok(topFilm.draws.length && topFilm.flashes.length);
assert.equal(only.files.length, 1);
assert.deepEqual(only.files[0], top);
assert.ok(allRefs(only).some(x => x.object?.includes(doc.items.find(i => i.kind === "track" && i.layer === "Top").id)));
const dr = T.export("excellon", p, opts);
assert.ok(dr.files.length);
assert.ok(dr.files.every(f => GC.parseExcellon(f.text).hits.length > 0));
assert.deepEqual(dr.files.map(f => f.name), fab.details.files.filter(f => f.kind === "drill").map(f => f.name));
{
  const wrong = p.documents.find(d => d.kind !== "pcb");
  const collision = {...p,documents:[wrong,{...doc,name:wrong.id}]};
  assert.throws(()=>T.export("gerber",collision,{documentId:wrong.id}),/no PCB layout/);
  const duplicate = {...p,documents:[doc,{...doc,id:"second"}]};
  assert.throws(()=>T.export("step",duplicate,{documentId:doc.name}),/ambiguous/i);
}
const ipc = T.export("ipc2581", p, opts), checked = WaffleIPC2581.check(ipc.files[0].text);
assert.ok(checked.ok);
assert.equal(checked.counts.byLayer.TOP.pads, topFilm.flashes.length);
assert.equal(checked.counts.holes, dr.details.files.reduce((sum,f) => sum + f.stats.hits, 0));
const step = T.export("step", p, {documentId:doc.id, date});
assert.equal(step.files[0].text, WaffleSTEP.build(p, doc, {format:"step", timestamp:date.slice(0,19)}).data);
assert.equal(step.details.stats.parts, row(step, "Component body").approximated);
{ // Each part has one row, named by its designator, with the reason the notes give.
  const copy = structuredClone(p), board = copy.documents.find(d => d.id === doc.id), [first, second] = board.items.filter(i => i.kind === "part");
  first.model3d = {file: "missing.step"}; second.model3d = {file: "hidden.step", hidden: true};
  const out = T.export("step", copy, {documentId: board.id, date}), rows = row(out, "Component body");
  assert.equal(rows.referenceCount, board.items.filter(i => i.kind === "part").length);
  const of = part => rows.references.find(r => r.source.object === part.ref + " " + part.id);
  assert.deepEqual([of(first), of(second)].map(r => r.status + ": " + r.reason), ["approximated: The 3D model missing.step is not in the project. A body drawn from the footprint stands in for it.", "dropped: The 3D model is marked hidden."]);
  assert.ok(out.report.notes.includes(first.ref + ": the 3D model missing.step is not in the project. A body drawn from the footprint stands in for it."), out.report.notes.join(" | "));
}
const glb = T.export("glb", p, {documentId:doc.id, date});
assert.equal(Buffer.from(glb.files[0].bytes.subarray(0,4)).toString(), "glTF");
assert.deepEqual(glb.files[0].bytes, WaffleSTEP.build(p, doc, {format:"glb"}).data);
assert.equal(JSON.stringify(p), original);
const file = (name, data) => ({name, bytes:typeof data === "string" ? new TextEncoder().encode(data) : Uint8Array.from(data)});
const tray = file("tray.step", fs.readFileSync(path.join(__dirname, "../fixtures/mcad/tray.step")));
require("../../app/shell/problems-diagnostics/diagnostics.js");
const capture = WaffleDiagnostics.startPerformance();
const incoming = T.import([tray]);
assert.deepEqual(T.exportSession()("fabrication", p, opts),fab);
capture.stop();
assert.deepEqual(WaffleDiagnostics.performanceSnapshot().rows.map(({component,operation,counts})=>[component,operation,counts.completed]),
  [["import","load",1],["export","build",1],["manufacturing","compute",1]], "one translator build includes one BOM collection");
assert.equal(incoming.model.documents.length, 0);
assert.deepEqual(incoming.provenance.files[0].bytes, tray.bytes);
const mesh = incoming.provenance.mechanical.mesh;
assert.ok(mesh.stats.triangles > 50);
const faces = row(incoming, "STEP preview face");
assert.equal(faces.kept + faces.approximated + faces.dropped, mesh.stats.faces);
assert.ok(faces.approximated && faces.kept);
assert.ok(faces.references.every(x => /^#\d+$/.test(x.source.object)));
const boardInput = file("board.step", step.files[0].text);
const proposals = T.import([boardInput], {translator:"step", mode:"outline"});
assert.ok(proposals.provenance.mechanical.design.board.outline.length > 2);
assert.ok(row(proposals, "Mechanical board profile").approximated);
require("./mcad-board.js");
const mc = mcadBoard();
// The report says what the coordinates mean, where a simplified body comes from and which components are not in the file.
for (const id of ["idx","idf"]) {
  const p = mcadBoard(), rows = (kind, status) => row(T.export(id, p, {date}), kind).references.filter(r => !status || r.status === status);
  p.library.find(d => d.id === "res").footprint.bodies3d = [{type:"extruded", sourceRecord:"b", side:"Top", rings:[[[-1,-1],[1,-1],[1,1],[-1,1]]], minZ:0, maxZ:2}];
  p.variants = [{id:"v", name:"Lean", parts:{pJ1:{fitted:false}}}]; p.activeVariant = "v";
  assert.deepEqual(rows("Package body").map(r => /the component's 3D bodies/.test(r.reason)), [true, false]);
  const [extruded] = p.library.find(d => d.id === "res").footprint.bodies3d;
  Object.assign(extruded, {type:"step", modelId:"gone", maxZ:.254, at:[0,0], angle:0, dz:0, rotation:[0,0,0]});
  assert.match(rows("Package body")[0].reason, /not loaded, and its height was never measured/);
  assert.deepEqual(rows("Component placement", "dropped").map(r => r.reason), ["The component is not fitted in this assembly variant."]);
  assert.match(JSON.stringify(T.export(id, p, {date}).report), id === "idf" ? /Mounting heights count from the board side/ : /Z = 0 is the outside of the board's bottom/);
}
for (const id of ["idx","idf"]) {
  const r = T.export(id, mc, {date});
  const back = T.import(r.files.map(f => file(f.name, f.text)), {translator:id});
  assert.equal(back.provenance.mechanical.design.parts.length, r.details.stats.parts);
  assert.ok(back.provenance.mechanical.design.board.outline.length > 2);
}
{
  // What each exchange carries of a rigid-flex board is in its report.
  const p = structuredClone(mc), d = p.documents.find(x => x.kind === "pcb");
  const xs = d.outline.map(q => q[0]), ys = d.outline.map(q => q[1]), mid = (Math.min(...xs) + Math.max(...xs)) / 2;
  WaffleRigidFlex.splitRegion(d, [[mid, Math.min(...ys) - 1], [mid, Math.max(...ys) + 1]]);
  const n = WaffleRigidFlex.regionsResolved(d, new Map()).regions.length;
  WaffleRigidFlex.addStiffener(d, {name:"Tail", side:"Bottom", thickness:.3, material:"FR-4", points:[[1,1],[4,1],[4,4],[1,4]]});
  assert.ok(n > 1);
  const idx = T.export("idx", p, {date}), idf = T.export("idf", p, {date});
  assert.deepEqual([row(idx, "Board region").kept, row(idx, "Stiffener").kept, row(idf, "Board region").dropped, row(idf, "Stiffener").dropped], [n,1,n,1]);
  const back = T.import([file(idx.files[0].name, idx.files[0].text)], {translator:"idx"});
  assert.deepEqual([row(back, "Board region").kept, row(back, "Stiffener").kept, row(back, "IDX geometry")?.dropped || 0], [n,1,0]);
}
const blank = Waffle.project("Missing outline"), blankBefore = JSON.stringify(blank);
for (const id of ["idx","idf"])
  assert.throws(() => T.export(id,blank,{date,captureBaseline:true}),
    {code:"mcad-outline-required",message:"Define a closed board outline before exporting to MCAD."});
assert.equal(JSON.stringify(blank),blankBefore);
const dx = T.export("dxf", mc, {holes:true, layers:["Mechanical 2"], mode:"primitives"});
assert.ok(dx.details.entities > 1);
assert.equal(dx.report.kinds.find(k => k.kind === "Hole")?.approximated || 0, 0, "slotted holes are kept in DXF export");
const dxFile = file(dx.files[0].name, dx.files[0].text);
const drawing = T.import([dxFile]);
assert.ok(drawing.provenance.mechanical.drawing.layers.length);
const gm = T.import([dxFile], {translator:"dxf", mode:"graphics", layers:["HOLES"]});
assert.ok(gm.model.documents[0].items.length > 0);
assert.ok(gm.report.kinds.some(r => r.dropped));
assert.ok(gm.model.documents[0].items.every(i => i.kind === "graphic" && i.layer === "Mechanical"));
const profile = T.import([dxFile], {translator:"dxf", mode:"outline", layers:["BOARD_OUTLINE"]});
assert.ok(WaffleBoardShape.fresh(profile.model.documents[0]));
for (const id of ["gerber","excellon","ipc2581","odb"]) assert.equal(WaffleTranslatorRegistry.get(id).import, false);
assert.equal(WaffleTranslatorRegistry.get("odb").export, true);
assert.throws(() => T.export("odb",p,{...opts,odbEnabled:false}),/ODB\+\+ output is disabled/);
const odb = T.export("odb",p,opts);
assert.match(odb.files[0].name,/\.tgz$/);
assert.deepEqual([...odb.files[0].bytes.subarray(0,2)],[0x1f,0x8b]);
assert.throws(() => T.import([file("bad.step","ISO-10303-21;")]), /DATA/);
assert.throws(() => T.export("gerber",p,{documentId:"missing"}), /PCB/);
// One manufacturing session shares only the physical model and provenance
// trace. Each writer still emits its own report, independent of previous writers.
{
  const F = WaffleFabOutputs, P = WaffleTranslatorProvenance;
  const rows = [
    ["fabrication",{include:["gerber","drill","drillmap","drillreport"]}],
    ["fabrication",{include:["pnp"],pnp:true}],
    ["fabrication",{include:["assembly"],assemblyTop:true}],
    ["ipc2581",{}],["odb",{}]
  ];
  const generate = (send, project = p) => rows.map(([id,options])=>send(id,project,{...opts,...options}));
  const expected = generate(T.export);
  let analyses=0, projections=0, groups=0;
  globalThis.WaffleTranslatorProvenance={...P,toLegacy(...a){projections++;return P.toLegacy(...a);}};
  globalThis.WaffleFabOutputs={...F,analyse(...a) {
    analyses++;
    const model=F.analyse(...a), pairs=model.getDrillPairs;
    model.getDrillPairs=()=>{groups++;return pairs();};
    return model;
  }};
  try {
    const send = T.exportSession();
    assert.deepEqual(generate(send),expected);
    assert.deepEqual([analyses,projections,groups],[1,1,1]);
    assert.deepEqual(generate(T.exportSession()),expected);
    assert.deepEqual([analyses,projections,groups],[2,2,2]);

    const sourceA={fields:[{type:"document",id:doc.id,values:{sourceProject:"A"}}]};
    const sourceB={fields:[{type:"document",id:doc.id,values:{sourceProject:"B"}}]};
    const selected=[{provenance:sourceA},{provenance:sourceB},{strictLayers:true},{omitUnconnectedMidLayerPads:true}];
    for (const option of selected) {
      assert.deepEqual(send("gerber",p,{...opts,...option}),T.export("gerber",p,{...opts,...option}));
    }
    assert.equal(analyses,10,"source and film options have their own analysis");
    assert.equal(projections,8,"film options share only the source projection");

    const isolated=Waffle.clone(p), v=WaffleVariants.create(isolated,{name:"Assembly alternate"});
    WaffleVariants.setActive(isolated,v.id);
    for (const variant of [null,undefined,v.name]) {
      const options={...opts,variant,odbEnabled:true};
      assert.deepEqual(send("odb",isolated,options),T.export("odb",isolated,options));
    }
    assert.equal(analyses,15,"base and active remain distinct while the active ID and name share");
  } finally {globalThis.WaffleFabOutputs=F;globalThis.WaffleTranslatorProvenance=P;}
}

// The flattened panel and its source references can be shared by independently
// configured exports. Compare the complete responses with a fresh export.
{
  const project = Waffle.clone(p), board = project.documents.find(d => d.kind === "pcb");
  const part = board.items.find(i => i.kind === "part"), V = WaffleVariants;
  const variant = V.create(project,{name:"Unfitted panel assembly"});
  const fitted = V.create(project,{name:"Fitted panel assembly"});
  V.setParts(project,variant.id,[V.keyOf(part)],{fitted:false});
  for (const ref of [board, board.id, board.name.toUpperCase()]) {
    const applied = WaffleFabOutputs.analyse(project,ref,{variant:variant.id});
    assert.notEqual(applied.doc,board);
    assert.equal(applied.doc,applied.project.documents.find(d=>d.id===board.id));
    const artwork = WaffleFabOutputs.stepArtwork(project,ref,{variant:variant.id});
    assert.equal(artwork.view.revision.rootId,board.id);
  }
  const records = ["components6/data#100","components6/data#101"];
  board.pcbDrawing = {...board.pcbDrawing,annotations:{...board.pcbDrawing?.annotations,
    ...Object.fromEntries(records.map((id,i)=>[id,[{field:"ref",at:[i*2,0],angle:0,size:1,layer:"Silk"}]]))}};
  board.items.push(
    {id:"shared-id",kind:"track",layer:"Top",net:"ARC",width:.25,points:[[5,4],[4,3]],arc:{kind:"arc",c:[4,4],r:1,start:0,end:90,ccw:true}},
    {id:"shared-id",kind:"pad",layer:"Multi",x:14,y:6,w:2,h:1,angle:27,shape:"rect",drill:.6,slotLength:1.1,plated:false});
  const panel = WafflePanel.create(project,{board:board.id,rows:1,cols:2,alternate:"cols"});
  const other = WafflePanel.create(project,{board:board.id,rows:1,cols:1,name:"Single board panel"});
  project.documents.push(panel,other);
  const settings = {...opts,documentId:board.id,panelId:panel.id};
  const rows = [
    ["fabrication",{include:["gerber","drill","drillmap","drillreport"]}],
    ["fabrication",{include:["pnp"],pnpStyle:"jlc"}],
    ["fabrication",{include:["assembly"],date:"2026-06-15T23:30:00.000Z"}],
    ["ipc2581",{units:"in"}], ["odb",{odbEnabled:true}],
    ["excellon",{drillUnits:"in",drillFormat:"2:5"}]
  ];
  const before = JSON.stringify(project), send = T.exportSession();
  const run = (translate, [id, extra], snapshot = project) => translate(id,snapshot,{...settings,...extra});
  const expected = rows.map(r=>run(T.export,r));
  const P = WafflePanel, F = WaffleFabOutputs, source = WaffleTranslatorProvenance;
  let flattened = 0, repeats = 0, projections = 0, layouts = 0, boards = 0;
  globalThis.WafflePanel = {...P,
    analyse(project,panel,options,prepared) {
      if (options.odbRepeat) repeats++; else flattened++;
      return P.analyse(project,panel,options,prepared);
    },
    prepare(...args) { layouts++; return P.prepare(...args); }
  };
  globalThis.WaffleFabOutputs = {...F, analyse(...args) { boards++; return F.analyse(...args); }};
  globalThis.WaffleTranslatorProvenance = {...source,toLegacy(...args) {
    projections++;
    return source.toLegacy(...args);
  }};
  try {
    assert.deepEqual(rows.map(r=>run(send,r)),expected);
    assert.deepEqual([flattened,repeats,projections,layouts,boards],[1,1,1,1,1],"Both panel representations share the layout and source board");
    const fresh = T.exportSession();
    const backwards = [rows[4], ...rows.slice(0,4), rows[5]].map(r=>run(fresh,r));
    assert.deepEqual(backwards,[expected[4], ...expected.slice(0,4), expected[5]]);
    assert.deepEqual([flattened,repeats,projections,layouts,boards],[2,2,2,2,2],"A new job starts fresh and can prepare either panel representation first");
  } finally {
    globalThis.WafflePanel = P;
    globalThis.WaffleFabOutputs = F;
    globalThis.WaffleTranslatorProvenance = source;
  }
  const [films,pnp] = expected;
  const panelCopper = GC.parseGerber(films.files.find(f=>f.name.endsWith(".GTL")).text);
  assert.equal(panelCopper.draws.filter(row => row.arc && Math.abs(row.width - .25) < 1e-9).length, 2, "Both panels retain the true track arc");
  assert.ok(films.files.some(f=>f.name.endsWith(".TXT") && GC.parseExcellon(f.text).slots.length === 2), "Both panels retain the routed slot");
  const revision = {kind:"snapshot", projectId:project.id, rootId:panel.id, generation:"mixed-provenance"};
  const view = WaffleResolvedGeometry.read({kind:"snapshot", project, root:panel, revision});
  const [track, pad] = board.items.filter(i => i.id === "shared-id"), identify = WaffleGeometryReceipts.itemOwner;
  for (const path of [["0,0"], ["0,1"]]) {
    const trace = identify(view, track, board.id, path), slot = identify(view, pad, board.id, path);
    assert.ok(trace.ambiguous && slot.ambiguous);
    assert.notEqual(trace.owner.id, slot.owner.id);
    assert.equal(view.owner(trace.owner).features[0].ink.kind, "stroke");
    assert.equal(view.owner(slot.owner).bores[0].cutter.kind, "slot");
  }
  assert.throws(() => identify(view, {...track}, board.id, ["0,0"]), /actual authored object/);
  assert.ok(row(films,"Panel stroke").references.length && row(films,"Panel drill").references.length, "Panel exports attribute plotted features");
  assert.equal(pnp.details.files[0].stats.components,2 * board.items.filter(i=>i.kind === "part").length);
  if (process.versions.node) {
    const odbPanel = require("../support/odb-read.cjs").read(expected[4].files[0].bytes);
    assert.deepEqual(odbPanel.steps.get("panel").repeat.map(r=>[r.child,r.angle]),[["pcb",0],["pcb",180]]);
  }
  function check(id, extra, snapshot = project) {
    const want = run(T.export,[id,extra],snapshot), got = run(send,[id,extra],snapshot);
    assert.deepEqual(got,want);
    return want;
  }
  const altered = check("fabrication",{include:["pnp"],pnpStyle:"jlc",variant:variant.id});
  assert.equal(altered.details.files[0].stats.components,pnp.details.files[0].stats.components - 2);
  const selectedVariant = {id:fitted.id}, variantOptions = {include:["pnp"],variant:selectedVariant};
  assert.equal(check("fabrication",variantOptions).details.files[0].stats.components,pnp.details.files[0].stats.components);
  selectedVariant.id = variant.id;
  assert.equal(check("fabrication",variantOptions).details.files[0].stats.components,altered.details.files[0].stats.components);
  selectedVariant.id = "invalid";
  assert.throws(()=>run(send,["fabrication",variantOptions]),/There is no assembly variant/);
  const smaller = check("fabrication",{include:["pnp"],pnpStyle:"jlc",panelId:other.id});
  assert.equal(smaller.details.files[0].stats.components,pnp.details.files[0].stats.components / 2);
  const inline = Waffle.clone(panel), inlineOptions = {panelId:inline,include:["pnp"]};
  const two = check("fabrication",inlineOptions);
  inline.panel.cols = 1;
  assert.equal(check("fabrication",inlineOptions).details.files[0].stats.components,two.details.files[0].stats.components / 2);
  const nextDay = check("gerber",{date:"2026-06-16T00:00:00.000Z"});
  assert.notDeepEqual(nextDay.files.find(f=>f.name.endsWith(".GTO")),films.files.find(f=>f.name.endsWith(".GTO")));
  check("fabrication",{omitUnconnectedMidLayerPads:true});
  const imported = {fields:[{type:"item",id:part.id,values:{sourceRecord:records[0]}}]};
  const legend = result => result.files.find(f=>f.name.endsWith(".GTO")).text;
  const oldLegend = legend(check("gerber",{provenance:imported}));
  imported.fields[0].values.sourceRecord = records[1];
  assert.notEqual(legend(check("gerber",{provenance:imported})),oldLegend,"A mutable source record moves the plotted designator");
  const changed = Waffle.clone(project);
  changed.documents.find(d=>d.id===board.id).items.find(i=>i.id==="shared-id").width *= 2;
  const editedFilm = check("gerber",{},changed);
  assert.notDeepEqual(editedFilm.files.find(f=>f.name.endsWith(".GTL")),films.files.find(f=>f.name.endsWith(".GTL")));
  const rotated = Waffle.clone(project);
  rotated.documents.find(d=>d.id===panel.id).panel.cells["0,1"] = {rotation:0};
  assert.notDeepEqual(check("fabrication",rows[1][1],rotated).files,pnp.files);
  assert.notDeepEqual(check("odb",rows[4][1],rotated).files,expected[4].files);
  assert.throws(()=>run(send,["gerber",{documentId:"invalid"}]),/The project has no PCB layout invalid\./);
  assert.equal(JSON.stringify(project), before);
}

console.log("Manufacturing translator: " + fab.files.length + " exact fabrication outputs, " + checked.counts.holes + " holes, " +
  mesh.stats.faces + " source-addressed STEP preview faces; AP214, GLB, IDF, IDX and DXF match their geometry engines.");

// Unmodified PiDP-11 Rev A Gerbers and NC drill in the licensed fixture. Compare source positions,
// actual pad sizes and drill tools under the same 0.255 µm resolution as the full release oracle.
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const m of ["sch-objects","hierarchy","altium-ids","pdf-fonts","altium-typefaces","sch-import","pcb-import","io","connectivity","import-link","altium-rule-conversion","import-rules"])
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const folder = path.join(__dirname, "../fixtures/altium/pidp11-io-expander"), originalFilm = ext =>
  fs.readFileSync(path.join(folder, "altium-outputs-reva", "PiDP11IOExpander." + ext), "utf8");
const pin = Waffle.project("PiDP-11 I/O Expander");
pin.documents = []; pin.library = [];
for (const name of ["PCB-PiDP11IOExpander.PrjPcb","PiDP11IOExpander.SchDoc","PiDP11IOExpander.PcbDoc"]) {
  const r = WaffleAltiumIO.read(name, new Uint8Array(fs.readFileSync(path.join(folder, name))));
  pin.documents.push(...(r.documents || [])); pin.library.push(...(r.library || []));
  if (r.manifest?.parameters) pin.parameters = {...r.manifest.parameters};
}
WaffleImportLink.reconcile(pin, pin.documents);
const pcb = pin.documents.find(d => d.kind === "pcb");
WaffleImportRules.apply(pcb, pin, new Map(pin.library.map(d => [d.id, d])));
const legacy = WaffleFabOutputs.build(pin, pcb.id, {date:new Date(date), fileStem:pcb.name});
const provenance = {version:1, files:[]}, clean = WaffleTranslatorProvenance.separate(pin, provenance);
const translated = T.export("fabrication", clean, {documentId:pcb.id, date, fileStem:pcb.name, provenance});
assert.deepEqual(translated.files, legacy.files.map(f => ({name:f.name, text:f.content})));
const tolerance = .000255;
for (const ext of ["GTL","GBL","GTS","GBS","GTP"]) {
  const measures = GC.compareFlashes(GC.parseGerber(originalFilm(ext)), GC.parseGerber(translated.files.find(f => f.name.endsWith("." + ext)).text));
  assert.equal(measures.matched, measures.ref, ext);
  assert.equal(measures.matched, measures.out, ext);
  assert.ok(measures.maxPosDev <= tolerance && measures.maxSizeDev <= tolerance, ext + " flash position/size");
}
const nc = translated.files.filter(f => translated.details.files.find(d => d.name === f.name)?.kind === "drill").map(f => GC.parseExcellon(f.text));
const holes = GC.compareDrills(GC.parseExcellon(originalFilm("TXT")), {hits:nc.flatMap(d => d.hits), slots:nc.flatMap(d => d.slots)});
assert.equal(holes.matched, 95);
assert.deepEqual(holes.outTools, holes.refTools);
assert.ok(holes.maxPosDev <= tolerance && holes.maxDiaDev <= tolerance);
console.log("PiDP-11: " + translated.files.length + " identical files and " + holes.matched + " independently measured drill hits.");

// A retained Altium signal store is a real input to scoped clearances. Export
// the verified source island, then move copper and require a new fill.
{
  const A = Waffle, P = WafflePolygonPour, F = WaffleFabOutputs, model = A.project("Stored source copper");
  const board = model.documents.find(d => d.kind === "pcb");
  board.outline = [[0,0],[20,0],[20,20],[0,20]];
  board.sourceClasses = ["RECORD=Class|KIND=0|NAME=Power|M0=GND"];
  const rules = WaffleRules.create(), scoped = rules.list.find(rule => rule.type === "clearance");
  scoped.scope = {languageVersion:1,source:'object in class "Power" and width < 0.25 mm'};
  WaffleRules.store(board,model,rules);
  assert.ok(P.needsScopeTrace(WaffleRules.stored(board,model)),"The project rule book applies the scoped clearance");
  const zone = P.make([[1,1],[18,1],[18,18],[1,18]],{layer:"Top",net:"GND",removeDeadCopper:false});
  const track = {id:A.id(),kind:"track",layer:"Top",net:"SIGNAL",width:.2,points:[[4,5],[10,5]]};
  board.items = [zone,track];
  model.signals = A.clone(WaffleSignals.fromLegacy(model));
  const island = WafflePCBPours.region([[[2,2],[9,2],[9,4],[2,4]]],"Top","GND",{source:"altium",polygon:zone.id,links:[]});
  board.pcbDrawing = {annotations:{},sourceFill:true,pours:[island]};
  WafflePCBPours.storeSignature(board,new Map(),model);
  P.adoptSourceCopper(model);
  assert.equal(F.analyse(model,board.id).copper.state,"current");
  const options = {documentId:board.id,date,origin:"absolute",include:["gerber"]};
  const gerber = project => project.files.find(f => f.name.endsWith(".GTL")).text;
  const current = gerber(T.export("fabrication",model,options));
  const source = {version:1,files:[],generatedSignals:A.clone(model.signals)};
  const native = WaffleTranslatorProvenance.separate(model,source);
  assert.equal(WaffleTranslatorProvenance.toLegacy(native,source).signals,undefined,"Legacy design projection is unchanged");
  assert.equal(gerber(T.export("fabrication",native,{...options,provenance:source})),current,"Untouched scoped source fill survives the manufacturing projection");
  const saved = JSON.stringify(board.pcbDrawing);
  track.points[0][0] += 1;
  const edited = F.analyse(model,board.id);
  assert.deepEqual(edited.copper.filled,[zone.id],"A real edit invalidates the preserved source fill");
  const updated = gerber(T.export("fabrication",native,{...options,provenance:source}));
  assert.notEqual(updated,current);
  assert.equal(updated,gerber(T.export("fabrication",native,options)),"Restored metadata does not override an edited copper fill");
  assert.equal(JSON.stringify(board.pcbDrawing),saved,"The fabricated fill on the export copy leaves the source board alone");
}

// Load the native KiCad page engine independently of the worker module registry.
for (const m of ["panel","sch-appearance","schematic-output","kicad-export","kicad-schematic","translator-exports","output-jobs"])
  require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
// Saved jobs keep their packing, layer, units and naming choices across synchronous and worker calls.
const jobs = {name:"Manufacturing checks", folder:"", board:doc.id, outputs:[
  {kind:"gerber", options:{x2:false, pack:"Plain-RS274X.zip", units:"in", drillOrigin:"absolute"}},
  {kind:"ipc2581", options:{units:"inch", impedance:true}}, {kind:"pnp", options:{style:"jlc", name:"placements.csv"}},
  {kind:"assembly", options:{bottom:false}}, {kind:"step", options:{components:false}},
  {kind:"kicad", options:{sheets:true}}
]};
const hashes = r => r.files.map(f => [f.name, WaffleOutputJobs.sha256(f.data)]);
function compareJob(project, set) {
  const old = WaffleOutputJobs.run(project, set, {date}), call = WaffleOutputJobs.run(project, set, {date, translate:T.export});
  assert.equal(old.report.ok, true, JSON.stringify(old.report.failed));
  assert.equal(call.report.ok, true, JSON.stringify(call.report.outputs.map(r => [r.kind, r.message])));
  assert.deepEqual(hashes(call), hashes(old), set.name);
  assert.ok(call.report.outputs.every(r => r.translationReports?.length));
  return {old, call};
}
const boardRun = compareJob(p, jobs);
const sheet = p.documents.find(d => d.kind === "schematic"), connector = sheet.items.find(i => i.ref === "J1");
const sheetOutput = boardRun.old.files.find(f => f.name === "KiCad/Analog front end.kicad_sch");
assert.ok(sheetOutput, "The saved job includes the KiCad schematic");
const sheetText = new TextDecoder().decode(sheetOutput.data);
assert.equal(sheetText.match(/\(paper [^\n]+\)/)?.[0], '(paper "User" 292.1 193.04)', "The native job uses the fixture's page layout");
const connectorBlock = sheetText.split("\n").find(line => line.includes(`(uuid ${WaffleKiCad.symbolUuid(sheet, connector)})`));
assert.ok(connectorBlock?.includes("(at 91.44 91.44 0)"), "The KiCad job preserves J1's identity at its page-relative position");
const panelProject = structuredClone(p), panel = WafflePanel.create(panelProject, {board:doc.id});
panel.panel = WafflePanel.normalize({...panel.panel, rows:1, cols:2});
panelProject.documents.push(panel);
{
  const incomplete = structuredClone(panelProject);
  incomplete.documents.at(-1).panel.cells["0,1"] = {board:"missing"};
  for (const format of ["step","glb"])
    assert.throws(() => T.export(format, incomplete, {panelId:panel.id, date}), /Cell 1,2.*missing/);
}
{
  const project = structuredClone(panelProject), V = WaffleVariants;
  const board = project.documents.find(d=>d.id===doc.id);
  const part = board.items.find(i=>i.kind==="part");
  delete part.link;
  const omitted = V.create(project,{name:"Omit board-only part"});
  V.setParts(project,omitted.id,[part.id],{fitted:false});
  const alt = {...project.library.find(d=>d.id===part.def),id:"alternate-body"};
  project.library.push(alt);
  const swap = V.create(project,{name:"Swap board-only part"});
  V.setParts(project,swap.id,[part.id],{alternate:{def:alt.id}});
  const settings = {panelId:panel.id,date};
  for (const format of ["step","glb"]) {
    const count = variant => T.export(format,project,{...settings,variant}).details.stats.parts;
    assert.equal(count(null)-count(omitted.id),2);
  }
  const directCount = variant => WafflePanel.step(project,panel.id,{variant,format:"step"}).stats.parts;
  assert.equal(directCount(null)-directCount(omitted.id),2);
  const input = WafflePanel.stepInput(V.forOutput(project,swap.id),panel);
  const scene = WaffleSTEP.model(input.project,input.doc,{variant:swap.id});
  assert.deepEqual(scene.parts.filter(i=>i.def===alt.id).map(i=>i.id),["P1:"+part.id,"P2:"+part.id]);
}
const panelRun = compareJob(panelProject, {...jobs, name:"Two-board panel", panel:panel.id, outputs:[
  {kind:"gerber", options:{profileOnly:true}}, {kind:"step", options:{components:false}}, {kind:"ipc2581"}, {kind:"pnp"}
]});
assert.ok(panelRun.call.report.outputs[0].translationReports[0].kinds.some(r => r.kind === "Board profile" && r.kept));
console.log("Saved output jobs: " + boardRun.call.files.length + " board and " + panelRun.call.files.length + " panel files match the original named outputs and hashes.");

const graphicRows = gm.report.modelObjects.find(r => r.documentKind === "pcb" && r.kind === "graphic");
assert.equal(graphicRows.count, gm.model.documents[0].items.length);
assert.ok(graphicRows.references.every(r => r.source.object && gm.model.documents[0].items.some(i => i.id === r.id)));
const idfWithPins = T.export("idf", mc, {date, pinHoles:true, vias:true});
const idfRead = T.import(idfWithPins.files.map(f => file(f.name, f.text)).reverse(), {translator:"idf"});
assert.equal(idfRead.provenance.files[0].name, idfWithPins.files[0].name, "MCAD review cites the board even when its package library was selected first");
assert.ok(row(idfRead, "IDF package contour").dropped > 0);
const emn = idfWithPins.files[0];
const extraDrill = emn.text.replace(".END_DRILLED_HOLES", "0.25 4 5 PTH BOARD VIA ECAD\n.END_DRILLED_HOLES");
const pins = T.import([file(emn.name, extraDrill)], {translator:"idf"});
assert.ok(row(pins, "Drilled hole").references.some(r => r.status === "dropped" && /^DRILLED_HOLES\//.test(r.source.object)));
const baselineFile = fs.readFileSync(path.join(__dirname, "../fixtures/mcad/baseline.idx"), "utf8");
const asSlot = baselineFile.replaceAll('geometryType="KEEPOUT_AREA_COMPONENT"', 'geometryType="HOLE_NON_PLATED"');
const slots = T.import([file("slotted.idx", asSlot)], {translator:"idx"});
assert.ok(row(slots, "Drilled hole").references.some(r => r.status === "approximated" && r.source.object && /inscribed diameter/.test(r.reason)));
// Mechanical tools write other encodings: the declared one, or UTF-16 with its byte order mark; IDF names none.
const accented = baselineFile.replace(/>R1</g, ">R\xe41<"), latin = s => Uint8Array.from(s, c => c.charCodeAt(0));
const utf16 = new Uint8Array([0xff, 0xfe, ...new Uint8Array(Uint16Array.from(accented.replace('"UTF-8"', '"UTF-16"'), c => c.charCodeAt(0)).buffer)]);
for (const bytes of [latin(accented.replace('"UTF-8"', '"ISO-8859-1"')), utf16])
  assert.ok(T.import([file("other.idx", bytes)], {translator:"idx"}).provenance.mechanical.design.parts.some(p => p.ref === "R\xe41"));
assert.ok(T.import([file("latin.emn", latin(emn.text.replace(/"R1"/, '"R\xe41"')))], {translator:"idf"}).provenance.mechanical.design.parts.some(p => p.ref === "R\xe41"));
// A declaration that cannot be true, or that the content does not need, refuses nothing.
const refs = bytes => T.import([file("other.idx", bytes)], {translator:"idx"}).provenance.mechanical.design.parts.map(p => p.ref);
const named = (name, text = baselineFile) => text.replace('"UTF-8"', '"' + name + '"');
for (const name of ["utf-16", "GB2312", "Shift_JIS", "Big5", "windows-1254", "x-none"]) assert.ok(refs(named(name)).includes("R1"), name);
assert.ok(refs(named("windows-1254", accented)).includes("R\xe41"), "UTF-8 whatever is declared");
assert.ok(refs(latin(named("utf-16", accented))).includes("R\xe41") && refs(latin(named("x-none", accented))).includes("R\xe41"));
// A damaged character costs itself, not the file's others.
for (const name of ["UTF-8", "x"]) {
  const text = baselineFile.replace(/>R1</g, ">\u7535\u963b<").replace(/>U1</g, ">R!<"), bytes = new TextEncoder().encode(name === "x" ? text.replace(' encoding="UTF-8"', "") : text);
  for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0x21 && bytes[i - 1] === 0x52) bytes[i] = 0xff;
  assert.deepEqual(refs(bytes).filter(r => /[^ -~]/.test(r)).sort(), ["R\ufffd", "\u7535\u963b"]);
}
let chinese = true;
try { new TextDecoder("gbk"); } catch { chinese = false; } // the JavaScriptCore shim has no such table
if (chinese) for (const [name, raw, text] of [["GB2312", "\xd6\xd0", "\u4e2d"], ["GB_2312-80", "\xd6\xd0", "\u4e2d"], ["cp936", "\xd6\xd0", "\u4e2d"], ["cp932", "\x92\xef", "\u62b5"], ["CP949", "\xc0\xfa", "\uc800"]])
  assert.ok(refs(latin(named(name, baselineFile.replace(/>R1</g, ">" + raw + "<")))).includes(text), name);
const base = T.export("idx", mc, {date, captureBaseline:true});
assert.ok(base.details.baseline.seq === 1 && Object.keys(base.details.baseline.objects).length > 1);
const placed = structuredClone(mc), boardForChanges = placed.documents.find(d => d.kind === "pcb");
WaffleMCAD.store(boardForChanges).baseline = base.details.baseline;
boardForChanges.items.find(i => i.kind === "part").x += 1;
const changes = T.export("idx", placed, {date, captureBaseline:true, mode:"changes"});
assert.deepEqual([changes.details.stats.changed,changes.details.baseline.seq,WaffleMCAD.peek(boardForChanges).baseline.seq],[1,2,1]);

// The panel stores the captured baseline after saving the translated file.
{
  const project = mcadBoard(), board = project.documents[0];
  project.variants = [{id:"lite", name:"Lean", parts:{pJ1:{fitted:false}}}];
  project.activeVariant = "lite";
  const first = T.export("idx", project, {date, captureBaseline:true});
  assert.equal(first.details.baseline.variant, "lite");
  WaffleMCAD.store(board).baseline = first.details.baseline;
  delete project.activeVariant;
  const delta = T.export("idx", project, {date, captureBaseline:true, mode:"changes"});
  assert.equal(delta.details.stats.added, 0);
  assert.equal(delta.details.baseline.variant, "lite");
}

// This exercises the same static HTTP worker and self-contained desktop worker as the live client.
// The established worker harness gives the guest JS a browser worker global with no CommonJS access.
async function workerBindings() {
  const {Worker} = require("node:worker_threads");
  require("../../app/worker-source.js");
  for (const source of [undefined, WaffleImportWorkerSource]) {
    const worker = new Worker(path.join(__dirname, "../workers/import-worker.cjs"), {workerData:{source}});
    let id = 0;
    try {
      await new Promise((resolve, reject) => { worker.once("error", reject); worker.once("message", msg => msg.type === "ready" ? resolve() : reject(Error(msg.message))); });
      function request(message) {
        const next = ++id;
        return new Promise((resolve, reject) => {
          const done = msg => {
            if (msg.id !== next || msg.type === "progress") return;
            worker.off("message", done);
            worker.off("error", failed);
            msg.type === "result" ? resolve(msg.value) : reject(Error(msg.message));
          };
          const failed = error => { worker.off("message", done); reject(error); };
          worker.on("message", done); worker.once("error", failed);
          worker.postMessage({id:next, ...message});
        });
      }
      const client = {export:(translator, model, options) => request({operation:"translate-export", translator, model, options})};
      // Each exchange format runs first in one fresh worker, before fabrication can load variants.
      const lean = mcadBoard();
      lean.variants = [{id:"lean",name:"Lean",parts:{pJ1:{fitted:false}}}];
      lean.activeVariant = "lean";
      const format = source ? "idf" : "idx";
      const exchange = await client.export(format, lean, {date});
      const design = T.import(exchange.files.map(f => file(f.name, f.text)), {translator:format}).provenance.mechanical.design;
      assert.deepEqual(design.parts.map(part => part.ref).sort(), ["R1","U1"]);
      const got = await client.export("fabrication", p, opts);
      assert.deepEqual(got.files, fab.files);
      const gotGLB = await client.export("glb", p, {date});
      assert.deepEqual(gotGLB.files[0].bytes, glb.files[0].bytes);
      const received = await request({operation:"translate-import", files:[{name:tray.name, buffer:tray.bytes.buffer}], options:{translator:"step"}});
      assert.deepEqual(received.provenance.files[0].bytes, tray.bytes);
      assert.equal(received.provenance.mechanical.mesh.stats.triangles, mesh.stats.triangles);
      console.log((source ? "Embedded" : "Static") + " isolated worker matches all 14 fabrication files and the mesh.");
    } finally {
      await worker.terminate();
    }
  }
}
if (process.argv.includes("--workers")) require("../support/async-suite.cjs")(workerBindings);
