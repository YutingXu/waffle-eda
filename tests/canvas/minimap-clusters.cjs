"use strict";
// Headless unit tests for WaffleSchClusters (app/packages/schematic-authoring/sch-clusters.js).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const name of ["model", "spatial", "sch-appearance", "sch-objects", "net-intent", "sch-clusters"]) {
  require(appFile(name + ".js"));
}

const A = Waffle;
const S = WaffleSchObjects;
const C = WaffleSchClusters;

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
    // A rail the name pattern misses but WaffleNetIntent reads as a supply: not a section name.
    {...S.make("port", [0, 204], {text: "3V3_IO", io: "input"}), id: "p3v"},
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

// 6. Pass-1 physical wire connectivity across > 18 mm gap (including diagonal T-junction).
{
  const doc = A.sheet("schematic", "Physical Wire Gap > 18mm");
  doc.sheet = {infinite: true};
  // R1 right pin at (12, 10), R2 left pin at (62, 40) -> distance > 58 mm (> 18 mm spatial margin),
  // connected physically by a diagonal wire (12, 10)->(62, 40) (length ~58 mm <= 120 mm) and a T-junction stub.
  const r1 = part("pw1", "res", "R1", 10, 10);
  const r2 = part("pw2", "res", "R2", 64, 40);
  const diag = wire("wdiag", [12, 10], [62, 40]);
  const r3 = part("pw3", "res", "R3", 39, 55); // left pin at (37, 55)
  const tap = wire("wtap", [37, 55], [37, 25]); // T-junction lands on diag midpoint (37, 25)!
  doc.items.push(r1, r2, diag, r3, tap);
  const clusters = C.cluster(doc, defs);
  assert.equal(clusters.length, 1, "parts >18mm apart bridged by physical wire & diagonal T-junction merge into 1 cluster");
  assert.equal(clusters[0].count, 5);
}

// 7. imageMarkup normalized coords exclusion.
{
  const doc = A.sheet("schematic", "imageMarkup exclusion");
  doc.sheet = {infinite: true};
  const r1 = part("im_r1", "res", "R1", 10, 10);
  const r2 = part("im_r2", "res", "R2", 24, 10);
  const w1 = wire("im_w1", [12, 10], [22, 10]);
  const markup = {id: "mk1", kind: "imageMarkup", owner: "img1", shape: "rect", points: [[0, 0], [1000000, 1000000]]};
  doc.items.push(r1, r2, w1, markup);
  const clusters = C.cluster(doc, defs);
  assert.equal(clusters.length, 1);
  assert.ok(clusters[0].bounds[2] < 100, "imageMarkup [0..1e6] coords must not inflate cluster bounds");
  assert.ok(!clusters[0].itemIds.includes("mk1"), "imageMarkup is excluded from clusters");
}

// 8. sticky / callout / ink textframes are not treated as headings.
{
  const doc = A.sheet("schematic", "Markup notes not headings");
  doc.sheet = {infinite: true};
  const r1 = part("st_r1", "res", "R1", 10, 10);
  const r2 = part("st_r2", "res", "R2", 24, 10);
  const w1 = wire("st_w1", [12, 10], [22, 10]);
  const sticky = {id: "st1", kind: "textframe", x: 10, y: 0, w: 20, h: 6, text: "TODO Sticky", sticky: {}};
  const callout = {id: "ca1", kind: "textframe", x: 10, y: -8, w: 20, h: 6, text: "Review Callout", callout: {}};
  const ink = {id: "in1", kind: "textframe", x: 10, y: -15, w: 20, h: 6, text: "Ink Label", ink: {}};
  doc.items.push(r1, r2, w1, sticky, callout, ink);
  const clusters = C.cluster(doc, defs);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].name, "R1 · 2 parts", "sticky/callout/ink must not override cluster name");
}

// 9. Cross-cluster non-stealing heading ownership.
{
  const doc = A.sheet("schematic", "Exclusive headings");
  doc.sheet = {infinite: true};
  // Cluster A at y=0..10 owns "Shared-Area Heading" inside it (y=2..8).
  // Cluster B sits 22 mm below (y=30..40) so the heading is within 25 mm above B's top edge,
  // yet B must NOT steal A's heading and must fall back to its own name.
  const a1 = part("ex_a1", "ic", "U1", 10, 5);
  const a2 = part("ex_a2", "res", "R1", 22, 5);
  const ha = richHeading("ex_ha", 5, 2, 30, 6, "h2", "Analog Front End");
  const b1 = part("ex_b1", "ic", "U2", 10, 35);
  const b2 = part("ex_b2", "res", "R2", 22, 35);
  doc.items.push(a1, a2, ha, b1, b2);
  const clusters = C.cluster(doc, defs);
  assert.equal(clusters.length, 2);
  assert.deepEqual(clusters.map(c => c.name), ["Analog Front End", "U2 · 2 parts"]);
}

// 10. localDecor array-order independence.
{
  const doc1 = A.sheet("schematic", "Order A");
  doc1.sheet = {infinite: true};
  const items = [
    part("od_u1", "ic", "U1", 10, 10),
    part("od_r1", "res", "R1", 22, 10),
    {id: "od_g1", kind: "graphic", points: [[38, 8], [42, 12]]}, // within 18mm of cluster 1, >18mm from cluster 2
    {id: "od_t1", kind: "textframe", x: 35, y: 12, w: 12, h: 6, text: "Note A", note: true},
    part("od_u2", "ic", "U2", 80, 10),
    part("od_r2", "res", "R2", 92, 10)
  ];
  doc1.items = items.slice();
  const doc2 = A.sheet("schematic", "Order B");
  doc2.sheet = {infinite: true};
  doc2.items = items.slice().reverse();
  const c1 = C.cluster(doc1, defs);
  const c2 = C.cluster(doc2, defs);
  assert.deepEqual(c2, c1, "cluster output must be invariant to doc.items array order");
}

console.log("PASS minimap-clusters: multi-island clustering, GND/VCC isolation, trunk/graphic/imageMarkup exclusion, explicit frames, naming priority, heading ownership, order independence, and 1-wire noise filtering.");
