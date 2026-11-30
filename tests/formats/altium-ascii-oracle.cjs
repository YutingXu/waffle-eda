"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const O = require("../e2e/altium-oracle.cjs");

const FIX = path.join(__dirname, "../fixtures/altium");
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} !== ${b}`);

// 1. Signals.PcbDoc (Protel ASCII with bare \r / \n, 3 nets, 3 tracks, board outline)
{
  const bytes = fs.readFileSync(path.join(FIX, "signals-ascii/Signals.PcbDoc"));
  assert.equal(O.isAsciiPcbDoc(bytes), true);
  const board = O.readBoard(bytes);
  assert.deepEqual(board.nets, ["TX_P", "TX_N", "CLK"]);
  assert.equal(board.outline.length, 5);
  close(board.outline[1].x, 25.4);
  assert.equal(board.tracks.length, 3);
  assert.deepEqual(board.tracks.map(t => [t.layer, t.net]), [["top", "TX_P"], ["top", "TX_N"], ["top", "CLK"]]);
}

// 2. PlanesQfn.PcbDoc (4-layer ASCII stackup, QFN roundrect pads, vias, polygons & split plane)
{
  const bytes = fs.readFileSync(path.join(FIX, "planes-qfn/PlanesQfn.PcbDoc"));
  assert.equal(O.isAsciiPcbDoc(bytes), true);
  const board = O.readBoard(bytes);
  assert.equal(board.components.length, 1);
  assert.equal(board.components[0].designator, "U1");
  assert.equal(board.components[0].footprint, "QFN32_5X5");
  assert.equal(board.pads.length, 33);
  assert.ok(board.pads.every(p => p.stack.top.shape === "roundrect" && p.stack.top.cornerPct === 50));
  assert.equal(board.vias.length, 129);
  assert.equal(board.polygons.length, 3);
  assert.deepEqual(board.polygons.map(p => [p.layer, p.net]), [["MID1", "GND"], ["TOP", "GND"], ["PLANE1", "GND"]]);
  const groups = O.padNetGroups(board);
  assert.equal(groups.get("GND").size, 10);
}

// 3. Synthetic Protel ASCII edge cases:
//    - PCB 6.0 header + bare \r separated Board records + \r\n and \n
//    - %UTF8%PATTERN fallback when PATTERN is absent
//    - Text WIDESTRING Unicode decoding
//    - Out-of-order Component.ID (pad references COMPONENT=0 before ID=1 and ID=0 at end)
//    - Region holes H0VX<k>/H0VY<k> in 1/10000 mil (2.54e-6 mm) + VX/VY contours
//    - MID1/MID2 layer fallback on a 2-layer stack
//    - 0-size pad, Arc, Track, Via, Fill, Polygon, Net, Board origin
{
  const lines = [
    "PCB 6.0",
    "|RECORD=Board|KIND=Protel_Advanced_PCB|VERSION=5.00|VX0=0mil|VY0=0mil|VX1=2000mil|VY1=0mil|VX2=2000mil|VY2=1000mil|VX3=0mil|VY3=1000mil|VX4=0mil|VY4=0mil",
    "|RECORD=Board|LAYER1NAME=Top Layer|LAYER1NEXT=32|LAYER32NAME=Bottom Layer|ORIGINX=100mil|ORIGINY=200mil",
    "|RECORD=Net|ID=5|NAME=VCC",
    "|RECORD=Net|ID=0|NAME=GND",
    "|RECORD=Pad|COMPONENT=0|NET=0|LAYER=BOTTOM|NAME=2|X=1000mil|Y=500mil|XSIZE=0mil|YSIZE=0mil|HOLESIZE=0mil|SHAPE=ROUND|ROTATION=90",
    "|RECORD=Pad|COMPONENT=2|NET=5|LAYER=MULTI|NAME=1|X=500mil|Y=500mil|PADMODE=1|XSIZE=10mil|YSIZE=10mil|TOPXSIZE=60mil|TOPYSIZE=40mil|MIDXSIZE=50mil|MIDYSIZE=30mil|BOTXSIZE=70mil|BOTYSIZE=45mil|HOLESIZE=20mil|HOLETYPE=2|HOLELENGTH=35mil|HOLEROTATION=0|SHAPE=RECTANGLE|ROTATION=0",
    "|RECORD=Track|COMPONENT=0|NET=0|LAYER=MID1|X1=100mil|Y1=100mil|X2=400mil|Y2=100mil|WIDTH=10mil",
    "|RECORD=Arc|NET=5|LAYER=MID2|LOCATION.X=500mil|LOCATION.Y=500mil|RADIUS=100mil|STARTANGLE=0|ENDANGLE=180|WIDTH=8mil",
    "|RECORD=Via|NET=0|X=300mil|Y=300mil|DIAMETER=28mil|HOLESIZE=12mil|STARTLAYER=TOP|ENDLAYER=BOTTOM|LOCKED=FALSE",
    "|RECORD=Fill|NET=0|LAYER=TOP|X1=10mil|Y1=10mil|X2=50mil|Y2=50mil|ROTATION=45",
    "|RECORD=Region|COMPONENT=0|NET=0|LAYER=BOTTOM|KIND=0|MAINCONTOURVERTEXCOUNT=4|VX0=900mil|VY0=400mil|VX1=1100mil|VY1=400mil|VX2=1100mil|VY2=600mil|VX3=900mil|VY3=600mil|HOLECOUNT=1|HOLE0VERTEXCOUNT=3|H0VX0=9500000|H0VY0=4500000|H0VX1=10500000|H0VY1=4500000|H0VX2=10000000|H0VY2=5500000",
    "|RECORD=Polygon|ID=0|POLYGONTYPE=Polygon|LAYER=MID1|NET=5|HATCHSTYLE=Solid|NAME=InnerVcc",
    "|RECORD=Text|LAYER=TOPOVERLAY|X=200mil|Y=300mil|HEIGHT=40mil|WIDTH=5mil|ROTATION=0|WIDESTRING=84,88,20013",
    "|RECORD=Component|ID=2|LAYER=TOP|X=500mil|Y=500mil|ROTATION=180|%UTF8%PATTERN=SH1.0-4P_\u7acb\u8d34|SOURCEDESIGNATOR=J1",
    "|RECORD=Component|ID=0|LAYER=BOTTOM|X=1000mil|Y=500mil|ROTATION=0|PATTERN=TAB_PAD|SOURCEDESIGNATOR=U1",
  ];
  const rawText = lines[0] + "\r" + lines[1] + "\r" + lines[2] + "\r\n" + lines.slice(3).join("\n");
  const bytes = Buffer.from(rawText, "utf8");
  assert.equal(O.isAsciiPcbDoc(bytes), true);
  const board = O.readBoard(bytes);

  close(board.origin.x, 2.54);
  close(board.origin.y, 5.08);
  assert.deepEqual(board.nets, ["GND", "VCC"]);
  assert.equal(board.outline.length, 5);
  assert.equal(board.components.length, 2);
  assert.deepEqual(board.components.map(c => [c.designator, c.footprint, c.layer]), [
    ["J1", "SH1.0-4P_\u7acb\u8d34", "top"],
    ["U1", "TAB_PAD", "bottom"],
  ]);

  assert.equal(board.pads.length, 2);
  assert.equal(board.pads[0].component, "U1");
  assert.equal(board.pads[0].net, "GND");
  assert.equal(board.pads[0].stack.top.w, 0);
  assert.equal(board.pads[0].stack.top.h, 0);
  assert.equal(board.pads[1].component, "J1");
  assert.equal(board.pads[1].net, "VCC");
  close(board.pads[1].stack.top.w, 60 * 0.0254);
  close(board.pads[1].stack.top.h, 40 * 0.0254);
  close(board.pads[1].stack.mid.w, 50 * 0.0254);
  close(board.pads[1].stack.bottom.w, 70 * 0.0254);
  assert.ok(board.pads[1].slot, "slotted hole decoded");
  close(board.pads[1].slot.length, 35 * 0.0254);

  assert.equal(board.tracks[0].layer, "mid1");
  assert.equal(board.tracks[0].component, "U1");
  assert.equal(board.arcs[0].layer, "mid2");
  assert.equal(board.arcs[0].net, "VCC");
  assert.equal(board.vias.length, 1);
  assert.equal(board.vias[0].fixed, false);
  assert.equal(board.fills.length, 1);
  close(board.fills[0].rotation, 45);
  assert.equal(board.polygons[0].layer, "MID1");
  assert.equal(board.polygons[0].net, "VCC");
  assert.equal(board.texts[0].text, "TX\u4e2d");

  assert.equal(board.regions.length, 1);
  assert.equal(board.regions[0].component, "U1");
  assert.equal(board.regions[0].rings.length, 2);
  assert.equal(board.regions[0].rings[0].length, 4);
  assert.equal(board.regions[0].rings[1].length, 3);
  close(board.regions[0].rings[1][0][0], 9500000 * O.MM);
  close(board.regions[0].rings[1][0][1], 4500000 * O.MM);
}

// 4. Leading UTF-8 BOM on a long (> 5 KB) single-line board record
{
  const extraFields = Array.from({length: 250}, (_, i) => `LAYER${i + 100}NAME=Pad${i}`).join("|");
  const bomLine = `|RECORD=Board|${extraFields}|VX0=0mil|VY0=0mil|VX1=1000mil|VY1=0mil|VX2=1000mil|VY2=1000mil|VX3=0mil|VY3=1000mil\n|RECORD=Net|ID=3|NAME=SIG\n|RECORD=Track|LAYER=TOP|NET=3|X1=0mil|Y1=0mil|X2=100mil|Y2=0mil|WIDTH=5mil`;
  const bomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(bomLine, "utf8")]);
  assert.equal(O.isAsciiPcbDoc(bomBytes), true);
  const bomBoard = O.readBoard(bomBytes);
  assert.equal(bomBoard.outline.length, 4);
  assert.deepEqual(bomBoard.nets, ["SIG"]);
  assert.equal(bomBoard.tracks[0].net, "SIG");
  assert.equal(O.isAsciiPcbDoc("\ufeff" + bomLine), true);
}

assert.throws(() => O.readBoard(Buffer.from("not a compound or ascii pcb")), /not a compound file/);
console.log("PASS altium-ascii-oracle: Signals.PcbDoc, PlanesQfn.PcbDoc, and Protel ASCII edge cases");
