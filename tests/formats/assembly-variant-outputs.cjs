"use strict";

const assert = require("node:assert/strict");
function load(name) { require(require("../support/app-source-paths.cjs").appFile(name + ".js")); }
for (const name of ["model", "net-ties", "parts", "component-families", "pcb-appearance", "pcb-pours", "board-shape",
  "stackup", "variants", "step-export", "mcad", "drawing-views"]) load(name);

const A = Waffle, V = WaffleVariants;
const date = new Date("2026-01-02T12:00:00Z");
const standard = A.clone(WaffleParts.example().library.find(def => def.id === "std-r"));
Object.assign(standard, {description: "Standard 0603", parameters: {MPN: "BASE-0603"}, footprintName: "R_0603"});
standard.footprint.name = "R_0603";
const precision = {...A.clone(standard), id: "precision", description: "Precision 0603", parameters: {MPN: "PRECISION-0603"}};
const larger = {...A.clone(standard), id: "larger", description: "Standard 0805", parameters: {MPN: "BASE-0805"}, footprintName: "R_0805"};
larger.footprint.name = "R_0805";
larger.footprint.pads.forEach(pad => { pad.x *= 1.5; });
const project = A.project("Assembly audit", [standard, precision, larger]);
const [sheet, board] = project.documents;
board.outline = [[0, 0], [25, 0], [25, 12], [0, 12]];
for (const [n, def] of [[1, standard], [2, larger], [3, standard]]) {
  const ref = "R" + n, item = A.instantiate(project, def, [n * 5, 5], 0, {ref, link: "link-" + ref});
  sheet.items.push({...item, ...(n === 3 && {parameters: {Assembly: "Do not fit"}})});
  board.items.push({...item, id: A.id(), layer: "Top"});
}
project.componentFamilies = [{id: "resistors", name: "Resistors", members: [
  {defId: standard.id, part: "Standard resistor"}, {defId: larger.id, part: "Standard resistor"}, {defId: precision.id, part: "Precision resistor"}
]}];
project.variants = [{id: "full", name: "Full", parts: {}}, {id: "lean", name: "Lean", parts: {}}];
V.setParts(project, "full", ["link-R1"], {alternate: {def: precision.id, value: "10k 0.1%"}});
V.setParts(project, "full", ["link-R3"], {fitted: true});
V.setParts(project, "lean", ["link-R1"], {alternate: {def: larger.id}});
V.setParts(project, "lean", ["link-R2"], {fitted: false});

// R3 inherits the schematic Assembly marker even before the BOM package loads.
function checkPopulation() {
  assert.equal(V.resolve(project)["link-R3"].fitted, false);
  assert.equal(WaffleSTEP.model(project, board.id, {}).parts.some(p => p.ref === "R3"), false);
  assert.equal(V.notFittedBoxes(project, board, undefined, i => i.ref === "R3").length, 1);
}
assert.equal(globalThis.WaffleBOM, undefined);
checkPopulation();
for (const name of ["bom", "kicad-export", "fab-outputs", "output-jobs", "release"]) load(name);
const B = WaffleBOM, F = WaffleFabOutputs, J = WaffleOutputJobs;
checkPopulation();

V.setActive(project, "full");
A.validate(project);
const original = JSON.stringify(project);
for (const source of [project, V.forOutput(project)]) {
  const ctx = {project: source, doc: board, drawing: {sheets: [{id: "sheet"}]}};
  assert.equal(WaffleDrawingViews.titleFields(ctx, 0).variant, "Full");
  assert.equal(B.report(source).variant, "Full");
}

function fabrication(p, variant) {
  const b = p.documents.find(d => d.kind === "pcb");
  const model = F.analyse(p, b.id, {variant}), o = F.settle({date});
  const csv = F.pickPlace(model, o).content;
  return {csv, dnp: [...model.dnp].map(item => item.ref), svg: F.assembly(model, "Top", o).content};
}
function output(variant, source = "pcb") {
  return {name: "Assembly run", folder: "out", outputs: [
    {kind: "bom", id: "bom", options: {variant, source, style: "pcbway"}},
    {kind: "pnp", id: "pnp", options: {variant}},
    {kind: "assembly", id: "assembly", options: {variant, bottom: false}}
  ]};
}
function text(data) { return typeof data === "string" ? data : new TextDecoder().decode(data); }
function selection(p, variant, source = "pcb") {
  return B.collect(p, {source, variant}).parts.find(e => e.ref === "R1");
}

// Fitted identity supplies the description and order code. The installed land is its own definition.
for (const [variant, fitted, comment] of [["full", precision, "10k 0.1%"], ["lean", larger, larger.value]]) {
  const onBoard = selection(project, variant), onSheet = selection(project, variant, "schematic");
  assert.equal(onBoard.def.id, standard.id);
  assert.equal(onBoard.footprint, "R_0603");
  assert.equal(onBoard.description, fitted.description);
  assert.equal(onBoard.mpn, fitted.parameters.MPN);
  assert.equal(onSheet.description, fitted.description);
  assert.ok(fabrication(project, variant).csv.includes('"R1","' + comment + '","TopLayer","R_0603","5.0000","7.0000","0","' + fitted.description + '"'));
}
const base = fabrication(project, null), full = fabrication(project, "full"), lean = fabrication(project, "lean");
assert.deepEqual(base.dnp, ["R3"]);
assert.deepEqual(full.dnp, []);
assert.deepEqual(lean.dnp, ["R2", "R3"]);
assert.equal((lean.svg.match(/stroke="#d0281e"/g) || []).length, 4);
assert.equal(selection(project, null).description, standard.description);

// A schematic-only flag or comment applies to the footprint unless the variant explicitly fits it.
for (const marker of [{dnp: true}, {value: "10k (DNP)"}]) {
  const linked = A.clone(project);
  const r3 = linked.documents[0].items.find(i => i.ref === "R3");
  delete r3.parameters;
  Object.assign(r3, marker);
  const omitted = fabrication(linked, null), fitted = fabrication(linked, "full");
  assert.deepEqual(omitted.dnp, ["R3"]);
  assert.doesNotMatch(omitted.csv, /"R3"/);
  assert.deepEqual(fitted.dnp, []);
  assert.match(fitted.csv, /"R3"/);
}

// Parameter edits affect the live assembly and the already-applied output equally.
for (const [baseDnp, params, explicit, fitted] of [
  [false, {DNP: "yes"}, undefined, false],
  [true, {DNP: null}, undefined, true],
  [false, {DNP: "yes"}, true, true],
  [true, {DNP: null}, false, false]
]) {
  const p = A.clone(project);
  if (baseDnp) p.library.find(d => d.id === larger.id).parameters.DNP = "yes";
  V.setParts(p, "full", ["link-R2"], {params, ...(explicit === undefined ? {} : {fitted: explicit})});
  for (const source of [p, V.forOutput(p)]) {
    const pcb = source.documents[1], hasR2 = parts => parts.some(i => i.ref === "R2");
    assert.equal(V.resolve(source)["link-R2"].fitted, fitted);
    assert.equal(hasR2(WaffleSTEP.model(source, pcb.id, {}).parts), fitted);
    assert.equal(hasR2(WaffleMCAD.snapshot(source, pcb).parts), fitted);
    assert.equal(hasR2(B.collect(source, {source: "pcb"}).parts), fitted);
    assert.equal(fabrication(source).csv.includes('"R2"'), fitted);
  }
}

// A PCB row edits all gates of the linked component, including a secondary DNP gate.
for (const ref of ["R2", "R?"]) {
  const p = A.clone(project), [sheet, board] = p.documents;
  V.setActive(p, null);
  sheet.items[1].ref = board.items[1].ref = ref;
  sheet.items.push({...sheet.items[1], id: A.id(), dnp: true});
  A.validate(p);
  const row = B.collect(p, {source: "pcb"}).dnp.find(i => i.ref === ref);
  B.applyChanges(p, B.planEdit([row], "dnp", ""));
  assert.ok(B.collect(p, {source: "pcb"}).parts.some(i => i.ref === ref));
}

// Reference fallback belongs to the board's own schematic subtree, including repeated sheets.
{
  for (const name of ["sch-objects", "hierarchy", "multichannel"]) load(name);
  const p = A.clone(project), [child, pcb] = p.documents;
  V.setActive(p, null);
  const check = (target, ref, fitted) => {
    A.validate(p);
    const run = J.run(p, {...output(null), board:target.id}, {date});
    assert.equal(run.report.ok, true);
    for (const id of ["bom", "pnp"]) {
      const name = run.report.outputs.find(row => row.id === id).files[0].name;
      const csv = text(run.files.find(file => file.name === run.report.folder + "/" + name).data);
      assert.equal(csv.includes(ref), fitted, target.name + " " + id + " " + ref);
    }
  };
  const r3 = pcb.items[2];
  delete r3.link;
  check(pcb, "R3", false);
  const top = A.sheet("schematic", "Top"), other = A.sheet("pcb", "Other"), local = A.sheet("schematic", "Local");
  top.items.push(WaffleSchObjects.make("sheetsymbol", [0, 0], {name:"Repeat(CH,1,2)", sheet:child.id}));
  p.documents.push(top, other, local);
  pcb.sync = {scope:[top.id]};
  other.sync = {scope:[local.id]};
  other.outline = A.clone(pcb.outline);
  r3.ref = "R3_CH2";
  other.items.push({...r3, id:A.id(), link:"other-R3"});
  check(pcb, r3.ref, false);
  check(other, r3.ref, true);
  assert.ok(WaffleSTEP.model(p, other.id, {}).parts.some(part => part.ref === r3.ref));
  const match = {...child.items[2], id:A.id(), ref:r3.ref, link:"local-R3", parameters:{}, value:"47k"};
  local.items.push(match);
  for (const source of ["pcb", "schematic"]) {
    const collected = B.collect(p, {source, pair:other.id});
    assert.deepEqual(collected.mismatches.map(m => [m.kind, m.schematicId]), [["comment", match.id]]);
    if (source === "pcb") assert.equal(collected.parts[0].mate.id, match.id);
    else assert.ok(collected.parts.some(e => e.ref === "R1_CH1"), "schematic reports retain other sheets");
  }
  delete other.sync;
  check(other, r3.ref, true);
}

// An unlinked ID equal to a link on another board is not a mate, even in a panel.
{
  const p = A.clone(project), pcb = p.documents[1], other = A.sheet("pcb", "Other");
  const unrelated = {...pcb.items[0], ref: "R4", id: "link-R1", dnp: true};
  delete unrelated.link;
  other.items.push(unrelated);
  other.outline = A.clone(pcb.outline);
  p.documents.push(other);
  V.setActive(p, null);
  A.validate(p);
  assert.ok(selection(p, null));
  assert.equal(B.collect(p, {source: "pcb", board: other.id}).dnp[0].ref, "R4");
  assert.match(fabrication(p, null).csv, /"R1"/);
  for (const b of [pcb, other]) {
    assert.equal(WaffleSTEP.model(p, b.id, {}).parts.length, b === pcb ? 2 : 0);
    assert.equal(WaffleMCAD.snapshot(p, b).parts.length, b === pcb ? 2 : 0);
  }
  const before = JSON.stringify(p);
  assert.throws(() => V.setParts(p, null, ["link-R2", "link-R1"], {fitted: false}), /both a component link/);
  assert.throws(() => V.setParts(p, "full", ["link-R1"], {fitted: true}), /both a component link/);
  assert.throws(() => V.forOutput(p, "full"), /both a component link/);
  load("panel");
  const panel = WafflePanel.create(p, {board: other.id}), flat = WafflePanel.stepInput(p, panel);
  assert.equal(WaffleSTEP.model(flat.project, flat.doc, {}).parts.length, 0);
  for (const item of flat.doc.items.filter(i => i.kind === "part")) {
    assert.equal(V.keyOf(item), unrelated.id);
    assert.equal(JSON.parse(JSON.stringify(item)).link, undefined);
  }
  assert.equal(JSON.stringify(p), before);
}

// Parts not in the BOM are left out of pick and place, but stay drawn and uncrossed: the DNP set is unchanged.
{
  const withTestPads = A.clone(project), pcb = withTestPads.documents.find(d => d.kind === "pcb");
  for (const [n, parameters] of [[4, {"Exclude from BOM": "Yes"}], [5, {"Exclude from BOM": "Yes", DNP: "Yes"}]])
    pcb.items.push({...A.instantiate(withTestPads, standard, [n * 5, 5], 0, {ref: "TP" + n}), id: A.id(), layer: "Top", parameters});
  const out = fabrication(withTestPads, "lean");
  assert.deepEqual(out.dnp, lean.dnp);
  assert.equal((out.svg.match(/stroke="#d0281e"/g) || []).length, 4);
  assert.ok(/>TP4</.test(out.svg) && />TP5</.test(out.svg), "not-in-BOM parts are drawn");
  assert.ok(!/"TP[45]"/.test(out.csv), "not-in-BOM parts are not placed");
}

{
  const boardOnly = A.clone(project);
  boardOnly.documents = boardOnly.documents.filter(doc => doc.kind === "pcb");
  V.setParts(boardOnly, "full", ["link-R1"], {params: {Description: "Assembly-specific description"}});
  assert.equal(selection(boardOnly, "full").description, "Assembly-specific description");
  assert.ok(fabrication(boardOnly, "full").csv.includes('"Assembly-specific description"'));
}

// A board BOM and fabrication model share the PCB collection only inside the same job context.
{
  const collect = B.collect, calls = [];
  B.collect = (p, o) => { calls.push(o.source); return collect(p, o); };
  try {
    const first = J.run(project, output("lean"), {date});
    assert.equal(first.report.ok, true);
    assert.deepEqual(calls, ["pcb"]);
    calls.length = 0;
    J.run(project, {...output("lean"), outputs: output("lean").outputs.reverse()}, {date});
    assert.deepEqual(calls, ["pcb"]);
    calls.length = 0;
    J.run(project, output("lean", "schematic"), {date});
    assert.deepEqual(calls, ["schematic", "pcb"]);
    calls.length = 0;
    const separate = output("lean");
    separate.outputs[1].options.variant = "full";
    separate.outputs[2].options.variant = "full";
    const mixed = J.run(project, separate, {date});
    assert.deepEqual(calls, ["pcb", "pcb"]);
    const pnp = mixed.report.outputs.find(row => row.id === "pnp").files[0].name;
    const file = mixed.files.find(file => file.name === mixed.report.folder + "/" + pnp);
    assert.ok(text(file.data).includes('"Precision 0603"'));
  } finally {
    B.collect = collect;
  }
}

// Generate a packaged release for both targets. The grouped vendor BOM retains the placed package.
const grouped = A.clone(project);
for (const doc of grouped.documents) {
  const r1 = doc.items.find(item => item.ref === "R1");
  doc.items.push({...r1, id: A.id(), link: "link-R4", ref: "R4", x: 20});
}
V.setParts(grouped, "lean", ["link-R4"], {alternate: {def: larger.id}});
const jobs = output(undefined);
for (const out of jobs.outputs) delete out.options.variant;
const released = WaffleRelease.releaseSync(grouped, jobs, {date, variants: ["full", "lean"], preflight: {checks: []}});
assert.equal(released.ok, true);
for (const name of ["Full", "Lean"]) {
  const pkg = released.packages.find(p => p.variant === name);
  const file = suffix => text(released.files.find(f => f.name.startsWith(pkg.name + "/") && f.name.endsWith(suffix)).data);
  const bom = JSON.parse(file("/release.json")).outputs.find(row => row.id === "bom");
  const mismatch = bom.warnings.filter(warning => /R1.*R_0805.*R_0603/.test(warning));
  assert.equal(mismatch.length, name === "Lean" ? 1 : 0);
  if (name === "Lean") {
    assert.ok(bom.warnings.some(warning => /R4.*R_0805.*R_0603/.test(warning)));
    assert.ok(file("BOM.csv").includes('"R1, R4",2,,BASE-0805,' + larger.value + ",R_0603"));
    assert.equal(bom.status, "warning");
  }
}
assert.equal(JSON.stringify(project), original);
// The assembly drawing of a large panel: more pads than a call takes arguments.
{
  const pads = 130000, fp = {pads: Array.from({length: pads}, (_, i) => ({number: String(i), x: i % 400, y: Math.floor(i / 400), w: .5, h: .5}))};
  const item = board.items.find(i => i.ref === "R1"), drawn = F.assembly({doc: board, outline: [], parts: [{item, fp, side: "Top"}]}, "Top", F.settle({date})).content;
  assert.equal(drawn.split('<g id="pads"')[1].split("</g>")[0].trim().split("\n").length, pads + 1);
}
// WaffleFabOutputs.build forwards options.variant (explicit variant and explicit base design).
{
  const builtLean = F.build(project, board.id, {date, variant: "lean"});
  assert.equal(builtLean.model.project.variantApplied?.id, "lean", "build() applies requested variant");
  const leanPnp = builtLean.files.find(f => f.kind === "pnp").content;
  const leanAsm = builtLean.files.find(f => f.kind === "assembly" && f.name.endsWith("-Assembly-Top.svg")).content;
  assert.ok(!/"R2"/.test(leanPnp), "build(variant: lean) omits not-fitted R2 from pick and place");
  assert.ok(/"R1"/.test(leanPnp) && leanPnp.includes('"Standard 0805"'), "build(variant: lean) uses lean alternate for R1");
  assert.ok(leanAsm.includes("Variant Lean"), "build(variant: lean) stamps variant in assembly drawing");

  const builtBase = F.build(project, board.id, {date, variant: ""});
  assert.equal(builtBase.model.project.variantApplied ?? null, null, "build(variant: '') fabricates base design even when another variant is active");
  const basePnp = builtBase.files.find(f => f.kind === "pnp").content;
  assert.ok(/"R2"/.test(basePnp) && !/"R3"/.test(basePnp), "build(variant: '') fits R2 and omits base-DNP R3");
}
console.log("PASS fitted descriptions, physical footprint, DNP, PCB BOM job reuse and package mismatch warnings");
