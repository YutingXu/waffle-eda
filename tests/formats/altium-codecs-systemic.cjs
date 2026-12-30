"use strict";
// Systemic regression suite for Altium schematic/PCB/library/stackup/rules codecs.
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
  "model", "parts", "spatial", "hierarchy", "signals", "stackup", "viastack",
  "pcb-pours", "pcb-appearance", "pcb-draw", "pcb-text-rich", "pcb-text",
  "sch-objects", "sch-appearance", "sch-curves", "sch-harness", "zip", "vectorize",
  "board-shape", "rigid-flex", "flex-transfer", "altium-records", "altium-ids",
  "altium-rules", "query", "query-exchange", "rules", "altium-rule-conversion",
  "connectivity", "drc", "polygon-pour", "drc-pours", "bom", "variants",
  "part-body", "fab-outputs", "altium-stackup", "sch-import", "pcb-import",
  "altium-library-export", "altium-export", "io"
]) require(appFile(m + ".js"));

const {parseGerber} = require("./gerber-compare.cjs");
const A = Waffle, AR = WaffleAltiumRecords, X = WaffleAltiumExport;
const IO = WaffleAltiumIO, AS = WaffleAltiumStackup, PP = WafflePolygonPour;
const F = WaffleFabOutputs, R = WaffleRules, ARC = WaffleAltiumRuleConversion;
const date = new Date(Date.UTC(2026, 10, 18, 10, 30, 0));
const enc = s => new TextEncoder().encode(s);
const near = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps;

// Helper to wrap a binary Altium stream record (u32 length + cp1252 payload + NUL).
function propBlock(str) {
  const body = AR.encodeCp1252(str, true);
  const out = new Uint8Array(4 + body.length + 1);
  new DataView(out.buffer).setUint32(0, body.length + 1, true);
  out.set(body, 4);
  return out;
}
function concat(list) {
  const total = list.reduce((n, b) => n + b.length, 0), out = new Uint8Array(total);
  let off = 0;
  for (const b of list) { out.set(b, off); off += b.length; }
  return out;
}

// ------------------------------------------------------------------ 1. Multi-part SchDoc RECORD=34/41 positive OwnerPartId
{
  const schAscii = [
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=6",
    "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial|SYSTEMFONT=1",
    "|RECORD=1|LIBREFERENCE=DUAL_OPAMP|PARTCOUNT=3|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100|OWNERPARTID=-1",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=100|LOCATION.Y=100|PINLENGTH=20|PINCONGLOMERATE=24|NAME=IN+|DESIGNATOR=3",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=2|LOCATION.X=100|LOCATION.Y=120|PINLENGTH=20|PINCONGLOMERATE=24|NAME=IN2+|DESIGNATOR=5",
    "|RECORD=34|OWNERINDEX=1|OWNERPARTID=2|LOCATION.X=100|LOCATION.Y=130|TEXT=U1|NAME=Designator",
    "|RECORD=41|OWNERINDEX=1|OWNERPARTID=2|LOCATION.X=100|LOCATION.Y=80|TEXT=LM358|NAME=Comment",
    "|RECORD=41|OWNERINDEX=1|OWNERPARTID=2|LOCATION.X=100|LOCATION.Y=70|TEXT=TI|NAME=Manufacturer"
  ].join("\r\n") + "\r\n";
  const res = WaffleSCH.read("MultiPart.SchDoc", null, schAscii);
  const part = res.documents[0].items.find(i => i.kind === "part");
  const def = res.library.find(d => d.id === part.def);
  assert.equal(part.ref, "U1", "RECORD=34 with positive OwnerPartId != CurrentPartId still sets designator");
  assert.equal(part.value, "LM358", "RECORD=41 Comment with positive OwnerPartId != CurrentPartId still sets value");
  assert.equal(def.parameters.Manufacturer, "TI", "component-level parameter survives positive OwnerPartId");
  assert.equal(def.symbol.pins.length, 1, "inactive part pins remain filtered out");
  assert.equal(def.symbol.pins[0].number, "3");
}

// ------------------------------------------------------------------ 2. Zero-size Altium SMD custom pad anchors (ASCII + binary)
{
  const asciiPcb = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=30mm|VY1=0mm|VX2=30mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1",
    "|RECORD=Net|ID=0|NAME=GND",
    "|RECORD=Component|ID=0|SOURCEDESIGNATOR=U1|PATTERN=SOT89|X=15mm|Y=10mm|ROTATION=0|LAYER=BOTTOM",
    "|RECORD=Pad|COMPONENT=0|NET=0|NAME=2|LAYER=BOTTOM|X=15mm|Y=10mm|XSIZE=0mil|YSIZE=0mil|HOLESIZE=0mil|SHAPE=ROUND",
    "|RECORD=Region|COMPONENT=0|NET=0|LAYER=BOTTOM|V7_LAYER=BOTTOM|KIND=0|SUBPOLYINDEX=-1|ISBOARDCUTOUT=FALSE|MAINCONTOURVERTEXCOUNT=4|MVX0=5511811|MVY0=3543307|MVX1=6299213|MVY1=3543307|MVX2=6299213|MVY2=4330709|MVX3=5511811|MVY3=4330709|HOLECOUNT=0"
  ].join("\r\n") + "\r\n";
  const imp = WafflePCB.read("ZeroAnchor.PcbDoc", null, asciiPcb);
  const proj = Waffle.validate({...A.project("ZeroAnchor", imp.library), documents: imp.documents});
  const u1 = proj.documents[0].items.find(i => i.kind === "part" && i.ref === "U1");
  const fp = proj.library.find(d => d.id === u1.def).footprint;
  assert.equal(u1.pinNets["2"], "GND", "ASCII zero-size SMD pad anchor preserves pin 2 netlist connectivity");
  assert.equal(fp.pads.length, 1);
  assert.equal(fp.pads[0].shape, "custom", "single containing simple copper region promoted onto zero-size pad");
  assert.ok(fp.pads[0].w > 1.5 && fp.pads[0].h > 1.5, "promoted custom pad has real positive extent");
  assert.equal(fp.shapes.filter(s => s.fill && s.layer === "Bottom").length, 0, "absorbed copper region is not duplicated");

  // Binary zero-size SMD pad anchor (two zero-size anchors inside one shared region -> fallback valid anchors)
  const makePad = (name, owner, net, xMm, yMm, wMm, hMm, shapeByte = 1, layerByte = 32) => {
    const geom = new Uint8Array(114);
    const dv = new DataView(geom.buffer);
    geom[0] = layerByte;
    dv.setUint16(3, net, true);
    dv.setUint16(7, owner, true);
    dv.setInt32(13, AR.ticks(xMm), true);
    dv.setInt32(17, AR.ticks(yMm), true);
    dv.setInt32(21, AR.ticks(wMm), true);
    dv.setInt32(25, AR.ticks(hMm), true);
    dv.setInt32(45, 0, true);
    geom[49] = shapeByte;
    geom[60] = 1;
    const strBlk = s => { const raw = AR.encodeCp1252(s, true), b = new Uint8Array(5 + raw.length); new DataView(b.buffer).setUint32(0, 1 + raw.length, true); b[4] = raw.length; b.set(raw, 5); return b; };
    const zeroBlk = new Uint8Array(4);
    const gBlk = new Uint8Array(4 + geom.length); new DataView(gBlk.buffer).setUint32(0, geom.length, true); gBlk.set(geom, 4);
    return concat([Uint8Array.of(2), strBlk(name), zeroBlk, zeroBlk, zeroBlk, gBlk, zeroBlk]);
  };
  const binStreams = new Map([
    ["board6/data", propBlock("|VX0=0mm|VY0=0mm|VX1=30mm|VY1=0mm|VX2=30mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1|")],
    ["nets6/data", propBlock("|NAME=GND|")],
    ["components6/data", propBlock("|SOURCEDESIGNATOR=U2|PATTERN=TAB|X=15mm|Y=10mm|ROTATION=0|LAYER=BOTTOM|")],
    ["pads6/data", concat([makePad("2", 0, 0, 15, 10, 0, 0, 1, 32), makePad("4", 0, 0, 15.5, 10, 0, 0, 1, 32)])]
  ]);
  const binImp = WafflePCB.read("ZeroAnchorBin.PcbDoc", binStreams, null);
  const binProj = Waffle.validate({...A.project("ZeroBin", binImp.library), documents: binImp.documents});
  const u2 = binProj.documents[0].items.find(i => i.kind === "part" && i.ref === "U2");
  assert.equal(u2.pinNets["2"], "GND", "binary zero-size anchor pin 2 keeps GND");
  assert.equal(u2.pinNets["4"], "GND", "binary zero-size anchor pin 4 keeps GND");
}

// ------------------------------------------------------------------ 3. Off-stack Inner N items do not fabricate phantom stackup layers
{
  const p = A.project("TwoLayerStrict");
  const b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  b.stackup = {
    version: 1, source: "Altium", drillPairs: [],
    layers: [
      {type: "Overlay", name: "Top Overlay", material: "", thickness: 0},
      {type: "Solder Mask", name: "Top Solder", material: "Solder Resist", thickness: 0.01016, dk: 3.5},
      {type: "Signal", name: "Top Layer", material: "Copper", thickness: 0.035, key: "Top"},
      {type: "Dielectric", name: "Core", material: "FR-4", dielectric: "Core", thickness: 0.32, dk: 4.5},
      {type: "Signal", name: "Bottom Layer", material: "Copper", thickness: 0.035, key: "Bottom"},
      {type: "Solder Mask", name: "Bottom Solder", material: "Solder Resist", thickness: 0.01016, dk: 3.5},
      {type: "Overlay", name: "Bottom Overlay", material: "", thickness: 0}
    ]
  };
  b.items.push(
    {id: "t1", kind: "track", layer: "Top", width: 0.2, net: "N1", points: [[5, 5], [20, 5]]},
    {id: "stray", kind: "track", layer: "Inner 1", width: 0.2, net: "N1", points: [[5, 10], [20, 10]]}
  );
  const exp = X.exportBoard(p, b);
  assert.ok(exp.diagnostics.some(m => /outside the board stackup.*Inner 1/.test(m)), "warns about off-stack Inner 1 item");
  const back = IO.read(exp.name, exp.bytes).documents[0];
  const cu = back.stackup.layers.filter(l => l.key);
  assert.deepEqual(cu.map(l => l.key), ["Top", "Bottom"], "2-layer board stays 2 copper layers");
  const core = back.stackup.layers.find(l => l.type === "Dielectric");
  assert.ok(near(core.thickness, 0.32, 1e-4), "real 0.32 mm dielectric thickness preserved");
}

// ------------------------------------------------------------------ 4. Unset doc.origin not fabricated as 0,0 on export
{
  const src = [
    "|RECORD=Board|VERSION=5.00|VX0=25.4mm|VY0=25.4mm|VX1=75.4mm|VY1=25.4mm|VX2=75.4mm|VY2=75.4mm|VX3=25.4mm|VY3=75.4mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1",
    "|RECORD=Pad|LAYER=MULTILAYER|NAME=1|X=35.4mm|Y=45.4mm|XSIZE=2mm|YSIZE=2mm|HOLESIZE=1mm|SHAPE=ROUND"
  ].join("\r\n") + "\r\n";
  const imp1 = IO.read("NoOrigin.PcbDoc", enc(src));
  const p1 = {...A.project("NoOrigin", imp1.library), documents: imp1.documents};
  assert.equal(p1.documents[0].origin, undefined);
  const g1 = parseGerber(F.build(p1, p1.documents[0].id, {origin: "auto", date}).files.find(f => f.name.endsWith(".GTL")).content);
  const exp = X.exportBoard(p1, p1.documents[0]);
  assert.doesNotMatch(exp.content, /\|ORIGINX=/, "unset doc.origin omits ORIGINX/ORIGINY");
  const imp2 = IO.read(exp.name, exp.bytes);
  assert.equal(imp2.documents[0].origin, undefined, "re-imported doc.origin stays undefined");
  const p2 = {...A.project("NoOrigin2", imp2.library), documents: imp2.documents};
  const g2 = parseGerber(F.build(p2, p2.documents[0].id, {origin: "auto", date}).files.find(f => f.name.endsWith(".GTL")).content);
  assert.ok(near(g1.flashes[0].x, g2.flashes[0].x, 1e-4) && near(g1.flashes[0].y, g2.flashes[0].y, 1e-4), "fabrication coordinates do not shift across round-trip");
}

// ------------------------------------------------------------------ 5. ComponentKindVersion2 / Version3 (Standard No BOM & Jumper)
{
  const schAscii = [
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=5",
    "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial|SYSTEMFONT=1",
    "|RECORD=1|LIBREFERENCE=MH|PARTCOUNT=2|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100|OWNERPARTID=-1|COMPONENTKIND=0|COMPONENTKINDVERSION2=5",
    "|RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=100|LOCATION.Y=110|TEXT=H1|NAME=Designator",
    "|RECORD=1|LIBREFERENCE=JMP|PARTCOUNT=2|CURRENTPARTID=1|LOCATION.X=200|LOCATION.Y=100|OWNERPARTID=-1|COMPONENTKIND=0|COMPONENTKINDVERSION3=6",
    "|RECORD=34|OWNERINDEX=3|OWNERPARTID=-1|LOCATION.X=200|LOCATION.Y=110|TEXT=JP1|NAME=Designator"
  ].join("\r\n") + "\r\n";
  const imp = WaffleSCH.read("Kinds.SchDoc", null, schAscii);
  const h1Def = imp.library.find(d => d.name === "MH");
  const jp1Def = imp.library.find(d => d.name === "JMP");
  assert.equal(h1Def.componentKind, "standardNoBom");
  assert.equal(jp1Def.componentKind, "jumper");
  const proj = {...A.project("Kinds", imp.library), documents: imp.documents};
  const bom = WaffleBOM.collect(proj, {source: "schematic"});
  assert.ok(!bom.parts.some(row => row.ref === "H1"), "Standard (No BOM) schematic part excluded from BOM");
  const schOut = X.exportSchematic(proj, proj.documents[0]);
  assert.match(schOut.content, /COMPONENTKINDVERSION2=5/, "ASCII SchDoc export writes COMPONENTKINDVERSION2=5");
  assert.match(schOut.content, /COMPONENTKINDVERSION3=6/, "ASCII SchDoc export writes COMPONENTKINDVERSION3=6");
  const libOut = X.exportSchLib(proj.library, {name: "KindsLib"});
  const libBack = IO.read(libOut.name, libOut.bytes);
  assert.equal(libBack.library.find(d => d.name === "MH").componentKind, "standardNoBom", "binary SchLib preserves standardNoBom");
  assert.equal(libBack.library.find(d => d.name === "JMP").componentKind, "jumper", "binary SchLib preserves jumper");
}

// ------------------------------------------------------------------ 6. No fabricated 50 default rules, SOURCEUNIQUEID, or hidden DESIGNATOR
{
  const src = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1",
    "|RECORD=Component|ID=0|SOURCEDESIGNATOR=TP1|PATTERN=TP|X=10mm|Y=10mm|ROTATION=0|LAYER=TOP|SOURCEUNIQUEID=|NAMEON=FALSE|COMMENTON=FALSE",
    "|RECORD=Pad|COMPONENT=0|NAME=1|LAYER=TOP|X=10mm|Y=10mm|XSIZE=1mm|YSIZE=1mm|HOLESIZE=0mil|SHAPE=ROUND"
  ].join("\r\n") + "\r\n";
  const imp = IO.read("Minimal.PcbDoc", enc(src));
  const proj = {...A.project("Minimal", imp.library), documents: imp.documents};
  const exp = X.exportBoard(proj, proj.documents[0]);
  assert.doesNotMatch(exp.content, /\|RECORD=DXPRule\|/, "zero source/project rules emits zero DXPRule records");
  assert.doesNotMatch(exp.content, /\|SOURCEUNIQUEID=/, "standalone PCB component without SOURCEUNIQUEID does not fabricate one");
  assert.doesNotMatch(exp.content, /\|DESIGNATOR=TRUE/, "NAMEON=FALSE component without designator text does not synthesize hidden DESIGNATOR text");
  const back = IO.read(exp.name, exp.bytes).documents[0];
  assert.equal(back.sourceRules, undefined);
  assert.equal(back.items[0].altiumSourcePath, undefined);
  assert.equal(back.items[0].hiddenBoardLabels, undefined);
}

// ------------------------------------------------------------------ 7. Rule-mode mask/paste expansion on copper Fills/Regions (binary + ASCII -> Gerber)
{
  // Binary PcbDoc with Free Fill on BottomLayer + ExtendedPrimitiveInformation Rule-mode Mask/Paste + Rules6
  const fillGeom = new Uint8Array(37);
  const fdv = new DataView(fillGeom.buffer);
  fillGeom[0] = 32; // Bottom
  fdv.setUint16(3, 0xffff, true);
  fdv.setUint16(7, 0xffff, true);
  fdv.setInt32(13, AR.ticks(10), true);
  fdv.setInt32(17, AR.ticks(10), true);
  fdv.setInt32(21, AR.ticks(12), true);
  fdv.setInt32(25, AR.ticks(11.5), true);
  const fillRec = new Uint8Array(5 + fillGeom.length);
  fillRec[0] = 6;
  new DataView(fillRec.buffer).setUint32(1, fillGeom.length, true);
  fillRec.set(fillGeom, 5);
  const binRule = line => {
    const body = AR.encodeCp1252("|" + line + "\0", true);
    const hdr = new Uint8Array(6 + body.length);
    const dv = new DataView(hdr.buffer);
    dv.setUint16(0, 14, true);
    dv.setUint32(2, body.length, true);
    hdr.set(body, 6);
    return hdr;
  };
  const streams = new Map([
    ["board6/data", propBlock("|VX0=0mm|VY0=0mm|VX1=30mm|VY1=0mm|VX2=30mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1|")],
    ["fills6/data", fillRec],
    ["extendedprimitiveinformation/data", propBlock("|PRIMITIVEINDEX=0|PRIMITIVEOBJECTID=Fill|TYPE=Mask|SOLDERMASKEXPANSIONMODE=Rule|PASTEMASKEXPANSIONMODE=Rule|")],
    ["rules6/data", concat([
      binRule("RULEKIND=SolderMask|NAME=MaskRule|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|EXPANSION=0.1mm"),
      binRule("RULEKIND=PasteMask|NAME=PasteRule|ENABLED=TRUE|PRIORITY=1|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|EXPANSION=0mm")
    ])]
  ]);
  const imp = WafflePCB.read("RuleMaskFill.PcbDoc", streams, null);
  const fill = imp.documents[0].items.find(i => i.kind === "graphic" && i.fill && i.layer === "Bottom");
  assert.ok(fill && near(fill.maskExpansion, 0.1, 1e-5), "Rule-mode solder mask expansion resolved from SolderMask rule");
  assert.ok(near(fill.pasteExpansion, 0, 1e-5), "Rule-mode paste mask expansion resolved from PasteMask rule");
  const proj = {...A.project("RuleMaskFill", imp.library), documents: imp.documents};
  const fab = F.build(proj, proj.documents[0].id, {date});
  const gbs = fab.files.find(f => f.name.endsWith(".GBS")).content;
  const gbp = fab.files.find(f => f.name.endsWith(".GBP")).content;
  assert.match(gbs, /G36\*/, "GBS Gerber contains solder mask opening for Rule-mode copper fill");
  assert.match(gbp, /G36\*/, "GBP Gerber contains solder paste opening for Rule-mode copper fill");
}

// ------------------------------------------------------------------ 8. Octagonal pads (binary, ASCII, full padStack, Gerber X2)
{
  const asciiOct = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=2|LAYER2NAME=Mid1|LAYER2PREV=1|LAYER2NEXT=3|LAYER3NAME=Mid2|LAYER3PREV=2|LAYER3NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=3",
    "|RECORD=Pad|LAYER=MULTILAYER|NAME=1|X=5mm|Y=5mm|XSIZE=1.5mm|YSIZE=1.5mm|HOLESIZE=0.8mm|SHAPE=OCTAGONAL",
    "|RECORD=Pad|LAYER=MULTILAYER|NAME=2|X=10mm|Y=5mm|PADMODE=FullStack|XSTACK0=1.5mm|YSTACK0=1.5mm|SHAPESTACK0=ROUND|XSTACK1=1.3mm|YSTACK1=1.3mm|SHAPESTACK1=OCTAGONAL|XSTACK2=1.3mm|YSTACK2=1.3mm|SHAPESTACK2=OCTAGONAL|XSTACK31=1.5mm|YSTACK31=1.5mm|SHAPESTACK31=ROUND|HOLESIZE=0.6mm|SHAPE=ROUND"
  ].join("\r\n") + "\r\n";
  const imp = IO.read("Octagon.PcbDoc", enc(asciiOct));
  const [p1, p2] = imp.documents[0].items;
  assert.equal(p1.shape, "octagon", "ASCII OCTAGONAL pad imports as octagon");
  assert.equal(p2.padStack["Inner 2"].shape, "octagon", "full-stack Inner 2 octagonal pad preserved");
  assert.equal(AR.padShapeFromAltium(3), "octagon", "binary shape code 3 decodes as octagon");
  const proj = {...A.project("Oct", imp.library), documents: imp.documents};
  const gtl = F.build(proj, proj.documents[0].id, {date}).files.find(f => f.name.endsWith(".GTL")).content;
  assert.match(gtl, /%AMATR\d+\*\r?\n4,1,8,/, "Gerber X2 emits 8-vertex octagon aperture macro instead of rectangle");
  const rt = X.exportBoard(proj, proj.documents[0]);
  assert.ok(!rt.diagnostics.some(m => /reads them as rectangles/.test(m)), "obsolete octagon warning removed");
  assert.equal(IO.read(rt.name, rt.bytes).documents[0].items[0].shape, "octagon", "octagon survives Altium round-trip");
}

// ------------------------------------------------------------------ 9. No-Net internal Split Plane polygons
{
  const splitAscii = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=40mm|VY1=0mm|VX2=40mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=39|LAYER39NAME=Plane1|LAYER39PREV=1|LAYER39NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=39|PLANE1NETNAME=(No Net)",
    "|RECORD=Net|ID=0|NAME=+3.3V",
    "|RECORD=Net|ID=1|NAME=SIG",
    "|RECORD=Polygon|ID=0|LAYER=PLANE1|POLYGONTYPE=Split Plane|NET=0|VX0=1mm|VY0=1mm|VX1=19mm|VY1=1mm|VX2=19mm|VY2=19mm|VX3=1mm|VY3=19mm|VX4=1mm|VY4=1mm",
    "|RECORD=Polygon|ID=1|LAYER=PLANE1|POLYGONTYPE=Split Plane|VX0=21mm|VY0=1mm|VX1=39mm|VY1=1mm|VX2=39mm|VY2=19mm|VX3=21mm|VY3=19mm|VX4=21mm|VY4=1mm",
    "|RECORD=Via|LAYER=MULTILAYER|NET=1|X=30mm|Y=10mm|DIAMETER=0.8mm|HOLESIZE=0.4mm|STARTLAYER=TOP|ENDLAYER=BOTTOM"
  ].join("\r\n") + "\r\n";
  const imp = IO.read("SplitPlanes.PcbDoc", enc(splitAscii));
  const polys = imp.documents[0].items.filter(i => i.kind === "polygon" && i.powerPlane);
  assert.equal(polys.length, 2, "both net-assigned and no-net split plane polygons import");
  const noNet = polys.find(z => z.net === "");
  assert.ok(noNet, "no-net split plane keeps net: ''");
  const proj = {...A.project("Split", imp.library), documents: imp.documents};
  PP.apply(proj.documents[0], new Map(), {project: proj});
  const poured = WaffleCopper.regions(proj.documents[0]).filter(r => r.polygon === noNet.id);
  assert.ok(poured.length >= 1, "no-net split plane pours into editable copper island");
  assert.ok(poured.some(r => r.count >= 2), "no-net split plane clears passing through-via with antipad hole");
}

// ------------------------------------------------------------------ 10. Binary PcbLib & SchLib TOC ordering + empty footprint text
{
  const stepText = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n";
  const defs = [
    {
      id: "d1", name: "LONG_SYMBOL_NAME_FIRST", prefix: "U", value: "A",
      symbol: {pins: [{x: 0, y: 0, number: "1", name: "A"}], shapes: []},
      footprint: {
        name: "LONG_FOOTPRINT_NAME_FIRST",
        pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Top"}],
        shapes: [{kind: "text", x: 0, y: 2, text: "", size: 1, layer: "Mechanical 13"}],
        model3d: {file: "first.step", stepText: stepText + "/*1*/"}
      }
    },
    {
      id: "d2", name: "S", prefix: "U", value: "B",
      symbol: {pins: [{x: 0, y: 0, number: "1", name: "B"}], shapes: []},
      footprint: {
        name: "SHORT",
        pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "round", layer: "Top"}],
        shapes: [],
        model3d: {file: "second.step", stepText: stepText + "/*2*/"}
      }
    }
  ];
  const pcb1 = X.exportPcbLib(defs, {name: "OrderPcb"});
  const pcbRead1 = IO.read(pcb1.name, pcb1.bytes);
  assert.deepEqual(pcbRead1.library.map(d => d.footprint.name), ["LONG_FOOTPRINT_NAME_FIRST", "SHORT"], "PcbLib preserves Library/Data TOC order");
  assert.ok(pcbRead1.library[0].footprint.shapes.some(s => s.kind === "text" && s.text === ""), "empty footprint text preserved through PcbLib round-trip");
  const pcb2 = X.exportPcbLib(pcbRead1.library, {name: "OrderPcb"});
  const pcbRead2 = IO.read(pcb2.name, pcb2.bytes);
  assert.deepEqual(pcbRead2.library.map(d => d.footprint.name), ["LONG_FOOTPRINT_NAME_FIRST", "SHORT"], "PcbLib double round-trip keeps order");

  const sch1 = X.exportSchLib(defs, {name: "OrderSch"});
  const schRead1 = IO.read(sch1.name, sch1.bytes);
  assert.deepEqual(schRead1.library.map(d => d.name), ["LONG_SYMBOL_NAME_FIRST", "S"], "SchLib preserves FileHeader LIBREF TOC order");
}

// ------------------------------------------------------------------ 11. Deterministic UNIQUEIDs & .Harness/.OutJob sidecar handling
{
  const p = A.project("HierUid");
  const root = p.documents.find(d => d.kind === "schematic");
  root.name = "Root";
  const child = A.sheet("schematic", "Sub");
  p.documents.push(child);
  root.items.push(
    {id: "ss-1", kind: "sheetsymbol", x: 10, y: 10, w: 20, h: 15, name: "SUB1", sheet: child.id, entries: [{name: "BUS", side: "right", offset: 5, harnessType: "SPI"}]},
    {id: "hc-1", kind: "harnessconnector", x: 40, y: 10, w: 12, h: 15, harnessType: "SPI", entries: [{name: "MOSI", side: "right", offset: 5}]},
    {id: "sh-1", kind: "signalharness", points: [[30, 15], [40, 15]]},
    {id: "cm-1", kind: "compilemask", x: 60, y: 10, w: 10, h: 10}
  );
  child.items.push({id: "pt-1", kind: "port", x: 10, y: 10, text: "BUS", io: "input", harnessType: "SPI"});
  const exp1 = X.exportProject(p);
  // Simulate Format 2 UUIDv7 remap of all document and item IDs
  const pClone = JSON.parse(JSON.stringify(p));
  pClone.documents.forEach((d, idx) => { d.id = "01990000-0000-7000-8000-00000000000" + idx; });
  pClone.documents[0].items[0].sheet = pClone.documents[2].id;
  for (const d of pClone.documents) for (const it of d.items) it.id = "01990000-item-" + Math.random().toString(36).slice(2);
  const exp2 = X.exportProject(pClone);
  const prj1 = exp1.files.find(f => /\.PrjPcb$/i.test(f.name)).content;
  const prj2 = exp2.files.find(f => /\.PrjPcb$/i.test(f.name)).content;
  assert.equal(prj1, prj2, "PrjPcb DocumentUniqueId stays deterministic across doc.id remaps");
  for (const name of ["Root.SchDoc", "Sub.SchDoc"]) {
    const s1 = exp1.files.find(f => f.name === name).content;
    const s2 = exp2.files.find(f => f.name === name).content;
    assert.equal(s1, s2, name + " UNIQUEIDs stay deterministic across item.id remaps");
  }
  const fidRows = [];
  const sidecar = IO.read("Bus.Harness", enc("SPI=MOSI,MISO"), {fidelity: {add: (...args) => fidRows.push(args)}});
  assert.equal(sidecar.sidecar.kind, "harness");
  assert.equal(fidRows[0][1], "dropped", ".Harness sidecar reported as dropped instead of throwing");
  assert.equal(IO.read("Fab.OutJob", enc("[OutputJobFile]")).sidecar.kind, "outjob");
}

// ------------------------------------------------------------------ 12. Altium .stackup parser (etch, freq, pullback, foil, mils, comma-decimal, adhesive)
{
  const stText = [
    "STACKUPVERSION=1",
    "LAYERSUBSTACK_V8_0ID={MAIN}|LAYERSUBSTACK_V8_0NAME=Rigid|LAYERSUBSTACK_V8_0ISFLEX=FALSE",
    "LAYERSUBSTACK_V8_1ID={FLEX}|LAYERSUBSTACK_V8_1NAME=Flex|LAYERSUBSTACK_V8_1ISFLEX=TRUE",
    "LAYER_V8_0ID={L0}|LAYER_V8_0NAME=Adhesive 1|LAYER_V8_0TYPEID={1A79611A-039D-4D40-A204-53C26C50F8B5}|LAYER_V8_0DIELTYPE=2|LAYER_V8_0DIELHEIGHT=0,025mm|LAYER_V8_0_{MAIN}CONTEXT=0|LAYER_V8_0_{FLEX}CONTEXT=0",
    "LAYER_V8_1ID={L1}|LAYER_V8_1NAME=Top|LAYER_V8_1LAYERID=16777217|LAYER_V8_1COPTHICK=1.4mils|LAYER_V8_1$LSM$PROCESS=ED|LAYER_V8_1_{MAIN}CONTEXT=0|LAYER_V8_1_{FLEX}CONTEXT=0",
    "LAYER_V8_2ID={L2}|LAYER_V8_2NAME=Core 1|LAYER_V8_2TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}|LAYER_V8_2DIELHEIGHT=0,05mm|LAYER_V8_2DIELCONST=3,4|LAYER_V8_2$LSM$MATERIAL.FREQUENCY=1MHz|LAYER_V8_2_{MAIN}CONTEXT=0|LAYER_V8_2_{FLEX}CONTEXT=0",
    "LAYER_V8_3ID={L3}|LAYER_V8_3NAME=GND|LAYER_V8_3TYPEID={F59FAB94-C5ED-467D-94CD-F60A323C5D5B}|LAYER_V8_3COPTHICK=0,035mm|LAYER_V8_3PULLBACKDISTANCE=0.508mm|LAYER_V8_3_{MAIN}CONTEXT=0|LAYER_V8_3_{FLEX}CONTEXT=1",
    "LAYER_V8_4ID={L4}|LAYER_V8_4NAME=Core 2|LAYER_V8_4TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}|LAYER_V8_4DIELHEIGHT=0.1mm|LAYER_V8_4DIELCONST=4.2|LAYER_V8_4_{MAIN}CONTEXT=0|LAYER_V8_4_{FLEX}CONTEXT=1",
    "LAYER_V8_5ID={L5}|LAYER_V8_5NAME=Bottom|LAYER_V8_5LAYERID=16842751|LAYER_V8_5COPTHICK=0,035mm|LAYER_V8_5_{MAIN}CONTEXT=0|LAYER_V8_5_{FLEX}CONTEXT=0",
    "IMPEDANCEPROFILE_V8_0ID={P0}|IMPEDANCEPROFILE_V8_0NAME=D100|IMPEDANCEPROFILE_V8_0TYPE=1|IMPEDANCEPROFILE_V8_0IMPEDANCE=100ohm",
    "TRACEIMPEDANCE_V8_0PROFILEID={P0}|TRACEIMPEDANCE_V8_0LAYERID={L1}|TRACEIMPEDANCE_V8_0WIDTH=4mil|TRACEIMPEDANCE_V8_0GAP=4.5mil|TRACEIMPEDANCE_V8_0ETCH=5|TRACEIMPEDANCE_V8_0DIFFERENTIAL=TRUE"
  ].join("|");
  const parsed = AS.parse(stText);
  const layers = parsed.stackup.layers;
  assert.equal(layers[0].type, "Adhesive", "Adhesive layer with Prepreg TYPEID stays Adhesive");
  assert.equal(parsed.stackup.substacks[0].layers[0].type, "Adhesive", "outer flex Adhesive stays Adhesive (not Coverlay)");
  const top = layers.find(l => l.key === "Top");
  assert.ok(near(top.thickness, 1.4 * 0.0254, 1e-5), "plural mils parsed cleanly");
  assert.equal(top.foil, "ED", "$LSM$PROCESS mapped to foil");
  const core1 = layers.find(l => l.name === "Core 1");
  assert.ok(near(core1.thickness, 0.05, 1e-5) && near(core1.dk, 3.4, 1e-5), "comma-decimal thickness and Dk parsed");
  assert.equal(core1.dkFreq, 0.001, "$LSM$MATERIAL.FREQUENCY 1MHz -> 0.001 GHz");
  const gnd = layers.find(l => l.name === "GND");
  assert.ok(near(gnd.pullback, 0.508, 1e-5), "Plane PULLBACKDISTANCE parsed");
  assert.equal(parsed.stackup.impedanceProfiles[0].layers.Top.etch, 5, "TRACEIMPEDANCE_V8 ETCH parsed");

  // Comma-decimal BENDINGLINE with fold=0
  const flexBoardFields = {
    STACKUPVERSION: "1",
    LAYERSUBSTACK_V8_0ID: "{F}", LAYERSUBSTACK_V8_0NAME: "Flex", LAYERSUBSTACK_V8_0ISFLEX: "TRUE",
    LAYER_V8_0ID: "{A}", LAYER_V8_0NAME: "Top", LAYER_V8_0LAYERID: "16777217", LAYER_V8_0COPTHICK: "0,035mm", "LAYER_V8_0_{F}CONTEXT": "0",
    LAYER_V8_1ID: "{D}", LAYER_V8_1NAME: "PI", LAYER_V8_1DIELHEIGHT: "0,05mm", LAYER_V8_1DIELCONST: "3,4", "LAYER_V8_1_{F}CONTEXT": "0",
    LAYER_V8_2ID: "{B}", LAYER_V8_2NAME: "Bottom", LAYER_V8_2LAYERID: "16842751", LAYER_V8_2COPTHICK: "0,035mm", "LAYER_V8_2_{F}CONTEXT": "0"
  };
  const legacy = {version: 1, drillPairs: [], layers: [
    {type: "Signal", name: "Top", material: "Copper", thickness: 0.035, key: "Top"},
    {type: "Dielectric", name: "PI", material: "PI", dielectric: "Core", thickness: 0.05, dk: 3.4},
    {type: "Signal", name: "Bottom", material: "Copper", thickness: 0.035, key: "Bottom"}
  ]};
  const outline = [[0, 0], [20, 0], [20, -20], [0, -20]];
  const bendRes = AS.board(flexBoardFields, [{
    p: {NAME: "Flex1", LAYERSTACKID: "{F}", BENDINGLINECOUNT: "1", BENDINGLINE0: "90,5;1,5mm;0;10,0mm;0mm;10,0mm;20,0mm"},
    points: outline, holes: 0
  }], legacy, outline);
  assert.ok(bendRes?.stackup?.bends?.length === 1, "comma-decimal bend line preserved");
  assert.equal(bendRes.stackup.bends[0].angle, 90.5);
  assert.equal(bendRes.stackup.bends[0].radius, 1.5);
  assert.equal(bendRes.stackup.bends[0].order, undefined, "fold index 0 normalized to unordered (undefined)");
}

// ------------------------------------------------------------------ 13. Impedance profile & meander drop warnings + DiffPairsRouting base+Top override + drillPairs + Region fixed-point + shift offset + ruleCheckSelection
{
  const p = A.project("BoardFidelity");
  const b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[10, -10], [50, -10], [50, -40], [10, -40]];
  b.stackup = {
    ...WaffleStackup.preset("6"),
    drillPairs: [{from: "Inner 1", to: "Inner 3"}],
    impedanceProfiles: [{id: "prof-1", name: "SE50", type: "single", target: 50, tolerance: 10, layers: {Top: {enabled: true, etch: 0, width: 0.2}}}]
  };
  delete b.stackup.derived;
  b.lengthTuning = {version: 1, groups: [], targets: {}, meanders: [{id: "m1", source: {itemIds: []}}]};
  b.ruleCheckSelection = {batch: ["silkToMask"], online: ["silkToMask", "width"]};
  // Negative off-board graphic to trigger coordinate shift + CW flat region
  b.items.push(
    {id: "off", kind: "graphic", layer: "Silk", width: 0.1, points: [[-100, 100], [-95, 100]]},
    {id: "cw-reg", kind: "graphic", layer: "Top", closed: true, fill: true, width: 0, points: [[15, -15], [15, -20], [25, -20], [25, -15]]},
    {id: "v-blind", kind: "via", x: 30, y: -25, diameter: 0.5, drill: 0.2, fromLayer: "Top", toLayer: "Inner 2", net: "N1"}
  );
  const rules = R.create();
  const dp = rules.list.find(r => r.type === "diffPairsRouting");
  Object.assign(dp, {widthMin: 0.12, widthPreferred: 0.15, widthMax: 0.25, layers: {Top: {widthMin: 0.20, widthPreferred: 0.22, widthMax: 0.30}}});
  R.store(b, p, rules);

  const projExp = X.exportProject(p);
  assert.ok(projExp.diagnostics.some(m => /impedance profile/i.test(m)), "reports dropped impedance profile");
  assert.ok(projExp.diagnostics.some(m => /length-tuning meander/i.test(m)), "reports dropped parametric meander");
  assert.ok(projExp.diagnostics.some(m => /coordinates were shifted/i.test(m)), "reports non-zero board coordinate shift");
  const shifted = units => X.exportProject({...p, units}).diagnostics.find(m => /coordinates were shifted/i.test(m)).match(/\((.*)\)/)[1];
  assert.match(shifted("mil"), /^[\d.-]+ mil, [\d.-]+ mil$/, "a design in mil is told its shift in mil");
  assert.match(shifted("mm"), /^[\d.-]+ mm, [\d.-]+ mm$/);
  assert.ok(Array.isArray(projExp.offset) && (projExp.offset[0] !== 0 || projExp.offset[1] !== 0), "exportProject surfaces board offset");

  const pcbFile1 = projExp.files.find(f => /\.PcbDoc$/i.test(f.name));
  const back1 = IO.read(pcbFile1.name, pcbFile1.bytes).documents[0];
  assert.deepEqual(back1.stackup.drillPairs, [{from: "Inner 1", to: "Inner 3"}], "declared drillPairs neither injects Top-Bottom nor inflates with undeclared blind pairs");
  assert.deepEqual(back1.ruleCheckSelection, {batch: ["silkToMask"], online: ["silkToMask", "width"]}, "ruleCheckSelection survives ASCII round-trip");
  const dpBack = back1.sourceRules.map(l => ARC.fromAltium(l, back1).rule).find(r => r?.type === "diffPairsRouting");
  assert.ok(near(dpBack.widthMin, 0.12, 1e-4), "DiffPairsRouting base widthMin preserved");
  assert.ok(near(dpBack.layers.Top.widthMin, 0.20, 1e-4), "DiffPairsRouting Top widthMin override preserved");

  // Flat Region fixed point: export #1 -> re-import -> export #2 produces identical Region MVX/MVY lines
  const pBack = {...A.project("Back", []), documents: [back1]};
  const pcbFile2 = X.exportBoard(pBack, back1);
  const regLine = s => s.split(/\r?\n/).find(l => l.startsWith("|RECORD=Region|"));
  assert.equal(regLine(pcbFile1.content), regLine(pcbFile2.content), "flat Region MVX/MVY contour is fixed-point invariant");
  // (the outline starts where the design starts it: a plot of the board read back is the plot of the board)
  const start = pts => pts.map(q => q.map(v => +v.toFixed(3)).join()).join(" ");
  const region = d => d.items.find(i => i.fill && i.closed && i.layer === "Top" && i.points.length >= 4).points;
  const drawn = b.items.find(i => i.id === "cw-reg").points, shift = [0, 1].map(k => region(back1)[0][k] - drawn[0][k]);
  assert.equal(start(region(back1).slice(0, 4)), start(drawn.map(q => [q[0] + shift[0], q[1] + shift[1]])), "a region keeps its first vertex");
}

// ------------------------------------------------------------------ 14. Schematic port angles (0, 90, 180, 270) do not short adjacent components
{
  const p = A.project("PortAngles");
  const sch = p.documents.find(d => d.kind === "schematic");
  p.library.push({
    id: "res", name: "R", prefix: "R", value: "10k",
    symbol: {
      pins: [{x: -3.81, y: 0, number: "2", name: "2"}, {x: 3.81, y: 0, number: "1", name: "1"}],
      shapes: [{kind: "path", style: "body", points: [[-3.81, 0], [-2, 0]]}, {kind: "path", style: "body", points: [[2, 0], [3.81, 0]]}]
    }
  });
  // Horizontal resistor centered at (13.81, 0): pin 2 at (10, 0), pin 1 at (17.62, 0)
  sch.items.push(
    {id: "r1", kind: "part", def: "res", ref: "R1", value: "10k", x: 13.81, y: 0, angle: 0},
    {id: "w-l", kind: "wire", points: [[8.73, 0], [10, 0]]},
    {id: "p-l", kind: "port", x: 8.73, y: 0, angle: 180, text: "SIG_A", io: "input"},
    {id: "w-r", kind: "wire", points: [[17.62, 0], [22, 0]]},
    {id: "nl-r", kind: "netlabel", x: 22, y: 0, text: "SIG_B"},
    {id: "w-down", kind: "wire", points: [[5, 20], [5, 25]]},
    {id: "p-down", kind: "port", x: 5, y: 25, angle: 90, text: "DOWN_SIG", io: "output"},
    {id: "w-up", kind: "wire", points: [[30, 20], [30, 25]]},
    {id: "p-up", kind: "port", x: 30, y: 20, angle: 270, text: "UP_SIG", io: "output"}
  );
  const out = X.exportSchematic(p, sch);
  assert.match(out.content, /\|RECORD=18\|STYLE=7\|[^\r\n]*\|NAME=DOWN_SIG\|/, "angle=90 port exports vertical STYLE=7");
  assert.match(out.content, /\|RECORD=18\|STYLE=7\|[^\r\n]*\|NAME=UP_SIG\|/, "angle=270 port exports vertical STYLE=7");
  const back = WaffleSCH.read(out.name, null, out.content);
  const defs = new Map(back.library.map(d => [d.id, d]));
  const conn = A.connectivity(back.documents[0], defs);
  const r1 = back.documents[0].items.find(i => i.kind === "part" && i.ref === "R1");
  const netPin2 = conn.byPin.get(r1.id + "/2"), netPin1 = conn.byPin.get(r1.id + "/1");
  assert.equal(netPin2, "SIG_A", "left-facing port connects cleanly to pin 2");
  assert.equal(netPin1, "SIG_B", "pin 1 remains on SIG_B and is not shorted to SIG_A by left-facing port");
}

// ------------------------------------------------------------------ 15. Multi-instance hierarchical sheets with instanceRefs
{
  const p = A.project("MultiInst");
  const root = p.documents.find(d => d.kind === "schematic");
  root.name = "Top";
  const child = A.sheet("schematic", "Channel");
  p.documents.push(child);
  p.library.push({
    id: "res", name: "R", prefix: "R", value: "1k",
    symbol: {pins: [{x: 0, y: 0, number: "1", name: "1"}], shapes: []}
  });
  root.items.push(
    {id: "sym1", kind: "sheetsymbol", x: 10, y: 10, w: 20, h: 15, name: "CH1", sheet: child.id, entries: []},
    {id: "sym2", kind: "sheetsymbol", x: 40, y: 10, w: 20, h: 15, name: "CH2", sheet: child.id, entries: []}
  );
  child.items.push({
    id: "r-ch", kind: "part", def: "res", ref: "R1", value: "1k", x: 10, y: 10, angle: 0,
    instanceRefs: {sym1: "R101", sym2: "R201"}
  });
  const exp = X.exportProject(p);
  const schFiles = exp.files.filter(f => /\.SchDoc$/i.test(f.name));
  assert.equal(schFiles.length, 3, "expands shared child sheet into 2 per-instance SchDocs plus root");
  const refs = schFiles.flatMap(f => WaffleSCH.read(f.name, null, f.content).documents[0].items.filter(i => i.kind === "part").map(i => i.ref)).sort();
  assert.deepEqual(refs, ["R101", "R201"], "both per-instance designators survive Altium export and re-import");
}

// ------------------------------------------------------------------ 16. Adversarial hardening (backdrill overflow, __proto__ class, altium-rules prototype leak & canonical leading |)
{
  const advPcb = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=2|LAYER2NAME=Mid1|LAYER2PREV=1|LAYER2NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=2|BACKDRILLPAIRCOUNT=1|BACKDRILLPAIR0FROM=Top|BACKDRILLPAIR0TOLAYER=Mid1|BACKDRILLPAIR0STUBMAX=1e308in|BACKDRILLPAIR0DIAMETER=1e309mm",
    "|RECORD=Class|KIND=1|NAME=__proto__|M0=R1",
    "|RECORD=Class|KIND=1|NAME=ValidClass|M0=R1",
    "|RECORD=Via|LAYER=MULTILAYER|X=10mm|Y=10mm|DIAMETER=0.6mm|HOLESIZE=0.3mm|STARTLAYER=TOP|ENDLAYER=BOTTOM|BACKDRILL=TRUE|BACKDRILLFROM=Top|BACKDRILLTOLAYER=MID1|BACKDRILLSTUBMAX=1e308in|BACKDRILLDIAMETER=1e309mm"
  ].join("\r\n") + "\r\n";
  const imp = WafflePCB.read("Adv.PcbDoc", null, advPcb);
  const doc = imp.documents[0];
  assert.equal(doc.stackup.backdrillPairs[0].stubMax, undefined, "overflowing backdrillPair stubMax does not leak Infinity");
  assert.equal(doc.stackup.backdrillPairs[0].diameter, undefined, "overflowing backdrillPair diameter does not leak Infinity");
  const via = doc.items.find(i => i.kind === "via");
  assert.equal(via.backdrill.stubMax, 0, "overflowing via backdrill stubMax does not leak Infinity");
  assert.equal(via.backdrill.diameter, undefined, "overflowing via backdrill diameter does not leak Infinity");
  assert.equal(Object.getPrototypeOf(doc.componentClasses), Object.prototype, "__proto__ class does not corrupt componentClasses prototype");
  assert.deepEqual(Object.keys(doc.componentClasses), ["ValidClass"], "__proto__ class cleanly dropped while valid class kept");

  const badScope = WaffleAltiumRules.describe("|RECORD=Rule|RULEKIND=Clearance|SCOPE1COUNT=1|SCOPE1_0_KIND=constructor|SCOPE1_0_VALUE=VCC|");
  assert.equal(badScope.first, "Legacy scope 1 (unrecognised selector)", "constructor selector does not leak Object.prototype.constructor");
  assert.ok(!badScope.first.includes("native code"));
  const badKind = WaffleAltiumRules.describe("|RECORD=Rule|RULEKIND=constructor|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|");
  assert.equal(badKind.candidate, null, "constructor RULEKIND does not match limits prototype");
  const ledPipe = "|RULEKIND=Width|NAME=W|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|MINLIMIT=6.0e0mils";
  assert.deepEqual(WaffleAltiumRules.read(enc(WaffleAltiumRules.write([ledPipe]))), [ledPipe.slice(1)], "leading | canonicalizes cleanly through write -> read");
  assert.ok(near(WaffleAltiumRules.describe(ledPipe).candidate.value, 6 * 0.0254, 1e-6), "scientific notation & plural mils parsed in altium-rules minimum()");
}

// ------------------------------------------------------------------ 17. Review regressions (zeroPads net/planeVoid, multi-instance colliding/Repeat/3-level, doc.rules, V8 pullback, sci ticks bend, legacy mask scope, inactive->hidden caption)
{
  // 17a. zeroPads must not steal mismatched-net or netted copper regions (nor promote planeVoid)
  const mismatchPcb = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=30mm|VY1=0mm|VX2=30mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1",
    "|RECORD=Net|ID=0|NAME=GND",
    "|RECORD=Net|ID=1|NAME=SIG_A",
    "|RECORD=Region|NET=0|LAYER=BOTTOM|V7_LAYER=BOTTOM|KIND=0|SUBPOLYINDEX=-1|ISBOARDCUTOUT=FALSE|MAINCONTOURVERTEXCOUNT=4|MVX0=5511811|MVY0=3543307|MVX1=6299213|MVY1=3543307|MVX2=6299213|MVY2=4330709|MVX3=5511811|MVY3=4330709|HOLECOUNT=0",
    "|RECORD=Pad|NET=1|NAME=P1|LAYER=BOTTOM|X=15mm|Y=10mm|XSIZE=0mil|YSIZE=0mil|HOLESIZE=0mil|SHAPE=ROUND",
    "|RECORD=Region|NET=0|LAYER=TOP|V7_LAYER=TOP|KIND=0|SUBPOLYINDEX=-1|ISBOARDCUTOUT=FALSE|MAINCONTOURVERTEXCOUNT=4|MVX0=1574803|MVY0=1574803|MVX1=2362205|MVY1=1574803|MVX2=2362205|MVY2=2362205|MVX3=1574803|MVY3=2362205|HOLECOUNT=0",
    "|RECORD=Pad|NAME=P2|LAYER=TOP|X=5mm|Y=5mm|XSIZE=0mil|YSIZE=0mil|HOLESIZE=0mil|SHAPE=ROUND"
  ].join("\r\n") + "\r\n";
  const mmImp = WafflePCB.read("MismatchZero.PcbDoc", null, mismatchPcb);
  const mmDoc = mmImp.documents[0];
  const gndRegs = mmDoc.items.filter(i => i.kind === "graphic" && i.fill && i.net === "GND");
  assert.equal(gndRegs.length, 2, "mismatched-net and no-net zero-size pads never steal or re-net GND copper regions");
  const p1 = mmDoc.items.find(i => i.kind === "pad" && i.number === "P1");
  const p2 = mmDoc.items.find(i => i.kind === "pad" && i.number === "P2");
  assert.equal(p1.net, "SIG_A");
  assert.equal(p1.shape, "round", "mismatched-net 0x0 pad falls back to minimal anchor");
  assert.equal(p2.shape, "round", "no-net 0x0 pad falls back to minimal anchor");

  // Also ensure a 0x0 pad on Inner 1 never promotes a negative-plane planeVoid fill (renumbered to Inner 1) into positive copper
  const pvPcb = [
    "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=30mm|VY1=0mm|VX2=30mm|VY2=30mm|VX3=0mm|VY3=30mm|LAYER1NAME=Top|LAYER1NEXT=39|LAYER39NAME=GND|LAYER39PREV=1|LAYER39NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=39",
    "|RECORD=Fill|LAYER=PLANE1|X1=8mm|Y1=8mm|X2=12mm|Y2=12mm|ROTATION=0",
    "|RECORD=Pad|NAME=PV1|LAYER=MID1|X=10mm|Y=10mm|XSIZE=0mm|YSIZE=0mm|HOLESIZE=0mm|TOPSHAPE=RECTANGLE"
  ].join("\r\n") + "\r\n";
  const pvDoc = WafflePCB.read("PlaneVoidZeroPad.PcbDoc", null, pvPcb).documents[0];
  const pvFill = pvDoc.items.find(i => i.kind === "graphic" && i.planeVoid);
  const pvPad = pvDoc.items.find(i => i.kind === "pad" && i.number === "PV1");
  assert.ok(pvFill, "negative-plane fill remains a planeVoid graphic");
  assert.equal(pvPad.shape, "round", "0x0 pad never promotes a planeVoid into positive copper");

  // 17b. Multi-instance colliding labels ("CH 1" vs "CH_1"), Repeat() channels, and 3-level nested hierarchy
  const rec33Files = content => [...content.matchAll(/\|RECORD=33\|[^\r\n]*\|TEXT=([^|\r\n]+)/g)].map(m => m[1]);
  const resDef = {id: "res", name: "R", prefix: "R", value: "1k", symbol: {pins: [{x: 0, y: 0, number: "1", name: "1"}], shapes: []}};

  // Colliding labels
  {
    const p = A.project("CollideInst");
    const root = p.documents.find(d => d.kind === "schematic"); root.name = "Root";
    const child = A.sheet("schematic", "Sub");
    p.documents.push(child); p.library.push(resDef);
    root.items.push(
      {id: "s1", kind: "sheetsymbol", x: 10, y: 10, w: 20, h: 15, name: "CH 1", sheet: child.id, entries: []},
      {id: "s2", kind: "sheetsymbol", x: 40, y: 10, w: 20, h: 15, name: "CH_1", sheet: child.id, entries: []}
    );
    child.items.push({id: "r1", kind: "part", def: "res", ref: "R1", value: "1k", x: 10, y: 10, angle: 0, instanceRefs: {s1: "R11", s2: "R12"}});
    const exp = X.exportProject(p);
    const rootFile = exp.files.find(f => f.name === "Root.SchDoc");
    const linked = rec33Files(rootFile.content);
    const emitted = new Set(exp.files.filter(f => /\.SchDoc$/i.test(f.name)).map(f => f.name));
    assert.equal(new Set(linked).size, 2, "colliding labels disambiguate to 2 distinct RECORD=33 filenames");
    for (const f of linked) assert.ok(emitted.has(f), "RECORD=33 target " + f + " exists in exported files");
    assert.equal(emitted.size, 3, "zero orphaned sheets");
  }

  // Repeat() channel symbol stays single-sheet (no orphaned sheets)
  {
    const p = A.project("RepeatInst");
    const root = p.documents.find(d => d.kind === "schematic"); root.name = "Root";
    const stage = A.sheet("schematic", "Stage");
    p.documents.push(stage); p.library.push(resDef);
    root.items.push({id: "rep1", kind: "sheetsymbol", x: 10, y: 10, w: 20, h: 15, name: "Repeat(CH,1,2)", sheet: stage.id, entries: []});
    stage.items.push({id: "r1", kind: "part", def: "res", ref: "R1", value: "1k", x: 10, y: 10, angle: 0, instanceRefs: {"rep1#0": "R101", "rep1#1": "R102"}});
    const exp = X.exportProject(p);
    const schFiles = exp.files.filter(f => /\.SchDoc$/i.test(f.name));
    assert.equal(schFiles.length, 2, "Repeat() channel keeps single Stage.SchDoc without orphaning sheets");
    assert.deepEqual(rec33Files(exp.files.find(f => f.name === "Root.SchDoc").content), ["Stage.SchDoc"]);
    assert.ok(exp.diagnostics.some(m => /Repeat\(\)/.test(m)), "emits clear diagnostic for Repeat() multi-channel sheet");
  }

  // 3-level nested hierarchy: Root -> Mid x2 -> Leaf x2 per Mid (4 leaf instances)
  {
    const p = A.project("Nested3");
    const root = p.documents.find(d => d.kind === "schematic"); root.name = "Root";
    const mid = A.sheet("schematic", "Mid");
    const leaf = A.sheet("schematic", "Leaf");
    p.documents.push(mid, leaf); p.library.push(resDef);
    root.items.push(
      {id: "m1", kind: "sheetsymbol", x: 10, y: 10, w: 20, h: 15, name: "M1", sheet: mid.id, entries: []},
      {id: "m2", kind: "sheetsymbol", x: 40, y: 10, w: 20, h: 15, name: "M2", sheet: mid.id, entries: []}
    );
    mid.items.push(
      {id: "l1", kind: "sheetsymbol", x: 10, y: 10, w: 20, h: 15, name: "L1", sheet: leaf.id, entries: []},
      {id: "l2", kind: "sheetsymbol", x: 40, y: 10, w: 20, h: 15, name: "L2", sheet: leaf.id, entries: []}
    );
    leaf.items.push({
      id: "r-leaf", kind: "part", def: "res", ref: "R1", value: "1k", x: 10, y: 10, angle: 0,
      instanceRefs: {
        [root.id + "/m1/l1"]: "R101",
        [root.id + "/m1/l2"]: "R102",
        [root.id + "/m2/l1"]: "R201",
        [root.id + "/m2/l2"]: "R202"
      }
    });
    const exp = X.exportProject(p);
    const byName = new Map(exp.files.filter(f => /\.SchDoc$/i.test(f.name)).map(f => [f.name, f.content]));
    assert.equal(byName.size, 7, "3-level hierarchy emits Root + 2 Mid + 4 Leaf SchDocs");
    const midLinks = rec33Files(byName.get("Root.SchDoc"));
    assert.equal(new Set(midLinks).size, 2, "Root links to 2 distinct Mid sheets");
    const allLeafLinks = midLinks.flatMap(mf => {
      assert.ok(byName.has(mf), "Mid sheet " + mf + " exists");
      return rec33Files(byName.get(mf));
    });
    assert.equal(new Set(allLeafLinks).size, 4, "2 Mid sheets link to 4 distinct Leaf sheets with zero orphans");
    const leafRefs = allLeafLinks.map(lf => {
      assert.ok(byName.has(lf), "Leaf sheet " + lf + " exists");
      return WaffleSCH.read(lf, null, byName.get(lf)).documents[0].items.find(i => i.kind === "part").ref;
    }).sort();
    assert.deepEqual(leafRefs, ["R101", "R102", "R201", "R202"], "all 4 3-level nested leaf designators survive round-trip");
  }

  // 17c. Standalone/copied board carrying doc.rules exports DXPRule records
  {
    const p = A.project("CopyRules");
    const copy = A.sheet("pcb", "CopyBoard");
    copy.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
    copy.rules = R.create();
    const out = X.exportBoard(p, copy);
    assert.match(out.content, /\|RECORD=DXPRule\|/, "board carrying doc.rules exports DXPRule records");
  }

  // 17d. board() preserves V8 LAYER_V8_*PULLBACKDISTANCE when legacy pullback is absent & handles scientific-notation ticks in BENDINGLINE
  {
    const fields = {
      STACKUPVERSION: "1",
      LAYERSUBSTACK_V8_0ID: "{R}", LAYERSUBSTACK_V8_0NAME: "Rigid", LAYERSUBSTACK_V8_0ISFLEX: "FALSE",
      LAYERSUBSTACK_V8_1ID: "{F}", LAYERSUBSTACK_V8_1NAME: "Flex", LAYERSUBSTACK_V8_1ISFLEX: "TRUE",
      LAYER_V8_0ID: "{L0}", LAYER_V8_0NAME: "Top", LAYER_V8_0LAYERID: "16777217", LAYER_V8_0COPTHICK: "0.035mm", "LAYER_V8_0_{R}CONTEXT": "0", "LAYER_V8_0_{F}CONTEXT": "0",
      LAYER_V8_1ID: "{L1}", LAYER_V8_1NAME: "D1", LAYER_V8_1DIELHEIGHT: "0.1mm", LAYER_V8_1DIELCONST: "4.2", "LAYER_V8_1_{R}CONTEXT": "0", "LAYER_V8_1_{F}CONTEXT": "0",
      LAYER_V8_2ID: "{L2}", LAYER_V8_2NAME: "GND", LAYER_V8_2TYPEID: "{F59FAB94-C5ED-467D-94CD-F60A323C5D5B}", LAYER_V8_2COPTHICK: "0.035mm", LAYER_V8_2PULLBACKDISTANCE: "0.508mm", "LAYER_V8_2_{R}CONTEXT": "0", "LAYER_V8_2_{F}CONTEXT": "1",
      LAYER_V8_3ID: "{L3}", LAYER_V8_3NAME: "D2", LAYER_V8_3DIELHEIGHT: "0.1mm", LAYER_V8_3DIELCONST: "4.2", "LAYER_V8_3_{R}CONTEXT": "0", "LAYER_V8_3_{F}CONTEXT": "1",
      LAYER_V8_4ID: "{L4}", LAYER_V8_4NAME: "Bottom", LAYER_V8_4LAYERID: "16842751", LAYER_V8_4COPTHICK: "0.035mm", "LAYER_V8_4_{R}CONTEXT": "0", "LAYER_V8_4_{F}CONTEXT": "0"
    };
    const legacy = {version: 1, drillPairs: [], layers: [
      {type: "Signal", name: "Top", material: "Copper", thickness: 0.035, key: "Top"},
      {type: "Dielectric", name: "D1", material: "FR-4", dielectric: "Core", thickness: 0.1, dk: 4.2},
      {type: "Plane", name: "GND", material: "Copper", thickness: 0.035, key: "Inner 1"},
      {type: "Dielectric", name: "D2", material: "FR-4", dielectric: "Core", thickness: 0.1, dk: 4.2},
      {type: "Signal", name: "Bottom", material: "Copper", thickness: 0.035, key: "Bottom"}
    ]};
    const outline = [[0, 0], [40, 0], [40, -20], [0, -20]];
    const rigidOutline = [[0, 0], [20, 0], [20, -20], [0, -20]];
    const flexOutline = [[20, 0], [40, 0], [40, -20], [20, -20]];
    const res = AS.board(fields, [
      {p: {NAME: "Rigid1", LAYERSTACKID: "{R}"}, points: rigidOutline, holes: 0},
      {p: {NAME: "Flex1", LAYERSTACKID: "{F}", BENDINGLINECOUNT: "1", BENDINGLINE0: "90;1e6;1;3937008;0;3937008;7874016"}, points: flexOutline, holes: 0}
    ], legacy, outline);
    const gnd = res.stackup.layers.find(l => l.key === "Inner 1");
    assert.ok(near(gnd.pullback, 0.508, 1e-5), "board() preserves V8 PULLBACKDISTANCE when legacy pullback is absent");
    assert.equal(res.stackup.bends.length, 1, "scientific-notation ticks in BENDINGLINE preserved");
    assert.ok(near(res.stackup.bends[0].radius, 2.54, 1e-4), "1e6 ticks decoded as 2.54 mm radius (not 1e6 mm)");
  }

  // 17e. applyRuleMasks skips legacy Net-scoped SolderMask rules when resolving global Rule-mode expansion
  {
    const legacyMaskPcb = [
      "|RECORD=Board|VERSION=5.00|VX0=0mm|VY0=0mm|VX1=20mm|VY1=0mm|VX2=20mm|VY2=20mm|VX3=0mm|VY3=20mm|LAYER1NAME=Top|LAYER1NEXT=32|LAYER32NAME=Bottom|LAYER32PREV=1",
      "|RECORD=Rule|RULEKIND=SolderMask|NAME=VCCMask|ENABLED=TRUE|PRIORITY=1|SCOPE1COUNT=1|SCOPE1_0_KIND=Net|SCOPE1_0_VALUE=VCC|SCOPE2COUNT=1|SCOPE2_0_KIND=Board|EXPANSION=0.5mm",
      "|RECORD=DXPRule|RULEKIND=SolderMask|NAME=GlobalMask|ENABLED=TRUE|PRIORITY=2|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|EXPANSION=0.1mm",
      "|RECORD=Fill|LAYER=TOP|X1=5mm|Y1=5mm|X2=7mm|Y2=7mm|ROTATION=0|SOLDERMASKEXPANSIONMODE=Rule"
    ].join("\r\n") + "\r\n";
    const imp = WafflePCB.read("LegacyMaskScope.PcbDoc", null, legacyMaskPcb);
    const fill = imp.documents[0].items.find(i => i.kind === "graphic" && i.fill);
    assert.ok(near(fill.maskExpansion, 0.1, 1e-5), "legacy Net-scoped priority-1 SolderMask rule ignored in favor of global 0.1 mm rule");
  }

  // 17f. sch-import removes stale inactive-part visible caption & resets showValue when superseded by hidden exact-part RECORD=41
  {
    const schAscii = [
      "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=7",
      "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial|SYSTEMFONT=1",
      "|RECORD=1|LIBREFERENCE=OPAMP|PARTCOUNT=3|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100|OWNERPARTID=-1",
      "|RECORD=34|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=100|LOCATION.Y=120|TEXT=U1|NAME=Designator",
      "|RECORD=41|OWNERINDEX=1|OWNERPARTID=2|LOCATION.X=100|LOCATION.Y=90|ISHIDDEN=F|TEXT=OLD_MFR|NAME=Manufacturer",
      "|RECORD=41|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=100|LOCATION.Y=90|ISHIDDEN=T|TEXT=NEW_MFR|NAME=Manufacturer",
      "|RECORD=41|OWNERINDEX=1|OWNERPARTID=2|LOCATION.X=100|LOCATION.Y=80|ISHIDDEN=F|TEXT=OLD_VAL|NAME=Comment",
      "|RECORD=41|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=100|LOCATION.Y=80|ISHIDDEN=T|TEXT=NEW_VAL|NAME=Comment"
    ].join("\r\n") + "\r\n";
    const imp = WaffleSCH.read("CaptionOverride.SchDoc", null, schAscii);
    const part = imp.documents[0].items.find(i => i.kind === "part");
    const def = imp.library.find(d => d.id === part.def);
    assert.equal(def.parameters.Manufacturer, "NEW_MFR");
    assert.equal(part.paramShow, undefined, "stale inactive-part visible caption removed when exact-part record is hidden");
    assert.equal(part.value, "NEW_VAL");
    assert.equal(part.showValue, false, "showValue reset to false when hidden exact-part Comment supersedes inactive-part visible Comment");
  }
}

console.log("PASS Altium codecs systemic regression suite (17/17 groups)");
