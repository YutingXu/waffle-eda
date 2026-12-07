"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const name of [
  "model", "parts", "board-shape", "pcb-appearance", "stackup",
  "variants", "canvas", "step-export", "zip", "part-choices", "bom", "bom-optimiser"
]) {
  require(appFile(name + ".js"));
}

const A = Waffle, V = WaffleVariants, B = WaffleBOM, O = WaffleBOMOptimiser, S = WaffleSTEP, C = WaffleCanvas;

// Build two real valid AP214 STEP solids via WaffleSTEP.build so readModel() parses them cleanly.
function makeStepSolid(name, w, h) {
  const p = A.project(name, []);
  const b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [w, 0], [w, h], [0, h]];
  return S.build(p, b, {components: false, copper: false, silk: false, mask: false}).data;
}
const STEP_A = makeStepSolid("ModelA", 1.6, 0.8);
const STEP_B = makeStepSolid("ModelB", 2.0, 1.2);

// Build a clean test project with base resistor, alternate resistor (different symbol + different 3D STEP model),
// and a tall generated-height resistor (no STEP model, explicit 5.0 mm height).
const baseProj = WaffleParts.example();
const baseRes = A.clone(baseProj.library.find(d => d.id === "std-r"));
baseRes.id = "def-r-base";
baseRes.name = "R_BASE_0603";
baseRes.value = "10k";
baseRes.parameters = {Tolerance: "5%", Height: "0.6mm"};
baseRes.footprint.name = "R_0603";
baseRes.model3d = {stepText: STEP_A, offset: [0, 0, 0], rotation: [0, 0, 0]};

// Alternate symbol: wider body box (-10..+10 mm) so objectBox & canvas geometry unmistakably differ.
const altRes = A.clone(baseRes);
altRes.id = "def-r-alt";
altRes.name = "R_POWER_ALT";
altRes.value = "4.7k";
altRes.parameters = {Tolerance: "1%", Manufacturer: "Vishay", "Manufacturer Part Number": "VISHAY-4K7"};
altRes.symbol = {
  pins: [
    {number: "1", name: "1", x: -12.7, y: 0},
    {number: "2", name: "2", x: 12.7, y: 0}
  ],
  shapes: [
    {kind: "path", style: "body", closed: true, points: [[-10, -4], [10, -4], [10, 4], [-10, 4]]}
  ]
};
altRes.model3d = {stepText: STEP_B, offset: [0, 0, 0], rotation: [0, 0, 0]};

// Tall generated-body alternate (no STEP model, explicit 5.0 mm height).
const tallBoxRes = A.clone(baseRes);
tallBoxRes.id = "def-r-tallbox";
tallBoxRes.name = "R_TALL_BOX";
tallBoxRes.value = "2.2k";
tallBoxRes.parameters = {Height: "5.0mm"};
delete tallBoxRes.model3d;
delete tallBoxRes.footprint.model3d;

// Plain generated-body base resistor (no STEP model) for height swap testing.
const plainRes = A.clone(baseRes);
plainRes.id = "def-r-plain";
plainRes.name = "R_PLAIN_0603";
plainRes.value = "10k 5%";
plainRes.parameters = {Height: "0.5mm"};
delete plainRes.model3d;
delete plainRes.footprint.model3d;

const proj = A.project("Variant Preview Test", [baseRes, altRes, tallBoxRes, plainRes]);
const [sch, brd] = proj.documents;
brd.outline = [[0, 0], [40, 0], [40, 20], [0, 20]];

function place(ref, def, x, y, value, params) {
  const link = "link-" + ref;
  const s = A.instantiate(proj, def, [x, y], 0, {ref, link, value: value ?? def.value});
  if (params) s.parameters = {...params};
  const b = A.instantiate(proj, def, [x, y], 0, {ref, link, value: value ?? def.value});
  b.layer = "Top";
  sch.items.push(s);
  brd.items.push(b);
  return {s, b, link};
}

const r1 = place("R1", baseRes, 10, 10, "10k");
const r2 = place("R2", plainRes, 20, 10, "10k 5%");
const r3 = place("R3", plainRes, 30, 10, "10 kΩ", {Tolerance: "1%", Manufacturer: "Yageo", "Manufacturer Part Number": "RC0603FR-0710KL"});
const r4 = place("R4", plainRes, 35, 10, "1k");

// Create 3 variants:
// - "HiPower": R1 swaps to altRes (new symbol + new STEP_B model + value "4.7k 1%"), R4 not fitted.
// - "TallBox": R2 swaps to tallBoxRes (generated 5.0 mm height), R3 overrides Height param to "3.2mm".
// - "Proto": R4 not fitted, R2 overridden to "10k 5%" so it can merge with R3 ("10 kΩ 1%") in the optimiser.
const vHi = V.create(proj, {name: "HiPower"});
V.setParts(proj, vHi.id, [r1.link], {alternate: {def: altRes.id, value: "4.7k 1%"}});
V.setParts(proj, vHi.id, [r4.link], {fitted: false});

const vTall = V.create(proj, {name: "TallBox"});
V.setParts(proj, vTall.id, [r2.link], {alternate: {def: tallBoxRes.id}});
V.setParts(proj, vTall.id, [r3.link], {params: {Height: "3.2mm"}});

const vProto = V.create(proj, {name: "Proto"});
V.setParts(proj, vProto.id, [r1.link], {fitted: false});
V.setParts(proj, vProto.id, [r4.link], {fitted: false});
V.setParts(proj, vProto.id, [r2.link], {alternate: {value: "10k 5%"}});

A.validate(proj);

// ============================================================================
// 1. Canvas preview: alternate value, parameters & alternate symbol (non-mutating)
// ============================================================================
{
  const defs = new Map(proj.library.map(d => [d.id, d]));
  assert.equal(V.signature(proj), "", "base design has empty variant signature");

  // Activate HiPower and check non-mutating projection.
  V.setActive(proj, vHi.id);
  const sigHi = V.signature(proj);
  assert.ok(sigHi.startsWith(vHi.id + ":"), "active variant produces non-empty signature");
  assert.equal(r1.s.value, "10k", "activating variant must not mutate base schematic item value");
  assert.equal(r1.s.def, baseRes.id, "activating variant must not mutate base schematic item def");

  const projSchItem = V.displayItem(proj, sch, r1.s, defs);
  assert.equal(projSchItem.value, "4.7k 1%", "displayItem projects alternate value");
  assert.equal(projSchItem.def, altRes.id, "displayItem projects alternate def on schematic");
  assert.equal(projSchItem.parameters["Manufacturer Part Number"], "VISHAY-4K7", "displayItem projects alternate parameters");

  const projSchDef = V.displayDef(proj, sch, r1.s, defs, baseRes);
  assert.equal(projSchDef.id, altRes.id, "displayDef returns alternate symbol def on schematic");

  // PCB NEVER swaps footprint/copper def, but still projects alternate value/params.
  const projPcbItem = V.displayItem(proj, brd, r1.b, defs);
  assert.equal(projPcbItem.value, "4.7k 1%", "displayItem projects alternate value on PCB");
  assert.equal(projPcbItem.def, baseRes.id, "displayItem keeps base footprint def on PCB");
  const projPcbDef = V.displayDef(proj, brd, r1.b, defs, baseRes);
  assert.equal(projPcbDef.id, baseRes.id, "displayDef never swaps footprint def on PCB");

  // Render schematic to a recording mock 2D context via WaffleCanvas.schematicArtwork.draw and verify
  // alternate value text, wider alternate symbol geometry, and updated objectBox!
  function recordRender(doc, project) {
    const texts = [], xs = [];
    let tx = 0, ty = 0;
    const stack = [];
    const ctx = {
      save() { stack.push([tx, ty]); },
      restore() { [tx, ty] = stack.pop() || [0, 0]; },
      translate(x, y) { tx += x; ty += y; },
      rotate() {},
      scale() {},
      setTransform() { tx = 0; ty = 0; },
      beginPath() {},
      closePath() {},
      moveTo(x) { xs.push(tx + x); },
      lineTo(x) { xs.push(tx + x); },
      arc() {},
      rect(x, y, w) { xs.push(tx + x, tx + x + w); },
      stroke() {},
      fill() {},
      setLineDash() {},
      clearRect() {},
      fillRect() {},
      strokeRect() {},
      measureText(t) { return {width: String(t).length * 6}; },
      fillText(t) { texts.push(String(t)); }
    };
    const dmap = new Map(project.library.map(d => [d.id, d]));
    C.schematicArtwork.prepare();
    for (const item of doc.items) C.schematicArtwork.draw(ctx, item, doc, dmap, 10, {project}, false);
    const prevHost = globalThis.WaffleNavHost;
    globalThis.WaffleNavHost = {project: () => project};
    const r1Box = C.schematicArtwork.box(r1.s, doc, dmap);
    globalThis.WaffleNavHost = prevHost;
    return {texts, minX: Math.min(...xs), maxX: Math.max(...xs), r1Box};
  }

  V.setActive(proj, null);
  const basePaint = recordRender(sch, proj);
  assert.ok(basePaint.texts.includes("10k"), "base render draws base value 10k");
  assert.ok(!basePaint.texts.includes("4.7k 1%"), "base render does not draw variant value");

  V.setActive(proj, vHi.id);
  const hiPaint = recordRender(sch, proj);
  assert.ok(hiPaint.texts.includes("4.7k 1%"), "variant render draws alternate value 4.7k 1% on canvas");
  // Alternate symbol body extends 10 mm left of R1 (x=10 -> x=0), wider than standard resistor (~3.8 mm left -> x=6.2).
  assert.ok(hiPaint.minX <= 0.1 && basePaint.minX > 2, "variant render draws wider alternate symbol geometry on canvas (minX " + hiPaint.minX + " vs base " + basePaint.minX + ")");
  assert.ok((hiPaint.r1Box[2] - hiPaint.r1Box[0]) > (basePaint.r1Box[2] - basePaint.r1Box[0]) + 5,
    "objectBox widens to match alternate symbol on canvas");

  // Signature changes when switching variants.
  V.setActive(proj, vTall.id);
  assert.notEqual(V.signature(proj), sigHi, "variant signature changes between variants");
  V.setActive(proj, null);
}

// ============================================================================
// 2. 3D model & height swap (STEP export + live active variant + applied copy + cache signature)
// ============================================================================
{
  const defs = new Map(proj.library.map(d => [d.id, d]));

  // Base design: R1 uses STEP_A, R2 has generated height 0.5 mm, R3 has generated height 0.5 mm.
  const mBase = S.model(proj, brd, {variant: null});
  const baseR1 = mBase.parts.find(p => p.ref === "R1");
  const baseR2 = mBase.parts.find(p => p.ref === "R2");
  const baseR3 = mBase.parts.find(p => p.ref === "R3");
  assert.equal(baseR1.source, "model");
  assert.equal(baseR1.model.text, STEP_A, "base R1 uses ModelA STEP");
  assert.equal(baseR2.source, "generated");
  assert.equal(baseR2.height, 0.5);
  assert.equal(baseR3.height, 0.5);

  // Variant HiPower: R1 swaps to STEP_B (altRes.model3d) and R4 is omitted (not fitted).
  const mHi = S.model(proj, brd, {variant: vHi.id});
  const hiR1 = mHi.parts.find(p => p.ref === "R1");
  assert.ok(hiR1 && hiR1.source === "model", "HiPower R1 is a STEP model");
  assert.equal(hiR1.model.text, STEP_B, "HiPower R1 swaps 3D model to ModelB");
  assert.equal(hiR1.def, altRes.id);
  assert.equal(hiR1.value, "4.7k 1%");
  assert.equal(mHi.parts.find(p => p.ref === "R4"), undefined, "HiPower omits not-fitted R4 from 3D");

  // Also works when passed an already-applied project from WaffleVariants.forOutput!
  const appliedHi = V.forOutput(proj, vHi.id);
  const mHiApplied = S.model(appliedHi, appliedHi.documents.find(d => d.kind === "pcb"));
  const hiAppliedR1 = mHiApplied.parts.find(p => p.ref === "R1");
  assert.equal(hiAppliedR1.model.text, STEP_B, "forOutput applied project also swaps 3D model to ModelB");
  // And PCB base item def stays baseRes.id (copper/pads never change).
  assert.equal(appliedHi.documents.find(d => d.kind === "pcb").items.find(i => i.ref === "R1").def, baseRes.id);

  // Variant TallBox: R2 swaps to tallBoxRes (generated 5.0 mm height), R3 overrides Height param to 3.2 mm.
  const mTall = S.model(proj, brd, {variant: vTall.id});
  const tallR2 = mTall.parts.find(p => p.ref === "R2");
  const tallR3 = mTall.parts.find(p => p.ref === "R3");
  assert.equal(tallR2.source, "generated");
  assert.equal(tallR2.height, 5, "TallBox R2 swaps generated 3D height to 5.0 mm");
  assert.equal(tallR3.height, 3.2, "TallBox R3 reflects Height parameter override 3.2 mm");

  // modelSignature distinguishes Base, HiPower, and TallBox for 3D viewer cache invalidation.
  const sigBase3d = V.modelSignature(proj, brd, null);
  const sigHi3d = V.modelSignature(proj, brd, vHi.id);
  const sigTall3d = V.modelSignature(proj, brd, vTall.id);
  assert.equal(sigBase3d, "");
  assert.notEqual(sigHi3d, sigBase3d);
  assert.notEqual(sigTall3d, sigHi3d);
  assert.equal(V.modelDef(proj, r1.b, defs, vHi.id)?.id, altRes.id);
  assert.equal(V.modelDef(proj, r1.b, defs, null), null);
}

// ============================================================================
// 3. BOM Optimiser: variant-aware analysis, checks, report, and variant-scoped apply
// ============================================================================
{
  const colBase = B.collect(proj, {source: "schematic", variant: null});
  const colProto = B.collect(proj, {source: "schematic", variant: vProto.id});
  assert.notEqual(O.contentKey(colBase), O.contentKey(colProto), "contentKey differs across variants");

  const anBase = O.analyse(proj, {source: "schematic", variant: null});
  assert.equal(anBase.variant, null);
  assert.equal(anBase.summary.parts, 4, "base design analyses all 4 fitted resistors");
  const baseVarCheck = anBase.checks.find(c => c.id === "variants");
  assert.ok(baseVarCheck && !baseVarCheck.message.includes("isn't modelled"), "stale 'isn't modelled' notice is gone");

  const anProto = O.analyse(proj, {source: "schematic", variant: vProto.id});
  assert.equal(anProto.variant?.name, "Proto");
  assert.equal(anProto.summary.parts, 2, "Proto variant analyses only the 2 fitted resistors (R2 and R3)");
  const protoVarCheck = anProto.checks.find(c => c.id === "variants");
  assert.ok(protoVarCheck && protoVarCheck.title.includes("Proto"), "Proto analysis shows variant-specific info check");

  // Report & CSV include Variant: Proto.
  const rep = O.report(proj, anProto);
  assert.equal(rep.variant, "Proto");
  const csv = B.csv(rep);
  assert.ok(csv.includes("Variant,Proto"), "optimised BOM CSV title block includes Variant,Proto");

  // Merge proposal in Proto merges R2 (10k 5%) into R3 (10 kΩ 1% Yageo).
  const merge = anProto.proposals.find(p => p.type === "merge" && p.applicable);
  assert.ok(merge, "Proto variant finds merge proposal for R2 + R3");
  assert.ok(merge.changes.every(c => c.variant === vProto.id), "proposal changes are scoped to the Proto variant");

  // Apply updates ONLY the Proto variant; base design items remain untouched!
  const baseR2Before = r2.s.value;
  const res = O.apply(proj, anProto, [merge.id]);
  assert.ok(res.changed >= 1 && res.parts >= 1);
  assert.equal(r2.s.value, baseR2Before, "applying variant optimisation must NOT mutate base schematic item");
  assert.equal(r2.b.value, baseR2Before, "applying variant optimisation must NOT mutate base PCB item");
  assert.equal(vProto.parts[r2.link]?.alternate?.value, "10 kΩ", "Proto variant override updated to canonical target value");
  assert.equal(vProto.parts[r2.link]?.params?.Tolerance, "1%", "Proto variant override copies Tolerance param");
  assert.equal(vProto.parts[r2.link]?.params?.["Manufacturer Part Number"], "RC0603FR-0710KL", "Proto variant override copies MPN param");

  // Re-analysing Proto now shows 1 consolidated line item instead of 2!
  const anProtoAfter = O.analyse(proj, {source: "schematic", variant: vProto.id});
  assert.equal(anProtoAfter.summary.lineItems, 1, "Proto variant lines consolidated from 2 to 1");
  // Stale check refuses re-applying the old analysis.
  assert.throws(() => O.apply(proj, anProto, [merge.id]), /changed since the analysis/i);
}

// ============================================================================
// 4. Performance & caching: displayPair single-lookup WeakMap cache & O(1) signature
// ============================================================================
{
  const defs = new Map(proj.library.map(d => [d.id, d]));
  V.setActive(proj, vHi.id);
  const sig1 = V.signature(proj);
  const sig2 = V.signature(proj);
  assert.equal(sig1, sig2, "repeated signature() calls are stable");
  assert.ok(!sig1.includes("{"), "signature() uses monotonic revision instead of JSON.stringify(v.parts)");

  const p1 = V.displayPair(proj, sch, r1.s, defs, baseRes);
  const p2 = V.displayPair(proj, sch, r1.s, defs, baseRes);
  assert.equal(p1, p2, "displayPair() returns cached {item, def} pair on repeat calls");
  assert.equal(p1.item.value, "4.7k 1%");
  assert.equal(p1.def.id, altRes.id);

  // Mutating variant via setParts invalidates both signature() and displayPair() cache.
  V.setParts(proj, vHi.id, [r1.link], {alternate: {def: altRes.id, value: "5.1k 1%"}});
  const sig3 = V.signature(proj);
  assert.notEqual(sig3, sig1, "setParts invalidates signature()");
  const p3 = V.displayPair(proj, sch, r1.s, defs, baseRes);
  assert.notEqual(p3, p1, "setParts invalidates displayPair() cache");
  assert.equal(p3.item.value, "5.1k 1%");

  // External direct mutation fallback also invalidates signature() on small variants.
  vHi.parts[r1.link] = {alternate: {def: altRes.id, value: "6.8k 1%"}};
  const sig4 = V.signature(proj);
  assert.notEqual(sig4, sig3, "external direct mutation invalidates signature()");
  const p4 = V.displayPair(proj, sch, r1.s, defs, baseRes);
  assert.equal(p4.item.value, "6.8k 1%");
  V.setActive(proj, null);
}

console.log("variants-canvas-3d: ok");
