"use strict";
// Altium SWAPIDPART part/gate-swap groups (Closes #224, Part of #239 / #319):
//   1. parseSwapIdPart / formatSwapIdPart helpers across separators (¦&¦, Ž&Ž, |&|), empty and "0" placeholders.
//   2. Binary SchLib TPin readBinaryPin / writeBinaryPin codec round-trip.
//   3. ASCII .SchDoc import, symbol deduplication, and Altium ASCII .SchDoc export round-trip.
//   4. Binary .SchDoc (CFB) with %UTF8% / CP1252 SWAPIDPART + schematic census verification (held / outside / lost).
//   5. Binary .SchLib export & re-import round-trip (binary TPin + non-CP1252 text fallback + De Morgan).
//   6. Real fixture PiDP11IOExpander.SchDoc (61 placeholder SWAPIDPART records -> no partSwapGroup, census outside=61).
//   7. EAGLE multi-gate swaplevel preservation and KiCad clean export + diagnostic note.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../..");
require("../e2e/modules.cjs").load(root);

const C = require("../e2e/census-altium-sch.cjs");
const A = Waffle, AR = WaffleAltiumRecords, X = WaffleAltiumExport;

// ------------------------------------------------------------------ 1. parseSwapIdPart / formatSwapIdPart
{
  // Empty and "0" placeholders produce null
  for (const raw of [
    null, undefined, "", "   ", "0", " 0 ",
    "\u00a6&\u00a6", "\u00a6&\u00a61", "\u00a6&\u00a60",
    "\u017d&\u017d", "\u017d&\u017d1",
    "|&|", "|&|1",
    "0\u00a6&\u00a6", "0\u00a6&\u00a60", "0\u00a6&\u00a61",
    "0\u017d&\u017d1", "0|&|1", " 0 |&| 2 "
  ]) {
    assert.equal(AR.parseSwapIdPart(raw), null, "placeholder should parse as null: " + JSON.stringify(raw));
  }

  // Real groups across separator variants
  assert.deepEqual(AR.parseSwapIdPart("1\u00a6&\u00a62"), {group: "1", seq: "2"});
  assert.deepEqual(AR.parseSwapIdPart("G1\u00a6&\u00a6"), {group: "G1", seq: ""});
  assert.deepEqual(AR.parseSwapIdPart("A\u017d&\u017d3"), {group: "A", seq: "3"});
  assert.deepEqual(AR.parseSwapIdPart("A|&|3"), {group: "A", seq: "3"});
  assert.deepEqual(AR.parseSwapIdPart(" GATE_A |&| "), {group: "GATE_A", seq: ""});
  assert.deepEqual(AR.parseSwapIdPart("1"), {group: "1", seq: ""});
  assert.deepEqual(AR.parseSwapIdPart("\u03a9\u00a6&\u00a62"), {group: "\u03a9", seq: "2"});

  // formatSwapIdPart
  assert.equal(AR.formatSwapIdPart(null, "1"), "");
  assert.equal(AR.formatSwapIdPart("", "1"), "");
  assert.equal(AR.formatSwapIdPart("0", "1"), "");
  assert.equal(AR.formatSwapIdPart(" 0 ", ""), "");
  assert.equal(AR.formatSwapIdPart("G1", "2"), "G1\u00a6&\u00a62");
  assert.equal(AR.formatSwapIdPart("G1", ""), "G1\u00a6&\u00a6");
  assert.equal(AR.formatSwapIdPart("G1", null), "G1\u00a6&\u00a6");
  assert.equal(AR.formatSwapIdPart("G1", "2", "|"), "G1|&|2");
  assert.equal(AR.formatSwapIdPart("G1", "", "|"), "G1|&|");
}

// ------------------------------------------------------------------ 2. Binary TPin readBinaryPin / writeBinaryPin
{
  const withBoth = AR.writeBinaryPin({
    ownerPartId: 1, displayMode: 0, electrical: 0, conglomerate: 24,
    lengthDxp: 20, xDxp: -10, yDxp: 10, color: 0, name: "IN+", designator: "1",
    swapIdPin: "IN", swapIdPart: "G1|&|2"
  });
  const parsedBoth = AR.readBinaryPin(withBoth);
  assert.equal(parsedBoth.SWAPIDPIN, "IN");
  assert.equal(parsedBoth.SWAPIDPART, "G1|&|2");
  assert.deepEqual(AR.parseSwapIdPart(parsedBoth.SWAPIDPART), {group: "G1", seq: "2"});

  const withPartOnly = AR.writeBinaryPin({
    ownerPartId: 2, displayMode: 0, electrical: 2, conglomerate: 24,
    lengthDxp: 20, xDxp: 10, yDxp: 0, color: 0, name: "OUT", designator: "3",
    swapIdPin: "", swapIdPart: "A|&|"
  });
  const parsedPartOnly = AR.readBinaryPin(withPartOnly);
  assert.equal(parsedPartOnly.SWAPIDPIN, undefined);
  assert.equal(parsedPartOnly.SWAPIDPART, "A|&|");

  // Placeholder swapIdPart in binary TPin is ignored
  const withPlaceholder = AR.writeBinaryPin({
    ownerPartId: 1, displayMode: 0, electrical: 4, conglomerate: 24,
    lengthDxp: 10, xDxp: 0, yDxp: 0, color: 0, name: "P", designator: "4",
    swapIdPin: "0", swapIdPart: "0|&|1"
  });
  const parsedPlaceholder = AR.readBinaryPin(withPlaceholder);
  assert.equal(parsedPlaceholder.SWAPIDPIN, undefined);
  assert.equal(parsedPlaceholder.SWAPIDPART, undefined);

  // Omitting swapIdPart produces identical empty trailing byte
  const withNone = AR.writeBinaryPin({
    ownerPartId: 1, displayMode: 0, electrical: 4, conglomerate: 24,
    lengthDxp: 10, xDxp: 0, yDxp: 0, color: 0, name: "P", designator: "5"
  });
  const parsedNone = AR.readBinaryPin(withNone);
  assert.equal(parsedNone.SWAPIDPART, undefined);
  assert.equal(withNone[withNone.length - 1], 0);
  assert.equal(withNone[withNone.length - 2], 0);
  assert.equal(withNone[withNone.length - 3], 0);
}

// ------------------------------------------------------------------ 3. ASCII .SchDoc import, dedup, and export round-trip
{
  const ascii = [
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=14",
    "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial|SHEETSTYLE=0",
    // Component U1: pins with SWAPIDPART variants + placeholders
    "|RECORD=1|LIBREFERENCE=DUAL_OP|PARTCOUNT=3|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100|UNIQUEID=COMP0001",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=0|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=90|LOCATION.Y=105|NAME=IN+|DESIGNATOR=1|SWAPIDPIN=IN|SWAPIDPART=G1\u00a6&\u00a61",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=0|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=90|LOCATION.Y=95|NAME=IN-|DESIGNATOR=2|SWAPIDPIN=IN|SWAPIDPART=G1\u017d&\u017d2",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=2|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=110|LOCATION.Y=100|NAME=OUT|DESIGNATOR=3|SWAPIDPART=G1\u00a6&\u00a6|PINDEFINEDFUNCTIONSCOUNT=3|PINDEFINEDFUNCTION1=OUT|PINDEFINEDFUNCTION2=ALERT|PINDEFINEDFUNCTION3=SHDN",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=7|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=100|LOCATION.Y=110|NAME=VCC|DESIGNATOR=8|SWAPIDPART=\u00a6&\u00a61",
    "|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=7|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=100|LOCATION.Y=90|NAME=GND|DESIGNATOR=4|SWAPIDPART=0\u00a6&\u00a61",
    "|RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=100|LOCATION.Y=120|TEXT=U1|NAME=Designator",
    // Second component with identical geometry/name but different SWAPIDPART -> must NOT collide in library dedup
    "|RECORD=1|LIBREFERENCE=DUAL_OP|PARTCOUNT=3|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=200|LOCATION.Y=100|UNIQUEID=COMP0002",
    "|RECORD=2|OWNERINDEX=8|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=0|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=190|LOCATION.Y=105|NAME=IN+|DESIGNATOR=1|SWAPIDPIN=IN|SWAPIDPART=G2\u00a6&\u00a61",
    "|RECORD=2|OWNERINDEX=8|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=0|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=190|LOCATION.Y=95|NAME=IN-|DESIGNATOR=2|SWAPIDPIN=IN|SWAPIDPART=G2\u00a6&\u00a62",
    "|RECORD=2|OWNERINDEX=8|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=2|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=210|LOCATION.Y=100|NAME=OUT|DESIGNATOR=3|SWAPIDPART=G2\u00a6&\u00a6",
    "|RECORD=2|OWNERINDEX=8|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=7|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=200|LOCATION.Y=110|NAME=VCC|DESIGNATOR=8|SWAPIDPART=\u00a6&\u00a6",
    "|RECORD=2|OWNERINDEX=8|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=7|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=200|LOCATION.Y=90|NAME=GND|DESIGNATOR=4|SWAPIDPART=0\u00a6&\u00a60",
    "|RECORD=34|OWNERINDEX=8|OWNERPARTID=-1|LOCATION.X=200|LOCATION.Y=120|TEXT=U2|NAME=Designator"
  ].join("\r\n");

  const imported = WaffleSCH.read("SwapPart.SchDoc", null, ascii);
  assert.equal(imported.library.length, 2, "components with different SWAPIDPART do not collide in symbol dedup");
  const doc = imported.documents[0];
  const u1 = doc.items.find(i => i.kind === "part" && i.ref === "U1");
  const u2 = doc.items.find(i => i.kind === "part" && i.ref === "U2");
  const d1 = imported.library.find(d => d.id === u1.def);
  const d2 = imported.library.find(d => d.id === u2.def);
  const pin = (def, num) => def.symbol.pins.find(p => p.number === num);

  assert.equal(pin(d1, "1").swapGroup, "IN");
  assert.equal(pin(d1, "1").partSwapGroup, "G1");
  assert.equal(pin(d1, "1").partSwapSeq, "1");
  assert.equal(pin(d1, "2").partSwapGroup, "G1");
  assert.equal(pin(d1, "2").partSwapSeq, "2");
  assert.equal(pin(d1, "3").partSwapGroup, "G1");
  assert.equal(pin(d1, "3").partSwapSeq, undefined, "empty sequence omitted");
  assert.equal(pin(d1, "8").partSwapGroup, undefined, "empty group ¦&¦1 ignored");
  assert.equal(pin(d1, "8").partSwapSeq, undefined);
  assert.equal(pin(d1, "4").partSwapGroup, undefined, "zero group 0¦&¦1 ignored");
  assert.equal(pin(d1, "4").partSwapSeq, undefined);
  assert.equal(pin(d2, "1").partSwapGroup, "G2");
  assert.equal(pin(d2, "1").partSwapSeq, "1");

  // Export to Altium ASCII .SchDoc and re-import
  const proj = A.project("SwapPartRoundTrip", imported.library);
  proj.documents = imported.documents;
  const exported = X.exportSchematic(proj, doc);
  const pinLines = exported.content.split("\r\n").filter(l => /^\|RECORD=2\|/.test(l));
  assert.ok(pinLines.some(l => l.includes("|DESIGNATOR=1|") && l.includes("|SWAPIDPIN=IN|SWAPIDPART=G1\u00a6&\u00a61")), "pin 1 exports SWAPIDPART=G1¦&¦1");
  assert.ok(pinLines.some(l => l.includes("|DESIGNATOR=2|") && l.includes("|SWAPIDPART=G1\u00a6&\u00a62")), "pin 2 exports SWAPIDPART=G1¦&¦2");
  assert.ok(pinLines.some(l => l.includes("|DESIGNATOR=3|") && l.includes("|SWAPIDPART=G1\u00a6&\u00a6")), "pin 3 exports SWAPIDPART=G1¦&¦");
  for (const l of pinLines.filter(x => x.includes("|DESIGNATOR=8|") || x.includes("|DESIGNATOR=4|"))) {
    assert.ok(!l.includes("SWAPIDPART="), "placeholder pins omit SWAPIDPART on export: " + l);
  }

  const reRead = WaffleAltiumIO.read(exported.name, exported.bytes);
  const reDoc = reRead.documents[0];
  const reU1 = reDoc.items.find(i => i.kind === "part" && i.ref === "U1");
  const reD1 = reRead.library.find(d => d.id === reU1.def);
  assert.equal(pin(reD1, "1").partSwapGroup, "G1");
  assert.equal(pin(reD1, "1").partSwapSeq, "1");
  assert.equal(pin(reD1, "2").partSwapGroup, "G1");
  assert.equal(pin(reD1, "2").partSwapSeq, "2");
  assert.equal(pin(reD1, "3").partSwapGroup, "G1");
  assert.equal(pin(reD1, "3").partSwapSeq, undefined);
  // The functions of a pin that its name leaves out are its alternates, in an import and after an export.
  assert.deepEqual([d1, reD1].map(d => pin(d, "3").alternates), [["ALERT", "SHDN"], ["ALERT", "SHDN"]]);
  assert.equal(pin(reD1, "8").partSwapGroup, undefined);
  assert.equal(pin(reD1, "4").partSwapGroup, undefined);
}

// ------------------------------------------------------------------ 4. Binary .SchDoc (CFB) + Schematic Census
{
  const encUtf8 = new TextEncoder();
  // Build raw binary frames matching real Altium Designer %UTF8% + CP1252 twin layout (like PiDP11IOExpander.SchDoc)
  function rawFrame(bytes) {
    const out = new Uint8Array(bytes.length + 1);
    out.set(bytes, 0);
    return AR.binaryFrame(out, 0);
  }
  const utf8TwinPin = AR.concatBytes([
    AR.encodeCp1252("|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=0|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=90|LOCATION.Y=105|NAME=A|DESIGNATOR=1|%UTF8%SwapIDPart="),
    encUtf8.encode("G1\u00a6&\u00a62"),
    AR.encodeCp1252("|||SwapIDPart="),
    new Uint8Array([0x47, 0x31, 0x8e, 0x26, 0x8e, 0x32]) // G1 + 0x8E & 0x8E + 2
  ]);
  const cp1252OnlyPin = AR.concatBytes([
    AR.encodeCp1252("|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=0|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=90|LOCATION.Y=95|NAME=B|DESIGNATOR=2|SwapIDPart="),
    new Uint8Array([0x47, 0x32, 0x8e, 0x26, 0x8e, 0x33]) // G2 + 0x8E & 0x8E + 3
  ]);
  const groupOnlyPin = AR.encodeCp1252("|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=2|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=110|LOCATION.Y=100|NAME=Y|DESIGNATOR=3|SwapIDPart=G3\u00a6&\u00a6");
  const emptyPlaceholderPin = AR.concatBytes([
    AR.encodeCp1252("|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=7|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=100|LOCATION.Y=110|NAME=VCC|DESIGNATOR=4|%UTF8%SwapIDPart="),
    encUtf8.encode("\u00a6&\u00a61"),
    AR.encodeCp1252("|||SwapIDPart="),
    new Uint8Array([0x8e, 0x26, 0x8e, 0x31])
  ]);
  const zeroPlaceholderPin = AR.encodeCp1252("|RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=7|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=100|LOCATION.Y=90|NAME=GND|DESIGNATOR=5|SwapIDPart=0\u00a6&\u00a61");

  const headerBytes = AR.concatBytes([
    AR.textBlock("|HEADER=Protel for Windows - Schematic Capture Binary File Version 5.0|WEIGHT=8"),
    AR.textBlock("|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial|SHEETSTYLE=0"),
    AR.textBlock("|RECORD=1|LIBREFERENCE=GATE|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100|UNIQUEID=BINGATE1"),
    rawFrame(utf8TwinPin),
    rawFrame(cp1252OnlyPin),
    rawFrame(groupOnlyPin),
    rawFrame(emptyPlaceholderPin),
    rawFrame(zeroPlaceholderPin),
    AR.textBlock("|RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=100|LOCATION.Y=120|TEXT=U1|NAME=Designator")
  ]);

  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, "/FileHeader", headerBytes);
  const schBytes = new Uint8Array(CFB.write(cfb, {type: "buffer"}));
  const files = [{name: "BinarySwapPart.SchDoc", bytes: schBytes}];

  const imported = WaffleTranslators.import(files, {name: "bin-swap-part", source_rules: "use"});
  const def = imported.model.library[0];
  const byNum = n => def.symbol.pins.find(p => p.number === n);
  assert.equal(byNum("1").partSwapGroup, "G1");
  assert.equal(byNum("1").partSwapSeq, "2");
  assert.equal(byNum("2").partSwapGroup, "G2");
  assert.equal(byNum("2").partSwapSeq, "3");
  assert.equal(byNum("3").partSwapGroup, "G3");
  assert.equal(byNum("3").partSwapSeq, undefined);
  assert.equal(byNum("4").partSwapGroup, undefined);
  assert.equal(byNum("5").partSwapGroup, undefined);

  // Census check: 3 real SWAPIDPART held, 2 placeholders outside, 0 lost
  const entries = C.census(files);
  const rows = C.account(entries, imported, files);
  const swapRow = rows.find(r => r.id === "Pin (RECORD=2).SWAPIDPART");
  assert.ok(swapRow && swapRow.pass, "SWAPIDPART census row passes: " + JSON.stringify(swapRow));
  assert.equal(swapRow.metric.held, 3, "3 real part-swap pins held");
  assert.equal(swapRow.metric.outside, 2, "2 empty/zero placeholder pins outside");
  assert.equal(swapRow.metric.lost, 0, "0 lost");

  // Mutating partSwapSeq in model must be caught by census
  const mutatedSeq = JSON.parse(JSON.stringify(imported));
  mutatedSeq.model.library[0].symbol.pins.find(p => p.number === "1").partSwapSeq = "9";
  const seqRow = C.account(entries, mutatedSeq, files).find(r => r.id === "Pin (RECORD=2).SWAPIDPART");
  assert.ok(!seqRow.pass && seqRow.metric.lost === 1, "mismatched partSwapSeq fails census");

  // Unexpected partSwapGroup on placeholder pin must be caught by census
  const mutatedZero = JSON.parse(JSON.stringify(imported));
  mutatedZero.model.library[0].symbol.pins.find(p => p.number === "5").partSwapGroup = "0";
  const zeroRow = C.account(entries, mutatedZero, files).find(r => r.id === "Pin (RECORD=2).SWAPIDPART");
  assert.ok(!zeroRow.pass && zeroRow.metric.lost === 1, "unexpected partSwapGroup on 0¦&¦1 fails census");
}

// ------------------------------------------------------------------ 5. Binary .SchLib export & re-import round-trip
{
  const p = A.project("SchLibSwapPart");
  p.library = [{
    id: "dual-amp", name: "DUAL_AMP_SWAP", description: "Dual amp with SWAPIDPART", prefix: "U", value: "LM358",
    symbol: {
      parts: 2,
      pins: [
        {number: "1", name: "IN+A", x: -7.62, y: -2.54, electrical: 0, part: 1, swapGroup: "IN", partSwapGroup: "AMP", partSwapSeq: "1"},
        {number: "2", name: "IN-A", x: -7.62, y: 2.54, electrical: 0, part: 1, swapGroup: "IN", partSwapGroup: "AMP", partSwapSeq: "2"},
        {number: "3", name: "OUTA", x: 7.62, y: 0, electrical: 2, part: 1, partSwapGroup: "AMP"},
        {number: "5", name: "IN+B", x: -7.62, y: -2.54, electrical: 0, part: 2, swapGroup: "INB", partSwapGroup: "AMP", partSwapSeq: "1"},
        {number: "6", name: "IN-B", x: -7.62, y: 2.54, electrical: 0, part: 2, swapGroup: "INB", partSwapGroup: "AMP", partSwapSeq: "2"},
        {number: "7", name: "OUTB", x: 7.62, y: 0, electrical: 2, part: 2, partSwapGroup: "AMP"},
        {number: "4", name: "GND", x: 0, y: 5.08, electrical: 7, part: 0},
        {number: "8", name: "VCC", x: 0, y: -5.08, electrical: 7, part: 0, partSwapGroup: "0", partSwapSeq: "1"}
      ],
      shapes: [
        {kind: "path", style: "body", closed: true, fill: true, part: 1, points: [[-5.08, -5.08], [5.08, 0], [-5.08, 5.08]]},
        {kind: "path", style: "body", closed: true, fill: true, part: 2, points: [[-5.08, -5.08], [5.08, 0], [-5.08, 5.08]]}
      ]
    }
  }, {
    // Non-CP1252 Unicode partSwapGroup -> triggers text RECORD=2 fallback with %UTF8%SWAPIDPART
    id: "uni-sym", name: "UNI_SWAP", prefix: "U", value: "UNI",
    symbol: {
      pins: [
        {number: "1", name: "A", x: -5.08, y: 0, electrical: 0, partSwapGroup: "\u03a91", partSwapSeq: "1"},
        {number: "2", name: "B", x: 5.08, y: 0, electrical: 2, partSwapGroup: "\u03a91", partSwapSeq: "2"}
      ],
      shapes: []
    }
  }];

  const schLib = X.exportSchLib(p, {name: "SwapPartLib"});
  const back = WaffleAltiumIO.read(schLib.name, schLib.bytes);
  assert.equal(back.library.length, 2);

  const amp = back.library.find(d => d.name === "DUAL_AMP_SWAP");
  const ap = n => amp.symbol.pins.find(q => q.number === n);
  assert.equal(ap("1").swapGroup, "IN");
  assert.equal(ap("1").partSwapGroup, "AMP");
  assert.equal(ap("1").partSwapSeq, "1");
  assert.equal(ap("2").partSwapGroup, "AMP");
  assert.equal(ap("2").partSwapSeq, "2");
  assert.equal(ap("3").partSwapGroup, "AMP");
  assert.equal(ap("3").partSwapSeq, undefined);
  assert.equal(ap("5").partSwapGroup, "AMP");
  assert.equal(ap("5").partSwapSeq, "1");
  assert.equal(ap("4").partSwapGroup, undefined);
  assert.equal(ap("8").partSwapGroup, undefined, "placeholder '0' not written or re-imported");

  const uni = back.library.find(d => d.name === "UNI_SWAP");
  assert.equal(uni.symbol.pins.find(q => q.number === "1").partSwapGroup, "\u03a91");
  assert.equal(uni.symbol.pins.find(q => q.number === "1").partSwapSeq, "1");
  assert.equal(uni.symbol.pins.find(q => q.number === "2").partSwapGroup, "\u03a91");
  assert.equal(uni.symbol.pins.find(q => q.number === "2").partSwapSeq, "2");
}

// ------------------------------------------------------------------ 6. Real fixture: PiDP11IOExpander.SchDoc
{
  const fixturePath = path.join(root, "tests/fixtures/altium/pidp11-io-expander/PiDP11IOExpander.SchDoc");
  const files = [{name: "PiDP11IOExpander.SchDoc", bytes: new Uint8Array(fs.readFileSync(fixturePath))}];
  const entries = C.census(files);
  const imported = WaffleTranslators.import(files, {name: "pidp11", source_rules: "use"});
  for (const def of imported.model.library) {
    for (const pin of def.symbol?.pins || []) {
      assert.equal(pin.partSwapGroup, undefined, "PiDP11 placeholder SWAPIDPART must not set partSwapGroup on " + def.name + "." + pin.number);
      assert.equal(pin.partSwapSeq, undefined, "PiDP11 placeholder SWAPIDPART must not set partSwapSeq on " + def.name + "." + pin.number);
    }
  }
  const rows = C.account(entries, imported, files);
  const swapRow = rows.find(r => r.id === "Pin (RECORD=2).SWAPIDPART");
  assert.ok(swapRow && swapRow.pass, "PiDP11 SWAPIDPART census row passes");
  assert.equal(swapRow.metric.outside, 61, "PiDP11 has 61 empty placeholder SWAPIDPART fields");
  assert.equal(swapRow.metric.lost, 0);
}

// ------------------------------------------------------------------ 7. EAGLE gate swaplevel & KiCad export
{
  const def = {
    id: "dual-gate", name: "DUAL_BUF", prefix: "U", value: "74HC04",
    symbol: {
      parts: 2,
      pins: [
        {number: "1", name: "A1", x: -5.08, y: 0, electrical: 0, part: 1, partSwapGroup: "BUF", partSwapSeq: "1"},
        {number: "2", name: "Y1", x: 5.08, y: 0, electrical: 2, part: 1, partSwapGroup: "BUF", partSwapSeq: "2"},
        {number: "3", name: "A2", x: -5.08, y: 0, electrical: 0, part: 2, partSwapGroup: "BUF", partSwapSeq: "1"},
        {number: "4", name: "Y2", x: 5.08, y: 0, electrical: 2, part: 2, partSwapGroup: "BUF", partSwapSeq: "2"},
        {number: "7", name: "GND", x: 0, y: 5.08, electrical: 7, part: 0}
      ],
      shapes: [
        {kind: "path", style: "body", closed: true, part: 1, points: [[-2.54, -2.54], [2.54, 0], [-2.54, 2.54]]},
        {kind: "path", style: "body", closed: true, part: 2, points: [[-2.54, -2.54], [2.54, 0], [-2.54, 2.54]]}
      ]
    }
  };
  const proj = A.project("CrossFormatSwap", [def]);
  const sch = proj.documents.find(d => d.kind === "schematic");
  sch.items.push(
    {id: "p1", kind: "part", def: def.id, ref: "U1", value: "74HC04", unit: 1, x: 20, y: 20, angle: 0, link: "u1", pinNets: {}},
    {id: "p2", kind: "part", def: def.id, ref: "U1", value: "74HC04", unit: 2, x: 50, y: 20, angle: 0, link: "u1", pinNets: {}}
  );

  // EAGLE export preserves uniform gate partSwapGroup on <gate swaplevel="1"/>
  const eagle = WaffleEagleExport.export(proj, {}, {add() {}});
  const eagleSch = eagle.files.find(f => /\.sch$/i.test(f.name));
  assert.ok(eagleSch, "EAGLE .sch exported");
  assert.match(eagleSch.text, /<gate name="G\$1"[^>]*swaplevel="1"/, "gate 1 carries swaplevel=1");
  assert.match(eagleSch.text, /<gate name="G\$2"[^>]*swaplevel="1"/, "gate 2 carries swaplevel=1");

  // KiCad export stays valid S-expression (re-importable) and reports diagnostic note
  const kicad = WaffleKiCadSchematic.exportSheet(proj, sch);
  assert.ok(kicad.diagnostics.some(m => /part-swap/i.test(m)), "KiCad export reports omitted part-swap groups");
  assert.ok(!kicad.content.includes("SWAPIDPART") && !kicad.content.includes("partSwapGroup"), "KiCad output contains no non-standard pin syntax");
  const kicadBack = WaffleTranslators.import([{name: kicad.name, bytes: new TextEncoder().encode(kicad.content)}], {name: "kicad-rt"});
  assert.equal(kicadBack.model.documents.find(d => d.kind === "schematic").items.filter(i => i.kind === "part").length, 2, "KiCad export re-imports cleanly");
}

console.log("PASS Altium SWAPIDPART: helpers, binary TPin, ASCII/binary SchDoc & SchLib round-trip, census, PiDP11 fixture, EAGLE & KiCad");
