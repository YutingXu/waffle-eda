"use strict";
const assert = require("node:assert/strict");
for (const name of ["model", "source-file", "revisions", "translator-provenance", "format-2-codec", "format-2-units",
  "format-2-values", "format-2-model", "format-2-closure", "format-2-worker",
  "zip", "shared/encoding-crypto/vendor/zipjs-deflate", "format-2-models", "folder-project-engine", "import-sidecars", "project-archive"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const F = WaffleFormat2, M = WaffleFormat2Model, C = WaffleFormat2Closure;
const utf8 = value => new TextEncoder().encode(value);
const text = file => new TextDecoder().decode(F.serialize(file));

{
  const {F5}=require("../support/a1-geometry.cjs");
  const names=[...F5.aliases,"ellipse","roundrect","roundedrectangle"];
  const pads=names.map((shape,n)=>({x:2*n,y:0,w:F5.w,h:F5.h,number:String(n+1),shape,roundrectRadiusRatio:F5.radiusRatio}));
  const model=Waffle.project("Authored pad aliases",[{id:"library",name:"Alias witness",footprint:{pads,shapes:[]}}]);
  const library=M.fromEditor(model).files.find(row=>row.file.header.kind==="library").file;
  const before=F.serialize(library), reopened=M.parse(before);
  assert.deepEqual(F.serialize(reopened),before,"F5 native member bytes");
  assert.deepEqual(M.library(reopened).footprint.pads.map(p=>[p.shape,p.roundrectRadiusRatio]),names.map(name=>[name,F5.radiusRatio]));
}

function authoredDesign() {
  const credit = {credit: "Example library authors", licence: "OFL-1.1",
    sourceUrl: "https://example.invalid/source", licenceUrl: "https://example.invalid/license", modified: false,
    attribution: {credit: "Distributed authors", licence: "MIT", licenceText: "Distributed licence notice.\n"}};
  const definition = {id: "def1", name: "Simple",
    source: {...credit, path: "/opaque/host-only", attribution: {...credit.attribution, path: "/opaque/host-only"}},
    footprint: {name: "Pad", shapes: [], pads: [{x: 1.4, y: -0.2, w: 0.25, h: 0.5, number: "1", shape: "rect"}]}};
  const project = Waffle.project("Print", [definition]);
  const [sheet, pcb] = project.documents;
  sheet.id = "sheet";
  pcb.id = "board";
  sheet.items.push(
    {kind: "netlabel", id: "label", x: 1.27, y: 2.54, text: "SENSE"},
    {kind: "textframe", id: "formula", x: 0, y: 0, w: 10, h: 4, text: "\\frac12", math: true, size: 1.1},
    {kind: "textframe", id: "frame", x: 0, y: 0, w: 12, h: 5, text: "Group", role: "frame"},
    ...["one", "two"].map(id => ({kind: "image", id, x: 4, y: 6, w: 12, h: 9,
      src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSioAAAAASUVORK5CYII="})),
  );
  pcb.items.push({kind: "part", id: "p1", def: "def1", x: 1.25, y: 7.5, angle: 90, ref: "R1", value: "3k"},
    {kind: "track", id: "track", points: [[1, 2], [3, 4]], width: 0.15, layer: "Top", net: "A"});
  pcb.bodyModelVersion = 1;
  pcb.bodyModels = [{id: "model1", file: "first.step", stepText: "ISO-10303-21;\nEND-ISO-10303-21;\n"},
    {id: "model2", file: "alias.stp", assetId: "model1"}, {id: "model3", file: "unresolved.step"}];
  project.library[0].footprint.bodyModelVersion = 1;
  project.library[0].footprint.bodyModels = [{...pcb.bodyModels[0]}];
  const drawing = {...Waffle.sheet("drawing", "Drawing"), id: "drawing",
    drawing: {views: [{id: "view1", at: [1.25, 2.5]}], dimensions: [{id: "dim1", width: 1.2}]}};
  const panel = {...Waffle.sheet("panel", "Panel"), id: "panel", panel: {cells: [{id: "cell1", x: 1, y: 2}]}};
  project.documents.push(drawing, panel);
  project.layoutBlocks = [{format: "atrium-block", version: 1, name: "Block", size: [12, 4],
    items: [pcb.items[0]], library: [definition]}];
  WaffleRevisions.freeze(project, {letter: "A", date: "2026-01-01", time: 1});
  return {project, credit};
}
function nativeSchematicFields() {
  for (const name of ["sch-objects", "hierarchy", "multichannel", "board-shape"])
    require(require("../support/app-source-paths.cjs").appFile(name+".js"));
  const normalized = value => JSON.parse(JSON.stringify(value));
  function roundTrip(model) {
    const storage = M.fromEditor(model);
    const recovered = M.manifest(storage.manifest).project;
    for (const {file} of storage.files) {
      const read = M.parse(F.serialize(file));
      if (read.header.kind === "library") recovered.library.push(M.library(read));
      if (["pcb","schematic"].includes(read.header.kind)) recovered.documents.push(M.document(read));
    }
    return {storage,recovered};
  }
  const design = Waffle.project("Schematic pages", []);
  const wide = Waffle.sheet("schematic","Analogue"), fixed = Waffle.sheet("schematic","Controller");
  design.documents = [wide,fixed];
  wide.sheet = {infinite:true,params:{Title:"Analogue inputs"},size:"A3",titleBlock:"ansi"};
  fixed.sheet = {size:"A4",infinite:false};
  wide.items.push({id:"wide-frame",kind:"textframe",role:"frame",text:"Analogue inputs",x:-75,y:-40,w:90,h:65});
  const offsheet = {id:"fixed-offsheet",kind:"offsheet",io:"unspecified",text:"AUX",x:5,y:5};
  fixed.items.push(offsheet, {id:"fixed-frame",kind:"textframe",role:"frame",text:"Diagnostics",x:60,y:20,w:35,h:24});
  design.outputJobs = [{version:2,name:"Schematic pages",folder:"{project}-{rev}",package:{mode:"folder"},outputs:[
    {id:"whole",kind:"pdf",enabled:true,options:{infiniteScale:1,infiniteLayout:"fit"}},
    {id:"scaled",kind:"pdf",enabled:true,options:{infiniteScale:.75,infiniteLayout:"tile"}},
  ]}];
  const {storage,recovered} = roundTrip(design);
  const sheets = storage.files.filter(r=>r.file.header.kind==="schematic").map(r=>r.file);
  const [wideFile,fixedFile] = [wide,fixed].map(d=>sheets.find(file=>file.header.id===d.id));
  assert.deepEqual(normalized(wideFile.header.sheet),wide.sheet);
  assert.deepEqual(normalized(fixedFile.header.sheet),{size:"A4"});
  assert.equal(fixedFile.get(offsheet.id).io,undefined);
  for (const doc of design.documents) {
    const orig=doc.items.find(i=>i.role==="frame"), stored=sheets.find(f=>f.header.id===doc.id).get(orig.id);
    const frame=recovered.documents.find(d=>d.id===doc.id).items.find(i=>i.id===orig.id);
    assert.equal(stored.kind,"frame"); assert.equal(stored.name,orig.text);
    assert.deepEqual(stored.at,[orig.x,orig.y].map(n=>n*1e6));
    assert.equal(stored.w,orig.w*1e6); assert.equal(stored.h,orig.h*1e6);
    assert.equal(frame.kind,"textframe"); assert.equal(frame.role,"frame"); assert.equal(frame.text,orig.text);
    assert.equal(frame.name,undefined);
  }
  const job=[...storage.manifest.records()].find(r=>r.kind==="outputJob");
  assert.deepEqual(normalized(job.value.outputs[0].options),{});
  assert.ok(job.value.outputs.some(o=>o.options?.infiniteScale==="0.75"));
  assert.ok(recovered.outputJobs[0].outputs.some(o=>o.options?.infiniteScale===0.75));
  const options={...recovered.documents.find(d=>d.id===wide.id),sheet:{...wide.sheet,infinite:false}};
  const edit=M.documentEdits(wideFile,options,{settings:true});
  const patched=F.applyDelta(wideFile,edit).file;
  assert.equal(patched.header.sheet.infinite,undefined);
  assert.equal(patched.header.sheet.size,"A3");

  const pins = p => WaffleHierarchy.compile(p).nets.filter(n=>n.pins.length)
    .map(n=>[n.name,n.pins.map(c=>c.ref+"."+c.pin.number).sort()]).sort();
  const definition = {id:"net-part",name:"Signal part",prefix:"R",footprint:{shapes:[],pads:[]},
    symbol:{shapes:[],pins:[{x:0,y:0,number:"1",name:"Signal",electrical:0}]}};
  const rule = netScope => ({id:"scope",type:"ercNetScope",name:"NetIdentifierScope",where:"schematic",
    priority:1,scope:{languageVersion:1,source:"object"},enabled:true,netScope});
  const expectedNames = {
    hyphen:["Net-R1_CH1-1","Net-R1_CH2-1"],
    underscore:["NetR1_CH1_1","NetR1_CH2_1"],
    "future-channel":["SIGNAL_CH1","SIGNAL_CH2"],
  };
  for (const [style, names] of Object.entries(expectedNames)) {
    const input = Waffle.project("Repeated channels",[definition]);
    const top = input.documents[0], child = Waffle.sheet("schematic","Channel");
    input.documents.push(child);
    input.rules = {version:3,list:[rule("hierarchical")]};
    top.items.push({id:"repeat",kind:"sheetsymbol",name:"Repeat(CH,1,2)",sheet:child.id,x:25,y:0,w:20,h:10,entries:[]});
    const autoName = {part:"source",pin:"1",style};
    if (style==="future-channel") autoName.qualifier={scope:"bank",format:2};
    const label = {id:"net-name",kind:"netlabel",autoName,text:"SIGNAL",x:5.08,y:0};
    child.items.push(
      {id:"source",kind:"part",def:definition.id,ref:"R1",x:0,y:0,angle:0},
      {id:"signal-wire",kind:"wire",points:[[0,0],[5.08,0]]},
      label,
    );
    const {storage,recovered}=roundTrip(input);
    const expected = names.map((name, index)=>[name,["R1_CH"+(index+1)+".1"]]);
    assert.deepEqual(pins(input),expected,style);
    assert.deepEqual(pins(recovered),expected,style);
    const original=storage.files.find(r=>r.file.get(label.id))?.file;
    const future=M.parse(F.serialize(F.create({...original.header,formatVersion:"2.1"},[...original.records()])));
    const doc=M.document(future), neighbour=doc.items.find(i=>i.id!==label.id && Number.isFinite(i.x));
    const edited=F.applyDelta(future,M.documentEdits(future,doc,{put:[{...neighbour,x:neighbour.x+1}]})).file;
    assert.deepEqual(normalized(edited.get(label.id).autoName),label.autoName);
  }

  const imported=Waffle.project("Imported geometry",[]), [schematic,board]=imported.documents;
  schematic.netScope="automatic";
  imported.rules={version:3,list:[{...rule("flat"),origin:{kind:"import",tool:"Altium"}}]};
  const shape = WaffleBoardShape;
  const outline = shape.fromPolygon([[0,0],[30,0],[30,20],[0,20]]);
  const opening = shape.fromPolygon([[23,11],[28,11],[28,16],[23,16]]).contour;
  shape.apply(board,{...outline,cutouts:[opening]},"altium");
  const contour = shape.fromPolygon([[12,2],[18,2],[18,8],[12,8]]).contour;
  const cutouts = [[shape.arc([15,5],1,0,0,false)]];
  const points = shape.flattenContour(contour);
  const region = {id:"copper-region",kind:"graphic",layer:"Top",net:"GND",fill:true,closed:true,width:0,points,
    regionShape:{version:1,contour,cutouts,sig:shape.signature(points)}};
  board.items.push(region);
  const back=roundTrip(imported).recovered;
  assert.equal(WaffleHierarchy.scopeSetting(back),"flat");
  assert.equal(WaffleHierarchy.sourceAutomatic(back),true);
  const reopened=back.documents.find(d=>d.id===board.id);
  assert.deepEqual(reopened.boardShape.cutouts,board.boardShape.cutouts);
  assert.deepEqual(reopened.items.find(i=>i.id===region.id).regionShape.cutouts,region.regionShape.cutouts);
}

// Found by tracing imported corpus projects through save and reopen.
async function savedNamesAndValues() {
  const V = WaffleFormat2Values;
  // A clockwise angle reads back as the decimal that was saved, not 123.45599999999999.
  for (const angle of [123.456, 24.8, 0.1, 359.999, 90])
    assert.equal(V.decode(V.encode({angle})).angle, angle, "angle " + angle);
  // A long name cut on a space or dot, and C1 controls or a lone surrogate, still give a portable file name.
  const project = Waffle.project("Names", [{id:"long-definition", name:"C".repeat(63) + ".0402 capacitor", footprint:{pads:[], shapes:[]}}]);
  const names = ["S".repeat(63) + " sheet", "Line\u0085break", "Lone\ud800half"];
  project.documents[0].name = names[0];
  project.documents[1].name = names[1];
  project.documents.push({...Waffle.sheet("schematic", names[2]), id:"lone"});
  const saved = M.fromEditor(project), paths = saved.files.map(row => row.path);
  assert.deepEqual(paths.slice(1), ["S".repeat(63) + ".wsch", "Line-break.wpcb", "Lone-half.wsch", "libraries/" + "C".repeat(63) + ".wlib"]);
  assert.equal(M.manifest(M.parse(F.serialize(saved.manifest))).members.length, 4);
  // The 64-character cut keeps a combining mark with its letter and the two letters of a flag together.
  const cutNames = Waffle.project("Cuts");
  cutNames.documents[0].name = "Q".repeat(63) + "q̃ tilde";
  cutNames.documents[1].name = "Q".repeat(63) + "\u{1f1e9}\u{1f1ea} flag";
  assert.deepEqual(M.fromEditor(cutNames).files.slice(1).map(row => row.path), ["Q".repeat(63) + ".wsch", "Q".repeat(63) + ".wpcb"]);

  // Half of a surrogate pair is saved as U+FFFD, and the save reports it instead of failing.
  const halves = Waffle.project("Halves");
  halves.documents[0].items.push({kind:"label", id:"half", x:0, y:0, text:"10k\ud800X"});
  const converter = WaffleFolderProjectEngine.create();
  const conversion = await converter.run({op:"convert", project:halves, manifest:"Halves.waffle"});
  assert.equal(conversion.textRepairs, 1);
  assert.match(conversion.modelDiagnostics.at(-1), /^1 character was half of a Unicode pair/);
  const written = (await converter.run({op:"conversionPlan", importIndexes:[], extraMembers:[], extras:[]})).plan
    .map(row => new TextDecoder().decode(Uint8Array.from(atob(row.data), ch => ch.charCodeAt(0)))).join("");
  assert.ok(written.includes('"text":"10k�X"'));

  // A part with two spellings of one purchasing field reads the same field before and after a save,
  // which writes object keys in code point order.
  const sourcing = {id:"sourcing", name:"Header", parameters:{mfg_pn:"DF40C-100DP", "Manufacturer Part Number 1":"DF40HC-100DS"},
    footprint:{pads:[], shapes:[]}};
  const reread = M.library(M.parse(F.serialize(M.createLibrary(sourcing))));
  const mpn = def => Waffle.partParameters.fieldOf(Waffle.partParameters.parameters({}, def)).mpn;
  assert.deepEqual(Object.keys(reread.parameters), ["Manufacturer Part Number 1", "mfg_pn"]);
  assert.equal(mpn(sourcing), mpn(reread));

  // An owner written without a settings row keeps having none when its settings hold only member lists.
  const drawing = F.create({kind:"drawing", formatVersion:"2.0", id:"drawing"},
    [{kind:"drawingView", id:"view", order:"V", value:{id:"view-1", at:[1000000, 2000000]}}]);
  const {items, ...settings} = M.document(drawing);
  assert.deepEqual(items, []);
  assert.deepEqual(M.documentEdits(drawing, settings, {put:[], settings:true}), {put:[], remove:[]});

  // A new or renamed member whose path the reader would refuse is refused before anything is written.
  const design = Waffle.project("Members");
  design.documents[0].name = "Straße";
  design.documents[1].name = "Maße";
  const converted = M.fromEditor(design), engine = WaffleFolderProjectEngine.create();
  const record = (path, file) => { const bytes = F.serialize(file); return {path, bytes, sha256:F.sha256(bytes)}; };
  const root = await engine.run({op:"manifest", record:record(converted.manifestPath, converted.manifest)});
  for (const ref of root.members.filter(ref => ref.kind !== "library"))
    await engine.run({op:"owner", ref, record:record(ref.path, converted.files.find(row => row.path === ref.path).file)});
  const sheet = root.members.find(ref => ref.kind === "schematic");
  const fresh = (name, kind = "schematic") => ({id:"fresh", kind, name, put:[], remove:[],
    owner:{...Waffle.sheet(kind, name), id:"fresh", items:[]}});
  // The rename check in the editor folds case with toUpperCase().toLowerCase(), which keeps "MA\u1e9eE" apart from "Ma\u00dfe".
  const refused = [[fresh("STRASSE"), /The name STRASSE is taken by another document/],
    [fresh("MA\u1e9eE", "pcb"), /The name MA\u1e9eE is taken by another document/],
    [fresh("COM\u00b9"), /Choose a valid Waffle document name/], [fresh("Line\u0085break"), /Choose a valid Waffle document name/],
    [{id:sheet.id, kind:"schematic", name:"CONIN$", put:[], remove:[]}, /Choose a valid Waffle document name/]];
  for (const [change, message] of refused)
    await assert.rejects(engine.run({op:"plan", changes:[change], attachments:[]}), message, change.name);
  assert.equal((await engine.run({op:"plan", changes:[fresh("Strasse 2")], attachments:[]})).plan.length, 2);
  const half = JSON.stringify({kind:"label", id:"half", x:0, y:0, text:"\udc00 end"});
  const repaired = await engine.run({op:"plan", changes:[{id:sheet.id, kind:"schematic", put:[half], remove:[]}], attachments:[]});
  assert.equal(repaired.textRepairs, 1);
  assert.equal(repaired.plan.length, 1);
}

async function main() {
  await savedNamesAndValues();
  nativeSchematicFields();
  const unkeyed = {format: "atrium", version: 1, name: "Unkeyed", library: [], documents: [{
    kind: "schematic", name: "Sheet", grid: 1.2700004, outline: [], notes: [],
    items: [{kind: "netlabel", x: 0.00000254, y: 0, text: "NET"},
      {kind: "textframe", x: 0.00000254, y: 0, text: "x^2", math: true, w: 2, h: 1}],
  }]};
  const first = M.fromEditor(unkeyed), second = M.fromEditor(unkeyed);
  const firstDoc = M.document(first.files[1].file), secondDoc = M.document(second.files[1].file);
  const assigned = [first.manifest.header.id, firstDoc.id, ...firstDoc.items.map(i => i.id)];
  assert.ok(assigned.every(WaffleUUID.isV7));
  assert.notEqual(first.manifest.header.id, second.manifest.header.id);
  assert.notEqual(firstDoc.id, secondDoc.id, "independently adopted objects have their own native IDs");
  assert.equal(unkeyed.documents[0].id, undefined);
  const canonicalSheet = M.parse(F.serialize(first.files[1].file));
  const reopened = M.document(canonicalSheet);
  assert.deepEqual([reopened.id, ...reopened.items.map(i => i.id)], assigned.slice(1));
  assert.deepEqual(first.residuals.map(proof => proof.recordKind), ["documentSettings", "netlabel", "math"]);
  const [settingsProof, ...itemProofs] = first.residuals;
  const settings = canonicalSheet.records().find(record => record.kind === "documentSettings");
  assert.equal(settingsProof.id, canonicalSheet.header.id);
  assert.equal(settingsProof.property, "/grid");
  assert.equal(settingsProof.nativeValue, settings.value.grid);
  assert.notEqual(settings.id, settingsProof.id, "the singleton field proof is independent of the settings row UUID");
  for (const proof of itemProofs) assert.equal(proof.recordKind, canonicalSheet.get(proof.id).kind);
  const precision = first.residuals[1];
  assert.equal(precision.nativeValue, 3);
  assert.equal(precision.fingerprint, F.sha256(utf8(F.canonical({
    owner: precision.owner, id: precision.id, property: precision.property, value: precision.nativeValue,
  }))));
  const precisionField = (file, index = 0) => {
    const record = file.get(precision.id);
    return {owner: file.header.id, id: record.id, recordKind: record.kind, property: "/at/" + index,
      value: record.at[index], unit: "nm"};
  };
  const exactLength = {unit: "nm", numerator: "127", denominator: "50"};
  assert.deepEqual(M.restoreResidual(precisionField(canonicalSheet), precision), exactLength);
  const {nativeValue, recordKind, ...oldProof} = precision;
  assert.deepEqual(M.restoreResidual(precisionField(canonicalSheet), oldProof), exactLength);
  assert.equal(M.restoreResidual({...precisionField(canonicalSheet), recordKind: undefined}, precision), null);
  const changedKind = F.edit(canonicalSheet, {put: [{...canonicalSheet.get(precision.id), kind: "offsheet"}]});
  assert.notEqual(changedKind.get(precision.id).kind, recordKind);
  assert.equal(changedKind.get(precision.id).at[0], nativeValue);
  assert.equal(M.restoreResidual(precisionField(changedKind), precision), null);
  assert.equal(M.restoreResidual(precisionField(canonicalSheet, 1), precision), null);
  assert.equal(M.restoreResidual({...precisionField(canonicalSheet), unit: "nanodeg"}, precision), null);
  assert.equal(M.restoreResidual({...precisionField(canonicalSheet), owner: "another-canvas"}, precision), null);
  assert.equal(M.restoreResidual({...precisionField(canonicalSheet), id: "generated-image-bounds"}, precision), null);
  const editedSheet = F.edit(canonicalSheet, {put: [{...canonicalSheet.get(precision.id), at: [4, 0]}]});
  assert.equal(M.restoreResidual(precisionField(editedSheet), oldProof), null);
  assert.deepEqual(editedSheet.get(precision.id).at, [4, 0]);
  for (const malformed of [
    {...precision, denominator: "0"}, {...precision, nativeValue: nativeValue + 1},
    {...precision, recordKind: ""}, {...precision, recordKind: null},
    {...precision, numerator: "-1", denominator: "2"}, {...precision, numerator: "1", denominator: "1"},
  ]) assert.equal(M.restoreResidual(precisionField(canonicalSheet), malformed), null);
  const evenTie = {...precisionField(canonicalSheet), value: 2};
  assert.deepEqual(M.restoreResidual(evenTie, {...precision, nativeValue: 2, numerator: "1", denominator: "2",
    fingerprint: F.sha256(utf8(F.canonical({owner: evenTie.owner, id: evenTie.id, property: evenTie.property, value: 2}))),
  }), {unit: "nm", numerator: "5", denominator: "2"});
  const {project, credit} = authoredDesign();
  const root = M.fromEditor(project);
  const fileOf = kind => root.files.find(member => member.file.header.kind === kind).file;
  const board = fileOf("pcb"), sheet = fileOf("schematic");
  assert.deepEqual(board.get("p1").at, [1250000, 7500000]);
  assert.equal(board.get("p1").angle, 270000000000);
  assert.deepEqual(M.document(board).items[0], project.documents[1].items[0]);
  assert.equal(sheet.get("label").at[0], 1270000);
  assert.equal(sheet.get("formula").kind, "math");
  assert.equal(sheet.get("formula").em, 1100000);
  assert.equal(M.document(sheet).items.find(item => item.id === "formula").text, "\\frac12");
  assert.equal(M.document(sheet).items.find(item => item.id === "frame").role, "frame");
  assert.equal(sheet.get("one").x, 4000000);
  assert.equal(sheet.get("one").name, "Image.png");
  assert.deepEqual(sheet.get("one").asset, sheet.get("two").asset);
  assert.ok(!text(sheet).includes("base64,"));
  assert.deepEqual(M.documentDependencies(sheet, {itemIds: ["one"]}).assets.map(ref => ref.ownerId), ["one"]);
  assert.deepEqual(M.documentDependencies(sheet, {itemIds: ["label"]}), {libraries: [], assets: []});
  assert.deepEqual(M.document(fileOf("drawing")).drawing, project.documents[2].drawing);
  assert.deepEqual(M.document(fileOf("panel")).panel, project.documents[3].panel);
  const panel = fileOf("panel"), panelEdit = M.document(panel);
  panelEdit.panel.cells[0].x += 1;
  const editedPanel = F.applyDelta(panel, M.documentEdits(panel, panelEdit, {settings: true}));
  assert.equal(editedPanel.changedRows, 1);
  assert.equal(M.document(editedPanel.file).panel.cells[0].x, 2);
  assert.deepEqual(M.block(fileOf("block")).size, [12, 4]);
  assert.deepEqual(M.library(fileOf("library")).source, credit);
  assert.ok(!text(fileOf("library")).includes("/opaque/host-only"));
  assert.deepEqual(M.library(M.createLibrary({...M.library(fileOf("library")), name: "Edited"})).source, credit);
  assert.equal(root.models.length, 1);
  assert.ok(root.models[0].path.endsWith(".step.gz"));
  assert.match(root.modelDiagnostics[0].name, /unresolved/);
  assert.ok(!text(board).includes("ISO-10303-21"));
  assert.equal(M.document(board).bodyModels[0].model.sha256, M.document(board).bodyModels[1].model.sha256);
  assert.equal(M.document(board, {modelText: () => "STEP"}).bodyModels[1].stepText, "STEP");

  const png = sheet.get("one").asset;
  const pdf = {sha256: F.sha256(utf8("%PDF clip origin")), mediaType: "application/pdf", byteLength: 16};
  const placed = {kind: "image", id: "clip", asset: png, name: "Clip.png", extent: [1, 1], x: 1, y: 2, w: 3, h: 4,
    clip: {source: pdf, name: "Spec.pdf", page: 2, region: [0, 0, 1000000, 1000000]}};
  const mark = {kind: "imageMarkup", id: "mark", imageId: "clip", at: [500000, 370000], to: [800000, 880000], width: 3000};
  const stroke = {kind: "inkStroke", id: "stroke", points: [[0.5, -0.25, 128], [1.5, 0.75, 220]], width: 0.2};
  const widget = {kind: "textframe", id: "widget", text: "Fallback", x: 1, y: 2, w: 3, h: 4,
    widget: {type: "sample", state: {at: [5000, 6000], width: 8000}, fallback: {type: "image", assetRef: png, alt: "Fallback"}}};
  assert.deepEqual(new Set(M.ownerDependencies(placed).map(member => member.sha256)), new Set([png.sha256, pdf.sha256]));
  assert.deepEqual(M.ownerDependencies(placed, {purpose: "display"}).map(member => member.sha256), [png.sha256]);
  assert.deepEqual(M.ownerDependencies(widget).map(member => member.sha256), [png.sha256]);
  const attached = F.applyDelta(sheet, M.documentEdits(sheet, undefined, {put: [placed, mark, stroke, widget]})).file;
  assert.equal(sheet.get("clip"), undefined);
  assert.deepEqual(attached.get("mark").at, mark.at);
  assert.equal(attached.get("mark").width, mark.width);
  assert.deepEqual(attached.get("stroke").points[0], [500000, -250000, 128]);
  assert.deepEqual(attached.get("widget").widget.state, widget.widget.state);
  const opened = M.document(M.parse(F.serialize(attached)), {nativeAssets: true});
  assert.deepEqual(opened.items.find(item => item.id === "mark"), mark);
  assert.deepEqual(opened.items.find(item => item.id === "stroke"), stroke);
  assert.equal(opened.items.find(item => item.id === "clip").src, undefined);
  assert.deepEqual(M.documentDependencies(attached, {itemIds: ["clip"]}).assets.map(asset => asset.sha256), [png.sha256]);
  assert.ok(M.dependencies(attached).some(ref => ref.sha256 === pdf.sha256));

  // A folder open reads each canonical row once for its editable projection and visible dependencies.
  for (const file of [board, attached, fileOf("drawing"), fileOf("panel")]) {
    let traversals = 0;
    const counted = {...file, projectedRecords() { traversals++; return file.projectedRecords(); }};
    const combined = M.documentWithDependencies(counted, {nativeAssets:true});
    assert.equal(traversals, 1);
    assert.deepEqual(combined.owner, M.document(file, {nativeAssets:true}));
    assert.deepEqual(combined.dependencies, M.documentDependencies(file));
  }
  const native = M.readOptions("pcb", "future-board");
  const future = F.create({kind:"pcb", id:"future-board", formatVersion:"2.2"}, [
    {kind:"futureGeometry", id:"hidden", def:"unknown-part", asset:png},
    {kind:"track", id:"path", order:"A", points:[[1000000,-2000000],[3000000,4000000]],
      extra:JSON.parse('{"__proto__":{"futureField":"retained"},"constructor":"data","nested":{"$literal":{"$number":"2.5"}}}')},
  ], native);
  const combined = M.documentWithDependencies(future);
  assert.deepEqual(combined.dependencies, {libraries:[], assets:[]});
  assert.deepEqual(combined.owner.items.map(item => item.id), ["path"]);
  assert.deepEqual(combined.owner.items[0].points, [[1,-2],[3,4]]);
  assert.ok(!Object.hasOwn(combined.owner.items[0], "order"));
  const {extra} = combined.owner.items[0];
  assert.equal(Object.getPrototypeOf(extra), Object.prototype);
  assert.ok(Object.hasOwn(extra, "__proto__"));
  assert.deepEqual(extra.__proto__, {futureField:"retained"});
  assert.deepEqual(extra.nested, {$number:"2.5"});
  assert.equal(extra.constructor, "data");
  assert.equal(future.get("hidden").asset.sha256, png.sha256);

  let current = board;
  const live = M.document(board);
  for (const movement of [0.127, 0.127]) {
    live.items[0].x += movement;
    const changed = F.applyDelta(current, M.documentEdits(current, live, {put: [live.items[0]]}));
    assert.equal(changed.changedRows, 1);
    assert.equal(changed.splices.length, 1);
    assert.strictEqual(changed.file.get("track"), board.get("track"));
    assert.equal(changed.headerChanged, false);
    current = changed.file;
  }
  const added = F.applyDelta(current, M.documentEdits(current, live, {put: [{kind: "track", id: "t2", points: [[1, 2], [2, 2]], width: 0.15}]}));
  assert.equal(added.changedRows, 1);
  assert.equal(added.splices[0].remove, 0);
  assert.equal(M.document(added.file).items.at(-1).id, "t2");

  const files = new Map(root.files.map(member => [member.path, F.serialize(member.file)]));
  for (const asset of root.assets) files.set(asset.path, asset.bytes);
  // The production compression module verifies its own gzip goldens. Here the injected identity
  // decoder exercises the separate raw identity and graph checks without a host-specific library.
  for (const model of root.models) files.set(model.path, model.raw);
  const read = path => files.get(path);
  const verified = await C.verify(root.manifest, read, {verifyModel: bytes => bytes});
  {
    const gzipFiles = new Map(files);
    for (const model of root.models) gzipFiles.set(model.path, WaffleFormat2Models.encode(model.raw));
    const record = {path:"Print.waffle",bytes:F.serialize(root.manifest)}, boot = () => WaffleFolderProjectEngine.create();
    const readFile = path => gzipFiles.has(path) ? {path,bytes:gzipFiles.get(path)} : undefined;
    const calls = [];
    const readBatch = paths => {
      calls.push(paths);
      return paths.map(readFile);
    };
    const saved = await boot().run({op:"closure",record,full:true,read:readFile,readBatch});
    const oracle = await C.verify(root.manifest, path => gzipFiles.get(path), {verifyModel:WaffleFormat2Models.decode});
    assert.equal(saved.sha256,oracle.sha256);
    assert.deepEqual(saved.members,oracle.members);
    const manifest = M.manifest(root.manifest);
    for (const ref of manifest.members) {
      const bytes = gzipFiles.get(ref.path);
      if (ref.kind === "library") {
        assert.deepEqual(saved.project.library.find(d => d.id === ref.id),M.library(M.parse(bytes)));
      } else if (F.documentSuffix[ref.kind]) {
        assert.deepEqual(saved.project.documents.find(d => d.id === ref.id),M.document(M.parse(bytes),{name:ref.name}));
      }
    }
    assert.ok(calls.some(paths => paths.length>1) && calls.every(paths => paths.length<=8));
    const modelPath = root.models[0].path;
    const archive = () => boot().run({op:"archiveSaved",record,read:readFile,readBatch,strictModels:true});
    const zipped = WaffleProjectArchive.zipDirectory((await archive()).bytes);
    const archived = await WaffleProjectArchive.extract(zipped,(await zipped.projects())[0],WaffleProjectArchive.verifyClosure);
    assert.equal(archived.version,oracle.sha256);
    assert.deepEqual(archived.files.get(modelPath),gzipFiles.get(modelPath));
    const corrupt = gzipFiles.get(modelPath).slice(); corrupt[corrupt.length-8] ^= 1;
    gzipFiles.set(modelPath, corrupt);
    await assert.rejects(boot().run({op:"closure",record,full:true,read:readFile,readBatch}), /CRC32/);
    await assert.rejects(archive(), /CRC32/);
  }
  {
    const sheetPath = M.manifest(root.manifest).members.find(ref => ref.id === "sheet").path;
    const members = new Map(files), bytes = members.get(sheetPath), sheet = M.parse(bytes);
    const longFrame = {...sheet.get("frame"), text:"independent member".repeat(8192)};
    const expanded = F.serialize(F.edit(sheet,{put:[longFrame]}));
    // The digest must use this member's byte range, excluding its backing buffer's guards.
    const guarded = new Uint8Array(expanded.length + 8);
    guarded.fill(127); guarded.set(expanded,4);
    members.set(sheetPath,guarded.subarray(4,-4));
    const read = path => members.get(path), readBatch = paths => paths.map(read);
    const verifyModel = bytes => bytes;
    const expected = await C.verify(root.manifest,read,{readBatch,verifyModel});
    const sha256Mod = globalThis.WaffleSHA256;
    const descriptor = Object.getOwnPropertyDescriptor(globalThis,"crypto");
    if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis,"crypto",{value:{subtle:{}},configurable:true});
    const sha = globalThis.crypto.subtle.digest ? sha256Mod.bytesAsync : async value => F.sha256(value);
    try {
      let calls = 0;
      globalThis.WaffleSHA256 = {...sha256Mod, async bytesAsync(value) {
        calls++; return sha(value);
      }};
      const options = {readBatch,verifyModel,accelerateDigests:true};
      assert.deepEqual(await C.verify(root.manifest,read,options),expected);
      assert.equal(calls,1);
      const verifiedModels = (paths, refs) => paths.map((path,index) => {
        const raw = read(path);
        if (refs[index].kind !== "model") return raw;
        const sha256 = F.sha256(raw);
        return {path,sha256,length:raw.length,model:{sha256,byteLength:raw.length}};
      });
      assert.deepEqual(await C.verify(root.manifest,read,{...options,readBatch:verifiedModels,proveModels:true,
        verifyModel(){throw Error("Native model proof should leave the model payload in the host");}}),expected);
      assert.equal(calls,2);
      globalThis.WaffleSHA256 = {...sha256Mod, async bytesAsync() {
        calls++; throw Error("Web Crypto unavailable");
      }};
      assert.deepEqual(await C.verify(root.manifest,read,options),expected);
      assert.equal(calls,3);
      const controller = new AbortController();
      globalThis.WaffleSHA256 = {...sha256Mod, async bytesAsync(value) {
        controller.abort(Error("Cancelled during digest")); return sha(value);
      }};
      await assert.rejects(C.verify(root.manifest,read,{...options,signal:controller.signal}), /Cancelled during digest/);
    } finally {
      globalThis.WaffleSHA256 = sha256Mod;
      if (descriptor) Object.defineProperty(globalThis,"crypto",descriptor);
      else delete globalThis.crypto;
    }
  }

  // A board revision is its own setting, boardRevision.<id> {format, order, entry, packs}: the entry (root included) and
  // the chunk packs it reads, deterministic gzip assets. The manifest stays 2.0, the packs are optional members of the
  // closure, and the reader gives the packs beside the project, not in it.
  {
    const saved = M.manifest(root.manifest), entry = project.revisions[0];
    const rows = [...root.manifest.records()].filter(row => row.kind === "projectSetting"), settings = rows.map(row => row.key);
    assert.equal(root.manifest.header.formatVersion, "2.0", "revisions leave the manifest at 2.0");
    assert.ok(settings.includes("boardRevision." + entry.id) && !settings.some(key => /^revision(s|Entries|Packs)$/.test(key)), settings.join());
    const value = rows.find(row => row.key === "boardRevision." + entry.id).value;
    assert.deepEqual([value.format, typeof value.order, value.entry.root], ["waffle-revision-2", "string", entry.root]);
    assert.deepEqual(saved.project.revisions, [entry]);
    assert.ok(!("revisionPacks" in saved.project) && !("revisionStore" in saved.project));
    assert.equal(saved.releases.length, 0, "a new save writes no release snapshot");
    const [pack] = saved.revisionPacks, path = M.assetPath(pack);
    assert.deepEqual(saved.revisionPacksOf, {[entry.id]: [pack]});
    assert.equal(pack.mediaType, "application/vnd.waffle.revision-chunks+gzip");
    const member = verified.members.find(member => member.path === path);
    assert.ok(member && !member.unavailable, "the closure holds the pack");
    const bytes = root.assets.find(a => a.path === path).bytes;
    assert.deepEqual([...bytes.subarray(0, 10)], [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 255], "the model codec's deterministic gzip");
    const chunks = M.revisionPackChunks(bytes, pack);
    assert.deepEqual(Object.keys(chunks), Object.keys(project.revisionStore).sort(), "the pack holds every chunk the revision reaches");
    const snap = WaffleRevisions.decode(chunks, entry.root);
    assert.deepEqual(snap.files, WaffleRevisions.decode(project.revisionStore, entry.root).files, "the saved revision reads back as frozen");
    // A snapshot is a project: its files pass the same closure verifier (its assets are the project's, by digest).
    const snapRoot = M.parse(snap.files.get(snap.manifestPath), {kind: "project"});
    const snapVersion = await C.verify(snapRoot, p => snap.files.get(p) ?? read(p), {verifyModel: bytes => bytes});
    assert.ok(snapVersion.members.some(m => m.path.endsWith(".wpcb")) && snapVersion.members.every(m => !m.unavailable));
    // Every asset and model its files name is a member of the project's closure while the revision exists.
    assert.ok(entry.assets.length > 0, "the fixture's revision names assets");
    for (const ref of entry.assets) assert.ok(verified.members.some(m => m.path.endsWith(ref.sha256) || m.path.includes(ref.sha256)), "the closure keeps " + ref.sha256);
    for (const damaged of [bytes.slice(0, -1), Uint8Array.from([...bytes].map((b, i) => i === 40 ? b ^ 1 : b))])
      assert.throws(() => M.revisionPackChunks(damaged, pack), /does not match/);
    // A missing or damaged pack leaves the version as it is and the member marked, never the project refused.
    for (const [why, swap] of [["missing", () => null], ["damaged", raw => Uint8Array.from(raw, (b, i) => i === 40 ? b ^ 1 : b)]]) {
      const changed = await C.verify(root.manifest, p => p === path ? swap(read(p)) : read(p), {verifyModel: bytes => bytes});
      assert.equal(changed.sha256, verified.sha256, why + ": the version is the same");
      assert.equal(changed.members.find(m => m.path === path).unavailable, why);
    }
    const skipped = C.steps(root.manifest, {skipOptional: true});
    let state = skipped.next();
    while (!state.done) {
      assert.notEqual(state.value.ref.path, path, "skipOptional reads no pack");
      const {model} = state.value;
      state = skipped.next(model ? {length: model.length, sha256: F.sha256(model)} : read(state.value.ref.path));
    }
    assert.equal(state.value.sha256, verified.sha256, "the same version without reading the packs");
    // Tolerant reading: a format tag, a status or a pack media type this build does not know, or more revisions than it
    // reads, leave those revisions unavailable with the reason, and every save writes their records back as they are.
    const row = rows.find(row => row.key === "boardRevision." + entry.id);
    for (const [why, value, reason] of [
      ["tag", {...row.value, format: "waffle-revision-9"}, /newer Waffle \(waffle-revision-9\)/],
      ["v1", {...row.value, format: "waffle-revision-1"}, /\(waffle-revision-1\)/],
      ["status", {...row.value, entry: {...row.value.entry, status: "approved"}}, /status approved is from a newer Waffle/],
      ["media", {...row.value, packs: [{...row.value.packs[0], mediaType: "application/vnd.waffle.revision-chunks+zstd"}]}, /newer Waffle reads/],
    ]) {
      const future = F.edit(root.manifest, {put: [{...row, value}]}), got = M.manifest(future);
      assert.equal(got.project.revisions, undefined, why);
      assert.match(got.project.revisionsUnavailable[0].reason, reason, why);
      assert.equal(got.project.revisionsUnavailable[0].letter, entry.letter);
      assert.ok((await C.verify(future, read, {verifyModel: bytes => bytes})).sha256, why + ": the project opens");
      const kept = M.manifestEdits(future, {...got.project, name: got.project.name, notes: "x"});
      assert.ok(!kept.remove.includes(row.id) && !kept.put.some(r => r.id === row.id), why + ": an edit keeps the record as it is");
      assert.throws(() => WaffleRevisions.newFrom({...got.project, revisionStore: {}}, null, {letter: entry.letter, replaceDraft: true}), /already exists/, why + ": its letter stays taken");
    }
    const many = F.edit(root.manifest, {put: Array.from({length: 501}, (_, i) => ({...row, id: "r" + i, key: "boardRevision.x" + i,
      value: {...row.value, order: String(i).padStart(4, "0"), entry: {...row.value.entry, id: "x" + i, letter: "L" + i}}}))});
    const crowd = M.manifest(many).project;
    assert.deepEqual([crowd.revisions.length, crowd.revisionsUnavailable.length], [500, 2], "more than 500: the rest are unavailable");
    // A value that is no record at all (a string, a number, null) is damage, not a newer Waffle's.
    for (const garbage of ["text", 7, null]) {
      const got = M.manifest(F.edit(root.manifest, {put: [{...row, value: garbage}]})).project;
      assert.match(got.revisionsUnavailable[0].reason, /damaged/, JSON.stringify(garbage));
    }
    // The records this build cannot read come from the saved manifest, never from the project: a project that drops,
    // forges or doubles them changes nothing (review 2, P1).
    {
      const future = F.edit(root.manifest, {put: [{...row, value: {...row.value, format: "waffle-revision-9"}}]}), got = M.manifest(future).project;
      for (const unavailable of [[], [{key: "boardRevision.Z", value: {format: "waffle-revision-2", order: "z", entry: {id: "Z", letter: "Z", status: "released", root: "0".repeat(32)}, packs: []}}],
        [...got.revisionsUnavailable, {...got.revisionsUnavailable[0], key: "boardRevision.forged"}]]) {
        const edit = M.manifestEdits(future, {...got, notes: "x", revisionsUnavailable: unavailable});
        assert.ok(!edit.remove.includes(row.id) && !edit.put.some(r => r.key?.startsWith("boardRevision.")), "the saved records stay, and none is added");
      }
    }
    // A revision's bad pack reference harms only that revision: another revision's reference to the same pack stays in
    // the closure (review 2, P2).
    {
      const other = {...row, id: "other-row", key: "boardRevision.other", value: {...row.value, order: "zz", entry: {...row.value.entry, id: "other", letter: "Z"}}};
      const wrong = {...row, value: {...row.value, packs: [{...row.value.packs[0], byteLength: row.value.packs[0].byteLength + 1}]}};
      for (const rows of [[wrong, other], [other, wrong]]) {
        const both = F.edit(root.manifest, {put: rows}), refs = M.dependencies(both);
        assert.ok(refs.some(r => r.path === M.assetPath(row.value.packs[0])), "the shared pack stays a member");
        const checked = await C.verify(both, read, {verifyModel: bytes => bytes});
        assert.ok(!checked.members.find(m => m.path === M.assetPath(row.value.packs[0])).unavailable, "and reads by its digest");
        const got = M.manifest(both);
        assert.throws(() => M.revisionPackChunks(read(M.assetPath(row.value.packs[0])), got.revisionPacksOf[entry.id][0]), /does not match/, "the wrong length is that revision's");
        M.revisionPackChunks(read(M.assetPath(row.value.packs[0])), got.revisionPacksOf.other[0]);
      }
    }
    // Packs: any valid gzip stream reads (another compressor's header fields), and a truncated one is damaged.
    {
      const zlib = require("node:zlib"), bytes = read(M.assetPath(row.value.packs[0]));
      const plain = zlib.gunzipSync(bytes), other = zlib.gzipSync(plain, {level: 1});
      const named = Buffer.concat([other.subarray(0, 3), Buffer.from([8]), other.subarray(4, 10), Buffer.from("name\0"), other.subarray(10)]);
      for (const stream of [other, named])
        assert.deepEqual(M.revisionPackChunks(stream, {sha256: F.sha256(stream), byteLength: stream.length, mediaType: "application/vnd.waffle.revision-chunks+gzip"}),
          M.revisionPackChunks(bytes, row.value.packs[0]));
      const cut = bytes.slice(0, bytes.length - 20);
      assert.throws(() => M.revisionPackChunks(cut, {sha256: F.sha256(cut), byteLength: cut.length, mediaType: "application/vnd.waffle.revision-chunks+gzip"}), /damaged/);
    }
  }
  // A release an older Waffle saved with its own frozen copy reads as its letter only and stays as it is.
  {
    const dir = require("node:path").join(__dirname, "../fixtures/format-2/instrument"), fs = require("node:fs");
    const legacy = M.parse(fs.readFileSync(dir + "/Instrument.waffle")), read = M.manifest(legacy);
    assert.deepEqual(M.releaseDescriptors(read.releases).map(r => r.letter), ["A"]);
    assert.deepEqual([read.project.revisions, read.revisionPacks], [undefined, []]);
    const frozen = M.snapshot(M.parse(fs.readFileSync(dir + "/" + M.assetPath(read.releases[0].snapshot)), {kind: "snapshot"}));
    assert.ok(frozen.members.some(member => member.fileKind === "pcb"));
    const edit = M.manifestEdits(legacy, {...read.project, revision: {...read.project.revision, notes: "edited"}});
    assert.ok(edit.put.every(row => row.kind === "projectSetting") && !edit.remove.length, "an edit keeps the release row as it is");
  }
  const working = root.files.find(member => member.file === board);
  {
    const library = root.files.find(member => member.file.header.kind === "library");
    const schematic = root.files.find(member => member.file === sheet);
    const toEarlierAlias = ({file}) => {
      const alias = [...file.records()].find(row => row.kind === "modelAlias" && row.value.id === "model1");
      assert.ok(WaffleUUID.isV7(alias?.id));
      return F.edit(file, {remove: [alias.id], put: [{...alias, id: alias.value.id}]});
    };
    const earlierBoard = toEarlierAlias(working), earlierLibrary = toEarlierAlias(library);
    files.set(working.path, F.serialize(earlierBoard));
    files.set(library.path, F.serialize(earlierLibrary));
    const earlier = await C.verify(root.manifest, read, {verifyModel: bytes => bytes});
    assert.equal(earlier.members.length, verified.members.length);
    assert.equal(earlier.members.find(member => member.path === working.path).sha256, F.sha256(read(working.path)));
    assert.equal(earlier.members.find(member => member.path === library.path).sha256, F.sha256(read(library.path)));
    assert.equal(M.document(earlierBoard).bodyModels[0].id, "model1");
    assert.deepEqual(M.library(earlierLibrary).footprint.bodyModels[0].model, M.document(earlierBoard).bodyModels[0].model);

    for (const id of ["model1", "p1"]) {
      files.set(schematic.path, F.serialize(F.edit(sheet, {put: [{...sheet.get("label"), id}]})));
      await assert.rejects(C.verify(root.manifest, read, {verifyModel: bytes => bytes}), /Duplicate live object ID/);
    }
    files.set(schematic.path, F.serialize(sheet));
    const duplicateAlias = {...earlierBoard.get("model1"), id: "board/modelAlias/model1"};
    files.set(working.path, F.serialize(F.edit(earlierBoard, {put: [duplicateAlias]})));
    await assert.rejects(C.verify(root.manifest, read, {verifyModel: bytes => bytes}), /Duplicate model alias/);
    files.set(library.path, F.serialize(library.file));
  }
  files.set(working.path, F.serialize(current));
  const moved = await C.verify(root.manifest, read, {verifyModel: bytes => bytes});
  assert.notEqual(moved.sha256, verified.sha256);
  for (const pack of M.manifest(root.manifest).revisionPacks) assert.equal(F.sha256(read(M.assetPath(pack))), pack.sha256, "a working edit leaves the chunk pack as it is");
  const futureRef = {kind: "document", id: "wave", docKind: "waveform", name: "Scope", path: "Scope.wwave"};
  const futureManifest = F.create({...root.manifest.header, formatVersion: "2.1"}, [...root.manifest.records(), futureRef]);
  const opaqueBytes = utf8('{"kind":"waveform","formatVersion":"2.1","id":"wave"}\n{"kind":"trace","id":"future"}\n');
  files.set(futureRef.path, opaqueBytes);
  const futureClosure = await C.verify(futureManifest, read, {verifyModel: bytes => bytes});
  assert.equal(futureClosure.members.find(member => member.path === futureRef.path).sha256, F.sha256(opaqueBytes));
  const missing = M.assetPath(sheet.get("one").asset);
  const input = files.get(missing);
  files.delete(missing);
  await assert.rejects(C.verify(root.manifest, read, {verifyModel: bytes => bytes}), /Missing project member/);
  files.set(missing, input);
  await assert.rejects(C.verify(root.manifest, read, {verifyModel: () => utf8("wrong model")}), /failed verification/);
  const withoutIndex = M.detachImports(F.edit(root.manifest, {put: [{kind: "importIndex", id: "imports",
    path: ".waffle/imports/" + "a".repeat(64) + "/bindings-imports.json"}]}), ["imports"]);
  assert.equal(text(withoutIndex), text(root.manifest));

  const worker = WaffleFormat2Worker.create();
  const load = worker.dispatch({op: "load", key: "board", bytes: F.serialize(board)});
  const delta = worker.dispatch({op: "editDocument", key: "board", cursor: load.cursor,
    put: [{...live.items[0], x: 2}]});
  assert.equal(delta.changedRows, 1);
  assert.equal(worker.dispatch({op: "serialize", key: "board", cursor: load.cursor}).sha256, load.physicalSha256);
  assert.notEqual(worker.dispatch({op: "serialize", key: "board", cursor: delta.cursor}).sha256, load.physicalSha256);
  worker.dispatch({op: "release", key: "board", cursor: load.cursor});
  assert.throws(() => worker.dispatch({op: "serialize", key: "board", cursor: load.cursor}), /expired/);
  {
    for (const name of ["parts", "spatial", "stackup", "impedance", "pcb-pours", "pcb-appearance", "altium-rules",
      "pcb-draw", "component-classes", "design-query-record", "query", "net-intent", "signals", "rules", "viastack",
      "polygon-pour"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
    const P = WafflePolygonPour, R = WafflePCBPours, rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
    const def = {id: WaffleUUID.next(), kind: "component", name: "R", footprint: {name: "R0603", pads: [
      {number: "1", x: -0.75, y: 0, w: 0.8, h: 0.9, shape: "rect", layer: "Top"},
      {number: "2", x: 0.75, y: 0, w: 0.8, h: 0.9, shape: "rect", layer: "Top"},
    ], shapes: []}};
    const proj = Waffle.project("Multi-sheet sheet class", [def]);
    const [power, board] = proj.documents;
    power.name = "Power.SchDoc";
    const logic = Waffle.sheet("schematic", "Logic.SchDoc");
    proj.documents.push(logic);
    const linkPower = WaffleUUID.next(), linkLogic = WaffleUUID.next();
    power.items.push({id: WaffleUUID.next(), kind: "part", def: def.id, ref: "R1", x: 5, y: 5, angle: 0, link: linkPower});
    logic.items.push({id: WaffleUUID.next(), kind: "part", def: def.id, ref: "R2", x: 5, y: 5, angle: 0, link: linkLogic});
    board.outline = rect(0, 0, 40, 30);
    const poly = P.make(rect(1, 1, 39, 29), {id: WaffleUUID.next(), net: "GND", layer: "Top"});
    board.items = [
      {id: WaffleUUID.next(), kind: "part", def: def.id, ref: "R1", link: linkPower, x: 15, y: 15, angle: 0, layer: "Top", pinNets: {1: "VCC", 2: "GND"}},
      {id: WaffleUUID.next(), kind: "part", def: def.id, ref: "R2", link: linkLogic, x: 25, y: 15, angle: 0, layer: "Top", pinNets: {1: "VCC", 2: "GND"}},
      poly,
    ];
    proj.rules = WaffleRules.create();
    proj.rules.list.push({
      id: WaffleUUID.next(), type: "clearance", name: "PowerSheetClearance", comment: "", enabled: true, priority: 1, gap: 0.8,
      scope: WaffleDesignQueryRecord.selector("componentclass", "Power.SchDoc"),
      scope2: WaffleDesignQueryRecord.selector("all")
    });
    WaffleSignals.attach(proj);
    const defs = new Map(proj.library.map(d => [d.id, d]));
    P.apply(board, defs, {project: proj, reuse: false});
    R.storeSignature(board, defs, proj);
    const saved = M.fromEditor(proj);
    const mem = new Map(saved.files.map(f => [f.path, F.serialize(f.file)]));
    const parsedManifest = M.manifest(M.parse(mem.get(saved.manifestPath), {kind: "project"}));
    const reopened = {...parsedManifest.project, documents: [], library: []};
    for (const ref of parsedManifest.members) {
      const parsed = M.parse(mem.get(ref.path), {kind: ref.kind, id: ref.id});
      if (ref.kind === "library") reopened.library.push(M.library(parsed));
      else if (["pcb", "schematic"].includes(ref.kind)) reopened.documents.push(M.document(parsed, {name: ref.name}));
    }
    const rdefs = new Map(reopened.library.map(d => [d.id, d]));
    const rboard = reopened.documents.find(d => d.kind === "pcb");
    WaffleSignals.attach(reopened);
    assert.equal(P.inspectCopper(rboard, rdefs, {project: reopened}).state, "current");
    assert.equal(P.state(rboard, rdefs, {project: reopened}), "source");
    assert.equal(R.matchesSignature(rboard, rdefs, reopened), true);
  }
  {
    // A model named through a variable keeps its whole reference, so KiCad's model folder still finds it
    // after a save or an import. A path on someone's disk, or one that climbs out of the folder, keeps its name.
    const model = (id, file) => ({id, name: id, footprint: {name: id, shapes: [], pads: [], model3d: {file, offset: [0, 0, 0], rotation: [0, 0, 0]}}});
    const kicad = "${KICAD8_3DMODEL_DIR}/Resistor_SMD.3dshapes/R_0603.step";
    const project = Waffle.project("Models", [model("kept", kicad), model("windows", kicad.replace(/\//g, "\\")),
      model("disk", "C:\\Users\\someone\\models\\tray.step"), model("unix", "/home/someone/models/tray.step"),
      model("climb", "${KICAD8_3DMODEL_DIR}/../secret/tray.step"), model("home", "${HOME}/clients/secret/tray.step")]);
    M.quantize(project);
    assert.deepEqual(project.library.map(d => d.footprint.model3d.file), [kicad, kicad, "tray.step", "tray.step", "tray.step", "tray.step"]);
  }
  {
    // quantize() must handle items whose saved order sorts differently from doc.items after a matching prefix.
    const doc = Waffle.sheet("pcb", "Reorder");
    doc.items = [
      {kind: "track", id: "t-a", order: "a", layer: "Top", width: 0.25, points: [[0, 0], [1, 0]]},
      {kind: "track", id: "t-c", order: "c", layer: "Top", width: 0.25, points: [[0, 2], [1, 2]]},
      {kind: "track", id: "t-b", order: "b", layer: "Top", width: 0.25, points: [[0, 1], [1, 1]]},
    ];
    const project = Waffle.project("Reorder");
    project.documents = [doc];
    M.quantize(project);
    assert.deepEqual(project.documents[0].items.map(i => i.id), ["t-a", "t-c", "t-b"]);
    assert.deepEqual(project.documents[0].items.map(i => i.points[0][1]), [0, 2, 1]);
  }
  {
    // quantize() gives what a save and reopen gives: off-grid lengths, clockwise angles, arcs, negative zero, lone
    // surrogates, x- and $literal fields, and library pins and pads (both on- and off-grid).
    const doc = Waffle.sheet("pcb", "Parity");
    doc.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
    doc.items = [
      {kind: "track", id: "t-off", layer: "Top", net: "N1", width: 0.2500004, points: [[1.1111116, -0], [5.5, 2.2222227]]},
      {kind: "track", id: "t-arc", layer: "Top", width: 0.2, points: [[0, 0], [2, 0]], arc: {kind: "arc", c: [1, 0], r: 1.0000004, start: 0, end: 180, ccw: true}},
      {kind: "part", id: "p-1", def: "d-on", ref: "R1", value: "bad\ud800val", x: 10.1234567, y: 8.5, angle: -90, kicadSourceId: "src-1"},
      {kind: "graphic", id: "g-ext", layer: "Silk", width: 0.1, points: [[0, 0], [1, 1]], "x-note": "hi\udc00"},
      {kind: "label", id: "l-lit", layer: "Silk", x: 3, y: 4, text: "ok", extra: {$literal: 7}},
    ];
    const libOn = {id: "d-on", name: "R_0603", symbol: {pins: [{number: "1", x: -2.54, y: 0}], shapes: []},
      footprint: {name: "R_0603", pads: [{number: "1", x: -0.75, y: 0, w: 0.8, h: 0.9, layer: "Top"}], shapes: [{kind: "path", layer: "Silk", width: 0.12, points: [[-1, -1], [1, 1]]}]}};
    const libOff = {id: "d-off", name: "OffGrid", symbol: {pins: [{number: "1", x: 0.1234567, y: 0}], shapes: []},
      footprint: {name: "OffGrid", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, layer: "Top"}], shapes: []}};
    const project = Waffle.project("Parity", [libOn, libOff]);
    project.documents = [doc];
    const repairsBefore = F.textRepairs();
    const exactBlock = M.quantize(project);
    assert.equal(F.textRepairs() - repairsBefore, 2, "both lone surrogates repaired and counted");
    assert.ok(exactBlock && exactBlock.startsWith("x1:"), "exact values block captured off-grid residuals");
    const qdoc = project.documents[0];
    assert.equal(qdoc.items[0].width, 0.25);
    assert.ok(Object.is(qdoc.items[0].points[0][1], 0), "-0 normalized to +0");
    assert.equal(qdoc.items[2].angle, 270, "clockwise angle normalized to [0, 360)");
    assert.equal(qdoc.items[2].value, "bad\ufffdval");
    assert.equal(qdoc.items[2].kicadSourceId, "src-1", "source field preserved");
    assert.equal(qdoc.items[3]["x-note"], "hi\ufffd");
    assert.deepEqual(qdoc.items[4].extra, {$literal: 7});
    assert.ok(project.library[0].symbol.pins[0].nativeId && project.library[0].symbol.pins[0].nativeIdOwner === "d-on");
    assert.ok(project.library[0].footprint.pads[0].nativeId && project.library[0].footprint.pads[0].nativeIdOwner === "d-on");
    assert.ok(project.library[1].symbol.pins[0].nativeId && project.library[1].symbol.pins[0].x === 0.123457);
    // Saving the quantized project must produce zero new residuals.
    const saved = M.fromEditor(project);
    assert.equal(saved.residuals.length, 0, "saving a quantized project drops zero additional precision");
  }
  {
    // Regression checks for retainedValue() and metadataEdits()/sameEncodedMember() edge cases:
    // 1. Primitive-array 3-way merge retains unchanged raw elements (including raw objects with x- keys).
    const base1 = M.createDocument({...Waffle.sheet("pcb", "Merge3"), id: "m3-arr",
      tags: [10, 20], mixed: [{"x-vendor": 1, a: 2}, 20], items: []});
    const ed1 = M.documentEdits(base1, {id: "m3-arr", kind: "pcb", tags: [1, 3], mixed: [10, 30]},
      {settings: true, settingsBefore: {id: "m3-arr", kind: "pcb", tags: [1, 2], mixed: [10, 20]}});
    const after1 = M.document(F.applyDelta(base1, ed1).file);
    assert.deepEqual(after1.tags, [10, 3], "primitive-array 3-way merge retains unchanged raw primitive");
    assert.deepEqual(after1.mixed, [{"x-vendor": 1, a: 2}, 30], "primitive-array 3-way merge retains raw x- object");

    // 2. Non-string $number inside a decoded $literal object preserves x- extension keys and rejects edits to them.
    const base2 = M.createDocument({...Waffle.sheet("pcb", "LitNum"), id: "m3-lit",
      meta: {$number: {a: 1, "x-ext": "keep-me"}}, items: []});
    const doc2 = M.document(base2);
    doc2.meta.$number.a = 2;
    const after2 = F.applyDelta(base2, M.documentEdits(base2, doc2, {settings: true})).file;
    assert.deepEqual(M.document(after2).meta, {$number: {a: 2, "x-ext": "keep-me"}},
      "editing sibling field in decoded $literal $number object preserves x-ext");
    const doc2Bad = M.document(base2);
    doc2Bad.meta.$number["x-ext"] = "changed";
    assert.throws(() => M.documentEdits(base2, doc2Bad, {settings: true}),
      err => err instanceof F.FormatError && err.code === "read-only-format",
      "modifying x-ext inside decoded $literal $number object throws read-only-format");

    // 3. sameEncodedMember() matches V.encode() stackup/layer path context:
    // (a) Nested property shaped like a layer record must encode with path length 1 (non-stackup).
    const base3a = M.createDocument({...Waffle.sheet("pcb", "NestedLayer"), id: "m3-nested",
      bodies3d: [{id: "b1", info: {type: "Signal", thickness: 0.035, dkFreq: 1}}], items: []});
    const doc3a = M.document(base3a);
    doc3a.bodies3d[0].info.dkFreq = "1";
    const ed3a = M.documentEdits(base3a, doc3a, {settings: true});
    assert.equal(ed3a.put.length, 1, "nested layer-shaped property change (1 -> '1') emits an edit row");
    assert.strictEqual(M.document(F.applyDelta(base3a, ed3a).file).bodies3d[0].info.dkFreq, "1");

    // (b) Top-level non-layer subdocument with thickness + bends (isLayerRecord at path length 0)
    // must still encode bendAngle for -180 vs 180 and emit the edit.
    const base3b = M.createDocument({...Waffle.sheet("pcb", "TopLayerLike"), id: "m3-top",
      bodies3d: [{id: "b1", type: "Signal", thickness: 0.035, bends: [{angle: 180}]}], items: []});
    const doc3b = M.document(base3b);
    doc3b.bodies3d[0].bends[0].angle = -180;
    const ed3b = M.documentEdits(base3b, doc3b, {settings: true});
    assert.equal(ed3b.put.length, 1, "top-level thickness subdocument bend 180 -> -180 emits an edit row");
    assert.equal(M.document(F.applyDelta(base3b, ed3b).file).bodies3d[0].bends[0].angle, -180);
  }
  {
    // Phase A regressions:
    // 1. documentEdits with inline 3D bodyModels on a PCB does not throw when state/blobs are threaded.
    const stepText = "ISO-10303-21;\nEND-ISO-10303-21;\n";
    const doc3d = Waffle.sheet("pcb", "Body3D");
    const p3d = Waffle.project("Body3D"); p3d.documents = [doc3d];
    const saved3d = M.fromEditor(p3d);
    const boardFile = saved3d.files.find(f => f.path.endsWith(".wpcb")).file;
    doc3d.bodyModels = [{id: "m1", stepText}];
    const editState = {payloads: new Map(), models: new Map(), residuals: [], modelDiagnostics: []};
    const editRes = M.documentEdits(boardFile, doc3d, {settings: true, state: editState});
    assert.ok(editRes.put.some(r => r.kind === "modelAlias") && editState.models.size === 1, "documentEdits threads state to stage inline 3D bodyModel");
    // 2. revisionFiles with a reused schematic carrying a table matches non-reuse revisionFiles byte-for-byte (including on 2.1 manifests).
    for (const n of ["table-data", "table-format"]) require(require("../support/app-source-paths.cjs").appFile(n + ".js"));
    const T = WaffleTableData;
    const schTbl = Waffle.sheet("schematic", "SheetTable");
    schTbl.items = [{id: "tbl-1", kind: "textframe", x: 0, y: 0, w: 20, h: 10, widget: {type: "table", state: T.create(2, 2)}}];
    const pTbl = Waffle.project("RevTable"); pTbl.documents = [schTbl, Waffle.sheet("pcb", "Main")];
    pTbl.savedQueries = [{id: WaffleUUID.next(), name: "Q", query: WaffleDesignQueryRecord.selector("all"), scope: {}}];
    const baseSave = M.fromEditor(pTbl);
    const schFile = baseSave.files.find(f => f.path.endsWith(".wsch")).file;
    const revFresh = M.revisionFiles(pTbl);
    const revOut = M.revisionFiles(pTbl, {reuse: d => d.id === schTbl.id ? {bytes: F.serialize(schFile), refs: []} : null});
    const revManifest = M.parse(revOut.files[0].bytes, {kind: "project"});
    assert.ok(revManifest.header.requires?.includes(F.tableFeature), "revisionFiles sets tableFeature on reused table schematic");
    assert.deepEqual(revOut.files[0].bytes, revFresh.files[0].bytes, "reused table revisionFiles manifest is byte-identical to fresh revisionFiles");
    // 3. quantize rollback on FALLBACK leaves no partial mutations, no leaked exact residuals, and no double-counted textRepairs.
    const docFb = Waffle.sheet("pcb", "FallbackRollback");
    const badItem = {kind: "track", id: "t-fb", layer: "Top", width: 0.2500004, net: "N\ud800", points: [[1.1111116, 0], [2, 0]], extra: 1n};
    docFb.items = [badItem];
    const pFb = Waffle.project("FallbackRollback"); pFb.documents = [docFb];
    const rep0 = F.textRepairs();
    let threw = false;
    try { M.quantize(pFb); } catch { threw = true; }
    assert.equal(threw, true, "BigInt throws after FALLBACK unwind");
    assert.equal(badItem.width, 0.2500004, "mutated width rolled back on FALLBACK");
    assert.equal(badItem.net, "N\ud800", "repaired lone surrogate rolled back on FALLBACK");
    assert.equal(F.textRepairs(), rep0, "textRepairs not incremented when quantize rolled back");
    // 4. Optional 3D model closure (from revision assets): missing/damaged optional models report unavailable
    //    without crashing under proveModels + accelerateDigests, and conflicting byteLength works when proveModels: false.
    const stepRaw = utf8(stepText), stepGz = WaffleFormat2Models.encode(stepRaw), stepSha = F.sha256(stepRaw);
    const optModelRef = {sha256: stepSha, mediaType: "model/step", byteLength: stepRaw.byteLength};
    const optModelPath = "models/" + stepSha + ".step.gz";
    const pOpt = Waffle.project("OptModel");
    const savedOpt = M.fromEditor(pOpt);
    const revRow = (id, order, letter, root, ref) => ({kind: "projectSetting", id: "setting:boardRevision." + id, key: "boardRevision." + id,
      value: {format: "waffle-revision-2", order, entry: {id, letter, status: "released", root, assets: [ref]}, packs: []}});
    const optManifest = F.edit(savedOpt.manifest, {put: [revRow("rev-opt", "a", "A", "a".repeat(32), optModelRef)]});
    const baseOptFiles = new Map([...savedOpt.files.map(f => [f.path, F.serialize(f.file)]), [optModelPath, stepGz]]);
    const optRead = map => p => map.get(p) ?? null;
    const optBatch = map => (paths, refs) => Promise.all(paths.map(async (p, i) => {
      const b = map.get(p);
      if (!b) return null;
      if (refs[i].kind !== "model") return b;
      try {
        const r = await WaffleFormat2Models.verify(b, {sha256: refs[i].sha256, byteLength: refs[i].byteLength});
        return {path: p, length: b.byteLength, sha256: F.sha256(b), model: {sha256: r.sha256, byteLength: r.length}};
      } catch { return {path: p, length: 0, sha256: "", model: null}; }
    }));
    assert.ok((await C.verify(optManifest, optRead(baseOptFiles), {accelerateDigests: true})).sha256);
    assert.ok((await C.verify(optManifest, optRead(baseOptFiles), {proveModels: true, accelerateDigests: true, readBatch: optBatch(baseOptFiles)})).sha256);
    const missingMap = new Map(baseOptFiles); missingMap.delete(optModelPath);
    const missingProof = await C.verify(optManifest, optRead(missingMap), {proveModels: true, accelerateDigests: true, readBatch: optBatch(missingMap)});
    assert.equal(missingProof.members.find(m => m.path === optModelPath)?.unavailable, "missing", "missing optional model reported unavailable under proveModels+accelerateDigests");
    const corruptMap = new Map(baseOptFiles); corruptMap.set(optModelPath, utf8("corrupt"));
    const corruptProof = await C.verify(optManifest, optRead(corruptMap), {proveModels: true, accelerateDigests: true, readBatch: optBatch(corruptMap)});
    assert.equal(corruptProof.members.find(m => m.path === optModelPath)?.unavailable, "damaged", "corrupt optional model reported unavailable under proveModels+accelerateDigests");
    // Conflicting byteLength across two revisions (ref.byteLength becomes undefined) still verifies with proveModels: false.
    const conflictManifest = F.edit(optManifest, {put: [revRow("rev-opt-2", "b", "B", "b".repeat(32), {...optModelRef, byteLength: stepRaw.byteLength + 7})]});
    const conflictProof = await C.verify(conflictManifest, optRead(baseOptFiles));
    assert.equal(conflictProof.members.find(m => m.path === optModelPath)?.unavailable, undefined, "conflicting optional model byteLength verifies cleanly with proveModels: false");
  }
  console.log("format-2-model: owner, asset, release, closure and worker cursor checks passed");
}
require("../support/async-suite.cjs")(main);
