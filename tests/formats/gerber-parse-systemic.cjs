"use strict";
// Systemic regression suite for WaffleGerberParser, WaffleGerberDiff, and WaffleGerberOverlay:
// 1. Bounded Moire primitive 6 ring count & vertex budget (no hang/OOM)
// 2. Guarded numeric paths (evalExpr div/0 & non-finite, AD invalid sizes, SR malformed I/J, coord, AM code, negative macro sizes)
// 3. Consecutive %SR blocks close prior block instead of nesting (Gerber 2024.05 4.10.2)
// 4. Aperture size scaling captures unit at %AD definition time (surviving G70/G71 switches)
// 5. Layer classification & diff pairing (KiCad Protel *-In1_Cu.g2, Altium .G1 vs .GP1, pass-4 safety)
// 6. flatShapes() on %LPC*% and %LPD*% macro groups (zero phantom dark copper, exact hole/notch subtraction)
// 7. Negative copper polarity in compareLayer()/compareFiles() (%TF.FilePolarity,Negative and explicit flags)
// 8. Numeric identity deprecated image commands (%SFA1.000B1.000*%, %OFA0.000B0.000*%, %IR0.0*%)
// 9. Legacy modal D-code (D03/D02/D01) and .gbx Gerber X2 extension detection
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

require(appFile("gerber-parse.js"));
require(appFile("gerber-diff.js"));

const P = globalThis.WaffleGerberParser;
const GD = globalThis.WaffleGerberDiff;

function assertAllShapesFinite(parsed, label) {
  for (const s of parsed.shapes) {
    const b = P.shapeBox(s);
    assert.ok(b.every(Number.isFinite), `${label}: shape box finite (${JSON.stringify(b)})`);
    assert.ok(b[0] <= b[2] + 1e-12 && b[1] <= b[3] + 1e-12, `${label}: non-inverted box (${JSON.stringify(b)})`);
    if (s.k === "circle") {
      assert.ok(Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.r) && s.r >= 0, `${label}: finite circle`);
    } else if (s.k === "capsule") {
      assert.ok([s.x1, s.y1, s.x2, s.y2, s.r].every(Number.isFinite) && s.r >= 0, `${label}: finite capsule`);
    } else if (s.k === "poly") {
      for (const ring of s.rings) for (const pt of ring) {
        assert.ok(Number.isFinite(pt[0]) && Number.isFinite(pt[1]), `${label}: finite poly vertex`);
      }
    }
  }
}

// 1. Bounded Moire primitive 6 ring count & vertex budget
{
  const t0 = Date.now();
  const g = P.parseGerber(
    "%FSLAX24Y24*%\n%MOMM*%\n%AMMOIRE*\n6,0,0,1000,0.000001,0,10000000,0,0,0*%\n%ADD10MOIRE*%\nD10*\nX0Y0D03*\nM02*\n"
  );
  const dt = Date.now() - t0;
  assert.ok(dt < 1500, `adversarial Moire finished in ${dt}ms (< 1500ms)`);
  assert.ok(g.shapes.length > 0 && g.shapes.length <= 258, `Moire ring count bounded (${g.shapes.length})`);
  assert.ok(g.warnings.some(w => /moire/i.test(w)), "clamped Moire emits warning");
  assertAllShapesFinite(g, "moire");

  // Huge-diameter single-ring Moire clamps ring steps on k=0 within MAX_MOIRE_VERTS and emits a warning
  const hugeMoire = P.parseGerber(
    "%FSLAX24Y24*%\n%MOMM*%\n%AMHUGEM*6,0,0,1000000000,1,1,1,0,0,0*%\n%ADD10HUGEM*%\nD10*\nX0Y0D03*\nM02*\n"
  );
  const hugeVerts = hugeMoire.shapes.reduce((acc, s) => acc + (s.rings ? s.rings.reduce((n, r) => n + r.length, 0) : 0), 0);
  assert.ok(hugeVerts > 0 && hugeVerts <= 65536, `huge single-ring Moire vertices bounded (${hugeVerts} <= 65536)`);
  assert.ok(hugeMoire.warnings.some(w => /moire/i.test(w)), "clamped huge-diameter Moire emits warning");
  assertAllShapesFinite(hugeMoire, "hugeMoire");

  // Negative Moire parameters rejected cleanly
  const badMoire = P.parseGerber(
    "%FSLAX24Y24*%\n%MOMM*%\n%AMBADM*6,0,0,-5,0.1,0.1,3,0,0,0*%\n%ADD10BADM*%\nD10*\nX0Y0D03*\nM02*\n"
  );
  assert.equal(badMoire.shapes.length, 0);
  assert.ok(badMoire.warnings.some(w => /invalid moire/i.test(w)));
}

// 2. Guarded numeric paths: evalExpr, AD, SR, coord, AM, negative macro sizes
{
  // (a) Macro expression division by zero ($1=1/0, 0/0, inline 1/0)
  const div0 = P.parseGerber("%FSLAX24Y24*%\n%MOMM*%\n%AMZ*\n$1=1/0*\n1,1,$1,0,0*%\n%ADD10Z*%\nD10*\nX0Y0D03*\nM02*\n");
  assert.equal(div0.shapes.length, 0, "div/0 macro variable skips dependent primitive");
  assert.ok(div0.warnings.some(w => /division by zero/i.test(w)), "div/0 emits warning");
  assertAllShapesFinite(div0, "div0");

  const nanExpr = P.parseGerber("%FSLAX24Y24*%\n%MOMM*%\n%AMBAD*1,1,0/0,0,0*%\n%ADD10BAD*%\nD10*\nX0Y0D03*\nM02*\n");
  assert.equal(nanExpr.shapes.length, 0);
  assert.ok(nanExpr.warnings.length > 0);

  const negRadius = P.parseGerber("%FSLAX24Y24*%\n%MOMM*%\n%AMBAD*1,1,-2.0,0,0*%\n%ADD10BAD*%\nD10*\nX0Y0D03*\nM02*\n");
  assert.equal(negRadius.shapes.length, 0, "negative circle diameter in macro skipped");
  assert.ok(negRadius.warnings.some(w => /invalid circle diameter/i.test(w)));

  const negRect = P.parseGerber("%FSLAX24Y24*%\n%MOMM*%\n%AMBADR*21,1,-1,2,0,0,0*%\n%ADD10BADR*%\nD10*\nX0Y0D03*\nM02*\n");
  assert.equal(negRect.shapes.length, 0, "negative rect width in macro skipped");
  assert.ok(negRect.warnings.some(w => /invalid rectangle/i.test(w)));

  // (b) Invalid standard aperture sizes (NaN / Infinity / negative hole) not registered or flashed
  const badAd = P.parseGerber("%FSLAX24Y24*%\n%MOMM*%\n%ADD11R,NaNXInfinity*%\nD11*\nX0Y0D03*\nM02*\n");
  assert.equal(badAd.apertures.has(11), false, "invalid AD not registered");
  assert.equal(badAd.shapes.length, 0, "invalid AD emits no shapes");
  assert.equal(badAd.flashCount, 0, "invalid AD not flashed");
  assert.equal(badAd.warnings.length, 1, "single clear warning for invalid AD");

  const badMacroAd = P.parseGerber("%FSLAX24Y24*%\n%MOMM*%\n%AMOK*1,1,$1,0,0*%\n%ADD12OK,NaN*%\nD12*\nX0Y0D03*\nM02*\n");
  assert.equal(badMacroAd.apertures.has(12), false, "macro AD with NaN param not registered");
  assert.equal(badMacroAd.shapes.length, 0);
  assert.ok(badMacroAd.warnings.length >= 1);

  // (c) Malformed SR I/J values rejected without poisoning shapes
  const badSr = P.parseGerber("%FSLAX24Y24*%\n%MOMM*%\n%ADD10C,1*%\n%SRX2Y2I+-+J...*%\nD10*\nX0Y0D03*\n%SR*%\nM02*\n");
  assert.equal(badSr.flashCount, 1, "malformed SR does not repeat with NaN offsets");
  assert.ok(badSr.warnings.some(w => /bad SR/i.test(w)));
  assertAllShapesFinite(badSr, "badSr");

  // (d) Malformed decimal coordinates rejected without poisoning c.cur
  const badCoord = P.parseGerber(
    "%FSLAX24Y24*%\n%MOMM*%\n%ADD10C,0.5*%\nD10*\nX10000Y20000D03*\nX1.2.3Y4.5.6D03*\nX30000Y40000D03*\nM02*\n"
  );
  assert.equal(badCoord.flashCount, 2, "valid flashes before and after malformed coordinate preserved");
  assert.ok(badCoord.warnings.some(w => /invalid coordinate/i.test(w)));
  assertAllShapesFinite(badCoord, "badCoord");

  // (e) Non-integer AM primitive code rejected with warning
  const badAm = P.parseGerber("%FSLAX24Y24*%\n%MOMM*%\n%AMX*FOO,1,2*1,1,0.5,0,0*%\n%ADD10X*%\nD10*\nX0Y0D03*\nM02*\n");
  assert.equal(badAm.shapes.length, 1, "valid primitive after bad AM code still draws");
  assert.ok(badAm.warnings.some(w => /invalid primitive code/i.test(w)));

  // (f) Malformed LR value rejected cleanly
  const badLr = P.parseGerber("%FSLAX24Y24*%\n%MOMM*%\n%ADD10R,1X1*%\n%LR1.2.3*%\nD10*\nX0Y0D03*\nM02*\n");
  assert.ok(badLr.warnings.some(w => /bad object transformation|bad LR/i.test(w)));
  assertAllShapesFinite(badLr, "badLr");
}

// 3. Consecutive %SR blocks close the prior SR block instead of nesting (Gerber 2024.05 4.10.2)
{
  const srConsec = P.parseGerber([
    "%FSLAX36Y36*%", "%MOMM*%", "%ADD10C,0.5*%",
    "%SRX2Y1I5.0J0*%", "D10*", "X0Y0D03*",
    "%SRX2Y1I5.0J0*%", "D10*", "X0Y2000000D03*",
    "%SR*%", "M02*"
  ].join("\n"));
  assert.equal(srConsec.warnings.length, 0);
  assert.equal(srConsec.flashCount, 4, "two consecutive 2x1 %SR blocks yield 4 flashes, not 6");
  const pts = srConsec.flashes.map(f => [+f.x.toFixed(3), +f.y.toFixed(3)]).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  assert.deepEqual(pts, [[0, 0], [5, 0], [0, 2], [5, 2]]);
}

// 4. Aperture dimensions captured in %AD definition-time units across G70/G71 switches
{
  const unitSwitch = P.parseGerber(
    "%FSLAX26Y26*%%MOIN*%%ADD10C,0.01*%%ADD11R,0.02X0.01*%%AMMC*1,1,0.01,0,0*%%ADD12MC*%G71*D10*X1000000Y0D03*X2000000Y0D01*D11*X5000000Y0D03*D12*X8000000Y0D03*M02*"
  );
  assert.equal(unitSwitch.warnings.length, 0);
  const cFlash = unitSwitch.flashes[0].shapes[0];
  assert.ok(Math.abs(cFlash.r * 2 - 0.254) < 1e-6, `C,0.01 defined under %MOIN*% stays 0.254mm after G71* (got ${cFlash.r * 2})`);
  assert.ok(Math.abs(unitSwitch.flashes[0].x - 1.0) < 1e-6, "coordinate after G71* is in mm");
  assert.ok(Math.abs(unitSwitch.draws[0].width - 0.254) < 1e-6, "draw sweepWidth preserves definition-time inch unit");
  const rBox = P.shapeBox(unitSwitch.flashes[1].shapes[0]);
  assert.ok(Math.abs((rBox[2] - rBox[0]) - 0.508) < 1e-6, "R,0.02X0.01 width stays 0.508mm after G71*");
  const mCircle = unitSwitch.flashes[2].shapes[0];
  assert.ok(Math.abs(mCircle.r * 2 - 0.254) < 1e-6, "macro primitive diameter preserves definition-time inch unit");
}

// 5. Layer classification (KiCad Protel *-In1_Cu.g2, Altium .G1 vs .GP1) & Gerber Diff pairing
{
  const SAMPLE = "%FSLAX36Y36*%\n%MOMM*%\n%ADD10C,0.5*%\nD10*\nX0Y0D03*\nM02*\n";
  // KiCad Protel inner layers without X2 headers
  assert.equal(P.classifyLayer("board-In1_Cu.g2", null, "gerber").pcbLayer, "Inner 1");
  assert.equal(P.classifyLayer("board-In2_Cu.g3", null, "gerber").pcbLayer, "Inner 2");
  assert.equal(P.classifyLayer("board-In4_Cu.g5", null, "gerber").pcbLayer, "Inner 4");
  assert.equal(P.classifyLayer("board_copper_inner_l1.g2", null, "gerber").pcbLayer, "Inner 1");
  assert.equal(P.classifyLayer("board_copper_inner_l2.gbr", null, "gerber").pcbLayer, "Inner 1");
  assert.equal(P.classifyLayer("board_copper_inner_l3.gbr", null, "gerber").pcbLayer, "Inner 2");
  assert.equal(P.classifyLayer("dir\\In1_Cu.g2", null, "gerber").pcbLayer, "Inner 1", "Windows backslash directory prefix stripped");
  assert.equal(P.layerOf("C:\\fab\\In2_Cu.g3", null), "Copper,Inner2", "layerOf strips Windows backslash prefix");

  // KiCad Protel 4-layer set pairs 1:1 with Altium 4-layer set
  const kicadSet = ["board-F_Cu.gtl", "board-In1_Cu.g2", "board-In2_Cu.g3", "board-B_Cu.gbl"].map(n => P.parseFile(n, SAMPLE));
  const altiumSet = ["board.GTL", "board.G1", "board.G2", "board.GBL"].map(n => P.parseFile(n, SAMPLE));
  const pairs4 = GD.pairEntries(kicadSet, altiumSet);
  const map4 = Object.fromEntries(pairs4.map(p => [p.aName, p.bName]));
  assert.deepEqual(map4, {
    "board-F_Cu.gtl": "board.GTL",
    "board-In1_Cu.g2": "board.G1",
    "board-In2_Cu.g3": "board.G2",
    "board-B_Cu.gbl": "board.GBL"
  }, "KiCad Protel inner layers pair 1:1 with Altium .G1/.G2 without +1 shift");

  // Altium .G1/.G2 signals vs .GP1/.GP2 planes do not collide or mispair in pass 4
  const mixedA = ["b.G1", "b.GP1", "b.G2", "b.GP2"].map(n => P.parseFile(n, SAMPLE));
  const signalsB = ["b.G1", "b.G2", "b.G3", "b.G4"].map(n => P.parseFile(n, SAMPLE));
  assert.equal(mixedA[0].pcbLayer, "Inner 1");
  assert.equal(mixedA[1].pcbLayer, "Plane 1");
  assert.equal(mixedA[1].polarity, "Negative");
  const pairsMixed = GD.pairEntries(mixedA, signalsB);
  const byA = Object.fromEntries(pairsMixed.filter(p => p.a).map(p => [p.aName, p.bName]));
  assert.deepEqual(byA, {
    "b.G1": "b.G1",
    "b.GP1": "—",
    "b.G2": "b.G2",
    "b.GP2": "—"
  }, "unmatched .GP1/.GP2 planes never mispair with unrelated .G3/.G4 signal layers");
}

// 6. flatShapes() on %LPC*% and %LPD*% macro groups: zero phantom dark ink, transparent holes & notches
{
  // (a) Ring macro flashed under %LPC*% on an empty layer
  const lpcRing = P.parseGerber(
    "%FSLAX46Y46*%\n%MOMM*%\n%AMRING*1,1,4.0,0,0*1,0,2.0,0,0*%\n%ADD10RING*%\n%LPC*%\nD10*\nX0Y0D03*\nM02*\n"
  );
  const g = P.gridFor([[-3, -3, 3, 3]], 0.05);
  assert.equal(P.count(P.rasterize(lpcRing.shapes, g)), 0, "CPU rasterize of %LPC*% ring on empty layer is 0");
  const flat = P.flatShapes(lpcRing.shapes);
  assert.ok(flat.every(s => s.dark === false), "flatShapes never emits dark:true primitives from %LPC*% group");
  assert.equal(P.count(P.rasterize(flat, g)), 0, "flatShapes rasterized on empty layer paints 0 phantom dark px");

  // (b) Ring macro flashed under %LPC*% on top of a solid dark copper pour: hole stays dark, ring cleared
  const lpcOnCopper = P.parseGerber([
    "%FSLAX46Y46*%", "%MOMM*%",
    "%ADD10R,10X10*%",
    "%AMRING*1,1,4.0,0,0*1,0,2.0,0,0*%",
    "%ADD11RING*%",
    "%LPD*%", "D10*", "X0Y0D03*",
    "%LPC*%", "D11*", "X0Y0D03*",
    "M02*"
  ].join("\n"));
  const g2 = P.gridFor([[-6, -6, 6, 6]], 0.05);
  const cpuImg = P.rasterize(lpcOnCopper.shapes, g2);
  const flatImg = P.rasterize(P.flatShapes(lpcOnCopper.shapes), g2);
  const cmp = P.compareImages(cpuImg, flatImg, g2, null, {distance: false});
  assert.equal(cmp.xorArea, 0, "CPU and flatShapes match pixel-for-pixel for %LPC*% ring macro over copper");

  // (c) Complex macro with crossing exposure-off bar + re-exposed center dot under both %LPD*% and %LPC*%
  for (const pol of ["%LPD*%", "%LPC*%"]) {
    const complex = P.parseGerber([
      "%FSLAX46Y46*%", "%MOMM*%",
      "%ADD10R,6X6*%",
      "%AMT*1,1,4,0,0*1,0,2,0,0*1,1,0.8,0,0*21,0,5,0.4,0,0,0*%",
      "%ADD11T*%",
      "%LPD*%", "D10*", "X0Y0D03*",
      pol, "D11*", "X0Y0D03*",
      "M02*"
    ].join("\n"));
    const g3 = P.gridFor([[-4, -4, 4, 4]], 0.025);
    const a = P.rasterize(complex.shapes, g3);
    const b = P.rasterize(P.flatShapes(complex.shapes), g3);
    const diff = P.compareImages(a, b, g3, null, {distance: false});
    assert.ok(diff.xorArea < 0.02, `${pol} complex crossing macro matches CPU rasterize (xorArea=${diff.xorArea})`);
  }

  // (d) Mirrored (%LMX*% / %LMY*%) multi-ring macro (Primitive 6 Moire + exposure-off cutout) preserves inner hole winding
  for (const lm of ["%LMX*%", "%LMY*%"]) {
    const mirroredRing = P.parseGerber([
      "%FSLAX46Y46*%", "%MOMM*%",
      "%AMMR*6,0,0,6,1,0.5,1,0,0,0*21,0,2,1,2,0,0*%",
      "%ADD10MR*%",
      "%LPD*%", lm, "D10*", "X0Y0D03*", "M02*"
    ].join("\n"));
    const gm = P.gridFor([[-4, -4, 4, 4]], 0.025);
    const cpuM = P.rasterize(mirroredRing.shapes, gm);
    const flatM = P.rasterize(P.flatShapes(mirroredRing.shapes), gm);
    const dm = P.compareImages(cpuM, flatM, gm, null, {distance: false});
    assert.ok(dm.xorArea < 0.02, `${lm} mirrored multi-ring macro matches CPU rasterize (xorArea=${dm.xorArea})`);
  }

  // (e) Zero-area exposure-off cutters are skipped without 4^k polygon duplication
  const zeroCut = P.parseGerber([
    "%FSLAX46Y46*%", "%MOMM*%",
    "%AMZC*21,1,4,4,0,0,0*21,0,0,5,0,0,0*21,0,0,5,0,0,0*21,0,0,5,0,0,0*21,0,0,5,0,0,0*21,0,0,5,0,0,0*21,0,0,5,0,0,0*%",
    "%ADD10ZC*%",
    "D10*", "X0Y0D03*", "M02*"
  ].join("\n"));
  const flatZC = P.flatShapes(zeroCut.shapes);
  assert.equal(flatZC.length, 1, `zero-area exposure-off cutters do not duplicate polygons (got ${flatZC.length})`);
}

// 7b. Gerber Overlay camOverlayProvider() yields null when a visible negative copper layer is present
// so WebGL2 falls back cleanly to the 2D paintLayerBuffer negative-inversion path.
{
  const fs = require("node:fs");
  let registeredProvider = null;
  const sandbox = {
    console, setTimeout, clearTimeout,
    WaffleGerberParser: P,
    WaffleCanvasGPU: { setCamOverlay(fn) { registeredProvider = fn; }, hasActiveCamOverlay: () => false },
    WaffleNavHost: { doc: () => ({id: "pcb1", kind: "pcb"}), project: () => ({id: "p1", documents: []}), redraw() {}, invalidate() {}, syncChecks() {} }
  };
  sandbox.globalThis = sandbox;
  new Function("globalThis", fs.readFileSync(appFile("gerber-overlay.js"), "utf8"))(sandbox);
  assert.equal(typeof registeredProvider, "function", "gerber-overlay registers GPU camOverlayProvider");
  const doc = {id: "pcb1", kind: "pcb"};
  const posEntry = P.parseFile("Board.GTL", "%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,1.0*%\nD10*\nX0Y0D03*\nM02*\n");
  const negEntry = P.parseFile("Board.GP1", "%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,1.0*%\nD10*\nX0Y0D03*\nM02*\n");
  sandbox.WaffleGerberOverlay.setEntries([posEntry]);
  assert.ok(registeredProvider(doc) !== null, "positive copper overlay uses GPU provider");
  sandbox.WaffleGerberOverlay.setEntries([posEntry, negEntry]);
  assert.equal(registeredProvider(doc), null, "visible negative copper plane makes GPU provider return null for 2D fallback");
  // Hiding the negative copper layer re-enables the GPU provider
  sandbox.WaffleGerberOverlay.state().layers[1].visible = false;
  assert.ok(registeredProvider(doc) !== null, "hidden negative copper plane allows GPU provider again");
}

// 7. Negative copper polarity in compareFiles() / compareLayer()
{
  const pos = [
    "%TF.FileFunction,Copper,L2,Inr,Plane*%",
    "%TF.FilePolarity,Positive*%",
    "%FSLAX46Y46*%", "%MOMM*%",
    "%LPD*%",
    "G36*", "X0Y0D02*", "X10000000Y0D01*", "X10000000Y10000000D01*", "X0Y10000000D01*", "X0Y0D01*", "G37*",
    "%LPC*%", "%ADD10C,1.0*%", "D10*", "X5000000Y5000000D03*",
    "M02*"
  ].join("\n");
  const neg = [
    "%TF.FilePolarity,Negative*%",
    "%FSLAX46Y46*%", "%MOMM*%",
    "%LPD*%", "%ADD10C,1.0*%", "D10*", "X5000000Y5000000D03*",
    "M02*"
  ].join("\n");
  const res = P.compareFiles(neg, pos, {kind: "gerber", pixel: 0.05});
  assert.ok(res.raw.xorArea < 0.05, `negative vs positive identical plane xorArea=${res.raw.xorArea} should be ~0`);

  // Soldermask Negative polarity still compares openings directly (not inverted to full board)
  const mask1 = "%TF.FileFunction,Soldermask,Top*%\n%TF.FilePolarity,Negative*%\n%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,1.0*%\nD10*\nX5000000Y5000000D03*\nM02*\n";
  const mask2 = "%TF.FileFunction,Soldermask,Top*%\n%TF.FilePolarity,Negative*%\n%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,1.0*%\nD10*\nX5000000Y5000000D03*\nM02*\n";
  const maskRes = P.compareFiles(mask1, mask2, {kind: "gerber", pixel: 0.05});
  assert.equal(maskRes.raw.xorArea, 0);
  assert.ok(maskRes.raw.areaA < 1.0, "soldermask area is the opening (~0.785 mm²), not inverted board");
}

// 8. Numeric identity deprecated image commands pass with zero warnings; non-identity still warn
{
  const id = P.parseGerber(
    "%FSLAX46Y46*%%MOMM*%%SFA1.000B1.000*%%OFA0.000B0.000*%%IR0.0*%%MIA0B0*%%IPPOS*%%ASAXBY*%M02*"
  );
  assert.deepEqual(id.warnings, [], "numeric identity SF/OF/IR/MI/IP/AS emit zero warnings");

  const nonId = P.parseGerber(
    "%FSLAX46Y46*%%MOMM*%%SFA2.000B1.000*%%OFA0.500B0.000*%%IR90.0*%%MIA1B0*%M02*"
  );
  assert.equal(nonId.warnings.length, 4, "non-identity deprecated image commands still emit warnings");
}

// 9. Legacy modal D-code (D03/D02/D01) and .gbx Gerber X2 extension
{
  const modalD03 = P.parseGerber(
    "%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,0.5*%\nD10*\nX1000000Y1000000D03*\nX3000000Y1000000*\nX5000000Y1000000*\nM02*\n"
  );
  assert.equal(modalD03.warnings.length, 0);
  assert.equal(modalD03.flashCount, 3, "omitted D-code after D03 repeats D03 flash");
  assert.equal(modalD03.drawCount, 0, "omitted D-code after D03 does not draw");

  const modalD02 = P.parseGerber(
    "%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,0.5*%\nD10*\nX0Y0D02*\nX2000000Y0*\nX4000000Y0D01*\nX6000000Y0*\nM02*\n"
  );
  assert.equal(modalD02.drawCount, 2, "omitted D-code after D02 moves; omitted D-code after D01 draws");
  assert.deepEqual(modalD02.draws[0].points, [[2, 0], [4, 0]]);
  assert.deepEqual(modalD02.draws[1].points, [[4, 0], [6, 0]]);

  assert.equal(P.isCamFilename("board.gbx"), true, ".gbx recognized as CAM filename");
  assert.equal(P.isCamFilename("board-F_Cu.GBX"), true, ".GBX recognized case-insensitively");
  assert.equal(P.isExcellonText("M48\n", "board.gbx"), false, ".gbx recognized as Gerber, not Excellon");
  assert.ok(P.CAM_ACCEPT.includes(".gbx"), "CAM_ACCEPT includes .gbx");
}

console.log("PASS gerber-parse-systemic: all 9 systemic parser/diff/overlay invariants verified");
