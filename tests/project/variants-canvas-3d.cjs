"use strict";
// Variant canvas preview, 3D model/height swap, and BOM optimiser variant-scoped apply.
const assert = require("node:assert/strict"), {loadApp, withGlobals, boardOf, defsOf} = require("../support/project-test.cjs");
loadApp("@fab", "canvas", "step-export", "part-choices", "bom-optimiser"); const A = Waffle, V = WaffleVariants, B = WaffleBOM, O = WaffleBOMOptimiser, S = WaffleSTEP, C = WaffleCanvas;
const makeStepSolid = (name, w, h) => {
  const p = A.project(name, []), b = boardOf(p); b.outline = [[0, 0], [w, 0], [w, h], [0, h]]; return S.build(p, b, {components: false, copper: false, silk: false, mask: false}).data;
};
const STEP_A = makeStepSolid("ModelA", 1.6, .8), STEP_B = makeStepSolid("ModelB", 2, 1.2), STEP_ITEM = makeStepSolid("ModelItem", 1.2, .6);
const tplRes = WaffleParts.example().library.find(d => d.id === "std-r");
const makeRes = (id, name, value, parameters, extra = {}) => {
  const d = Object.assign(A.clone(tplRes), {id, name, value, parameters}); d.footprint.name = "R_0603"; delete d.model3d; delete d.footprint.model3d; return Object.assign(d, extra);
};
const baseRes = makeRes("def-r-base", "R_BASE_0603", "10k", {Tolerance: "5%", Height: "0.6mm"}, {model3d: {stepText: STEP_A, offset: [0, 0, 0], rotation: [0, 0, 0]}});
const altRes = makeRes("def-r-alt", "R_POWER_ALT", "4.7k", {Tolerance: "1%", Manufacturer: "Vishay", "Manufacturer Part Number": "VISHAY-4K7"}, {
  symbol: {pins: [{number: "1", name: "1", x: -12.7, y: 0}, {number: "2", name: "2", x: 12.7, y: 0}],
    shapes: [{kind: "path", style: "body", closed: true, points: [[-10, -4], [10, -4], [10, 4], [-10, 4]]}]}, model3d: {stepText: STEP_B, offset: [0, 0, 0], rotation: [0, 0, 0]}
});
const tallBoxRes = makeRes("def-r-tallbox", "R_TALL_BOX", "2.2k", {Height: "5.0mm"}), plainRes = makeRes("def-r-plain", "R_PLAIN_0603", "10k 5%", {Height: "0.5mm"});
const proj = A.project("Variant Preview Test", [baseRes, altRes, tallBoxRes, plainRes]), [sch, brd] = proj.documents, defs = defsOf(proj);
brd.outline = [[0, 0], [40, 0], [40, 20], [0, 20]];
const place = (ref, def, x, y, value, params) => {
  const link = "link-" + ref, s = A.instantiate(proj, def, [x, y], 0, {ref, link, value: value ?? def.value}); if (params) s.parameters = {...params};
  const b = Object.assign(A.instantiate(proj, def, [x, y], 0, {ref, link, value: value ?? def.value}), {layer: "Top"}); sch.items.push(s); brd.items.push(b); return {s, b, link};
};
const r1 = place("R1", baseRes, 10, 10, "10k"), r2 = place("R2", plainRes, 20, 10, "10k 5%");
const r3 = place("R3", plainRes, 30, 10, "10 kΩ", {Tolerance: "1%", Manufacturer: "Yageo", "Manufacturer Part Number": "RC0603FR-0710KL"}); const r4 = place("R4", plainRes, 35, 10, "1k");
const vHi = V.create(proj, {name: "HiPower"}), vTall = V.create(proj, {name: "TallBox"}), vProto = V.create(proj, {name: "Proto"});
V.setParts(proj, vHi.id, [r1.link], {alternate: {def: altRes.id, value: "4.7k 1%"}}); V.setParts(proj, vHi.id, [r4.link], {fitted: false});
V.setParts(proj, vTall.id, [r2.link], {alternate: {def: tallBoxRes.id}}); V.setParts(proj, vTall.id, [r3.link], {params: {Height: "3.2mm"}});
V.setParts(proj, vProto.id, [r1.link, r4.link], {fitted: false}); V.setParts(proj, vProto.id, [r2.link], {alternate: {value: "10k 5%"}}); A.validate(proj);

// 1. Canvas preview, non-mutating projection, displayPair cache & signature invalidation
{
  assert.equal(V.signature(proj), ""); V.setActive(proj, vHi.id); const sigHi = V.signature(proj); assert.ok(sigHi.startsWith(vHi.id + ":") && sigHi === V.signature(proj));
  const p1 = V.displayPair(proj, sch, r1.s, defs, baseRes); assert.equal(p1, V.displayPair(proj, sch, r1.s, defs, baseRes));
  assert.deepEqual([r1.s.value, r1.s.def, p1.item.value, p1.item.def, p1.item.parameters["Manufacturer Part Number"], p1.def.id,
    V.displayItem(proj, sch, r1.s, defs).def, V.displayDef(proj, sch, r1.s, defs, baseRes).id,
    V.displayItem(proj, brd, r1.b, defs).value, V.displayItem(proj, brd, r1.b, defs).def, V.displayDef(proj, brd, r1.b, defs, baseRes).id],
    ["10k", baseRes.id, "4.7k 1%", altRes.id, "VISHAY-4K7", altRes.id, altRes.id, altRes.id, "4.7k 1%", baseRes.id, baseRes.id]);
  const recordRender = (doc, project) => {
    const texts = [], xs = [], stack = []; let tx = 0, ty = 0;
    const ops = {save() { stack.push([tx, ty]); }, restore() { [tx, ty] = stack.pop() || [0, 0]; }, translate(x, y) { tx += x; ty += y; },
      setTransform() { tx = 0; ty = 0; }, moveTo(x) { xs.push(tx + x); }, lineTo(x) { xs.push(tx + x); },
      rect(x, y, w) { xs.push(tx + x, tx + x + w); }, measureText: t => ({width: String(t).length * 6}), fillText(t) { texts.push(String(t)); }};
    const ctx = new Proxy(ops, {get: (t, k) => k in t ? t[k] : () => {}}); C.schematicArtwork.prepare();
    for (const item of doc.items) C.schematicArtwork.draw(ctx, item, doc, defs, 10, {project}, false);
    return withGlobals({WaffleNavHost: {project: () => project}}, () => ({texts, minX: Math.min(...xs), maxX: Math.max(...xs), r1Box: C.schematicArtwork.box(r1.s, doc, defs)}));
  };
  V.setActive(proj, null); const basePaint = recordRender(sch, proj); V.setActive(proj, vHi.id); const hiPaint = recordRender(sch, proj);
  assert.ok(basePaint.texts.includes("10k") && !basePaint.texts.includes("4.7k 1%") && hiPaint.texts.includes("4.7k 1%") && hiPaint.minX <= .1 && basePaint.minX > 2);
  assert.ok((hiPaint.r1Box[2] - hiPaint.r1Box[0]) > (basePaint.r1Box[2] - basePaint.r1Box[0]) + 5);
  V.setActive(proj, vTall.id); assert.notEqual(V.signature(proj), sigHi); V.setActive(proj, vHi.id); V.setParts(proj, vHi.id, [r1.link], {alternate: {def: altRes.id, value: "5.1k 1%"}});
  const sig3 = V.signature(proj), p3 = V.displayPair(proj, sch, r1.s, defs, baseRes); assert.ok(sig3 !== sigHi && p3 !== p1 && p3.item.value === "5.1k 1%");
  vHi.parts[r1.link] = {alternate: {def: altRes.id, value: "6.8k 1%"}}; const sig4 = V.signature(proj);
  assert.ok(sig4 !== sig3 && V.displayPair(proj, sch, r1.s, defs, baseRes).item.value === "6.8k 1%");
  vHi.parts = {...vHi.parts, [r1.link]: {alternate: {def: altRes.id, value: "4.7k 1%"}}}; assert.notEqual(V.signature(proj), sig4); V.setActive(proj, null);
}

// 2. 3D model & height swap
{
  const partOf = (m, ref) => m.parts.find(p => p.ref === ref), mBase = S.model(proj, brd, {variant: null});
  assert.deepEqual([partOf(mBase, "R1").source, partOf(mBase, "R1").model.text, partOf(mBase, "R2").source, partOf(mBase, "R2").height, partOf(mBase, "R3").height],
    ["model", STEP_A, "generated", .5, .5]);
  r1.b.model3d = {stepText: STEP_ITEM, offset: [0, 0, 0], rotation: [0, 0, 0]};
  try {
    const mHi = S.model(proj, brd, {variant: vHi.id});
    assert.deepEqual([partOf(S.model(proj, brd, {variant: null}), "R1").model.text, partOf(mHi, "R1").source, partOf(mHi, "R1").model.text, partOf(mHi, "R1").def,
      partOf(mHi, "R1").value, partOf(mHi, "R4")], [STEP_ITEM, "model", STEP_B, altRes.id, "4.7k 1%", undefined]);
  } finally { delete r1.b.model3d; }
  const appliedHi = V.forOutput(proj, vHi.id), appBrd = boardOf(appliedHi), mTall = S.model(proj, brd, {variant: vTall.id});
  assert.deepEqual([partOf(S.model(appliedHi, appBrd), "R1").model.text, appBrd.items.find(i => i.ref === "R1").def,
    partOf(mTall, "R2").source, partOf(mTall, "R2").height, partOf(mTall, "R3").height], [STEP_B, baseRes.id, "generated", 5, 3.2]);
  const sBase = V.modelSignature(proj, brd, null), sHi = V.modelSignature(proj, brd, vHi.id), sTall = V.modelSignature(proj, brd, vTall.id);
  assert.ok(sBase === "" && sHi !== sBase && sTall !== sHi); assert.deepEqual([V.modelDef(proj, r1.b, defs, vHi.id)?.id, V.modelDef(proj, r1.b, defs, null)], [altRes.id, null]);
}

// 3. BOM Optimiser: variant-aware analysis, checks, report & variant-scoped apply
{
  assert.notEqual(O.contentKey(B.collect(proj, {source: "schematic", variant: null})), O.contentKey(B.collect(proj, {source: "schematic", variant: vProto.id})));
  const anBase = O.analyse(proj, {source: "schematic", variant: null}), baseCheck = anBase.checks.find(c => c.id === "variants");
  assert.ok(anBase.variant === null && anBase.summary.parts === 4 && baseCheck && ["HiPower", "TallBox", "Proto"].every(n => baseCheck.items.some(i => i.text.includes(n))));
  const anProto = O.analyse(proj, {source: "schematic", variant: vProto.id}), rep = O.report(proj, anProto);
  assert.deepEqual([anProto.variant?.name, anProto.summary.parts, rep.variant], ["Proto", 2, "Proto"]);
  assert.ok(anProto.checks.find(c => c.id === "variants")?.title.includes("Proto") && B.csv(rep).includes("Variant,Proto"));
  const merge = anProto.proposals.find(p => p.type === "merge" && p.applicable); assert.ok(merge && merge.changes.every(c => c.variant === vProto.id));
  const baseR2Before = r2.s.value, res = O.apply(proj, anProto, [merge.id]); assert.ok(res.changed >= 1 && res.parts >= 1);
  assert.deepEqual([r2.s.value, r2.b.value, vProto.parts[r2.link]?.alternate?.value, vProto.parts[r2.link]?.params?.Tolerance,
    vProto.parts[r2.link]?.params?.["Manufacturer Part Number"], O.analyse(proj, {source: "schematic", variant: vProto.id}).summary.lineItems],
    [baseR2Before, baseR2Before, "10 kΩ", "1%", "RC0603FR-0710KL", 1]);
  assert.throws(() => O.apply(proj, anProto, [merge.id]), /changed since the analysis/i);
}
console.log("variants-canvas-3d: ok");
