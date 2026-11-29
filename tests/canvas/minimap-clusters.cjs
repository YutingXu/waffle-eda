"use strict";
// Headless unit tests for AtriumSchClusters (app/schematic/sch-clusters.js).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const name of ["model", "spatial", "sch-appearance", "sch-objects", "sch-clusters"]) {
  require(appFile(name + ".js"));
}

const A = Atrium;
const S = AtriumSchObjects;
const C = AtriumSchClusters;

const twoPinDef = {
  id: "res",
  name: "Resistor",
  symbol: {pins: [{number: "1", x: -2, y: 0}, {number: "2", x: 2, y: 0}], shapes: []},
  footprint: {pads: [], shapes: []}
};
const icDef = {
  id: "ic",
  name: "IC",
  symbol: {pins: [{number: "1", x: -5, y: -2}, {number: "2", x: -5, y: 2}, {number: "3", x: 5, y: 0}], shapes: []},
  footprint: {pads: [], shapes: []}
};
const defs = new Map([[twoPinDef.id, twoPinDef], [icDef.id, icDef]]);
const part = (id, def, ref, x, y) => ({id, kind: "part", def, ref, x, y, angle: 0, value: "10k"});
const wire = (id, ...points) => ({id, kind: "wire", points});
const richHeading = (id, x, y, w, h, style, text) => ({
  id, kind: "textframe", x, y, w, h, text,
  richText: {font: "sans", blocks: [{style, runs: [{type: "text", text}]}]}
});

// 1. Finite schematic sheets yield [] clusters.
{
  const finite = A.sheet("schematic", "Finite");
  finite.items.push(part("r1", "res", "R1", 10, 10), wire("w1", [12, 10], [20, 10]));
  assert.deepEqual(C.cluster(finite, defs), []);
}

// 2. Single-wire / stray-junction / stray-power noise yields [] clusters.
{
  const doc = A.sheet("schematic", "Noise");
  doc.sheet = {infinite: true};
  doc.items.push(wire("w1", [4, 4], [20, 10]));
  assert.deepEqual(C.cluster(doc, defs), [], "1-wire sheet yields []");

  doc.items.push({id: "j1", kind: "junction", x: 10, y: 10});
  doc.items.push(S.make("power", [40, 40], {text: "GND"}));
  doc.items.push({id: "lbl", kind: "netlabel", x: 60, y: 60, text: "STRAY"});
  assert.deepEqual(C.cluster(doc, defs), [], "stray junction/power/netlabel yields []");
}

// 3. Multi-island clustering, GND/VCC global net non-merging, trunk wire & oversized graphic exclusion.
{
  const doc = A.sheet("schematic", "Multi-island");
  doc.sheet = {infinite: true};

  // Island A around (0..25, 0..20): connected via wire + spatial 18mm, shares GND & VCC with Island B.
  const u1 = part("u1", "ic", "U1", 10, 10);
  const r1 = part("r1", "res", "R1", 22, 10); // pin 1 at (20, 10)
  const wA = wire("wA", [15, 10], [20, 10]);  // bridges u1 pin 3 (15,10) to r1 pin 1 (20,10)
  const gndA = {...S.make("power", [5, 12], {text: "GND"}), id: "gndA"};
  const vccA = {...S.make("power", [5, 8], {text: "VCC"}), id: "vccA"};
  const netGndA = {id: "nlGndA", kind: "netlabel", x: 24, y: 10, text: "GND"};

  // Island B far away around (200..230, 0..20): also has GND and VCC power symbols.
  const u2 = part("u2", "ic", "U2", 210, 10);
  const r2 = part("r2", "res", "R2", 222, 10);
  const wB = wire("wB", [215, 10], [220, 10]);
  const gndB = {...S.make("power", [205, 12], {text: "GND"}), id: "gndB"};
  const vccB = {...S.make("power", [205, 8], {text: "VCC"}), id: "vccB"};

  // Long inter-block trunk wire (> 120 mm) and oversized graphic (> 60% of drawingBounds) spanning A..B.
  const trunk = wire("trunk", [24, 10], [205, 10]);
  const bigLine = {id: "divider", kind: "graphic", points: [[0, -5], [240, -5]]};

  doc.items.push(u1, r1, wA, gndA, vccA, netGndA, u2, r2, wB, gndB, vccB, trunk, bigLine);

  const clusters = C.cluster(doc, defs);
  assert.equal(clusters.length, 2, "GND/VCC, trunk wire, and oversized graphic must NOT merge Island A and Island B");
  assert.ok(clusters[0].bounds[2] < 100 && clusters[1].bounds[0] > 180, "Islands keep separate tight bounds");
}

// 4. Explicit frames are returned as kind:"frame" and frameContents are excluded from auto-clustering.
{
  const doc = A.sheet("schematic", "Frames");
  doc.sheet = {infinite: true};
  const frame = {...S.make("frame", [0, 0], {w: 60, h: 40, text: "Explicit Power Frame"}), id: "frm1"};
  const inPart1 = part("fp1", "res", "R10", 20, 20);
  const inPart2 = part("fp2", "res", "R11", 35, 20);
  const inWire = wire("fw1", [22, 20], [33, 20]);

  const outPart1 = part("op1", "res", "R20", 150, 20);
  const outPart2 = part("op2", "res", "R21", 165, 20);
  const outWire = wire("ow1", [152, 20], [163, 20]);

  doc.items.push(frame, inPart1, inPart2, inWire, outPart1, outPart2, outWire);
  const sections = C.cluster(doc, defs);
  assert.equal(sections.length, 2);
  const frm = sections.find(s => s.kind === "frame");
  const auto = sections.find(s => s.kind === "auto");
  assert.ok(frm, "explicit frame present");
  assert.equal(frm.name, "Explicit Power Frame");
  assert.equal(frm.count, 3);
  assert.ok(auto, "unframed island present");
  assert.ok(!auto.itemIds.includes("fp1") && !auto.itemIds.includes("fw1"), "frameContents excluded from auto-clustering");
}

// 5. Auto-naming priority: heading (richText h1/h2/h3 & textframe <=25mm above) > sheetsymbol > signal port/offsheet/netlabel > designator summary.
{
  const doc = A.sheet("schematic", "Naming Priority");
  doc.sheet = {infinite: true};

  // Block 1: has heading within 25mm above top edge + sheetsymbol + port + parts -> heading wins!
  const b1 = [
    richHeading("h1", 0, -22, 40, 6, "h2", "USB-C Input"),
    {...S.make("sheetsymbol", [0, 0], {name: "SubSheet_ShouldLose", sheet: "c1", entries: []}), id: "ss1"},
    {...S.make("port", [0, 5], {text: "VBUS_SENSE", io: "input"}), id: "p1"},
    part("b1u1", "ic", "U1", 10, 5)
  ];

  // Block 2: has sheetsymbol + port + parts -> sheetsymbol wins!
  const b2 = [
    {...S.make("sheetsymbol", [200, 0], {name: "Buck_Regulator", sheet: "c2", entries: []}), id: "ss2"},
    {...S.make("port", [200, 5], {text: "SW_NODE", io: "output"}), id: "p2"},
    part("b2u2", "ic", "U2", 210, 5)
  ];

  // Block 3: has non-power port + GND netlabel + parts -> non-power port wins over GND and designator!
  const b3 = [
    {...S.make("port", [0, 200], {text: "SPI_MOSI", io: "output"}), id: "p3"},
    {id: "nl3g", kind: "netlabel", x: 5, y: 200, text: "GND"},
    part("b3u3", "ic", "U3", 10, 200),
    wire("b3w1", [0, 200], [5, 200])
  ];

  // Block 4: only GND power + 5 parts -> designator summary "U4 · 5 parts"
  const b4 = [
    part("b4r1", "res", "R1", 200, 200),
    part("b4r2", "res", "R2", 206, 200),
    part("b4u4", "ic", "U4", 214, 200),
    part("b4c1", "res", "C1", 222, 200),
    part("b4c2", "res", "C2", 228, 200),
    {...S.make("power", [200, 204], {text: "GND"}), id: "b4gnd"}
  ];

  doc.items.push(...b1, ...b2, ...b3, ...b4);
  const sections = C.cluster(doc, defs);
  assert.equal(sections.length, 4);
  const names = sections.map(s => s.name);
  assert.ok(names.includes("USB-C Input"), "heading wins: " + JSON.stringify(names));
  assert.ok(names.includes("Buck_Regulator"), "sheetsymbol wins: " + JSON.stringify(names));
  assert.ok(names.includes("SPI_MOSI"), "non-power port wins: " + JSON.stringify(names));
  assert.ok(names.includes("U4 · 5 parts"), "designator summary fallback: " + JSON.stringify(names));
}

console.log("PASS minimap-clusters: multi-island clustering, GND/VCC isolation, trunk/graphic exclusion, explicit frames, naming priority, and 1-wire noise filtering.");
