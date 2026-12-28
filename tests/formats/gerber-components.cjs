"use strict";
// Gerber X3 component files and the Gerber job file (app/packages/fab-outputs/gerber-components.js), read back by a
// reader of this file's own and by WaffleGerberParser: apertures and attributes as the Gerber specification gives them
// (2022.02, 5.6.10 and 5.6.13 to 5.6.16), pins on the pads of the board, closed outlines, fitted parts only, variants,
// inches, panels with a board turned over, output jobs and releases. mirrored-part-exports.cjs checks the rotation
// against every other format.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "parts", "altium-rules", "rules", "connectivity", "drc", "spatial", "stackup", "pcb-pours", "pcb-appearance", "zip", "vectorize", "pcb-text-rich", "pcb-text", "viastack",
  "board-shape", "rigid-flex", "polygon-pour", "variants", "bom", "fab-outputs", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "fab-profiles", "step-export", "kicad-export", "ipc2581", "board-edit", "panel",
  "output-jobs", "gerber-components", "translator-table", "translator-registry", "translator-provenance", "translator-precision", "translators", "translator-adapters", "translator-exports", "translator-manufacturing",
  "waivers", "drc-waivers", "release", "gerber-parse"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const {check} = require("./gerber-check.cjs");
const A = Waffle, F = WaffleFabOutputs, J = WaffleOutputJobs, date = new Date(2026, 10, 18, 10, 30, 0);
const near = (a, b, why, tol = 2e-6) => assert.ok(Math.abs(a - b) <= tol, why + ": " + a + " for " + b);
const text = d => typeof d === "string" ? d : new TextDecoder().decode(d);

// ---- a reader of component files ------------------------------------------------
const plain = s => s.replace(/\\u([0-9A-F]{4})|\\U([0-9A-F]{8})/g, (_, a, b) => String.fromCodePoint(parseInt(a || b, 16)));
// {file, components: Map(ref -> {at, main, outlines: [{type, path}], pins: [{number, name, net, at, aperture}]})}, in the file's units.
function read(source) {
  const file = {}, apertures = new Map(), components = new Map(), object = {};
  let fn = null, aperture = null, at = null, path = null, seen = false;
  const of = ref => components.get(ref) || components.set(ref, {outlines: [], pins: []}).get(ref);
  for (const line of source.trim().split("\n")) {
    let m;
    if ((m = /^%TF\.(\w+),(.*)\*%$/.exec(line))) file[m[1]] = m[2];
    else if ((m = /^%TA\.AperFunction,(.*)\*%$/.exec(line))) fn = m[1];
    else if ((m = /^%ADD(\d+)(.*)\*%$/.exec(line))) apertures.set(m[1], {shape: m[2], fn});
    else if ((m = /^%TO\.(\w+),(.*)\*%$/.exec(line))) object[m[1]] = m[2].split(",").map(plain);
    else if ((m = /^%TD\.(\w+)\*%$/.exec(line))) { if (m[1] !== "AperFunction") delete object[m[1]]; }
    else if ((m = /^D(\d+)\*$/.exec(line))) aperture = apertures.get(m[1]);
    else if ((m = /^(?:G0[23])?X(-?\d+)Y(-?\d+)(?:I-?\d+J-?\d+)?D0([123])\*$/.exec(line))) {
      const to = [m[1] / 1e6, m[2] / 1e6];
      if (m[3] === "3" && aperture.fn === "ComponentMain") {
        assert.ok(!seen || !of(object.C[0]).at, "one centroid for " + object.C); seen = true;
        Object.assign(of(object.C[0]), {at: to, aperture: aperture.shape, main: {...object}});
      } else if (m[3] === "3") { const [ref, number, name] = object.P; of(ref).pins.push({number, name, net: object.N?.[0], at: to, aperture: aperture.shape, fn: aperture.fn}); }
      else if (m[3] === "2") of(object.C[0]).outlines.push({type: aperture.fn, aperture: aperture.shape, path: path = [to]});
      else { assert.deepEqual(path.at(-1), at, "each edge starts where the last one ends"); path.push(to); }
      at = to;
    }
  }
  return {file, components};
}

// ---- a small board ------------------------------------------------------------
const body = (x, y) => ({kind: "path", style: "package", layer: "Silk", closed: true, points: [[-x, -y], [x, -y], [x, y], [-x, y]], width: .1});
function board() {
  const p = A.project("Kit", []), d = p.documents.find(x => x.kind === "pcb");
  d.name = "Kit"; d.outline = [[0, 0], [40, 0], [40, 30], [0, 30], [0, 0]];
  p.library.push(
    {id: "r", name: "RES", prefix: "R", symbol: {pins: [{number: "1", name: "1"}, {number: "2", name: "2"}], shapes: []}, parameters: {Manufacturer: "Acme, Inc.", "Manufacturer Part Number": "RC-10K*", Supplier: "Shop", "Supplier Part Number": "S,1"},
      footprint: {name: "R0603", pads: [{number: "1", x: -.8, y: 0, w: .8, h: .9, shape: "rect", layer: "Top"}, {number: "2", x: .8, y: 0, w: .8, h: .9, shape: "rect", layer: "Top"}], shapes: [body(.8, .4)]}},
    {id: "u", name: "IC", prefix: "U", height: 1.27, symbol: {pins: [{number: "A1", name: "VDD"}, {number: "A2", name: "GND"}, {number: "B1", name: "OUT"}], shapes: []},
      footprint: {name: "BGA3", pads: [["A1", -1, -1], ["A2", 1, -1], ["B1", -1, 1.5]].map(([number, x, y]) => ({number, x, y, w: .5, h: .5, shape: "round", layer: "Top"})).concat({x: 2, y: 2, w: 1, h: 1, shape: "rect", layer: "Top"}),
        shapes: [{kind: "circle", style: "package", layer: "Silk", x: 0, y: .2, r: 2.5, width: .1}]}},
    {id: "j", name: "HDR", prefix: "J", symbol: {pins: [{number: "1", name: "1"}, {number: "2", name: "2"}], shapes: []},
      footprint: {name: "HDR2", pads: [{number: "1", x: 0, y: 0, w: 1.6, h: 1.6, drill: 1, shape: "rect", layer: "Multi"}, {number: "2", x: 0, y: 2.54, w: 1.6, h: 1.6, drill: 1, shape: "round", layer: "Multi"}], shapes: []}},
    {id: "f", name: "FID", prefix: "FID", symbol: {pins: [], shapes: []}, componentKind: "standardNoBom", footprint: {name: "FID", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Top"}], shapes: []}});
  const part = (id, def, ref, value, x, y, angle, more) => d.items.push({id, kind: "part", def, ref, value, x, y, angle, layer: "Top", pinNets: {}, ...more});
  part("r1", "r", "R1", "10 kΩ", 10, 10, 0, {pinNets: {1: "VIN", 2: "V−"}});
  part("r2", "r", "R2", "1k", 10, 20, 30);
  part("u1", "u", "U1", "IC", 25, 12, 90);
  part("j1", "j", "J1", "HDR", 30, 22, 0);
  part("f1", "f", "FID1", "", 3, 3, 0);
  WaffleBoardEdit.flip(d, p, ["j1"], {about: "each"});
  return {p, d, item: ref => d.items.find(i => i.ref === ref)};
}
const build = (p, d, options) => F.build(p, d, {date, ...options});
const named = (r, end) => { const f = r.files.find(x => x.name.endsWith(end)); assert.ok(f, end + " in " + r.files.map(x => x.name)); return f.content; };
// Where the board has a pad, in the file's coordinates (origin at the lower left corner of the 40 by 30 mm board).
function onPads(components, {p, d}, per = 1) {
  const defs = new Map(p.library.map(x => [x.id, x]));
  for (const [ref, c] of components) {
    const item = d.items.find(i => i.ref === ref), pads = defs.get(item.def).footprint.pads.filter(q => q.number);
    assert.equal(c.pins.length, pads.length, ref);
    for (const pin of c.pins) {
      const [x, y] = A.world([pads.find(q => q.number === pin.number).x, pads.find(q => q.number === pin.number).y], item);
      near(pin.at[0], x / per, ref + "." + pin.number); near(pin.at[1], (30 - y) / per, ref + "." + pin.number);
    }
  }
}

{
  const b = board(), off = build(b.p, b.d, {}), on = build(b.p, b.d, {x3: true});
  assert.ok(!off.files.some(f => /Components|gbrjob/.test(f.name)), "off unless asked for");
  const same = r => r.files.filter(f => f.kind !== "components" && f.kind !== "readme").map(f => [f.name, f.content]);
  assert.deepEqual(same(on), same(off), "the option changes no other file");
  assert.match(named(on, "Readme.txt"), /Kit-Components-Top\.gbr +Components on the top side \(Gerber X3\)[^]*Kit-Components-Bottom\.gbr[^]*Kit\.gbrjob/);

  const top = named(on, "-Components-Top.gbr"), bottom = named(on, "-Components-Bottom.gbr");
  for (const t of [top, bottom]) assert.deepEqual(check(t, {x2: true}).issues, []);
  const T = read(top), B = read(bottom);
  assert.equal(T.file.FileFunction, "Component,L1,Top"); assert.equal(B.file.FileFunction, "Component,L2,Bot"); assert.equal(T.file.FilePolarity, "Positive");
  assert.deepEqual([...T.components.keys()], ["R1", "R2", "U1"], "a fiducial is no component to place"); assert.deepEqual([...B.components.keys()], ["J1"]);
  onPads(T.components, b); onPads(B.components, b);

  const r1 = T.components.get("R1"), u1 = T.components.get("U1"), j1 = B.components.get("J1");
  assert.equal(r1.aperture, "C,0.300"); assert.deepEqual(r1.at, [10, 20]);
  assert.deepEqual(r1.main, {C: ["R1"], CRot: ["0"], CMfr: ["Acme, Inc."], CMPN: ["RC-10K*"], CVal: ["10 kΩ"], CMnt: ["SMD"], CFtp: ["R0603"], CSup: ["Shop", "S,1"]});
  assert.deepEqual(r1.pins.map(q => [q.number, q.name, q.net, q.aperture, q.fn]), [["1", undefined, "VIN", "P,0.360X4X0.0", "ComponentPin"], ["2", undefined, "V−", "C,0.100", "ComponentPin"]]);
  assert.deepEqual(r1.outlines, [{type: "ComponentOutline,Body", aperture: "C,0.100", path: r1.outlines[0].path}]);
  assert.deepEqual([...new Set(r1.outlines[0].path.map(q => q.join()))].sort(), ["10.8,19.6", "10.8,20.4", "9.2,19.6", "9.2,20.4"]);
  assert.equal(T.components.get("R2").main.CRot[0], "330", "a part turned clockwise by 30° (counter-clockwise is positive)");
  assert.deepEqual([u1.main.CRot, u1.main.CHgt, u1.main.CMfr], [["270"], ["1.27"], undefined], "nothing of one part is left on the next");
  assert.deepEqual(u1.pins.map(q => [q.number, q.name, q.net, q.aperture]), [["A1", "VDD", "N/C", "P,0.360X4X0.0"], ["A2", "GND", "N/C", "C,0.100"], ["B1", "OUT", "N/C", "C,0.100"]], "a pad without a number is no pin");
  assert.deepEqual([j1.main.CMnt, j1.main.CRot, j1.outlines], [["TH"], ["0"], []], "no outline is made up for a part that has none");
  for (const c of [...T.components.values()]) for (const o of c.outlines) assert.deepEqual(o.path.at(-1), o.path[0], "the outline is closed");
  // The round body, as arcs around the middle of its circle.
  const middle = A.world([0, .2], b.item("U1")), arcs = [...top.matchAll(/^G03X(-?\d+)Y(-?\d+)I(-?\d+)J(-?\d+)D01\*$/gm)];
  assert.equal(arcs.length, 2);
  for (const point of u1.outlines[0].path) near(Math.hypot(point[0] - middle[0], point[1] - (30 - middle[1])), 2.5, "on the circle");

  // Waffle's own reader.
  const own = WaffleGerberParser.parseFile("Kit-Components-Bottom.gbr", bottom), hit = WaffleGerberParser.hitInspect(own, j1.pins[0].at, .01);
  assert.deepEqual([own.layer, own.pcbLayer, own.warnings], ["Component,Bot", "Bottom components", []]);
  assert.deepEqual([hit.component, hit.pin, hit.net, hit.aperFunction], ["J1", "J1,1", "N/C", "ComponentPin"]);
  assert.equal(WaffleGerberParser.hitInspect(own, j1.at, .01).attrs[".CVal"], "HDR");
  assert.equal(WaffleGerberParser.parseFile("Kit-Components-Top.gbr", top).parsed.flashes.length, 3 + 2 + 2 + 3);

  // The job file names every Gerber file of the set, and what the board is.
  const job = JSON.parse(named(on, ".gbrjob")), gerbers = on.files.filter(f => /\.G[A-Z0-9]+$|\.gbr$/.test(f.name));
  assert.deepEqual(job.FilesAttributes.map(f => f.Path).sort(), gerbers.map(f => f.name).sort());
  for (const f of job.FilesAttributes) assert.ok(named(on, f.Path).includes("%TF.FileFunction," + f.FileFunction + "*%\n%TF.FilePolarity," + f.FilePolarity + "*%"), f.Path + " is what the job file says");
  assert.deepEqual([job.GeneralSpecs.Size, job.GeneralSpecs.LayerNumber, job.GeneralSpecs.BoardThickness], [{X: 40, Y: 30}, 2, 1.6003]);
  assert.match(job.GeneralSpecs.ProjectId.GUID, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual(build(b.p, b.d, {x3: true}).files.map(f => f.content), on.files.map(f => f.content), "the same design gives the same files");
  // What an assembler wants of its pick and place file changes nothing here: the specification sets the rotation.
  const other = build(b.p, b.d, {x3: true, pnpAssembler: "macrofab", pnpBottomConvention: "bottom-view-mirror", pnpDirection: "cw", pnpRotationOverrides: "R1:+90, J1:+90"});
  assert.deepEqual([named(other, "-Components-Top.gbr"), named(other, "-Components-Bottom.gbr")], [top, bottom]);
}

// ---- inches: the apertures of the specification, not the millimetre ones converted ----
{
  const b = board(), r = build(b.p, b.d, {x3: true, units: "in"}), t = named(r, "-Components-Top.gbr"), {components} = read(t);
  assert.deepEqual(check(t, {x2: true}).issues, []);
  assert.deepEqual([...t.matchAll(/^%ADD\d+(.*)\*%$/gm)].map(m => m[1]).sort(), ["C,0.004", "C,0.004", "C,0.012", "P,0.014X4X0.0"]);
  assert.equal(components.get("U1").main.CHgt[0], "0.05");
  onPads(components, b, 25.4);
}

// ---- unfitted parts, variants, and a designator used twice ------------------------
{
  const b = board();
  b.item("R2").dnp = true;
  assert.deepEqual([...read(named(build(b.p, b.d, {x3: true}), "-Components-Top.gbr")).components.keys()], ["R1", "U1"]);
  delete b.item("R2").dnp;
  const V = WaffleVariants, v = V.create(b.p, {name: "Lite"});
  V.setParts(b.p, v.id, ["r1"], {fitted: false}); V.setParts(b.p, v.id, ["r2"], {params: {"Manufacturer Part Number": "RC-2K"}});
  const set = variant => ({name: "Set", folder: "", outputs: [{kind: "gerber", options: {x3: true, variant}}]});
  const of = variant => read(text(J.run(b.p, set(variant), {date}).files.find(f => f.name.endsWith("-Components-Top.gbr")).data)).components;
  assert.deepEqual([...of(null).keys()], ["R1", "R2", "U1"]);
  assert.deepEqual([...of(v.id).keys()], ["R2", "U1"]); assert.deepEqual(of(v.id).get("R2").main.CMPN, ["RC-2K"]);
  // A variant that only leaves parts out changes no copper, so a release makes its Gerbers from the base design. Its component files follow it.
  V.setParts(b.p, v.id, ["r2"], {reset: true});
  const rel = WaffleRelease.releaseSync(b.p, {name: "Rel", gates: {drc: false, erc: false}, outputs: [{kind: "gerber", options: {x3: true}}]}, {date, variants: [v.id]});
  assert.deepEqual([...read(text(rel.files.find(f => f.name.endsWith("-Components-Top.gbr")).data)).components.keys()], ["R2", "U1"]);

  b.item("R2").ref = "R1";
  const twice = WaffleTranslators.export("fabrication", b.p, {documentId: b.d.id, date: date.toISOString(), include: ["components"]});
  assert.deepEqual(twice.files.map(f => f.name), ["Kit-Components-Top.gbr", "Kit-Components-Bottom.gbr", "Kit.gbrjob"], "asked for by kind, without the option");
  assert.ok(twice.details.warnings.some(w => /2 fitted components on the top side are named R1/.test(w)), twice.details.warnings.join(" "));
  assert.deepEqual(WaffleTranslators.export("fabrication", b.p, {documentId: b.d.id, date: date.toISOString(), include: ["components"], x3: false}).files, []);
}

// ---- output jobs ----------------------------------------------------------------
{
  const b = board(), run = options => J.run(b.p, {name: "Set", folder: "", outputs: [{kind: "gerber", options}]}, {date}), names = r => r.files.map(f => f.name).filter(n => /Components|gbrjob/.test(n));
  assert.equal(J.KINDS.gerber.fields.find(f => f[0] === "x3")[3], false);
  assert.deepEqual(names(run({})), []);
  const summary = options => run(options).report.outputs[0].summary;
  assert.match(summary({}), /^\d+ Gerber layers, 1 drill file$/); assert.equal(summary({x3: true}), summary({}), "component files and the job file are no Gerber layers");
  assert.equal(names(run({x3: true})).length, 3); assert.deepEqual(names(run({x3: true, profileOnly: true})), []);
  const bare = run({x3: true, x2: false});
  assert.deepEqual(names(bare), [], "RS-274X without attributes has nothing to say of a component"); assert.match(JSON.stringify(bare.steps ?? bare), /component files were left out/i);
}

// ---- the job file and the readme name the files that were written, and no others ------
{
  const b = board(), set = options => J.run(b.p, {name: "Set", folder: "", outputs: [{kind: "gerber", options: {x3: true, ...options}}]}, {date}).files.map(f => ({...f, name: f.name.replace("Gerber/", "")}));
  const make = more => WaffleTranslators.export("fabrication", b.p, {documentId: b.d.id, date: date.toISOString(), ...more}).files.map(f => ({name: f.name, data: f.text}));
  const find = (files, end) => text(files.find(f => f.name.endsWith(end)).data);
  for (const [why, files] of [["a job", set({})], ["a job without drill files", set({drill: false})], ["component files alone", make({include: ["components"]})],
    ["films and component files", make({include: ["gerber", "components"]})], ["everything", make({x3: true})]]) {
    const names = files.map(f => f.name), films = names.filter(n => /\.(G[A-Z0-9]+|gbr)$/.test(n));
    assert.deepEqual(JSON.parse(find(files, ".gbrjob")).FilesAttributes.map(f => f.Path).sort(), films.sort(), why);
    if (names.some(n => n.endsWith("Readme.txt"))) assert.deepEqual([...find(files, "Readme.txt").split("Files:\r\n")[1].split("\r\n\r\n")[0].matchAll(/^  (.+?\.\w+) /gm)].map(m => m[1]),
      names.filter(n => !n.endsWith("Readme.txt")), why + ": the readme");
  }
  // One file of a set, as the dialog exports it, still names the whole set.
  assert.equal(make({x3: true, fileName: "Kit.gbrjob"})[0].data, find(make({x3: true}), ".gbrjob"));
}

// ---- the revision -------------------------------------------------------------------
{
  const b = board(), of = data => JSON.parse(text(data)).GeneralSpecs.ProjectId.Revision, set = {name: "Set", folder: "", outputs: [{kind: "gerber", options: {x3: true}}]};
  const made = () => of(WaffleTranslators.export("fabrication", b.p, {documentId: b.d.id, date: date.toISOString(), include: ["components"]}).files.at(-1).text);
  const run = (job, more) => { const r = J.run(b.p, job, {date, ...more}); assert.equal(of(r.files.find(f => f.name.endsWith(".gbrjob")).data), r.report.revision, "the job's own report says the same"); return r.report.revision; };
  assert.equal(made(), "", "a project without a revision");
  b.p.revision = {id: "rev-b", letter: "B", status: "draft"};
  assert.equal(made(), "B"); assert.equal(run(set), "B");
  assert.equal(run({...set, revision: "C2"}), "C2", "a job's own revision");
  assert.equal(run(set, {translate: (id, p, o) => WaffleTranslators.export(id, p, o), revision: "D"}), "D", "through the translator, as the app runs a job");
}

// ---- a panel, with one board turned over -------------------------------------------
{
  const b = board(), d = WafflePanel.create(b.p, {board: b.d.id, rows: 1, cols: 2, cells: {"0,1": {mirror: true}}});
  b.p.documents.push(d);
  const r = WafflePanel.build(b.p, d, {date, x3: true}), T = read(named(r, "-Components-Top.gbr")), B = read(named(r, "-Components-Bottom.gbr"));
  assert.equal(T.file.Part, "Array");
  const refs = c => [...c.keys()].sort();
  assert.deepEqual([refs(T.components), refs(B.components)], [["J1_2", "R1_1", "R2_1", "U1_1"], ["J1_1", "R1_2", "R2_2", "U1_2"]], "the parts of a board that is turned over change sides");
  // The pins of a part are where its pads are in the copper files of the panel.
  const pads = (end, at) => [...named(r, end).matchAll(/^X(-?\d+)Y(-?\d+)D03\*$/gm)].some(m => Math.hypot(m[1] / 1e6 - at[0], m[2] / 1e6 - at[1]) < 3e-6);
  for (const [end, side] of [[".GTL", T], [".GBL", B]]) for (const [ref, c] of side.components) for (const pin of c.pins) assert.ok(pads(end, pin.at), ref + "." + pin.number + " in " + end);
  const turned = B.components.get("U1_2").main.CRot[0], flat = T.components.get("U1_1").main.CRot[0];
  assert.equal(+turned, 360 - flat, "at zero a bottom part is the top one turned over left to right");
  assert.equal(JSON.parse(named(r, ".gbrjob")).GeneralSpecs.Size.X > 80, true, "the job file is of the panel");
}

// Regressions: variant .CHgt (alternate + Height override), extruded bodies3d maxZ, duplicate-designator warnings
// in build()/Readme.txt/sync OutputJobs, no empty bottom X3 file when all bottom parts are DNP, and decoupling from STEP/KiCad.
{
  const b = board();
  // Add an alternate definition and variant with alternate R1 (height 1.8) + Height parameter override on R2 (2.5mm) + DNP bottom J1.
  const rAlt = JSON.parse(JSON.stringify(b.p.library.find(d => d.id === "r")));
  rAlt.id = "r_alt"; rAlt.name = "R_ALT"; rAlt.value = "47k"; rAlt.height = 1.8;
  rAlt.parameters = {Manufacturer: "AltMfr", MPN: "ALT-47K", Height: "1.8mm"};
  b.p.library.push(rAlt);
  // Give U1 an extruded body of height 3.2 mm (no STEP decode needed).
  const uDef = b.p.library.find(d => d.id === "u");
  uDef.footprint.bodies3d = [{type: "extruded", side: "Top", minZ: 0, maxZ: 3.2, rings: [[[-2, -2], [2, -2], [2, 2], [-2, 2]]]}];
  b.p.variants = [{id: "v1", name: "Var1", parts: {
    "k_r1": {alternate: {def: "r_alt"}},
    "k_r2": {params: {Height: "2.5mm"}},
    "k_j1": {fitted: false}
  }}];
  b.d.items.find(i => i.ref === "R1").link = "k_r1";
  b.d.items.find(i => i.ref === "R2").link = "k_r2";
  b.d.items.find(i => i.ref === "J1").link = "k_j1";
  b.p.activeVariant = "v1";
  const r = WaffleFabOutputs.build(b.p, b.d, {date, x3: true});
  assert.ok(!r.files.some(f => f.name.endsWith("-Components-Bottom.gbr")), "all-DNP bottom side omits empty -Components-Bottom.gbr");
  const top = read(named(r, "-Components-Top.gbr"));
  assert.equal(top.components.get("R1").main.CHgt?.[0], "1.8", "variant alternate height reflected in .CHgt");
  assert.equal(top.components.get("R2").main.CHgt?.[0], "2.5", "variant Height param override beats base def.height in .CHgt");
  assert.equal(top.components.get("U1").main.CHgt?.[0], "3.2", "extruded bodies3d maxZ reflected in .CHgt");

  // Duplicate designators surface in build().warnings, Readme.txt, and sync OutputJobs.run().
  b.p.activeVariant = null;
  b.d.items.find(i => i.ref === "R2").ref = "R1";
  const dupBuild = WaffleFabOutputs.build(b.p, b.d, {date, x3: true});
  assert.ok(dupBuild.warnings.some(w => /2 fitted components on the top side are named R1/.test(w)), "build() keeps duplicate-designator warning");
  assert.ok(/2 fitted components on the top side are named R1/.test(named(dupBuild, "Readme.txt")), "Readme.txt includes duplicate-designator warning");
  const syncJob = WaffleOutputJobs.run(b.p, {name: "SyncX3", folder: "", outputs: [{id: "g", kind: "gerber", enabled: true, options: {x3: true, drill: false, readme: true}}]}, {date});
  assert.ok(syncJob.report.outputs[0].warnings.some(w => /2 fitted components on the top side are named R1/.test(w)), "sync OutputJobs.run() keeps duplicate-designator warning");

  // Gerber X3 must not require WaffleSTEP or WaffleKiCadRecords at runtime.
  const savedStep = globalThis.WaffleSTEP, savedKC = globalThis.WaffleKiCadRecords;
  globalThis.WaffleSTEP = undefined; globalThis.WaffleKiCadRecords = undefined;
  try {
    const decoupled = WaffleFabOutputs.build(b.p, b.d, {date, x3: true});
    assert.ok(named(decoupled, "-Components-Top.gbr").includes("ComponentMain"), "X3 component file generates without WaffleSTEP/WaffleKiCadRecords");
    assert.ok(/^[0-9a-f-]{36}$/.test(JSON.parse(named(decoupled, ".gbrjob")).GeneralSpecs.ProjectId.GUID), ".gbrjob GUID generates via WaffleUUID.v5");
  } finally { globalThis.WaffleSTEP = savedStep; globalThis.WaffleKiCadRecords = savedKC; }
}
console.log("Gerber X3 component file tests passed.");
