"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");

require(appFile("gerber-parse.js"));
require(appFile("zip.js"));
require(appFile("sexpr.js"));
require(appFile("worker-pool.js"));

const P = globalThis.AtriumGerberParser;

// 1. %AB aperture block, %SR nested step-and-repeat, %LM/%LR/%LS transforms, %AM 2/22/6, G91, X2 %TO.
const extGerber = [
  "%TF.FileFunction,Copper,L1,Top*%",
  "%TF.FilePolarity,Positive*%",
  "%FSLAX36Y36*%",
  "%MOMM*%",
  "%LPD*%",
  // Macro with Primitive 22 (lower-left rect), Primitive 2 (vector line), Primitive 6 (moire)
  "%AMCOMPLEX*22,1,0.4,0.2,0,0,0*2,1,0.1,0,0,1,0,0*6,0,0,1.2,0.1,0.1,2,0.05,1.2,0*%",
  "%ADD10C,0.5*%",
  "%ADD11COMPLEX*%",
  // Aperture Block D20 containing two flashes
  "%ABD20*%",
  "D10*",
  "X-500000Y0D03*",
  "X500000Y0D03*",
  "%AB*%",
  // Nested SR inside outer SR: outer X2 Y2 (4x), inner X2 Y1 (2x) -> 8 instances
  "%SRX2Y2I10.0J10.0*%",
  "%SRX2Y1I3.0J0.0*%",
  "D10*",
  "X0Y0D03*",
  "%SR*%",
  "%SR*%",
  // Transforms %LM/%LR/%LS + Aperture Block flash + G91 incremental + X2 attributes
  "%TA.AperFunction,SMDPad,CuDef*%",
  "%TO.N,VCC_3V3*%",
  "%TO.C,U1*%",
  "%TO.P,U1,1*%",
  "%LMX*%",
  "%LR90*%",
  "%LS2*%",
  "D20*",
  "X20000000Y5000000D03*",
  "%LMN*%",
  "%LR0*%",
  "%LS1*%",
  "%TD*%",
  "G91*",
  "D10*",
  "X1000000Y0D02*",
  "X2000000Y1000000D01*",
  "G90*",
  // LPC clear cutout punching inside a LPD G36 region
  "%TO.N,GND*%",
  "G36*",
  "X30000000Y0D02*",
  "X34000000Y0D01*",
  "X34000000Y4000000D01*",
  "X30000000Y4000000D01*",
  "X30000000Y0D01*",
  "D02*",
  "G37*",
  "%LPC*%",
  "D11*",
  "X32000000Y2000000D03*",
  "%LPD*%",
  "M02*"
].join("\n");

const g = P.parseGerber(extGerber);
assert.equal(g.warnings.length, 0, "no warnings parsing extended Gerber: " + g.warnings.join("; "));
// Outer SR (2x2=4) * inner SR (2x1=2) -> 8 flashes from SR + 1 block flash D20 + 1 flash D11 = 10 flash commands
assert.equal(g.flashCount, 10, "nested %SR + %AB flashes counted accurately");
// Check block transform on D20: X20, Y5 with LR90, LS2, offsets (-0.5, 0) and (+0.5, 0)
// LMX flips x -> (+0.5,0) and (-0.5,0), LR90 maps (x,y) -> (-y, x) => (0, +1) and (0, -1) after LS2 -> Y=6 and Y=4!
const abFlashes = g.flashes.filter(f => f.ap?.code === 10 && f.attrs?.[".C"] === "U1");
assert.equal(abFlashes.length, 2, "X2 attributes .C inherited into %AB block child flashes");
assert.equal(abFlashes[0].attrs[".N"], "VCC_3V3");
assert.equal(abFlashes[0].attrs[".P"], "U1,1");
const ys = abFlashes.map(f => +f.y.toFixed(3)).sort((a, b) => a - b);
assert.deepEqual(ys, [4, 6], "LR90 + LS2 + LMX transform applied to %AB block coordinates");

// Verify G91 incremental draw: start (20,5) -> D02 +1,+0 -> (21,5) -> D01 +2,+1 -> (23,6)
assert.equal(g.drawCount, 1);
const drawPts = g.draws[0].points;
assert.ok(Math.abs(drawPts[0][0] - 21) < 1e-6 && Math.abs(drawPts[0][1] - 5) < 1e-6, "G91 D02 move");
assert.ok(Math.abs(drawPts[1][0] - 23) < 1e-6 && Math.abs(drawPts[1][1] - 6) < 1e-6, "G91 D01 draw");

// Verify LPC cutout inside LPD G36 region actually clears raster pixels at (32, 2)!
const grid = P.gridFor([g.bbox], 0.05);
const img = P.rasterize(g.shapes, grid);
const pxAt = (x, y) => {
  const ix = Math.round((x - grid.x0) / grid.s - 0.5);
  const iy = Math.round((y - grid.y0) / grid.s - 0.5);
  return img[iy * grid.w + ix];
};
assert.equal(pxAt(30.5, 0.5), 1, "dark LPD region corner filled");
assert.equal(pxAt(32.02, 2.02), 0, "LPC clear macro D11 cleared inside dark region");

// 2. hitInspect on X2 flash, G91 draw, and Excellon G91 drill/slot
const hitFlash = P.hitInspect({ name: "top.gbr", kind: "gerber", parsed: g, shapes: g.shapes }, [20, 6], 0.05);
assert.ok(hitFlash && hitFlash.kind === "Flash" && hitFlash.net === "VCC_3V3" && hitFlash.component === "U1");

const drlText = [
  "M48",
  "METRIC,TZ",
  "T01C0.800",
  "%",
  "T01",
  "G90",
  "X005000Y005000",
  "G91",
  "X002000Y000000",
  "G90",
  "X010000Y005000G85X012000Y005000",
  "M30"
].join("\n");
const drl = P.parseFile("test-Plated.TXT", drlText);
assert.equal(drl.warnings.length, 0);
assert.equal(drl.parsed.hits.length, 2);
assert.equal(drl.parsed.hits[1].x, 7, "Excellon G91 relative drill coordinate");
assert.equal(drl.parsed.slots.length, 1);
const hitDrill = P.hitInspect(drl, [7, 5], 0.05);
assert.ok(hitDrill && hitDrill.kind === "Drill hit" && hitDrill.diameter === 0.8);
const hitSlot = P.hitInspect(drl, [11, 5], 0.05);
assert.ok(hitSlot && hitSlot.kind === "Drill slot");

// 3. Multi-layer Altium GerberX2 + KiCad classifyLayer
assert.equal(P.classifyLayer("Board_Copper_Signal_1.gbr", { attributes: { file: { ".FileFunction": "Copper,L3,Inr,Signal" } } }, "gerber").pcbLayer, "Inner 2");
assert.equal(P.classifyLayer("Board-F_Mask.gbr", null, "gerber").pcbLayer, "Top mask");
assert.equal(P.classifyLayer("Board-NPTH_Drill.drl", null, "excellon").pcbLayer, "Drill drawing");

// 4. Edge-case guards: %SRX0 validation, %AB inside %SR flashCount, Excellon G05 reset, non-CAM .txt filtering
const srZero = P.parseGerber("%FSLAX36Y36*%\n%MOMM*%\n%ADD10C,0.5*%\n%SRX0Y2I1J1*%\nD10*\nX0Y0D03*\n%SR*%\nM02*\n");
assert.ok(srZero.warnings.some(w => /bad SR/.test(w)), "%SRX0 triggers warning without corrupting flashCount");
assert.equal(srZero.flashCount, 1);

const srAb = P.parseGerber([
  "%FSLAX36Y36*%", "%MOMM*%", "%ADD10C,0.4*%",
  "%ABD20*%", "D10*", "X-500000Y0D03*", "X500000Y0D03*", "%AB*%",
  "%SRX2Y2I5J5*%", "D20*", "X0Y0D03*", "%SR*%", "M02*"
].join("\n"));
assert.equal(srAb.flashCount, 4, "%AB block flashed inside 2x2 %SR counts 4 block flashes cleanly");
assert.equal(srAb.flashes.filter(f => f.fromBlock).length, 8, "all 8 expanded child flashes exist for hitInspect");

const drlG05 = P.parseExcellon("M48\nMETRIC,TZ\nT01C0.6\n%\nT01\nG00X001000Y001000\nM15\nG01X002000Y001000\nM16\nG05\nX005000Y005000\nM30\n");
assert.equal(drlG05.hits.length, 1, "first hole after G05 exits route mode cleanly");
assert.equal(drlG05.hits[0].x, 5);

assert.equal(P.isCamFilename("Board-DrillReport.txt"), false, "DrillReport.txt is excluded from CAM files");
assert.equal(P.isCamFilename("Fabrication-Readme.txt"), false, "Readme.txt is excluded from CAM files");
assert.equal(P.isCamFilename("notes.txt"), false, "generic notes.txt is excluded from CAM files");
assert.equal(P.isCamFilename("Board-Plated.TXT"), true, "Plated.TXT recognized as CAM drill file");
assert.equal(P.isCamFilename("Board-NonPlated.TXT"), true, "NonPlated.TXT recognized as CAM drill file");

// 5. ZIP extraction via AtriumImportFormats.unzip (sexpr.js)
const zipBytes = globalThis.AtriumZip.create([
  { name: "Copper_Top.GTL", data: extGerber },
  { name: "Plated.TXT", data: drlText },
  { name: "Board-DrillReport.txt", data: "Tool Report" },
  { name: "README.md", data: "ignore non-CAM" }
]);
const extracted = P.extractArchive(zipBytes);
assert.equal(extracted.length, 2, "extracts CAM files and skips DrillReport.txt and README.md");
assert.deepEqual(extracted.map(e => e.name).sort(), ["Copper_Top.GTL", "Plated.TXT"]);

// 5b. Clear-polarity-only (%LPC*%) layer keeps dark bbox null while exposing contentBox and file fit bounds
{
  const clearOnly = "%FSLAX36Y36*%\n%MOMM*%\n%ADD10C,0.2*%\n%LPD*%\n%LPC*%\nD10*\nX1000000Y-2000000D02*\nX5000000Y-6000000D01*\nG36*\nX2000000Y-3000000D02*\nX4000000Y-3000000D01*\nX4000000Y-5000000D01*\nX2000000Y-5000000D01*\nX2000000Y-3000000D01*\nG37*\nM02*\n";
  const g = P.parseGerber(clearOnly);
  assert.equal(g.bbox, null, "dark-only bbox remains null for comparison");
  assert.ok(Array.isArray(g.contentBox) && g.contentBox.every(Number.isFinite));
  assert.ok(Math.abs(g.contentBox[0] - 0.9) < 1e-6 && Math.abs(g.contentBox[2] - 5.1) < 1e-6);
  const f = P.parseFile("ClearOnly.gbo", clearOnly);
  assert.deepEqual(f.bbox, g.contentBox, "parseFile exposes contentBox fallback as fit bbox");
  assert.deepEqual(f.contentBox, g.contentBox);
  const hit = P.hitInspect(f, [3.0, -4.0]);
  assert.ok(hit && hit.polarity === "Clear (LPC)", "hitInspect inspects clear-only shapes");
}

// 6. Async worker pool parseFileAsync + compareAsync + Hausdorff clusters (__testDone for JSC compatibility)
globalThis.__testDone = (async () => {
  const refG = "%FSLAX36Y36*%\n%MOMM*%\n%ADD10C,1.0*%\n%LPD*%\nD10*\nX5000000Y5000000D03*\nM02*\n";
  const outG = "%FSLAX36Y36*%\n%MOMM*%\n%ADD10C,1.0*%\n%LPD*%\nD10*\nX8000000Y5000000D03*\nM02*\n";
  const parsedAsync = await P.parseFileAsync("Top.GTL", refG);
  assert.equal(parsedAsync.parsed.flashCount, 1);
  const cmp = await P.compareAsync(refG, outG, { pixel: 0.02 });
  assert.ok(cmp.raw.xorArea > 1.0, "shifted pad produces non-zero XOR area");
  assert.ok(cmp.raw.maxDev >= 2.8, "Hausdorff maxDev ~3.0mm for 3mm shift");
  assert.ok(cmp.raw.components.largest.length >= 2, "clusters emitted for A and B discrepancies");
  console.log("PASS gerber-parse-ext: %AB, nested %SR, %LM/%LR/%LS, %AM 2/22/6, G91, G05, X2, hitInspect, ZIP, worker compare");
})();
if (typeof require !== "undefined" && require.main === module) {
  globalThis.__testDone.catch(e => { console.error(e); process.exitCode = 1; });
}
