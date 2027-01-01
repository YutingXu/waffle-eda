"use strict";

const assert = require("node:assert/strict");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
const {appFile} = require("../support/app-source-paths.cjs");

for (const mod of [
  "uuid-v7", "model", "parts", "board-shape", "board-shape-sources",
  "source-file", "altium-ids", "altium-records", "altium-rules",
  "altium-rule-conversion", "rules", "sch-objects", "sch-harness",
  "sch-import", "pcb-pours", "pcb-import", "pcb-edit", "stackup",
  "board-edit", "polygon-pour", "sch-patch", "pcb-patch", "source-copy",
  "io", "import-scrub", "import-link", "import-rules", "import-formats",
  "library-import-altium", "altium-export", "kicad-records", "import-kicad",
  "kicad-footprint", "kicad-export", "kicad-schematic", "kicad-library-export",
  "hierarchy", "signals", "frame-conversion",
  "format-2-units", "format-2-values", "format-2-codec",
  "format-2-model", "translator-provenance", "translator-precision",
  "translator-table", "translator-registry", "translator-adapters",
  "translator-exports", "translators",
  "pcb-appearance", "stroke-font", "pcb-text", "wire-edit"
]) require(appFile(mod));

const A = Waffle;
const R = WaffleAltiumRecords;
const T = WaffleTranslators;
const clone = o => JSON.parse(JSON.stringify(o));
const close = (a, b, tol = 2e-4) => Math.abs(a - b) <= tol;
const enc = s => new TextEncoder().encode(s);

// ---------------------------------------------------------------------------
// Synthetic binary Altium CFB builders (100% clean synthetic test fixtures)
// ---------------------------------------------------------------------------
const putCfb = (cfb, p, bytes) => CFB.utils.cfb_add(cfb, p, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
const u32 = n => R.u32Bytes(n);
const propRec = fields => R.textBlock(R.pcbRecord(fields));

function buildBoard6(stackSpec) {
  const fields = [
    ["RECORD", "Board"],
    ["SHEETWIDTH", "10000mil"], ["SHEETHEIGHT", "10000mil"],
    ["TOPHEIGHT", "0.4mil"], ["BOTTOMHEIGHT", "0.4mil"]
  ];
  for (let i = 0; i < stackSpec.length; i++) {
    const cur = stackSpec[i], prev = i > 0 ? stackSpec[i - 1].id : 0, next = i + 1 < stackSpec.length ? stackSpec[i + 1].id : 0;
    fields.push(
      ["LAYER" + cur.id + "NAME", cur.name],
      ["LAYER" + cur.id + "PREV", prev],
      ["LAYER" + cur.id + "NEXT", next],
      ["LAYER" + cur.id + "COPTHICK", cur.copThick || "1.4mil"],
      ["LAYER" + cur.id + "DIELTYPE", 1],
      ["LAYER" + cur.id + "DIELCONST", "4.5"],
      ["LAYER" + cur.id + "DIELHEIGHT", cur.dielHeight || "10mil"],
      ["LAYER" + cur.id + "DIELMATERIAL", "FR-4"]
    );
  }
  const outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
  outline.forEach(([x, y], k) => {
    fields.push(["KIND" + k, 0], ["VX" + k, R.mil(x)], ["VY" + k, R.mil(y)], ["CX" + k, "0mil"], ["CY" + k, "0mil"], ["SA" + k, 0], ["EA" + k, 0], ["R" + k, "0mil"]);
  });
  return propRec(fields);
}

function buildPcbCfb({stack, nets = [], tracks = [], arcs = [], vias = [], pads = [], components = [], polygons = [], regions = [], shapeRegions = [], bodies = [], shapeBodies = [], texts = [], wideStrings = [], extra = {}}) {
  const cfb = CFB.utils.cfb_new();
  const addSection = (name, records) => {
    if (!records.length) return;
    putCfb(cfb, "/" + name + "/Header", u32(records.length));
    putCfb(cfb, "/" + name + "/Data", R.concatBytes(records));
  };
  putCfb(cfb, "/Board6/Header", u32(1));
  putCfb(cfb, "/Board6/Data", buildBoard6(stack));
  addSection("Nets6", nets.map((n, i) => propRec([
    ["SELECTION", "FALSE"], ["LAYER", "TOP"], ["LOCKED", "FALSE"], ["NAME", n], ["UNIQUEID", R.uniqueId("P2Net/" + i + "/" + n)]
  ])));
  addSection("Tracks6", tracks);
  addSection("Arcs6", arcs);
  addSection("Vias6", vias);
  addSection("Pads6", pads);
  addSection("Components6", components);
  addSection("Polygons6", polygons);
  addSection("Regions6", regions);
  addSection("ShapeBasedRegions6", shapeRegions);
  addSection("ComponentBodies6", bodies);
  addSection("ShapeBasedComponentBodies6", shapeBodies);
  addSection("Texts6", texts);
  addSection("WideStrings6", wideStrings);
  for (const [p, b] of Object.entries(extra)) putCfb(cfb, p, b);
  return new Uint8Array(CFB.write(cfb, {type: "buffer"}));
}

function makeContourRecord(type, layerByte, rings, propsStr, {net = 0xffff, poly = 0xffff, owner = 0xffff, extended = false} = {}) {
  const header = new Uint8Array(22), hv = new DataView(header.buffer);
  header[0] = layerByte;
  header[1] = 4; // unlocked
  hv.setUint16(3, net, true);
  hv.setUint16(5, poly, true);
  hv.setUint16(7, owner, true);
  hv.setUint16(14, rings.length - 1, true);
  hv.setUint32(18, propsStr.length, true);
  const propBytes = Uint8Array.from(propsStr, c => c.charCodeAt(0));
  const tickRings = rings.map(r => r.map(([x, y]) => [x / R.TICK, -y / R.TICK]));
  const contours = [];
  const encodeFlat = ring => {
    const buf = new Uint8Array(4 + ring.length * 16), dv = new DataView(buf.buffer);
    dv.setUint32(0, ring.length, true);
    ring.forEach(([tx, ty], i) => { dv.setFloat64(4 + i * 16, tx, true); dv.setFloat64(12 + i * 16, ty, true); });
    return buf;
  };
  if (extended) {
    const outer = tickRings[0];
    const buf = new Uint8Array(4 + 37 * (outer.length + 1)), dv = new DataView(buf.buffer);
    dv.setUint32(0, outer.length, true);
    for (let i = 0; i <= outer.length; i++) {
      const [tx, ty] = outer[i % outer.length];
      dv.setInt32(4 + 37 * i + 1, R.roundEven(tx), true);
      dv.setInt32(4 + 37 * i + 5, R.roundEven(ty), true);
    }
    contours.push(buf);
    for (let k = 1; k < tickRings.length; k++) contours.push(encodeFlat(tickRings[k]));
  } else {
    for (const r of tickRings) contours.push(encodeFlat(r));
  }
  const body = R.concatBytes([header, propBytes, ...contours]);
  const out = new Uint8Array(5 + body.length), dv = new DataView(out.buffer);
  out[0] = type; dv.setUint32(1, body.length, true); out.set(body, 5);
  return out;
}

function makeExtendedPad({name = "1", layer = 32, x = 10, y = -10, w = 1.0, h = 0.6, drill = 0, owner = 0xffff, net = 0xffff, geomSize = 194, topMask = null, botMask = null, unlinkedMask = false}) {
  const geom = new Uint8Array(geomSize), dv = new DataView(geom.buffer);
  const u = mm => R.roundEven(mm / R.TICK);
  geom[0] = layer;
  geom[1] = 4; // unlocked
  dv.setUint16(3, net, true);
  dv.setUint16(5, 0xffff, true);
  dv.setUint16(7, owner, true);
  dv.setInt32(13, u(x), true);
  dv.setInt32(17, u(-y), true);
  for (const off of [21, 29, 37]) { dv.setInt32(off, u(w), true); dv.setInt32(off + 4, u(h), true); }
  dv.setInt32(45, u(drill), true);
  geom[49] = geom[50] = geom[51] = 2; // rect
  geom[61] = drill > 0 ? 1 : 0; // plated
  geom[62] = 0; // simple
  if (topMask != null) { dv.setInt32(90, u(topMask), true); geom[102] = 2; } else geom[102] = 1;
  geom[101] = 1;
  dv.setUint32(114, R.v7LayerId(layer), true);
  if (geomSize >= 125 && unlinkedMask) {
    geom[120] = 1;
    dv.setInt32(121, u(botMask ?? 0), true);
  }
  const empty = new Uint8Array(0);
  return R.typedRecord(2, R.shortStringBytes(name), empty, empty, empty, geom, empty);
}

function makeExtendedVia({x = 12, y = -12, diameter = 0.8, drill = 0.4, owner = 0xffff, net = 0xffff, geomSize = 344}) {
  const geom = new Uint8Array(geomSize), dv = new DataView(geom.buffer);
  const u = mm => R.roundEven(mm / R.TICK);
  geom[0] = 74; // Multi
  geom[1] = 4; // unlocked
  dv.setUint16(3, net, true);
  dv.setUint16(5, 0xffff, true);
  dv.setUint16(7, owner, true);
  dv.setInt32(13, u(x), true);
  dv.setInt32(17, u(-y), true);
  dv.setInt32(21, u(diameter), true);
  dv.setInt32(25, u(drill), true);
  geom[29] = 1; // Top
  geom[30] = 32; // Bottom
  geom[66] = 1;
  geom[74] = 0; // simple
  return R.typedRecord(3, geom);
}

function makeCompBlock({x = 10, y = -10, angle = 0, layer = "TOP", ref = "U1", pattern = "PKG1", id = 0}) {
  return propRec([
    ["SELECTION", "FALSE"], ["LAYER", layer], ["LOCKED", "FALSE"], ["POLYGONOUTLINE", "FALSE"],
    ["USERROUTED", "TRUE"], ["UNIONINDEX", 0], ["ID", id],
    ["X", R.mil(x)], ["Y", R.mil(-y)], ["PATTERN", pattern], ["NAMEON", "FALSE"], ["COMMENTON", "FALSE"],
    ["ROTATION", R.delphiFloat(angle)], ["SOURCEDESIGNATOR", ref], ["UNIQUEID", R.uniqueId("P2Comp/" + id + "/" + ref)]
  ]);
}

function writeCleanCfb(entries) {
  const S = 512, MINI = 64, CUTOFF = 4096;
  const items = entries.map(([name, bytes]) => {
    const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return {name, raw, mini: raw.length < CUTOFF};
  });
  const miniCount = items.reduce((n, e) => n + (e.mini ? Math.max(1, Math.ceil(e.raw.length / MINI)) : 0), 0);
  const rootMiniSectors = Math.ceil((miniCount * MINI) / S);
  const regularSectors = items.reduce((n, e) => n + (e.mini ? 0 : Math.ceil(e.raw.length / S)), 0);
  const fatSec = 0, dirSec = 1, miniFatSec = 2, firstRootSec = 3, firstRegSec = 3 + rootMiniSectors;
  const totalSectors = firstRegSec + regularSectors;
  const out = new Uint8Array((1 + totalSectors) * S), dv = new DataView(out.buffer);
  out.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);
  dv.setUint16(24, 0x003e, true); dv.setUint16(26, 0x0003, true); dv.setUint16(28, 0xfffe, true);
  dv.setUint16(30, 9, true); dv.setUint16(32, 6, true);
  dv.setUint32(44, 1, true);
  dv.setUint32(48, dirSec, true);
  dv.setUint32(56, CUTOFF, true);
  dv.setUint32(60, rootMiniSectors ? miniFatSec : 0xfffffffe, true);
  dv.setUint32(64, rootMiniSectors ? 1 : 0, true);
  dv.setUint32(68, 0xfffffffe, true); dv.setUint32(72, 0, true);
  for (let i = 0; i < 109; i++) dv.setUint32(76 + i * 4, i === 0 ? fatSec : 0xffffffff, true);
  const fatOff = (1 + fatSec) * S, mfatOff = (1 + miniFatSec) * S;
  for (let i = 0; i < 128; i++) { dv.setUint32(fatOff + i * 4, 0xffffffff, true); dv.setUint32(mfatOff + i * 4, 0xffffffff, true); }
  dv.setUint32(fatOff + fatSec * 4, 0xfffffffd, true);
  dv.setUint32(fatOff + dirSec * 4, 0xfffffffe, true);
  dv.setUint32(fatOff + miniFatSec * 4, 0xfffffffe, true);
  for (let k = 0; k < rootMiniSectors; k++) {
    dv.setUint32(fatOff + (firstRootSec + k) * 4, k + 1 < rootMiniSectors ? firstRootSec + k + 1 : 0xfffffffe, true);
  }
  const writeDir = (idx, name, type, left, right, child, startSec, size) => {
    const off = (1 + dirSec) * S + idx * 128;
    for (let i = 0; i < name.length; i++) dv.setUint16(off + i * 2, name.charCodeAt(i), true);
    dv.setUint16(off + 64, (name.length + 1) * 2, true);
    out[off + 66] = type; out[off + 67] = 1;
    dv.setUint32(off + 68, left >>> 0, true); dv.setUint32(off + 72, right >>> 0, true); dv.setUint32(off + 76, child >>> 0, true);
    dv.setUint32(off + 116, startSec >>> 0, true); dv.setUint32(off + 120, size >>> 0, true);
  };
  writeDir(0, "Root Entry", 5, 0xffffffff, 0xffffffff, items.length ? 1 : 0xffffffff, rootMiniSectors ? firstRootSec : 0xfffffffe, miniCount * MINI);
  let curMini = 0, curReg = firstRegSec;
  items.forEach((e, i) => {
    let startSec;
    if (e.mini) {
      startSec = curMini;
      const n = Math.max(1, Math.ceil(e.raw.length / MINI));
      for (let k = 0; k < n; k++) dv.setUint32(mfatOff + (curMini + k) * 4, k + 1 < n ? curMini + k + 1 : 0xfffffffe, true);
      out.set(e.raw, (1 + firstRootSec) * S + startSec * MINI);
      curMini += n;
    } else {
      startSec = curReg;
      const n = Math.ceil(e.raw.length / S);
      for (let k = 0; k < n; k++) dv.setUint32(fatOff + (curReg + k) * 4, k + 1 < n ? curReg + k + 1 : 0xfffffffe, true);
      out.set(e.raw, (1 + startSec) * S);
      curReg += n;
    }
    writeDir(i + 1, e.name, 2, 0xffffffff, i + 2 <= items.length ? i + 2 : 0xffffffff, 0xffffffff, startSec, e.raw.length);
  });
  return out;
}

function makeSchCfb(records) {
  const line = o => Object.entries(o).map(([k, v]) => k + "=" + v).join("|");
  const pack = recs => R.concatBytes(recs.map(r => {
    const s = "|" + line(r) + "\0";
    const body = Uint8Array.from(s, c => c.charCodeAt(0));
    const buf = new Uint8Array(4 + body.length), dv = new DataView(buf.buffer);
    dv.setUint32(0, body.length, true);
    buf.set(body, 4);
    return buf;
  }));
  const header = {HEADER: "Protel for Windows - Schematic Capture Binary File Version 5.0", WEIGHT: records.length, MINORVERSION: 2};
  return writeCleanCfb([["FileHeader", pack([header, ...records])]]);
}

const STACK_2L = [{id: 1, name: "Top Layer"}, {id: 32, name: "Bottom Layer"}];
const STACK_4L = [
  {id: 1, name: "Top Layer"},
  {id: 2, name: "Mid-Layer 1"},
  {id: 3, name: "Mid-Layer 2"},
  {id: 32, name: "Bottom Layer"}
];
const MINIMAL_STEP = "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('Synthetic'),'2;1');\nFILE_NAME('part.step','2026-01-01',(''),(''),'','','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN'));\nENDSEC;\nDATA;\n#1=CARTESIAN_POINT('',(0.,0.,0.));\nENDSEC;\nEND-ISO-10303-21;\n";

// ===========================================================================
// TEST 1 (P0): Added footprint unnumbered stitching via preserves net on
//              altium-source-copy, and reopen verification catches net loss
// ===========================================================================
{
  const pcbBytes = buildPcbCfb({
    stack: STACK_2L,
    nets: ["GND", "SIG1"],
    tracks: [R.trackRecord([2, -2], [8, -2], 1, 0.25, {net: 0})]
  });
  const imported = T.import([{name: "Stitch.PcbDoc", bytes: pcbBytes}], {translator: "altium"});
  const model = imported.model, doc = model.documents[0];
  const fpDef = {
    id: A.id(), name: "QFN_STITCH", value: "IC", prefix: "U",
    footprint: {
      name: "QFN_STITCH",
      pads: [
        {kind: "pad", number: "1", x: -2, y: 0, w: 0.6, h: 0.4, shape: "rect", layer: "Top", drill: 0},
        {kind: "pad", number: "2", x: 2, y: 0, w: 0.6, h: 0.4, shape: "rect", layer: "Top", drill: 0, net: "STALE_PAD_NET"},
        {kind: "via", x: 0, y: 0, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom", net: "GND"},
        {kind: "via", number: "", x: 0, y: 1, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Bottom", net: "GND"}
      ],
      shapes: []
    }
  };
  model.library.push(fpDef);
  doc.items.push({
    id: A.id(), kind: "part", def: fpDef.id, ref: "U1", value: "IC",
    x: 20, y: -15, angle: 0, layer: "Top", pinNets: {"1": "SIG1"}
  });

  const exported = T.export("altium-source-copy", model, {
    scope: "document", documentId: doc.id,
    original: {name: "Stitch.PcbDoc", bytes: pcbBytes},
    provenance: [imported.provenance]
  });
  const reopened = T.import([{name: "Stitch.PcbDoc", bytes: exported.files[0].bytes}], {translator: "altium"}).model;
  const rDoc = reopened.documents[0];
  const rU1 = rDoc.items.find(i => i.kind === "part" && i.ref === "U1");
  assert.ok(rU1, "reopened added component U1 exists");
  assert.equal(rU1.pinNets["1"], "SIG1", "numbered pad 1 keeps SIG1");
  assert.equal(rU1.pinNets["2"] || "", "", "numbered pad 2 omitted from pinNets stays unconnected");
  const rDef = reopened.library.find(d => d.id === rU1.def);
  const rVias = rDef.footprint.pads.filter(p => p.kind === "via");
  assert.equal(rVias.length, 2, "both unnumbered stitching vias survive reopen");
  for (const v of rVias) assert.equal(v.net, "GND", "unnumbered stitching via keeps GND net");
  console.log("PASS 1: P0 unnumbered footprint stitching vias keep net across altium-source-copy");
}

// ===========================================================================
// TEST 2 (P0): AD20+ binary Pads6 independent bottom mask expansion patching
//              (geom[120]===1, int32@121) and flip swap
// ===========================================================================
{
  const pcbBytes = buildPcbCfb({
    stack: STACK_2L,
    nets: ["SIG"],
    components: [makeCompBlock({x: 15, y: -15, layer: "BOTTOM", ref: "U1", id: 0})],
    pads: [
      makeExtendedPad({name: "1", layer: 32, x: 15, y: -15, w: 0.28, h: 0.8, owner: 0, net: 0, geomSize: 194, topMask: 0.1016, botMask: 0.070, unlinkedMask: true}),
      makeExtendedPad({name: "2", layer: 32, x: 16, y: -15, w: 0.28, h: 0.8, owner: 0xffff, net: 0, geomSize: 194, topMask: 0.1016, botMask: 0.070, unlinkedMask: true})
    ]
  });
  const streams = WaffleAltiumIO.streams(pcbBytes);
  const imported = WafflePCB.read("MaskPad.PcbDoc", streams, null, {fullRecords: true});
  const doc = imported.documents[0];
  const freePad = doc.items.find(i => i.kind === "pad");
  assert.ok(freePad, "standalone AD20+ pad imported");

  // Patch standalone pad maskExpansion to 0.050 mm -> updates BOTH int32@90 and int32@121 and clears geom[120]
  const editedPad = {...freePad, maskExpansion: 0.050};
  const plan1 = WafflePCBPatch.plan(streams, [{before: freePad, after: editedPad}], {beforeDoc: doc, afterDoc: doc});
  const patchedPads = plan1.replacements.get("pads6/data");
  assert.ok(patchedPads, "pads6/data patched");
  // Parse second pad record (index 1)
  const readPadGeom = (bytes, targetIdx) => {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0, idx = 0;
    while (pos < bytes.length) {
      assert.equal(bytes[pos], 2); pos++;
      let geom = null;
      for (let blk = 0; blk < 6; blk++) {
        const sz = dv.getUint32(pos, true); pos += 4;
        if (blk === 4) geom = bytes.subarray(pos, pos + sz);
        pos += sz;
      }
      if (idx++ === targetIdx) return geom;
    }
    return null;
  };
  const g1 = readPadGeom(patchedPads, 1), dv1 = new DataView(g1.buffer, g1.byteOffset, g1.byteLength);
  assert.equal(g1[102], 2, "manual solder mask mode stays enabled");
  assert.equal(g1[120], 0, "unlinked bottom mask flag cleared when writing linked expansion");
  assert.equal(dv1.getInt32(90, true), R.roundEven(0.050 / R.TICK), "top mask int32@90 updated to 0.050 mm");
  assert.equal(dv1.getInt32(121, true), R.roundEven(0.050 / R.TICK), "bottom mask int32@121 updated to 0.050 mm");

  // Clear maskExpansion back to rule-driven -> both offsets zeroed and geom[120] cleared
  const rulePad = {...freePad}; delete rulePad.maskExpansion;
  const plan2 = WafflePCBPatch.plan(streams, [{before: freePad, after: rulePad}], {beforeDoc: doc, afterDoc: doc});
  const g2 = readPadGeom(plan2.replacements.get("pads6/data"), 1), dv2 = new DataView(g2.buffer, g2.byteOffset, g2.byteLength);
  assert.equal(g2[102], 1, "rule solder mask mode restored");
  assert.equal(g2[120], 0, "unlinked bottom mask flag cleared in rule mode");
  assert.equal(dv2.getInt32(90, true), 0);
  assert.equal(dv2.getInt32(121, true), 0);

  // Flipping component U1 (Bottom -> Top) swaps int32@90 and int32@121 when geom[120] === 1
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  const flippedU1 = {...u1, layer: "Top"};
  const plan3 = WafflePCBPatch.plan(streams, [{before: u1, after: flippedU1}], {beforeDoc: doc, afterDoc: doc});
  const g3 = readPadGeom(plan3.replacements.get("pads6/data"), 0), dv3 = new DataView(g3.buffer, g3.byteOffset, g3.byteLength);
  assert.equal(g3[120], 1, "unlinked flag retained across flip");
  assert.equal(dv3.getInt32(90, true), R.roundEven(0.070 / R.TICK), "former bottom 0.070 mm moved to top offset 90 on flip");
  assert.equal(dv3.getInt32(121, true), R.roundEven(0.1016 / R.TICK), "former top 0.1016 mm moved to bottom offset 121 on flip");
  console.log("PASS 2: P0 AD20+ Pads6 independent bottom mask expansion patching & flip swap");
}

// ===========================================================================
// TEST 3 (P1): moveBodyProps handles extruded 3D body without MODEL.2D.X/Y
// ===========================================================================
{
  const ring = [[10, -10], [16, -10], [16, -14], [10, -14]];
  const extrudedProps = "V7_LAYER=MECHANICAL13|BODYPROJECTION=0|OVERALLHEIGHT=50mil|STANDOFFHEIGHT=0mil|MODEL.MODELTYPE=0|IDENTIFIER=BODY1|MODEL.EXTRUDED.MINZ=0mil|MODEL.EXTRUDED.MAXZ=50mil";
  const pcbBytes = buildPcbCfb({
    stack: STACK_2L,
    nets: ["SIG"],
    components: [makeCompBlock({x: 13, y: -12, layer: "TOP", ref: "U1", id: 0})],
    pads: [makeExtendedPad({name: "1", layer: 1, x: 13, y: -12, w: 1, h: 1, owner: 0, net: 0, geomSize: 120})],
    bodies: [makeContourRecord(12, 69, [ring], extrudedProps, {owner: 0, extended: false})],
    shapeBodies: [makeContourRecord(12, 69, [ring], extrudedProps, {owner: 0, extended: true})]
  });
  const imported = T.import([{name: "ExtrudedBody.PcbDoc", bytes: pcbBytes}], {translator: "altium"});
  const model = imported.model, doc = model.documents[0];
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  // Translate + rotate 90 deg
  u1.x += 3; u1.y -= 2; u1.angle = 90;
  const exported = T.export("altium-source-copy", model, {
    scope: "document", documentId: doc.id,
    original: {name: "ExtrudedBody.PcbDoc", bytes: pcbBytes},
    provenance: [imported.provenance]
  });
  const reopened = T.import([{name: "ExtrudedBody.PcbDoc", bytes: exported.files[0].bytes}], {translator: "altium"}).model;
  const rU1 = reopened.documents[0].items.find(i => i.kind === "part" && i.ref === "U1");
  assert.ok(close(rU1.x, 16) && close(rU1.y, -14) && close(rU1.angle, 90), "component with extruded body moved & rotated cleanly");

  // Also test partial MODEL.2D.X without MODEL.2D.Y refuses explicitly
  const halfProps = extrudedProps + "|MODEL.2D.X=100mil";
  const badBytes = buildPcbCfb({
    stack: STACK_2L,
    components: [makeCompBlock({x: 13, y: -12, layer: "TOP", ref: "U1", id: 0})],
    bodies: [makeContourRecord(12, 69, [ring], halfProps, {owner: 0, extended: false})]
  });
  const badImp = WafflePCB.read("BadBody.PcbDoc", WaffleAltiumIO.streams(badBytes), null, {fullRecords: true});
  const badU1 = badImp.documents[0].items.find(i => i.kind === "part");
  assert.throws(() => WafflePCBPatch.plan(WaffleAltiumIO.streams(badBytes), [{before: badU1, after: {...badU1, x: badU1.x + 1}}], {beforeDoc: badImp.documents[0], afterDoc: badImp.documents[0]}), /explicit X and Y/i);
  console.log("PASS 3: P1 extruded 3D body without MODEL.2D.X/Y moves/rotates cleanly & partial X/Y refuses");
}

// ===========================================================================
// TEST 4 (P1): AD24+ 212-byte Pads6 and 344-byte Vias6 component moves
// ===========================================================================
{
  const pcbBytes = buildPcbCfb({
    stack: STACK_2L,
    nets: ["GND"],
    components: [makeCompBlock({x: 10, y: -10, layer: "TOP", ref: "U1", id: 0})],
    pads: [makeExtendedPad({name: "1", layer: 74, x: 10, y: -10, w: 1.4, h: 1.4, drill: 0.7, owner: 0, net: 0, geomSize: 212})],
    vias: [makeExtendedVia({x: 12, y: -10, diameter: 0.8, drill: 0.4, owner: 0, net: 0, geomSize: 344})]
  });
  const imported = T.import([{name: "AD24Sizes.PcbDoc", bytes: pcbBytes}], {translator: "altium"});
  const model = imported.model, doc = model.documents[0];
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  u1.x += 2; u1.y -= 1;
  const exported = T.export("altium-source-copy", model, {
    scope: "document", documentId: doc.id,
    original: {name: "AD24Sizes.PcbDoc", bytes: pcbBytes},
    provenance: [imported.provenance]
  });
  const reopened = T.import([{name: "AD24Sizes.PcbDoc", bytes: exported.files[0].bytes}], {translator: "altium"}).model;
  const rU1 = reopened.documents[0].items.find(i => i.kind === "part" && i.ref === "U1");
  assert.ok(close(rU1.x, 12) && close(rU1.y, -11), "AD24+ 212-byte pad and 344-byte via moved cleanly");
  console.log("PASS 4: P1 AD24+ 212-byte Pads6 and 344-byte Vias6 component moves succeed");
}

// ===========================================================================
// TEST 5 (P1): CustomShapes/Data & PadViaCacheLibraryLinksSection/Data allow
//              polygon repour; unknown index stream degrades gracefully to stale
// ===========================================================================
{
  const polyOuter = [[5, -5], [35, -5], [35, -25], [5, -25]];
  const polyRec = propRec([
    ["SELECTION", "FALSE"], ["LAYER", "TOP"], ["LOCKED", "FALSE"], ["POLYGONTYPE", "Polygon"],
    ["POURORDER", 0], ["NAME", "GND_POUR"], ["NET", 0], ["POUROVER", 2], ["REMOVEISLANDSBYAREA", "FALSE"],
    ["REMOVEDEAD", "FALSE"], ["MINPRIMLENGTH", "3mil"], ["HATCHSTYLE", "Solid"],
    ["KIND0", 0], ["VX0", R.mil(5)], ["VY0", R.mil(5)],
    ["KIND1", 0], ["VX1", R.mil(35)], ["VY1", R.mil(5)],
    ["KIND2", 0], ["VX2", R.mil(35)], ["VY2", R.mil(25)],
    ["KIND3", 0], ["VX3", R.mil(5)], ["VY3", R.mil(25)],
    ["UNIQUEID", R.uniqueId("P2Poly/0")]
  ]);
  const regProps = "V7_LAYER=TOP|KIND=0|SUBPOLYINDEX=0|ISBOARDCUTOUT=FALSE";
  const customShapesData = propRec([["PRIMITIVEINDEX", 0]]);
  const padViaCacheLinks = new Uint8Array(10); // 1 entry: idx 0, type 2 (pad)
  padViaCacheLinks[4] = 2;

  const makePourBoard = extra => buildPcbCfb({
    stack: STACK_2L,
    nets: ["GND", "SIG"],
    tracks: [R.trackRecord([10, -15], [30, -15], 1, 0.25, {net: 1})],
    pads: [makeExtendedPad({name: "1", layer: 1, x: 2, y: -2, w: 1, h: 1, owner: 0xffff, net: 0, geomSize: 120})],
    polygons: [polyRec],
    regions: [makeContourRecord(11, 1, [polyOuter], regProps, {net: 0, poly: 0, extended: false})],
    shapeRegions: [makeContourRecord(11, 1, [polyOuter], regProps, {net: 0, poly: 0, extended: true})],
    extra
  });

  // 5a: CustomShapes/Data + PadViaCacheLibraryLinksSection/Data permit region repour
  const modernBytes = makePourBoard({
    "/CustomShapes/Header": u32(1), "/CustomShapes/Data": customShapesData,
    "/PadViaCacheLibraryLinksSection/Header": u32(1), "/PadViaCacheLibraryLinksSection/Data": padViaCacheLinks
  });
  const impModern = T.import([{name: "ModernPour.PcbDoc", bytes: modernBytes}], {translator: "altium"});
  const mDoc = impModern.model.documents[0];
  const mTrack = mDoc.items.find(i => i.kind === "track" && !i.sourcePour);
  mTrack.points = [[10, -17], [30, -17]];
  const outModern = T.export("altium-source-copy", impModern.model, {
    scope: "document", documentId: mDoc.id,
    original: {name: "ModernPour.PcbDoc", bytes: modernBytes},
    provenance: [impModern.provenance]
  });
  assert.ok(outModern.files[0].bytes.length > 0, "track edit with CustomShapes & PadViaCacheLibraryLinksSection succeeds");
  assert.ok(outModern.report.notes.some(d => /pour fill was written/i.test(d)), "polygon pour fill was refreshed cleanly");

  // 5b: Genuinely unrecognized future index stream preserves track edit & marks pour stale instead of fatally aborting
  const unknownBytes = makePourBoard({
    "/FutureIndexSection6/Header": u32(1), "/FutureIndexSection6/Data": new Uint8Array([1, 2, 3, 4])
  });
  const impUnk = T.import([{name: "UnknownStream.PcbDoc", bytes: unknownBytes}], {translator: "altium"});
  const uDoc = impUnk.model.documents[0];
  const uTrack = uDoc.items.find(i => i.kind === "track" && !i.sourcePour);
  uTrack.points = [[10, -17], [30, -17]];
  const outUnk = T.export("altium-source-copy", impUnk.model, {
    scope: "document", documentId: uDoc.id,
    original: {name: "UnknownStream.PcbDoc", bytes: unknownBytes},
    provenance: [impUnk.provenance]
  });
  assert.ok(outUnk.files[0].bytes.length > 0, "track edit succeeds even when unrecognized stream blocks polygon repour");
  assert.ok(outUnk.report.notes.some(d => /stored pour fill is retained/i.test(d)), "unwritten polygon fill reported in stale diagnostics");
  console.log("PASS 5: P1 CustomShapes/PadViaCache allow repour & unknown index stream degrades pour to stale cleanly");
}

// ===========================================================================
// TEST 6 (P3): Appending tracks and arcs onto pour-only inner signal layer
// ===========================================================================
{
  const pcbBytes = buildPcbCfb({
    stack: STACK_4L,
    nets: ["SIG"],
    tracks: [R.trackRecord([2, -2], [8, -2], 1, 0.25, {net: 0})],
    arcs: [R.arcRecord([15, -15], 3, 0, 90, 1, 0.25, {net: 0})]
  });
  const imported = T.import([{name: "InnerAdd.PcbDoc", bytes: pcbBytes}], {translator: "altium"});
  const model = imported.model, doc = model.documents[0];
  doc.items.push({
    id: A.id(), kind: "track", layer: "Inner 1", net: "SIG", width: 0.25,
    points: [[10, -10], [20, -10]]
  });
  const arcSpec = {kind: "arc", c: [25, -15], r: 3, start: 0, end: 90, ccw: true};
  doc.items.push({
    id: A.id(), kind: "track", layer: "Inner 1", net: "SIG", width: 0.25,
    arc: arcSpec, points: [A.arcPoint(arcSpec, 0), A.arcPoint(arcSpec, 90)]
  });
  const exported = T.export("altium-source-copy", model, {
    scope: "document", documentId: doc.id,
    original: {name: "InnerAdd.PcbDoc", bytes: pcbBytes},
    provenance: [imported.provenance]
  });
  const reopened = T.import([{name: "InnerAdd.PcbDoc", bytes: exported.files[0].bytes}], {translator: "altium"}).model;
  const innerTracks = reopened.documents[0].items.filter(i => i.kind === "track" && i.layer === "Inner 1");
  assert.equal(innerTracks.length, 2, "both straight track and arc reopened on Inner 1");
  assert.ok(innerTracks.some(t => !t.arc && close(t.points[0][0], 10) && close(t.points[1][0], 20)));
  assert.ok(innerTracks.some(t => t.arc && close(t.arc.c[0], 25) && close(t.arc.r, 3)));
  console.log("PASS 6: P3 appending tracks & arcs onto pour-only inner signal layer succeeds");
}

// ===========================================================================
// TEST 7 (P1): nativeSourceProjection avoids per-coordinate SHA-256 calls
//              while still enforcing retained exactValues integrity
// ===========================================================================
{
  const tracks = [];
  for (let i = 0; i < 600; i++) {
    const x1 = 1.0001 + (i % 40) * 0.7777, y1 = -1.0003 - Math.floor(i / 40) * 0.7777;
    tracks.push(R.trackRecord([x1, y1], [x1 + 0.5555, y1 - 0.3333], 1, 0.254, {net: 0}));
  }
  const pcbBytes = buildPcbCfb({stack: STACK_2L, nets: ["NET1"], tracks});
  const imported = T.import([{name: "ManyTracks.PcbDoc", bytes: pcbBytes}], {translator: "altium"});
  assert.ok(imported.provenance.exactValues, "import recorded exactValues block");
  assert.equal(imported.provenance.precision.rows.length, 0, "modern import has zero legacy precision rows");

  const model = imported.model, doc = model.documents[0];
  doc.items[0].width = 0.508;

  const origSha = WaffleSourceFile.sha256;
  let shaCalls = 0;
  WaffleSourceFile.sha256 = bytes => { shaCalls++; return origSha(bytes); };
  let exported;
  try {
    exported = T.export("altium-source-copy", model, {
      scope: "document", documentId: doc.id,
      original: {name: "ManyTracks.PcbDoc", bytes: pcbBytes},
      provenance: [imported.provenance]
    });
  } finally {
    WaffleSourceFile.sha256 = origSha;
  }
  assert.ok(exported.files[0].bytes.length > 0);
  assert.ok(shaCalls < 20, "expected <20 file-level SHA-256 calls instead of thousands of residual hashes, got " + shaCalls);

  // Tampered/missing exactValues must still be refused
  const noExact = clone(imported.provenance);
  delete noExact.exactValues;
  assert.throws(() => T.export("altium-source-copy", model, {
    scope: "document", documentId: doc.id,
    original: {name: "ManyTracks.PcbDoc", bytes: pcbBytes},
    provenance: [noExact]
  }), /retained precision/i);
  console.log("PASS 7: P1 nativeSourceProjection used " + shaCalls + " SHA-256 calls (0 residual hashes) & still guards exactValues");
}

// ===========================================================================
// TEST 8, 9, 10 (P1/P2): sch-patch pin-owned coord-less RECORD=41,
//                        pre-AD18 wire without UniqueID, and RECORD=28 TextFrame
// ===========================================================================
{
  const schBytes = makeSchCfb([
    {RECORD: 31, FONTIDCOUNT: 1, SIZE1: 10, FONTNAME1: "Times New Roman", USEMBCS: "T", ISBOC: "T", HOTSPOTGRIDON: "T", HOTSPOTGRIDSIZE: 10, SHEETSTYLE: 4, SYSTEMFONT: 1, BORDERON: "T", WORKSPACEORIENTATION: 0, CUSTOMX: 1000, CUSTOMY: 800, CUSTOMXZONES: 6, CUSTOMYZONES: 4, CUSTOMMARGINWIDTH: 20},
    // Record 1: Component U1 at (100, 100)
    {RECORD: 1, LIBREFERENCE: "IC_TEST", COMPONENTDESCRIPTION: "Test", PARTCOUNT: 2, DISPLAYMODECOUNT: 1, INDEXINSHEET: 0, OWNERPARTID: -1, "LOCATION.X": 100, "LOCATION.Y": 100, CURRENTPARTID: 1, LIBRARYPATH: "*", SOURCELIBRARYNAME: "*", SHEETPARTFILENAME: "*", TARGETFILENAME: "*", UNIQUEID: "COMPAAAA", AREACOLOR: 11599871, COLOR: 128, PARTIDLOCKED: "F"},
    // Record 2: Pin 1 owned by Component (OWNERINDEX=1)
    {RECORD: 2, OWNERINDEX: 1, OWNERPARTID: 1, FORMALTYPE: 1, ELECTRICAL: 4, PINCONGLOMERATE: 56, PINLENGTH: 20, "LOCATION.X": 100, "LOCATION.Y": 100, NAME: "IN1", DESIGNATOR: "1"},
    // Record 3: Coordinate-less RECORD=41 parameter owned by Pin 1 (OWNERINDEX=2)
    {RECORD: 41, OWNERINDEX: 2, OWNERPARTID: -1, NAME: "HiddenNetName", TEXT: "GND", ISHIDDEN: "T"},
    // Record 4: Positioned RECORD=41 parameter owned by Pin 1 (OWNERINDEX=2)
    {RECORD: 41, OWNERINDEX: 2, OWNERPARTID: -1, "LOCATION.X": 105, "LOCATION.Y": 105, FONTID: 1, NAME: "PinNote", TEXT: "PN1", ISHIDDEN: "T"},
    // Record 5: RECORD=28 TextFrame owned by Component (OWNERINDEX=1)
    {RECORD: 28, OWNERINDEX: 1, OWNERPARTID: 1, "LOCATION.X": 102, "LOCATION.Y": 96, "CORNER.X": 118, "CORNER.Y": 104, LINEWIDTH: 1, COLOR: 128, AREACOLOR: 16777215, FONTID: 1, SHOWBORDER: "T", ALIGNMENT: 1, TEXT: "BLOCK"},
    // Record 6: Designator
    {RECORD: 34, OWNERINDEX: 1, OWNERPARTID: -1, "LOCATION.X": 100, "LOCATION.Y": 115, COLOR: 8388608, FONTID: 1, TEXT: "U1", NAME: "Designator", READONLYSTATE: 1, UNIQUEID: "DESGAAAA"},
    // Record 7: Comment
    {RECORD: 41, OWNERINDEX: 1, OWNERPARTID: -1, "LOCATION.X": 100, "LOCATION.Y": 85, COLOR: 8388608, FONTID: 1, TEXT: "IC_TEST", NAME: "Comment", UNIQUEID: "CMNTAAAA"},
    // Record 8: Pre-AD18 Wire WITHOUT UniqueID
    {RECORD: 27, INDEXINSHEET: 1, OWNERPARTID: -1, LINEWIDTH: 1, COLOR: 8388608, LOCATIONCOUNT: 2, X1: 200, Y1: 200, X2: 240, Y2: 200}
  ]);

  const imported = T.import([{name: "PreAD18.SchDoc", bytes: schBytes}], {translator: "altium"});
  const model = imported.model, doc = model.documents[0];
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  assert.ok(u1, "schematic component imported");
  // Move + mirror + rotate U1, AND append a new wire using the UniqueID-less template
  u1.x += 5.08; u1.y -= 2.54; u1.mirror = true;
  doc.items.push({id: A.id(), kind: "wire", points: [[60, -60], [70, -60]]});

  const out = T.export("altium-source-copy", model, {
    scope: "document", documentId: doc.id,
    original: {name: "PreAD18.SchDoc", bytes: schBytes},
    provenance: [imported.provenance]
  });
  const outBytes = out.files[0].bytes;
  assert.ok(outBytes.length > 0, "SchDoc patch succeeded with pin-owned coord-less RECORD=41, RECORD=28 TextFrame & UniqueID-less wire");
  const reopened = T.import([{name: "PreAD18.SchDoc", bytes: outBytes}], {translator: "altium"}).model;
  const rDoc = reopened.documents[0];
  const rU1 = rDoc.items.find(i => i.kind === "part" && i.ref === "U1");
  assert.ok(close(rU1.x, u1.x) && close(rU1.y, u1.y) && rU1.mirror === true, "moved & mirrored component reopened");
  const rWires = rDoc.items.filter(i => i.kind === "wire");
  assert.equal(rWires.length, 2, "new wire appended cleanly from pre-AD18 template without UniqueID");
  // Inspect patched FileHeader text to verify RECORD=28 Alignment mirrored 1 -> 2 and HiddenNetName survived
  const fhText = new TextDecoder("latin1").decode(WaffleAltiumIO.streams(outBytes).get("fileheader"));
  assert.ok(fhText.includes("NAME=HiddenNetName|TEXT=GND"), "pin-owned coordinate-less RECORD=41 preserved");
  assert.ok(/RECORD=28\|[^|]*(?:\|[^|]*)*ALIGNMENT=2\b/i.test(fhText), "RECORD=28 TextFrame alignment flipped 1 -> 2 on mirror");
  console.log("PASS 8/9/10: P1/P2 sch-patch pin RECORD=41, pre-AD18 wire without UniqueID & RECORD=28 TextFrame");
}

// ===========================================================================
// TEST 11 (P1/P2): Altium .OutJob and .Harness sidecars accepted by
//                  WaffleTranslators.import without "Unrecognised input"
// ===========================================================================
{
  const pcbBytes = buildPcbCfb({stack: STACK_2L, nets: ["GND"]});
  const prjBytes = enc("[Design]\r\nHierarchyMode=3\r\n[Document1]\r\nDocumentPath=Main.PcbDoc\r\n");
  const outjobBytes = enc("[OutputGroup1]\r\nName=Fab\r\n");
  const harnessBytes = enc("Signal=TX\r\n");
  const imp = T.import([
    {name: "Board.PrjPcb", bytes: prjBytes},
    {name: "Main.PcbDoc", bytes: pcbBytes},
    {name: "Fab.OutJob", bytes: outjobBytes},
    {name: "Bus.Harness", bytes: harnessBytes}
  ]);
  assert.equal(imp.model.documents.length, 1, "board imported alongside OutJob and Harness sidecars");
  const sidecarRow = imp.report.kinds.find(k => k.kind === "Project member");
  assert.ok(sidecarRow && sidecarRow.dropped === 2, "both sidecar files recorded as skipped in fidelity report");
  console.log("PASS 11: P1/P2 WaffleTranslators.import skips Altium .OutJob and .Harness sidecars cleanly");
}

// ===========================================================================
// TEST 12 (P1): Rule-less Altium PcbDoc + PrjPcb (HierarchyMode=3) does not
//               materialize 33 default layout rules or export fabricated rules
// ===========================================================================
{
  const pcbBytes = buildPcbCfb({stack: STACK_2L, nets: ["GND"]});
  const prjBytes = enc("[Design]\r\nHierarchyMode=3\r\n[Document1]\r\nDocumentPath=Ruleless.PcbDoc\r\n");
  const imp1 = T.import([
    {name: "Ruleless.PrjPcb", bytes: prjBytes},
    {name: "Ruleless.PcbDoc", bytes: pcbBytes}
  ]);
  assert.equal(imp1.model.rules, undefined, "rule-less board with HierarchyMode=3 does not materialize project.rules");
  const exp1 = T.export("altium", imp1.model, {scope: "project", provenance: [imp1.provenance]});
  const pcb1Text = new TextDecoder("windows-1252").decode(exp1.files.find(f => /\.pcbdoc$/i.test(f.name)).bytes);
  const rules1 = (pcb1Text.match(/\|RECORD=Rule\|/g) || []).length;
  assert.equal(rules1, 0, "export #1 emits 0 Rules6 records");
  const imp2 = T.import(exp1.files.map(f => ({name: f.name, bytes: f.bytes})));
  assert.equal(imp2.model.rules, undefined, "re-imported rule-less project keeps project.rules undefined");
  const exp2 = T.export("altium", imp2.model, {scope: "project", provenance: [imp2.provenance]});
  const pcb2Text = new TextDecoder("windows-1252").decode(exp2.files.find(f => /\.pcbdoc$/i.test(f.name)).bytes);
  const rules2 = (pcb2Text.match(/\|RECORD=Rule\|/g) || []).length;
  assert.equal(rules2, 0, "export #2 still emits 0 fabricated Rules6 records");
  console.log("PASS 12: P1 rule-less Altium board + PrjPcb (HierarchyMode=3) emits 0 fabricated rules");
}

// ===========================================================================
// TEST 13 (P2): >64 MB cumulative STEP sidecars compress & attach cleanly,
//               and >32 MB single file reports explicit size-limit reason
// ===========================================================================
{
  const makeBigStep = (tag, targetBytes) => {
    const head = "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('" + tag + "'),'2;1');\nFILE_NAME('" + tag + ".step','2026-01-01',(''),(''),'','','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN'));\nENDSEC;\nDATA;\n";
    const row = "#1=CARTESIAN_POINT('" + tag + "',(0.000000,0.000000,0.000000));\n";
    const tail = "ENDSEC;\nEND-ISO-10303-21;\n";
    const repeat = Math.ceil((targetBytes - head.length - tail.length) / row.length);
    return enc(head + row.repeat(repeat) + tail);
  };
  const bodyAscii = (idx, file) => "|RECORD=ComponentBody|LAYER=MECHANICAL13|V7_LAYER=MECHANICAL13|BODYPROJECTION=0|OVERALLHEIGHT=50mil|STANDOFFHEIGHT=0mil|MODEL.MODELTYPE=1|MODEL.FILENAME=" + file + "|MODELID=M" + idx + "|MODEL.2D.X=100mil|MODEL.2D.Y=100mil|KIND0=0|VX0=0mil|VY0=0mil|KIND1=0|VX1=100mil|VY1=0mil|KIND2=0|VX2=100mil|VY2=100mil|KIND3=0|VX3=0mil|VY3=100mil";
  const asciiPcb = [
    "PCB 6.0",
    "|RECORD=Board|KIND=Protel_Advanced_PCB|VERSION=5.00|VX0=0mil|VY0=0mil|VX1=2000mil|VY1=0mil|VX2=2000mil|VY2=1000mil|VX3=0mil|VY3=1000mil|VX4=0mil|VY4=0mil",
    bodyAscii(1, "m1.step"),
    bodyAscii(2, "m2.step"),
    bodyAscii(3, "m3.step"),
    bodyAscii(4, "huge.step"),
    ""
  ].join("\r\n");

  const s1 = makeBigStep("M1", 23 * 1048576);
  const s2 = makeBigStep("M2", 23 * 1048576);
  const s3 = makeBigStep("M3", 23 * 1048576); // cumulative 69 MB > 64 MB!
  const huge = new Uint8Array(32 * 1048576 + 16);
  huge.set(enc(MINIMAL_STEP), 0);

  const imp = T.import([
    {name: "BigModels.PcbDoc", bytes: enc(asciiPcb)},
    {name: "m1.step", bytes: s1},
    {name: "m2.step", bytes: s2},
    {name: "m3.step", bytes: s3},
    {name: "huge.step", bytes: huge}
  ], {translator: "altium"});
  const board = imp.model.documents[0];
  const modelsByFile = new Map((board.bodyModels || []).map(m => [m.file, m]));
  for (const fn of ["m1.step", "m2.step", "m3.step"]) {
    const m = modelsByFile.get(fn);
    assert.ok(m && typeof m.zlib === "string" && m.zlib.length > 0, fn + " attached via compressed zlib payload");
  }
  assert.equal(WaffleZip.stepBytes(modelsByFile.get("m3.step")).byteLength, s3.byteLength, "m3.step inflates back to exact byte length");
  const stepRow = imp.report.kinds.find(k => k.kind === "STEP model");
  assert.equal(stepRow.kept, 3, "all three 23 MB STEP sidecars (69 MB total) kept");
  assert.equal(stepRow.dropped, 1, "over-32 MB single STEP file dropped");
  assert.ok(stepRow.references.some(r => r.source.file === "huge.step" && /32 MB/i.test(r.reason || "")), "oversized STEP reports explicit size-limit diagnostic");
  console.log("PASS 13: P2 >64 MB cumulative STEP sidecars attach via zlib & >32 MB reports explicit size-limit reason");
}

// ===========================================================================
// TEST 14 (P1): KiCad export with companion *.3dshapes/*.step re-imports cleanly
//               through WaffleTranslators.import() and attaches STEP payload
// ===========================================================================
{
  const proj = A.project("KiCadStepRT");
  const fpDef = {
    id: A.id(), name: "R_0603", value: "10k", prefix: "R",
    footprint: {
      name: "R_0603",
      pads: [
        {id: A.id(), number: "1", x: -0.8, y: 0, w: 0.8, h: 0.9, shape: "rect", layer: "Top", drill: 0},
        {id: A.id(), number: "2", x: 0.8, y: 0, w: 0.8, h: 0.9, shape: "rect", layer: "Top", drill: 0}
      ],
      shapes: [],
      model3d: {file: "R_0603.step", stepText: MINIMAL_STEP, offset: [0, 0, 0], rotation: [0, 0, 0]}
    }
  };
  proj.library.push(fpDef);
  const pcb = A.sheet("pcb", "Main");
  pcb.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  pcb.items.push({
    id: A.id(), kind: "part", def: fpDef.id, ref: "R1", value: "10k",
    x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "VCC", "2": "GND"}
  });
  proj.documents = [pcb];

  const exp = T.export("kicad", proj, {scope: "project"});
  assert.ok(exp.files.some(f => /\.step$/i.test(f.name)), "KiCad project export emitted companion .step file");
  const reimp = T.import(exp.files.map(f => ({name: f.name, bytes: f.bytes ?? enc(f.text)})));
  const rDoc = reimp.model.documents.find(d => d.kind === "pcb");
  assert.ok(rDoc, "KiCad project with companion .step imported cleanly");
  const rDef = reimp.model.library.find(d => d.footprint?.model3d);
  assert.ok(rDef && typeof rDef.footprint.model3d.stepText === "string" && rDef.footprint.model3d.stepText.includes("ISO-10303-21"), "companion STEP payload linked to KiCad footprint model3d");
  const stepFidelity = reimp.report.kinds.find(k => k.kind === "STEP model");
  assert.ok(stepFidelity && stepFidelity.kept === 1 && !stepFidelity.dropped, "companion STEP reported as kept");
  console.log("PASS 14: P1 WaffleTranslators.import accepts KiCad project + companion .step & links model3d");
}

// ===========================================================================
// TEST 15 (P1): frame-conversion.js handles hidden dual-rail power pins without
//               crashing or stamping floating netlabels on part origins
// ===========================================================================
{
  // Case A: Single dual-rail IC with hidden VCC + hidden GND inside a frame
  const projA = A.project("FrameHiddenDual");
  const dualDef = {
    id: A.id(), name: "GATE2", value: "74HC00", prefix: "U",
    symbol: {
      shapes: [{kind: "path", points: [[-5, -5], [5, -5], [5, 5], [-5, 5], [-5, -5]]}],
      pins: [
        {number: "1", name: "A", x: -7.62, y: 0, angle: 0, electrical: 0},
        {number: "7", name: "GND", x: 0, y: 7.62, angle: 90, electrical: 7, hidden: true},
        {number: "14", name: "VCC", x: 0, y: -7.62, angle: 270, electrical: 7, hidden: true}
      ]
    }
  };
  projA.library.push(dualDef);
  const schA = A.sheet("schematic", "Top");
  const frameA = {id: A.id(), kind: "textframe", role: "frame", text: "SubBlock", x: 20, y: 20, w: 60, h: 40};
  const u1A = {id: A.id(), kind: "part", def: dualDef.id, ref: "U1", value: "74HC00", x: 50, y: 40, angle: 0};
  schA.items.push(frameA, u1A);
  projA.documents = [schA];
  const planA = WaffleFrameConversion.plan(projA, schA.id, frameA.id);
  assert.ok(planA && planA.child && planA.parent, "dual-rail hidden power IC inside frame converts cleanly");

  // Case B: Two ICs with hidden VCC (one inside, one outside frame) + unrelated wire crossing part origin
  const projB = A.project("FrameHiddenOriginWire");
  const singleDef = {
    id: A.id(), name: "BUF1", value: "BUF", prefix: "U",
    symbol: {
      shapes: [{kind: "path", points: [[-5, -5], [5, -5], [5, 5], [-5, 5], [-5, -5]]}],
      pins: [
        {number: "1", name: "IN", x: -7.62, y: 0, angle: 0, electrical: 0},
        {number: "2", name: "VCC", x: 0, y: -7.62, angle: 270, electrical: 7, hidden: true}
      ]
    }
  };
  projB.library.push(singleDef);
  const schB = A.sheet("schematic", "Top");
  const frameB = {id: A.id(), kind: "textframe", role: "frame", text: "SubBlock", x: 20, y: 20, w: 60, h: 40};
  const uIn = {id: A.id(), kind: "part", def: singleDef.id, ref: "U1", value: "BUF", x: 50, y: 40, angle: 0};
  const uOut = {id: A.id(), kind: "part", def: singleDef.id, ref: "U2", value: "BUF", x: 120, y: 40, angle: 0};
  // Unrelated signal wire passing directly through uOut's origin [120, 40]
  const sigWire = {id: A.id(), kind: "wire", points: [[110, 40], [130, 40]]};
  const sigLabel = {id: A.id(), kind: "netlabel", x: 110, y: 40, text: "SIG_X"};
  schB.items.push(frameB, uIn, uOut, sigWire, sigLabel);
  projB.documents = [schB];
  const planB = WaffleFrameConversion.plan(projB, schB.id, frameB.id);
  assert.ok(planB && planB.child && planB.parent, "hidden VCC parts with wire through origin convert without short");
  assert.ok(!planB.child.items.some(i => i.kind === "netlabel" && close(i.x, 50) && close(i.y, 40)), "no floating VCC netlabel stamped at child part origin");
  assert.ok(!planB.parent.items.some(i => i.kind === "netlabel" && close(i.x, 120) && close(i.y, 40)), "no floating VCC netlabel stamped at parent part origin");
  console.log("PASS 15: P1 frame-conversion skips implicit hidden power sources (no dual-rail crash, no origin netlabels)");
}

// ===========================================================================
// TEST 16 (P3): board-shape-sources deterministic equal-area cutout ordering &
//               import-scrub pad.tent sanitization
// ===========================================================================
{
  // 16a: Two equal-area cutouts (3.2x1.0 horizontal vs 1.0x3.2 vertical) with 1e-12 perturbation
  const rectSegs = (x0, y0, x1, y1, id) => [
    {seg: {kind: "line", a: [x0, y0], b: [x1, y0]}, id},
    {seg: {kind: "line", a: [x1, y0], b: [x1, y1]}, id},
    {seg: {kind: "line", a: [x1, y1], b: [x0, y1]}, id},
    {seg: {kind: "line", a: [x0, y1], b: [x0, y0]}, id}
  ];
  const outer = rectSegs(0, 0, 40, 40, "outer");
  const slotA = rectSegs(5, 10, 8.2, 11.0, "slotA");
  const slotB = rectSegs(20, 10, 21.0, 13.2 + 1e-12, "slotB");
  const slotB2 = rectSegs(20, 10, 21.0, 13.2 - 1e-12, "slotB");
  const r1 = WaffleBoardShapeSources.chain([...outer, ...slotA, ...slotB]);
  const r2 = WaffleBoardShapeSources.chain([...outer, ...slotB2, ...slotA]);
  const minXOf = loop => Math.min(...loop.contour.map(s => Math.min(s.a[0], s.b[0])));
  assert.deepEqual(r1.loops.slice(1).map(minXOf), [5, 20], "first order sorts equal-area cutouts by minX");
  assert.deepEqual(r2.loops.slice(1).map(minXOf), [5, 20], "perturbed reverse order sorts equal-area cutouts identically");

  // 16b: import-scrub sanitizes malformed pad.tent on standalone & footprint pads
  const badProj = A.project("TentScrub");
  const badDef = {
    id: A.id(), name: "PAD_BAD_TENT", value: "P", prefix: "P",
    footprint: {
      name: "PAD_BAD_TENT",
      pads: [
        {id: A.id(), number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top", drill: 0, tent: {top: "yes", bottom: true}},
        {id: A.id(), number: "2", x: 2, y: 0, w: 1, h: 1, shape: "rect", layer: "Top", drill: 0, tent: "bad"}
      ],
      shapes: []
    }
  };
  badProj.library.push(badDef);
  const badPcb = A.sheet("pcb", "Board");
  badPcb.items.push(
    {id: A.id(), kind: "pad", x: 5, y: 5, w: 1, h: 1, shape: "rect", layer: "Top", drill: 0, tent: {top: 123, bottom: "nope"}},
    {id: A.id(), kind: "pad", x: 8, y: 5, w: 1, h: 1, shape: "rect", layer: "Top", drill: 0, tent: ["invalid"]}
  );
  badProj.documents = [badPcb];
  WaffleImportScrub.scrub(badProj);
  assert.equal(badDef.footprint.pads[0].tent.top, undefined);
  assert.equal(badDef.footprint.pads[0].tent.bottom, true);
  assert.equal(badDef.footprint.pads[1].tent, undefined);
  assert.equal(badPcb.items[0].tent.top, undefined);
  assert.equal(badPcb.items[0].tent.bottom, undefined);
  assert.equal(badPcb.items[1].tent, undefined);
  A.validate(badProj);
  console.log("PASS 16: P3 deterministic equal-area cutout ordering & import-scrub pad.tent sanitization");
}

console.log("ALL ALTIUM PATCH & TRANSLATOR PASS 2 REGRESSION TESTS PASSED.");
