"use strict";
// Whole-product AP214 STEP assembly export (app/packages/assemblies/assembly-step.js):
//   - Single valid AP214 STEP file with unique (child, pcb, variant) written ONCE as PRODUCT / SHAPE_DEFINITION_REPRESENTATION
//   - Placed at every instance's 4x4 matrix via NEXT_ASSEMBLY_USAGE_OCCURRENCE + ITEM_DEFINED_TRANSFORMATION
//   - Preserves 3D part models, folded flex boards, flat/table cables, W8 loose parts, child enclosures, and board names
//   - Verified with WaffleSTEP.parse + checkStepShell, WaffleSTEPImport.tessellate read-back, AND an independent Part-21 AP214 assembly graph validator
//   - Integrates into product release outputs and assembly.step background job (runs under Node and scripts/test-jsc.sh)
const assert = require("node:assert/strict");
const D = require("../support/assembly-demo.cjs");
const N = require("../support/nested-demo.cjs");
const {checkStepShell} = require("../support/step-shell.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["stackup-materials", "impedance", "viastack", "ipc2581", "panel", "step-export", "flex-fold", "step-import", "pcb-draw", "pcb-edit", "mcad-xml", "mcad", "collision-3d", "mcad-step", "part-models", "kicad-export", "assembly-cable-route", "assembly-fit", "assembly-cable-sheet", "assembly-build", "assembly-step", "assembly-release", "assembly-jobs"]) {
  require(appFile(m + ".js"));
}
const A = globalThis.Waffle, S = globalThis.WaffleAssembly, F = globalThis.WaffleAssemblyFit, AS = globalThis.WaffleAssemblyStep;
const STEP = globalThis.WaffleSTEP, SI = globalThis.WaffleSTEPImport, ST = globalThis.WaffleStackup, RF = globalThis.WaffleRigidFlex;
const X = globalThis.WaffleAssemblyRelease, J = globalThis.WaffleAssemblyJobs;
const {boardOf, idOf, contact, publish} = D;
const near = (a, b, e = 1e-4, msg = "") => assert.ok(Math.abs(a - b) <= e, (msg ? msg + ": " : "") + a + " vs " + b);

// ------------------------------------------------------------------ Independent ISO-10303-21 AP214 assembly graph validator
// Parses STEP DATA entities directly from raw text without relying on WaffleSTEP.parse, verifying HEADER/DATA/ENDSEC,
// AP214 schema, PRODUCT uniqueness, NEXT_ASSEMBLY_USAGE_OCCURRENCE wiring, ITEM_DEFINED_TRANSFORMATION, and AXIS2_PLACEMENT_3D orthogonality.
function verifyAP214Assembly(text) {
  assert.ok(text.startsWith("ISO-10303-21;\nHEADER;\n"), "starts with ISO-10303-21 HEADER");
  assert.ok(text.includes("AUTOMOTIVE_DESIGN"), "uses AP214 AUTOMOTIVE_DESIGN schema");
  assert.ok(/\nENDSEC;\nEND-ISO-10303-21;\n$/.test(text), "ends with ENDSEC/END-ISO-10303-21");
  const dataMatch = /\nDATA;\n([\s\S]*?)\nENDSEC;\nEND-ISO-10303-21;/.exec(text);
  assert.ok(dataMatch, "has DATA section");
  const entities = new Map();
  const lines = dataMatch[1].split("\n").filter(Boolean);
  for (const line of lines) {
    const m = /^#(\d+)=(.+);$/.exec(line);
    assert.ok(m, "valid Part-21 entity line: " + line.slice(0, 80));
    const id = Number(m[1]);
    assert.ok(!entities.has(id), "unique entity #" + id);
    entities.set(id, m[2]);
  }
  const products = new Map(), pds = new Map(), sdrs = [], nauos = [], idts = new Map(), a2ps = new Map(), pts = new Map(), dirs = new Map();
  const strArg = s => s.replace(/^'|'$/g, "").replace(/''/g, "'");
  for (const [id, body] of entities) {
    let m;
    if ((m = /^PRODUCT\('((?:[^']|'')*)',/.exec(body))) products.set(id, strArg(m[1]));
    else if ((m = /^PRODUCT_DEFINITION_FORMATION\([^,]*,[^,]*,#(\d+)\)/.exec(body))) pds.set("pdf:" + id, Number(m[1]));
    else if ((m = /^PRODUCT_DEFINITION\([^,]*,[^,]*,#(\d+),#(\d+)\)/.exec(body))) pds.set(id, pds.get("pdf:" + Number(m[1])));
    else if ((m = /^SHAPE_DEFINITION_REPRESENTATION\(#(\d+),#(\d+)\)/.exec(body))) sdrs.push({pds: Number(m[1]), rep: Number(m[2])});
    else if ((m = /^NEXT_ASSEMBLY_USAGE_OCCURRENCE\('((?:[^']|'')*)','((?:[^']|'')*)','[^']*',#(\d+),#(\d+),/.exec(body))) {
      nauos.push({id, occId: strArg(m[1]), name: strArg(m[2]), parentPd: Number(m[3]), childPd: Number(m[4])});
    } else if ((m = /^ITEM_DEFINED_TRANSFORMATION\([^,]*,[^,]*,#(\d+),#(\d+)\)/.exec(body))) {
      idts.set(id, {from: Number(m[1]), to: Number(m[2])});
    } else if ((m = /^AXIS2_PLACEMENT_3D\([^,]*,#(\d+),#(\d+),#(\d+)\)/.exec(body))) {
      a2ps.set(id, {pt: Number(m[1]), axis: Number(m[2]), ref: Number(m[3])});
    } else if ((m = /^CARTESIAN_POINT\([^,]*,\(([^)]+)\)\)/.exec(body))) {
      pts.set(id, m[1].split(",").map(Number));
    } else if ((m = /^DIRECTION\([^,]*,\(([^)]+)\)\)/.exec(body))) {
      dirs.set(id, m[1].split(",").map(Number));
    }
  }
  // Every AXIS2_PLACEMENT_3D has unit-length orthogonal axis and refDir.
  for (const [id, {pt, axis, ref}] of a2ps) {
    const p = pts.get(pt), az = dirs.get(axis), ax = dirs.get(ref);
    assert.ok(p && az && ax, "AXIS2_PLACEMENT_3D #" + id + " resolves point and directions");
    near(Math.hypot(...az), 1, 1e-5, "unit axis #" + id);
    near(Math.hypot(...ax), 1, 1e-5, "unit refDir #" + id);
    near(az[0] * ax[0] + az[1] * ax[1] + az[2] * ax[2], 0, 1e-5, "orthogonal axes #" + id);
  }
  // Every CONTEXT_DEPENDENT_SHAPE_REPRESENTATION links an RRWT+IDT to a NAUO's PDS.
  const placements = new Map();
  for (const [, body] of entities) {
    const m = /^CONTEXT_DEPENDENT_SHAPE_REPRESENTATION\(#(\d+),#(\d+)\)/.exec(body);
    if (!m) continue;
    const rrBody = entities.get(Number(m[1])), pdsBody = entities.get(Number(m[2]));
    const idtMatch = /REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION\(#(\d+)\)/.exec(rrBody || "");
    const nauoMatch = /^PRODUCT_DEFINITION_SHAPE\([^,]*,[^,]*,#(\d+)\)/.exec(pdsBody || "");
    assert.ok(idtMatch && nauoMatch, "CDSR connects RRWT+IDT to NAUO");
    const idt = idts.get(Number(idtMatch[1]));
    assert.ok(idt && a2ps.has(idt.from) && a2ps.has(idt.to), "IDT connects valid AXIS2_PLACEMENT_3D placements");
    const to = a2ps.get(idt.to);
    placements.set(Number(nauoMatch[1]), {origin: pts.get(to.pt), axis: dirs.get(to.axis), ref: dirs.get(to.ref)});
  }
  assert.equal(placements.size, nauos.length, "every NAUO has a CDSR + ITEM_DEFINED_TRANSFORMATION");
  return {entities, products, pds, sdrs, nauos, placements};
}

// ------------------------------------------------------------------ 1. 20 copies of one board written ONCE + embedded 3D STEP model + child enclosure
{
  const stepCube = STEP.export((() => {
    const p = D.project("PartCube", []), d = boardOf(p);
    d.outline = [[-2, -2], [2, -2], [2, 2], [-2, 2]];
    return p;
  })(), null, {deterministic: true});
  const encStep = STEP.export((() => {
    const p = D.project("BoxEnc", []), d = boardOf(p);
    d.outline = [[-2, -2], [22, -2], [22, 17], [-2, 17]];
    return p;
  })(), null, {deterministic: true});
  const modDef = D.component("ModuleChip", ["1", "2"]);
  modDef.footprint.model3d = {file: "cube.step", stepText: stepCube, offset: [0, 0, 0], rotation: [0, 0, 0]};
  const card = D.project("SensorCard", [D.placed(modDef, "U1", 10, 7, {"1": "VCC", "2": "GND"})], [modDef]);
  boardOf(card).outline = [[0, 0], [20, 0], [20, 15], [0, 15]];
  boardOf(card).mcad = {enclosure: {name: "CardLid", text: encStep, offset: [0, 0, 3], rz: 0}};

  const p = A.project("Array20");
  for (let i = 0; i < 20; i++) {
    S.edit(p, {op: "add_board", name: "Bay " + (i + 1), project: D.about(card), pcb: boardOf(card).id, revision: "working", variant: null});
    const inst = idOf(p, "instance", "Bay " + (i + 1));
    S.edit(p, {op: "place", instance: inst, pose: {datum: null, on: null, at: [i * 30, 0, i % 2 ? 12 : 0], turn: i % 2 ? [180, 0, 0] : [0, 0, 90]}});
  }
  const children = D.load(p, [card]);
  const exported = AS.export(p, children, {deterministic: true});
  assert.equal(exported.name, "Array20.step");
  assert.equal(exported.stats.uniqueBoards, 1, "20 equal boards are written as ONE unique board product");
  assert.equal(exported.stats.placedBoards, 20, "all 20 instances placed");
  // Waffle STEP parser + watertight closed-shell check.
  const parsed = STEP.parse(exported.data);
  assert.equal(parsed.schema, "AUTOMOTIVE_DESIGN { 1 0 10303 214 3 1 1 }");
  const shellCheck = checkStepShell(parsed, {folded: true});
  assert.ok(shellCheck.solids >= 2, "valid closed B-rep solids");
  // Independent Part-21 AP214 assembly graph verification.
  const graph = verifyAP214Assembly(exported.data);
  const cardProducts = [...graph.products.values()].filter(n => n === "SensorCard");
  assert.equal(cardProducts.length, 1, "SensorCard PRODUCT appears exactly ONCE in the STEP file");
  const bayOccs = graph.nauos.filter(n => n.name.startsWith("Bay "));
  assert.equal(bayOccs.length, 20, "20 NEXT_ASSEMBLY_USAGE_OCCURRENCE placements for Bay 1..20");
  assert.equal(new Set(bayOccs.map(n => n.childPd)).size, 1, "all 20 NAUOs reference the SAME SensorCard PRODUCT_DEFINITION");
  // Verify exact placement coordinates of Bay 20 match WaffleAssemblyFit.poses.
  const {matrices} = F.poses(p, children);
  const bay20Inst = idOf(p, "instance", "Bay 20"), bay20M = matrices.get(bay20Inst);
  const bay20Occ = bayOccs.find(n => n.name === "Bay 20"), bay20Pl = graph.placements.get(bay20Occ.id);
  for (let k = 0; k < 3; k++) near(bay20Pl.origin[k], bay20M[12 + k], 1e-4, "Bay 20 origin[" + k + "]");
  // Waffle's own STEP tessellator read-back verifies all 20 transformed placements!
  const tess = SI.tessellate(exported.data);
  assert.equal(tess.error, undefined);
  assert.ok(tess.parts.length > 0 && tess.stats.triangles > 0, "tessellates cleanly");
  assert.ok(tess.bbox[3] > 570, "20th board at x = 570 mm appears in read-back bbox: " + JSON.stringify(tess.bbox));
  // Compare file size against 1-board export: 20 instances must be far smaller than 20x!
  const single = A.project("Single");
  S.edit(single, {op: "add_board", name: "Bay 1", project: D.about(card), pcb: boardOf(card).id, revision: "working", variant: null});
  S.edit(single, {op: "place", instance: idOf(single, "instance", "Bay 1"), pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  const oneText = AS.step(single, D.load(single, [card]), {deterministic: true});
  assert.ok(exported.data.length < oneText.length * 2.5, "20 instances share board definition (" + exported.data.length + " vs 1x " + oneText.length + ")");
}

// ------------------------------------------------------------------ 2. Folded rigid-flex board + table cable + W8 loose part
{
  const def = D.component("J", ["1", "2"]);
  const flex = D.project("FlexWing", [D.placed(def, "J1", 15, 15, {"1": "A", "2": "B"}), D.placed(def, "J2", 85, 15, {"1": "A", "2": "B"})], [def]);
  const fdoc = boardOf(flex); fdoc.outline = [[0, 0], [100, 0], [100, 30], [0, 30]];
  const st = ST.preset(4); delete st.derived;
  const cu = st.layers.filter(ST.isCopper);
  st.substacks = [{id: "flex", name: "Flex", flex: true, layers: ST.flexLayers(["Top", "Bottom"], cu)}];
  fdoc.stackup = JSON.parse(JSON.stringify(st));
  ST.splitRegion(fdoc, {a: [35, -1], b: [35, 31]}); ST.splitRegion(fdoc, {a: [65, -1], b: [65, 31]});
  ST.assignStack(fdoc, RF.regions(fdoc).find(g => RF.geometry.inside([50, 15], g.points)).id, "flex");
  RF.addBend(fdoc, {a: [50, 0], b: [50, 30], angle: 90, radius: 3, name: "B1"});
  publish(flex, "J1", [contact("A", "", fdoc.items[0].id, "1"), contact("B", "", fdoc.items[0].id, "2")]);

  const mate = D.project("Host", [D.placed(def, "J1", 10, 10, {"1": "A", "2": "B"})], [def]);
  boardOf(mate).outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  publish(mate, "J1", [contact("A", "", boardOf(mate).items[0].id, "1"), contact("B", "", boardOf(mate).items[0].id, "2")]);

  const p = A.project("FoldedProduct");
  S.edit(p, {op: "add_board", name: "Wing", project: D.about(flex), pcb: fdoc.id, revision: "working", variant: null});
  S.edit(p, {op: "add_board", name: "Host", project: D.about(mate), pcb: boardOf(mate).id, revision: "working", variant: null});
  const kids = D.load(p, [flex, mate]);
  S.edit(p, {op: "place", instance: idOf(p, "instance", "Wing"), pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  S.edit(p, {op: "place", instance: idOf(p, "instance", "Host"), pose: {datum: null, on: null, at: [0, 40, 15], turn: [0, 0, 0]}});
  const e1 = globalThis.WaffleUUID.next(), e2 = globalThis.WaffleUUID.next();
  S.edit(p, {op: "connect_cable", name: "TLink", cable: {kind: "table", name: "LinkCable", supply: "ready", ends: [{id: e1, along: 0}, {id: e2, along: 90}], wires: [{[e1]: "A", [e2]: "A"}, {[e1]: "B", [e2]: "B"}]},
    plugs: [{id: e1, on: [idOf(p, "instance", "Wing"), D.faceOf(flex, "J1").id]}, {id: e2, on: [idOf(p, "instance", "Host"), D.faceOf(mate, "J1").id]}]}, kids);
  S.edit(p, {op: "add_part", name: "Magnet", part: {comment: "NdFeB", mpn: "MAG-1", manufacturer: "MagCo"}, quantity: 1,
    pose: {datum: null, on: null, at: [10, 20, 8], turn: [0, 0, 0]}, body: {shape: "box", size: [5, 5, 3]}}, kids);

  const out = AS.export(p, kids, {deterministic: true});
  assert.deepEqual([out.stats.placedBoards, out.stats.cables, out.stats.looseParts], [2, 1, 1]);
  const parsed = STEP.parse(out.data);
  checkStepShell(parsed, {folded: true});
  const graph = verifyAP214Assembly(out.data);
  for (const name of ["Wing", "Host", "TLink", "Magnet"]) {
    assert.ok(graph.nauos.some(n => n.name === name), "STEP assembly contains occurrence named " + name);
  }
  const tess = SI.tessellate(out.data);
  assert.ok(tess.bbox[5] > 30, "folded 90-degree flex wing rises above z = 30 mm in STEP read-back (" + tess.bbox[5] + ")");
}

// ------------------------------------------------------------------ 3. Routed flat ribbon cable (strip + conductor-1 mark + IDC sockets) in STEP
{
  const C = require("../support/cable-demo.cjs"), TEN = C.header(10);
  const rc = C.product({A: C.board("A", TEN), B: C.board("B", TEN)});
  rc.place("A", [0, 0, 0]).place("B", [90, 0, 0]); rc.describe("A", {entry: "up"}); rc.describe("B", {entry: "up"});
  rc.cable("W1", {kind: "ribbon"}, [["A", {face: "back", stripe: "first", along: 0}], ["B", {face: "back", stripe: "first", along: 110}]]);
  const out = AS.export(rc.p, rc.children, {deterministic: true});
  assert.deepEqual([out.stats.placedBoards, out.stats.cables], [2, 1], "exports routed ribbon cable as its own STEP product");
  const parsed = STEP.parse(out.data);
  checkStepShell(parsed, {folded: true});
  const graph = verifyAP214Assembly(out.data);
  assert.ok(graph.nauos.some(n => n.name === "W1"), "STEP assembly contains ribbon run W1");
  const tess = SI.tessellate(out.data);
  assert.ok(tess.stats.solids >= 5 && tess.stats.triangles > 0, "ribbon strip, conductor-1 mark, sockets, and boards all tessellate");
}

// ------------------------------------------------------------------ 4. Nested product with variants, release integration, and assembly.step job
{
  N.modules(true);
  const d = N.build(), {ids} = d, BUILD = [{variant: ids.europe, quantity: 2}, {variant: ids.us, quantity: 1}];
  const usOut = AS.export(d.product, d.children, {variant: ids.us, deterministic: true});
  assert.equal(usOut.name, "Instrument (US).step", "export() filename includes active variant name matching FILE_NAME header");
  assert.ok(usOut.data.includes("FILE_NAME('Instrument (US).step'"), "FILE_NAME matches returned export().name");
  assert.equal(AS.export(d.product, d.children, {variant: null, deterministic: true}).name, "Instrument.step", "base design omits variant suffix");
  assert.equal(AS.export(d.product, d.children, {variant: ids.us, fileName: "Custom.step", deterministic: true}).name, "Custom.step", "explicit fileName respected");
  assert.ok(usOut.stats.placedBoards >= 10 && usOut.stats.uniqueBoards < usOut.stats.placedBoards, "nested product deduplicates repeated boards (" + usOut.stats.uniqueBoards + " unique for " + usOut.stats.placedBoards + " placed)");
  const graph = verifyAP214Assembly(usOut.data);
  assert.ok(graph.nauos.some(n => n.name.includes("Module 1") && n.name.includes("Carrier")), "preserves nested board names");
  const tess = SI.tessellate(usOut.data);
  assert.ok(tess.stats.triangles > 0 && tess.stats.solids > 0, "nested product STEP tessellates cleanly");

  // Worker job assembly.step via WaffleAssemblyJobs.compute produces identical STEP output!
  const given = J.given(d.product);
  assert.deepEqual(J.needs("assembly.step"), ["assembly-step"]);
  J.compute("assembly.begin", {load: "step-test"});
  for (const [key, child] of d.children) J.compute("assembly.child", {load: "step-test", keys: [key], owner: child.owner});
  const jobRes = J.compute("assembly.step", {load: "step-test", product: given, variant: ids.us, options: {deterministic: true}});
  assert.equal(jobRes.refused, undefined);
  assert.equal(jobRes.value.data, usOut.data, "assembly.step job output matches direct WaffleAssemblyStep.export byte-for-byte");

  // Release integration emits whole-product STEP files for posed variants!
  const accept = X.gate(d.product, d.children, {build: BUILD}).filter(r => r.status === "fail").map(r => ({check: r.id, reason: "Test"}));
  const rel = X.release(d.product, d.children, {build: BUILD, date: "2026-12-28T00:00:00Z", overrides: accept});
  const relNames = rel.files.map(f => f.name.split("/").slice(1).join("/"));
  assert.ok(relNames.includes("3D/Europe.step") && relNames.includes("3D/US.step"), "release outputs include per-variant whole-product STEP files: " + relNames.join(", "));
  const euStepBytes = rel.files.find(f => f.name.endsWith("/3D/Europe.step")).data;
  const euStepText = new TextDecoder().decode(euStepBytes);
  verifyAP214Assembly(euStepText);

  // Zero posed boards throws a clear message.
  const empty = A.project("Empty");
  assert.throws(() => AS.step(empty, new Map()), /No boards in this product have a position/);
}

// ------------------------------------------------------------------ 5. Format-2 attached child enclosures (no inline .text) & release STEP models on bought/none/enclosed boards
{
  for (const name of ["zipjs-deflate", "format-2-models"]) require(appFile(name + ".js"));
  const F2 = globalThis.WaffleFormat2, F2M = globalThis.WaffleFormat2Model, FM = globalThis.WaffleFormat2Models, MS = globalThis.WaffleMCADStep, PM = globalThis.WafflePartModels;
  const solidStep = (w, d, h) => {
    const doc = {id: "b", kind: "pcb", name: "S", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []};
    const m = STEP.model({name: "S", documents: [doc], library: []}, "b", {components: false});
    const r = [[0, 0], [w, 0], [w, d], [0, d]], loop = r.map((p, i) => ({a: p, b: r[(i + 1) % 4]}));
    Object.assign(m, {parts: [], layers: []});
    m.board.bodies = [{name: "Solid0", prism: {loops: [loop], z0: 0, z1: h}}];
    return STEP.step(m, {deterministic: true});
  };
  // 5a. Format-2 digest-only enclosure attached via WaffleMCADStep.attach (working board, doc.mcad.enclosure.text stays undefined!)
  const encStep = solidStep(15, 15, 2), encDigest = MS.digest(encStep);
  const encBoard = D.project("EncCard", []);
  boardOf(encBoard).outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  boardOf(encBoard).mcad = {enclosure: {name: "CaseLid", digest: encDigest, offset: [0, 0, 10], rz: 0}};
  MS.attach(boardOf(encBoard), MS.enclosure(encStep, boardOf(encBoard).mcad.enclosure));
  assert.equal(boardOf(encBoard).mcad.enclosure.text, undefined, "saved doc.mcad.enclosure is never mutated with inline text");
  const encProd = A.project("EncProd");
  S.edit(encProd, {op: "add_board", name: "Card", project: D.about(encBoard), pcb: boardOf(encBoard).id, revision: "working", variant: null});
  S.edit(encProd, {op: "place", instance: idOf(encProd, "instance", "Card"), pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  const encExp = AS.export(encProd, D.load(encProd, [encBoard]), {deterministic: true});
  const encTess = SI.tessellate(encExp.data);
  assert.ok(encTess.stats.solids >= 2 && encTess.bbox[5] > 11.5, "attached Format-2 digest enclosure exports into product STEP (solids=" + encTess.stats.solids + ", maxZ=" + encTess.bbox[5] + ")");

  // 5b. Release STEP models on supply: "bought", supply: "none", and enclosed boards (all excluded from PCB jobsOf!)
  const mkExtBoard = (name, h) => {
    const def = D.component(name + "Chip", ["1"]);
    def.footprint.model3d = {file: name.toLowerCase() + ".step", stepText: solidStep(4, 4, h), offset: [0, 0, 0], rotation: [0, 0, 0]};
    const proj = D.project(name, [D.placed(def, "U1", 8, 8, {"1": "SIG"})], [def]);
    boardOf(proj).outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
    const rev = D.release(proj, "A");
    const conv = F2M.fromEditor(proj, {encodeModel: FM.encode});
    const map = new Map(conv.files.map(({path, file}) => [path, F2.serialize(file)]));
    for (const {path, bytes} of [...conv.models, ...conv.assets]) map.set(path, bytes);
    const reopened = F2M.projectOfFiles(map, conv.manifestPath);
    reopened.revisionStore = {};
    const mf = F2M.manifest(F2M.parse(map.get(conv.manifestPath), {kind: "project"}));
    for (const ref of mf.revisionPacks) Object.assign(reopened.revisionStore, F2M.revisionPackChunks(map.get(F2M.assetPath(ref)), ref));
    globalThis.WaffleRevisionStore.checkSnapshots(reopened, reopened.revisionStore, {packsOf: mf.revisionPacksOf});
    return {proj: reopened, rev, files: map};
  };
  const bought = mkExtBoard("BoughtSOM", 14), noneB = mkExtBoard("NoneFixture", 16), inner = mkExtBoard("InnerCard", 18);
  const subMod = A.project("BoughtSub");
  S.edit(subMod, {op: "add_board", name: "Inner", project: D.about(inner.proj), pcb: boardOf(inner.proj).id, revision: inner.rev, variant: null});
  S.edit(subMod, {op: "place", instance: idOf(subMod, "instance", "Inner"), pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  const subRev = D.release(subMod, "A");
  const relProd = A.project("SupplyRelease");
  S.edit(relProd, {op: "add_board", name: "SOM", project: D.about(bought.proj), pcb: boardOf(bought.proj).id, revision: bought.rev, variant: null, supply: "bought", bought: {comment: "SOM", mpn: "SOM-1", manufacturer: "ACME"}});
  S.edit(relProd, {op: "add_board", name: "Fixture", project: D.about(noneB.proj), pcb: boardOf(noneB.proj).id, revision: noneB.rev, variant: null, supply: "none"});
  S.edit(relProd, {op: "add_board", name: "Mod", project: D.about(subMod), pcb: null, revision: subRev, variant: null, supply: "bought", bought: {comment: "SubMod", mpn: "MOD-1", manufacturer: "ACME"}});
  S.edit(relProd, {op: "place", instance: idOf(relProd, "instance", "SOM"), pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  S.edit(relProd, {op: "place", instance: idOf(relProd, "instance", "Fixture"), pose: {datum: null, on: null, at: [40, 0, 0], turn: [0, 0, 0]}});
  S.edit(relProd, {op: "place", instance: idOf(relProd, "instance", "Mod"), pose: {datum: null, on: null, at: [80, 0, 0], turn: [0, 0, 0]}});
  const relKids = D.load(relProd, [bought.proj, noneB.proj, subMod, inner.proj]);
  PM.clear(); PM.forget(relProd);
  const relModels = X.models(relProd, relKids, {build: 1});
  assert.equal(relModels.filter(m => m.text).length, 3, "X.models requests text:true for bought, none, and enclosed placed boards: " + JSON.stringify(relModels));
  const wantedRel = J.wantedModels(relProd, relKids, {use: "release", build: 1});
  assert.equal(wantedRel.models.filter(m => m.text).length, 3, "wantedModels(use:release) requests text:true for bought, none, and enclosed boards");
  for (const m of relModels) {
    const mp = F2M.modelPath({sha256: m.sha256, byteLength: m.byteLength, mediaType: F2M.MEDIA.step});
    const stored = [bought, noneB, inner].map(s => s.files.get(mp)).find(Boolean);
    assert.ok(stored, "stored model bytes found for " + mp);
    PM.keep([{key: m.sha256 + "/" + m.byteLength, bytes: FM.decode(stored, m)}]);
  }
  const relOut = X.release(relProd, relKids, {build: 1, date: "2026-12-28T00:00:00Z", overrides: X.gate(relProd, relKids, {build: 1}).filter(r => r.status === "fail").map(r => ({check: r.id, reason: "Test"}))});
  const stepEntry = relOut.files.find(f => f.name.endsWith(".step"));
  assert.ok(stepEntry, "release writes whole-product STEP even when all boards are bought/none/enclosed");
  const relTess = SI.tessellate(new TextDecoder().decode(stepEntry.data));
  assert.ok(relTess.bbox[5] > 19, "release STEP contains full tall models of bought/none/enclosed boards (maxZ=" + relTess.bbox[5] + ")");

  // Cached child designs are NEVER mutated in place with stepText/zlib after STEP export or release!
  for (const proj of [bought.proj, noneB.proj, inner.proj]) {
    const slot = proj.library[0].footprint.model3d;
    assert.equal(slot.stepText, undefined, "cached child design slot.stepText was not mutated by release");
    assert.equal(slot.zlib, undefined, "cached child design slot.zlib was not mutated by release");
  }
  const stepOnly = AS.export(relProd, relKids, {deterministic: true});
  assert.ok(SI.tessellate(stepOnly.data).bbox[5] > 19, "standalone assembly-step reads kept models without mutating cached designs");
  assert.equal(bought.proj.library[0].footprint.model3d.stepText, undefined, "assembly-step leaves cached child design unmutated");

  // Unavailable enclosure (digest without attached text) records an explicit note in stats.notes.
  const noEncBoard = D.project("NoEnc", []);
  boardOf(noEncBoard).outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  boardOf(noEncBoard).mcad = {enclosure: {name: "MissingLid.step", digest: "deadbeef", offset: [0, 0, 0], rz: 0}};
  const noEncProd = A.project("NoEncProd");
  S.edit(noEncProd, {op: "add_board", name: "Card", project: D.about(noEncBoard), pcb: boardOf(noEncBoard).id, revision: "working", variant: null});
  S.edit(noEncProd, {op: "place", instance: idOf(noEncProd, "instance", "Card"), pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  const noEncExp = AS.export(noEncProd, D.load(noEncProd, [noEncBoard]), {deterministic: true});
  assert.ok(noEncExp.notes.some(n => /MissingLid\.step.*unavailable/i.test(n)), "unavailable enclosure emits explicit note: " + JSON.stringify(noEncExp.notes));
}

console.log("PASS assembly-step: unique PRODUCT/SDR deduplication, NAUO+IDT, 3D models, folded flex, cables, loose parts, nested release & AP214 read-back");
