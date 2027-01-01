"use strict";
// Pass 2 systemic regression suite for Altium import/export/library/stackup codecs.
// 100% synthetic designs; runs in both Node and JavaScriptCore.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const mem = new Map();
globalThis.localStorage ??= {
  getItem: k => mem.has(k) ? mem.get(k) : null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: k => mem.delete(k)
};
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "parts", "spatial", "hierarchy", "signals", "impedance", "stackup", "viastack",
  "pcb-pours", "pcb-appearance", "pcb-draw", "pcb-text-rich", "pcb-text",
  "sch-objects", "sch-appearance", "sch-curves", "sch-harness", "zip", "vectorize",
  "board-shape", "rigid-flex", "flex-transfer", "altium-records", "altium-ids",
  "altium-rules", "design-query-record", "project-rules", "query", "query-exchange", "rules", "altium-rule-conversion",
  "connectivity", "drc", "polygon-pour", "drc-pours", "bom", "variants",
  "part-body", "fab-outputs", "altium-stackup", "sch-import", "pcb-import",
  "library-pairing", "library-import-altium", "altium-library-export", "altium-export",
  "source-file", "io", "pcb-patch", "sch-patch", "source-copy"
]) require(appFile(m + ".js"));

const {parseGerber} = require("./gerber-compare.cjs");
const A = Waffle, AR = WaffleAltiumRecords, X = WaffleAltiumExport;
const IO = WaffleAltiumIO, AS = WaffleAltiumStackup, F = WaffleFabOutputs;
const R = WaffleRules, ARC = WaffleAltiumRuleConversion, S = WaffleStackup;
const date = new Date(Date.UTC(2026, 10, 18, 10, 30, 0));
const enc = s => new TextEncoder().encode(s);
const near = (a, b, eps = 1e-4) => Math.abs(a - b) <= eps;

function propBlock(str) {
  const body = AR.encodeCp1252(str, true);
  const out = new Uint8Array(4 + body.length + 1);
  new DataView(out.buffer).setUint32(0, body.length + 1, true);
  out.set(body, 4);
  return out;
}
function shortBlock(str) {
  const body = AR.encodeCp1252(str, true);
  const out = new Uint8Array(4 + 1 + body.length);
  new DataView(out.buffer).setUint32(0, 1 + body.length, true);
  out[4] = body.length;
  out.set(body, 5);
  return out;
}
function rawBlock(bytes) {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length, true);
  out.set(bytes, 4);
  return out;
}
function concat(list) {
  const total = list.reduce((n, b) => n + b.length, 0), out = new Uint8Array(total);
  let off = 0;
  for (const b of list) { out.set(b, off); off += b.length; }
  return out;
}
function binRule(line) {
  const body = AR.encodeCp1252("|" + line + "\0", true);
  const hdr = new Uint8Array(6 + body.length);
  const dv = new DataView(hdr.buffer);
  dv.setUint16(0, 14, true);
  dv.setUint32(2, body.length, true);
  hdr.set(body, 6);
  return hdr;
}
function buildCfb(entries) {
  const cfb = CFB.utils.cfb_new();
  for (const [path, bytes] of entries) CFB.utils.cfb_add(cfb, path, bytes);
  return new Uint8Array(CFB.write(cfb, {type: "array"}));
}
function fieldVal(line, key) {
  return new RegExp("\\|" + key + "=([^|\\r\\n]*)", "i").exec(line)?.[1];
}

// ------------------------------------------------------------------ 1. Paired SchLib+PcbLib dedup & fixed-point (nativeId / modelId)
{
  const stepText = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
  const makeFp = (uid, modelId) => ({
    name: "R0603",
    pads: [
      {number: "1", x: -0.75, y: 0, w: 0.8, h: 0.9, shape: "rect", drill: 0, layer: "Top", nativeId: "pad-" + uid + "-1", nativeIdOwner: "def-" + uid},
      {number: "2", x: 0.75, y: 0, w: 0.8, h: 0.9, shape: "rect", drill: 0, layer: "Top", nativeId: "pad-" + uid + "-2", nativeIdOwner: "def-" + uid}
    ],
    shapes: [{kind: "path", layer: "Silk", width: 0.15, points: [[-0.4, -0.5], [0.4, -0.5]], id: "shape-" + uid}],
    bodies3d: [
      {type: "step", layer: "Mechanical 13", side: "Top", rings: [[[-0.8, -0.4], [0.8, -0.4], [0.8, 0.4], [-0.8, 0.4]]], at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 0.5, color: 8421504, opacity: 1, identifier: "R0603", modelId},
      {type: "extruded", layer: "Mechanical 13", side: "Top", rings: [[[-0.5, -0.3], [0.5, -0.3], [0.5, 0.3], [-0.5, 0.3]]], at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 0.4, color: 8421504, opacity: 1, identifier: "Box", modelId: "extr-" + uid}
    ],
    bodyModels: [{id: modelId, file: "R0603.step", stepText}]
  });
  const makeSym = (id, name, fpName) => ({
    id, name, prefix: "R", value: name, footprintName: fpName,
    symbol: {
      pins: [
        {number: "1", name: "1", x: -5.08, y: 0, electrical: 4},
        {number: "2", name: "2", x: 5.08, y: 0, electrical: 4}
      ],
      shapes: [{kind: "path", points: [[-2.54, -1.27], [2.54, -1.27], [2.54, 1.27], [-2.54, 1.27]], closed: true}]
    }
  });
  const defs = [
    {...makeSym("def-a", "R_10K", "R0603"), footprint: makeFp("a", "{11111111-1111-1111-1111-111111111111}")},
    {...makeSym("def-b", "R_4K7", "R0603"), footprint: makeFp("b", "{22222222-2222-2222-2222-222222222222}")}
  ];
  const pcb1 = WaffleAltiumLibraryExport.exportPcbLib(defs, {name: "Paired"});
  const sch1 = WaffleAltiumLibraryExport.exportSchLib(defs, {name: "Paired"});
  assert.equal(pcb1.counts.footprints, 1, "identical footprints with differing nativeId/modelId deduplicate to 1");
  assert.ok(!pcb1.diagnostics.some(d => /R0603_2/.test(d)), "no spurious R0603_2 duplicate created");

  // Re-import paired SchLib + PcbLib and export a second time -> fixed point.
  const schImp = IO.read(sch1.name, sch1.bytes);
  const pcbImp = IO.read(pcb1.name, pcb1.bytes);
  const paired = WaffleLibraryImportAltium.pair([
    {name: sch1.name, library: schImp.library},
    {name: pcb1.name, library: pcbImp.library}
  ]);
  assert.equal(paired.library.length, 2);
  // Inject distinct per-component nativeId / modelId as Format 2 reload does.
  paired.library.forEach((d, idx) => {
    d.footprint.pads.forEach((p, pi) => { p.nativeId = "reload-" + idx + "-" + pi; p.nativeIdOwner = d.id; });
  });
  const pcb2 = WaffleAltiumLibraryExport.exportPcbLib(paired.library, {name: "Paired"});
  const sch2 = WaffleAltiumLibraryExport.exportSchLib(paired.library, {name: "Paired"});
  assert.equal(pcb2.counts.footprints, 1, "re-exported paired library keeps 1 footprint");
  assert.deepEqual(pcb2.bytes, pcb1.bytes, "PcbLib export reaches byte fixed-point");
  assert.deepEqual(sch2.bytes, sch1.bytes, "SchLib export reaches byte fixed-point");
}

// ------------------------------------------------------------------ 2. Hidden Value does not clobber Comment placement/font
{
  const schAscii = [
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=6",
    "|RECORD=31|FONTIDCOUNT=2|SIZE1=10|FONTNAME1=Times New Roman|SIZE2=14|BOLD2=T|FONTNAME2=Courier New|SYSTEMFONT=1",
    "|RECORD=1|LIBREFERENCE=RES|PARTCOUNT=2|CURRENTPARTID=1|LOCATION.X=200|LOCATION.Y=200|OWNERPARTID=-1|UNIQUEID=CMTVAL01",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=180|LOCATION.Y=200|PINLENGTH=20|PINCONGLOMERATE=24|NAME=1|DESIGNATOR=1",
    "|RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=200|LOCATION.Y=220|FONTID=1|TEXT=R1|NAME=Designator",
    "|RECORD=41|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=100|LOCATION.Y=100|FONTID=1|ISHIDDEN=T|TEXT==Value|NAME=Comment",
    "|RECORD=41|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=340|LOCATION.Y=100|FONTID=2|ISHIDDEN=T|TEXT=10k|NAME=Value",
    // Reverse order: hidden Value first, hidden Comment second -> Comment still owns valueAt/valuePaint.
    "|RECORD=1|LIBREFERENCE=RES|PARTCOUNT=2|CURRENTPARTID=1|LOCATION.X=500|LOCATION.Y=200|OWNERPARTID=-1|UNIQUEID=CMTVAL02",
    "|RECORD=2|OWNERINDEX=6|OWNERPARTID=1|LOCATION.X=480|LOCATION.Y=200|PINLENGTH=20|PINCONGLOMERATE=24|NAME=1|DESIGNATOR=1",
    "|RECORD=34|OWNERINDEX=6|OWNERPARTID=-1|LOCATION.X=500|LOCATION.Y=220|FONTID=1|TEXT=R2|NAME=Designator",
    "|RECORD=41|OWNERINDEX=6|OWNERPARTID=-1|LOCATION.X=740|LOCATION.Y=100|FONTID=2|ISHIDDEN=T|TEXT=4k7|NAME=Value",
    "|RECORD=41|OWNERINDEX=6|OWNERPARTID=-1|LOCATION.X=500|LOCATION.Y=100|FONTID=1|ISHIDDEN=T|TEXT==Value|NAME=Comment"
  ].join("\r\n") + "\r\n";
  const imp = WaffleSCH.read("HiddenComment.SchDoc", null, schAscii);
  const proj = {...A.project("HiddenComment", imp.library), documents: imp.documents};
  const r1 = imp.documents[0].items.find(i => i.ref === "R1");
  const r2 = imp.documents[0].items.find(i => i.ref === "R2");
  assert.equal(r1.showValue, false);
  assert.equal(r1.schPaint.value.family, "Times New Roman", "hidden Value must not clobber Comment font");
  assert.equal(r2.schPaint.value.family, "Times New Roman", "Comment takes precedence over hidden Value regardless of order");
  assert.ok(near(r1.valueAt[0], -100 * 0.254, 1e-4), "R1 valueAt offset stays at Comment (-100 DXP), not Value (+140 DXP)");
  assert.ok(near(r2.valueAt[0], 0, 1e-4), "R2 valueAt offset stays at Comment (0 DXP), not Value (+240 DXP)");
  const exp = X.exportSchematic(proj, proj.documents[0]);
  const lines = exp.content.split(/\r?\n/);
  const compLines = lines.filter(l => /^\|RECORD=1\|/.test(l));
  const commentLines = lines.filter(l => /^\|RECORD=41\|/.test(l) && /\|NAME=Comment(?:\||$)/i.test(l));
  assert.equal(commentLines.length, 2);
  assert.equal(Number(fieldVal(commentLines[0], "LOCATION.X")) - Number(fieldVal(compLines[0], "LOCATION.X")), -100, "R1 Comment offset preserved (-100 DXP, not drifted to +140)");
  assert.equal(Number(fieldVal(commentLines[1], "LOCATION.X")) - Number(fieldVal(compLines[1], "LOCATION.X")), 0, "R2 Comment offset preserved (0 DXP, not drifted to +240)");
  assert.equal(fieldVal(commentLines[0], "ISHIDDEN"), "T", "R1 Comment stays hidden");
}

// ------------------------------------------------------------------ 3. Schematic-only mechanical RECORD=1 UNIQUEID fixed-point
{
  const schAscii = [
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4",
    "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial|SYSTEMFONT=1",
    "|RECORD=1|LIBREFERENCE=LOGO|PARTCOUNT=2|CURRENTPARTID=1|COMPONENTKIND=1|LOCATION.X=120|LOCATION.Y=150|OWNERPARTID=-1|UNIQUEID=ABCDEFGH",
    "|RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=120|LOCATION.Y=170|FONTID=1|TEXT=M1|NAME=Designator",
    "|RECORD=41|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=120|LOCATION.Y=130|FONTID=1|ISHIDDEN=T|TEXT=LOGO|NAME=Comment"
  ].join("\r\n") + "\r\n";
  const hop = (name, bytes) => {
    const imp = IO.read(name, bytes);
    const proj = {...A.project("Mech", imp.library), documents: imp.documents};
    return X.exportSchematic(proj, proj.documents[0]);
  };
  const exp1 = hop("Cover.SchDoc", enc(schAscii));
  const exp2 = hop(exp1.name, exp1.bytes);
  const exp3 = hop(exp2.name, exp2.bytes);
  const uidOf = exp => fieldVal(exp.content.split(/\r?\n/).find(l => /^\|RECORD=1\|/.test(l)), "UNIQUEID");
  assert.equal(uidOf(exp2), uidOf(exp1), "schematic-only mechanical component UNIQUEID is idempotent across hop 1->2");
  assert.equal(uidOf(exp3), uidOf(exp2), "schematic-only mechanical component UNIQUEID is idempotent across hop 2->3");
  assert.equal(exp3.content, exp2.content, "schematic-only mechanical sheet reaches byte fixed-point");
}

// ------------------------------------------------------------------ 4. P0: Binary Pads6 AD20+ unlinked bottom solder mask expansion
{
  const makeAd20Pad = (name, layerByte, xMm, yMm, wMm, hMm, drillMm, topExpMm, botExpMm, unlinked = true) => {
    const geom = new Uint8Array(194);
    const dv = new DataView(geom.buffer);
    geom[0] = layerByte;
    geom[1] = 0; // not tented
    dv.setUint16(3, 0xffff, true); // no net
    dv.setUint16(5, 0xffff, true); // no poly
    dv.setUint16(7, 0xffff, true); // free pad
    dv.setInt32(13, AR.ticks(xMm), true);
    dv.setInt32(17, AR.ticks(yMm), true);
    dv.setInt32(21, AR.ticks(wMm), true);
    dv.setInt32(25, AR.ticks(hMm), true);
    dv.setInt32(29, AR.ticks(wMm), true);
    dv.setInt32(33, AR.ticks(hMm), true);
    dv.setInt32(37, AR.ticks(wMm), true);
    dv.setInt32(41, AR.ticks(hMm), true);
    dv.setInt32(45, AR.ticks(drillMm), true);
    geom[49] = 2; geom[50] = 2; geom[51] = 2; // rect
    dv.setFloat64(52, 0, true);
    geom[60] = 1; // plated
    dv.setInt32(90, AR.ticks(topExpMm), true);
    geom[102] = 2; // manual solder mask expansion
    geom[120] = unlinked ? 1 : 0;
    dv.setInt32(121, AR.ticks(botExpMm), true);
    const padDetails = new Uint8Array(0);
    return concat([
      new Uint8Array([2]),
      shortBlock(name),
      rawBlock(new Uint8Array(0)),
      rawBlock(new Uint8Array(0)),
      rawBlock(new Uint8Array(0)),
      rawBlock(geom),
      rawBlock(padDetails)
    ]);
  };
  const streams = new Map([
    ["board6/data", propBlock("|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1|")],
    ["pads6/data", concat([
      // 0.5mm-pitch Bottom SMD pads: 0.28mm wide, top default 0.1016mm, bottom 0.070mm -> opening must be 0.42mm (80um dam)
      makeAd20Pad("1", 32, 5.0, 5.0, 0.28, 0.80, 0, 0.1016, 0.070, true),
      makeAd20Pad("2", 32, 5.5, 5.0, 0.28, 0.80, 0, 0.1016, 0.070, true),
      // Top SMD pad with unlinked flag must still read top offset 90 (0.0508mm)
      makeAd20Pad("3", 1, 10.0, 5.0, 0.40, 0.80, 0, 0.0508, 0.120, true),
      // MultiLayer pad with differing top/bottom expansions emits explicit fidelity warning
      makeAd20Pad("4", 74, 15.0, 5.0, 1.50, 1.50, 0.80, 0.0508, 0.090, true)
    ])]
  ]);
  const imp = WafflePCB.read("Ad20BottomMask.PcbDoc", streams, null);
  const pads = imp.documents[0].items.filter(i => i.kind === "pad");
  const bot1 = pads.find(p => p.number === "1");
  const top3 = pads.find(p => p.number === "3");
  const th4 = pads.find(p => p.number === "4");
  assert.ok(near(bot1.maskExpansion, 0.070, 1e-4), "Bottom SMD pad reads AD20+ int32@121 bottom mask expansion (0.070mm), got " + bot1.maskExpansion);
  assert.ok(near(top3.maskExpansion, 0.0508, 1e-4), "Top SMD pad reads int32@90 top mask expansion (0.0508mm)");
  assert.ok(near(th4.maskExpansion, 0.0508, 1e-4), "MultiLayer pad uses top expansion");
  assert.ok(imp.notes.some(n => /separate top and bottom solder mask/i.test(n)), "MultiLayer asymmetric mask emits explicit warning");

  const proj = {...A.project("Ad20BottomMask", imp.library), documents: imp.documents};
  const gbs = F.build(proj, proj.documents[0].id, {date}).files.find(f => f.name.endsWith(".GBS")).content;
  const parsed = parseGerber(gbs);
  const smdFlash = parsed.flashes.find(f => near(f.x, 5.0, 1e-2) && near(f.y, 5.0, 1e-2));
  assert.ok(smdFlash, "GBS contains flash for Bottom SMD pad 1");
  const apW = smdFlash.ap?.params?.[0];
  assert.ok(near(apW, 0.42, 1e-3), "GBS aperture width is 0.28 + 2*0.070 = 0.42mm (not bloated 0.4832mm), got " + apW);
}

// ------------------------------------------------------------------ 5. P1 regression: applyRuleMasks matches SolderMaskExpansion/PasteMaskExpansion & copper-only guard
{
  // ASCII PcbDoc with real Altium RULEKIND=SolderMaskExpansion / PasteMaskExpansion + copper & non-copper fills
  const asciiPcb = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1",
    "|RECORD=Rule|RULEKIND=SolderMaskExpansion|NAME=Mask2mil|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|ENABLED=TRUE|PRIORITY=1|EXPANSION=2mil",
    "|RECORD=Rule|RULEKIND=PasteMaskExpansion|NAME=PasteNeg|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|ENABLED=TRUE|PRIORITY=1|EXPANSION=-1.5mil",
    "|RECORD=Fill|LAYER=TOP|X1=2mm|Y1=2mm|X2=4mm|Y2=4mm|ROTATION=0|SOLDERMASKEXPANSIONMODE=Rule|PASTEMASKEXPANSIONMODE=Rule",
    "|RECORD=Fill|LAYER=TOPPASTE|X1=6mm|Y1=2mm|X2=8mm|Y2=4mm|ROTATION=0|SOLDERMASKEXPANSIONMODE=Rule|PASTEMASKEXPANSIONMODE=Rule"
  ].join("\r\n") + "\r\n";
  const imp = WafflePCB.read("RuleMaskReal.PcbDoc", null, asciiPcb);
  const cuFill = imp.documents[0].items.find(i => i.layer === "Top" && i.fill);
  const pasteFill = imp.documents[0].items.find(i => i.layer === "Top paste" && i.fill);
  assert.ok(near(cuFill.maskExpansion, 0.0508, 1e-5), "ASCII SolderMaskExpansion rule (2mil) resolved to 0.0508mm, got " + cuFill.maskExpansion);
  assert.ok(near(cuFill.pasteExpansion, -0.0381, 1e-5), "ASCII PasteMaskExpansion rule (-1.5mil) resolved to -0.0381mm, got " + cuFill.pasteExpansion);
  assert.equal(pasteFill.maskExpansion, undefined, "non-copper paste-layer fill does not receive maskExpansion");
  assert.equal(pasteFill.pasteExpansion, undefined, "non-copper paste-layer fill does not receive pasteExpansion");

  // Binary PcbDoc with real Altium RULEKIND=SolderMaskExpansion + PasteMaskExpansion and non-copper TopPaste fill with EPI
  const makeFill = (layerByte, x1, y1, x2, y2) => {
    const g = new Uint8Array(37), dv = new DataView(g.buffer);
    g[0] = layerByte; dv.setUint16(3, 0xffff, true); dv.setUint16(7, 0xffff, true);
    dv.setInt32(13, AR.ticks(x1), true); dv.setInt32(17, AR.ticks(y1), true);
    dv.setInt32(21, AR.ticks(x2), true); dv.setInt32(25, AR.ticks(y2), true);
    const out = new Uint8Array(5 + g.length); out[0] = 6; new DataView(out.buffer).setUint32(1, g.length, true); out.set(g, 5);
    return out;
  };
  const binStreams = new Map([
    ["board6/data", propBlock("|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1|")],
    ["fills6/data", concat([makeFill(1, 2, 2, 4, 4), makeFill(35, 6, 2, 8, 4)])], // 1=Top, 35=TopPaste
    ["extendedprimitiveinformation/data", concat([
      propBlock("|PRIMITIVEINDEX=0|PRIMITIVEOBJECTID=Fill|TYPE=Mask|SOLDERMASKEXPANSIONMODE=Rule|PASTEMASKEXPANSIONMODE=Rule|"),
      propBlock("|PRIMITIVEINDEX=1|PRIMITIVEOBJECTID=Fill|TYPE=Mask|SOLDERMASKEXPANSIONMODE=Rule|PASTEMASKEXPANSIONMODE=Rule|")
    ])],
    ["rules6/data", concat([
      binRule("RULEKIND=SolderMaskExpansion|NAME=Mask2mil|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|EXPANSION=2mil"),
      binRule("RULEKIND=PasteMaskExpansion|NAME=PasteNeg|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|EXPANSION=-1.5mil")
    ])]
  ]);
  const bImp = WafflePCB.read("RuleMaskBin.PcbDoc", binStreams, null);
  const bCu = bImp.documents[0].items.find(i => i.layer === "Top" && i.fill);
  const bPaste = bImp.documents[0].items.find(i => i.layer === "Top paste" && i.fill);
  assert.ok(near(bCu.maskExpansion, 0.0508, 1e-5), "binary SolderMaskExpansion rule resolved to 0.0508mm");
  assert.ok(near(bCu.pasteExpansion, -0.0381, 1e-5), "binary PasteMaskExpansion rule resolved to -0.0381mm");
  assert.equal(bPaste.maskExpansion, undefined, "binary non-copper paste fill does not receive maskExpansion");
}

// ------------------------------------------------------------------ 6. Split internal plane PLANE<n>NETNAME=(Multiple Nets) sentinel
{
  const splitBoard = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=30mm|VY1=0mm|VX2=30mm|VY2=20mm|VX3=0mm|VY3=20mm|" +
      "LAYER1NAME=Top|LAYER1NEXT=39|LAYER1PREV=0|LAYER1COPTHICK=1.4mil|LAYER1DIELTYPE=1|LAYER1DIELHEIGHT=10mil|LAYER1DIELCONST=4.5|" +
      "LAYER39NAME=Plane1|LAYER39NEXT=40|LAYER39PREV=1|LAYER39COPTHICK=1.4mil|LAYER39DIELTYPE=1|LAYER39DIELHEIGHT=30mil|LAYER39DIELCONST=4.5|PLANE1NETNAME=(Multiple Nets)|" +
      "LAYER40NAME=Plane2|LAYER40NEXT=32|LAYER40PREV=39|LAYER40COPTHICK=1.4mil|LAYER40DIELTYPE=1|LAYER40DIELHEIGHT=10mil|LAYER40DIELCONST=4.5|PLANE2NETNAME=GND|" +
      "LAYER32NAME=Bottom|LAYER32NEXT=0|LAYER32PREV=40|LAYER32COPTHICK=1.4mil",
    "|RECORD=Net|ID=0|NAME=GND",
    "|RECORD=Net|ID=1|NAME=+3V3",
    "|RECORD=Polygon|ID=0|NET=0|LAYER=PLANE1|POLYGONTYPE=Split Plane|HATCHSTYLE=Solid|VX0=1mm|VY0=1mm|VX1=9mm|VY1=1mm|VX2=9mm|VY2=19mm|VX3=1mm|VY3=19mm|VX4=1mm|VY4=1mm",
    "|RECORD=Polygon|ID=1|NET=1|LAYER=PLANE1|POLYGONTYPE=Split Plane|HATCHSTYLE=Solid|VX0=10mm|VY0=1mm|VX1=19mm|VY1=1mm|VX2=19mm|VY2=19mm|VX3=10mm|VY3=19mm|VX4=10mm|VY4=1mm",
    "|RECORD=Polygon|ID=2|LAYER=PLANE1|POLYGONTYPE=Split Plane|HATCHSTYLE=Solid|VX0=20mm|VY0=1mm|VX1=29mm|VY1=1mm|VX2=29mm|VY2=19mm|VX3=20mm|VY3=19mm|VX4=20mm|VY4=1mm"
  ].join("\r\n") + "\r\n";
  const imp = IO.read("SplitPlane.PcbDoc", enc(splitBoard));
  const doc = imp.documents[0];
  const plane1Layer = doc.stackup.layers.find(l => l.key === "Inner 1");
  assert.equal(plane1Layer.planeNet, undefined, "(Multiple Nets) sentinel is not imported as planeNet");
  assert.equal(doc.stackup.layers.find(l => l.key === "Inner 2").planeNet, "GND", "real single-net planeNet is preserved");
  const proj = {...A.project("SplitPlane", imp.library), documents: imp.documents};
  const exp = X.exportBoard(proj, doc);
  assert.doesNotMatch(exp.content, /\|RECORD=Net\|[^|\r\n]*\|NAME=\(Multiple Nets\)/i, "no fabricated (Multiple Nets) net record on export");
  assert.match(exp.content, /\|PLANE1NETNAME=\(Multiple Nets\)\|/i, "exported Board record writes (Multiple Nets) header for multi-net split plane");
  const back = IO.read(exp.name, exp.bytes).documents[0];
  const backPlanes = back.items.filter(i => i.kind === "polygon" && i.layer === "Inner 1");
  assert.deepEqual(backPlanes.map(z => z.net || "").sort(), ["", "+3V3", "GND"], "unassigned split-plane polygon retains empty net on round-trip");
  assert.ok(!backPlanes.some(z => z.net === "(Multiple Nets)"), "no polygon assigned to (Multiple Nets)");

  // 2+ split polygons on a plane sharing the same net must preserve PLANE<n>NETNAME=<net> (not regress to (No Net)).
  const sameNetSplit = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=30mm|VY1=0mm|VX2=30mm|VY2=20mm|VX3=0mm|VY3=20mm|" +
      "LAYER1NAME=Top|LAYER1NEXT=39|LAYER1PREV=0|LAYER1COPTHICK=1.4mil|LAYER1DIELTYPE=1|LAYER1DIELHEIGHT=10mil|LAYER1DIELCONST=4.5|" +
      "LAYER39NAME=Plane1|LAYER39NEXT=32|LAYER39PREV=1|LAYER39COPTHICK=1.4mil|LAYER39DIELTYPE=1|LAYER39DIELHEIGHT=30mil|LAYER39DIELCONST=4.5|PLANE1NETNAME=GND|" +
      "LAYER32NAME=Bottom|LAYER32NEXT=0|LAYER32PREV=39|LAYER32COPTHICK=1.4mil",
    "|RECORD=Net|ID=0|NAME=GND",
    "|RECORD=Polygon|ID=0|NET=0|LAYER=PLANE1|POLYGONTYPE=Split Plane|HATCHSTYLE=Solid|VX0=1mm|VY0=1mm|VX1=12mm|VY1=1mm|VX2=12mm|VY2=19mm|VX3=1mm|VY3=19mm|VX4=1mm|VY4=1mm",
    "|RECORD=Polygon|ID=1|NET=0|LAYER=PLANE1|POLYGONTYPE=Split Plane|HATCHSTYLE=Solid|VX0=15mm|VY0=1mm|VX1=29mm|VY1=1mm|VX2=29mm|VY2=19mm|VX3=15mm|VY3=19mm|VX4=15mm|VY4=1mm"
  ].join("\r\n") + "\r\n";
  const sameImp = IO.read("SameNetSplit.PcbDoc", enc(sameNetSplit));
  const sameProj = {...A.project("SameNetSplit", sameImp.library), documents: sameImp.documents};
  const sameExp = X.exportBoard(sameProj, sameImp.documents[0]);
  assert.match(sameExp.content, /\|PLANE1NETNAME=GND\|/, "2+ same-net split polygons preserve PLANE1NETNAME=GND (not (No Net))");
  const sameBack = IO.read(sameExp.name, sameExp.bytes).documents[0];
  assert.equal(sameBack.stackup.layers.find(l => l.key === "Inner 1").planeNet, "GND", "same-net split plane preserves planeNet on round-trip");
}

// ------------------------------------------------------------------ 7. P1: sourceLockVersion=1 on unlocked-by-default binary PcbDoc -> source-copy lock save-back
{
  const trackGeom = new Uint8Array(36);
  const tdv = new DataView(trackGeom.buffer);
  trackGeom[0] = 1; // Top
  trackGeom[1] = 4; // unlocked (bit 2 = 1 means unlocked in Altium binary primitives)
  tdv.setUint16(3, 0xffff, true);
  tdv.setUint16(5, 0xffff, true);
  tdv.setUint16(7, 0xffff, true);
  tdv.setInt32(13, AR.ticks(2), true); tdv.setInt32(17, AR.ticks(2), true);
  tdv.setInt32(21, AR.ticks(10), true); tdv.setInt32(25, AR.ticks(2), true);
  tdv.setInt32(29, AR.ticks(0.25), true);
  const trackRec = new Uint8Array(5 + trackGeom.length);
  trackRec[0] = 4; new DataView(trackRec.buffer).setUint32(1, trackGeom.length, true); trackRec.set(trackGeom, 5);
  const cfbBytes = buildCfb([
    ["/FileHeader", propBlock("PCB 6.0 Binary File")],
    ["/Board6/Header", new Uint8Array([1, 0, 0, 0])],
    ["/Board6/Data", propBlock("|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1|")],
    ["/Components6/Header", new Uint8Array([1, 0, 0, 0])],
    ["/Components6/Data", propBlock("|ID=0|SOURCEDESIGNATOR=R1|PATTERN=R0603|X=10mm|Y=10mm|ROTATION=0|LAYER=TOP|LOCKED=FALSE|")],
    ["/Polygons6/Header", new Uint8Array([1, 0, 0, 0])],
    ["/Polygons6/Data", propBlock("|ID=0|LAYER=TOP|POLYGONTYPE=Polygon|HATCHSTYLE=Solid|LOCKED=FALSE|VX0=1mm|VY0=1mm|VX1=5mm|VY1=1mm|VX2=5mm|VY2=5mm|VX3=1mm|VY3=5mm|VX4=1mm|VY4=1mm|")],
    ["/Tracks6/Header", new Uint8Array([1, 0, 0, 0])],
    ["/Tracks6/Data", trackRec]
  ]);
  const imp = IO.read("AllUnlocked.PcbDoc", cfbBytes);
  const doc = imp.documents[0];
  assert.equal(doc.items.filter(i => i.locked).length, 0, "all objects start unlocked");
  assert.equal(doc.sourceLockVersion, 1, "binary PcbDoc with 0 initially-locked items still stamps sourceLockVersion=1");
  // Lock component, track, and polygon and save back via WaffleSourceCopy.prepare.
  const edited = JSON.parse(JSON.stringify(doc));
  for (const item of edited.items) item.locked = true;
  const copy = WaffleSourceCopy.prepare(edited, imp.library, cfbBytes);
  const reread = IO.read("AllUnlocked.PcbDoc", copy.bytes).documents[0];
  assert.equal(reread.items.filter(i => i.locked === true).length, edited.items.length, "binary patch save-back preserves all newly locked objects");
}

// ------------------------------------------------------------------ 8. Altium ASCII export -> re-import -> second export byte-determinism
{
  const schDoc = {
    id: A.id(), kind: "schematic", name: "Main",
    items: [
      {id: A.id(), kind: "part", def: "d-r1", ref: "R1", value: "10k", link: "lnk-r1", x: 50, y: 50, angle: 0, pinNets: {"1": "DP_P", "2": "DP_N"}},
      {id: A.id(), kind: "part", def: "d-m1", ref: "M1", value: "LOGO", link: "lnk-m1", x: 90, y: 50, angle: 0, pinNets: {}}
    ]
  };
  const pcbDoc = {
    id: A.id(), kind: "pcb", name: "Board",
    outline: [[0, 0], [40, 0], [40, 30], [0, 30]],
    componentClasses: {Analog: ["R1"]},
    items: [
      {
        id: A.id(), kind: "part", def: "d-r1", ref: "R1", value: "10k", link: "lnk-r1", x: 15, y: 15, angle: 0, layer: "Top",
        pinNets: {"1": "DP_P", "2": "DP_N"},
        bodies3d: [{
          type: "extruded", layer: "Mechanical 13", side: "Top",
          rings: [[[-1, -0.5], [1, -0.5], [1, 0.5], [-1, 0.5]]],
          at: [0, 0], angle: 0, rotation: [0, 0, 0], dz: 0, minZ: 0, maxZ: 0.6,
          color: 8421504, opacity: 1, identifier: "Body1",
          modelId: "body/" + A.id() + "/0",
          sourceRecord: "body/" + A.id() + "/0"
        }]
      }
    ]
  };
  const r1Def = {
    id: "d-r1", name: "RES", prefix: "R", value: "10k", footprintName: "R0603",
    symbol: {
      pins: [{number: "1", name: "1", x: -5.08, y: 0, electrical: 4}, {number: "2", name: "2", x: 5.08, y: 0, electrical: 4}],
      shapes: [{kind: "path", points: [[-2.54, -1.27], [2.54, -1.27], [2.54, 1.27], [-2.54, 1.27]], closed: true}]
    },
    footprint: {
      name: "R0603",
      pads: [
        {number: "1", x: -0.75, y: 0, w: 0.8, h: 0.9, shape: "rect", drill: 0, layer: "Top"},
        {number: "2", x: 0.75, y: 0, w: 0.8, h: 0.9, shape: "rect", drill: 0, layer: "Top"}
      ],
      shapes: []
    }
  };
  const m1Def = {
    id: "d-m1", name: "LOGO", prefix: "M", value: "LOGO", componentKind: "mechanical",
    symbol: {pins: [], shapes: [{kind: "path", points: [[-2, -2], [2, -2], [2, 2], [-2, 2]], closed: true}]}
  };
  const proj = {
    ...A.project("DetTest", [r1Def, m1Def]),
    documents: [schDoc, pcbDoc]
  };
  WaffleSignals.applyClasses(proj, pcbDoc, {
    netClasses: {Power: ["DP_P"]},
    diffPairs: [{name: "USB_DP", positive: "DP_P", negative: "DP_N", classes: ["HighSpeed"]}],
    xSignals: [{name: "XS1", from: {ref: "R1", pin: "1"}, to: {ref: "R1", pin: "2"}, classes: ["XSClass"]}]
  });
  const ruleSet = R.create();
  const allScope = ruleSet.list[0].scope;
  ruleSet.list.push({id: A.id(), type: "clearance", name: "CustomClear", priority: 2, enabled: true, scope: allScope, scope2: allScope, gap: 0.25});
  R.store(pcbDoc, proj, ruleSet);
  const reimportProject = exp => {
    const docs = [], lib = [];
    for (const f of exp.files) {
      if (!/\.(SchDoc|PcbDoc)$/i.test(f.name)) continue;
      const r = IO.read(f.name, f.bytes);
      for (const d of r.documents) { d.id = A.id(); docs.push(d); }
      lib.push(...(r.library || []));
    }
    return {...A.project("DetTest", lib), documents: docs};
  };
  const exp1 = X.exportProject(proj);
  const pcb1Text = exp1.files.find(f => f.name.endsWith(".PcbDoc")).content;
  assert.ok(pcb1Text.includes("NAME=CustomClear"), "stored CustomClear rule is actually exported");
  assert.ok(pcb1Text.includes("PINPAIRNAME0=XS1"), "xSignal PINPAIR is actually exported");
  assert.ok(pcb1Text.includes("RECORD=DifferentialPair|NAME=USB_DP"), "DifferentialPair is actually exported");
  assert.ok(pcb1Text.includes("RECORD=Class|NAME=Analog|KIND=1"), "Component Class is actually exported");
  assert.doesNotMatch(pcb1Text, /WAFFLE\.SOURCERECORD=body\//, "ephemeral body/<uuid>/0 WAFFLE.SOURCERECORD is not emitted");
  // Also verify fresh doc.id + rule.id (without sourceRules) produces identical rule/class/pair/xSignal UNIQUEIDs.
  const pcbClone = JSON.parse(JSON.stringify(pcbDoc));
  pcbClone.id = A.id();
  const projFresh = {...A.project("DetTest", [r1Def, m1Def]), documents: [schDoc, pcbClone]};
  WaffleSignals.applyClasses(projFresh, pcbClone, {
    netClasses: {Power: ["DP_P"]},
    diffPairs: [{name: "USB_DP", positive: "DP_P", negative: "DP_N", classes: ["HighSpeed"]}],
    xSignals: [{name: "XS1", from: {ref: "R1", pin: "1"}, to: {ref: "R1", pin: "2"}, classes: ["XSClass"]}]
  });
  const freshSet = R.create();
  freshSet.list.push({id: A.id(), type: "clearance", name: "CustomClear", priority: 2, enabled: true, scope: allScope, scope2: allScope, gap: 0.25});
  R.store(pcbClone, projFresh, freshSet);
  const pcbFreshText = X.exportProject(projFresh).files.find(f => f.name.endsWith(".PcbDoc")).content;
  const uidMatching = (txt, re, key = "UNIQUEID") => fieldVal(txt.split(/\r?\n/).find(l => re.test(l)), key);
  assert.equal(uidMatching(pcbFreshText, /\|NAME=CustomClear(?:\||$)/), uidMatching(pcb1Text, /\|NAME=CustomClear(?:\||$)/), "authored rule UNIQUEID is deterministic across fresh doc.id and rule.id");
  assert.equal(uidMatching(pcbFreshText, /\|NAME=Analog\|KIND=1/), uidMatching(pcb1Text, /\|NAME=Analog\|KIND=1/), "component class UNIQUEID is deterministic across fresh doc.id");
  assert.equal(uidMatching(pcbFreshText, /\|RECORD=DifferentialPair\|NAME=USB_DP/), uidMatching(pcb1Text, /\|RECORD=DifferentialPair\|NAME=USB_DP/), "DifferentialPair UNIQUEID is deterministic across fresh doc.id");
  assert.equal(uidMatching(pcbFreshText, /PINPAIRNAME0=XS1/, "PINPAIRGUID0"), uidMatching(pcb1Text, /PINPAIRNAME0=XS1/, "PINPAIRGUID0"), "xSignal PINPAIRGUID is deterministic across fresh doc.id");
  const exp2 = X.exportProject(reimportProject(exp1));
  const exp3 = X.exportProject(reimportProject(exp2));
  assert.equal(exp3.files.length, exp2.files.length);
  for (let i = 0; i < exp2.files.length; i++) {
    assert.equal(exp3.files[i].name, exp2.files[i].name);
    assert.equal(exp3.files[i].content, exp2.files[i].content, exp2.files[i].name + " is byte-for-byte deterministic across export 2 -> export 3");
  }
}

// ------------------------------------------------------------------ 9. 1-layer PcbDoc stackup preserved (omitted LAYER32NAME, Altium real LAYER32PREV=1 sentinel, and no-outline diagnostic)
{
  const checkOneLayer = (label, boardHeader) => {
    const oneLayer = [
      boardHeader,
      "|RECORD=Track|LAYER=TOP|X1=2mm|Y1=2mm|X2=10mm|Y2=2mm|WIDTH=0.25mm"
    ].join("\r\n") + "\r\n";
    const imp = WafflePCB.read(label + ".PcbDoc", null, oneLayer);
    const doc = imp.documents[0];
    assert.ok(doc.stackup, label + ": 1-layer PcbDoc imports a stackup");
    assert.equal(S.unreadable(doc), "", label + ": 1-layer PcbDoc stackup passes WaffleStackup.normalize");
    const proj = A.validate({...A.project(label, imp.library), documents: imp.documents});
    const built = WaffleRigidFlex.builtStack(doc, new Map(), doc.stackup);
    const cu = built.layers.filter(l => l.key);
    assert.equal(cu.length, 1, label + ": builtStack has exactly 1 copper layer");
    assert.equal(cu[0].key, "Top");
    assert.ok(near(cu[0].thickness, 0.03556, 1e-5), label + ": 1-layer copper thickness (1.4mil) preserved");
    const fabFiles = F.build(proj, doc.id, {date}).files.map(f => f.name);
    assert.ok(fabFiles.some(n => n.endsWith(".GTL")), label + ": emits Top copper (.GTL)");
    assert.ok(!fabFiles.some(n => n.endsWith(".GBL")), label + ": omits Bottom copper (.GBL)");
  };
  const perim = "VX0=0mm|VY0=0mm|VX1=25mm|VY1=0mm|VX2=25mm|VY2=20mm|VX3=0mm|VY3=20mm|";
  checkOneLayer("SingleNoL32", "|RECORD=Board|VERSION=5.00|" + perim + "LAYER1NAME=Top Layer|LAYER1NEXT=0|LAYER1PREV=0|LAYER1COPTHICK=1.4mil|LAYER1DIELTYPE=1|LAYER1DIELHEIGHT=60mil|LAYER1DIELMATERIAL=FR-4|LAYER1DIELCONST=4.5");
  checkOneLayer("SingleRealAltium", "|RECORD=Board|VERSION=5.00|" + perim + "LAYER1NAME=Top Layer|LAYER1NEXT=0|LAYER1PREV=0|LAYER1COPTHICK=1.4mil|LAYER1DIELTYPE=1|LAYER1DIELHEIGHT=60mil|LAYER1DIELMATERIAL=FR-4|LAYER1DIELCONST=4.5|LAYER32NAME=Bottom Layer|LAYER32PREV=1|LAYER32NEXT=0|LAYER32COPTHICK=0mil");
  // Without a Board6 perimeter, a 1-layer PcbDoc emits an explicit diagnostic rather than failing silently.
  const noOutlineImp = WafflePCB.read("SingleNoOutline.PcbDoc", null,
    "|RECORD=Board|VERSION=5.00|LAYER1NAME=Top Layer|LAYER1NEXT=0|LAYER1PREV=0|LAYER1COPTHICK=1.4mil|LAYER32NAME=Bottom Layer|LAYER32PREV=1|LAYER32NEXT=0|LAYER32COPTHICK=0mil\r\n");
  assert.ok(noOutlineImp.notes.some(n => /Single-layer stackup imported without a board perimeter/i.test(n)), "1-layer PcbDoc without perimeter emits explicit diagnostic");
}

// ------------------------------------------------------------------ 10. Altium V8 TYPE=2 (cpw) & TYPE=3 (cpw-diff) impedance profiles + solver + rule GUID links
{
  const G_TOP = "{10000000-0000-0000-0000-000000000001}";
  const G_IN1 = "{10000000-0000-0000-0000-000000000002}";
  const G_IN2 = "{10000000-0000-0000-0000-000000000003}";
  const G_BOT = "{10000000-0000-0000-0000-000000000004}";
  const G_CPW50 = "{20000000-0000-0000-0000-000000000001}";
  const G_CPWDIFF100 = "{20000000-0000-0000-0000-000000000002}";
  const SUB = "{30000000-0000-0000-0000-000000000001}";
  const stackText = [
    "STACKUPVERSION=1",
    `LAYERSUBSTACK_V8_0ID=${SUB}`, "LAYERSUBSTACK_V8_0NAME=Main", "LAYERSUBSTACK_V8_0ISFLEX=False",
    "LAYER_V8_0TYPEID={7B384237-13D8-4318-8BCB-ACCD8D9A51E7}", "LAYER_V8_0NAME=Top Solder", "LAYER_V8_0$LSM$THICKNESS=0.02mm", "LAYER_V8_0$LSM$DIELECTRICCONSTANT=3.5",
    `LAYER_V8_1ID=${G_TOP}`, "LAYER_V8_1LAYERID=16777217", "LAYER_V8_1TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_1NAME=Top", "LAYER_V8_1$LSM$THICKNESS=0.035mm",
    "LAYER_V8_2TYPEID={1A79611A-039D-4D40-A204-53C26C50F8B5}", "LAYER_V8_2NAME=Prepreg 1", "LAYER_V8_2$LSM$THICKNESS=0.1mm", "LAYER_V8_2$LSM$DIELECTRICCONSTANT=4.2",
    `LAYER_V8_3ID=${G_IN1}`, "LAYER_V8_3LAYERID=16842753", "LAYER_V8_3TYPEID={F59FAB94-C5ED-467D-94CD-F60A323C5D5B}", "LAYER_V8_3NAME=GND", "LAYER_V8_3$LSM$THICKNESS=0.035mm",
    "LAYER_V8_4TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}", "LAYER_V8_4NAME=Core 1", "LAYER_V8_4$LSM$THICKNESS=1.0mm", "LAYER_V8_4$LSM$DIELECTRICCONSTANT=4.5",
    `LAYER_V8_5ID=${G_IN2}`, "LAYER_V8_5LAYERID=16842754", "LAYER_V8_5TYPEID={F59FAB94-C5ED-467D-94CD-F60A323C5D5B}", "LAYER_V8_5NAME=PWR", "LAYER_V8_5$LSM$THICKNESS=0.035mm",
    "LAYER_V8_6TYPEID={1A79611A-039D-4D40-A204-53C26C50F8B5}", "LAYER_V8_6NAME=Prepreg 2", "LAYER_V8_6$LSM$THICKNESS=0.1mm", "LAYER_V8_6$LSM$DIELECTRICCONSTANT=4.2",
    `LAYER_V8_7ID=${G_BOT}`, "LAYER_V8_7LAYERID=16842751", "LAYER_V8_7TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_7NAME=Bottom", "LAYER_V8_7$LSM$THICKNESS=0.035mm",
    "LAYER_V8_8TYPEID={7B384237-13D8-4318-8BCB-ACCD8D9A51E7}", "LAYER_V8_8NAME=Bottom Solder", "LAYER_V8_8$LSM$THICKNESS=0.02mm", "LAYER_V8_8$LSM$DIELECTRICCONSTANT=3.5",
    `IMPEDANCEPROFILE_V8_0ID=${G_CPW50}`, "IMPEDANCEPROFILE_V8_0NAME=CPW50", "IMPEDANCEPROFILE_V8_0TYPE=2", "IMPEDANCEPROFILE_V8_0IMPEDANCE=50ohm",
    `IMPEDANCEPROFILE_V8_1ID=${G_CPWDIFF100}`, "IMPEDANCEPROFILE_V8_1NAME=CPWDIFF100", "IMPEDANCEPROFILE_V8_1TYPE=3", "IMPEDANCEPROFILE_V8_1IMPEDANCE=100ohm",
    `TRACEIMPEDANCE_V8_0PROFILEID=${G_CPWDIFF100}`, `TRACEIMPEDANCE_V8_0LAYERID=${G_TOP}`, `TRACEIMPEDANCE_V8_0BOTREFID=${G_IN1}`,
    "TRACEIMPEDANCE_V8_0DIFFERENTIAL=True", "TRACEIMPEDANCE_V8_0TLTYPENAME=Diff Coated Coplanar Waveguide With Ground",
    "TRACEIMPEDANCE_V8_0WIDTH=0.12mm", "TRACEIMPEDANCE_V8_0GAP=0.25mm", "TRACEIMPEDANCE_V8_0CLEARANCETOPLANE=0.5mm"
  ].join("|") + "|";
  const parsed = AS.parse(stackText);
  const p0 = parsed.stackup.impedanceProfiles.find(p => p.name === "CPW50");
  const p1 = parsed.stackup.impedanceProfiles.find(p => p.name === "CPWDIFF100");
  assert.equal(p0.type, "cpw", "TYPE=2 without trace rows classifies as cpw (not single)");
  assert.equal(p1.type, "cpw-diff", "TYPE=3 classifies as cpw-diff (not cpw)");
  assert.ok(near(p1.layers.Top.gap, 0.25, 1e-5) && near(p1.layers.Top.ground, 0.5, 1e-5), "cpw-diff entry retains both gap and ground clearance");

  const mockBoard = {kind: "pcb", items: [], stackup: parsed.stackup};
  const solved = S.profileValues(mockBoard, G_CPWDIFF100, "Top");
  assert.ok(solved && !solved.error && solved.z > 80 && solved.z < 130, "WaffleStackup/WaffleImpedance computes differential ~100 ohm (not ~50 ohm single-ended), got " + JSON.stringify(solved));
  const diffRule = ARC.fromAltium(`|RECORD=Rule|RULEKIND=DiffPairsRouting|NAME=D100|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|MINLIMIT=0.2mm|MOSTFREQGAP=0.25mm|MAXLIMIT=0.3mm|TOPLAYER_MINWIDTH=0.1mm|TOPLAYER_PREFWIDTH=0.12mm|TOPLAYER_MAXWIDTH=0.15mm|IMPEDANCEPROFILEDRIVEN=TRUE|IMPEDANCEPROFILEID=${G_CPWDIFF100}|`, mockBoard);
  assert.equal(diffRule.rule?.impedanceProfile, G_CPWDIFF100, "DiffPairsRouting rule links to TYPE=3 cpw-diff profile");
  const widthRule = ARC.fromAltium(`|RECORD=Rule|RULEKIND=Width|NAME=W50|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|MINLIMIT=0.1mm|PREFEREDWIDTH=0.12mm|MAXLIMIT=0.2mm|IMPEDANCEPROFILEDRIVEN=TRUE|IMPEDANCEPROFILEID=${G_CPWDIFF100}|`, mockBoard);
  assert.equal(widthRule.rule?.impedanceProfile ?? null, null, "single-ended Width rule does NOT falsely link to TYPE=3 cpw-diff profile");
}

// ------------------------------------------------------------------ 11. Altium V8 DRILLPAIR_V8_*BACKDRILL=True (.stackup + Board6 PcbDoc)
{
  const G_TOP = "{A0000000-0000-0000-0000-000000000001}";
  const G_IN1 = "{A0000000-0000-0000-0000-000000000002}";
  const G_IN2 = "{A0000000-0000-0000-0000-000000000003}";
  const G_BOT = "{A0000000-0000-0000-0000-000000000004}";
  const SUB = "{B0000000-0000-0000-0000-000000000001}";
  const v8Keys = [
    "STACKUPVERSION=1",
    `LAYERSUBSTACK_V8_0ID=${SUB}`, "LAYERSUBSTACK_V8_0NAME=Main", "LAYERSUBSTACK_V8_0ISFLEX=False",
    `LAYER_V8_0ID=${G_TOP}`, "LAYER_V8_0LAYERID=16777217", "LAYER_V8_0TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_0NAME=Top", "LAYER_V8_0$LSM$THICKNESS=0.035mm",
    "LAYER_V8_1TYPEID={1A79611A-039D-4D40-A204-53C26C50F8B5}", "LAYER_V8_1NAME=P1", "LAYER_V8_1$LSM$THICKNESS=0.1mm",
    `LAYER_V8_2ID=${G_IN1}`, "LAYER_V8_2LAYERID=16842753", "LAYER_V8_2TYPEID={F59FAB94-C5ED-467D-94CD-F60A323C5D5B}", "LAYER_V8_2NAME=GND", "LAYER_V8_2$LSM$THICKNESS=0.035mm",
    "LAYER_V8_3TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}", "LAYER_V8_3NAME=C1", "LAYER_V8_3$LSM$THICKNESS=1.0mm",
    `LAYER_V8_4ID=${G_IN2}`, "LAYER_V8_4LAYERID=16842754", "LAYER_V8_4TYPEID={F59FAB94-C5ED-467D-94CD-F60A323C5D5B}", "LAYER_V8_4NAME=PWR", "LAYER_V8_4$LSM$THICKNESS=0.035mm",
    "LAYER_V8_5TYPEID={1A79611A-039D-4D40-A204-53C26C50F8B5}", "LAYER_V8_5NAME=P2", "LAYER_V8_5$LSM$THICKNESS=0.1mm",
    `LAYER_V8_6ID=${G_BOT}`, "LAYER_V8_6LAYERID=16842751", "LAYER_V8_6TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_6NAME=Bottom", "LAYER_V8_6$LSM$THICKNESS=0.035mm",
    `DRILLPAIR_V8_${SUB}_0NAME=BD_Bot_In1`, `DRILLPAIR_V8_${SUB}_0FIRSTLAYERID=${G_BOT}`, `DRILLPAIR_V8_${SUB}_0LASTLAYERID=${G_IN1}`, `DRILLPAIR_V8_${SUB}_0BACKDRILL=True`, `DRILLPAIR_V8_${SUB}_0SYMMETRIC=False`,
    `DRILLPAIR_V8_${SUB}_1NAME=BD_Bot_In2`, `DRILLPAIR_V8_${SUB}_1FIRSTLAYERID=${G_BOT}`, `DRILLPAIR_V8_${SUB}_1LASTLAYERID=${G_IN2}`, `DRILLPAIR_V8_${SUB}_1BACKDRILL=True`, `DRILLPAIR_V8_${SUB}_1SYMMETRIC=True`
  ];
  const parsed = AS.parse(v8Keys.join("|") + "|");
  assert.deepEqual(parsed.stackup.backdrillPairs, [
    {side: "top", toLayer: "Inner 1"},
    {side: "bottom", toLayer: "Inner 1"},
    {side: "bottom", toLayer: "Inner 2"}
  ], ".stackup DRILLPAIR_V8_*BACKDRILL=True (including SYMMETRIC=True mirror) imported into backdrillPairs");

  // Also verify Board6 PcbDoc with embedded V8 backdrill pairs
  const legacy4L = "VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|" +
    "LAYER1NAME=Top|LAYER1NEXT=39|LAYER1PREV=0|LAYER1COPTHICK=1.4mil|LAYER1DIELHEIGHT=4mil|" +
    "LAYER39NAME=GND|LAYER39NEXT=40|LAYER39PREV=1|LAYER39COPTHICK=1.4mil|LAYER39DIELHEIGHT=40mil|" +
    "LAYER40NAME=PWR|LAYER40NEXT=32|LAYER40PREV=39|LAYER40COPTHICK=1.4mil|LAYER40DIELHEIGHT=4mil|" +
    "LAYER32NAME=Bottom|LAYER32NEXT=0|LAYER32PREV=40|LAYER32COPTHICK=1.4mil";
  const pcbImp = WafflePCB.read("V8Backdrill.PcbDoc", null, "|RECORD=Board|VERSION=5.00|" + legacy4L + "|" + v8Keys.join("|") + "|\r\n");
  assert.deepEqual(pcbImp.documents[0].stackup.backdrillPairs, [
    {side: "bottom", toLayer: "Inner 1"},
    {side: "bottom", toLayer: "Inner 2"},
    {side: "top", toLayer: "Inner 1"}
  ], "PcbDoc Board6 V8 backdrill pairs forwarded into doc.stackup.backdrillPairs");
}

// ------------------------------------------------------------------ 12. Altium V8 solder mask $LSM$MATERIAL.COLOR & gram-unit copper $LSM$WEIGHT
{
  const stackText = [
    "STACKUPVERSION=1",
    "LAYER_V8_0TYPEID={7B384237-13D8-4318-8BCB-ACCD8D9A51E7}", "LAYER_V8_0NAME=Top Solder", "LAYER_V8_0$LSM$THICKNESS=0.015mm", "LAYER_V8_0$LSM$MATERIAL.COLOR=#FF073763",
    "LAYER_V8_1LAYERID=16777217", "LAYER_V8_1TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_1NAME=Top", "LAYER_V8_1$LSM$WEIGHT=56.69905g",
    "LAYER_V8_2TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}", "LAYER_V8_2NAME=Core 1", "LAYER_V8_2$LSM$THICKNESS=1.5mm", "LAYER_V8_2$LSM$DIELECTRICCONSTANT=4.5",
    "LAYER_V8_3LAYERID=16842751", "LAYER_V8_3TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_3NAME=Bottom", "LAYER_V8_3$LSM$WEIGHT=14.17476g",
    "LAYER_V8_4TYPEID={7B384237-13D8-4318-8BCB-ACCD8D9A51E7}", "LAYER_V8_4NAME=Bottom Solder", "LAYER_V8_4$LSM$THICKNESS=0.015mm", "LAYER_V8_4$LSM$MATERIAL.COLOR=#008000"
  ].join("|") + "|";
  const parsed = AS.parse(stackText);
  const topMask = parsed.stackup.layers.find(l => l.name === "Top Solder");
  const botMask = parsed.stackup.layers.find(l => l.name === "Bottom Solder");
  const topCu = parsed.stackup.layers.find(l => l.key === "Top");
  const botCu = parsed.stackup.layers.find(l => l.key === "Bottom");
  assert.equal(topMask.color, "#073763", "Top Solder parses #AARRGGBB $LSM$MATERIAL.COLOR into #rrggbb");
  assert.equal(botMask.color, "#008000", "Bottom Solder parses #RRGGBB $LSM$MATERIAL.COLOR into #rrggbb");
  assert.equal(S.maskColor({stackup: parsed.stackup}), "#073763", "WaffleStackup.maskColor exposes parsed solder mask color");
  assert.ok(near(topCu.thickness, 0.070, 1e-5), "Top copper 56.69905g converts to 2oz (0.070mm), got " + topCu.thickness);
  assert.ok(near(botCu.thickness, 0.0175, 1e-5), "Bottom copper 14.17476g converts to 0.5oz (0.0175mm), got " + botCu.thickness);

  // Guard: dielectric lengths must NOT interpret 'g' as a length unit.
  const badDiel = AS.parse([
    "STACKUPVERSION=1",
    "LAYER_V8_0LAYERID=16777217", "LAYER_V8_0TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_0NAME=Top", "LAYER_V8_0$LSM$THICKNESS=0.035mm",
    "LAYER_V8_1TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}", "LAYER_V8_1NAME=Core 1", "LAYER_V8_1$LSM$THICKNESS=56g",
    "LAYER_V8_2LAYERID=16842751", "LAYER_V8_2TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_2NAME=Bottom", "LAYER_V8_2$LSM$THICKNESS=0.035mm"
  ].join("|") + "|");
  assert.equal(badDiel.stackup.layers.find(l => l.type === "Dielectric").thickness, 0.2, "dielectric thickness ignores g unit and falls back to default 0.2mm");
}

console.log("PASS Altium Pass 2 systemic regressions (12/12 groups)");
