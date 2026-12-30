"use strict";
// Systemic regression suite for pick-and-place, BOM, part choices, PDF clip/finiteness,
// print drill drawings, and drawing views/layout (WA4).
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};

const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "parts", "spatial", "connectivity", "pcb-appearance", "pcb-pours", "stackup", "viastack",
  "sch-appearance", "vectorize", "pcb-text-rich", "pcb-text", "canvas", "board-shape", "rigid-flex",
  "zip", "variants", "part-choices", "bom", "rules", "altium-rules", "pick-and-place", "fab-outputs",
  "step-export", "path-record", "pdf", "shared/pdf-fonts/vendor/dejavu-sans", "pdf-fonts",
  "drawing-fab", "drawing-templates", "print", "drawing-views", "drawing"
]) require(appFile(m + ".js"));

const A = Waffle, P = WafflePickAndPlace, F = WaffleFabOutputs, B = WaffleBOM, PC = WafflePartChoices;
const PDF = WafflePDF, PR = WafflePrint, DR = WaffleDrawing, DV = WaffleDrawingViews;
const DATE = new Date(Date.UTC(2026, 11, 1, 12, 0, 0));
const near = (a, b, tol = 1e-4, msg) => assert.ok(Math.abs(a - b) <= tol, (msg ? msg + ": " : "") + a + " vs " + b);
const nearPt = (a, b, tol = 1e-4, msg) => { near(a[0], b[0], tol, (msg || "") + " x"); near(a[1], b[1], tol, (msg || "") + " y"); };
const latin = b => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return s; };

// 1. Footprint-owned thermal/stitching vias must not shift SMT pick-and-place centroids.
{
  const fp = {
    name: "QFN_THERMAL_VIAS",
    pads: [
      {number: "1", x: -1.5, y: -1.5, w: 0.6, h: 0.6, shape: "rect", layer: "Top"},
      {number: "2", x: 1.5, y: -1.5, w: 0.6, h: 0.6, shape: "rect", layer: "Top"},
      {number: "3", x: 1.5, y: 1.5, w: 0.6, h: 0.6, shape: "rect", layer: "Top"},
      {number: "4", x: -1.5, y: 1.5, w: 0.6, h: 0.6, shape: "rect", layer: "Top"},
      {kind: "via", thermalVia: true, x: 3.5, y: 0.5, w: 0.6, h: 0.6, drill: 0.3, layer: "Multi", plated: true},
      {kind: "via", x: 4.0, y: 1.0, w: 0.6, h: 0.6, drill: 0.3, layer: "Multi", plated: true},
      {number: "5", thermalVia: true, x: 2.5, y: -0.5, w: 0.6, h: 0.6, drill: 0.3, layer: "Multi", plated: true}
    ],
    shapes: []
  };
  const item = {id: "u1", kind: "part", ref: "U1", x: 20, y: 20, angle: 0, layer: "Top"};
  for (const mode of ["pad-bbox", "pad-mean", "pad-area"]) {
    for (const padFilter of ["electrical", "smd", "all"]) {
      const c = P.padCentroid(item, fp, "Top", {mode, padFilter});
      nearPt(c.local, [0, 0], 1e-6, "via-free local centroid " + mode + "/" + padFilter);
      nearPt(c.at, [20, 20], 1e-6, "via-free world centroid " + mode + "/" + padFilter);
      assert.equal(c.padCount, 4, "only real electrical pads counted (" + mode + "/" + padFilter + ")");
    }
  }
}

// 2. JLCPCB SMT bottom rotation uses bottom-view-mirror ((180 - topCCW + offset) % 360) and matches [A-Z]?SON.
{
  const proj = A.project("JlcBottomAndSon", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
  const smdPads = [
    {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
    {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}
  ];
  proj.library.push(
    {id: "sot223", name: "SOT223", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "SOT-223", pads: smdPads, shapes: []}},
    {id: "soic8", name: "SOIC8", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "SOIC-8_3.9x4.9mm_P1.27mm", pads: smdPads, shapes: []}},
    {id: "usbc", name: "USBC", prefix: "J", symbol: {pins: [], shapes: []}, footprint: {name: "USB-C-16P", pads: smdPads, shapes: []}},
    {id: "uson", name: "USON10", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "USON-10_2.5x1.0mm_P0.5mm", pads: smdPads, shapes: []}},
    {id: "vson", name: "VSON8", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "VSON-8_3x3mm", pads: smdPads, shapes: []}},
    {id: "xson", name: "XSON6", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "XSON-6", pads: smdPads, shapes: []}},
    {id: "hson", name: "HSON8", prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "HSON-8", pads: smdPads, shapes: []}}
  );
  doc.items.push(
    {id: "u1", kind: "part", def: "sot223", ref: "U1", value: "REG", x: 10, y: 10, angle: 0, layer: "Bottom", mirror: true, pinNets: {}},
    {id: "u2", kind: "part", def: "soic8", ref: "U2", value: "AMP", x: 20, y: 10, angle: -90, layer: "Bottom", mirror: true, pinNets: {}},
    {id: "j1", kind: "part", def: "usbc", ref: "J1", value: "USBC", x: 30, y: 10, angle: 0, layer: "Bottom", mirror: true, pinNets: {}},
    {id: "u3", kind: "part", def: "uson", ref: "U3", value: "ESD", x: 10, y: 25, angle: 0, layer: "Top", pinNets: {}},
    {id: "u4", kind: "part", def: "vson", ref: "U4", value: "IC", x: 20, y: 25, angle: 0, layer: "Top", pinNets: {}},
    {id: "u5", kind: "part", def: "xson", ref: "U5", value: "IC", x: 30, y: 25, angle: 0, layer: "Top", pinNets: {}},
    {id: "u6", kind: "part", def: "hson", ref: "U6", value: "IC", x: 40, y: 25, angle: 0, layer: "Top", pinNets: {}}
  );
  const comp = P.computePlacements(F.analyse(proj, doc.id), {pnpAssembler: "jlcpcb"});
  const byRef = r => comp.placements.find(p => p.ref === r);
  // Bottom SOT-223 at board angle 0° (baseRotation 0°): (180 - 0 + 180) % 360 = 0° (was 180° backwards under top-view)
  assert.equal(byRef("U1").bottomConvention, "bottom-view-mirror");
  assert.equal(byRef("U1").rotation, 0, "JLCPCB bottom SOT-223 at 0° -> (180 - 0 + 180) % 360 = 0°");
  // Bottom SOIC-8 at board angle -90° (baseRotation 90°): (180 - 90 + 270) % 360 = 0°
  assert.equal(byRef("U2").rotation, 0, "JLCPCB bottom SOIC-8 at 90° CCW -> (180 - 90 + 270) % 360 = 0°");
  // Bottom USB-C at board angle 0° (offset 0°): (180 - 0 + 0) % 360 = 180°
  assert.equal(byRef("J1").rotation, 180, "JLCPCB bottom USB-C at 0° -> 180°");
  // Top USON / VSON / XSON / HSON all trigger +270° SON/QFN rule
  for (const ref of ["U3", "U4", "U5", "U6"]) {
    assert.equal(byRef(ref).rotation, 270, ref + " triggers JLCPCB +270° SON rule");
  }
}

// 3. PDF writer LCA clip stack diffing prevents ancestor clip path blowup (and keeps q/Q balanced).
{
  // Outer clip path with 500 sub-rectangles (simulating a large drill-cutout board mask).
  const bigClipD = [];
  for (let i = 0; i < 500; i++) {
    const x = (i % 50) * 4, y = Math.floor(i / 50) * 4;
    bigClipD.push(0, x, y, 1, x + 2, y, 1, x + 2, y + 2, 1, x, y + 2, 3);
  }
  const outer = {d: bigClipD, eo: true, parent: null};
  const ops = [];
  for (let i = 0; i < 100; i++) {
    const child = {d: [0, i * 2, 0, 1, i * 2 + 10, 0, 1, i * 2 + 10, 10, 1, i * 2, 10, 3], eo: false, parent: outer};
    ops.push({k: "p", d: [0, i, i, 1, i + 5, i + 5], c: [1, 0, 0, 1], a: 1, w: 1, cap: "butt", join: "miter", clip: outer});
    ops.push({k: "p", d: [0, i, 0, 1, i + 5, 0, 1, i + 5, 5, 3], c: [0, 0, 1, 1], a: 1, fill: 1, clip: child});
  }
  const doc = PDF.document({compress: false});
  doc.page(400, 400, ops);
  const bytes = doc.bytes({compress: false});
  const stream = latin(bytes);
  // The 500-rect outer clip is even-odd ("W* n") and must be emitted exactly ONCE, not 100x.
  const outerClips = (stream.match(/W\* n\n/g) || []).length;
  assert.equal(outerClips, 1, "outer ancestor clip path emitted once instead of O(N) times");
  assert.ok(bytes.length < 150000, "uncompressed PDF stream stays compact (" + bytes.length + " bytes)");
  // Verify q and Q balance in content stream.
  const body = stream.slice(stream.indexOf("stream\n") + 7, stream.indexOf("\nendstream"));
  const qCount = (body.match(/^q$/gm) || []).length;
  const QCount = (body.match(/^Q$/gm) || []).length;
  assert.equal(qCount, QCount, "PDF q/Q graphics state stack is strictly balanced");
  // Verify SVG LCA nesting balances <g> and </g>.
  const svgOut = PDF.svg(400, 400, ops);
  assert.equal((svgOut.match(/<g /g) || []).length, (svgOut.match(/<\/g>/g) || []).length, "SVG <g> clip wrappers balanced");
}

// 4. Isometric drawing view bounds triangle/BSP budget on complex boards and exports rapidly.
{
  const proj = A.project("DenseIso", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [160, 0], [160, 120], [0, 120]];
  // Build a high-vertex circular extruded body (64 segments per body -> 250 parts = tens of thousands of faces).
  const ring = Array.from({length: 64}, (_, k) => {
    const a = k * 2 * Math.PI / 64;
    return [1.8 * Math.cos(a), 1.8 * Math.sin(a)];
  });
  proj.library.push({
    id: "cyl", name: "CylPart", prefix: "C",
    symbol: {pins: [{number: "1", x: 0, y: 0}, {number: "2", x: 2, y: 0}], shapes: []},
    footprint: {
      name: "C_CYL",
      pads: [
        {number: "1", x: -1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"},
        {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}
      ],
      shapes: [],
      bodies3d: [{type: "extruded", side: "Top", ownerSide: "Top", sourceRecord: "b1", minZ: 0, maxZ: 3, color: 0x336699, rings: [ring]}]
    }
  });
  for (let i = 0; i < 200; i++) {
    doc.items.push({
      id: "c" + i, kind: "part", def: "cyl", ref: "C" + (i + 1), value: "10uF",
      x: 6 + (i % 20) * 7.5, y: 6 + Math.floor(i / 20) * 11, angle: 0, layer: "Top", pinNets: {}
    });
  }
  const t0 = performance.now();
  const drawDoc = DR.create(proj, {preset: "full", date: DATE});
  proj.documents.push(drawDoc);
  const built = DR.build(proj, {documents: [drawDoc.id], date: DATE});
  const pdfBytes = built.bytes();
  const elapsed = performance.now() - t0;
  const iso = DR.contextFor(proj, drawDoc, {date: DATE}).iso({});
  assert.ok(iso && iso.tris.length > 0, "isometric view produced triangles");
  assert.ok(iso.tris.length <= 30000, "isometric triangle count bounded (" + iso.tris.length + ")");
  assert.ok(elapsed < 10000, "dense isometric drawing build + PDF export completed quickly (" + Math.round(elapsed) + " ms)");
  assert.ok(pdfBytes.length > 1000, "valid PDF emitted");
}

// 5. WafflePDF.recorder and WafflePDF.document / svg never emit literal NaN or Infinity.
{
  const rec = PDF.recorder(200, 200);
  const c = rec.ctx;
  c.beginPath();
  c.moveTo(NaN, 10);
  c.lineTo(50, Infinity);
  c.bezierCurveTo(NaN, 0, 10, Infinity, 20, 20);
  c.quadraticCurveTo(Infinity, 10, 20, NaN);
  c.rect(NaN, 0, 10, 10);
  c.roundRect(0, 0, Infinity, 10, NaN);
  c.arcTo(Infinity, 0, 10, 10, 2);
  c.stroke();
  c.translate(NaN, Infinity);
  c.scale(Infinity, 1);
  c.rotate(NaN);
  // Valid geometry after bad calls still records cleanly.
  c.beginPath();
  c.moveTo(10, 10);
  c.lineTo(40, 40);
  c.stroke();
  // drawImage with non-finite destination/source coordinates must not emit NaN/Infinity ops.
  const img = {width: 2, height: 1, rgb: Uint8Array.of(255, 0, 0, 0, 0, 255), src: "data:image/png;base64,AA=="};
  c.drawImage(img, NaN, 10, 20, 20);
  c.drawImage(img, 10, 10, Infinity, 20);
  c.drawImage(img, NaN, 0, 2, 1, 10, 10, 20, 20);
  c.drawImage(img, 5, 5, 10, 5); // valid image must still be recorded
  // Also inject raw display-list ops (paths, text, images) with NaN/Infinity directly to test pdf.js & svg() defense in depth.
  rec.list.push(
    {k: "p", d: [0, NaN, 10, 1, 50, Infinity, 1, 20, 30, 3], c: [0, 0, 0, 1], a: 1, w: 1, cap: "butt", join: "miter", clip: null},
    {k: "p", d: [0, NaN, NaN, 1, Infinity, -Infinity], c: [0, 0, 0, 1], a: 1, fill: 1, clip: null},
    {k: "t", f: "H", s: "bad", u: "bad", m: [12, 0, 0, -12, NaN, Infinity], c: [0, 0, 0, 1], a: 1, sw: 0, clip: null},
    {k: "i", img: {w: 2, h: 1, rgb: img.rgb, src: img.src}, m: [Infinity, NaN, 0, 20, 10, 10], a: 1, clip: null}
  );
  const doc = PDF.document({compress: false});
  doc.page(200, 200, rec.list);
  const pdfText = latin(doc.bytes({compress: false}));
  assert.doesNotMatch(pdfText, /\bNaN\b|\bInfinity\b/, "PDF stream must contain no NaN or Infinity tokens");
  assert.match(pdfText, /10 10 m\n40 40 l\nS/, "valid geometry after non-finite calls is preserved in PDF");
  assert.match(pdfText, /\/I1 Do Q/, "valid drawImage is preserved in PDF");
  assert.doesNotMatch(pdfText, /\(bad\) Tj/, "raw text op with non-finite matrix is skipped in PDF");
  const svgText = PDF.svg(200, 200, rec.list);
  assert.doesNotMatch(svgText, /\bNaN\b|\bInfinity\b/, "SVG output must contain no NaN or Infinity tokens");
  assert.ok(svgText.includes("M10 10L40 40"), "valid geometry preserved in SVG");
  assert.ok(svgText.includes("<image "), "valid drawImage preserved in SVG");
  assert.ok(!svgText.includes(">bad<"), "raw text op with non-finite matrix is skipped in SVG");
}

// 6. Print drill page delegates to WaffleDrawingFab: exact backdrill count, slots, and blind/through layer pairs.
{
  const proj = A.project("DrillPageParity", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  doc.stackup = WaffleStackup.preset("4");
  doc.items = [
    {id: "slot1", kind: "pad", layer: "Multi", x: 10, y: 15, w: 2.0, h: 3.5, drill: 1.0, slotLength: 2.5, slotAngle: 0, plated: true},
    {id: "v-thru", kind: "via", layer: "Multi", x: 20, y: 15, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom",
      backdrill: {bottom: {toLayer: "Inner 1", drill: 0.5, stubMax: 0.2}}},
    {id: "v-blind", kind: "via", layer: "Multi", x: 30, y: 15, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Inner 1"}
  ];
  const built = PR.build(proj, {documents: [doc.id], layerSets: ["drill"], date: DATE, footer: false});
  const page = built.pages[0];
  const texts = page.list.filter(op => op.k === "t").map(op => op.u);
  const joined = texts.join(" | ");
  // Subtitle says 3 holes (+1 back-drill), matching table total 3 (+1 BD) — never "4 holes"!
  assert.ok(texts.some(t => /3 holes \(\+1 back-drill\)/.test(t)), "subtitle reports 3 holes (+1 back-drill): " + joined);
  assert.ok(!texts.some(t => /4 holes/.test(t)), "subtitle must not miscount backdrill as a 4th primary hole");
  assert.ok(texts.includes("3 (+1 BD)"), "table Total matches 3 (+1 BD): " + joined);
  // Slot listed as slot, not round 1.000
  assert.ok(texts.some(t => /2\.5 × 1 slot/.test(t)), "slot listed with slot dimensions: " + joined);
  assert.ok(texts.includes("PTH slot"), "slot type is PTH slot: " + joined);
  // Through L1-L4 and blind L1-L2 0.300 mm vias kept in separate rows with layer pairs
  assert.ok(texts.includes("L1-L4") && texts.includes("L1-L2"), "layer pairs L1-L4 and L1-L2 shown: " + joined);
  assert.ok(texts.includes("Blind (PTH)"), "blind via type shown: " + joined);
  assert.ok(texts.includes("Back-drill (Bottom)"), "backdrill row shown: " + joined);
  // Slot capsule drawn with cubic Bezier arcs on the drill map
  assert.ok(page.list.some(op => op.k === "p" && op.d.includes(2)), "slot capsule curves drawn on drill map");
  // Two distinct slot sizes must render distinct table symbols (not identical bare capsules)
  doc.items.push({id: "slot2", kind: "pad", layer: "Multi", x: 15, y: 22, w: 2.0, h: 4.5, drill: 1.2, slotLength: 3.5, slotAngle: 90, plated: true});
  const built2 = PR.build(proj, {documents: [doc.id], layerSets: ["drill"], date: DATE, footer: false});
  const symOps = built2.pages[0].list.filter(op => op.k === "p" && !op.clip && op.d.length > 0);
  // Each slot row draws a capsule path + its distinguishing n % 10 symbol path (more than 1 path per table row)
  assert.ok(symOps.length >= 6, "drill table renders distinguishing n % 10 symbols inside slot capsules");
}

// 7. Zero-pad graphic/logo footprints and non-electrical NPTH mounting holes excluded from CPL (and logos from PCB BOM).
{
  const proj = A.project("LogoAndMounting", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  proj.library.push(
    {id: "res", name: "R0603", prefix: "R", symbol: {pins: [{number: "1", x: 0, y: 0}, {number: "2", x: 2, y: 0}], shapes: []},
      footprint: {name: "R_0603", pads: [{number: "1", x: -0.8, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}, {number: "2", x: 0.8, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}], shapes: []}},
    {id: "logo", name: "SilkLogo", prefix: "G", symbol: {pins: [], shapes: []},
      footprint: {name: "Logo_Silkscreen", pads: [], shapes: [{layer: "Silk", points: [[-2, -2], [2, -2], [2, 2], [-2, 2]], closed: true}]}},
    {id: "mh", name: "MountingHole_3.2mm", prefix: "H", symbol: {pins: [], shapes: []},
      footprint: {name: "MountingHole_3.2mm", pads: [{number: "", x: 0, y: 0, w: 3.2, h: 3.2, drill: 3.2, plated: false, holeOnly: true, shape: "round", layer: "Multi"}], shapes: []}}
  );
  doc.items = [
    {id: "r1", kind: "part", def: "res", ref: "R1", value: "10k", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {}},
    {id: "g1", kind: "part", def: "logo", ref: "G***", value: "LOGO", x: 20, y: 10, angle: 0, layer: "Top", pinNets: {}},
    {id: "g2", kind: "part", def: "logo", ref: "LOGO1", value: "LOGO", x: 25, y: 10, angle: 0, layer: "Top", pinNets: {}},
    {id: "h1", kind: "part", def: "mh", ref: "H1", value: "M3", x: 35, y: 25, angle: 0, layer: "Top", pinNets: {}},
    {id: "r2", kind: "part", def: "res", ref: "R2", value: "10k", x: 15, y: 20, angle: 0, layer: "Top", excludeFromPos: true, pinNets: {}}
  ];
  const fitted = P.fittedPlacements(F.analyse(proj, doc.id));
  assert.deepEqual(fitted.map(p => p.item.ref), ["R1"], "CPL fittedPlacements excludes 0-pad logos, NPTH mounting holes, and excludeFromPos parts");
  const pcbBom = B.collect(proj, {source: "pcb", board: doc.id});
  assert.ok(!pcbBom.parts.some(p => p.ref === "G***" || p.ref === "LOGO1"), "PCB BOM excludes 0-pad graphic/logo footprints");
  assert.ok(pcbBom.parts.some(p => p.ref === "R1"), "PCB BOM keeps electrical resistor R1");

  // Virtual / #PWR symbols with a paired board mate whose def has symbol.pins must STILL be excluded from both schematic and PCB BOMs.
  const vProj = WaffleParts.example(), [vSch, vBrd] = vProj.documents;
  const pwrDef = {
    id: "pwr-paired", name: "VCC_3V3", prefix: "#PWR",
    symbol: {pins: [{number: "1", x: 0, y: 0, electrical: 7}], shapes: []},
    footprint: {name: "PWR_PAD", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Top"}], shapes: []}
  };
  const virtDef = {
    id: "virt-paired", name: "VirtFlag", prefix: "V",
    symbol: {pins: [{number: "1", x: 0, y: 0, electrical: 4}], shapes: []},
    footprint: {name: "VIRT_PAD", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Top"}], shapes: []}
  };
  vProj.library.push(pwrDef, virtDef);
  vSch.items.push(
    {id: "s-pwr1", kind: "part", def: "pwr-paired", ref: "#PWR01", value: "+3V3", x: 5, y: 5, angle: 0, link: "link-pwr1", virtual: true, pinNets: {}},
    {id: "s-v1", kind: "part", def: "virt-paired", ref: "V1", value: "FLAG", x: 10, y: 5, angle: 0, link: "link-v1", virtual: true, pinNets: {}}
  );
  vBrd.items.push(
    {id: "b-pwr1", kind: "part", def: "pwr-paired", ref: "#PWR01", value: "+3V3", x: 5, y: 5, angle: 0, layer: "Top", link: "link-pwr1", pinNets: {}},
    {id: "b-v1", kind: "part", def: "virt-paired", ref: "V1", value: "FLAG", x: 10, y: 5, angle: 0, layer: "Top", link: "link-v1", pinNets: {}}
  );
  const vSchBom = B.collect(vProj, {source: "schematic"}), vPcbBom = B.collect(vProj, {source: "pcb"});
  for (const [label, col] of [["schematic", vSchBom], ["pcb", vPcbBom]]) {
    assert.ok(!col.parts.some(p => p.ref === "#PWR01" || p.ref === "V1"), label + " BOM must exclude paired #PWR01 and virtual V1");
    assert.ok(col.excluded.some(e => e.ref === "#PWR01" && e.reason === "Power or virtual symbol"), label + " excludes #PWR01 as virtual/power");
    assert.ok(col.excluded.some(e => e.ref === "V1" && e.reason === "Power or virtual symbol"), label + " excludes V1 as virtual/power");
  }
}

// 8. Schematic-source BOM honors notInBOM / componentKind:'standardNoBom' set on linked PCB mate (and vice versa).
{
  const proj = WaffleParts.example();
  const [sch, brd] = proj.documents;
  const tpDef = {
    id: "tp-def", name: "TestPoint", prefix: "TP",
    symbol: {pins: [{number: "1", x: 0, y: 0}], shapes: []},
    footprint: {name: "TestPoint_Pad", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Top"}], shapes: []}
  };
  proj.library.push(tpDef);
  sch.items.push(
    {id: "s-tp1", kind: "part", def: "tp-def", ref: "TP1", value: "TP", x: 10, y: 10, angle: 0, link: "link-tp1", pinNets: {}},
    {id: "s-tp2", kind: "part", def: "tp-def", ref: "TP2", value: "TP", x: 20, y: 10, angle: 0, link: "link-tp2", excludeFromBOM: true, pinNets: {}}
  );
  brd.items.push(
    {id: "b-tp1", kind: "part", def: "tp-def", ref: "TP1", value: "TP", x: 10, y: 10, angle: 0, layer: "Top", link: "link-tp1", componentKind: "standardNoBom", pinNets: {}},
    {id: "b-tp2", kind: "part", def: "tp-def", ref: "TP2", value: "TP", x: 20, y: 10, angle: 0, layer: "Top", link: "link-tp2", pinNets: {}}
  );
  const schBom = B.collect(proj, {source: "schematic"});
  const pcbBom = B.collect(proj, {source: "pcb"});
  assert.ok(!schBom.parts.some(p => p.ref === "TP1"), "schematic BOM excludes TP1 whose PCB mate is standardNoBom");
  assert.ok(schBom.excluded.some(e => e.ref === "TP1" && e.reason === "Not in BOM"), "TP1 recorded as Not in BOM on schematic");
  assert.ok(!schBom.mismatches.some(m => m.ref === "TP1"), "TP1 is not spuriously flagged as board-only mismatch");
  assert.ok(!pcbBom.parts.some(p => p.ref === "TP1"), "PCB BOM excludes TP1");
  assert.ok(!pcbBom.parts.some(p => p.ref === "TP2"), "PCB BOM excludes TP2 whose schematic mate has excludeFromBOM");
}

// 9. Drawing assembly views honor item.mirror on pad rotation, custom pad polygons, padStack, and skip footprint vias.
{
  const proj = A.project("DrawingPads", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  proj.library.push({
    id: "complex-fp", name: "ComplexFP", prefix: "U",
    symbol: {pins: [], shapes: []},
    footprint: {
      name: "COMPLEX",
      pads: [
        // Rectangular pad at local (2, 0), angle 30°: on mirrored Bottom part at (20, 15, angle 0),
        // center maps to (18, 15) and rotation must be -30° (not +30°).
        {number: "1", x: 2, y: 0, w: 4, h: 1, angle: 30, shape: "rect", layer: "Top"},
        // Custom L-shaped 6-vertex polygon pad
        {number: "2", x: -2, y: 0, w: 2, h: 2, angle: 0, shape: "custom",
          poly: [[-1, -1], [1, -1], [1, 0], [0, 0], [0, 1], [-1, 1]], layer: "Top"},
        // Per-layer padStack: different Bottom size/offset
        {number: "3", x: 0, y: 3, w: 1, h: 1, drill: 0.4, shape: "rect", layer: "Multi", stackMode: "top-mid-bottom",
          padStack: {Top: {x: 0, y: 3, w: 1, h: 1, shape: "rect"}, Bottom: {x: 0, y: 5, w: 2, h: 2, shape: "rect"}}},
        // Footprint-owned vias: must NOT appear in part.pads
        {kind: "via", x: 0, y: 0, w: 0.6, h: 0.6, drill: 0.3, layer: "Multi", plated: true},
        {number: "T", thermalVia: true, x: 1, y: 1, w: 0.6, h: 0.6, drill: 0.3, layer: "Multi", plated: true}
      ],
      shapes: []
    }
  });
  doc.items = [{id: "u1", kind: "part", def: "complex-fp", ref: "U1", value: "IC", x: 20, y: 15, angle: 0, layer: "Bottom", mirror: true, pinNets: {}}];
  const G = DV.geometry(proj, doc);
  const u1 = G.parts.find(p => p.ref === "U1");
  assert.equal(u1.pads.length, 3, "footprint vias excluded; only 3 real pads present");
  // Check pad 0: long axis (4 mm) along -30° from center (18, 15) -> vertices at (18 ± 2*cos(-30°), 15 ± 2*sin(-30°))
  const p0 = u1.pads[0];
  const c0 = [p0.reduce((s, q) => s + q[0], 0) / p0.length, p0.reduce((s, q) => s + q[1], 0) / p0.length];
  nearPt(c0, [18, 15], 1e-4, "mirrored pad 0 center");
  // Vector from vertex 0 (-2, -0.5) to vertex 1 (+2, -0.5) rotated by -30° has dy < 0 (sin(-30°) = -0.5)
  const edge0 = [p0[1][0] - p0[0][0], p0[1][1] - p0[0][1]];
  near(Math.atan2(edge0[1], edge0[0]) * 180 / Math.PI, -30, 1e-3, "mirrored pad 0 rotated -30°, not +30°");
  // Check pad 1: custom 6-vertex polygon preserved (not degraded to 4-vertex rect)
  assert.equal(u1.pads[1].length, 6, "custom 6-vertex pad polygon preserved");
  // Check pad 2: Bottom padStack row (y = 5 -> board y = 20, width = 2) applied
  const p2 = u1.pads[2];
  const c2 = [p2.reduce((s, q) => s + q[0], 0) / p2.length, p2.reduce((s, q) => s + q[1], 0) / p2.length];
  nearPt(c2, [20, 20], 1e-4, "Bottom padStack y=5 honored");
  near(Math.max(...p2.map(q => q[0])) - Math.min(...p2.map(q => q[0])), 2, 1e-4, "Bottom padStack w=2 honored");
}

// 10. Auto-generated Assembly drawing sheet keeps BOM table on-sheet for double-sided boards.
{
  const proj = A.project("DoubleSidedAsm", []), doc = proj.documents.find(d => d.kind === "pcb");
  doc.outline = [[0, 0], [80, 0], [80, 60], [0, 60]];
  const fpLong = name => ({
    name,
    pads: [{number: "1", x: -1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}, {number: "2", x: 1, y: 0, w: 0.8, h: 0.8, shape: "rect", layer: "Top"}],
    shapes: [{layer: "Silk", points: [[-2, -1], [2, -1], [2, 1], [-2, 1]], closed: true}]
  });
  proj.library.push(
    {id: "d-top", name: "TopIC", prefix: "U", symbol: {pins: [{number: "1", x: 0, y: 0}], shapes: []}, footprint: fpLong("QFN-32-1EP_5x5mm_P0.5mm")},
    {id: "d-bot", name: "BotReg", prefix: "U", symbol: {pins: [{number: "1", x: 0, y: 0}], shapes: []}, footprint: fpLong("TSSOP-20_4.4x6.5mm_P0.65mm")}
  );
  doc.items = [
    {id: "u1", kind: "part", def: "d-top", ref: "U1", value: "STM32G071GBU6", x: 25, y: 25, angle: 0, layer: "Top", pinNets: {}},
    {id: "u2", kind: "part", def: "d-bot", ref: "U2", value: "TPS62130RGTR", x: 55, y: 35, angle: 0, layer: "Bottom", mirror: true, pinNets: {}}
  ];
  const drawDoc = DR.create(proj, {preset: "full", date: DATE});
  proj.documents.push(drawDoc);
  const sum = DR.summary(proj, drawDoc, {date: DATE});
  const asmSheet = sum.sheets.find(s => s.views.some(v => v.type === "bom"));
  assert.ok(asmSheet, "Assembly sheet created");
  const bomView = asmSheet.views.find(v => v.type === "bom");
  assert.ok(bomView && bomView.box, "BOM view present on Assembly sheet");
  assert.ok(!bomView.off_sheet, "BOM view must not be off-sheet on double-sided A3 Assembly sheet: " + JSON.stringify(bomView));
  assert.ok(bomView.box[2] <= 410 + 1e-3, "BOM right edge (" + bomView.box[2] + ") fits within A3 margin (410 mm)");
  // On a narrow portrait A4 sheet where BOM wraps below assembly views, BOM must not overlap isometric at the same (x, y).
  const narDoc = DR.create(proj, {preset: "assembly", size: "A4", orientation: "portrait", date: DATE});
  proj.documents.push(narDoc);
  const narSum = DR.summary(proj, narDoc, {date: DATE});
  const narBom = narSum.sheets[0].views.find(v => v.type === "bom");
  const narIso = narSum.sheets[0].views.find(v => v.type === "isometric");
  assert.ok(narBom && narBom.box && !narBom.off_sheet, "narrow portrait BOM stays on-sheet");
  if (narIso?.box) {
    const overlapX = Math.min(narBom.box[2], narIso.box[2]) - Math.max(narBom.box[0], narIso.box[0]);
    const overlapY = Math.min(narBom.box[3], narIso.box[3]) - Math.max(narBom.box[1], narIso.box[1]);
    assert.ok(overlapX <= 0 || overlapY <= 0, "narrow portrait BOM must not overlap isometric view: bom=" + JSON.stringify(narBom.box) + " iso=" + JSON.stringify(narIso.box));
  }
}

// 11. Marking all partChoices as 'do-not-use' clears stale MPN/supplier parameters and suppresses stale BOM fallback.
{
  const proj = WaffleParts.example(), [sch] = proj.documents;
  const r1 = sch.items.find(i => i.ref === "R1");
  const r2 = sch.items.find(i => i.ref === "R2");
  const rDef = proj.library.find(d => d.id === r1.def);
  r1.parameters = {MPN: "OLD-MPN", Manufacturer: "OldMfr", Supplier: "OldSup", "Supplier Part Number": "OLD-SKU", Tolerance: "1%"};
  PC.set(r1, [{mpn: "BAD-MPN", manufacturer: "BadCo", status: "do-not-use"}]);
  assert.equal(r1.parameters.MPN, undefined, "syncPrimaryParams clears stale MPN when all choices are do-not-use");
  assert.equal(r1.parameters.Manufacturer, undefined, "syncPrimaryParams clears stale Manufacturer");
  assert.equal(r1.parameters.Supplier, undefined, "syncPrimaryParams clears stale Supplier");
  assert.equal(r1.parameters["Supplier Part Number"], undefined, "syncPrimaryParams clears stale Supplier Part Number");
  assert.equal(r1.parameters.Tolerance, "1%", "non-sourcing parameters are preserved");

  // Even when def.parameters holds a stale MPN and syncPrimary is false, BOM suppresses stale fallback.
  rDef.parameters = {...(rDef.parameters || {}), MPN: "STALE-DEF-MPN", Manufacturer: "StaleDefCo"};
  PC.set(r2, [{mpn: "BAD-MPN-2", status: "do-not-use"}], {syncPrimary: false});
  const col = B.collect(proj, {source: "schematic"});
  assert.equal(col.parts.find(p => p.ref === "R1").mpn, "", "BOM exports empty MPN for R1 when all choices are do-not-use");
  assert.equal(col.parts.find(p => p.ref === "R2").mpn, "", "BOM suppresses stale def MPN for R2 when all choices are do-not-use");
}

// 12. WaffleBOM.compress() handles >15-digit numeric suffixes without float64 precision loss, and csvCell handles scientific notation.
{
  assert.equal(
    B.compress(["R9007199254740992", "R9007199254740993", "R9007199254740994"], 3),
    "R9007199254740992-R9007199254740994",
    "consecutive suffixes above MAX_SAFE_INTEGER compress accurately"
  );
  assert.equal(
    B.compress(["R9007199254740992", "R9007199254740994", "R9007199254740996"], 3),
    "R9007199254740992, R9007199254740994, R9007199254740996",
    "non-consecutive suffixes above MAX_SAFE_INTEGER do not falsely compress"
  );
  assert.equal(B.csvCell("-1e5"), "-1e5", "csvCell allows negative scientific numbers like tsv()");
  assert.equal(B.csvCell("+2.5E-3"), "+2.5E-3", "csvCell allows positive scientific numbers");
  assert.equal(B.csvCell("=1+1"), "'=1+1", "csvCell still guards spreadsheet formulas");
}

console.log("PASS cpl-print-drawings-systemic (12/12 systemic regressions verified)");
