"use strict";

const assert = require("node:assert/strict");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
const {appFile} = require("../support/app-source-paths.cjs");

for (const mod of [
  "uuid-v7", "model", "parts", "board-shape", "source-file", "altium-ids",
  "altium-records", "altium-rules", "altium-rule-conversion", "rules",
  "sch-objects", "sch-harness", "sch-import", "pcb-pours", "pcb-import",
  "pcb-edit", "stackup", "board-edit", "polygon-pour", "sch-patch",
  "pcb-patch", "source-copy", "io", "import-scrub", "import-link",
  "import-rules", "import-formats", "library-import-altium",
  "altium-export", "format-2-units", "format-2-values", "format-2-codec",
  "format-2-model", "translator-provenance", "translator-precision",
  "translator-table", "translator-registry", "translator-adapters",
  "translator-exports", "translators", "hierarchy", "signals",
  "pcb-appearance", "stroke-font", "pcb-text", "wire-edit", "sexpr", "kicad-records", "import-kicad"
]) require(appFile(mod));

const A = Waffle;
const R = WaffleAltiumRecords;
const T = WaffleTranslators;
const clone = structuredClone;
const close = (a, b, tol = 2e-5) => Math.abs(a - b) <= tol;

// ---------------------------------------------------------------------------
// Synthetic binary Altium CFB builders (100% clean synthetic data)
// ---------------------------------------------------------------------------
const putCfb = (cfb, p, bytes) => CFB.utils.cfb_add(cfb, p, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
const u32 = n => R.u32Bytes(n);
const propRec = fields => R.textBlock(R.pcbRecord(fields));

function buildBoard6(stackSpec) {
  // stackSpec: array of {id, name, copThick?, dielHeight?} ordered Top (1) .. Bottom (32)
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
    if (cur.id >= 39 && cur.planeNet) fields.push(["PLANE" + (cur.id - 38) + "NETNAME", cur.planeNet]);
    if (cur.id >= 39 && cur.pullback) fields.push(["PLANE" + (cur.id - 38) + "PULLBACK", cur.pullback]);
  }
  // Board outline 40x30 mm in Altium coordinates (Y up)
  const outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  outline.forEach(([x, y], k) => {
    fields.push(["KIND" + k, 0], ["VX" + k, R.mil(x)], ["VY" + k, R.mil(y)], ["CX" + k, "0mil"], ["CY" + k, "0mil"], ["SA" + k, 0], ["EA" + k, 0], ["R" + k, "0mil"]);
  });
  return propRec(fields);
}

function buildPcbCfb({stack, nets = [], tracks = [], arcs = [], vias = [], pads = [], components = [], polygons = [], regions = [], shapeRegions = [], texts = [], wideStrings = [], rules = [], extra = {}}) {
  const cfb = CFB.utils.cfb_new();
  const addSection = (name, records) => {
    if (!records.length) return;
    putCfb(cfb, "/" + name + "/Header", u32(records.length));
    putCfb(cfb, "/" + name + "/Data", R.concatBytes(records));
  };
  putCfb(cfb, "/Board6/Header", u32(1));
  putCfb(cfb, "/Board6/Data", buildBoard6(stack));
  addSection("Nets6", nets.map((n, i) => propRec([
    ["SELECTION", "FALSE"], ["LAYER", "TOP"], ["LOCKED", "FALSE"], ["NAME", n], ["UNIQUEID", R.uniqueId("SynNet/" + i + "/" + n)]
  ])));
  addSection("Tracks6", tracks);
  addSection("Arcs6", arcs);
  addSection("Vias6", vias);
  addSection("Pads6", pads);
  addSection("Components6", components);
  addSection("Polygons6", polygons);
  addSection("Regions6", regions);
  addSection("ShapeBasedRegions6", shapeRegions);
  addSection("Texts6", texts);
  addSection("WideStrings6", wideStrings);
  addSection("Rules6", rules);
  for (const [p, b] of Object.entries(extra)) putCfb(cfb, p, b);
  return new Uint8Array(CFB.write(cfb, {type: "buffer"}));
}

function makeRegionBytes(layerByte, rings, propsStr, {net = 0xffff, poly = 0xffff, owner = 0xffff, extended = false} = {}) {
  const header = new Uint8Array(22);
  const hv = new DataView(header.buffer);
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
  out[0] = 11; dv.setUint32(1, body.length, true); out.set(body, 5);
  return out;
}

function makeWideString(idx, text) {
  const size = (text.length + 1) * 2;
  const out = new Uint8Array(8 + (text ? size : 0)), dv = new DataView(out.buffer);
  dv.setUint32(0, idx, true); dv.setUint32(4, size, true);
  for (let i = 0; i < text.length; i++) dv.setUint16(8 + i * 2, text.charCodeAt(i), true);
  return out;
}

function writeCleanCfb(entries) {
  // Minimal MS-CFB v3 (512-byte sectors + 64-byte mini-stream) for clean synthetic SchDoc containers.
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
  dv.setUint32(44, 1, true); // 1 FAT sector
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

function makeSchCfb(mainRecords, additionalRecords = null) {
  const line = o => Object.entries(o).map(([k, v]) => k + "=" + v).join("|");
  const hdr = {HEADER: "Protel for Windows - Schematic Capture Binary File Version 5.0", Weight: mainRecords.length + 1};
  const sheet = {RECORD: 31, FONTIDCOUNT: 1, SIZE1: 10, FONTNAME1: "Arial"};
  const streams = [["FileHeader", R.concatBytes([hdr, sheet, ...mainRecords].map(o => R.textBlock(line(o))))]];
  if (additionalRecords) {
    const aHdr = {HEADER: "Protel for Windows - Schematic Capture Binary File Version 5.0", Weight: additionalRecords.length};
    streams.push(["Additional", R.concatBytes([aHdr, ...additionalRecords].map(o => R.textBlock(line(o))))]);
  }
  return writeCleanCfb(streams);
}

function makeCompSch(ref, xMil, yMil, ownerIdx, uidSeed) {
  // Returns [RECORD=1, RECORD=2 pin 1, RECORD=34 Designator, RECORD=41 Comment]
  return [
    {RECORD: 1, LIBREFERENCE: "RES", PARTCOUNT: 2, DISPLAYMODECOUNT: 1, INDEXINSHEET: ownerIdx, OWNERPARTID: -1, "LOCATION.X": xMil, "LOCATION.Y": yMil, CURRENTPARTID: 1, ORIENTATION: 0, UNIQUEID: uidSeed + "CMP"},
    {RECORD: 2, OWNERINDEX: ownerIdx, OWNERPARTID: 1, OWNERPARTDISPLAYMODE: 0, FORMALTYPE: 1, ELECTRICAL: 4, PINCONGLOMERATE: 24, PINLENGTH: 20, "LOCATION.X": xMil + 10, "LOCATION.Y": yMil, NAME: "1", DESIGNATOR: "1", UNIQUEID: uidSeed + "PIN"},
    {RECORD: 34, OWNERINDEX: ownerIdx, INDEXINSHEET: -1, OWNERPARTID: -1, "LOCATION.X": xMil, "LOCATION.Y": yMil + 20, FONTID: 1, TEXT: ref, NAME: "Designator", UNIQUEID: uidSeed + "DES"},
    {RECORD: 41, OWNERINDEX: ownerIdx, INDEXINSHEET: -1, OWNERPARTID: -1, "LOCATION.X": xMil, "LOCATION.Y": yMil - 20, FONTID: 1, TEXT: "10k", NAME: "Comment", UNIQUEID: uidSeed + "COM"}
  ];
}

// ============================================================================
// 1. P0: Interleaved internal planes layer mapping in pcb-patch.js
// ============================================================================
{
  const stack = [
    {id: 1, name: "Top Layer"},
    {id: 39, name: "Internal Plane 1", planeNet: "GND"},
    {id: 2, name: "Mid-Layer 1"},
    {id: 3, name: "Mid-Layer 2"},
    {id: 40, name: "Internal Plane 2", planeNet: "VCC"},
    {id: 32, name: "Bottom Layer"}
  ];
  const pcbBytes = buildPcbCfb({
    stack,
    nets: ["GND", "VCC", "SIG1"],
    tracks: [
      R.trackRecord([5, -5], [15, -5], 1, 0.2, {net: 2}),  // Top
      R.trackRecord([5, -10], [15, -10], 2, 0.2, {net: 2}) // Mid1 -> Waffle "Inner 2"
    ],
    pads: [
      R.padRecord({x: 20, y: -10, angle: 0, drill: 0}, {top: {w: 1.0, h: 1.0, shape: "rect"}}, 2, {net: 2}) // SMD pad on Mid1 ("Inner 2")
    ]
  });
  const imp = T.import([{name: "Interleaved.PcbDoc", bytes: pcbBytes}], {name: "Interleaved"});
  const doc = imp.model.documents[0];
  const innerTrack = doc.items.find(i => i.kind === "track" && i.layer === "Inner 2");
  const topTrack = doc.items.find(i => i.kind === "track" && i.layer === "Top");
  const innerPad = doc.items.find(i => i.kind === "pad" && i.layer === "Inner 2");
  assert.ok(innerTrack && topTrack && innerPad, "interleaved stack maps Mid1 to Inner 2");

  // Edit Inner 2 track width + move Top track to Inner 2 + resize Inner 2 pad
  const m1 = clone(imp.model);
  const d1 = m1.documents[0];
  d1.items.find(i => i.id === innerTrack.id).width = 0.35;
  d1.items.find(i => i.id === topTrack.id).layer = "Inner 2";
  d1.items.find(i => i.id === innerPad.id).w = 1.2;
  const out1 = T.export("altium-source-copy", m1, {
    scope: "document", documentId: d1.id, original: {name: "Interleaved.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  });
  const t6 = WaffleAltiumIO.streams(out1.files[0].bytes).get("tracks6/data");
  const dv = new DataView(t6.buffer, t6.byteOffset, t6.byteLength);
  // First track (moved from Top -> Inner 2) must be layer byte 2 (MID1) with V7 0x01000002
  assert.equal(t6[5], 2, "moved track writes MID1 byte 2, not MID2 byte 3");
  assert.equal(dv.getUint32(5 + 41, true), 0x01000002, "moved track writes MID1 V7 layer ID");
  const re1 = T.import([{name: "Interleaved.PcbDoc", bytes: out1.files[0].bytes}], {name: "Re1"});
  assert.equal(re1.model.documents[0].items.filter(i => i.kind === "track" && i.layer === "Inner 2").length, 2);

  // Move Top track to Inner 3 (Mid2 = byte 3, even though no existing track was on Mid2)
  const m2 = clone(imp.model);
  m2.documents[0].items.find(i => i.id === topTrack.id).layer = "Inner 3";
  const out2 = T.export("altium-source-copy", m2, {
    scope: "document", documentId: m2.documents[0].id, original: {name: "Interleaved.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  });
  const t6b = WaffleAltiumIO.streams(out2.files[0].bytes).get("tracks6/data");
  assert.equal(t6b[5], 3, "Inner 3 writes MID2 byte 3");
  assert.equal(new DataView(t6b.buffer, t6b.byteOffset).getUint32(5 + 41, true), 0x01000003);

  // Moving Top track onto an internal plane (Inner 1 = PLANE1) must be refused
  const mPlane = clone(imp.model);
  mPlane.documents[0].items.find(i => i.id === topTrack.id).layer = "Inner 1";
  assert.throws(() => T.export("altium-source-copy", mPlane, {
    scope: "document", documentId: mPlane.documents[0].id, original: {name: "Interleaved.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  }), /target copper layer has no source mapping/);

  // Moving SMD pad onto an internal plane (Inner 1 = PLANE1) must be refused
  const mPadPlane = clone(imp.model);
  mPadPlane.documents[0].items.find(i => i.id === innerPad.id).layer = "Inner 1";
  assert.throws(() => T.export("altium-source-copy", mPadPlane, {
    scope: "document", documentId: mPadPlane.documents[0].id, original: {name: "Interleaved.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  }), /Unsupported pad layer/);
  console.log("PASS 1: P0 interleaved internal-plane layer mapping in pcb-patch.js");
}

// ============================================================================
// 2. P0: Non-sequential MidLayer IDs (e.g. rigid-flex Mid3->Inner 1, Mid1->Inner 2, Mid2->Inner 3)
// ============================================================================
{
  const stack = [
    {id: 1, name: "Top"},
    {id: 4, name: "Mid 3"},
    {id: 2, name: "Mid 1"},
    {id: 3, name: "Mid 2"},
    {id: 32, name: "Bottom"}
  ];
  const pcbBytes = buildPcbCfb({
    stack,
    nets: ["SIG"],
    tracks: [
      R.trackRecord([5, -5], [15, -5], 1, 0.2, {net: 0}),  // Top
      R.trackRecord([5, -10], [15, -10], 4, 0.2, {net: 0}) // Mid3 -> Waffle "Inner 1"
    ]
  });
  const imp = T.import([{name: "NonSeq.PcbDoc", bytes: pcbBytes}], {name: "NonSeq"});
  const d = imp.model.documents[0];
  const inner1Track = d.items.find(i => i.kind === "track" && i.layer === "Inner 1");
  const topTrack = d.items.find(i => i.kind === "track" && i.layer === "Top");
  assert.ok(inner1Track && topTrack);

  // Move Inner 1 (Mid3) track by +0.5 mm and reassign Top track to Inner 3 (Mid2 = byte 3)
  const m = clone(imp.model);
  const trk1 = m.documents[0].items.find(i => i.id === inner1Track.id);
  trk1.points = trk1.points.map(([x, y]) => [x + 0.5, y]);
  m.documents[0].items.find(i => i.id === topTrack.id).layer = "Inner 3";
  const out = T.export("altium-source-copy", m, {
    scope: "document", documentId: m.documents[0].id, original: {name: "NonSeq.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  });
  const t6 = WaffleAltiumIO.streams(out.files[0].bytes).get("tracks6/data");
  assert.equal(t6[5], 3, "Top -> Inner 3 writes Mid2 (byte 3), not Mid3 (byte 4)");
  const rec0Len = 5 + new DataView(t6.buffer, t6.byteOffset).getUint32(1, true);
  assert.equal(t6[rec0Len + 5], 4, "Inner 1 track retains Mid3 (byte 4)");
  const re = T.import([{name: "NonSeq.PcbDoc", bytes: out.files[0].bytes}], {name: "NonSeqRe"});
  assert.deepEqual(re.model.documents[0].items.filter(i => i.kind === "track").map(i => i.layer).sort(), ["Inner 1", "Inner 3"]);
  console.log("PASS 2: P0 non-sequential Board6 MidLayer chain mapping in pcb-patch.js");
}

// ============================================================================
// 3. P1: Binary .SchDoc save-back with live parameter textframes (=CurrentDate, =Title)
// ============================================================================
{
  const schBytes = makeSchCfb([
    {RECORD: 4, "LOCATION.X": 100, "LOCATION.Y": 100, FONTID: 1, TEXT: "=CurrentDate", UNIQUEID: "LIVETXT1"},
    {RECORD: 28, "LOCATION.X": 100, "LOCATION.Y": 200, "CORNER.X": 250, "CORNER.Y": 240, FONTID: 1, TEXT: "=Title", SHOWBORDER: "T", UNIQUEID: "LIVETXT2"},
    {RECORD: 27, OWNERPARTID: -1, INDEXINSHEET: 3, LOCATIONCOUNT: 2, X1: 50, Y1: 50, X2: 150, Y2: 50, LINEWIDTH: 1, COLOR: 8388608, UNIQUEID: "WIRE0001"}
  ]);
  const imp = T.import([{name: "LiveParams.SchDoc", bytes: schBytes}], {name: "LiveParams"});
  const sch = imp.model.documents[0];
  assert.ok(sch.items.some(i => i.richText?.blocks?.[0]?.runs?.[0]?.binding?.docId === sch.id), "binding.docId rebound to UUIDv7");

  // Zero-edit save-back must return byte-identical bytes
  const noop = T.export("altium-source-copy", imp.model, {
    scope: "document", documentId: sch.id, original: {name: "LiveParams.SchDoc", bytes: schBytes}, provenance: [imp.provenance]
  });
  assert.deepEqual(Buffer.from(noop.files[0].bytes), Buffer.from(schBytes), "no-op save-back is byte-identical");

  // Editing an unrelated wire on the same sheet must succeed and reopen cleanly
  const edited = clone(imp.model);
  const w = edited.documents[0].items.find(i => i.kind === "wire");
  w.points = w.points.map(([x, y]) => [x, y + 2.54]);
  const moved = T.export("altium-source-copy", edited, {
    scope: "document", documentId: sch.id, original: {name: "LiveParams.SchDoc", bytes: schBytes}, provenance: [imp.provenance]
  });
  assert.ok(moved.files[0].bytes.length > 0);

  // Actually modifying richText must still be rejected
  const bad = clone(imp.model);
  const tf = bad.documents[0].items.find(i => i.richText);
  tf.richText.blocks[0].runs[0].expression = "project.Name";
  assert.throws(() => T.export("altium-source-copy", bad, {
    scope: "document", documentId: sch.id, original: {name: "LiveParams.SchDoc", bytes: schBytes}, provenance: [imp.provenance]
  }), /richText cannot be transferred/);
  console.log("PASS 3: P1 binary SchDoc save-back with live parameter textframes");
}

// ============================================================================
// 4. P1: Toggling locked on certified Altium polygon pour
// ============================================================================
{
  const stack = [{id: 1, name: "Top"}, {id: 32, name: "Bottom"}];
  const polyPts = [[5, -5], [25, -5], [25, -20], [5, -20]];
  const polyFields = [
    ["SELECTION", "FALSE"], ["LAYER", "TOP"], ["LOCKED", "TRUE"], ["POLYGONOUTLINE", "FALSE"],
    ["USERROUTED", "TRUE"], ["UNIONINDEX", 0], ["PRIMITIVELOCK", "TRUE"], ["POLYGONTYPE", "Polygon"],
    ["NET", 0], ["POURORDER", 0], ["POUROVER", 2], ["POUROVERSAMENETPOLYGONS", "FALSE"],
    ["REMOVEDEAD", "FALSE"], ["REMOVEISLANDSBYAREA", "FALSE"], ["HATCHSTYLE", "Solid"],
    ["NAME", "GND_POUR"], ["UNIQUEID", "POLY0001"]
  ];
  polyPts.forEach(([x, y], k) => {
    polyFields.push(["KIND" + k, 0], ["VX" + k, R.mil(x)], ["VY" + k, R.mil(-y)], ["CX" + k, "0mil"], ["CY" + k, "0mil"], ["SA" + k, 0], ["EA" + k, 0], ["R" + k, "0mil"]);
  });
  const regProps = "V7_LAYER=TOP|KIND=0|SUBPOLYINDEX=0|ISBOARDCUTOUT=FALSE\0";
  const pcbBytes = buildPcbCfb({
    stack,
    nets: ["GND"],
    polygons: [propRec(polyFields)],
    regions: [makeRegionBytes(1, [polyPts], regProps, {net: 0, poly: 0, extended: false})],
    shapeRegions: [makeRegionBytes(1, [polyPts], regProps, {net: 0, poly: 0, extended: true})]
  });
  const imp = T.import([{name: "PolyLock.PcbDoc", bytes: pcbBytes}], {name: "PolyLock"});
  const m = clone(imp.model), d = m.documents[0];
  const poly = d.items.find(i => i.kind === "polygon");
  assert.ok(poly && poly.copperBasis && poly.locked === true, "imported locked solid pour carries copperBasis");
  delete poly.locked;
  const out = T.export("altium-source-copy", m, {
    scope: "document", documentId: d.id, original: {name: "PolyLock.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  });
  const re = T.import([{name: "PolyLock.PcbDoc", bytes: out.files[0].bytes}], {name: "PolyLockRe"});
  assert.notEqual(re.model.documents[0].items.find(i => i.kind === "polygon").locked, true, "polygon unlock patched and reopened");
  console.log("PASS 4: P1 polygon lock toggle on certified Altium copper pour");
}

// ============================================================================
// 5. P1: Appending Waffle through-vias when source vias carry tent/maskExpansion
// ============================================================================
{
  const stack = [{id: 1, name: "Top"}, {id: 2, name: "Mid 1"}, {id: 32, name: "Bottom"}];
  const srcVia = R.viaRecord({
    diameter: 0.8, drill: 0.4, fromLayer: "Top", toLayer: "Bottom",
    tent: {top: true, bottom: true}, maskExpansion: 0.05
  }, [10, -10], {net: 0});
  const pcbBytes = buildPcbCfb({stack, nets: ["GND", "VCC"], vias: [srcVia]});
  const imp = T.import([{name: "Vias.PcbDoc", bytes: pcbBytes}], {name: "Vias"});

  // Standard Waffle via omitting layer, fromLayer, toLayer, tent, maskExpansion
  const m = clone(imp.model), d = m.documents[0];
  d.items.push({id: A.id(), kind: "via", x: 18, y: -12, diameter: 0.6, drill: 0.3, net: "VCC"});
  // Explicit through-span via with custom tent + maskExpansion
  d.items.push({id: A.id(), kind: "via", x: 22, y: -12, diameter: 0.7, drill: 0.35, layer: "Multi", fromLayer: "Top", toLayer: "Bottom", net: "GND", tent: {top: true, bottom: false}, maskExpansion: 0.1});
  const out = T.export("altium-source-copy", m, {
    scope: "document", documentId: d.id, original: {name: "Vias.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  });
  const re = T.import([{name: "Vias.PcbDoc", bytes: out.files[0].bytes}], {name: "ViasRe"});
  const vias = re.model.documents[0].items.filter(i => i.kind === "via");
  assert.equal(vias.length, 3);
  const v1 = vias.find(v => close(v.x, 18));
  assert.deepEqual(v1.tent, {top: false, bottom: false}, "omitted tent writes untented");
  assert.equal(v1.maskExpansion, undefined, "omitted maskExpansion writes rule-driven mode");
  const v2 = vias.find(v => close(v.x, 22));
  assert.deepEqual(v2.tent, {top: true, bottom: false}, "explicit tent round-trips");
  assert.ok(close(v2.maskExpansion, 0.1), "explicit maskExpansion round-trips");

  // Blind via without a matching source blind via must not emit garbled 'matches the new one's kind'
  const mBlind = clone(imp.model);
  mBlind.documents[0].items.push({id: A.id(), kind: "via", x: 25, y: -12, diameter: 0.6, drill: 0.3, fromLayer: "Top", toLayer: "Inner 1", net: "GND"});
  assert.throws(() => T.export("altium-source-copy", mBlind, {
    scope: "document", documentId: mBlind.documents[0].id, original: {name: "Vias.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  }), err => /No free source via matches the new one's layer and settings/.test(err.message) && !/matches the new one's kind/.test(err.message));
  console.log("PASS 5: P1 appending Waffle vias with tent/maskExpansion/span normalization & clean error");
}

// ============================================================================
// 6. P1: Appending CW (ccw: false) copper arc & blaming added item (not template)
// ============================================================================
{
  const stack = [{id: 1, name: "Top"}, {id: 32, name: "Bottom"}];
  const srcArc = R.arcRecord([10, -10], 3, 0, 90, 1, 0.25, {net: 0});
  const pcbBytes = buildPcbCfb({stack, nets: ["NET_A", "NET_B"], arcs: [srcArc]});
  const imp = T.import([{name: "Arcs.PcbDoc", bytes: pcbBytes}], {name: "Arcs"});

  // Append a CW arc on NET_B
  const cwArc = {kind: "arc", c: [20, -15], r: 2, start: 0, end: 90, ccw: false};
  const m = clone(imp.model), d = m.documents[0];
  d.items.push({id: A.id(), kind: "track", layer: "Top", width: 0.25, net: "NET_B", arc: cwArc, points: A.arcProjection(cwArc)});
  const out = T.export("altium-source-copy", m, {
    scope: "document", documentId: d.id, original: {name: "Arcs.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  });
  const re = T.import([{name: "Arcs.PcbDoc", bytes: out.files[0].bytes}], {name: "ArcsRe"});
  const added = re.model.documents[0].items.find(i => i.kind === "track" && i.net === "NET_B");
  assert.ok(added && added.arc?.ccw === true && close(added.arc.start, 90) && close(added.arc.end, 0), "CW arc normalized to equivalent CCW arc");

  // Invalid added arc on NET_B (unknown net) must blame MISSING_NET, never template NET_A
  const mBad = clone(imp.model);
  mBad.documents[0].items.push({id: A.id(), kind: "track", layer: "Top", width: 0.25, net: "MISSING_NET", arc: cwArc, points: A.arcProjection(cwArc)});
  assert.throws(() => T.export("altium-source-copy", mBad, {
    scope: "document", documentId: mBad.documents[0].id, original: {name: "Arcs.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  }), err => err.message.includes("MISSING_NET") && !err.message.includes("NET_A"));
  console.log("PASS 6: P1 CW arc normalization and added-item error attribution");
}

// ============================================================================
// 7. P1: revertBlockers isolation preserves provenance IDs, library bindings & precision
// ============================================================================
{
  const stack = [{id: 1, name: "Top"}, {id: 32, name: "Bottom"}];
  // Two components sharing PATTERN="R0603" + extra WideStrings6 entry (blocks part deletion)
  // + Dimensions6 referencing tracks6/data#0 (blocks deleting track #0) + free track #1 (valid move)
  const comp0 = propRec([["SELECTION", "FALSE"], ["LAYER", "TOP"], ["LOCKED", "FALSE"], ["X", R.mil(10)], ["Y", R.mil(10)], ["PATTERN", "R0603"], ["ROTATION", R.delphiFloat(0)], ["SOURCEDESIGNATOR", "R1"], ["SOURCECOMMENT", "10k"], ["UNIQUEID", "COMP0001"]]);
  const comp1 = propRec([["SELECTION", "FALSE"], ["LAYER", "TOP"], ["LOCKED", "FALSE"], ["X", R.mil(20)], ["Y", R.mil(10)], ["PATTERN", "R0603"], ["ROTATION", R.delphiFloat(0)], ["SOURCEDESIGNATOR", "R2"], ["SOURCECOMMENT", "10k"], ["UNIQUEID", "COMP0002"]]);
  const pad0 = R.padRecord({x: 10, y: -10, angle: 0, drill: 0}, {top: {w: 0.8, h: 0.8, shape: "rect"}}, 1, {owner: 0, net: 0});
  const pad1 = R.padRecord({x: 20, y: -10, angle: 0, drill: 0}, {top: {w: 0.9, h: 0.9, shape: "rect"}}, 1, {owner: 1, net: 0});
  const t0 = R.textRecord({x: 10, y: -8, size: 1, width: 0.15, text: "R1"}, 33, 0, "designator", {owner: 0});
  const t1 = R.textRecord({x: 20, y: -8, size: 1, width: 0.15, text: "R2"}, 33, 1, "designator", {owner: 1});
  const dimRaw = "|SELECTION=FALSE|LAYER=MECHANICAL1|REFERENCES_COUNT=1|REFERENCE0OBJECTID=4|REFERENCE0PRIM=0|\0";
  const dimRec = new Uint8Array(6 + dimRaw.length), ddv = new DataView(dimRec.buffer);
  ddv.setUint16(0, 1, true); ddv.setUint32(2, dimRaw.length, true);
  for (let i = 0; i < dimRaw.length; i++) dimRec[6 + i] = dimRaw.charCodeAt(i);

  const pcbBytes = buildPcbCfb({
    stack,
    nets: ["GND"],
    components: [comp0, comp1],
    pads: [pad0, pad1],
    texts: [t0, t1],
    wideStrings: [makeWideString(0, "R1"), makeWideString(1, "R2"), makeWideString(2, "EXTRA_REF")],
    tracks: [
      R.trackRecord([5, -20], [15, -20], 1, 0.2, {net: 0}), // referenced by Dimensions6 -> deletion blocked
      R.trackRecord([5, -25], [15, -25], 1, 0.2, {net: 0})  // valid track to move
    ],
    extra: {"/Dimensions6/Header": u32(1), "/Dimensions6/Data": dimRec}
  });
  const imp = T.import([{name: "Isolate.PcbDoc", bytes: pcbBytes}], {name: "Isolate"});

  // Combined: valid move on track #1 + blocked deletion of track #0 + blocked deletion of R2 (extra WideStrings6)
  const m = clone(imp.model), d = m.documents[0];
  const validTrk = d.items.find(i => i.kind === "track" && close(i.points[0][1], -25));
  const blockedTrk = d.items.find(i => i.kind === "track" && close(i.points[0][1], -20));
  const r2 = d.items.find(i => i.kind === "part" && i.ref === "R2");
  validTrk.points = validTrk.points.map(([x, y]) => [x, y - 1]);
  d.items = d.items.filter(i => i.id !== blockedTrk.id && i.id !== r2.id);

  const isolated = T.export("altium-source-copy", m, {
    scope: "document", documentId: d.id, original: {name: "Isolate.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance], isolate: true
  });
  assert.equal(isolated.details.isolated, true, "isolation succeeds without spurious provenance/library/owner-ID errors");
  assert.ok(isolated.details.skipped.length >= 2);
  const re = T.import([{name: "Isolate.PcbDoc", bytes: isolated.files[0].bytes}], {name: "IsolateRe"});
  assert.ok(re.model.documents[0].items.some(i => i.kind === "track" && close(i.points[0][1], -26)), "valid track move applied");
  assert.ok(re.model.documents[0].items.some(i => i.kind === "part" && i.ref === "R2"), "blocked part deletion reverted cleanly");
  console.log("PASS 7: P1 revertBlockers preserves retained IDs, library bindings & precision proofs");
}

// ============================================================================
// 8 & 9. P1: Internal power planes in source-copy & their fill on source_rules='use'
// ============================================================================
{
  const stack = [
    {id: 1, name: "Top"},
    {id: 39, name: "Internal Plane 1", planeNet: "GND", pullback: "10mil"},
    {id: 40, name: "Internal Plane 2", planeNet: "VCC", pullback: "10mil"},
    {id: 32, name: "Bottom"}
  ];
  const planePts = [[0, 0], [40, 0], [40, -30], [0, -30]];
  const planeFields = [
    ["SELECTION", "FALSE"], ["LAYER", "PLANE1"], ["LOCKED", "FALSE"], ["POLYGONOUTLINE", "FALSE"],
    ["POLYGONTYPE", "Split Plane"], ["NET", 0], ["NAME", "GND_PLANE"], ["UNIQUEID", "PLANE001"]
  ];
  planePts.forEach(([x, y], k) => {
    planeFields.push(["KIND" + k, 0], ["VX" + k, R.mil(x)], ["VY" + k, R.mil(-y)], ["CX" + k, "0mil"], ["CY" + k, "0mil"], ["SA" + k, 0], ["EA" + k, 0], ["R" + k, "0mil"]);
  });
  const comp0 = propRec([["SELECTION", "FALSE"], ["LAYER", "TOP"], ["LOCKED", "FALSE"], ["X", R.mil(10)], ["Y", R.mil(10)], ["PATTERN", "C0603"], ["ROTATION", R.delphiFloat(0)], ["SOURCEDESIGNATOR", "C1"], ["SOURCECOMMENT", "100n"], ["UNIQUEID", "COMPPL01"]]);
  const pad0 = R.padRecord({x: 10, y: -10, angle: 0, drill: 0.3}, {top: {w: 0.8, h: 0.8, shape: "round"}}, 74, {owner: 0, net: 0});
  const ruleLine = "|SELECTION=FALSE|LAYER=TOP|LOCKED=FALSE|ENABLED=TRUE|NAME=Clearance_1|RULEKIND=Clearance|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|NETSCOPE=DifferentNets|GAP=8mil|GENERICCLEARANCE=8mil|";
  const ruleRec = new Uint8Array(6 + ruleLine.length), rdv = new DataView(ruleRec.buffer);
  rdv.setUint16(0, 0, true); rdv.setUint32(2, ruleLine.length, true);
  for (let i = 0; i < ruleLine.length; i++) ruleRec[6 + i] = ruleLine.charCodeAt(i);
  const pcbBytes = buildPcbCfb({
    stack,
    nets: ["GND", "VCC"],
    components: [comp0],
    pads: [pad0],
    vias: [R.viaRecord({diameter: 0.7, drill: 0.3}, [20, -15], {net: 0})],
    polygons: [propRec(planeFields)],
    rules: [ruleRec]
  });

  // An Altium file holds no fill for a plane, and nothing pours after a headless import: with source_rules 'use' the
  // import fills it by the board's rules, or DRC and connectivity would find its net open.
  const imp = T.import([{name: "Planes.PcbDoc", bytes: pcbBytes}], {name: "Planes", source_rules: "use"});
  assert.equal(imp.provenance.sourceRules[0].applied, true);
  assert.equal(imp.provenance.sourceRules[0].repoured_regions, 1, "the import fills the plane");
  const doc = imp.model.documents[0];
  assert.deepEqual(doc.pcbDrawing.pours.map(r => [r.layer, r.net]), [["Inner 1", "GND"]]);

  // Finding #6: even if plane fill regions WERE synthesized in pcbDrawing.pours (without pourSignatures / source:'altium'),
  // binary save-back after moving a component must NOT fail with 'The pcbDrawing field changed'
  const legacy = WaffleTranslatorProvenance.toLegacy(imp.model, imp.provenance);
  const legDoc = legacy.documents[0];
  const defs = new Map(legacy.library.map(x => [x.id, x]));
  const planePoly = legDoc.items.find(i => i.kind === "polygon" && i.powerPlane);
  assert.ok(planePoly);
  WafflePolygonPour.apply(legDoc, defs, {project: legacy, only: [planePoly.id]});
  assert.ok(legDoc.pcbDrawing.pours.some(r => r.polygon === planePoly.id && r.source == null), "synthesized plane region present");
  // Simulate saved/reopened board where live pourSignatures were stripped
  delete legDoc.pcbDrawing.pourSignatures;
  delete legDoc.pcbDrawing.pourSignatureVersion;
  const c1 = legDoc.items.find(i => i.kind === "part" && i.ref === "C1");
  c1.x += 1;
  const saved = WaffleSourceCopy.prepare(legDoc, legacy.library, pcbBytes, {provenance: imp.provenance, project: legacy});
  assert.ok(saved.bytes.length > 0, "binary save-back succeeds with synthesized internal plane regions");
  console.log("PASS 8 & 9: P1 plane fill on source_rules='use' & internal plane pcbDrawing save-back");
}

// ============================================================================
// 10. P3: fromtos6 stream allowed for part moves & routing removals, guards deleted refs
// ============================================================================
{
  const stack = [{id: 1, name: "Top"}, {id: 32, name: "Bottom"}];
  const comp0 = propRec([["SELECTION", "FALSE"], ["LAYER", "TOP"], ["LOCKED", "FALSE"], ["X", R.mil(10)], ["Y", R.mil(10)], ["PATTERN", "R0603"], ["ROTATION", R.delphiFloat(0)], ["SOURCEDESIGNATOR", "U1"], ["SOURCECOMMENT", "IC"], ["UNIQUEID", "FTCOMP01"]]);
  const comp1 = propRec([["SELECTION", "FALSE"], ["LAYER", "TOP"], ["LOCKED", "FALSE"], ["X", R.mil(20)], ["Y", R.mil(10)], ["PATTERN", "R0603"], ["ROTATION", R.delphiFloat(0)], ["SOURCEDESIGNATOR", "U2"], ["SOURCECOMMENT", "IC"], ["UNIQUEID", "FTCOMP02"]]);
  const ftRec = propRec([["SELECTION", "FALSE"], ["LAYER", "TOP"], ["FROM", "U1-1"], ["TO", "U2-1"], ["NET", "SIG1"]]);
  const pcbBytes = buildPcbCfb({
    stack,
    nets: ["SIG1"],
    components: [comp0, comp1],
    pads: [
      R.padRecord({x: 10, y: -10, angle: 0, drill: 0}, {top: {w: 0.8, h: 0.8, shape: "rect"}}, 1, {owner: 0, net: 0}),
      R.padRecord({x: 20, y: -10, angle: 0, drill: 0}, {top: {w: 0.8, h: 0.8, shape: "rect"}}, 1, {owner: 1, net: 0})
    ],
    tracks: [R.trackRecord([5, -20], [15, -20], 1, 0.2, {net: 0})],
    extra: {"/FromTos6/Header": u32(1), "/FromTos6/Data": ftRec}
  });
  const imp = T.import([{name: "FromTos.PcbDoc", bytes: pcbBytes}], {name: "FromTos"});
  const m = clone(imp.model), d = m.documents[0];
  d.items.find(i => i.kind === "part" && i.ref === "U1").x += 1;
  d.items = d.items.filter(i => i.kind !== "track");
  const out = T.export("altium-source-copy", m, {
    scope: "document", documentId: d.id, original: {name: "FromTos.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  });
  assert.ok(out.files[0].bytes.length > 0, "move part & remove track succeed with FromTos6/Data");

  // Deleting U1 (referenced in FromTos6/Data) must be refused cleanly
  const mDel = clone(imp.model);
  mDel.documents[0].items = mDel.documents[0].items.filter(i => !(i.kind === "part" && i.ref === "U1"));
  assert.throws(() => T.export("altium-source-copy", mDel, {
    scope: "document", documentId: mDel.documents[0].id, original: {name: "FromTos.PcbDoc", bytes: pcbBytes}, provenance: [imp.provenance]
  }), /from-to pin pair references a deleted footprint/);
  console.log("PASS 10: P3 FromTos6 stream allowed for moves/routing and guarded on referenced deletion");
}

// ============================================================================
// 11. P3: SchDoc with Additional stream supports part move, part deletion & wire addition
// ============================================================================
{
  // FileHeader indices: 0=RECORD=31, 1..4=R1, 5..8=R2, 9..12=R3, 13=wire
  const main = [
    ...makeCompSch("R1", 100, 100, 1, "AAA01"),
    ...makeCompSch("R2", 200, 100, 5, "BBB02"),
    ...makeCompSch("R3", 300, 100, 9, "CCC03"),
    {RECORD: 27, OWNERPARTID: -1, INDEXINSHEET: 13, LOCATIONCOUNT: 2, X1: 50, Y1: 50, X2: 120, Y2: 50, LINEWIDTH: 1, COLOR: 8388608, UNIQUEID: "ADDWIREA"}
  ];
  // Additional stream: harness connector + harness entry (OWNERINDEXADDITIONALLIST=T) + blanket referencing R2 (OWNERINDEX=5)
  const additional = [
    {RECORD: 215, "LOCATION.X": 400, "LOCATION.Y": 200, XSIZE: 60, YSIZE: 60, PRIMARYCONNECTIONPOSITION: 30, UNIQUEID: "HARN0001"},
    {RECORD: 216, OWNERINDEX: 0, OWNERINDEXADDITIONALLIST: "T", SIDE: 0, DISTANCEFROMTOP: 2, NAME: "SIG", UNIQUEID: "HENT0001"},
    {RECORD: 225, OWNERINDEX: 5, LOCATIONCOUNT: 4, X1: 180, Y1: 80, X2: 220, Y2: 80, X3: 220, Y3: 120, X4: 180, Y4: 120, UNIQUEID: "BLNK0001"}
  ];
  const schBytes = makeSchCfb(main, additional);
  const imp = T.import([{name: "HarnessSheet.SchDoc", bytes: schBytes}], {name: "HarnessSheet"});
  const m = clone(imp.model), d = m.documents[0];
  // Move R1, delete R3 (unreferenced by Additional), and append a new wire
  d.items.find(i => i.kind === "part" && i.ref === "R1").x += 2.54;
  d.items = d.items.filter(i => !(i.kind === "part" && i.ref === "R3"));
  d.items.push({id: A.id(), kind: "wire", points: [[20, -20], [30, -20]]});

  const out = T.export("altium-source-copy", m, {
    scope: "document", documentId: d.id, original: {name: "HarnessSheet.SchDoc", bytes: schBytes}, provenance: [imp.provenance]
  });
  const re = T.import([{name: "HarnessSheet.SchDoc", bytes: out.files[0].bytes}], {name: "HarnessSheetRe"});
  const reDoc = re.model.documents[0];
  assert.ok(reDoc.items.some(i => i.kind === "harnessconnector"), "harness connector preserved");
  assert.ok(!reDoc.items.some(i => i.kind === "part" && i.ref === "R3"), "R3 deleted cleanly");
  assert.equal(reDoc.items.filter(i => i.kind === "wire").length, 2, "new wire appended cleanly");

  // Deleting R2 (which owns an Additional record at OWNERINDEX=5) must be refused
  const mDelOwned = clone(imp.model);
  mDelOwned.documents[0].items = mDelOwned.documents[0].items.filter(i => !(i.kind === "part" && i.ref === "R2"));
  assert.throws(() => T.export("altium-source-copy", mDelOwned, {
    scope: "document", documentId: mDelOwned.documents[0].id, original: {name: "HarnessSheet.SchDoc", bytes: schBytes}, provenance: [imp.provenance]
  }), /additional schematic record belongs to the deleted component/);
  console.log("PASS 11: P3 SchDoc with Additional stream supports part move, deletion & wire add");
}

// ============================================================================
// 12. P1: WaffleImportScrub.scrub() operator-precedence & hostile geometry hardening
// ============================================================================
{
  const def = {
    id: A.id(), name: "HostileDef", prefix: "U", value: "",
    symbol: {
      shapes: [
        {kind: "path", points: [[0, 0], [1, 0]], arc: {x: NaN, y: 0, r: NaN, start: 0, end: 90}},
        {kind: "path", points: [[0, 0], [1, 0]], arc: {kind: "bogus", r: NaN}},
        {kind: "path", points: [[1, 0], [0, 1]], arc: {x: 0, y: 0, r: 1, start: 0, end: 90}}
      ],
      pins: []
    },
    footprint: {
      name: "FP",
      shapes: [
        {kind: "path", layer: "Silk", points: [[0, 0], [1, 0]], arc: {kind: "arc", c: [NaN, 0], r: 1, start: 0, end: 90, ccw: true}},
        {kind: "path", layer: "Top", points: [[0, 0], [1, 0], [1, 1]], regionShape: {version: 1, contour: [{kind: "line", a: [NaN, 0], b: [1, 0]}], cutouts: []}},
        {kind: "path", layer: "Silk", points: [[0, 0], [2, 0]], width: 0.15}
      ],
      pads: [
        {number: "1", x: 0, y: 0, w: 1, h: 1, shape: "round", drill: 0.5, slotLength: NaN},
        {number: "2", x: 2, y: 0, w: 1, h: 1, shape: "roundrect", roundrectRadiusRatio: NaN},
        {number: "3", x: 4, y: 0, w: 1, h: 1, shape: "custom", poly: [[NaN, 0], [1, 0], [1, 1]]},
        {number: "4", x: 6, y: 0, w: 1, h: 1, shape: "round", padStack: {
          Top: {w: -1, h: 1, shape: "roundrect", roundrectRadiusRatio: 0.9},
          Mid: {w: 0, h: 0},
          Bottom: {w: 0, h: 1}
        }}
      ],
      model3d: {
        file: "part.step",
        offset: [Infinity, 0, 0],
        rotation: [0, NaN, 0],
        scale: [-1, 1, 1],
        more: [{file: "extra.step", offset: [NaN, 1, 2], rotation: [0, 0, Infinity], scale: [NaN, 1, 1]}]
      }
    }
  };
  const pcb = A.sheet("pcb", "HostileBoard");
  pcb.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  pcb.boardShape = {version: 1, contour: [{kind: "line", a: [NaN, 0], b: [20, 0]}], cutouts: []};
  pcb.items = [
    {id: A.id(), kind: "label", x: 1, y: 1, text: null, layer: "Silk", size: 1},
    {id: A.id(), kind: "netlabel", x: 2, y: 2, text: undefined},
    {id: A.id(), kind: "track", layer: "Top", width: 0.2, net: "GND", points: [[0, 0], [5, 0]], arc: {kind: "arc", c: [NaN, 0], r: NaN, start: 0, end: 90, ccw: true}},
    {id: A.id(), kind: "via", x: 5, y: 5, diameter: 0.8, drill: -0.5, net: "GND"},
    {id: A.id(), kind: "via", x: 6, y: 5, diameter: 0.8, drill: NaN, net: "GND"},
    {id: A.id(), kind: "via", x: 7, y: 5, diameter: 0.8, drill: 0.3, net: "GND", padStack: {Top: {diameter: -1}, Mid: {diameter: 0}}},
    {id: A.id(), kind: "pad", x: 8, y: 5, w: 1, h: 1, drill: 0.4, slotLength: 0.2, layer: "Multi"},
    {id: A.id(), kind: "pad", x: 9, y: 5, w: 1, h: 1, shape: "roundrect", roundrectRadiusRatio: 0.9, layer: "Top"},
    {id: A.id(), kind: "graphic", layer: "Top", points: [[0, 0], [2, 0], [2, 2]], regionShape: {version: 1, contour: [{kind: "line", a: [Infinity, 0], b: [2, 0]}], cutouts: []}},
    {id: A.id(), kind: "part", ref: "U1", value: "IC", def: def.id, x: 10, y: 10, angle: 0, layer: "Top"}
  ];
  const sch = A.sheet("schematic", "HostileSheet");
  sch.items = [
    {id: A.id(), kind: "label", x: 1, y: 1, text: null},
    {id: A.id(), kind: "port", x: 2, y: 2, text: 123},
    {id: A.id(), kind: "label", x: 3, y: 3, text: "OK"}
  ];
  const proj = A.project("Hostile", []);
  proj.library = [def];
  proj.documents = [sch, pcb];
  WaffleImportScrub.scrub(proj);

  assert.doesNotThrow(() => A.validate(proj), "scrubbed hostile project passes Waffle.validate()");
  assert.equal(sch.items.length, 1, "non-string label/port dropped on schematic");
  assert.equal(sch.items[0].text, "OK");
  assert.equal(pcb.boardShape, undefined, "corrupt boardShape dropped");
  const vias = pcb.items.filter(i => i.kind === "via");
  assert.deepEqual(vias.map(v => v.drill), [0.3], "negative and NaN drills dropped");
  assert.equal(vias[0].padStack.Top.diameter, 0.8, "negative via padStack diameter settled to parent");
  assert.equal(vias[0].padStack.Mid.diameter, 0, "valid unused-layer via padStack diameter:0 preserved");
  assert.equal(pcb.items.filter(i => i.kind === "pad").length, 0, "invalid slotLength and roundrectRadiusRatio board pads dropped");
  assert.equal(pcb.items.filter(i => i.kind === "track").length, 0, "corrupt arc track dropped");
  assert.equal(pcb.items.filter(i => i.kind === "graphic").length, 0, "corrupt regionShape dropped");
  const scrubbedDef = proj.library[0];
  assert.equal(scrubbedDef.symbol.shapes.length, 1, "NaN schematic arc and bogus non-arc object dropped while valid schematic arc kept");
  assert.equal(scrubbedDef.symbol.shapes[0].arc.r, 1);
  assert.equal(scrubbedDef.footprint.pads.length, 1, "only valid pad 4 remains in footprint");
  const ps4 = scrubbedDef.footprint.pads[0].padStack;
  assert.equal(ps4.Top.w, 1, "negative padStack w settled to parent");
  assert.equal(ps4.Top.h, 1, "negative padStack h paired with parent");
  assert.equal(ps4.Top.roundrectRadiusRatio, undefined, "bad padStack ratio settled");
  assert.equal(ps4.Mid.w, 0, "valid unused-layer padStack {w:0,h:0} preserved");
  assert.equal(ps4.Mid.h, 0);
  assert.equal(ps4.Bottom.w, 1, "half-zero padStack {w:0,h:1} settled to parent");
  assert.equal(ps4.Bottom.h, 1);
  assert.deepEqual(scrubbedDef.footprint.model3d.offset, [0, 0, 0], "Infinity offset defaulted");
  assert.deepEqual(scrubbedDef.footprint.model3d.rotation, [0, 0, 0], "NaN rotation defaulted");
  assert.deepEqual(scrubbedDef.footprint.model3d.scale, [-1, 1, 1], "a mirrored model keeps its scale for the KiCad export");
  assert.equal(scrubbedDef.footprint.model3d.more[0].scale, undefined, "NaN scale dropped");
  assert.deepEqual(scrubbedDef.footprint.model3d.more[0].offset, [0, 0, 0], "model3d.more Infinity/NaN defaulted");
  assert.doesNotThrow(() => WaffleFormat2Model.fromEditor({model: proj, provenance: {version: 1}}, {encodeModel: raw => raw}));
  console.log("PASS 12: P1 import-scrub operator precedence & hostile geometry/model3d hardening");
}

// ============================================================================
// 13. P2: import-link.js multi-unit schematic components (KiCad & Altium)
// ============================================================================
{
  // Case A: KiCad 2-unit symbol U1 + KiCad PCB U1 -> zero false ambiguity warnings
  const kp = A.project("KiCadMulti", []);
  const kSym = {
    id: A.id(), name: "DualOpAmp", prefix: "U", value: "LM358", footprintName: "SOIC-8",
    symbol: {parts: 2, shapes: [], pins: [{number: "1", x: 0, y: 0, part: 1}, {number: "2", x: 0, y: 2, part: 1}, {number: "3", x: 0, y: 0, part: 2}, {number: "4", x: 0, y: 2, part: 2}]}
  };
  const kFp = {
    id: A.id(), name: "SOIC-8", prefix: "U", value: "LM358",
    footprint: {name: "SOIC-8", shapes: [], pads: ["1", "2", "3", "4"].map((number, i) => ({number, x: i, y: 0, w: 0.6, h: 1.2}))}
  };
  kp.library = [kSym, kFp];
  const kSch = A.sheet("schematic", "Main"); kSch.sourceName = "Main.kicad_sch";
  const kLink = A.id();
  kSch.items = [
    {id: A.id(), kind: "part", def: kSym.id, ref: "U1", value: "LM358", unit: 1, link: kLink, x: 10, y: 10, angle: 0},
    {id: A.id(), kind: "part", def: kSym.id, ref: "U1", value: "LM358", unit: 2, link: kLink, x: 30, y: 10, angle: 0}
  ];
  const kPcb = A.sheet("pcb", "Main"); kPcb.sourceName = "Main.kicad_pcb";
  kPcb.items = [{id: A.id(), kind: "part", def: kFp.id, ref: "U1", value: "LM358", link: kLink, pinNets: {}, x: 10, y: 10, angle: 0}];
  kp.documents = [kSch, kPcb];
  const kr = WaffleImportLink.reconcile(kp, kp.documents);
  assert.equal(kr.notes.filter(n => /Ambiguous/.test(n)).length, 0, "KiCad multi-unit symbol emits zero ambiguity warnings");

  // Case B: Altium 2-unit symbol U1 + Altium PCB U1 (including Unit 1 omitting explicit `unit`)
  const ap = A.project("AltiumMulti", []);
  ap.library = [clone(kSym), clone(kFp)];
  const aSch = A.sheet("schematic", "Main"); aSch.sourceName = "Main.SchDoc";
  aSch.items = [
    {id: A.id(), kind: "part", def: ap.library[0].id, ref: "U1", value: "LM358", x: 10, y: 10, angle: 0},
    {id: A.id(), kind: "part", def: ap.library[0].id, ref: "U1", value: "LM358", unit: 2, x: 30, y: 10, angle: 0}
  ];
  const aPcb = A.sheet("pcb", "Main"); aPcb.sourceName = "Main.PcbDoc";
  aPcb.items = [{id: A.id(), kind: "part", def: ap.library[1].id, ref: "U1", value: "LM358", pinNets: {}, x: 10, y: 10, angle: 0}];
  ap.documents = [aSch, aPcb];
  const ar = WaffleImportLink.reconcile(ap, ap.documents);
  assert.equal(ar.linked, 1, "Altium multi-unit component with omitted Unit 1 linked as one logical component");
  assert.equal(ar.notes.filter(n => /Ambiguous/.test(n)).length, 0);
  assert.ok(aPcb.items[0].link && aSch.items[0].link === aPcb.items[0].link && aSch.items[1].link === aPcb.items[0].link);

  // Case C: Altium duplicate unit 1 of U1 -> still flagged as ambiguous
  const dup = A.project("AltiumDupUnit", []);
  dup.library = [clone(kSym), clone(kFp)];
  const dSch = A.sheet("schematic", "Main"); dSch.sourceName = "Main.SchDoc";
  dSch.items = [
    {id: A.id(), kind: "part", def: dup.library[0].id, ref: "U1", value: "LM358", unit: 1, x: 10, y: 10, angle: 0},
    {id: A.id(), kind: "part", def: dup.library[0].id, ref: "U1", value: "LM358", unit: 1, x: 30, y: 10, angle: 0}
  ];
  const dPcb = A.sheet("pcb", "Main"); dPcb.sourceName = "Main.PcbDoc";
  dPcb.items = [{id: A.id(), kind: "part", def: dup.library[1].id, ref: "U1", value: "LM358", pinNets: {}, x: 10, y: 10, angle: 0}];
  dup.documents = [dSch, dPcb];
  const dr = WaffleImportLink.reconcile(dup, dup.documents);
  assert.equal(dr.linked, 0);
  assert.match(dr.notes.join(" "), /Ambiguous designators .* U1/);

  // Case D: Real binary Altium multi-part .SchDoc + .PcbDoc via WaffleTranslators.import()
  // (sch-import.js creates distinct per-gate defs with schPaint.designatorUnit and per-gate UNIQUEIDs)
  const makeGate = (partId, pins, xMil, ownerIdx, uid) => [
    {RECORD: 1, LIBREFERENCE: "DUALOP", PARTCOUNT: 3, DISPLAYMODECOUNT: 1, INDEXINSHEET: ownerIdx, OWNERPARTID: -1, "LOCATION.X": xMil, "LOCATION.Y": 200, CURRENTPARTID: partId, ORIENTATION: 0, UNIQUEID: uid},
    ...pins.map((n, k) => ({
      RECORD: 2, OWNERINDEX: ownerIdx, OWNERPARTID: partId, OWNERPARTDISPLAYMODE: 0, FORMALTYPE: 1, ELECTRICAL: 4,
      PINCONGLOMERATE: 24, PINLENGTH: 20, "LOCATION.X": xMil + 10, "LOCATION.Y": 200 + k * 20, NAME: "P" + n, DESIGNATOR: n, UNIQUEID: uid.slice(0, 6) + "P" + n
    })),
    {RECORD: 34, OWNERINDEX: ownerIdx, INDEXINSHEET: -1, OWNERPARTID: -1, "LOCATION.X": xMil, "LOCATION.Y": 240, FONTID: 1, TEXT: "U1", NAME: "Designator", UNIQUEID: uid.slice(0, 6) + "DS"},
    {RECORD: 41, OWNERINDEX: ownerIdx, INDEXINSHEET: -1, OWNERPARTID: -1, "LOCATION.X": xMil, "LOCATION.Y": 160, FONTID: 1, TEXT: "LM358", NAME: "Comment", UNIQUEID: uid.slice(0, 6) + "CM"},
    {RECORD: 44, OWNERINDEX: ownerIdx, INDEXINSHEET: -1, OWNERPARTID: -1},
    {RECORD: 45, OWNERINDEX: ownerIdx + 2 + pins.length + 1, INDEXINSHEET: -1, OWNERPARTID: -1, MODELTYPE: "PCBLIB", MODELNAME: "SOIC-8", ISCURRENT: "T", UNIQUEID: uid.slice(0, 6) + "MD"}
  ];
  const gate1 = makeGate(1, ["1", "2"], 100, 1, "AAAAAAAA");
  const gate2 = makeGate(2, ["3", "4"], 300, 1 + gate1.length, "BBBBBBBB");
  const multiSchBytes = makeSchCfb([...gate1, ...gate2]);
  const makeMultiPcb = srcUid => buildPcbCfb({
    stack: [{id: 1, name: "Top Layer"}, {id: 32, name: "Bottom Layer"}],
    components: [propRec([
      ["SELECTION", "FALSE"], ["LAYER", "TOP"], ["LOCKED", "FALSE"],
      ["X", R.mil(10)], ["Y", R.mil(10)], ["ROTATION", "0"],
      ["PATTERN", "SOIC-8"], ["SOURCEDESIGNATOR", "U1"], ["SOURCEUNIQUEID", "\\" + srcUid], ["UNIQUEID", "PCBCMPAA"]
    ])],
    pads: ["1", "2", "3", "4"].map((number, k) => R.padRecord(
      {number, x: 10 + k * 1.27, y: -10, angle: 0, drill: 0},
      {top: {w: 0.6, h: 1.2, shape: "rect"}},
      1,
      {owner: 0}
    ))
  });
  const impMulti = T.import([
    {name: "Main.SchDoc", bytes: multiSchBytes},
    {name: "Main.PcbDoc", bytes: makeMultiPcb("AAAAAAAA")}
  ], {name: "RealAltiumMulti", source_rules: "keep"});
  const notesGood = (impMulti.model.importNotes || []).join(" ");
  assert.doesNotMatch(notesGood, /Ambiguous designators/, "real Altium multi-part SchDoc+PcbDoc has zero ambiguity warnings");
  assert.doesNotMatch(notesGood, /Different source component IDs/, "real Altium multi-part gate UNIQUEID match accepted");
  const mSchParts = impMulti.model.documents.find(d => d.kind === "schematic").items.filter(i => i.kind === "part" && i.ref === "U1");
  const mPcbPart = impMulti.model.documents.find(d => d.kind === "pcb").items.find(i => i.kind === "part" && i.ref === "U1");
  assert.equal(mSchParts.length, 2, "both Altium schematic gates imported");
  assert.ok(mPcbPart?.link && mSchParts.every(s => s.link === mPcbPart.link), "both Altium schematic gates and PCB footprint share one link");

  // Negative check: PCB SOURCEUNIQUEID matching neither gate still warns "Different source component IDs"
  const impBadUid = T.import([
    {name: "Main.SchDoc", bytes: multiSchBytes},
    {name: "Main.PcbDoc", bytes: makeMultiPcb("CCCCCCCC")}
  ], {name: "RealAltiumMultiMismatch", source_rules: "keep"});
  assert.match((impBadUid.model.importNotes || []).join(" "), /Different source component IDs.*U1/);

  // Case E: Altium multi-part gates without schPaint.designatorUnit (textPlacement < 2)
  const noDu = A.project("AltiumNoDesignatorUnit", []);
  const gDef1 = {id: A.id(), name: "DUALOP", prefix: "U", value: "LM358", footprintName: "SOIC-8", symbol: {shapes: [], pins: [{number: "1", x: 0, y: 0}, {number: "2", x: 0, y: 2}]}};
  const gDef2 = {id: A.id(), name: "DUALOP", prefix: "U", value: "LM358", footprintName: "SOIC-8", symbol: {shapes: [], pins: [{number: "3", x: 0, y: 0}, {number: "4", x: 0, y: 2}]}};
  const gDefOverlap = {id: A.id(), name: "DUALOP", prefix: "U", value: "LM358", footprintName: "SOIC-8", symbol: {shapes: [], pins: [{number: "2", x: 0, y: 0}, {number: "3", x: 0, y: 2}]}};
  noDu.library = [gDef1, gDef2, clone(kFp)];
  const ndSch = A.sheet("schematic", "Main"); ndSch.sourceName = "Main.SchDoc";
  ndSch.items = [
    {id: A.id(), kind: "part", def: gDef1.id, ref: "U1", value: "LM358", x: 10, y: 10, angle: 0},
    {id: A.id(), kind: "part", def: gDef2.id, ref: "U1", value: "LM358", x: 30, y: 10, angle: 0}
  ];
  const ndPcb = A.sheet("pcb", "Main"); ndPcb.sourceName = "Main.PcbDoc";
  ndPcb.items = [{id: A.id(), kind: "part", def: noDu.library[2].id, ref: "U1", value: "LM358", pinNets: {}, x: 10, y: 10, angle: 0}];
  noDu.documents = [ndSch, ndPcb];
  const ndr = WaffleImportLink.reconcile(noDu, noDu.documents);
  assert.equal(ndr.linked, 1, "Altium multi-part gates without designatorUnit link when pins are disjoint");
  assert.equal(ndr.notes.filter(n => /Ambiguous/.test(n)).length, 0);

  const overlap = A.project("AltiumOverlapPins", []);
  overlap.library = [clone(gDef1), gDefOverlap, clone(kFp)];
  const ovSch = A.sheet("schematic", "Main"); ovSch.sourceName = "Main.SchDoc";
  ovSch.items = [
    {id: A.id(), kind: "part", def: overlap.library[0].id, ref: "U1", value: "LM358", x: 10, y: 10, angle: 0},
    {id: A.id(), kind: "part", def: overlap.library[1].id, ref: "U1", value: "LM358", x: 30, y: 10, angle: 0}
  ];
  const ovPcb = A.sheet("pcb", "Main"); ovPcb.sourceName = "Main.PcbDoc";
  ovPcb.items = [{id: A.id(), kind: "part", def: overlap.library[2].id, ref: "U1", value: "LM358", pinNets: {}, x: 10, y: 10, angle: 0}];
  overlap.documents = [ovSch, ovPcb];
  const ovr = WaffleImportLink.reconcile(overlap, overlap.documents);
  assert.equal(ovr.linked, 0);
  assert.match(ovr.notes.join(" "), /Ambiguous designators .* U1/);
  console.log("PASS 13: P2 import-link multi-unit component grouping & Altium scoping");
}

// ============================================================================
// 14. P2: Altium ASCII project export surfaces per-board offset & shift diagnostic
// ============================================================================
{
  const p = A.project("ShiftedBoard", []);
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.name = "MainBoard";
  pcb.outline = [[10, 10], [30, 10], [30, 30], [10, 30]];
  const strayArc = {kind: "arc", c: [-500, -500], r: 2, start: 0, end: 90, ccw: true};
  pcb.items = [
    {id: A.id(), kind: "graphic", layer: "Silk", width: 0.15, arc: strayArc, points: A.arcProjection(strayArc)}
  ];
  const out = T.export("altium", p, {scope: "project"});
  assert.ok(Array.isArray(out.details.offset) && out.details.offset[0] > 500, "project export exposes board offset");
  const pcbOut = out.details.outputs.find(o => o.kind === "pcb");
  assert.ok(pcbOut && Array.isArray(pcbOut.offset) && pcbOut.offset[0] > 500, "per-document output entry includes offset");
  assert.equal(out.details.diagnostics.filter(m => /MainBoard:.*shifted/i.test(m)).length, 1, "shift diagnostic emitted once for coordinate jump");

  // Deduplication check: if altium-export already emitted a shift diagnostic with different wording, do not duplicate it
  const origAltiumExport = globalThis.WaffleAltiumExport;
  try {
    globalThis.WaffleAltiumExport = {
      ...origAltiumExport,
      exportProject(proj, obs) {
        const r = origAltiumExport.exportProject(proj, obs);
        r.diagnostics = [...(r.diagnostics || []).filter(m => !/MainBoard:.*shifted/i.test(m)), "MainBoard: Coordinates were shifted into Altium's workspace."];
        return r;
      }
    };
    const outDedup = T.export("altium", p, {scope: "project"});
    assert.equal(outDedup.details.diagnostics.filter(m => /MainBoard:.*shifted/i.test(m)).length, 1, "existing exporter shift diagnostic is not duplicated");
  } finally {
    globalThis.WaffleAltiumExport = origAltiumExport;
  }
  console.log("PASS 14: P2 Altium ASCII project export surfaces offset and shift diagnostic");
}

// "Compare with original" (project-archive-ui.js) reads the source as the design was read: what a later version reads
// otherwise is no change of the design.
{
  const fs = require("node:fs"), dir = require("node:path").join(__dirname, "../fixtures/altium/reads-0.8.10") + "/", stored = JSON.parse(fs.readFileSync(dir + "imports.json", "utf8"));
  const looks = doc => clone(JSON.parse(JSON.stringify([doc.stackup, doc.netColors, doc.items.map(i => [i.kind, i.schPaint?.ink, i.maskExpansion?.toFixed(4)])])));
  for (const name of ["Board.PcbDoc", "Sheet.SchDoc"]) {
    const was = stored[name].documents[0], read = readings => looks(T.import([{name, bytes: new Uint8Array(fs.readFileSync(dir + name))}], {translator: "altium", readings}).model.documents[0]);
    assert.deepEqual(read({[was.sourceSha256]: R.readOptions(was)}), looks(was), name + " is compared as it was read");
    assert.notDeepEqual(read(), looks(was));
  }
  // An ASCII file has no record of its own of how it was read, and one that is chosen with files of another format is read so too.
  const ascii = {"Signals.PcbDoc": ["|RECORD=Board|KIND=Protel_Advanced_PCB|VERSION=5.01", "|RECORD=Component|ID=0|LAYER=TOP|X=100mil|Y=100mil|PATTERN=CHIP|SOURCEDESIGNATOR=R1|NAMEON=FALSE",
    "|RECORD=Pad|COMPONENT=0|LAYER=TOP|NAME=1|X=100mil|Y=100mil|XSIZE=40mil|YSIZE=40mil|SHAPE=RECTANGLE", "|RECORD=Text|COMPONENT=0|LAYER=TOPOVERLAY|X=100mil|Y=150mil|HEIGHT=40mil|WIDTH=6mil|TEXT=R1|DESIGNATOR=TRUE"],
  "Signals.SchDoc": ["|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=3", "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial", "|RECORD=1|LIBREFERENCE=R|PARTCOUNT=2|CURRENTPARTID=1|UNIQUEID=ABCDEFGH|LOCATION.X=100|LOCATION.Y=100",
    "|RECORD=41|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=100|LOCATION.Y=90|NAME=Maker|TEXT=M|FONTID=1|COLOR=255"]};
  const kicad = {name: "Other.kicad_sch", bytes: new TextEncoder().encode('(kicad_sch (version 20231120) (generator "eeschema") (paper "A4") (lib_symbols))')};
  for (const [name, rows] of Object.entries(ascii)) for (const more of [[], [kicad]]) {
    const files = [{name, bytes: new TextEncoder().encode(rows.join("\r\n"))}, ...more], {model, provenance} = T.import(files, {}), doc = model.documents.find(d => d.name === "Signals");
    const again = detail => T.import(files, {identityBindings: provenance.identityBindings, readings: {[provenance.files[0].sha256]: {...R.readOptions(doc), ...detail}}}).model;
    const items = m => clone(m.documents.find(d => d.name === "Signals").items);
    assert.deepEqual(items(again()), items(model), name + " of " + files.length + " is compared as it was read");
    assert.equal(again({detail: false}).documents.find(d => d.name === "Signals").sourceDetailVersion, undefined, "the reading reaches each file of a mixed import");
    assert.ok(WafflePCB.polygon({POLYGONTYPE: "Split Plane", LAYER: "PLANE1", VX0: 0, VY0: 0, VX1: "9mil", VY1: 0, VX2: 0, VY2: "9mil"}, {planes: {PLANE1: "Inner 1"}}), "an earlier reading ends with its file");
  }
  // Part.json is what Waffle 0.8.10 kept of an import: the exact values too, by the shape of each footprint drawing.
  const M = globalThis.WaffleFormat2Model, {model, provenance} = JSON.parse(fs.readFileSync(dir + "Part.json", "utf8")), bytes = new Uint8Array(fs.readFileSync(dir + "Part.PcbDoc"));
  provenance.files[0].bytes = bytes; assert.ok(model.library[0].footprint.shapes[0].regionShape.sig && provenance.exactValues);
  const saved = M.fromEditor(clone(model), {manifestPath: "A.waffle"}), native = M.projectOfFiles(new Map(saved.files.map(f => [f.path, WaffleFormat2.serialize(f.file)])), "A.waffle");
  for (const from of [model, native]) for (const width of [null, .3]) {
    const p = clone(from); if (width) p.documents[0].items.find(i => i.kind === "track").width = width;
    const all = globalThis.WaffleTranslatorProvenance.toLegacy(p, [provenance]), copy = WaffleSourceCopy.prepare(all.documents[0], all.library, bytes, {project: all, provenance: [provenance]}).bytes;
    if (width) assert.equal(WaffleAltiumIO.read("Part.PcbDoc", copy).documents[0].items.find(i => i.kind === "track").width.toFixed(3), "0.300"); else assert.deepEqual(Buffer.from(copy), Buffer.from(bytes));
  }
  console.log("PASS 15: an original is compared as its design was read");
}

console.log("ALL ALTIUM PATCH & TRANSLATOR SYSTEMIC TESTS PASSED.");
