"use strict";
// Advanced footprint editor features: custom polygon pads, full per-layer padstacks,
// plated & NPTH slots, paste windows & mask overrides, arcs & filled polygons,
// expanded layers, multiple 3D bodies (extruded + STEP + model3d compatibility),
// and live 3D preview projection & rendering.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "mask-openings", "library-store", "library-panel", "footprint-wizard", "footprint-editor"]) {
  require(appFile(m));
}
const A = Waffle, L = WaffleLibrary, F = WaffleFootprintEditor, RL = WaffleResolvedLand, MO = WaffleMaskOpenings;
const near = (a, b, tol = 1e-5, msg = "") => assert.ok(Math.abs(a - b) <= tol, `${msg}: expected ${b}, got ${a}`);
const assertValid = def => { const v = L.validateDef(def, {footprintWarnings: false}); assert.ok(v.ok, v.errors.join("; ")); };
const makeMockCtx = (onFill, onStroke) => ({
  save() {}, restore() {}, clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
  createLinearGradient() { return {addColorStop() {}}; }, fill() { onFill?.(); }, stroke() { onStroke?.(); }
});

// 1. Custom polygon pads
{
  const lShape = [[0, 0], [3, 0], [3, 1], [1, 1], [1, 3], [0, 3]];
  const pad = F.customPadFromPolygon(lShape, {number: "1", maskExpansion: 0.05});
  assert.equal(pad.shape, "custom");
  assert.equal(pad.number, "1");
  near(pad.x, 1.5); near(pad.y, 1.5);
  near(pad.w, 3); near(pad.h, 3);
  assert.equal(pad.poly.length, 6);
  // Point inside the L-arm hits, point in the notch misses.
  assert.equal(F.padContains(pad, [0.5, 0.5]), true, "inside L-pad hits");
  assert.equal(F.padContains(pad, [2.5, 2.5]), false, "notch outside L-pad misses");
  // Custom anchor and drill hole (placed separate from pad 1 so there is no short).
  const lShape2 = lShape.map(([x, y]) => [x + 6, y]);
  const drilled = F.customPadFromPolygon(lShape2, {number: "2", anchor: [6.5, 0.5], drill: 0.4, plated: true});
  assert.equal(drilled.x, 6.5); assert.equal(drilled.y, 0.5);
  assert.equal(drilled.layer, "Multi"); assert.equal(drilled.drill, 0.4); assert.equal(drilled.plated, true);
  F.recenterCustomPad(drilled);
  near(drilled.x, 7.5); near(drilled.y, 1.5);
  // Update custom polygon recalculates bounds.
  F.updateCustomPadPolygon(pad, [[-2, -1], [2, -1], [2, 1], [-2, 1]]);
  near(pad.w, 4); near(pad.h, 2);
  // Reject degenerate polygons.
  assert.throws(() => F.customPadFromPolygon([[0, 0], [1, 0]]), /at least three/);
  assert.throws(() => F.customPadFromPolygon([[0, 0], [1, 0], [2, 0]]), /collinear/);
  assertValid({id: "cp1", name: "CustomPadFP", prefix: "U", footprint: {name: "CustomPadFP", pads: [pad, drilled], shapes: []}});
  console.log("PASS custom polygon pads: construction, hit-test, anchor recenter, drill, validation");
}

// 2. Full padstack per layer (simple, tmb, full + shape, size, offset, roundrect corner radius)
{
  const p = {number: "1", x: 2, y: 3, w: 1.8, h: 1.8, shape: "round", drill: 0.8, layer: "Multi", plated: true};
  F.normalizePadStack(p, "tmb");
  assert.equal(p.stackMode, "tmb");
  assert.deepEqual(F.padStackLayers(p), ["Top", "Mid", "Bottom"]);
  F.setPadStackLayer(p, "Top", {shape: "roundrect", w: 2.0, h: 1.6, roundrectRadiusRatio: 0.25});
  F.setPadStackLayer(p, "Mid", {shape: "round", w: 1.4, h: 1.4});
  F.setPadStackLayer(p, "Bottom", {shape: "oval", w: 2.2, h: 1.5, offsetX: 0.2, offsetY: -0.1});
  assert.equal(p.shape, "roundrect");
  assert.equal(p.w, 2.0); assert.equal(p.h, 1.6); assert.equal(p.roundrectRadiusRatio, 0.25);
  assert.deepEqual(F.padStackOffset(p, "Bottom"), [0.2, -0.1]);
  // Verify WaffleResolvedLand resolves the exact per-layer geometry and offset!
  const topLand = RL.geometry(p, "Top");
  const midLand = RL.geometry(p, "Inner 1", ["Top", "Inner 1", "Inner 2", "Bottom"]);
  const botLand = RL.geometry(p, "Bottom");
  assert.equal(topLand.shape, "roundrect"); near(topLand.w, 2.0);
  assert.equal(midLand.shape, "circle"); near(midLand.w, 1.4);
  assert.equal(botLand.shape, "obround"); near(botLand.x, 2.2); near(botLand.y, 2.9);

  // Upgrade to full per-layer padstack.
  F.normalizePadStack(p, "full", ["Inner 1", "Inner 2", "Inner 3"]);
  assert.equal(p.stackMode, "full");
  assert.deepEqual(F.padStackLayers(p), ["Top", "Inner 1", "Inner 2", "Inner 3", "Bottom"]);
  F.setPadStackLayer(p, "Inner 2", {shape: "rect", w: 1.5, h: 1.5, offsetX: -0.15, offsetY: 0.1});
  const i2 = RL.geometry(p, "Inner 2", ["Top", "Inner 1", "Inner 2", "Inner 3", "Bottom"]);
  assert.equal(i2.shape, "rect"); near(i2.x, 1.85); near(i2.y, 3.1);

  // Moving pad preserves relative stack offsets.
  F.movePadWithStack(p, 5, -2);
  near(p.x, 7); near(p.y, 1);
  assert.deepEqual(F.padStackOffset(p, "Bottom"), [0.2, -0.1]);
  assert.deepEqual(F.padStackOffset(p, "Inner 2"), [-0.15, 0.1]);

  // Valid against core Waffle model.
  assertValid({id: "ps1", name: "PadStackFP", prefix: "J", footprint: {name: "PadStackFP", pads: [p], shapes: []}});

  // Downgrade back to simple clears stackMode & padStack.
  F.normalizePadStack(p, "simple");
  assert.equal(p.stackMode, undefined); assert.equal(p.padStack, undefined);
  console.log("PASS full padstack per layer: simple/tmb/full, shapes, corner ratio, offsets, move sync, validation");
}

// 2b. A land of size 0 is removed: only a size given to its own row brings it back.
{
  const copper = ["Top", "Inner 1", "Inner 2", "Inner 3", "Inner 4", "Bottom"], inners = copper.slice(1, -1), land = size => ({w: size, h: size, shape: "round"});
  const lands = p => copper.map(layer => RL.geometry(p, layer, copper)?.w ?? 0);
  const pad = (stackMode, rows) => ({number: "1", x: 0, y: 0, ...land(1.8), drill: .8, layer: "Multi", plated: true, stackMode, padStack: rows});
  const p = pad("tmb", {Top: land(1.8), Mid: land(0), Bottom: land(1.8)});
  F.normalizePadStack(p, "tmb");
  assert.deepEqual(lands(p), [1.8, 0, 0, 0, 0, 1.8]);
  F.normalizePadStack(p, "full", inners);
  assert.deepEqual(lands(p), [1.8, 0, 0, 0, 0, 1.8], "Full has a row for each inner layer of the board");
  assert.deepEqual(F.padStackLayers(p), copper);
  F.setPadStackLayer(p, "Inner 2", {shape: "rect", offsetX: .1});
  assert.deepEqual(lands(p), [1.8, 0, 0, 0, 0, 1.8], "a shape or an offset is no size");
  F.setPadStackLayer(p, "Inner 2", {w: 1.4});
  assert.deepEqual([p.padStack["Inner 2"].w, p.padStack["Inner 2"].h], [1.4, 1.4]);
  assert.deepEqual(lands(p), [1.8, 0, 1.4, 0, 0, 1.8]);
  F.normalizePadStack(p, "tmb", inners);
  assert.deepEqual(lands(p), [1.8, 1.4, 1.4, 1.4, 1.4, 1.8], "Mid keeps the land some middle layers have");
  F.normalizePadStack(p, "full", inners);
  assert.deepEqual(lands(p), [1.8, 1.4, 1.4, 1.4, 1.4, 1.8], "Full keeps the size of Mid on every layer");
  delete p.padStack["Inner 1"];
  assert.deepEqual(lands(p), [1.8, 1.8, 1.4, 1.4, 1.4, 1.8], "a layer whose row is taken away has the pad's own size");

  // A layer without a row has the pad's own land, which counts among the middle ones.
  const full = rows => pad("full", {Top: land(1.8), ...rows, Bottom: land(1.8)}), tmb = (p, layers) => lands(F.normalizePadStack(p, "tmb", layers));
  assert.deepEqual(tmb(full({"Inner 2": land(0)})), lands(full({})), "above the last row");
  assert.deepEqual(tmb(full({"Inner 1": land(0), "Inner 2": land(0)}), inners), lands(full({})), "below it, on a board with more layers");
  assert.deepEqual(tmb(full({"Inner 1": land(0), "Inner 2": land(0)}), ["Inner 1", "Inner 2"]), [1.8, 0, 0, 0, 0, 1.8]);
  assert.deepEqual(tmb(full(Object.fromEntries(inners.map(k => [k, land(0)])))), [1.8, 0, 0, 0, 0, 1.8]);

  const inner = pad("full", {Top: land(1.8), "Inner 1": land(1.8), "Inner 2": land(1.8), "Inner 3": land(0), "Inner 4": land(1.8), Bottom: land(1.8)});
  F.normalizePadStack(inner, "full");
  assert.deepEqual(lands(inner), [1.8, 1.8, 1.8, 0, 1.8, 1.8], "Full keeps the rows it has");

  const top = pad("tmb", {Top: land(0), Mid: land(1.8), Bottom: land(1.8)});
  F.updateCustomPadPolygon(top, [[-1, -1], [1, -1], [1, 1], [-1, 1]]);
  F.recenterCustomPad(top);
  F.setPadStackLayer(top, "Top", {offsetY: .1});
  assert.deepEqual([top.w, lands(top)[0]], [2, 0], "the pad's own outline is not the size of its Top row");
  console.log("PASS removed lands stay removed through mode changes and edits of the pad");
}

// 3. Slots (plated and non-plated)
{
  const platedSlot = {number: "1", x: 0, y: 0, w: 1.6, h: 3.0, shape: "oval", drill: 0.8};
  F.setPadSlot(platedSlot, {enabled: true, drill: 0.8, slotLength: 2.2, slotAngle: 90, plated: true});
  assert.equal(platedSlot.layer, "Multi");
  assert.equal(platedSlot.plated, true);
  assert.equal(platedSlot.slotLength, 2.2);
  assert.equal(platedSlot.slotAngle, 90);
  const sg = F.slotGeometry(platedSlot);
  assert.ok(sg && sg.outline.length >= 20);
  assert.equal(sg.plated, true);
  near(Math.hypot(sg.b[0] - sg.a[0], sg.b[1] - sg.a[1]), 2.2 - 0.8, 1e-5, "slot core length");

  // Non-plated slot (NPTH).
  const npthSlot = {number: "", x: 5, y: 0, w: 2.0, h: 1.0, shape: "oval", drill: 1.0};
  F.setPadSlot(npthSlot, {enabled: true, drill: 1.0, slotLength: 2.0, slotAngle: 0, plated: false});
  assert.equal(npthSlot.plated, false);
  assert.equal(npthSlot.slotAngle, undefined);
  assert.equal(F.slotGeometry(npthSlot).plated, false);

  // Invalid slot length < drill throws.
  assert.throws(() => F.setPadSlot({w: 2, h: 2}, {enabled: true, drill: 1.0, slotLength: 0.5}), /at least/);

  assertValid({id: "sl1", name: "SlotsFP", prefix: "J", footprint: {name: "SlotsFP", pads: [platedSlot, npthSlot], shapes: []}});
  // Revert to round hole.
  F.setPadSlot(platedSlot, {enabled: false});
  assert.equal(platedSlot.slotLength, undefined);
  assert.equal(F.slotGeometry(platedSlot), null);
  console.log("PASS plated and non-plated slots: slotLength, slotAngle, stadium geometry, validation");
}

// 4. Paste windows & solder mask controls
{
  const ep = {number: "9", x: 0, y: 0, w: 4.0, h: 4.0, shape: "rect", drill: 0, thermal: true};
  const grid = F.generatePasteWindows(ep, {cols: 2, rows: 2, coverage: 0.64, margin: 0.2});
  assert.equal(grid.apertures.length, 4);
  assert.ok(grid.apertures.every(a => a.w > 0 && a.h > 0));
  F.setPadMaskControl(ep, {maskExpansion: 0.05, pasteApertures: grid.apertures, tent: {top: false, bottom: true}});
  assert.equal(ep.maskExpansion, 0.05);
  assert.equal(ep.pasteApertures.length, 4);
  assert.deepEqual(ep.tent, {bottom: true});

  // Verify WaffleMaskOpenings emits all 4 explicit paste apertures!
  const openings = MO.paste(ep, null, "Top", RL.geometry(ep, "Top"));
  assert.equal(openings.length, 4, "WaffleMaskOpenings uses explicit pasteApertures");

  // Interactive world rectangle -> pad-local paste window (rotated pad).
  const rotPad = {number: "1", x: 10, y: 5, w: 4, h: 2, angle: 90, shape: "rect", drill: 0};
  const win = F.pasteWindowFromRect(rotPad, [9.5, 4.0], [10.5, 6.0]);
  assert.ok(win);
  near(win.x, 0); near(win.y, 0); near(win.w, 2.0); near(win.h, 1.0);

  // noPaste toggle disables paste.
  F.setPadMaskControl(rotPad, {noPaste: true});
  assert.equal(MO.paste(rotPad, null, "Top", RL.geometry(rotPad, "Top")).length, 0);
  assertValid({id: "pw1", name: "PasteFP", prefix: "U", footprint: {name: "PasteFP", pads: [ep, rotPad], shapes: []}});
  console.log("PASS paste windows & mask controls: grid apertures, rotated local window, tenting, MaskOpenings integration");
}

// 5. Arcs and filled polygons
{
  // 3-point arc from (1,0) through (0,-1) to (-1,0) => center (0,0), r=1, CCW 0° -> 180°.
  const arc = F.arcFrom3Points([1, 0], [0, -1], [-1, 0]);
  assert.ok(arc);
  near(arc.c[0], 0); near(arc.c[1], 0); near(arc.r, 1);
  near(arc.start, 0); near(arc.end, 180); assert.equal(arc.ccw, true);
  const shArc = F.arcShape(arc, "silk");
  assert.equal(shArc.kind, "path");
  assert.ok(A.pathArc(shArc), "arcShape produces valid Waffle pathArc");
  // Center-radius-sweep arc.
  const arc2 = F.arcFromCenter([2, 3], 1.5, 45, -90);
  assert.equal(arc2.ccw, false);
  const shArc2 = F.arcShape(arc2, "bottomSilk");
  assert.equal(shArc2.layer, "Bottom silk");
  assert.ok(A.pathArc(shArc2));
  // Collinear 3 points returns null.
  assert.equal(F.arcFrom3Points([0, 0], [1, 0], [2, 0]), null);

  // Filled polygon on copper and keepout layers.
  const polyCu = F.filledPolygonShape([[0, 0], [4, 0], [4, 2], [2, 3], [0, 2]], "copper");
  assert.equal(polyCu.closed, true); assert.equal(polyCu.fill, true); assert.equal(polyCu.layer, "Top");
  assert.equal(F.shapeDistance(polyCu, [2, 1]), 0, "point inside filled polygon has distance 0");
  assert.ok(F.shapeDistance(polyCu, [10, 10]) > 5);
  const polyKo = F.filledPolygonShape([[-1, -1], [1, -1], [1, 1], [-1, 1]], "keepout");
  assert.equal(polyKo.layer, "Keepout"); assert.equal(polyKo.keepout, true); assert.equal(polyKo.fill, true);

  assertValid({id: "ap1", name: "ArcPolyFP", prefix: "U", footprint: {name: "ArcPolyFP", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1}], shapes: [shArc, shArc2, polyCu, polyKo]}});
  console.log("PASS arcs and filled polygons: 3-point & center arcs, pathArc verification, filled regions & hit test");
}

// 6. Expanded layers
{
  const expectedKeys = ["silk", "bottomSilk", "copper", "bottomCopper", "inner1", "inner2", "topMask", "bottomMask", "topPaste", "bottomPaste", "courtyard", "assembly", "body", "keepout"];
  for (const k of expectedKeys) {
    assert.ok(F.LAYERS[k], "missing layer key " + k);
    const sh = F.layerShape(k);
    assert.equal(F.layerKey(sh), k, "layerKey roundtrip for " + k);
    assert.ok(F.layerVisibilityName(k), "visibility layer for " + k);
  }
  assert.ok(F.VISIBILITY_LAYERS.length >= 14);
  // Dynamic inner layers present in padStack appear in footprintLayerList.
  const fp = {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, drill: .5, stackMode: "full", padStack: {Top: {w: 1, h: 1}, "Inner 4": {w: 1, h: 1}, Bottom: {w: 1, h: 1}}}], shapes: []};
  assert.ok(F.footprintLayerList(fp).some(([k]) => k === "Inner 4"), "dynamic Inner 4 layer surfaced");
  console.log("PASS expanded layers: 14 standard layers + dynamic inner layers round-trip");
}

// 7. Several 3D bodies + backwards compatibility with fp.model3d
{
  // Color BGR <-> Hex conversion (matches step-export.js).
  assert.equal(F.hexToBgr("#112233"), 0x332211);
  assert.equal(F.bgrToHex(0x332211), "#112233");

  // Backwards compatibility with legacy fp.model3d.
  const legacyFp = {
    name: "Legacy3D",
    pads: [{number: "1", x: -1, y: 0, w: 1, h: 1}, {number: "2", x: 1, y: 0, w: 1, h: 1}],
    shapes: [],
    model3d: {file: "old.step", stepText: "ISO-10303-21;\nEND-ISO-10303-21;", offset: [0.5, -0.25, 0.1], rotation: [0, 0, 90]}
  };
  const legacyList = F.listBodies3d(legacyFp);
  assert.equal(legacyList.length, 1);
  assert.equal(legacyList[0].legacy, true);
  assert.equal(legacyList[0].file, "old.step");

  // Adding a second body migrates model3d into bodies3d[0] + bodyModels and appends the new body!
  const shield = F.createExtrudedBody({identifier: "RF Shield", w: 6, h: 5, minZ: 0.1, height: 2.4, hexColor: "#c0c4cc", opacity: 0.75});
  const idx = F.addBody3d(legacyFp, shield);
  assert.equal(idx, 1);
  assert.equal(legacyFp.bodies3d.length, 2);
  assert.equal(legacyFp.bodyModels.length, 1);
  assert.equal(legacyFp.model3d.file, "old.step", "legacy model3d preserved");

  // Add a second STEP body.
  const {body: capBody, model: capModel} = F.createStepBody({file: "cap.step", stepText: "ISO-10303-21;\n/*CAP*/\nEND-ISO-10303-21;", at: [2, 1], dz: 0.2, rotation: [0, 90, 0]});
  F.addBody3d(legacyFp, capBody, capModel);
  assert.equal(legacyFp.bodies3d.length, 3);
  assert.equal(legacyFp.bodyModels.length, 2);

  // Update extruded body offset translates its rings too!
  const beforeRingX = legacyFp.bodies3d[1].rings[0][0][0];
  F.updateBody3d(legacyFp, 1, {x: 1.5, height: 3.0, hexColor: "#228844"});
  near(legacyFp.bodies3d[1].rings[0][0][0], beforeRingX + 1.5);
  near(legacyFp.bodies3d[1].maxZ, 3.1);
  assert.equal(F.bgrToHex(legacyFp.bodies3d[1].color), "#228844");

  // Full Waffle model validation passes with all 3 bodies + 2 STEP assets!
  assertValid({id: "b3d", name: "MultiBodyFP", prefix: "U", footprint: legacyFp});

  // Removing a STEP body prunes its unused bodyModel asset.
  F.removeBody3d(legacyFp, 2);
  assert.equal(legacyFp.bodies3d.length, 2);
  assert.equal(legacyFp.bodyModels.length, 1);
  console.log("PASS multiple 3D bodies: extruded + STEP, legacy model3d migration & sync, pruning, validation");
}

// 8. Live 3D preview projection & rendering (headless)
{
  const fp = {
    name: "PreviewFP",
    pads: [
      F.customPadFromPolygon([[-3, -1], [-1.5, -1], [-1.5, 1], [-2.5, 1], [-3, 0.5]], {number: "1"}),
      F.setPadSlot({number: "2", x: 2.5, y: 0, w: 2.4, h: 1.4, shape: "oval", drill: 0.7}, {enabled: true, drill: 0.7, slotLength: 1.6, plated: true}),
      F.setPadMaskControl({number: "3", x: 0, y: 0, w: 2, h: 2, shape: "rect", drill: 0, thermal: true}, {pasteApertures: F.generatePasteWindows({w: 2, h: 2}, {cols: 2, rows: 2}).apertures})
    ],
    shapes: [
      F.arcShape(F.arcFromCenter([0, -2.2], 0.8, 0, 180), "silk"),
      F.filledPolygonShape([[-1, 1.5], [1, 1.5], [0, 2.5]], "copper")
    ],
    bodies3d: [
      F.createExtrudedBody({identifier: "Main IC", w: 4, h: 3, minZ: 0.05, height: 1.4, hexColor: "#2b2f36"}),
      F.createExtrudedBody({identifier: "Top Fin", w: 3, h: 2, minZ: 1.45, height: 0.8, hexColor: "#9aa4b2"})
    ]
  };
  const scene = F.build3DScene(fp);
  assert.equal(scene.bodyCount, 2);
  assert.ok(scene.faces.some(f => f.tag === "board"), "board slab generated");
  assert.ok(scene.faces.some(f => f.tag === "pad"), "pads generated");
  assert.ok(scene.faces.some(f => f.tag === "hole"), "slotted hole generated");
  assert.ok(scene.faces.some(f => f.tag === "paste"), "paste apertures generated");
  assert.ok(scene.faces.some(f => f.tag === "body3d"), "3D bodies generated");
  assert.ok(scene.lines.some(l => l.tag === "silk"), "silk arc generated");

  const cam = F.defaultCamera3D(fp);
  const proj1 = F.project3DScene(scene, cam, {width: 400, height: 300});
  assert.equal(proj1.faces.length, scene.faces.length);
  assert.ok(proj1.faces.every(f => f.pts.every(p => p.every(Number.isFinite))));
  // Orbiting camera changes projected coordinates.
  const proj2 = F.project3DScene(scene, {...cam, yaw: cam.yaw + 45}, {width: 400, height: 300});
  assert.notEqual(proj1.faces[0].pts[0][0], proj2.faces[0].pts[0][0], "orbit changes projection");

  // Render onto a mock Canvas 2D context cleanly.
  let fills = 0, strokes = 0;
  F.render3DPreview(makeMockCtx(() => fills++, () => strokes++), fp, cam, {width: 400, height: 300});
  assert.ok(fills >= scene.faces.length, "all 3D faces filled");
  assert.ok(strokes > 0, "edges & silk lines stroked");
  console.log("PASS live 3D preview: scene build, multi-body, custom pads, slots, paste, projection & canvas draw");
}

// 8b. End-to-end integration: WaffleSTEP.model + Format 2 native round-trip
{
  const {nativeRoundTrip} = require("../support/native-cad.cjs");
  const fp = {
    name: "E2E_Full_FP",
    pads: [
      F.customPadFromPolygon([[-4, -1], [-2, -1], [-2, 1], [-3, 1], [-4, 0]], {number: "1", maskExpansion: 0.05}),
      F.normalizePadStack(
        F.setPadSlot({number: "2", x: 3.5, y: 0, w: 2.6, h: 1.4, shape: "oval", drill: 0.7}, {enabled: true, drill: 0.7, slotLength: 1.6, slotAngle: 0, plated: true}),
        "full", ["Inner 1", "Inner 2"]
      ),
      F.setPadMaskControl({number: "3", x: 0, y: 0, w: 2.4, h: 2.4, shape: "roundrect", roundrectRadiusRatio: 0.2, drill: 0, thermal: true}, {
        pasteApertures: F.generatePasteWindows({w: 2.4, h: 2.4}, {cols: 2, rows: 2, coverage: 0.65}).apertures,
        maskExpansion: 0.04
      })
    ],
    shapes: [
      F.arcShape(F.arcFrom3Points([-2, -3], [0, -4], [2, -3]), "silk"),
      F.filledPolygonShape([[-1, 2.2], [1, 2.2], [1, 3.2], [-1, 3.2]], "keepout"),
      {kind: "path", closed: true, points: [[-5, -4.5], [5.5, -4.5], [5.5, 4], [-5, 4]], ...F.layerShape("courtyard")}
    ]
  };
  F.setPadStackLayer(fp.pads[1], "Inner 1", {shape: "rect", w: 2.2, h: 1.4, offsetX: 0.1, offsetY: 0});
  F.addBody3d(fp, F.createExtrudedBody({identifier: "BodyBase", w: 5, h: 4, minZ: 0.05, height: 1.5, hexColor: "#334455"}));
  F.addBody3d(fp, F.createExtrudedBody({identifier: "Heatsink", w: 4, h: 3, minZ: 1.55, height: 1.2, hexColor: "#b8bec8"}));
  const def = {
    id: "e2e-fp-1", name: "E2E Full Part", prefix: "U", value: "TEST",
    symbol: {pins: [{number: "1", x: -5.08, y: 0}, {number: "2", x: 5.08, y: 0}, {number: "3", x: 0, y: 5.08}], shapes: []},
    footprint: fp
  };
  assertValid(def);
  const proj = A.project("E2E_FP", [def]);
  proj.documents[1].items.push(A.instantiate(proj, def, [20, 20]));
  const reopened = nativeRoundTrip(proj);
  const rfp = reopened.library[0].footprint;
  assert.equal(rfp.pads[0].shape, "custom");
  assert.equal(rfp.pads[0].poly.length, 5);
  assert.equal(rfp.pads[1].stackMode, "full");
  assert.equal(rfp.pads[1].slotLength, 1.6);
  assert.equal(rfp.pads[2].pasteApertures.length, 4);
  assert.equal(rfp.shapes[0].arc.kind, "arc");
  assert.equal(rfp.shapes[1].fill, true);
  assert.equal(rfp.bodies3d.length, 2);
  console.log("PASS end-to-end Format 2 native round-trip: custom pad, full padstack, slot, paste apertures, arc, filled polygon, 2x 3D bodies");
}

// 8c. Reviewer regression tests (Findings 1–6)
{
  const fs = require("node:fs");
  const stepText = fs.readFileSync(require("node:path").join(__dirname, "../fixtures/mcad/tray.step"), "utf8");
  for (const m of ["base64", "sexpr", "board-shape-core", "geometry-material", "land-contours", "resolved-geometry-curves", "resolved-geometry", "stackup", "rigid-flex", "step-export"]) {
    require(appFile(m));
  }

  // Finding 1: Y-axis sign conversion between legacy model3d.offset[1] (3D Y-up) and bodies3d[].at[1] (2D PCB Y-down).
  const makeFp = () => ({
    name: "SignTestFP",
    pads: [{number: "1", x: -1, y: 0, w: 1, h: 1}, {number: "2", x: 1, y: 0, w: 1, h: 1}],
    shapes: [],
    model3d: {file: "tray.step", stepText, offset: [1.25, 2.5, 0.3], rotation: [0, 0, 0]}
  });
  const fpBefore = makeFp();
  const virt = F.listBodies3d(fpBefore);
  assert.equal(virt.length, 1);
  near(virt[0].body.at[0], 1.25);
  near(virt[0].body.at[1], -2.5, 1e-6, "listBodies3d negates legacy model3d.offset[1]");
  near(virt[0].body.dz, 0.3);

  const fpAfter = makeFp();
  F.addBody3d(fpAfter, F.createExtrudedBody({identifier: "Shield", w: 4, h: 4, minZ: 0, height: 1}));
  near(fpAfter.bodies3d[0].at[0], 1.25);
  near(fpAfter.bodies3d[0].at[1], -2.5, 1e-6, "migrated bodies3d[0].at[1] negates model3d.offset[1]");
  near(fpAfter.bodies3d[0].dz, 0.3);
  near(fpAfter.model3d.offset[1], 2.5, 1e-6, "legacy model3d.offset[1] stays Y-up");

  // Update STEP body Y in 2D PCB coords -> legacy model3d.offset[1] gets negated Y, and STEP rings translate too (Finding 5).
  const stepRingBefore = fpAfter.bodies3d[0].rings[0][0][1];
  F.updateBody3d(fpAfter, 0, {y: -4.0});
  near(fpAfter.bodies3d[0].at[1], -4.0);
  near(fpAfter.model3d.offset[1], 4.0, 1e-6, "syncLegacyModel3d negates bodies3d.at[1] back to 3D Y-up");
  near(fpAfter.bodies3d[0].rings[0][0][1], stepRingBefore - 1.5, 1e-6, "updateBody3d translates STEP body rings");

  // Verify WaffleSTEP.model computes the exact same 3D placement before and after migration!
  assert.ok(globalThis.WaffleSTEP?.model, "WaffleSTEP.model must be loaded");
  {
    const applyMat = (m, p) => [
      m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
      m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
      m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]
    ];
    const placedOrigin = fpObj => {
      const def = {id: "d1", name: "D1", prefix: "U", symbol: {pins: [{number: "1", x: 0, y: 0}], shapes: []}, footprint: fpObj};
      const proj = A.project("Sign3D", [def]);
      const doc = proj.documents[1];
      doc.outline = [[-10, -10], [10, -10], [10, 10], [-10, 10]];
      doc.items.push(A.instantiate(proj, def, [0, 0]));
      const m = WaffleSTEP.model(proj, doc, {copper: false, silk: false});
      const stepPart = m.parts.find(pt => pt.source === "model");
      assert.ok(stepPart, "WaffleSTEP.model resolved STEP part");
      const innerOrigin = applyMat(stepPart.model.placement.matrix, [0, 0, 0]);
      return applyMat(stepPart.matrix, innerOrigin);
    };
    const fpMigrated = makeFp();
    F.addBody3d(fpMigrated, F.createExtrudedBody({identifier: "Extra", w: 2, h: 2, height: 1}));
    const oBefore = placedOrigin(makeFp());
    const oAfter = placedOrigin(fpMigrated);
    near(oAfter[0], oBefore[0], 1e-5, "STEP X placement matches before/after migration");
    near(oAfter[1], oBefore[1], 1e-5, "STEP Y placement matches before/after migration");
    near(oAfter[2], oBefore[2], 1e-5, "STEP Z placement matches before/after migration");
  }

  // Finding 2: rotatePadWithStack and mirrorPadWithStack handle single-axis padStack offsets and row.angle.
  const sp = {number: "1", x: 10, y: 20, w: 2, h: 1.4, shape: "rect", drill: 0.6, layer: "Multi", plated: true};
  F.normalizePadStack(sp, "tmb");
  F.setPadStackLayer(sp, "Bottom", {offsetX: 0.5, offsetY: 0});
  sp.padStack.Bottom.angle = 30;
  assert.equal(sp.padStack.Bottom.y, undefined, "single-axis offset omits zero Y");
  const rot90 = ([x, y]) => { const q = A.rotate([x - 10, y - 20], 90); return [Math.round((q[0] + 10) * 1e6) / 1e6, Math.round((q[1] + 20) * 1e6) / 1e6]; };
  F.rotatePadWithStack(sp, rot90, 90);
  assert.equal(sp.padStack.Bottom.x, undefined, "rotated single-axis offset clears zero X");
  near(sp.padStack.Bottom.y, 20.5, 1e-6, "rotated single-axis offset moves into Y");
  near(sp.padStack.Bottom.angle, 120, 1e-6, "row.angle rotated");
  F.setPadStackLayer(sp, "Bottom", {offsetX: 0.4, offsetY: 0});
  F.mirrorPadWithStack(sp, ([x, y]) => [20 - x, y], 0);
  near(sp.padStack.Bottom.x, 9.6, 1e-6, "mirrored single-axis X offset flipped");
  assert.equal(sp.padStack.Bottom.y, undefined);
  near(sp.padStack.Bottom.angle, 240, 1e-6, "row.angle mirrored");

  // Finding 3: placePadFromTemplate shifts padStack offsets to placed coordinates.
  const tpl = {number: "1", x: 1, y: 2, w: 2, h: 2, shape: "round", drill: 0.8, layer: "Multi", plated: true};
  F.normalizePadStack(tpl, "tmb");
  F.setPadStackLayer(tpl, "Bottom", {offsetX: 0.4, offsetY: -0.2});
  const placed = F.placePadFromTemplate(tpl, [8, -5]);
  near(placed.x, 8); near(placed.y, -5);
  assert.deepEqual(F.padStackOffset(placed, "Bottom"), [0.4, -0.2]);

  // Finding 4: updateCustomPadPolygon & recenterCustomPad keep padStack.Top & stack offsets synced.
  const cp = F.customPadFromPolygon([[0, 0], [4, 0], [4, 2], [0, 2]], {number: "1", anchor: [0.5, 0.5], drill: 0.5});
  F.normalizePadStack(cp, "tmb");
  F.setPadStackLayer(cp, "Bottom", {offsetX: 0.3, offsetY: -0.1});
  F.updateCustomPadPolygon(cp, [[-1, -1], [3, -1], [3, 1], [-1, 1]]);
  assert.deepEqual(cp.padStack.Top.poly, cp.poly);
  near(cp.padStack.Top.w, 4); near(cp.padStack.Top.h, 2);
  F.recenterCustomPad(cp);
  assert.deepEqual(cp.padStack.Top.poly, cp.poly);
  assert.deepEqual(F.padStackOffset(cp, "Bottom"), [0.3, -0.1]);

  // Finding 5: build3DScene does not apply Euler rotation to extruded bodies (matching step-export.js / Waffle3D).
  const ext0 = F.createExtrudedBody({identifier: "E", w: 3, h: 2, height: 1.2, rotation: [0, 0, 0]});
  const extRot = F.createExtrudedBody({identifier: "E", w: 3, h: 2, height: 1.2, rotation: [45, 30, 60]});
  const sc0 = F.build3DScene({pads: [], shapes: [], bodies3d: [ext0]});
  const scRot = F.build3DScene({pads: [], shapes: [], bodies3d: [extRot]});
  assert.deepEqual(
    sc0.faces.filter(f => f.tag === "body3d").map(f => f.verts),
    scRot.faces.filter(f => f.tag === "body3d").map(f => f.verts),
    "extruded body 3D preview ignores rotation to match Waffle3D/STEP"
  );

  // Finding 6: arc move has zero pathArc drift, padContains honours layer, setPadSlot clears pasteApertures, render3DPreview uses cached scene.
  const arcSh = F.arcShape(F.arcFrom3Points([0, 0], [1, -1], [2, 0]), "silk");
  for (let i = 0; i < 20; i++) F.moveShape(arcSh, 0.13, -0.07);
  assert.ok(A.pathArc(arcSh), "arc stays exact after 20 moves");

  const layeredPad = {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", drill: 0.4, layer: "Multi", plated: true};
  F.normalizePadStack(layeredPad, "tmb");
  F.setPadStackLayer(layeredPad, "Bottom", {w: 1, h: 1, offsetX: 3, offsetY: 0});
  assert.equal(F.padContains(layeredPad, [3, 0], 0, "Top"), false);
  assert.equal(F.padContains(layeredPad, [3, 0], 0, "Bottom"), true, "padContains checks active copper layer");

  const smdToSlot = {number: "1", x: 0, y: 0, w: 3, h: 1.5, shape: "rect", drill: 0, pasteApertures: [{x: 0, y: 0, w: 1, h: 1}]};
  F.setPadSlot(smdToSlot, {enabled: true, drill: 0.6, slotLength: 1.6, plated: true});
  assert.equal(smdToSlot.pasteApertures, undefined, "setPadSlot clears pasteApertures");

  const prebuilt = F.build3DScene({pads: [], shapes: []});
  const res = F.render3DPreview(makeMockCtx(), {pads: [], shapes: []}, F.defaultCamera3D({pads: [], shapes: []}), {width: 200, height: 150}, {scene: prebuilt});
  assert.equal(res.scene, prebuilt, "render3DPreview reuses cached scene");
  console.log("PASS reviewer regression tests: Y-axis 3D sign parity with WaffleSTEP, single-axis padStack rotate/mirror, template stack placement, custom pad stack sync, extruded preview parity, arc drift, layered hit-test, slot paste cleanup, 3D scene cache");
}

// 9. Interactive DOM test (when --dom is passed or standalone)
async function domTest() {
  if (!process.argv.includes("--dom")) return;
  const {setup} = require("../integration/integration.cjs");
  const {window, document} = await setup({demo: false});
  await WaffleLazy.need("WaffleLibrary");
  let committed = null;
  const ed = WaffleFootprintEditor.open({
    library: [],
    commit: def => { committed = def; }
  });
  const dlg = ed.dialog;
  assert.ok(dlg.classList.contains("fe-dialog"));
  // Verify all new tools exist in toolbar.
  for (const tid of ["select", "pad", "customPad", "array", "line", "arc", "rect", "circle", "polygon", "pasteWindow", "text", "renumber", "measure"]) {
    assert.ok(dlg.querySelector(`[data-tool="${tid}"]`), "tool button " + tid);
  }
  // Verify expanded layers in Show layers menu.
  const layerLabels = [...dlg.querySelectorAll(".fe-layers-list label span:last-child")].map(n => n.textContent);
  for (const expected of ["Top copper", "Bottom copper", "Inner 1 copper", "Top silk", "Bottom silk", "Top solder mask", "Top paste", "Courtyard", "Assembly", "3D body", "Keepout"]) {
    assert.ok(layerLabels.includes(expected), "layer toggle " + expected);
  }
  // Verify 3D preview mode switch (2D -> Split -> 3D -> 2D).
  const pane3d = dlg.querySelector(".fe-3d-pane");
  assert.equal(pane3d.hidden, true);
  ed.setViewMode("split");
  assert.equal(pane3d.hidden, false);
  ed.setViewMode("3d");
  assert.equal(dlg.querySelector(".fe-canvas").hidden, true);
  ed.setViewMode("2d");
  assert.equal(pane3d.hidden, true);

  // Add custom pad, slotted padstack pad, arc, filled polygon, and 2 3D bodies via editor.change, then save!
  ed.change(() => {
    const fp = ed.draft.footprint;
    fp.name = "DOM_Test_FP";
    fp.pads.push(
      WaffleFootprintEditor.customPadFromPolygon([[-3, -1], [-1, -1], [-1, 1], [-2, 1], [-3, 0]], {number: "1"}),
      WaffleFootprintEditor.normalizePadStack(
        WaffleFootprintEditor.setPadSlot({number: "2", x: 3, y: 0, w: 2.2, h: 1.4, shape: "oval", drill: 0.6}, {enabled: true, drill: 0.6, slotLength: 1.4, plated: true}),
        "full", ["Inner 1", "Inner 2"]
      )
    );
    fp.shapes.push(
      WaffleFootprintEditor.arcShape(WaffleFootprintEditor.arcFrom3Points([0, -2], [1, -3], [2, -2]), "silk"),
      WaffleFootprintEditor.filledPolygonShape([[-1, 2], [1, 2], [1, 3], [-1, 3]], "keepout")
    );
    WaffleFootprintEditor.addBody3d(fp, WaffleFootprintEditor.createExtrudedBody({identifier: "Case", w: 5, h: 4, height: 1.8}));
    WaffleFootprintEditor.addBody3d(fp, WaffleFootprintEditor.createExtrudedBody({identifier: "Cap", w: 2, h: 2, minZ: 1.8, height: 0.6}));
  });
  ed.select([1], []);
  assert.ok(dlg.querySelector(".fe-stack-list"), "full padstack UI rendered for selected pad");
  const stacked = () => ed.draft.footprint.pads[1];
  ed.change(() => { stacked().shape = "roundrect"; Object.assign(stacked().padStack.Top, {w: 0, h: 0}); delete stacked().padStack.Top.roundrectRadiusRatio; });
  const width = dlg.querySelector('.fe-field [aria-label="Width"]');
  width.value = "2.4"; width.onchange();
  assert.deepEqual([stacked().w, stacked().padStack.Top.w], [2.4, 0], "Width leaves the removed Top land out");
  const corner = dlg.querySelector('.fe-field [aria-label="Corner radius %"]');
  corner.value = "40"; corner.onchange();
  assert.deepEqual([stacked().roundrectRadiusRatio, stacked().padStack.Top.roundrectRadiusRatio], [0.2, undefined], "Corner radius % does not mutate a removed Top row");
  ed.select([], []);
  assert.ok(dlg.querySelector(".fe-body-list"), "multi-body 3D list rendered in footprint props");
  ed.save(false);
  assert.ok(committed, "editor saved valid footprint");
  assert.equal(committed.footprint.pads.length, 2);
  assert.equal(committed.footprint.bodies3d.length, 2);

  // Finding A5: FootprintEditor.open seeds draft.activeFootprint when draft.footprints exists without activeFootprint,
  // so renaming the active footprint updates the existing entry instead of duplicating it.
  let renamedOut = null;
  const legacyMulti = {
    id: "fp-legacy-multi",
    name: "LegacyMulti",
    prefix: "R",
    value: "10k",
    footprint: {name: "FP_A", pads: [{number: "1", x: -1, y: 0, w: 1, h: 1, drill: 0, shape: "rect", angle: 0}], shapes: []},
    footprints: [
      {name: "FP_A", pads: [{number: "1", x: -1, y: 0, w: 1, h: 1, drill: 0, shape: "rect", angle: 0}], shapes: []},
      {name: "FP_B", pads: [{number: "1", x: -2, y: 0, w: 1, h: 1, drill: 0, shape: "rect", angle: 0}], shapes: []}
    ]
  };
  const edMulti = WaffleFootprintEditor.open({
    def: legacyMulti,
    library: [legacyMulti],
    commit: def => { renamedOut = def; }
  });
  assert.equal(edMulti.draft.activeFootprint, "FP_A", "open() seeds activeFootprint before snapshot()");
  assert.equal(edMulti.dialog.unsaved(), false, "seeded activeFootprint does not mark editor dirty");
  edMulti.change(() => { edMulti.draft.footprint.name = "FP_A_RENAMED"; });
  edMulti.save(false);
  assert.ok(renamedOut, "renamed multi-footprint saved");
  assert.deepEqual(renamedOut.footprints.map(f => f.name), ["FP_A_RENAMED", "FP_B"], "renaming active footprint updates existing entry in draft.footprints instead of duplicating it");
  assert.equal(renamedOut.activeFootprint, "FP_A_RENAMED");

  console.log("PASS DOM footprint editor workflow: tools, 14 layers, padstack UI, 3D bodies UI, 3D preview toggle, save, A5 rename");
}

require("../support/async-suite.cjs")(domTest);
