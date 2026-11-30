"use strict";
// Mirrored Altium schematic components (app/formats/sch-import.js).
//
// A SchDoc stores a placed component's pins and graphics where they are drawn on the sheet, with
// ORIENTATION and ISMIRRORED beside them. The import keeps ISMIRRORED as part.mirror and undoes both
// the turn and the mirror to share the component's library geometry, so:
//   1. every pin and graphic lands where the file draws it (checked against the file's own records
//      and against the independent reader in tests/e2e/sch-oracle.cjs);
//   2. a mirrored and an unmirrored placement of one symbol share one definition;
//   3. an arc keeps its ends and its sweep through the mirror;
//   4. the Altium writer's ORIENTATION and ISMIRRORED read back as the same frame.
const assert = require("node:assert/strict"), path = require("node:path");
globalThis.CFB = require("../../app/vendor/cfb.min.js");
for (const f of ["model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "query", "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour",
  "net-intent", "signals", "rules", "project-rules", "import-rules", "pcb-text-rich", "pcb-text", "pcb-draw", "zip", "import-link", "source-file", "sch-import", "altium-rules", "pcb-import", "sexpr", "io", "altium-export"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const S = require(path.join(__dirname, "../e2e/sch-oracle.cjs"));
const A = Atrium;
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;
const nearP = (p, q, tol = 1e-6) => near(p[0], q[0], tol) && near(p[1], q[1], tol);
const mil10 = v => v * 0.254;                   // Altium's 10 mil unit in millimetres
const sheet = (x, y) => [mil10(x), -mil10(y)];  // an Altium point (Y up) on Waffle's sheet (Y down)

// One symbol in its own frame (Altium units, Y up, relative to the component's location): two pins
// (body end, direction 0 right / 1 up / 2 left / 3 down, length), a polyline and a quarter arc.
const PINS = [{n:"1", at:[10, 0], dir:0, len:10}, {n:"2", at:[5, 10], dir:1, len:10}];
const LINE = [[0, 0], [8, 4]];
const ARC = {c:[4, 0], r:3, start:0, end:90};
const DIRS = [[1, 0], [0, 1], [-1, 0], [0, -1]];
// Altium's frame for ORIENTATION o (counter-clockwise quarter turns) and ISMIRRORED: the mirror
// reflects the symbol's X, then the turn, the frame altium-export.js writes for part.mirror and angle.
const frame = (o, m) => ([a, b]) => { let p = [m ? -a : a, b]; for (let k = 0; k < o; k++) p = [-p[1], p[0]]; return p; };
const dirIndex = v => DIRS.findIndex(d => near(d[0], v[0]) && near(d[1], v[1]));

function component(idx, ref, x, y, o, m) {
  const f = frame(o, m), at = p => { const q = f(p); return [x + q[0], y + q[1]]; };
  const rows = ["|RECORD=1|LIBREFERENCE=Flag|PARTCOUNT=2|DISPLAYMODECOUNT=1|OWNERPARTID=-1|CURRENTPARTID=1|LOCATION.X=" + x + "|LOCATION.Y=" + y +
    (o ? "|ORIENTATION=" + o : "") + (m ? "|ISMIRRORED=T" : "")];
  for (const p of PINS) {
    const [px, py] = at(p.at), dir = dirIndex(f(DIRS[p.dir]));
    rows.push("|RECORD=2|OWNERINDEX=" + idx + "|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|ELECTRICAL=4|PINCONGLOMERATE=" + dir + "|PINLENGTH=" + p.len +
      "|LOCATION.X=" + px + "|LOCATION.Y=" + py + "|NAME=P" + p.n + "|DESIGNATOR=" + p.n);
  }
  const [a, b] = LINE.map(at);
  rows.push("|RECORD=6|OWNERINDEX=" + idx + "|OWNERPARTID=1|LOCATIONCOUNT=2|X1=" + a[0] + "|Y1=" + a[1] + "|X2=" + b[0] + "|Y2=" + b[1]);
  // The arc's ends move with the frame; a mirror reverses its counter-clockwise sweep.
  const c = at(ARC.c), ends = [ARC.start, ARC.end].map(t => f([Math.cos(t * Math.PI / 180), Math.sin(t * Math.PI / 180)]));
  const ang = v => ((Math.atan2(v[1], v[0]) * 180 / Math.PI) % 360 + 360) % 360;
  const [s, e] = m ? [ang(ends[1]), ang(ends[0])] : [ang(ends[0]), ang(ends[1])];
  rows.push("|RECORD=12|OWNERINDEX=" + idx + "|OWNERPARTID=1|LOCATION.X=" + c[0] + "|LOCATION.Y=" + c[1] + "|RADIUS=" + ARC.r + "|STARTANGLE=" + s + "|ENDANGLE=" + e);
  rows.push("|RECORD=34|OWNERINDEX=" + idx + "|OWNERPARTID=-1|LOCATION.X=" + x + "|LOCATION.Y=" + (y + 15) + "|NAME=Designator|TEXT=" + ref);
  // Where the file draws each pin's connection end and the arc's ends, on Waffle's sheet.
  const ends2 = PINS.map(p => { const [bx, by] = at(p.at), d = f(DIRS[p.dir]); return {n:p.n, at:sheet(bx + p.len * d[0], by + p.len * d[1])}; });
  const arcEnds = [ARC.start, ARC.end].map(t => { const q = at([ARC.c[0] + ARC.r * Math.cos(t * Math.PI / 180), ARC.c[1] + ARC.r * Math.sin(t * Math.PI / 180)]); return sheet(q[0], q[1]); });
  return {rows, ref, pins:ends2, arcEnds, line:[a, b].map(q => sheet(q[0], q[1])), o, m};
}

function document(specs) {
  const rows = ["|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=4", "|RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Arial"], placed = [];
  for (const [ref, x, y, o, m] of specs) {
    const c = component(rows.length - 1, ref, x, y, o, m);
    rows.push(...c.rows); placed.push(c);
  }
  return {text:rows.join("\r\n"), placed};
}

const SPECS = [["U1", 100, 100, 0, false], ["U2", 300, 100, 0, true], ["U3", 500, 100, 1, true], ["U4", 700, 100, 2, true], ["U5", 900, 100, 3, false]];
const {text, placed} = document(SPECS);
const read = AtriumSCH.read("Mirror.SchDoc", null, text), doc = read.documents[0], defs = new Map(read.library.map(d => [d.id, d]));
const partOf = ref => doc.items.find(i => i.kind === "part" && i.ref === ref);

// 1. The mirror is kept, the turn is ORIENTATION's, and every pin, line and arc lands where the file draws it.
for (const c of placed) {
  const it = partOf(c.ref), def = defs.get(it.def);
  assert.equal(!!it.mirror, c.m, c.ref + " keeps ISMIRRORED as part.mirror");
  assert.equal(it.angle, ((4 - c.o) % 4) * 90, c.ref + " keeps ORIENTATION as its angle");
  for (const p of c.pins) {
    const pin = def.symbol.pins.find(q => q.number === p.n);
    assert.ok(nearP(A.world([pin.x, pin.y], it), p.at), c.ref + "." + p.n + " lands at " + p.at + ", not " + A.world([pin.x, pin.y], it));
  }
  const line = def.symbol.shapes.find(s => s.kind === "path" && s.points.length === 2 && !s.arc && s.points.every(q => !def.symbol.pins.some(pin => nearP(q, [pin.x, pin.y]))));
  assert.ok(line && c.line.every(q => line.points.some(l => nearP(A.world(l, it), q))), c.ref + " draws its polyline where the file does");
  const arc = def.symbol.shapes.find(s => s.arc);
  const local = t => [arc.arc.x + arc.arc.r * Math.cos(t * Math.PI / 180), arc.arc.y + arc.arc.r * Math.sin(t * Math.PI / 180)];
  const drawn = [arc.arc.start, arc.arc.end].map(t => A.world(local(t), it));
  assert.ok(c.arcEnds.every(q => drawn.some(d => nearP(d, q, 1e-5))), c.ref + " arc ends land at the file's: " + JSON.stringify({drawn, file:c.arcEnds}));
  assert.ok(near(arc.arc.end - arc.arc.start, 90, 1e-6), c.ref + " arc keeps its 90 degree sweep");
  // The sampled arc runs through the file's arc: its middle sample is at 45 degrees on the circle.
  const mid = A.world(arc.points[Math.floor(arc.points.length / 2)], it), centre = sheet(...frame(c.o, c.m)(ARC.c).map((v, k) => v + SPECS.find(s => s[0] === c.ref)[1 + k]));
  assert.ok(near(Math.hypot(mid[0] - centre[0], mid[1] - centre[1]), mil10(ARC.r), 1e-5), c.ref + " arc samples stay on the circle");
}
// 2. A mirrored placement (U2) and an unmirrored one (U1) of one symbol share its definition.
assert.equal(partOf("U2").def, partOf("U1").def, "the mirror is undone before the symbol is shared");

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
  const out = AtriumAltiumExport.exportSchematic(project, doc);
  const back = AtriumSCH.read("Back.SchDoc", null, out.content), backDefs = new Map(back.library.map(d => [d.id, d]));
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
console.log("PASS mirrored Altium components keep part.mirror, their pins, lines and arcs, and one shared symbol");
