"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");

require(appFile("gerber-parse.js"));
require(appFile("zip.js"));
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
  // Consecutive %SR blocks (Gerber 2024.05 4.10.2: %SR never nests; a new %SR closes the prior one):
  // First 2x2 (4 flashes) + second 2x1 (2 flashes) -> 6 instances
  "%SRX2Y2I10.0J10.0*%",
  "D10*",
  "X0Y0D03*",
  "%SRX2Y1I3.0J0.0*%",
  "D10*",
  "X0Y0D03*",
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
// Consecutive SR (2x2=4 + 2x1=2 -> 6 flashes) + 1 block flash D20 + 1 flash D11 = 8 flash commands
assert.equal(g.flashCount, 8, "consecutive %SR + %AB flashes counted accurately");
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

// The order of polarity: a clear region opens the dark region before it, and what is drawn after it stays.
{
  const box = (x, y, w) => ["G36*", `X${x}000000Y${y}000000D02*`, ...[[x + w, y], [x + w, y + w], [x, y + w], [x, y]].map(q => `X${q[0]}000000Y${q[1]}000000D01*`), "G37*"];
  const file = P.parseGerber(["%FSLAX46Y46*%", "%MOMM*%", "%ADD10C,0.4*%", "%LPD*%", ...box(1, 1, 8), "%LPC*%", ...box(3, 3, 4), "%LPD*%", "D10*", "X4000000Y5000000D02*", "X6000000Y5000000D01*", "M02*"].join("\n"));
  const grid = P.gridFor([[0, 0, 10, 10]], .05, 0), image = P.rasterize(file.shapes, grid);
  const at = (x, y) => image[Math.floor((y - grid.y0) / grid.s) * grid.w + Math.floor((x - grid.x0) / grid.s)];
  assert.deepEqual([[2, 2], [8.9, 8.9], [3.1, 3.1], [6.9, 5], [5, 5], [5, 5.15], [5, 5.25], [.9, 5]].map(q => at(...q)), [1, 1, 0, 0, 1, 1, 0, 0]);
}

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

// 5. ZIP extraction via WaffleZip.unzip (zip.js)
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

// 5f. Damaged and older files read in bounded time and say what they skipped.
{
  const H = "%FSLAX36Y36*%\n%MOMM*%\n";
  const area = (g, s = .002) => {
    const grid = P.gridFor([g.bbox], s), img = P.rasterize(g.shapes, grid);
    return img.reduce((n, v) => n + v, 0) * s * s;
  };
  // An Excellon header that states neither LZ nor TZ (EAGLE's default) omits leading zeros.
  const eagle = P.parseExcellon("%\nM48\nM72\nT01C0.0236\n%\nT01\nX3550Y5900\nX10000Y1000\nM30\n");
  assert.deepEqual(eagle.hits.map(h => [+h.x.toFixed(4), +h.y.toFixed(4)]), [[9.017, 14.986], [25.4, 2.54]], "digits without a stated zero mode are tenths of a thousandth");
  const full = P.parseExcellon("M48\nINCH\n;FILE_FORMAT=2:5\nT1C0.03\n%\nT1\nX0107874Y0109520\nM30\n");
  assert.deepEqual(full.hits.map(h => [+h.x.toFixed(4), +h.y.toFixed(4)]), [[27.4, 27.8181]], "all digits present read the same either way");
  // The assumption is reported only when it changes a coordinate.
  assert.deepEqual(eagle.warnings, ["drill file states neither LZ nor TZ; coordinates were read with leading zeros omitted (TZ)"]);
  assert.deepEqual(full.warnings, [], "every digit present: nothing was assumed");
  // KiCad states digits and zero mode in a comment.
  const kicad = mode => P.parseExcellon("M48\n; FORMAT={3:3/ absolute / metric / " + mode + "}\nMETRIC\nT1C0.8\n%\nT1\nX12Y5\nM30\n");
  assert.deepEqual([kicad("suppress leading zeros").hits[0].x, kicad("suppress leading zeros").warnings], [.012, []]);
  assert.deepEqual([kicad("suppress trailing zeros").hits[0].x, kicad("suppress trailing zeros").warnings], [120, []]);
  // Truncated files are named as possibly truncated.
  assert.deepEqual(P.parseExcellon("M48\nMETRIC,TZ\nT1C0.8\n%\nT1\nX5.0Y5.0\n").warnings, ["no M30 at the end of the drill file; it may be truncated"]);
  assert.deepEqual(P.parseGerber(H + "%ADD10C,0.5*%\nD10*\nX0Y0D03*\n").warnings, ["no M02 at the end of the file; it may be truncated"]);
  // Older format statements with N and G fields, and the G4 comment form.
  const fsng = P.parseGerber("%FSLAN2G2X34Y34D3M2*%\n%MOMM*%\n%ADD10C,1*%\nG4 old comment with spaces*\nD10*\nX01000Y02000D03*\nM02*\n");
  assert.deepEqual([fsng.warnings, fsng.format.x, fsng.flashes[0].x, fsng.flashes[0].y], [[], [3, 4], .1, .2]);
  // A thermal whose gap leaves the inner circle has square inner corners (Gerber 2024.05, 4.5.1.8).
  const thermal = P.parseGerber(H + "%AMTH*7,0,0,2,0.6,0.5,0*%\n%ADD10TH*%\nD10*\nX0Y0D03*\nM02*\n");
  // The unit disc less the gap cross (two bars of half width g clipped to the disc, overlapping in a
  // 2g square); the inner disc lies wholly inside the cross because g·√2 > 0.3.
  const g = .25, bar = 2 * (g * Math.sqrt(1 - g * g) + Math.asin(g)), want = Math.PI - 2 * bar + 4 * g * g;
  assert.ok(Math.abs(area(thermal) - want) < .005, "thermal area " + area(thermal).toFixed(4) + ", expected " + want.toFixed(4));
  // Counts that would allocate without bound are clamped or refused with a warning.
  const poly = P.parseGerber(H + "%ADD10P,1X10000000*%\nD10*\nX0Y0D03*\nM02*\n");
  assert.deepEqual([poly.shapes[0].rings[0].length, poly.warnings], [12, ["polygon with 10000000 vertices drawn with 12"]]);
  const outline = P.parseGerber(H + "%AMOL*4,1,10000000,0,0,1,0,0*%\n%ADD10OL*%\nD10*\nX0Y0D03*\nM02*\n");
  assert.deepEqual(outline.warnings, ["aperture D10 (OL): outline with 10000000 vertices has too few coordinates; that primitive is not drawn"]);
  const moire = P.parseGerber(H + "%AMMO*6,0,0,2,0,0,100000000,0.1,3,0*%\n%ADD10MO*%\nD10*\nX0Y0D03*\nM02*\n");
  assert.ok(moire.shapes.length < 10, "a moiré with no ring step draws one ring, not " + moire.shapes.length);
  const sr = P.parseGerber(H + "%ADD10C,0.5*%\n%SRX5000Y5000I1J1*%\nD10*\nX0Y0D03*\n%SR*%\nM02*\n");
  assert.deepEqual([sr.flashes.length, sr.warnings], [1, ["step and repeat 5000x5000 is too large to expand; drawn once"]]);
  // Each repeat's flash record holds the film's shape, not a second copy of it.
  const sr3 = P.parseGerber(H + "%ADD10C,0.5*%\n%SRX3Y1I2J0*%\nD10*\nX0Y0D03*\n%SR*%\nM02*\n");
  assert.deepEqual(sr3.flashes.map(f => [f.x, f.shapes[0] === sr3.shapes.find(s => s.x === f.x)]), [[0, true], [2, true], [4, true]]);
  assert.deepEqual(P.parseExcellon("M48\nMETRIC\nT1C1\n%\nT1\nX0Y0\nR100000000X1.0\nM30\n").warnings, ["drill repeat R100000000 is too large to expand"]);
  // A malformed macro expression leaves that primitive out instead of failing the whole file.
  const bad = P.parseGerber(H + "%AMBX*1,1,($1,0,0*%\n%ADD10BX,1*%\n%ADD11C,1*%\nD10*\nX0Y0D03*\nD11*\nX5000000Y0D03*\nM02*\n");
  assert.deepEqual([bad.flashCount, bad.warnings], [2, ["aperture D10 (BX): macro expression: missing ) in ($1; that primitive is not drawn"]]);
  const deep = P.parseGerber(H + "%AMDP*1,1," + "(".repeat(20000) + "1" + ")".repeat(20000) + ",0,0*%\n%ADD10DP*%\nD10*\nX0Y0D03*\nM02*\n");
  assert.deepEqual(deep.warnings, ["aperture D10 (DP): macro expression is too deeply nested; that primitive is not drawn"]);
  // A standard aperture without its size cannot be drawn and says so.
  assert.deepEqual(P.parseGerber(H + "%ADD10C*%\nD10*\nX0Y0D03*\nM02*\n").warnings, ["aperture D10 C has invalid sizes (none)"]);
}

// 6. The page's reads and comparisons in the background (gerber-jobs.js) + Hausdorff clusters
require("../support/async-suite.cjs")(async () => {
  const refG = "%FSLAX36Y36*%\n%MOMM*%\n%ADD10C,1.0*%\n%LPD*%\nD10*\nX5000000Y5000000D03*\nM02*\n";
  const outG = "%FSLAX36Y36*%\n%MOMM*%\n%ADD10C,1.0*%\n%LPD*%\nD10*\nX8000000Y5000000D03*\nM02*\n";
  const page = require("../support/inline-worker.cjs")();
  globalThis.WaffleWorkerPool.cores = () => 8;
  require("../../app/packages/fab-outputs/gerber-jobs.js");
  const parsed = await WaffleGerberJobs.read({name: "Top.GTL", data: refG});
  assert.deepEqual(parsed, P.parseFile("Top.GTL", refG));
  assert.equal(parsed.parsed.flashCount, 1);
  const out = await WaffleGerberJobs.read({name: "Top.GTL", data: outG});
  const cmp = await WaffleGerberJobs.compare(parsed, out, {kind: "gerber", pixel: 0.02});
  assert.deepEqual(await WaffleGerberJobs.compare({parsed: parsed.parsed}, {parsed: out.parsed}, {kind: "gerber", pixel: 0.02}), cmp, "a file without its text");
  const holes = d => ({text: `M48\nMETRIC\nT1C${d}\n%\nT1\nX1.0Y1.0\nM30\n`});
  const {kind, drills} = await WaffleGerberJobs.compare(holes(1), holes(1.5), {kind: "excellon", pixel: 0.02});
  assert.deepEqual([kind, drills], ["excellon", P.compareDrills(P.parseExcellon(holes(1).text), P.parseExcellon(holes(1.5).text))]);
  assert.equal(page.started.length, 1, "one worker, kept from one to the next"); page.restore();
  assert.ok(cmp.raw.xorArea > 1.0, "shifted pad produces non-zero XOR area");
  assert.ok(cmp.raw.maxDev >= 2.8, "Hausdorff maxDev ~3.0mm for 3mm shift");
  assert.ok(cmp.raw.components.largest.length >= 2, "clusters emitted for A and B discrepancies");
  console.log("PASS gerber-parse-ext: %AB, nested %SR, %LM/%LR/%LS, %AM 2/22/6, G91, G05, X2, hitInspect, ZIP, worker compare");
});
