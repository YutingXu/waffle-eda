"use strict";
// Mirrored Altium schematic components (app/packages/import-export-altium/sch-import.js).
//
// A SchDoc stores a placed component's pins and graphics where they are drawn on the sheet, with
// ORIENTATION and ISMIRRORED beside them. The import keeps ISMIRRORED as part.mirror and undoes both
// the turn and the mirror to share the component's library geometry, so:
//   1. every pin and graphic lands where the file draws it (checked against the file's own records
//      and against the independent reader in tests/e2e/sch-oracle.cjs);
//   2. a mirrored and an unmirrored placement of one symbol share one definition;
//   3. an arc keeps its ends and its sweep through the mirror;
//   4. the Altium writer's ORIENTATION and ISMIRRORED read back as the same frame;
//   5. on a real sheet, Altium turns a symbol and then mirrors it (pins land on the designer's wires
//      and a mirrored transistor shares the unmirrored one's symbol only in that order).
const assert = require("node:assert/strict"), path = require("node:path");
globalThis.CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
for (const f of ["model", "parts", "sch-objects", "sch-curves", "hierarchy", "board-shape", "stackup", "query", "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour",
  "net-intent", "signals", "rules", "project-rules", "altium-rule-conversion", "import-rules", "pcb-text-rich", "pcb-text", "pcb-draw", "zip", "import-link", "source-file", "sch-import", "altium-rules", "pcb-import", "sexpr", "io", "sch-appearance", "altium-export"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const S = require(path.join(__dirname, "../e2e/sch-oracle.cjs"));
const A = Waffle;
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;
const nearP = (p, q, tol = 1e-6) => near(p[0], q[0], tol) && near(p[1], q[1], tol);
const mil10 = v => v * 0.254;                   // Altium's 10 mil unit in millimetres
const sheet = (x, y) => [mil10(x), -mil10(y)];  // an Altium point (Y up) on Waffle's sheet (Y down)

// One symbol in its own frame (Altium units, Y up, relative to the component's location): two pins
// (body end, direction 0 right / 1 up / 2 left / 3 down, length), a polyline and a quarter arc.
const PINS = [{n:"1", at:[10, 0], dir:0, len:10}, {n:"2", at:[5, 10], dir:1, len:10}];
const LINE = [[0, 0], [8, 4]];
const RECT = [[-4, -6], [6, 8]];
const ARC = {c:[4, 0], r:3, start:0, end:90};
const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]];
// Altium's frame for ORIENTATION o and ISMIRRORED: o counter-clockwise quarter turns, then a left-to-right
// mirror on the sheet. Section 5 shows that order on a real sheet.
const frame = (o, m) => ([a, b]) => { let p = [a, b]; for (let k = 0; k < o; k++) p = [-p[1], p[0]]; return m ? [-p[0], p[1]] : p; };
// The Waffle angle that frame becomes: Waffle reflects local X before it turns, so a mirror reverses the turn.
const waffleAngle = (o, m) => (m ? o : (4 - o) % 4) * 90;
const dirIndex = v => DIRS.findIndex(d => near(d[0], v[0]) && near(d[1], v[1]));

function component(idx, ref, x, y, o, m) {
  const f = frame(o, m), at = p => { const q = f(p); return [x + q[0], y + q[1]]; };
  const rows = ["|RECORD=1|LIBREFERENCE=Flag|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=" + x + "|LOCATION.Y=" + y +
    (o ? "|ORIENTATION=" + o : "") + (m ? "|ISMIRRORED=T" : "")];
  for (const p of PINS) {
    const [px, py] = at(p.at), dir = dirIndex(f(DIRS[p.dir]));
    // Include bit 3 (8 = show pin name) so pin-name fallback text is tested across rotations and mirrors.
    rows.push("|RECORD=2|OWNERINDEX=" + idx + "|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=4|PINCONGLOMERATE=" + (8 | dir) + "|PINLENGTH=" + p.len +
      "|LOCATION.X=" + px + "|LOCATION.Y=" + py + "|NAME=P" + p.n + "|DESIGNATOR=" + p.n);
  }
  const [a, b] = LINE.map(at);
  rows.push("|RECORD=6|OWNERINDEX=" + idx + "|OWNERPARTID=1|LOCATIONCOUNT=2|X1=" + a[0] + "|Y1=" + a[1] + "|X2=" + b[0] + "|Y2=" + b[1]);
  // Altium stores a rectangle's opposite corners as bottom-left / top-right in sheet coordinates.
  const rc = RECT.map(at), rx0 = Math.min(rc[0][0], rc[1][0]), rx1 = Math.max(rc[0][0], rc[1][0]), ry0 = Math.min(rc[0][1], rc[1][1]), ry1 = Math.max(rc[0][1], rc[1][1]);
  rows.push("|RECORD=14|OWNERINDEX=" + idx + "|OWNERPARTID=1|LOCATION.X=" + rx0 + "|LOCATION.Y=" + ry0 + "|CORNER.X=" + rx1 + "|CORNER.Y=" + ry1 + "|ISSOLID=T");
  // The arc's ends move with the frame; a mirror reverses its counter-clockwise sweep.
  const c = at(ARC.c), ends = [ARC.start, ARC.end].map(t => f([Math.cos(t * Math.PI / 180), Math.sin(t * Math.PI / 180)]));
  const ang = v => ((Math.atan2(v[1], v[0]) * 180 / Math.PI) % 360 + 360) % 360;
  const [s, e] = m ? [ang(ends[1]), ang(ends[0])] : [ang(ends[0]), ang(ends[1])];
  rows.push("|RECORD=12|OWNERINDEX=" + idx + "|OWNERPARTID=1|LOCATION.X=" + c[0] + "|LOCATION.Y=" + c[1] + "|RADIUS=" + ARC.r + "|STARTANGLE=" + s + "|ENDANGLE=" + e);
  rows.push("|RECORD=34|OWNERINDEX=" + idx + "|OWNERPARTID=-1|LOCATION.X=" + x + "|LOCATION.Y=" + (y + 15) + "|NAME=Designator|TEXT=" + ref);
  // Where the file draws each pin's connection end and the arc's ends, on Waffle's sheet.
  const ends2 = PINS.map(p => { const [bx, by] = at(p.at), d = f(DIRS[p.dir]); return {n:p.n, at:sheet(bx + p.len * d[0], by + p.len * d[1])}; });
  const arcEnds = [ARC.start, ARC.end].map(t => { const q = at([ARC.c[0] + ARC.r * Math.cos(t * Math.PI / 180), ARC.c[1] + ARC.r * Math.sin(t * Math.PI / 180)]); return sheet(q[0], q[1]); });
  const rectCorners = [[rx0, ry0], [rx1, ry0], [rx1, ry1], [rx0, ry1]].map(q => sheet(q[0], q[1]));
  return {rows, ref, pins:ends2, arcEnds, line:[a, b].map(q => sheet(q[0], q[1])), rectCorners, o, m};
}

function document(specs) {
  const rows = ["|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4", "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial"], placed = [];
  for (const [ref, x, y, o, m] of specs) {
    const c = component(rows.length - 1, ref, x, y, o, m);
    rows.push(...c.rows); placed.push(c);
  }
  return {text:rows.join("\r\n"), placed};
}

const SPECS = [
  ["U1", 100, 100, 0, false], ["U2", 300, 100, 0, true],
  ["U3", 500, 100, 1, false], ["U4", 700, 100, 1, true],
  ["U5", 900, 100, 2, false], ["U6", 1100, 100, 2, true],
  ["U7", 1300, 100, 3, false], ["U8", 1500, 100, 3, true]
];
const {text, placed} = document(SPECS);
const read = WaffleSCH.read("Mirror.SchDoc", null, text), doc = read.documents[0], defs = new Map(read.library.map(d => [d.id, d]));
const partOf = ref => doc.items.find(i => i.kind === "part" && i.ref === ref);

// 1. The mirror is kept, the turn is ORIENTATION's, and every pin, line, rectangle and arc lands where the file draws it.
for (const c of placed) {
  const it = partOf(c.ref), def = defs.get(it.def);
  assert.equal(!!it.mirror, c.m, c.ref + " keeps ISMIRRORED as part.mirror");
  assert.equal(it.angle, waffleAngle(c.o, c.m), c.ref + " turns as ORIENTATION and ISMIRRORED say");
  for (const p of c.pins) {
    const pin = def.symbol.pins.find(q => q.number === p.n);
    assert.ok(nearP(A.world([pin.x, pin.y], it), p.at), c.ref + "." + p.n + " lands at " + p.at + ", not " + A.world([pin.x, pin.y], it));
  }
  const line = def.symbol.shapes.find(s => s.kind === "path" && s.points.length === 2 && !s.arc && s.points.every(q => !def.symbol.pins.some(pin => nearP(q, [pin.x, pin.y]))));
  assert.ok(line && c.line.every(q => line.points.some(l => nearP(A.world(l, it), q))), c.ref + " draws its polyline where the file does");
  const rect = def.symbol.shapes.find(s => s.kind === "path" && s.closed && s.points.length === 4);
  assert.ok(rect && c.rectCorners.every(q => rect.points.some(r => nearP(A.world(r, it), q))), c.ref + " draws its rectangle where the file does");
  const arc = def.symbol.shapes.find(s => s.arc);
  const local = t => [arc.arc.x + arc.arc.r * Math.cos(t * Math.PI / 180), arc.arc.y + arc.arc.r * Math.sin(t * Math.PI / 180)];
  const drawn = [arc.arc.start, arc.arc.end].map(t => A.world(local(t), it));
  assert.ok(c.arcEnds.every(q => drawn.some(d => nearP(d, q, 1e-5))), c.ref + " arc ends land at the file's: " + JSON.stringify({drawn, file:c.arcEnds}));
  assert.ok(near(arc.arc.end - arc.arc.start, 90, 1e-6), c.ref + " arc keeps its 90 degree sweep");
  // The sampled arc runs through the file's arc: its middle sample is at 45 degrees on the circle.
  const mid = A.world(arc.points[Math.floor(arc.points.length / 2)], it), centre = sheet(...frame(c.o, c.m)(ARC.c).map((v, k) => v + SPECS.find(s => s[0] === c.ref)[1 + k]));
  assert.ok(near(Math.hypot(mid[0] - centre[0], mid[1] - centre[1]), mil10(ARC.r), 1e-5), c.ref + " arc samples stay on the circle");
}
// 2. Every rotated and mirrored placement (all 4 ORIENTATION values, unmirrored and mirrored) shares one
// definition: arcs wrap into 0..360, rectangles canonicalise corner order, and pin names use symbol-local axes.
assert.equal(read.library.length, 1, "all 8 rotated/mirrored placements share a single library definition");
for (const [ref] of SPECS) assert.equal(partOf(ref).def, partOf("U1").def, ref + ": the mirror and the turn are undone before the symbol is shared");

// 3. The independent reader (tests/e2e/sch-oracle.cjs) sees the same pins in the file and in the model.
{
  const want = S.readAltiumSch([{name:"Mirror.SchDoc", bytes:new TextEncoder().encode(text)}]);
  const project = A.project("Mirror"); project.documents = read.documents; project.library = read.library;
  const got = S.readWaffleSch(project);
  const cmp = S.compareSchematics(want, got, {checkSwapGroup:false, tolMm:1e-4});
  assert.equal(cmp.pins.compared, SPECS.length * PINS.length);
  assert.deepEqual([cmp.pins.missing, cmp.pins.wrongPos, cmp.components.missing, cmp.components.duplicate], [[], [], [], []]);
}

// 4. The Altium writer's ORIENTATION and ISMIRRORED read back as the same frame, with the same pins on each part.
{
  const project = A.project("Mirror"); project.documents = read.documents; project.library = read.library;
  const out = WaffleAltiumExport.exportSchematic(project, doc);
  const back = WaffleSCH.read("Back.SchDoc", null, out.content), backDefs = new Map(back.library.map(d => [d.id, d]));
  for (const c of placed) {
    const a = partOf(c.ref), b = back.documents[0].items.find(i => i.kind === "part" && i.ref === c.ref);
    assert.equal(!!b.mirror, c.m, c.ref + " writes and reads its mirror");
    assert.equal(b.angle, a.angle, c.ref + " writes and reads its angle");
    // The writer may move the whole sheet onto its page; each pin keeps its place on its part.
    for (const p of c.pins) {
      const pin = backDefs.get(b.def).symbol.pins.find(q => q.number === p.n), w = A.world([pin.x, pin.y], b);
      assert.ok(nearP([w[0] - b.x, w[1] - b.y], [p.at[0] - a.x, p.at[1] - a.y], 1e-4), c.ref + "." + p.n + " round-trips: " + w + " on a part at " + [b.x, b.y]);
    }
  }
}
// 5. Real sheets proving Altium's turn-then-mirror order for both odd mirrored orientations:
// (a) ORIENTATION 1, ISMIRRORED=T: the SS8050 transistors Q1 (ORIENTATION 3) and Q2 (ORIENTATION 1,
// ISMIRRORED=T) of the ESP32-C3 Haptic Motor Controller (github.com/HDwayne/esp32c3-haptic-motor-controller
// at b4e8dbe, ESP32-C3_V1.SchDoc records 327-379, CERN-OHL-P-2.0, Dwayne Herzberg), with the wires that
// end on their pins, verbatim apart from dropped cosmetic fields. Q2 is Q1 flipped top to bottom: turn by
// ORIENTATION, then mirror left to right. Mirroring first would turn Q2 upside down instead, with its
// collector and emitter off their wires.
{
  const comp = (i, x, y, extra) => "|RECORD=1|LIBREFERENCE=SS8050-G|PARTCOUNT=2|OWNERPARTID=-1|LOCATION.X=" + x + "|LOCATION.Y=" + y + extra + "|CURRENTPARTID=1";
  const pin = (i, conglomerate, x, y, name, number) => "|RECORD=2|OWNERINDEX=" + i + "|OWNERPARTID=1|ELECTRICAL=4|PINCONGLOMERATE=" + conglomerate +
    "|PINLENGTH=20|LOCATION.X=" + x + "|LOCATION.Y=" + y + "|NAME=" + name + "|DESIGNATOR=" + number;
  const line = (i, a, b) => "|RECORD=13|OWNERINDEX=" + i + "|OWNERPARTID=1|LOCATION.X=" + a[0] + "|LOCATION.Y=" + a[1] + "|CORNER.X=" + b[0] + "|CORNER.Y=" + b[1] + "|LINEWIDTH=1";
  const wire = pts => "|RECORD=27|LINEWIDTH=1|LOCATIONCOUNT=" + pts.length + pts.map((p, k) => "|X" + (k + 1) + "=" + p[0] + "|Y" + (k + 1) + "=" + p[1]).join("");
  const des = (i, x, y, ref) => "|RECORD=34|OWNERINDEX=" + i + "|OWNERPARTID=-1|LOCATION.X=" + x + "|LOCATION.Y=" + y + "|TEXT=" + ref + "|NAME=Designator";
  const Q1 = [[190, 720, 170, 720], [171, 716, 170, 710], [174, 714, 170, 710], [171, 716, 174, 714], [185, 720, 190, 710], [175, 720, 170, 710],
    [180, 720, 180, 723], [190, 710, 193, 710], [170, 710, 167, 710]];
  const Q2 = [[190, 670, 170, 670], [171, 674, 170, 680], [174, 676, 170, 680], [171, 674, 174, 676], [185, 670, 190, 680], [175, 670, 170, 680],
    [180, 670, 180, 667], [190, 680, 193, 680], [170, 680, 167, 680]];
  const rows = ["|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4", "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial"];
  const add = r => rows.push(r) - 2;  // the record's index after the header
  let i = add(comp(0, 180, 740, "|ORIENTATION=3"));
  add(pin(i, 49, 180, 720, "B", 1)); add(pin(i, 48, 190, 710, "C", 3)); add(pin(i, 50, 170, 710, "E", 2));
  for (const l of Q1) add(line(i, l.slice(0, 2), l.slice(2))); add(des(i, 160, 700, "Q1"));
  i = add(comp(0, 180, 650, "|ISMIRRORED=T|ORIENTATION=1"));
  add(pin(i, 51, 180, 670, "B", 1)); add(pin(i, 48, 190, 680, "C", 3)); add(pin(i, 50, 170, 680, "E", 2));
  for (const l of Q2) add(line(i, l.slice(0, 2), l.slice(2))); add(des(i, 160, 690, "Q2"));
  const wires = [[[160, 650], [180, 650]], [[160, 740], [180, 740]], [[210, 710], [260, 710]], [[210, 680], [260, 680]], [[150, 680], [90, 680], [90, 740]],
    [[110, 650], [110, 710], [150, 710]]];
  for (const w of wires) add(wire(w));
  const sheetRead = WaffleSCH.read("Haptic.SchDoc", null, rows.join("\r\n")), items = sheetRead.documents[0].items, lib = new Map(sheetRead.library.map(d => [d.id, d]));
  const q = ref => items.find(it => it.kind === "part" && it.ref === ref);
  assert.deepEqual(["Q1", "Q2"].map(ref => [!!q(ref).mirror, q(ref).angle]), [[false, 90], [true, 90]]);
  assert.equal(q("Q2").def, q("Q1").def, "Q2 is Q1's symbol turned and then mirrored");
  const ends = wires.flatMap(w => [w[0], w.at(-1)]).map(([x, y]) => sheet(x, y));
  for (const ref of ["Q1", "Q2"]) for (const p of lib.get(q(ref).def).symbol.pins) {
    const at = A.world([p.x, p.y], q(ref));
    assert.ok(ends.some(e => nearP(e, at)), ref + "." + p.number + " ends on a wire the designer drew: " + at);
  }
  // In the other order (mirror, then turn: angle 270) Q2's collector and emitter leave their wires.
  const wrongOrder = {...q("Q2"), angle:270}, pins = lib.get(q("Q2").def).symbol.pins;
  assert.deepEqual(pins.filter(p => ends.some(e => nearP(e, A.world([p.x, p.y], wrongOrder)))).map(p => p.number), ["1"]);
}
// (b) ORIENTATION 3, ISMIRRORED=T: the 6-channel ESD suppressor D6 (TPD6E05U06) of the Antmicro
// UltraScale+ Processing Module (github.com/antmicro/ultrascale-plus-processing-module at 8e71dc71,
// PCB/Interfaces.SchDoc records 718-743, wires 751-757 and junction 1660, Apache-2.0, Antmicro),
// verbatim apart from dropped cosmetic fields. D0 is the same symbol's unrotated, unmirrored master
// from Libraries/US-Plus-CPM.SCHLIB (TPD6E05U06/Data records 0-17, same UNIQUEID=HAHJIOSF) placed at
// (100, 820). Undoing ORIENTATION 3 then mirror recovers the exact SchLib symbol and lands all 8 of
// D6's pins on the designer's wires (7 on wire endpoints, pin 10 at the junction on wire 751); under
// the reverse order (mirror, then turn: angle 90), none of the 8 pins touch any wire.
{
  const poly = (i, pts) => "|RECORD=6|OWNERINDEX=" + i + "|OWNERPARTID=1|LINEWIDTH=1|LOCATIONCOUNT=" + pts.length +
    pts.map((p, k) => "|X" + (k + 1) + "=" + p[0] + "|Y" + (k + 1) + "=" + p[1]).join("");
  const wire = pts => "|RECORD=27|LINEWIDTH=1|LOCATIONCOUNT=" + pts.length +
    pts.map((p, k) => "|X" + (k + 1) + "=" + p[0] + "|Y" + (k + 1) + "=" + p[1]).join("");
  const rows = ["|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4", "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial"];
  const add = r => rows.push(r) - 2;
  // D6 verbatim from PCB/Interfaces.SchDoc (records 718-743): ORIENTATION=3, ISMIRRORED=T at (360, 820).
  let i = add("|RECORD=1|LIBREFERENCE=TPD6E05U06|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|LOCATION.X=360|LOCATION.Y=820|ISMIRRORED=T|ORIENTATION=3|CURRENTPARTID=1");
  add("|RECORD=14|OWNERINDEX=" + i + "|OWNERPARTID=1|LOCATION.X=330|LOCATION.Y=780|CORNER.X=420|CORNER.Y=820|ISSOLID=T");
  for (const [x, name, num] of [[340, "CH1", 14], [350, "CH2", 13], [360, "CH3", 12], [370, "CH4", 11], [400, "GND", 5], [380, "CH5", 9], [390, "CH6", 8], [410, "GND", 10]]) {
    add("|RECORD=2|OWNERINDEX=" + i + "|OWNERPARTID=1|ELECTRICAL=4|PINCONGLOMERATE=57|PINLENGTH=20|LOCATION.X=" + x + "|LOCATION.Y=820|NAME=" + name + "|DESIGNATOR=" + num);
  }
  add(poly(i, [[351, 789], [373, 789]]));
  add(poly(i, [[366, 785], [360, 789], [366, 793], [366, 785]]));
  add(poly(i, [[360, 792], [360, 786], [361, 786]]));
  add("|RECORD=34|OWNERINDEX=" + i + "|OWNERPARTID=-1|LOCATION.X=330|LOCATION.Y=760|TEXT=D6|NAME=Designator|ISMIRRORED=T");
  // D0: unrotated, unmirrored master from Libraries/US-Plus-CPM.SCHLIB (TPD6E05U06/Data) placed at (100, 820).
  i = add("|RECORD=1|LIBREFERENCE=TPD6E05U06|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|LOCATION.X=100|LOCATION.Y=820|CURRENTPARTID=1");
  add("|RECORD=14|OWNERINDEX=" + i + "|OWNERPARTID=1|LOCATION.X=100|LOCATION.Y=760|CORNER.X=140|CORNER.Y=850|ISSOLID=T");
  for (const [dy, name, num] of [[20, "CH1", 14], [10, "CH2", 13], [0, "CH3", 12], [-10, "CH4", 11], [-40, "GND", 5], [-20, "CH5", 9], [-30, "CH6", 8], [-50, "GND", 10]]) {
    add("|RECORD=2|OWNERINDEX=" + i + "|OWNERPARTID=1|ELECTRICAL=4|PINCONGLOMERATE=58|PINLENGTH=20|LOCATION.X=100|LOCATION.Y=" + (820 + dy) + "|NAME=" + name + "|DESIGNATOR=" + num);
  }
  add(poly(i, [[131, 829], [131, 807]]));
  add(poly(i, [[135, 814], [131, 820], [127, 814], [135, 814]]));
  add(poly(i, [[128, 820], [134, 820], [134, 819]]));
  add("|RECORD=34|OWNERINDEX=" + i + "|OWNERPARTID=-1|LOCATION.X=100|LOCATION.Y=850|TEXT=D0|NAME=Designator");
  // Wires 751-757 and junction 1660 from PCB/Interfaces.SchDoc.
  const wires = [
    [[440, 830], [440, 840], [400, 840]],
    [[340, 840], [340, 960]],
    [[350, 950], [350, 840]],
    [[360, 940], [360, 840]],
    [[370, 920], [370, 840]],
    [[380, 900], [380, 840]],
    [[390, 890], [390, 840]]
  ];
  for (const w of wires) add(wire(w));
  add("|RECORD=29|OWNERPARTID=-1|LOCATION.X=410|LOCATION.Y=840");

  const realText = rows.join("\r\n");
  const sheetRead = WaffleSCH.read("Interfaces.SchDoc", null, realText), sheetDoc = sheetRead.documents[0];
  const part = ref => sheetDoc.items.find(it => it.kind === "part" && it.ref === ref);
  const d6 = part("D6"), d0 = part("D0");
  assert.deepEqual([[!!d0.mirror, d0.angle], [!!d6.mirror, d6.angle]], [[false, 0], [true, 270]]);
  assert.equal(sheetRead.library.length, 1, "real ORIENTATION 3 mirrored D6 shares one library definition with its SchLib master");
  assert.equal(d6.def, d0.def, "D6 is TPD6E05U06 turned by ORIENTATION 3 and then mirrored");

  const onSeg = (p, a, b, tol = 1e-5) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], len2 = dx * dx + dy * dy;
    if (len2 < tol * tol) return nearP(p, a, tol);
    const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2;
    return t >= -tol && t <= 1 + tol && nearP(p, [a[0] + t * dx, a[1] + t * dy], tol);
  };
  const segs = wires.flatMap(w => w.slice(1).map((q, k) => [sheet(...w[k]), sheet(...q)]));
  const ends = wires.flatMap(w => [w[0], w.at(-1)]).map(([x, y]) => sheet(x, y));
  const onAnyWire = p => segs.some(([a, b]) => onSeg(p, a, b));
  const pins = sheetRead.library[0].symbol.pins;
  assert.equal(pins.length, 8);
  for (const p of pins) {
    const at = A.world([p.x, p.y], d6);
    assert.ok(onAnyWire(at), "D6." + p.number + " lands on a wire the designer drew: " + at);
    if (p.number !== "10") assert.ok(ends.some(e => nearP(e, at)), "D6." + p.number + " ends on a wire endpoint: " + at);
    else assert.ok(nearP(at, sheet(410, 840)), "D6.10 lands on the junction at (410, 840): " + at);
  }
  // In the reverse order (mirror, then turn: angle 90), none of D6's 8 pins touch any wire.
  const wrongOrder = {...d6, angle:90};
  assert.deepEqual(pins.filter(p => onAnyWire(A.world([p.x, p.y], wrongOrder))).map(p => p.number), []);

  // Independent oracle agrees on all 16 pins (D6 + D0).
  const project = A.project("Interfaces"); project.documents = sheetRead.documents; project.library = sheetRead.library;
  const want = S.readAltiumSch([{name:"Interfaces.SchDoc", bytes:new TextEncoder().encode(realText)}]);
  const cmp = S.compareSchematics(want, S.readWaffleSch(project), {checkSwapGroup:false, tolMm:1e-4});
  assert.equal(cmp.pins.compared, 16);
  assert.deepEqual([cmp.pins.missing, cmp.pins.wrongPos, cmp.components.missing, cmp.components.duplicate], [[], [], [], []]);

  // Altium export round-trips D6 cleanly with mirror: true, angle: 270 and every pin in place.
  const out = WaffleAltiumExport.exportSchematic(project, sheetDoc);
  const back = WaffleSCH.read("InterfacesBack.SchDoc", null, out.content);
  const b6 = back.documents[0].items.find(it => it.kind === "part" && it.ref === "D6");
  const bDef = back.library.find(d => d.id === b6.def);
  assert.equal(!!b6.mirror, true, "D6 writes and reads back its mirror");
  assert.equal(b6.angle, 270, "D6 writes and reads back its angle");
  for (const p of pins) {
    const aW = A.world([p.x, p.y], d6), bp = bDef.symbol.pins.find(q => q.number === p.number), bW = A.world([bp.x, bp.y], b6);
    assert.ok(nearP([bW[0] - b6.x, bW[1] - b6.y], [aW[0] - d6.x, aW[1] - d6.y], 1e-4), "D6." + p.number + " round-trips cleanly");
  }
}

// 6. Canonicalization across rotations and mirrors for:
//    (a) 360° full-circle RECORD=12 arcs,
//    (b) RECORD=8 ellipses and RECORD=11 partial elliptical arcs (including mirrored point reversal),
//    (c) RECORD=4 text (s.align is not mutated from undefined on mirrored components).
{
  const ang = v => ((Math.atan2(v[1], v[0]) * 180 / Math.PI) % 360 + 360) % 360;
  const FULL_ARC = {c:[2, -3], r:4};
  const ELLIPSE = {c:[-5, 2], rx:6, ry:3};
  const EARC = {c:[3, 4], rx:6, ry:3, start:10, end:70};
  const rows = ["|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4", "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial"];
  const expected = [];
  for (const [k, [ref, x, y, o, m]] of SPECS.entries()) {
    const idx = rows.length - 1, f = frame(o, m), at = p => { const q = f(p); return [x + q[0], y + q[1]]; };
    rows.push("|RECORD=1|LIBREFERENCE=Curves|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=" + x + "|LOCATION.Y=" + y +
      (o ? "|ORIENTATION=" + o : "") + (m ? "|ISMIRRORED=T" : ""));
    // (a) 360° RECORD=12 full circle with varying start/end conventions (0..360, 90..90, 45..405)
    const fc = at(FULL_ARC.c), faStarts = [0, 90, 45, 180, 270, 30, 120, 60];
    const fs0 = faStarts[k], fe0 = k % 2 === 0 ? fs0 + 360 : fs0;
    rows.push("|RECORD=12|OWNERINDEX=" + idx + "|OWNERPARTID=1|LOCATION.X=" + fc[0] + "|LOCATION.Y=" + fc[1] + "|RADIUS=" + FULL_ARC.r + "|STARTANGLE=" + fs0 + "|ENDANGLE=" + fe0);
    // (b1) RECORD=8 full ellipse (odd ORIENTATION swaps horizontal/vertical semi-axes on the sheet)
    const ec = at(ELLIPSE.c), erx = o % 2 ? ELLIPSE.ry : ELLIPSE.rx, ery = o % 2 ? ELLIPSE.rx : ELLIPSE.ry;
    rows.push("|RECORD=8|OWNERINDEX=" + idx + "|OWNERPARTID=1|LOCATION.X=" + ec[0] + "|LOCATION.Y=" + ec[1] + "|RADIUS=" + erx + "|SECONDARYRADIUS=" + ery);
    // (b2) RECORD=11 partial elliptical arc: transform parametric angle along the rotated/mirrored sheet axes.
    const eac = at(EARC.c), earx = o % 2 ? EARC.ry : EARC.rx, eary = o % 2 ? EARC.rx : EARC.ry;
    const paramAngle = deg => {
      const q = f([EARC.rx * Math.cos(deg * Math.PI / 180), EARC.ry * Math.sin(deg * Math.PI / 180)]);
      return ang([q[0] / earx, q[1] / eary]);
    };
    const [es, ee] = m ? [paramAngle(EARC.end), paramAngle(EARC.start)] : [paramAngle(EARC.start), paramAngle(EARC.end)];
    rows.push("|RECORD=11|OWNERINDEX=" + idx + "|OWNERPARTID=1|LOCATION.X=" + eac[0] + "|LOCATION.Y=" + eac[1] + "|RADIUS=" + earx + "|SECONDARYRADIUS=" + eary + "|STARTANGLE=" + es + "|ENDANGLE=" + ee);
    rows.push("|RECORD=34|OWNERINDEX=" + idx + "|OWNERPARTID=-1|LOCATION.X=" + x + "|LOCATION.Y=" + (y + 15) + "|NAME=Designator|TEXT=" + ref);
    const earcEnds = [EARC.start, EARC.end].map(deg => sheet(...at([EARC.c[0] + EARC.rx * Math.cos(deg * Math.PI / 180), EARC.c[1] + EARC.ry * Math.sin(deg * Math.PI / 180)])));
    expected.push({ref, o, m, fc: sheet(...fc), ec: sheet(...ec), erx: mil10(erx), ery: mil10(ery), earcEnds});
  }
  const res = WaffleSCH.read("Curves.SchDoc", null, rows.join("\r\n")), d = res.documents[0], lib = new Map(res.library.map(x => [x.id, x]));
  assert.equal(res.library.length, 1, "all 8 rotated/mirrored placements with 360° arc, ellipse and elliptical arc share one library definition");
  const sym = res.library[0].symbol;
  const fullArc = sym.shapes.find(s => s.arc);
  const fullEll = sym.shapes.find(s => s.ellipse && s.closed);
  const partEll = sym.shapes.find(s => s.ellipse && !s.closed);
  assert.deepEqual([fullArc.arc.start, fullArc.arc.end], [0, 360], "full-circle RECORD=12 canonicalizes to 0..360");
  assert.ok(WaffleSchCurves.arc(fullArc), "canonical full-circle arc validates in WaffleSchCurves");
  assert.ok(WaffleSchCurves.ellipse(fullEll), "canonical RECORD=8 ellipse validates in WaffleSchCurves");
  assert.ok(WaffleSchCurves.ellipse(partEll), "canonical RECORD=11 elliptical arc validates in WaffleSchCurves");
  for (const e of expected) {
    const it = d.items.find(i => i.kind === "part" && i.ref === e.ref);
    assert.equal(it.def, res.library[0].id, e.ref + " shares the single curves definition");
    assert.ok(nearP(A.world([fullArc.arc.x, fullArc.arc.y], it), e.fc, 1e-5), e.ref + " full arc centre matches");
    // Every sample of the RECORD=8 ellipse lies on the expected sheet ellipse.
    for (const pt of fullEll.points) {
      const w = A.world(pt, it), val = ((w[0] - e.ec[0]) / e.erx) ** 2 + ((w[1] - e.ec[1]) / e.ery) ** 2;
      assert.ok(near(val, 1, 1e-4), e.ref + " ellipse sample lies on sheet ellipse");
    }
    // Endpoints of the RECORD=11 elliptical arc land on the expected sheet endpoints.
    const ends = [partEll.points[0], partEll.points.at(-1)].map(pt => A.world(pt, it));
    assert.ok(e.earcEnds.every(q => ends.some(p => nearP(p, q, 1e-4))), e.ref + " elliptical arc endpoints match");
  }

  // (c) RECORD=4 text on unmirrored (JUSTIFICATION=0 left) vs mirrored (JUSTIFICATION=2 right) components:
  // s.align stays undefined on both, s.schPaint.align normalizes to "left", and both share one definition.
  const textRows = [
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4",
    "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial",
    "|RECORD=1|LIBREFERENCE=Labeled|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100",
    "|RECORD=4|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=104|LOCATION.Y=102|FONTID=1|JUSTIFICATION=0|TEXT=CLK",
    "|RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=100|LOCATION.Y=115|NAME=Designator|TEXT=U1",
    "|RECORD=1|LIBREFERENCE=Labeled|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=300|LOCATION.Y=100|ISMIRRORED=T",
    "|RECORD=4|OWNERINDEX=4|OWNERPARTID=1|LOCATION.X=296|LOCATION.Y=102|FONTID=1|JUSTIFICATION=2|TEXT=CLK",
    "|RECORD=34|OWNERINDEX=4|OWNERPARTID=-1|LOCATION.X=300|LOCATION.Y=115|NAME=Designator|TEXT=U2"
  ];
  const textRead = WaffleSCH.read("TextMirror.SchDoc", null, textRows.join("\r\n"));
  assert.equal(textRead.library.length, 1, "unmirrored and mirrored RECORD=4 text share one library definition");
  const txtShape = textRead.library[0].symbol.shapes.find(s => s.kind === "text");
  assert.equal(txtShape.align, undefined, "RECORD=4 text does not mutate undefined s.align on mirrored parts");
  assert.equal(txtShape.schPaint.align, "left", "schPaint.align normalizes consistently");

  // (d) 1-decimal rotated arcs (179.9..59.9 vs 359.9..239.9, both 240° spans where float subtraction
  //     otherwise straddles 240.00000000000003 vs 239.99999999999997) deduplicate to 1 definition for
  //     both RECORD=12 and RECORD=11, and full-ellipse RECORD=11 canonicalizes to sweep: 360.
  const decimalRows = [
    "|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4",
    "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial",
    "|RECORD=1|LIBREFERENCE=DecArc|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100",
    "|RECORD=12|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=100|LOCATION.Y=100|RADIUS=4|STARTANGLE=179.9|ENDANGLE=59.9",
    "|RECORD=11|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=100|LOCATION.Y=100|RADIUS=6|SECONDARYRADIUS=3|STARTANGLE=179.9|ENDANGLE=59.9",
    "|RECORD=11|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=100|LOCATION.Y=100|RADIUS=6|SECONDARYRADIUS=3|STARTANGLE=0|ENDANGLE=360",
    "|RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=100|LOCATION.Y=115|NAME=Designator|TEXT=U1",
    "|RECORD=1|LIBREFERENCE=DecArc|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=300|LOCATION.Y=100|ORIENTATION=2",
    "|RECORD=12|OWNERINDEX=6|OWNERPARTID=1|LOCATION.X=300|LOCATION.Y=100|RADIUS=4|STARTANGLE=359.9|ENDANGLE=239.9",
    "|RECORD=11|OWNERINDEX=6|OWNERPARTID=1|LOCATION.X=300|LOCATION.Y=100|RADIUS=6|SECONDARYRADIUS=3|STARTANGLE=359.9|ENDANGLE=239.9",
    "|RECORD=11|OWNERINDEX=6|OWNERPARTID=1|LOCATION.X=300|LOCATION.Y=100|RADIUS=6|SECONDARYRADIUS=3|STARTANGLE=90|ENDANGLE=90",
    "|RECORD=34|OWNERINDEX=6|OWNERPARTID=-1|LOCATION.X=300|LOCATION.Y=115|NAME=Designator|TEXT=U2"
  ];
  const decRead = WaffleSCH.read("DecArc.SchDoc", null, decimalRows.join("\r\n"));
  assert.equal(decRead.library.length, 1, "1-decimal rotated RECORD=11/12 arcs (179.9..59.9 vs 359.9..239.9) share one library definition");
  const decFullEll = decRead.library[0].symbol.shapes.find(s => s.ellipse && s.ellipse.sweep === 360);
  assert.ok(decFullEll && WaffleSchCurves.ellipse(decFullEll), "full RECORD=11 ellipse canonicalizes to sweep 360");
  const decPartEll = decRead.library[0].symbol.shapes.find(s => s.ellipse && s.ellipse.sweep === 240);
  assert.ok(decPartEll && WaffleSchCurves.ellipse(decPartEll), "240° RECORD=11 elliptical arc has exact rounded sweep 240");
}
console.log("PASS mirrored Altium components keep part.mirror, their pins, lines and arcs, and one shared symbol");
