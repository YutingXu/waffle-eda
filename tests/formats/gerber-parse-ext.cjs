"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");

require(appFile("gerber-parse.js"));
require(appFile("zip.js"));
require(appFile("sexpr.js"));
require(appFile("worker-pool.js"));

const P = globalThis.WaffleGerberParser;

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

// 5. ZIP extraction via WaffleImportFormats.unzip (sexpr.js)
const zipBytes = globalThis.WaffleZip.create([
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

// 5c. A round-pen arc draw is one arc shape, boxed, rasterized and hit exactly; renderers that
// only draw capsules get the chord chain the parser used to emit (flatShapes).
{
  const H = "%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,0.1*%\nD10*\nG75*\n";
  const quarter = P.parseGerber(H + "X1000000Y0D02*\nG03X0Y1000000I-1000000J0D01*\nM02*");
  assert.equal(quarter.shapes.length, 1, "one shape per arc draw, not one capsule per chord");
  const [arc] = quarter.shapes;
  assert.equal(arc.k, "arc");
  assert.deepEqual(P.shapeBox(arc).map(v => +v.toFixed(9)), [-0.05, -0.05, 1.05, 1.05], "the box is the ends plus the half width");
  const half = P.parseGerber(H + "X1000000Y0D02*\nG03X-1000000Y0I-1000000J0D01*\nM02*").shapes[0];
  assert.deepEqual(P.shapeBox(half).map(v => +v.toFixed(9)), [-1.05, -0.05, 1.05, 1.05], "the box takes the circle's top within the sweep");
  const at = (shapes, x, y) => P.rasterize(shapes, {x0: x - .0005, y0: y - .0005, s: .001, w: 1, h: 1})[0];
  const c45 = Math.SQRT1_2;
  assert.equal(at(quarter.shapes, c45 * 1.049, c45 * 1.049), 1, "inside the outer edge");
  assert.equal(at(quarter.shapes, c45 * 1.051, c45 * 1.051), 0, "outside the outer edge");
  assert.equal(at(quarter.shapes, c45 * .951, c45 * .951), 1, "inside the inner edge");
  assert.equal(at(quarter.shapes, c45 * .949, c45 * .949), 0, "outside the inner edge");
  assert.equal(at(quarter.shapes, -.3, -.3), 0, "the rest of the circle stays empty");
  assert.equal(at(quarter.shapes, 1.03, -.03), 1, "round start cap");
  assert.equal(at(quarter.shapes, -.03, 1.03), 1, "round end cap");
  assert.equal(at([half], 0, -1), 0, "the lower half of a counter-clockwise half turn stays empty");
  const cw = P.parseGerber(H + "X1000000Y0D02*\nG02X-1000000Y0I-1000000J0D01*\nM02*").shapes;
  assert.equal(at(cw, 0, -1), 1, "a clockwise half turn covers the lower half");
  assert.equal(at(cw, 0, 1), 0);
  const most = P.parseGerber(H + "X1000000Y0D02*\nG03X0Y-1000000I-1000000J0D01*\nM02*").shapes;
  assert.ok([[0, 1], [-1, 0], [-c45, -c45]].every(([x, y]) => at(most, x, y) === 1), "three quarters of a turn");
  assert.equal(at(most, c45, -c45), 0, "the last quarter stays empty");
  const mostEntry = {name: "arc.gbr", kind: "gerber", parsed: {flashes: [], draws: [], shapes: most}};
  assert.equal(P.hitInspect(mostEntry, [-c45, -c45], 0.01)?.kind, "Segment", "the arc shape itself is hit within its sweep");
  assert.equal(P.hitInspect(mostEntry, [c45, -c45], 0.01), null);
  const full = P.parseGerber(H + "X1000000Y0D02*\nG03X1000000Y0I-1000000J0D01*\nM02*").shapes;
  assert.ok([[0, 1], [-1, 0], [0, -1]].every(([x, y]) => at(full, x, y) === 1), "G75 with equal ends is a full circle");
  const hit = P.hitInspect({name: "arc.gbr", kind: "gerber", parsed: quarter, shapes: quarter.shapes}, [c45, c45], 0.01);
  assert.equal(hit?.kind, "Arc draw");
  const chords = P.flatShapes(quarter.shapes);
  assert.equal(chords.length, quarter.draws[0].points.length - 1, "one capsule per chord of the parsed draw");
  assert.ok(chords.every((s, i) => s.k === "capsule" && s.r === .05 && s.x1 === quarter.draws[0].points[i][0] && s.y2 === quarter.draws[0].points[i + 1][1]));
  assert.equal(P.flatShapes(quarter.shapes), chords, "flattened once per shape list");
  const flashes = P.parseGerber(H + "X0Y0D03*\nM02*").shapes;
  assert.equal(P.flatShapes(flashes), flashes, "lists without arcs pass through");
  // An aperture block with an arc, flashed mirrored and stepped: the arc moves and reverses.
  const block = P.parseGerber("%FSLAX46Y46*%\n%MOMM*%\n%ABD20*%\n%ADD10C,0.1*%\nD10*\nG75*\nX1000000Y0D02*\nG03X0Y1000000I-1000000J0D01*\n%AB*%\n%SRX2Y1I10J0*%\n%LMX*%\nD20*\nX5000000Y0D03*\n%SR*%\nM02*");
  assert.deepEqual(block.shapes.map(s => s.k), ["arc", "arc"]);
  for (const dx of [0, 10]) {
    assert.equal(at(block.shapes, dx + 5 - c45, c45), 1, "mirrored arc copy at +" + dx);
    assert.equal(at(block.shapes, dx + 5 + c45, c45), 0, "nothing where the unmirrored arc would be");
  }
  assert.equal(P.hitInspect({name: "block.gbr", kind: "gerber", parsed: block, shapes: block.shapes}, [15 - c45, c45], 0.01)?.kind, "Flash", "the flashed block's arc is hit exactly");
  assert.equal(P.hitInspect({name: "block.gbr", kind: "gerber", parsed: block, shapes: block.shapes}, [15 - .5, .5], 0.01), null, "inside the arc's circle is empty");
  // A zero-sweep G74 arc mirrored so it starts exactly on the +X axis: only its round ends paint.
  const zero = P.parseGerber("%FSLAX46Y46*%\n%MOMM*%\n%ABD20*%\n%ADD10C,0.1*%\nD10*\nG74*\nX1000000Y0D02*\nG02X1000000Y0I1000000J0D01*\n%AB*%\n%LMX*%\nD20*\nX0Y0D03*\nM02*");
  assert.deepEqual([zero.shapes[0].a0, zero.shapes[0].da], [0, 0]);
  assert.deepEqual(zero.bbox.map(v => +v.toFixed(9)), [-1.05, -0.05, -0.95, 0.05], "a zero sweep adds no circle extreme to the box");
  assert.equal(at(zero.shapes, -1, 0), 1);
  assert.equal(at(zero.shapes, -3, 0), 0, "nor paints the far side of its circle");
  assert.equal(P.parseGerber(H + "X1000000Y0D02*\nG03X0Y1000000I-1000000J0D01*\nM02*", {chord: .05}).shapes[0].k, "arc");
  // A radius mismatch beyond the chord keeps the chord-by-chord sweep of the authored spiral.
  assert.ok(P.parseGerber(H + "X1000000Y0D02*\nG03X0Y1100000I-1000000J0D01*\nM02*").shapes.every(s => s.k === "capsule"));
}

// 5d. Thermals follow the chord tolerance like every other curve.
{
  const g = P.parseGerber("%FSLAX46Y46*%\n%MOMM*%\n%AMTH*7,0,0,2,1,0.2,0*%\n%ADD10TH*%\nD10*\nX0Y0D03*\nM02*");
  assert.equal(g.shapes.length, 4);
  assert.ok(g.shapes[0].rings[0].length <= 60, "a 2 mm thermal ring has " + g.shapes[0].rings[0].length + " points, not 362");
  const at = (x, y) => P.rasterize(g.shapes, {x0: x - .005, y0: y - .005, s: .01, w: 1, h: 1})[0];
  assert.equal(at(.75, 0), 0, "gap");
  assert.equal(at(.53, .53), 1, "ring");
}

// 5e. Hover tests only the items whose box is near the pointer.
{
  const rows = [];
  for (let k = 0; k < 200; k++) rows.push("X" + k * 1000000 + "Y0D03*", "X" + k * 1000000 + "Y5000000D02*", "X" + (k * 1000000 + 500000) + "Y5000000D01*");
  const g = P.parseGerber("%FSLAX46Y46*%\n%MOMM*%\n%ADD10C,0.3*%\nD10*\n" + rows.join("\n") + "\nM02*");
  const touched = new Set();
  const count = list => list.map(item => new Proxy(item, {get(t, k) { if (k === "shapes" || k === "points") touched.add(t); return t[k]; }}));
  g.flashes = count(g.flashes);
  g.draws = count(g.draws);
  const entry = {name: "grid.gbr", kind: "gerber", parsed: g, shapes: g.shapes};
  assert.equal(P.hitInspect(entry, [100.1, 0])?.kind, "Flash");
  touched.clear();
  assert.equal(P.hitInspect(entry, [50.25, 5])?.kind, "Draw");
  assert.equal(P.hitInspect(entry, [50.5, 2.5]), null);
  assert.ok(touched.size <= 4, "two hovers tested " + touched.size + " of 400 flashes and draws");
}

// 5f. Excellon routed arcs (XNC 2021.11, 3.13-3.14: G02/G03 X Y A; I/J centre offsets) and the R repeat.
{
  const drill = body => P.parseExcellon("M48\nMETRIC,TZ\nT01C0.2\n%\nG90\nT01\n" + body + "\nM30\n");
  const ink = (d, x, y) => P.rasterize(P.excellonShapes(d), {x0: x - .005, y0: y - .005, w: 1, h: 1, s: .01})[0];
  const cw = drill("G00X0Y0\nM15\nG02X2.0Y0A1.0\nM16");
  assert.deepEqual([cw.slots.length, cw.hits.length, cw.warnings], [1, 0, []], "a routed G02 arc is one slot");
  assert.deepEqual([ink(cw, 1, 1), ink(cw, 1, -1), ink(cw, 0, 0), ink(cw, 2, 0)], [1, 0, 1, 1], "clockwise from (0,0) to (2,0) passes over the top");
  const ij = drill("G00X0Y0\nM15\nG02X2.0Y0I1.0J0\nM16");
  assert.deepEqual(ij.slots, cw.slots, "I/J give the same arc as its radius");
  const ccw = drill("G00X0Y0\nM15\nG03X2.0Y0A2.0\nM16");
  const sag = 2 - Math.sqrt(3);
  assert.deepEqual([ink(ccw, 1, -sag), ink(ccw, 1, sag + .15), ink(ccw, 1, 1)], [1, 0, 0], "A gives the arc of at most a half turn");
  const modal = drill("G00X0Y0\nM15\nG03X2.0Y0A1.0\nX4.0Y0\nG01X5.0Y0\nM16");
  assert.deepEqual(modal.slots.map(sl => sl.arc ? Math.round(sl.arc.da / Math.PI * 2) : 0), [2, 2, 0], "G03 and its radius are modal until G01");
  assert.deepEqual([ink(modal, 1, -1), ink(modal, 3, -1), ink(modal, 4.5, 0)], [1, 1, 1]);
  const rel = drill("G91\nG00X1.0Y1.0\nM15\nG02X2.0Y0I1.0J0\nM16");
  assert.deepEqual([rel.slots[0].b, [rel.slots[0].arc.cx, rel.slots[0].arc.cy]], [[3, 1], [2, 1]], "incremental arc end, centre from the start");
  const lone = drill("G00X0Y0\nM15\nG02X2.0Y0\nM16");
  assert.deepEqual([lone.slots.length, lone.warnings.length], [0, 1], "an arc without a radius is reported, not drawn");
  const hover = P.hitInspect({name: "arc.TXT", kind: "drill", parsed: cw}, [1, 1], .01);
  assert.equal(hover?.kind, "Drill slot");
  assert.ok(Math.abs(hover.length - (Math.PI + .2)) < 1e-9, "a routed arc's length runs along the arc");
  assert.equal(P.hitInspect({name: "arc.TXT", kind: "drill", parsed: cw}, [1, 0], .01), null, "the arc's centre is not on the slot");
  const rep = drill("X1.0Y1.0\nR3X0.5\nR02Y-0.25\nX9.0Y9.0");
  assert.deepEqual(rep.hits.map(h => [h.x, h.y]), [[1, 1], [1.5, 1], [2, 1], [2.5, 1], [2.5, .75], [2.5, .5], [9, 9]], "R repeats the last hole by its step");
  assert.deepEqual(rep.warnings, []);
  const tz = P.parseExcellon("M48\nINCH,LZ\nT1C0.010\n%\nT1\nX01Y01\nR2X0005\nM30\n");
  assert.deepEqual(tz.hits.map(h => +(h.x / 25.4).toFixed(4)), [1, 1.05, 1.1], "repeat steps use the coordinate format");
  // Tool lines carry B, H and Z too (T#C#F#S#B#H#Z#), and any line may end in a ; comment.
  const params = P.parseExcellon("M48\nMETRIC,LZ\nT1C0.800H500\nT2C1.000B0Z0\n%\nT1\nX1.0Y1.0\nT2 ; next tool\nX2.0Y2.0 ;hole\nM30");
  assert.deepEqual([params.hits.map(h => h.d), params.warnings], [[.8, 1], []], "B, H, Z and comments leave the tools defined");
  const noted = P.parseExcellon("M48\nMETRIC\nT1C1.0 ;comment\n%\nT1\nX0Y0\nM30");
  assert.deepEqual([noted.hits.length, noted.warnings], [1, []]);
  // An arc is a routing move: with no route started (M15) it moves the point and drills nothing.
  const unrouted = drill("X0Y0\nG02X2.0Y0A1.5\nG00X5.0Y0\nM15\nG01X6.0Y0\nM16");
  assert.deepEqual([unrouted.hits.map(h => h.x), unrouted.slots.map(sl => [sl.a, sl.b]), unrouted.warnings.length], [[0], [[[5, 0], [6, 0]]], 1], "an arc outside a route is reported, not drilled");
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
