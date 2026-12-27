"use strict";
// The 3D models that a KiCad board names: one that KiCad finds in a folder of its own (a link), and a footprint with several,
// each with its pose, scale and visibility. A board of the suite's own is read, saved and opened again, and what comes out is measured:
// the scene, STEP, GLB, heights, the KiCad files (read again) and the Altium ones.
const assert = require("node:assert/strict");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
const {appFile} = require("../support/app-source-paths.cjs");
for (const n of ["model", "parts", "sch-objects", "hierarchy", "spatial", "board-shape", "board-shape-editing", "board-shape-sources", "altium-rules", "pcb-draw", "component-classes", "query", "rules", "project-rules",
  "pcb-pours", "pcb-appearance", "stackup", "viastack", "rigid-flex", "polygon-pour", "pcb-text", "bom", "altium-ids", "source-file", "sexpr", "sch-import", "pcb-import", "import-kicad", "library-import-kicad", "import-easyeda-log", "import-easyeda",
  "import-link", "io", "translator-table", "translator-registry", "translator-provenance", "translator-adapters", "translator-exports", "translator-manufacturing", "translators", "zip", "fab-outputs", "variants", "step-import", "step-export", "part-models",
  "kicad-export", "kicad-library-export", "altium-export", "altium-library-export", "design-query-record", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "view3d-edit", "board-edit", "library-store", "library-panel", "footprint-editor"]) require(appFile(n + ".js"));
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
  assert.deepEqual(M.wanted(project, [doc]).map(r => r.link).sort(), Object.keys(FILES).sort());
  M.learn(Object.entries(FILES).map(([key, text]) => ({key, text})), WaffleSTEPImport);
  near([high(project).height], [TOP], 1e-3); assert.equal(M.wanted(project, [doc]).length, 0);
  M.forget({documents: [], library: []});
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
}
console.log("PASS kicad-3d-models: links, several models, scale, visibility and files, in the scene, STEP, heights, KiCad and Altium");
