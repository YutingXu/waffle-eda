"use strict";
// The 3D models that a KiCad board names: one that KiCad finds in a folder of its own (a link), and a footprint with several,
// each with its pose, scale and visibility. A board of the suite's own is read, saved and opened again, and what comes out is measured:
// the scene, STEP, GLB, heights, the KiCad files (read again) and the Altium ones.
const assert = require("node:assert/strict");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
const {appFile} = require("../support/app-source-paths.cjs");
for (const n of ["model", "parts", "sch-objects", "hierarchy", "spatial", "board-shape", "board-shape-editing", "board-shape-sources", "altium-rules", "pcb-draw", "component-classes", "query", "rules", "project-rules",
  "pcb-pours", "pcb-appearance", "stackup", "viastack", "rigid-flex", "polygon-pour", "pcb-text", "bom", "altium-ids", "source-file", "sexpr", "sch-import", "pcb-import", "import-kicad", "library-import-kicad", "import-easyeda-log", "import-easyeda", "import-easyeda-pro",
  "import-link", "io", "translator-table", "translator-registry", "translator-provenance", "translator-adapters", "translator-exports", "translator-manufacturing", "translators", "zip", "import-formats", "fab-outputs", "variants", "step-import", "step-export", "part-models",
  "kicad-export", "kicad-library-export", "altium-export", "altium-library-export", "design-query-record", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "view3d-edit", "board-edit", "library-store", "library-panel", "footprint-editor", "collision-3d", "mcad", "mcad-idf", "drop-data"]) require(appFile(n + ".js"));
const A = Waffle, S = WaffleSTEP, P = WafflePartBody, M = WafflePartModels, X = WaffleSexpr, F = WaffleFormat2, F2 = WaffleFormat2Model;
const near = (a, b, tol = 1e-3, what = "") => assert.ok(a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= tol), what + " " + a + " differs from " + b);
// A box of w x h x t as a STEP file, its low corner at (0, 0, 0).
const box = (w, h, t) => {
  const d = {...A.sheet("pcb", "Box"), outline: [[0, 0], [w, 0], [w, -h], [0, -h]], thickness: t};
  return S.export({name: "Box", documents: [d], library: []}, d, {components: false, copper: false, silk: false});
};
const bytes = text => new TextEncoder().encode(text);
const FILES = {"${KICAD10_3DMODEL_DIR}/Own.3dshapes/body.step": box(4, 2, 1), "${KIPRJMOD}/parts/lid.step": box(1, 1, 3), "${MY_LIB}/tall.step": box(1, 1, 9)};
const size = text => { const b = WaffleSTEPImport.ensure(text).bbox; return [3, 4, 5].map(k => b[k] - b[k - 3]); }, base = WaffleSTEPImport.ensure(FILES["${KICAD10_3DMODEL_DIR}/Own.3dshapes/body.step"]).bbox;
const TOP = .5 + 2 * WaffleSTEPImport.ensure(FILES["${KIPRJMOD}/parts/lid.step"]).bbox[5];   // of the lid as U1 has it
const xyz = (key, v) => "(" + key + " (xyz " + v.join(" ") + "))", model = (path, offset, scale, rotate, more = "") => "(model \"" + path + "\" " + more + xyz("offset", offset) + xyz("scale", scale) + xyz("rotate", rotate) + ")";
const MODELS = [model("${KICAD10_3DMODEL_DIR}/Own.3dshapes/body.wrl", [0, 0, 0], [1, 1, 1], [0, 0, 0]), model("${KIPRJMOD}/parts/lid.step", [5, 1, .5], [2, 2, 2], [0, 0, 90]),
  model("${KIPRJMOD}/parts/lid.step", [-5, 0, 0], [1, 1, .5], [0, 0, 0]), model("${MY_LIB}/tall.step", [0, 0, 0], [1, 1, 1], [0, 0, 0], "(hide yes) ")];
const print = (ref, at, side = "F") => `(footprint "Own:Part" (layer "${side}.Cu") (uuid "0000000${ref.slice(1)}-0000-4000-8000-000000000000") (at ${at}) (property "Reference" "${ref}" (at 0 0) (layer "${side}.SilkS")) (pad "1" smd rect (at 0 0 ${at.split(" ")[2] || 0}) (size 1 1) (layers "${side}.Cu")) ${MODELS.join("\n")})`;
const board = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (25 "Edge.Cuts" user))
  (gr_rect (start 0 0) (end 60 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "00000000-0000-4000-8000-0000000000aa"))
  ${print("U1", "15 20")} ${print("U2", "40 20 30")} ${print("U3", "40 32 0", "B")})`;
const read = text => WaffleTranslators.import([{name: "Own.kicad_pcb", bytes: bytes(text)}], {name: "Own", source_rules: "use"}).model;
// As the page and the export's worker do it: the files that were found, by their paths, in the worker's own copy.
const filled = (p, found = FILES) => {
  const own = structuredClone(p); M.keep(Object.entries(found).map(([key, text]) => ({key, bytes: bytes(text)}))); M.fill(own); M.clear(); return own;
};
const pcb = p => p.documents.find(d => d.kind === "pcb"), part = (p, ref) => pcb(p).items.find(i => i.ref === ref), defOf = (p, ref) => p.library.find(d => d.id === part(p, ref).def);
const held = (p, ref = "U1") => { const d = defOf(p, ref); return d.model3d || d.footprint.model3d; };
const saved = p => {
  const store = F2.fromEditor(p), out = F2.manifest(store.manifest).project;
  for (const {file} of store.files) { const r = F2.parse(F.serialize(file)); if (r.header.kind === "library") out.library.push(F2.library(r)); if (r.header.kind === "pcb") out.documents.push(F2.document(r)); }
  return out;
};
const project = read(board), doc = pcb(project);

{ // Import: every model, and the files they name. The first stays where an older Waffle reads it.
  const first = held(project), rows = defOf(project, "U1").footprint.bodyModels;
  assert.deepEqual([first.file, first.more.length], ["${KICAD10_3DMODEL_DIR}/Own.3dshapes/body.step", 3]);
  assert.deepEqual(rows.map(r => P.linkOf(r)), ["${KIPRJMOD}/parts/lid.step", "${MY_LIB}/tall.step"], "one file is one row");
  assert.deepEqual(first.more.map(m => [m.scale, m.hidden]), [[[2, 2, 2], undefined], [[1, 1, .5], undefined], [undefined, true]]);
  assert.equal(part(project, "U1").def, part(project, "U2").def, "equal footprints share a definition");
  // Saved and opened again, nothing of it is lost.
  const again = saved(project);
  assert.deepEqual([held(again), defOf(again, "U1").footprint.bodyModels], [first, rows]);
}
// Where the scene draws the models of a part: the box of each, in the board's frame (y up, from the board's middle face up).
const drawn = (p, ref, o = {}) => S.model(p, pcb(p), {copper: false, silk: false, ...o}).parts.filter(x => x.id === part(p, ref).id && x.model).map(x => {
  const m = x.model, b = WaffleSTEPImport.ensure(m.text).bbox;
  const T = WaffleGeometry.affine3D, N = m.placement.matrix;
  return T.bounds([0, 4, 8].flatMap(k => [...T.direction(x.matrix, N.slice(k, k + 3)), 0]).concat(T.point(x.matrix, N.slice(12, 15)), 1), b);
});
{ // The scene, whole and with one file missing.
  const whole = filled(project), [body, lid, thin, none] = drawn(whole, "U1"), z = body[2];
  assert.equal(none, undefined, "a hidden model is not drawn");
  const at = (b, x, y, up) => b.map((v, k) => Math.round((v - [15 + x, -20 + y, z + up][k % 3]) * 1e4) / 1e4 + 0);
  near(at(body, 0, 0, 0), base.map((v, k) => v - (k % 3 === 2 ? base[2] : 0)));
  const [w, h, t] = size(FILES["${KIPRJMOD}/parts/lid.step"]);
  near([lid[3] - lid[0], lid[4] - lid[1], lid[5] - lid[2]], [2 * h, 2 * w, 2 * t], 1e-3, "scaled by two and turned");
  near([thin[3] - thin[0], thin[4] - thin[1], thin[5] - thin[2]], [w, h, t / 2], 1e-3, "scaled in one direction");
  const parted = filled(project, {"${KICAD10_3DMODEL_DIR}/Own.3dshapes/body.step": FILES["${KICAD10_3DMODEL_DIR}/Own.3dshapes/body.step"]}), m = S.model(parted, pcb(parted), {});
  assert.equal(drawn(parted, "U1").length, 1);
  assert.ok(m.notes.some(n => /\$\{KIPRJMOD\}\/parts\/lid\.step was not found in a KiCad 3D model folder/.test(n)), m.notes.join("\n"));
  assert.ok(!m.notes.some(n => /tall\.step/.test(n)), "a hidden model is not missed");
  const bare = S.model(project, doc, {});
  assert.ok(bare.notes.some(n => /U1.*body\.step was not found|body\.step was not found.*U1/s.test(n)), bare.notes.join("\n"));
  // A part of its own pose takes the others along.
  const moved = structuredClone(whole), own = part(moved, "U1");
  WaffleView3DEdit.setPartStandoff({doc: pcb(moved), project: moved}, [own.id], 2);
  assert.ok(!own.model3d.stepText && !own.model3d.more, "the part keeps the pose only");
  drawn(moved, "U1").forEach((b, k) => near([b[2], b[5]], [[body, lid, thin][k][2] + 2, [body, lid, thin][k][5] + 2]));
}
{ // Heights, and with the files learnt by their shape alone.
  const whole = filled(project), defs = p => new Map(p.library.map(d => [d.id, d])), high = p => P.heights(p, pcb(p), defs(p))(part(p, "U1"));
  near([high(whole).height], [TOP], 1e-3, "the scaled lid is the top");
  assert.equal(high(project).height ?? null, null);
  assert.match(high(project).reason, /missing or not readable/);
  assert.deepEqual(M.wanted(project, [doc], new Set()).map(r => r.link).sort(), Object.keys(FILES).sort());
  M.learn(Object.entries(FILES).map(([key, text]) => ({key, text})), WaffleSTEPImport);
  near([high(project).height], [TOP], 1e-3); assert.equal(M.wanted(project, [doc], new Set(Object.keys(FILES))).length, 0);
  // Another file can come to be where a link leads, and one that was missing can be there: both are asked for in the next operation.
  const LID = "${KIPRJMOD}/parts/lid.step", asked = () => M.wanted(project, [doc]).find(r => r.link === LID);
  assert.equal(M.learn([{key: LID, stamp: "b", text: box(1, 1, 20)}], WaffleSTEPImport), true);
  assert.ok(high(project).height > TOP + 10, "the shape of the file that is there now"); assert.equal(asked().stamp, "b");
  M.learn([{key: LID, stamp: ""}], WaffleSTEPImport); assert.match(high(project).reason, /missing or not readable/);
  assert.equal(M.learn([{key: LID, stamp: ""}], WaffleSTEPImport), false, "still missing is nothing new"); assert.equal(asked().stamp, "");
  // Another project with the same ${KIPRJMOD} path does not inherit this project's link shapes.
  M.learn([{key: LID, stamp: "c", text: box(1, 1, 20)}], WaffleSTEPImport);
  const other = structuredClone(project); M.forget(other);
  assert.equal(high(other).height ?? null, null, "forget drops link shapes even when the next design names the same path");
  M.forget({documents: [], library: []});
}
{ // What the import report says of a path, an opacity and a scale that Waffle does not take as they are.
  const reason = text => { const [{model, reason}] = WaffleKiCadRecords.readModels([X.parse(text)]).rows; return [model.file, reason]; }, pose = "(offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0))";
  assert.deepEqual(reason('(model "/home/me/x/lid.step" ' + pose + ")"), ["lid.step", "Only the file name is kept of a path outside KiCad's model folders and the project."]);
  assert.match(reason('(model "C:\\\\x\\\\lid.step" ' + pose + ")")[1], /^Only the file name is kept/);
  assert.match(reason('(model "${KIPRJMOD}/lid.step" (opacity 0.4) ' + pose + ")")[1], /opacity of the model is not kept/);
  assert.match(reason('(model "${KIPRJMOD}/lid.step" (scale (xyz -1 1 1)))')[1], /negative scale/);
  for (const plain of ['(model "${KIPRJMOD}/lid.step" (opacity 1) ' + pose + ")", '(model "../lid.step" ' + pose + ")", '(model ":MYLIB:lid.step" ' + pose + ")", '(model "${KIPRJMOD}/a:b/lid.step" ' + pose + ")"]) assert.equal(reason(plain)[1], undefined, plain);
  // Through the board importer itself, each of those rows is reported as approximated with its reason.
  const cases = ['(model "/home/me/x/lid.step" ' + pose + ")", '(model "${KIPRJMOD}/lid.step" (opacity 0.4) ' + pose + ")", '(model "${KIPRJMOD}/lid.step" (scale (xyz -1 1 1)))'];
  const oneBoard = `(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (25 "Edge.Cuts" user))
    (gr_rect (start 0 0) (end 20 20) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
    (footprint "Own:Part" (layer "F.Cu") (at 10 10) (property "Reference" "U1" (at 0 0) (layer "F.SilkS")) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu")) ${cases.join(" ")}))`;
  const row = WaffleTranslators.import([{name: "Note.kicad_pcb", bytes: bytes(oneBoard)}], {name: "Note", source_rules: "use"}).report.kinds.find(k => k.kind === "model3d");
  assert.deepEqual([row.kept, row.approximated, row.dropped], [0, 3, 0], JSON.stringify(row));
  // Only the name is left of the first: KiCad looks for it in the project folder. The export names it there, says that the file
  // does not go with the board, and names the same files once it is read back and written again.
  const write = project => WaffleTranslators.export("kicad", project, {scope: "document", documentId: pcb(project).id}), first = write(read(oneBoard));
  const named = out => X.all(X.all(X.parse(out.files[0].text), "footprint")[0], "model").map(m => m[1]);
  assert.deepEqual(named(first), ["${KIPRJMOD}/lid.step", "${KIPRJMOD}/lid.step"]);
  assert.equal(first.report.kinds.find(k => k.kind === "3D model").kept, 0);
  assert.deepEqual(named(write(read(first.files[0].text))), named(first));
}
{ // A height set in Waffle up to 0.8.9 copied the footprint's first model, with the list of the others, to the part. It is a pose of that model.
  const old = structuredClone(project), own = part(old, "U1"); own.model3d = {...held(old), offset: [0, 0, 2]};
  const moved = filled(old), was = drawn(filled(project), "U1"), now = drawn(moved, "U1");
  assert.equal(now.length, 3); now.forEach((b, k) => near([b[2], b[5]], [was[k][2] + 2, was[k][5] + 2]));
  own.model3d = {file: "other.step", stepText: box(2, 2, 2)}; assert.equal(drawn(filled(old), "U1").length, 1, "another file takes the place of them all");
}
{ // STEP: every model is in the file. A STEP file holds no uneven scale, and the report says so.
  const whole = filled(project), out = WaffleTranslators.export("step", whole, {scope: "document", documentId: pcb(whole).id}), text = out.files[0].text || new TextDecoder().decode(out.files[0].bytes);
  const r = WaffleSTEPImport.ensure(text);
  assert.equal(r.parts.length ? (text.match(/MANIFOLD_SOLID_BREP/g) || []).length : 0, 4, "a file is held once for each size: the board, the body, the lid twice as large and a box for the stretched one");
  near([r.bbox[5] - r.bbox[2]], [1.6 + 2 * TOP], .1, "and stands above and below the board");
  assert.ok(out.details.notes.some(n => /scaled by a different amount in each direction/.test(n)), out.details.notes.join("\n"));
  const glb = S.mesh(S.model(whole, pcb(whole), {copper: false, silk: false}));
  assert.equal(glb.parts.filter(p => p.id === part(whole, "U1").id).length, 3);
}
{ // KiCad: the files of the project go beside the board, KiCad's own are named, and each model is as it came.
  const out = WaffleTranslators.export("kicad", filled(project), {scope: "document", documentId: doc.id}), text = out.files[0].text, tree = X.parse(text), files = out.files.filter(f => /3dshapes/.test(f.name));
  assert.deepEqual(files.map(f => f.name), ["Own.3dshapes/lid.step"]);
  assert.equal(new TextDecoder().decode(files[0].bytes), FILES["${KIPRJMOD}/parts/lid.step"]);
  assert.deepEqual(out.details.outputs[0].companions.includes("Own.3dshapes/lid.step"), true);
  for (const f of X.all(tree, "footprint")) {
    assert.deepEqual(X.all(f, "model").map(m => m[1]), ["${KICAD10_3DMODEL_DIR}/Own.3dshapes/body.step", "${KIPRJMOD}/Own.3dshapes/lid.step", "${KIPRJMOD}/Own.3dshapes/lid.step", "${MY_LIB}/tall.step"]);
    assert.equal(X.all(f, "model").filter(m => X.one(m, "hide")).length, 1);
  }
  const again = read(text), pose = m => [m.offset, m.rotation, m.scale, m.hidden];
  for (const ref of ["U1", "U2", "U3"]) assert.deepEqual([held(again, ref), ...held(again, ref).more].map(pose), [held(project, ref), ...held(project, ref).more].map(pose), ref);
  const back = filled(again, {...FILES, "${KIPRJMOD}/Own.3dshapes/lid.step": FILES["${KIPRJMOD}/parts/lid.step"]}), whole = filled(project);
  for (const ref of ["U1", "U2", "U3"]) drawn(back, ref).forEach((b, k) => near(b, drawn(whole, ref)[k], 1e-3, ref));
  // Without the file the name stays, and the report says that the file is not there.
  const bare = WaffleTranslators.export("kicad", project, {scope: "document", documentId: doc.id});
  assert.deepEqual([bare.files.some(f => /3dshapes/.test(f.name)), X.all(X.all(X.parse(bare.files[0].text), "footprint")[0], "model")[1][1]], [false, "${KIPRJMOD}/parts/lid.step"]);
  assert.equal(bare.report.kinds.find(k => k.kind === "3D model").approximated, 6);
  // The whole project, and a library.
  assert.ok(WaffleTranslators.export("kicad", filled(project), {scope: "project"}).files.some(f => f.name === "Own.3dshapes/lid.step"));
  const lib = WaffleTranslators.export("kicad", filled(project), {scope: "libraries"}), mod = lib.files.find(f => /\.kicad_mod$/.test(f.name));
  assert.equal(X.all(X.parse(mod.text), "model").length, 4); assert.ok(lib.files.some(f => /\.3dshapes\/lid\.step$/.test(f.name)));
}
{ // Altium has no hidden and no scaled model: the visible ones are written, and the notes say what is different.
  const out = WaffleTranslators.export("altium", filled(project), {scope: "project"}), notes = out.details.diagnostics.join("\n");
  assert.equal(out.files.filter(f => /\.step$/i.test(f.name)).length, 2); assert.match(notes, /hidden 3D model was left out/); assert.match(notes, /scaled 3D model was written at its own size/);
  assert.match(WaffleTranslators.export("altium", project, {scope: "project"}).details.diagnostics.join("\n"), /body\.step was not found in a KiCad 3D model folder/);
}
{ // In the footprint editor each model is a body.
  const whole = filled(project), fp = defOf(whole, "U1").footprint; fp.model3d ||= defOf(whole, "U1").model3d;
  const was = drawn(whole, "U1"); delete defOf(whole, "U1").model3d;
  WaffleFootprintEditor.updateBody3d(fp, 0, {identifier: "Body"});
  assert.deepEqual([fp.bodies3d.length, fp.model3d.more], [4, undefined]);
  const now = drawn(whole, "U1"); assert.equal(now.length, 3); now.forEach((b, k) => near(b, was[k], 1e-3, "body " + k));
  // It lists them all before the first edit too, and removes the one that is meant.
  const fresh = () => { const p = filled(project), d = defOf(p, "U1"); d.footprint.model3d ||= d.model3d; delete d.model3d; return [p, d.footprint]; }, E = WaffleFootprintEditor;
  const [cut, less] = fresh(), listed = E.listBodies3d(less);
  assert.deepEqual(listed.map(b => [b.body.identifier, !!b.stepText, b.body.hidden]), [["body", true, undefined], ["lid", true, undefined], ["lid", true, undefined], ["tall", true, true]]);
  assert.equal(E.removeBody3d(less, 4), false); assert.equal(E.removeBody3d(less, 0), true);
  assert.deepEqual([less.bodies3d.length, less.bodyModels.length, less.model3d.file, less.model3d.link, less.model3d.scale], [3, 2, "lid.step", "${KIPRJMOD}/parts/lid.step", [2, 2, 2]]);
  drawn(cut, "U1").forEach((b, k) => near(b, was[k + 1], 1e-3, "left " + k));
  for (let n = 3; n; n--) E.removeBody3d(less, 0);
  assert.deepEqual([less.model3d, less.bodies3d, less.bodyModels], [undefined, undefined, undefined]);
  // A file that the project's folder keeps stays the file of its body.
  const stored = {pads: [], shapes: [], model3d: {file: "own.step", model: {sha256: "a".repeat(64), byteLength: 9}, offset: [0, 0, 0], rotation: [0, 0, 0]}};
  E.updateBody3d(stored, 0, {dz: 1}); assert.deepEqual([stored.bodies3d[0].modelId, stored.bodyModels[0].model], [stored.bodyModels[0].id, stored.model3d.model]);
  // Hidden and scaled bodies are what hidden and scaled models are: not shown, and told of in an Altium file.
  const [edited, fp2] = fresh(), altium = p => { const out = WaffleTranslators.export("altium", p, {scope: "project"}), lib = WaffleTranslators.export("altium", p, {scope: "pcblib"}); return [out, lib].map(o => [o.files.filter(f => /\.step$/i.test(f.name)).length, (o.details.diagnostics || o.details.warnings).filter(n => /hidden|scaled/.test(n))]); };
  const before = altium(edited); E.updateBody3d(fp2, 0, {identifier: "x"}); assert.deepEqual(altium(edited), before); assert.ok(before.every(([, notes]) => notes.length === 2), JSON.stringify(before));
  const [dark, fp3] = fresh(); fp3.model3d.hidden = true; fp3.model3d.more = [];
  const shown = () => { const m = S.model(dark, pcb(dark), {copper: false, silk: false}); return [m.parts.filter(p => p.ref === "U1").length, m.missing.filter(p => p.ref === "U1").map(p => p.reason)]; };
  assert.deepEqual(shown(), [0, ["no 3D body"]]); E.updateBody3d(fp3, 0, {identifier: "x"}); assert.deepEqual(shown(), [0, ["no 3D body"]]);
}
require("../support/async-suite.cjs")(async () => { // A body drawn from the footprint stands in for a part only when none of its models is there, whoever reads the files.
  const BODY = "${KICAD10_3DMODEL_DIR}/Own.3dshapes/body.step", LID = "${KIPRJMOD}/parts/lid.step", kinds = m => m.parts.filter(p => p.ref === "U1").map(p => p.source);
  for (const [has, want, note] of [[[LID], ["model", "model"], /body\.step.*The part's other models are shown/], [[BODY], ["model"], /lid\.step.*The part's other models are shown/], [[], ["generated"], /stands in for it/]]) {
    const found = Object.fromEntries(has.map(k => [k, FILES[k]])), here = filled(project, found), o = {copper: false, silk: false}, now = S.model(here, pcb(here), o);
    assert.deepEqual(kinds(now), want); assert.ok(now.notes.some(n => note.test(n)), now.notes.join("\n"));
    const later = S.model(project, doc, {...o, deferBodyModels: true, deferNativeModels: true}), sent = new Map();
    for (const {model} of later.parts) if (model?.asset) { const a = model.asset; if (!sent.has(a)) sent.set(a, found[a.link] ? {...a, stepText: found[a.link]} : {...a, fault: a.link + " is gone"}); model.asset = sent.get(a); }
    await S.resolveBodyGeometry(later, {format: "step"}, WaffleSTEPImport.decodeAsset, null);
    assert.deepEqual(kinds(later), want); assert.ok(later.notes.some(n => note.test(n)), later.notes.join("\n"));
    const solid = WaffleCollision3D.bodies(pcb(here), new Map(here.library.map(d => [d.id, d])), {project: here}).list.filter(b => b.ref === "U1");
    assert.deepEqual(solid.map(b => b.source), want);
  }
  // Also beside a model that the project itself holds.
  const mixed = filled(project, {[LID]: FILES[LID]}), later = S.model(mixed, pcb(mixed), {copper: false, silk: false, deferBodyModels: true, deferNativeModels: true}), lost = p => p.model?.asset?.link === BODY;
  assert.ok(later.parts.some(p => lost(p) || p.model?.text)); assert.deepEqual(kinds({parts: S.standIn(later.parts, lost)}), ["model", "model"]);

  // Regressions: backslash links, ${KIPRJMOD}/<subdir>/ after Footprint Editor edits, MCAD bounds on waffle/model3d,
  // cloneModels() carrying model3d.more bodyModels, non-uniformly scaled empty-bbox STEP, and learn() stamp idempotency.
  assert.equal(WafflePartBody.linkOf({file: "${KICAD8_3DMODEL_DIR}\\R.3dshapes\\R.step"}), "${KICAD8_3DMODEL_DIR}/R.3dshapes/R.step", "linkOf normalizes backslashes");
  assert.equal(WafflePartBody.isProjectLink("${kiprjmod}/sub/b.step"), true, "isProjectLink is case-insensitive");
  {
    const subP = JSON.parse(JSON.stringify(project)), subDef = defOf(subP, "U1");
    subDef.footprint.model3d = {file: "b.step", link: "${KIPRJMOD}/sub/b.step", offset: [0, 0, 0], rotation: [0, 0, 0]};
    delete subDef.model3d; delete subDef.footprint.bodies3d; delete subDef.footprint.bodyModels;
    WaffleFootprintEditor.updateBody3d(subDef.footprint, 0, {dz: 1});
    const kc = WaffleTranslators.export("kicad", subP, {scope: "document", documentId: pcb(subP).id});
    assert.ok(kc.files[0].text.includes('(model "${KIPRJMOD}/sub/b.step"'), "KiCad re-export preserves ${KIPRJMOD}/<subdir>/ after Footprint Editor edit");
  }
  {
    const edP = filled(project), edDef = defOf(edP, "U1");
    edDef.footprint.model3d ||= edDef.model3d; delete edDef.model3d;
    WaffleFootprintEditor.updateBody3d(edDef.footprint, 0, {dz: 0});
    const snap = WaffleMCAD.snapshot(edP, pcb(edP)), u1 = snap.parts.find(o => o.ref === "U1");
    // Real STEP height matches TOP (~6.32 mm), NOT the fake 2 mm envelope height.
    assert.ok(u1 && Math.abs(u1.height - TOP) < 0.05, "MCAD snapshot measures real STEP bounds after Footprint Editor waffle/model3d edit, got " + u1?.height);
    const drops = WaffleDropData.attach(edP, edDef, {file: "new.step", stepText: box(2, 2, 2), offset: [0, 0, 0], rotation: [0, 0, 0]});
    assert.ok(drops.some(r => r.path.join(".") === "footprint.bodyModels" && r.after === undefined), "drop-data clears orphaned footprint.bodyModels");
  }
  {
    const src = defOf(project, "U1"), dst = {id: "dst", name: "Dst", footprint: {name: "Dst", pads: [], shapes: []}};
    WafflePartBody.cloneModels(src, dst);
    assert.ok(dst.model3d?.more?.length >= 2 && dst.footprint.bodyModels?.length >= 2, "cloneModels carries bodyModels referenced by model3d.more");
  }
  {
    const emptyStep = box(1, 1, 1).replace(/ADVANCED_FACE\([^;]+;/g, "CARTESIAN_POINT('',(0.,0.,0.));");
    const ep = Waffle.project("EmptyScale", []), ed = Waffle.sheet("pcb", "B");
    ed.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
    ep.library = [{id: "e", name: "E", prefix: "U", footprint: {name: "E", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1}], shapes: [],
      model3d: {file: "e.step", stepText: emptyStep, offset: [0, 0, 0], rotation: [0, 0, 0], scale: [2, 1, 1]}}}];
    ed.items = [{id: "p1", kind: "part", def: "e", ref: "U1", x: 10, y: 10, angle: 0, layer: "Top"}];
    ep.documents = [ed];
    const em = S.model(ep, ed, {copper: false, silk: false});
    S.step(em, {deterministic: true});
    assert.ok(em.notes.some(n => /has no drawable extents/.test(n)) && !em.notes.some(n => /box of its size stands in/.test(n)), "non-uniform empty-bbox STEP emits truthful note");
  }
  {
    const PM = WafflePartModels, SI = WaffleSTEPImport, k = "${KIPRJMOD}/parts/idem.step";
    PM.learn([{key: k, drop: true}], SI);
    assert.equal(PM.learn([{key: k, stamp: "1/a", text: box(3)}], SI), true);
    const lc = PM.learnt();
    assert.equal(PM.learn([{key: k, stamp: "1/a", text: box(3)}], SI), false, "learn() is idempotent on identical stamp");
    assert.equal(PM.learnt(), lc, "unchanged stamp does not bump learntCount");
    assert.equal(PM.learn([{key: k, stamp: "1/b", text: box(5)}], SI), true, "changed stamp updates shape in place");
  }
  { // Native libraryFolderStat stamp parity & find() preserving seen's announced stamp until look().
    const store = new Map();
    const prevLS = globalThis.localStorage, prevHost = globalThis.WaffleHost, prevDispatch = globalThis.dispatchEvent, prevCE = globalThis.CustomEvent;
    if (!globalThis.localStorage) globalThis.localStorage = {getItem: k => store.get(k) ?? null, setItem: (k, v) => { store.set(k, String(v)); }, removeItem: k => { store.delete(k); }};
    for (const m of ["theme", "kicad-models"]) require(appFile(m + ".js"));
    let file = {exists: true, size: 12, mtime: 1000, data: "SVNPLTEwMzAzLTIxOw=="}, reads = 0, stats = 0, events = [];
    globalThis.WaffleHost = {
      async chooseLibraryFolder() { return {grant: "stat-grant", name: "NativeModels"}; },
      async libraryFolderRead() { reads++; return file.exists ? [{data: file.data}] : [{}]; },
      async libraryFolderStat() { stats++; return [file.exists ? {exists: true, size: file.size, mtime: file.mtime} : {exists: false}]; }
    };
    globalThis.CustomEvent ||= class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
    globalThis.dispatchEvent = e => { events.push(e); return true; };
    try {
      const K = WaffleKiCadModels, link = "${KIPRJMOD}/parts/native.step";
      await K.choose("KIPRJMOD", "p-stat");
      events.length = 0; reads = 0; stats = 0;
      const first = (await K.find(link, "p-stat")).stamp, at = K.changes();
      assert.equal(reads, 1); assert.equal(stats, 1);
      // Unchanged file: look() uses libraryFolderStat only, produces the exact same stamp, and never false-positives.
      assert.deepEqual(await K.look(), {changed: false, links: []});
      assert.equal(reads, 1, "look() with libraryFolderStat does not call libraryFolderRead");
      assert.equal(stats, 2);
      assert.deepEqual([K.changes(), events.length], [at, 0], "unchanged native statOnly matches find() stamp");
      // Replaced file: find() reads new stamp without overwriting seen's announced stamp or emitting events; look() still detects it.
      file = {exists: true, size: 15, mtime: 2000, data: "SVNPLTEwMzAzLTIxO05FVw=="};
      const second = (await K.find(link, "p-stat")).stamp;
      assert.notEqual(second, first);
      assert.deepEqual([K.changes(), events.length], [at, 0], "find() never emits or bumps changes()");
      assert.deepEqual(await K.look(), {changed: true, links: [link]}, "look() detects replacement even after find() already read it");
      assert.equal(K.changes(), at + 1);
      assert.equal(events.length, 1);
      assert.equal(events[0].type, "atrium-kicad-models-refresh");
      assert.deepEqual(events[0].detail, {links: [link]});
      // Subsequent look() is quiet again.
      assert.deepEqual(await K.look(), {changed: false, links: []});
      assert.equal(K.changes(), at + 1);
      // File removed -> find() rejects without clobbering announced stamp -> look() announces removal.
      file = {exists: false, size: 0, mtime: 0, data: ""};
      await assert.rejects(K.find(link, "p-stat"), /There is no such file/);
      assert.deepEqual(await K.look(), {changed: true, links: [link]});
      assert.equal(K.changes(), at + 2);
      assert.deepEqual(await K.look(), {changed: false, links: []});
      // File restored -> find() reads -> look() announces restoration.
      file = {exists: true, size: 15, mtime: 3000, data: "SVNPLTEwMzAzLTIxO05FVw=="};
      await K.find(link, "p-stat");
      assert.deepEqual(await K.look(), {changed: true, links: [link]});
      assert.equal(K.changes(), at + 3);
      for (const [key] of K.list()) await K.remove(key);
    } finally {
      globalThis.WaffleHost = prevHost;
      globalThis.dispatchEvent = prevDispatch;
      if (prevCE === undefined) delete globalThis.CustomEvent; else globalThis.CustomEvent = prevCE;
      if (prevLS === undefined) delete globalThis.localStorage; else globalThis.localStorage = prevLS;
    }
  }
  console.log("PASS kicad-3d-models: links, several models, scale, visibility and files, in the scene, STEP, heights, KiCad and Altium");
});
