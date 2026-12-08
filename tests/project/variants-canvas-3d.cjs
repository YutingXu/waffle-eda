"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const name of [
  "model", "parts", "board-shape", "pcb-appearance", "stackup",
  "variants", "canvas", "step-export", "zip", "part-choices", "bom", "bom-optimiser"
]) require(appFile(name + ".js"));

const A = Waffle, V = WaffleVariants, B = WaffleBOM, O = WaffleBOMOptimiser, S = WaffleSTEP, C = WaffleCanvas;

function makeStepSolid(name, w, h) {
  const p = A.project(name, []), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [w, 0], [w, h], [0, h]];
  return S.build(p, b, {components: false, copper: false, silk: false, mask: false}).data;
}
const STEP_A = makeStepSolid("ModelA", 1.6, 0.8);
const STEP_B = makeStepSolid("ModelB", 2.0, 1.2);
const STEP_ITEM = makeStepSolid("ModelItem", 1.2, 0.6);

const tplRes = WaffleParts.example().library.find(d => d.id === "std-r");
function makeRes(id, name, value, parameters, extra = {}) {
  const d = A.clone(tplRes);
  Object.assign(d, {id, name, value, parameters});
  d.footprint.name = "R_0603";
  delete d.model3d;
  delete d.footprint.model3d;
  return Object.assign(d, extra);
}
const baseRes = makeRes("def-r-base", "R_BASE_0603", "10k", {Tolerance: "5%", Height: "0.6mm"},
  {model3d: {stepText: STEP_A, offset: [0, 0, 0], rotation: [0, 0, 0]}});
const altRes = makeRes("def-r-alt", "R_POWER_ALT", "4.7k",
  {Tolerance: "1%", Manufacturer: "Vishay", "Manufacturer Part Number": "VISHAY-4K7"}, {
    symbol: {
      pins: [{number: "1", name: "1", x: -12.7, y: 0}, {number: "2", name: "2", x: 12.7, y: 0}],
      shapes: [{kind: "path", style: "body", closed: true, points: [[-10, -4], [10, -4], [10, 4], [-10, 4]]}]
    },
    model3d: {stepText: STEP_B, offset: [0, 0, 0], rotation: [0, 0, 0]}
  });
const tallBoxRes = makeRes("def-r-tallbox", "R_TALL_BOX", "2.2k", {Height: "5.0mm"});
const plainRes = makeRes("def-r-plain", "R_PLAIN_0603", "10k 5%", {Height: "0.5mm"});

const proj = A.project("Variant Preview Test", [baseRes, altRes, tallBoxRes, plainRes]);
const [sch, brd] = proj.documents;
const defs = new Map(proj.library.map(d => [d.id, d]));
brd.outline = [[0, 0], [40, 0], [40, 20], [0, 20]];

function place(ref, def, x, y, value, params) {
  const link = "link-" + ref;
  const s = A.instantiate(proj, def, [x, y], 0, {ref, link, value: value ?? def.value});
  if (params) s.parameters = {...params};
  const b = A.instantiate(proj, def, [x, y], 0, {ref, link, value: value ?? def.value});
  b.layer = "Top";
  sch.items.push(s); brd.items.push(b);
  return {s, b, link};
}
const r1 = place("R1", baseRes, 10, 10, "10k");
const r2 = place("R2", plainRes, 20, 10, "10k 5%");
const r3 = place("R3", plainRes, 30, 10, "10 kΩ", {Tolerance: "1%", Manufacturer: "Yageo", "Manufacturer Part Number": "RC0603FR-0710KL"});
const r4 = place("R4", plainRes, 35, 10, "1k");

const vHi = V.create(proj, {name: "HiPower"});
V.setParts(proj, vHi.id, [r1.link], {alternate: {def: altRes.id, value: "4.7k 1%"}});
V.setParts(proj, vHi.id, [r4.link], {fitted: false});

const vTall = V.create(proj, {name: "TallBox"});
V.setParts(proj, vTall.id, [r2.link], {alternate: {def: tallBoxRes.id}});
V.setParts(proj, vTall.id, [r3.link], {params: {Height: "3.2mm"}});

const vProto = V.create(proj, {name: "Proto"});
V.setParts(proj, vProto.id, [r1.link, r4.link], {fitted: false});
V.setParts(proj, vProto.id, [r2.link], {alternate: {value: "10k 5%"}});

A.validate(proj);

// ============================================================================
// 1. Canvas preview, non-mutating projection, displayPair cache & signature invalidation
// ============================================================================
{
  assert.equal(V.signature(proj), "", "base design has empty variant signature");
  V.setActive(proj, vHi.id);
  const sigHi = V.signature(proj);
  assert.ok(sigHi.startsWith(vHi.id + ":") && sigHi === V.signature(proj));
  assert.deepEqual([r1.s.value, r1.s.def], ["10k", baseRes.id], "activating variant must not mutate base item");

  const p1 = V.displayPair(proj, sch, r1.s, defs, baseRes);
  assert.equal(p1, V.displayPair(proj, sch, r1.s, defs, baseRes), "displayPair caches {item, def}");
  assert.deepEqual([p1.item.value, p1.item.def, p1.item.parameters["Manufacturer Part Number"], p1.def.id],
    ["4.7k 1%", altRes.id, "VISHAY-4K7", altRes.id]);
  assert.equal(V.displayItem(proj, sch, r1.s, defs).def, altRes.id);
  assert.equal(V.displayDef(proj, sch, r1.s, defs, baseRes).id, altRes.id);

  // PCB never swaps footprint/copper def, but projects alternate value/params.
  assert.deepEqual([V.displayItem(proj, brd, r1.b, defs).value, V.displayItem(proj, brd, r1.b, defs).def, V.displayDef(proj, brd, r1.b, defs, baseRes).id],
    ["4.7k 1%", baseRes.id, baseRes.id]);

  // Render schematic to a Proxy 2D context and verify alternate value, wider geometry & objectBox.
  function recordRender(doc, project) {
    const texts = [], xs = [], stack = [];
    let tx = 0, ty = 0;
    const ops = {
      save() { stack.push([tx, ty]); }, restore() { [tx, ty] = stack.pop() || [0, 0]; },
      translate(x, y) { tx += x; ty += y; }, setTransform() { tx = 0; ty = 0; },
      moveTo(x) { xs.push(tx + x); }, lineTo(x) { xs.push(tx + x); },
      rect(x, y, w) { xs.push(tx + x, tx + x + w); },
      measureText(t) { return {width: String(t).length * 6}; }, fillText(t) { texts.push(String(t)); }
    };
    const ctx = new Proxy(ops, {get: (t, k) => k in t ? t[k] : () => {}});
    C.schematicArtwork.prepare();
    for (const item of doc.items) C.schematicArtwork.draw(ctx, item, doc, defs, 10, {project}, false);
    const prevHost = globalThis.WaffleNavHost;
    globalThis.WaffleNavHost = {project: () => project};
    try { return {texts, minX: Math.min(...xs), maxX: Math.max(...xs), r1Box: C.schematicArtwork.box(r1.s, doc, defs)}; }
    finally { globalThis.WaffleNavHost = prevHost; }
  }

  V.setActive(proj, null);
  const basePaint = recordRender(sch, proj);
  assert.ok(basePaint.texts.includes("10k") && !basePaint.texts.includes("4.7k 1%"));

  V.setActive(proj, vHi.id);
  const hiPaint = recordRender(sch, proj);
  assert.ok(hiPaint.texts.includes("4.7k 1%"));
  assert.ok(hiPaint.minX <= 0.1 && basePaint.minX > 2, "wider alternate symbol drawn on canvas");
  assert.ok((hiPaint.r1Box[2] - hiPaint.r1Box[0]) > (basePaint.r1Box[2] - basePaint.r1Box[0]) + 5);

  // Cache invalidation: variant switch, setParts, direct entry mutation, v.parts replacement.
  V.setActive(proj, vTall.id);
  assert.notEqual(V.signature(proj), sigHi);
  V.setActive(proj, vHi.id);
  V.setParts(proj, vHi.id, [r1.link], {alternate: {def: altRes.id, value: "5.1k 1%"}});
  const sig3 = V.signature(proj), p3 = V.displayPair(proj, sch, r1.s, defs, baseRes);
  assert.ok(sig3 !== sigHi && p3 !== p1 && p3.item.value === "5.1k 1%");
  vHi.parts[r1.link] = {alternate: {def: altRes.id, value: "6.8k 1%"}};
  const sig4 = V.signature(proj);
  assert.ok(sig4 !== sig3 && V.displayPair(proj, sch, r1.s, defs, baseRes).item.value === "6.8k 1%");
  vHi.parts = {...vHi.parts, [r1.link]: {alternate: {def: altRes.id, value: "4.7k 1%"}}};
  assert.notEqual(V.signature(proj), sig4, "replacing v.parts object invalidates signature");
  V.setActive(proj, null);
}

// ============================================================================
// 2. 3D model & height swap (STEP export, item.model3d precedence, forOutput, cache sig)
// ============================================================================
{
  const partOf = (m, ref) => m.parts.find(p => p.ref === ref);
  const mBase = S.model(proj, brd, {variant: null});
  assert.deepEqual([partOf(mBase, "R1").source, partOf(mBase, "R1").model.text], ["model", STEP_A]);
  assert.deepEqual([partOf(mBase, "R2").source, partOf(mBase, "R2").height, partOf(mBase, "R3").height], ["generated", 0.5, 0.5]);

  // Variant altDef.model3d beats item-level i.model3d; R4 omitted when not fitted.
  r1.b.model3d = {stepText: STEP_ITEM, offset: [0, 0, 0], rotation: [0, 0, 0]};
  try {
    assert.equal(partOf(S.model(proj, brd, {variant: null}), "R1").model.text, STEP_ITEM, "base uses item-level model3d");
    const mHi = S.model(proj, brd, {variant: vHi.id});
    assert.deepEqual([partOf(mHi, "R1").source, partOf(mHi, "R1").model.text, partOf(mHi, "R1").def, partOf(mHi, "R1").value],
      ["model", STEP_B, altRes.id, "4.7k 1%"]);
    assert.equal(partOf(mHi, "R4"), undefined, "HiPower omits not-fitted R4 from 3D");
  } finally { delete r1.b.model3d; }

  const appliedHi = V.forOutput(proj, vHi.id), appBrd = appliedHi.documents.find(d => d.kind === "pcb");
  assert.equal(partOf(S.model(appliedHi, appBrd), "R1").model.text, STEP_B);
  assert.equal(appBrd.items.find(i => i.ref === "R1").def, baseRes.id, "PCB copper def stays baseRes");

  const mTall = S.model(proj, brd, {variant: vTall.id});
  assert.deepEqual([partOf(mTall, "R2").source, partOf(mTall, "R2").height, partOf(mTall, "R3").height], ["generated", 5, 3.2]);

  const sigBase3d = V.modelSignature(proj, brd, null), sigHi3d = V.modelSignature(proj, brd, vHi.id), sigTall3d = V.modelSignature(proj, brd, vTall.id);
  assert.ok(sigBase3d === "" && sigHi3d !== sigBase3d && sigTall3d !== sigHi3d);
  assert.deepEqual([V.modelDef(proj, r1.b, defs, vHi.id)?.id, V.modelDef(proj, r1.b, defs, null)], [altRes.id, null]);
}

// ============================================================================
// 3. BOM Optimiser: variant-aware analysis, checks, report & variant-scoped apply
// ============================================================================
{
  assert.notEqual(O.contentKey(B.collect(proj, {source: "schematic", variant: null})),
    O.contentKey(B.collect(proj, {source: "schematic", variant: vProto.id})));

  const anBase = O.analyse(proj, {source: "schematic", variant: null});
  assert.deepEqual([anBase.variant, anBase.summary.parts], [null, 4]);
  const baseVarCheck = anBase.checks.find(c => c.id === "variants");
  assert.ok(baseVarCheck && ["HiPower", "TallBox", "Proto"].every(n => baseVarCheck.items.some(i => i.text.includes(n))));

  const anProto = O.analyse(proj, {source: "schematic", variant: vProto.id});
  assert.deepEqual([anProto.variant?.name, anProto.summary.parts], ["Proto", 2]);
  assert.ok(anProto.checks.find(c => c.id === "variants")?.title.includes("Proto"));

  const rep = O.report(proj, anProto);
  assert.ok(rep.variant === "Proto" && B.csv(rep).includes("Variant,Proto"));

  const merge = anProto.proposals.find(p => p.type === "merge" && p.applicable);
  assert.ok(merge && merge.changes.every(c => c.variant === vProto.id));

  const baseR2Before = r2.s.value;
  const res = O.apply(proj, anProto, [merge.id]);
  assert.ok(res.changed >= 1 && res.parts >= 1);
  assert.deepEqual([r2.s.value, r2.b.value], [baseR2Before, baseR2Before], "base items untouched");
  assert.deepEqual([vProto.parts[r2.link]?.alternate?.value, vProto.parts[r2.link]?.params?.Tolerance,
    vProto.parts[r2.link]?.params?.["Manufacturer Part Number"]], ["10 kΩ", "1%", "RC0603FR-0710KL"]);

  assert.equal(O.analyse(proj, {source: "schematic", variant: vProto.id}).summary.lineItems, 1);
  assert.throws(() => O.apply(proj, anProto, [merge.id]), /changed since the analysis/i);
}

console.log("variants-canvas-3d: ok");
