"use strict";
// IDF 3.0 (mcad-idf.js): the .emn/.emp written for the test board read back proposes nothing; an
// MCAD edit of the .emn (component moved and flipped, outline changed, a new hole, a keep-out
// height) is proposed, accepted, and then the board matches; arcs and circles; caps.
const assert = require("node:assert/strict");
const {pointSeg} = require("../support/segment-distance.cjs");
require("../support/app-source-paths.cjs").need("WaffleMCAD", "WafflePCBEdit");
require("./mcad-board.js");
// Most cases read the board file alone. A library without packages stands in, so that only the case below meets the note on a missing one.
const MC = WaffleMCAD, F = {...WaffleIDF, read: (emn, emp = "\n", trace) => WaffleIDF.read(emn, emp, trace)};
const DATE = "2026-11-19T12:00:00Z";
{
  const p = mcadBoard(), d = p.documents[0];
  p.variants = [{id: "v", name: "Test", parts: {pJ1: {fitted: false}, pR1: {alternate: {def: "qfn", value: "Alt"}}}}];
  p.activeVariant = "v";
  d.items[0].model3d = {height: 10};
  for (const variant of [undefined, null, "Test"]) {
    const w = F.write(p, d, {variant, pinHoles: true});
    const idf = F.read(w.emn.text, w.emp.text), step = WaffleSTEP.model(p, d, {variant});
    assert.deepEqual(idf.parts.map(q => q.ref), step.parts.map(q => q.ref));
    const height = variant === null ? 10 : 0.9;
    assert.equal(step.parts.find(q => q.id === "pR1").body.z1, height);
    assert.equal(MC.snapshot(p, d, {variant}).parts.find(q => q.id === "pR1").height, height);
    assert.equal(w.stats.holes, 5, "the unpopulated connector keeps all three holes");
    if (variant !== null) {
      assert.match(w.emn.text, /"QFN16" "qfn_0\.9" "R1"/);
      assert.doesNotMatch(w.emn.text, /"J1"/);
    }
  }
}
{
  const p = mcadBoard(), d = p.documents[0], w = F.write(p, d, {date: DATE});
  assert.equal(w.emn.name, "Board.emn"); assert.equal(w.emp.name, "Board.emp");
  assert.match(w.emn.text, /^\.HEADER\nBOARD_FILE 3\.0 "Waffle 2" 2026\/11\/19\.12:00:00 1\n"Board" MM\n\.END_HEADER\n\.BOARD_OUTLINE ECAD\n1\.6\d*\n/);
  assert.match(w.emn.text, /\n0 55 0 90\n|\n0 60 -5 -90\n|\n0 55 0 -90\n|\n0 60 -5 90\n/, "the rounded corner is an arc record");
  assert.match(w.emn.text, /3\.2 4 -36 NPTH BOARD MTG ECAD/);
  assert.match(w.emn.text, /"R0603" "res_0\.5" "R1"\n10 -10 0 0 TOP PLACED/);
  assert.match(w.emn.text, /"QFN16" "qfn_0\.9" "U1"\n40 -12 0 90 BOTTOM PLACED/);
  assert.match(w.emn.text, /"JST-2" "conn_6" "J1"\n45 -32 0 180 TOP ECAD/, "a locked part is ECAD-owned");
  assert.match(w.emn.text, /\.PLACE_KEEPOUT ECAD\nBOTH 0\n/, "an area from the board up to 2.5 mm leaves no part room"); assert.match(w.emn.text, /\.ROUTE_KEEPOUT ECAD\nTOP\n/);
  assert.match(w.emp.text, /\.ELECTRICAL\n"QFN16" "qfn_0\.9" MM 0\.9\n0 /);
  const copy = mcadBoard();
  assert.deepEqual(F.write(copy, copy.documents[0], {date: DATE}).emn.text, w.emn.text, "deterministic");
  // Round trip: nothing to propose.
  const des = F.read(w.emn.text, w.emp.text);
  assert.equal(des.parts.length, 3); assert.equal(des.board.cutouts.length, 1); assert.ok(Math.abs(des.board.thickness - 1.6) < 0.01);
  assert.deepEqual(MC.compare(p, d, des).map(x => x.label), []);
  // An MCAD edit: R1 moved and turned, U1 flipped to the top, a new mounting hole, the board 2 mm taller, the keep-out only for parts over 4 mm.
  const edited = w.emn.text
    .replace("10 -10 0 0 TOP PLACED", "11 -9 0 45 TOP PLACED")
    .replace("40 -12 0 90 BOTTOM PLACED", "40 -12 0 0 TOP PLACED")
    .replace(".END_DRILLED_HOLES", "2.5 30 -2 NPTH BOARD MTG MCAD\n.END_DRILLED_HOLES")
    .replace(/\n0 0 -40 0\n/g, "\n0 0 -42 0\n").replace(/\n0 60 -40 0\n/g, "\n0 60 -42 0\n")
    .replace("BOTH 0\n", "BOTH 4\n");
  const {proposals} = MC.receive(p, d, F.read(edited, w.emp.text), {file: "x.emn"});
  const kinds = proposals.map(x => x.kind + ":" + (x.ref || "")).sort();
  assert.deepEqual(kinds, ["hole-add:", "keepout-change:", "outline:", "place:R1", "place:U1"], JSON.stringify(kinds));
  assert.deepEqual(proposals.find(x => x.ref === "R1").after, {x: 11, y: 9, angle: 315, side: "Top"});
  for (const x of proposals) MC.accept(p, d, x.id);
  assert.deepEqual(MC.compare(p, d, F.read(edited, w.emp.text)).map(x => x.label), [], "the board matches the edited IDF");
  assert.ok(d.outline.some(q => q[1] === 42));
  assert.deepEqual(d.items.find(i => i.id === "k1").mcadZ, [4, null]);
  // A hole removed in MCAD is proposed for removal (IDF is a full data set).
  const removed = F.write(p, d, {date: DATE}).emn.text.replace(/\n3\.2 4 -36 NPTH BOARD MTG ECAD/, "");
  assert.deepEqual(MC.compare(p, d, F.read(removed)).map(x => x.kind), ["hole-remove"]);
}
// Waffle 0.8.9 and earlier count a bottom part's angle from the top and write the upper limit of a keep-out. Their files
// carry "Waffle" without a number and still propose nothing; an edit in one is read. A tool that leaves the name out gets a note.
{
  const p = mcadBoard(), d = p.documents[0], w = F.write(p, d, {date: DATE}), older = w.emn.text.replace('"Waffle 2"', '"Waffle"').replace("0 90 BOTTOM", "0 270 BOTTOM").replace("BOTH 0\n", "BOTH 2.5\n");
  const labels = text => MC.compare(p, d, F.read(text, w.emp.text)).map(x => x.label);
  assert.deepEqual(labels(older), []);
  assert.deepEqual(MC.compare(p, d, F.read(older.replace("0 270 BOTTOM", "0 300 BOTTOM"))).map(x => [x.ref, x.after.angle]), [["U1", 60]]);
  assert.match(labels(older.replace("BOTH 2.5\n", "BOTH 4\n")).join(), /^Keep-out \(component\) from 4 mm up changed$/);
  assert.match(labels(older.replace('"Waffle"', '"MCAD"')).join("|"), /^U1 rotated\|The angles of components on the bottom look counted the other way round/);
  assert.deepEqual(labels(w.emn.text.replace('"Waffle 2"', '"MCAD"')), []);
  // The tool writes because somebody edited: one part more is turned there, in a file of the older count and in one of today's.
  for (const [ref, x, angle] of [["U2", 30, 30], ["U3", 20, 0]]) d.items.push({...d.items.find(i => i.ref === "U1"), id: "p" + ref, ref, x, angle});
  const now = F.write(p, d, {date: DATE}).emn.text.replace('"Waffle 2"', '"MCAD"'), old = now.replace(/^(\S+ \S+ \S+) (\S+) BOTTOM/gm, (_, at, angle) => at + " " + (360 - angle) % 360 + " BOTTOM");
  const read = (text, from, to) => { const edited = text.replace(from + " BOTTOM", to + " BOTTOM"); assert.notEqual(edited, text); return labels(edited).map(l => l.split(",")[0]); };
  const note = "The angles of components on the bottom look counted the other way round";
  assert.deepEqual(read(old, "20 -12 0 0", "20 -12 0 45"), ["U1 rotated", "U2 rotated", "U3 rotated", note]);
  assert.deepEqual(read(now, "40 -12 0 90", "40 -12 0 270"), ["U1 rotated"], "a part turned to the opposite angle, among others that kept theirs");
}
// A cutout cut short is not one MCAD removed, nor is a slot, which IDF has as a cutout.
{
  const p = mcadBoard(), d = p.documents[0];
  d.items.push({id: "s1", kind: "pad", number: "", x: 10, y: 34, w: 4, h: .8, drill: .8, slotLength: 4, shape: "round", layer: "Multi", net: "", plated: false});
  const w = F.write(p, d, {date: DATE});
  for (const [loop, cut] of [["1", () => ""], ["2", () => ""], ["1", (l, n) => n === 2 ? l.replace(/ \S+$/, "") : l]]) {
    let n = 0;
    const text = w.emn.text.split("\n").map(l => !new RegExp("^" + loop + " \\S+ \\S+ \\S+$").test(l) || ++n < 2 ? l : cut(l, n)).join("\n"), labels = MC.compare(p, d, F.read(text, w.emp.text)).map(x => x.label);
    assert.ok(n > 1 && labels.length === 1, labels.join("|"));
    assert.match(labels[0], /^A cutout of the board could not be read, so the board keeps its own cutouts, and holes missing/);
  }
}
// A stray line in .PLACEMENT is skipped alone: it must not pair with the next component's name record.
{
  const head = ".HEADER\nBOARD_FILE 3.0 \"X\" 2026/01/01.00:00:00 1\n\"B\" MM\n.END_HEADER\n.PLACEMENT\n";
  const omitted = [], trace = {omitted: (...a) => omitted.push(a)};
  for (const stray of ["STRAY", "1 2 3 4 5 6", "\"P\" \"Q\" \"R0\""]) {
    const des = F.read(head + "\"P\" \"Q\" \"R1\"\n1 2 0 0 TOP PLACED\n" + stray + "\n\"P\" \"Q\" \"R2\"\n3 4 0 90 BOTTOM PLACED\n.END_PLACEMENT\n", null, trace);
    assert.deepEqual(des.parts.map(q => [q.ref, q.x, q.y, q.side]), [["R1", 1, -2, "Top"], ["R2", 3, -4, "Bottom"]], stray);
  }
  assert.equal(omitted.length, 3);
  assert.equal(omitted[0][0], "Component placement");
  assert.deepEqual(F.read(head + "STRAY\n\"P\" \"Q\" \"R2\"\n3 4 0 0 TOP PLACED\n.END_PLACEMENT\n").notes, ["1 incomplete .PLACEMENT line was skipped."]);
  // A malformed number in a placement record still rejects the file: dropping the part would propose its removal.
  assert.throws(() => F.read(head + "\"P\" \"Q\" \"R1\"\nabc 2 0 0 TOP PLACED\n.END_PLACEMENT\n"), /x is not a number/);
}
// Circles, THOU units and bad input.
{
  const t = ".HEADER\nBOARD_FILE 3.0 \"X\" 2026/01/01.00:00:00 1\n\"B\" THOU\n.END_HEADER\n.BOARD_OUTLINE MCAD\n62\n0 0 0 0\n0 1000 0 0\n0 1000 1000 0\n0 0 1000 0\n0 0 0 0\n1 500 500 0\n1 600 500 360\n.END_BOARD_OUTLINE\n";
  const des = F.read(t);
  assert.ok(Math.abs(des.board.thickness - 1.5748) < 1e-9);
  assert.equal(des.board.cutouts.length, 1);
  const c = des.board.cutouts[0], r = Math.hypot(c[0][0] - 12.7, c[0][1] + 12.7);
  assert.ok(Math.abs(r - 2.54) < 1e-6, "circle cutout radius " + r);
  const side = Math.hypot(c[1][0] - c[0][0], c[1][1] - c[0][1]), sag = r - Math.sqrt(r * r - side * side / 4);
  assert.ok(sag <= 0.005 && sag > 0.002, "IDF closed-circle record is sampled to the 0.005 mm chord tolerance: " + sag);
  assert.throws(() => F.read("hello"), /not an IDF board/);
  assert.throws(() => F.read(t.replace("62", "sixty")), /not a number/);
}
{
  const p = mcadBoard(), doc = p.documents[0];
  const idx = WaffleIDX.read(WaffleIDX.baseline(p, doc, {date: DATE, record: false}).text);
  const idf = F.read(F.write(p, doc, {date: DATE}).emn.text);
  for (const [format, design] of [["IDX", idx], ["IDF", idf]]) {
    const ring = design.board.outline;
    for (let i = 0; i <= 512; i++) {
      const t = i * Math.PI / 1024, at = [55 + 5 * Math.sin(t), 5 - 5 * Math.cos(t)];
      const miss = Math.min(...ring.map((a, j) => pointSeg(at, a, ring[(j + 1) % ring.length])));
      assert.ok(miss <= .005, format + " fillet chord error " + miss);
    }
  }
}
// A slot is not a round hole: IDF 3.0 holes are round, so it is a cutout loop on the slot's outline,
// and reading that loop back matches the slot (no outline change, no removed hole).
{
  const p = mcadBoard(), doc = p.documents[0];
  doc.items.push({id: "s1", kind: "pad", number: "", x: 10, y: 30, w: 4, h: .8, drill: .8, slotLength: 4, shape: "round", layer: "Multi", net: "", plated: false},
    {id: "s2", kind: "pad", number: "", x: 50, y: 20, w: 4, h: .8, drill: .8, slotLength: 4, slotAngle: 30, shape: "round", layer: "Multi", net: "", plated: false});
  const w = F.write(p, doc, {date: DATE}), des = F.read(w.emn.text, w.emp.text);
  assert.doesNotMatch(w.emn.text, /\n0\.8 /, "no 0.8 mm round hole");
  assert.equal(des.board.cutouts.length, 3, "the rectangular cutout and two slot loops");
  const slot = des.board.cutouts.find(c => c.every(q => Math.abs(q[1] - 30) <= .4 + 1e-6));
  const xs = slot.map(q => q[0]);
  assert.ok(Math.abs(Math.min(...xs) - 8) < .01 && Math.abs(Math.max(...xs) - 12) < .01, "the slot loop is 4 mm long");
  assert.deepEqual(MC.compare(p, doc, des).map(x => x.label), []);
  // Without the loop the slot is gone in MCAD.
  const loop = w.emn.text.split("\n").filter(l => /^3 \S+ \S+ \S+$/.test(l)).join("\n");
  assert.deepEqual(MC.compare(p, doc, F.read(w.emn.text.replace(loop + "\n", ""))).map(x => x.kind), ["hole-remove"]);

  // An edited slot length/angle in IDF proposes hole-change (not outline cutout + removal), and a new stadium loop becomes hole-add.
  const p2 = mcadBoard(), d2 = p2.documents[0];
  d2.items.push({id: "s1", kind: "pad", number: "", x: 10, y: 30, w: 4, h: .8, drill: .8, slotLength: 4, shape: "oval", layer: "Multi", net: "", plated: true});
  const w2 = F.write(p2, d2, {date: DATE});
  // Rotate/lengthen s1 from horizontal 4mm to vertical 6mm at (10,30) [radius 0.4, centers (10, -27.4) and (10, -32.6)] and add a new slot at (40,20).
  const editedEmn = w2.emn.text
    .replace(/^2 .*$/gm, "")
    .replace(".END_BOARD_OUTLINE",
      "2 10.4 -27.4 0\n2 9.6 -27.4 180\n2 9.6 -32.6 0\n2 10.4 -32.6 180\n2 10.4 -27.4 0\n" +
      "3 38 -19.5 0\n3 42 -19.5 0\n3 42 -20.5 -180\n3 38 -20.5 0\n3 38 -19.5 -180\n.END_BOARD_OUTLINE");
  const props2 = MC.compare(p2, d2, F.read(editedEmn, w2.emp.text));
  assert.deepEqual(props2.map(x => x.kind).sort(), ["hole-add", "hole-change"]);
  const ch = props2.find(x => x.kind === "hole-change"), add = props2.find(x => x.kind === "hole-add");
  assert.equal(ch.after.plated, true, "IDF slot edit preserves existing plating");
  MC.apply(p2, d2, ch); MC.apply(p2, d2, add);
  const s1 = d2.items.find(i => i.id === "s1"), sNew = d2.items.find(i => i.id === add.created);
  assert.ok(Math.abs(s1.slotLength - 6.0) < 1e-3);
  assert.ok(Math.abs(Waffle.drillCore(s1, [s1.x, s1.y], s1.angle)[0][0] - 10) < 1e-3);
  assert.ok(Math.abs(sNew.slotLength - 5.0) < 1e-3);

  // Inward-bulging pinch loops and mixed-sign crescents are not promoted to slotted holes.
  const crescentEmn = w2.emn.text
    .replace(/^2 .*$/gm, "")
    .replace(".END_BOARD_OUTLINE",
      "4 38 -19.5 0\n4 42 -19.5 0\n4 42 -20.5 180\n4 38 -20.5 0\n4 38 -19.5 -180\n.END_BOARD_OUTLINE");
  const cRead = F.read(crescentEmn, w2.emp.text);
  assert.equal((cRead.board.slotCutouts || []).length, 0, "crescent cutout is not treated as a slotted hole");
}
// Waffle writes a round cutout as one full-circle record (a centre, then a point with 360). Read back
// unchanged, it proposes nothing from r 1 to 500 mm (r 500 needs about 700 of the 1024 segments).
{
  const BS = WaffleBoardShape;
  for (const r of [1, 2, 5, 8, 10, 20, 33, 50, 100, 500]) {
    const p = mcadBoard(), d = p.documents[0], s = 1200;
    d.items = d.items.filter(i => !["part", "graphic", "pad"].includes(i.kind));
    BS.apply(d, {contour: [BS.line([0, 0], [s, 0]), BS.line([s, 0], [s, s]), BS.line([s, s], [0, s]), BS.line([0, s], [0, 0])],
      cutouts: [[BS.arc([600, 600], r, 0, 360, true)]]}, "test");
    const w = F.write(p, d, {date: DATE});
    assert.match(w.emn.text, /\n1 600(?:\.0+)? -600(?:\.0+)? 0\n1 [\d.]+ -600(?:\.0+)? 360\n/, "one full-circle record");
    assert.deepEqual(MC.compare(p, d, F.read(w.emn.text, w.emp.text)).map(x => x.label), [], "full-circle record r " + r);
  }
}
// A hole edited far from the origin (X 1e16 mm, past 2^53 grid cells of 1 mm) is a new hole, as a
// linear scan finds, and too far out for a board to hold; matching it against a board of ten mounting holes returns.
{
  const p = mcadBoard(), d = p.documents[0];
  for (let i = 0; i < 10; i++) d.items.push({id: "m" + i, kind: "pad", number: "", x: 5 + i * 4, y: 10, w: 3.2, h: 3.2, drill: 3.2, shape: "round", layer: "Multi", net: "", plated: false});
  const w = F.write(p, d, {date: DATE}), lines = w.emn.text.split("\n"), at = lines.findIndex(l => / NPTH BOARD MTG /.test(l));
  for (const x of ["1e16", "3e16", "-1e16"]) {
    const f = lines[at].trim().split(/\s+/);
    f[1] = x;
    const edited = [...lines.slice(0, at), f.join(" "), ...lines.slice(at + 1)].join("\n");
    assert.deepEqual(MC.compare(p, d, F.read(edited, w.emp.text)).map(o => [o.kind, /no board can hold: New non-plated hole/.test(o.label)]), [["info", true], ["hole-remove", false]], "a hole at X " + x);
  }
}
// A footprint that repeats a pad number (two "MH" mounting holes), two parts sharing the designator
// REF** and a part with none: the written files read back propose nothing, and the second hole keeps its own key.
{
  const p = mcadBoard(), d = p.documents[0];
  p.library.push({id: "shield", name: "Shield", prefix: "J", footprint: {name: "Shield", height: 3, pads: [{number: "MH", x: -3, y: 0, w: 1, h: 1, drill: 1, plated: false}, {number: "MH", x: 3, y: 0, w: 1.2, h: 1.2, drill: 1.2, plated: false}]}});
  d.items.push({id: "pS1", kind: "part", def: "shield", ref: "REF**", x: 15, y: 30, angle: 0}, {id: "pS2", kind: "part", def: "shield", ref: "REF**", x: 30, y: 33, angle: 90, layer: "Bottom"},
    {id: "pS3", kind: "part", def: "res", ref: "", x: 50, y: 20, angle: 0});
  assert.deepEqual(MC.snapshot(p, d).holes.filter(h => h.owner === "pS1").map(h => h.key), ["pS1/MH", "pS1/MH#2"]);
  const w = F.write(p, d, {date: DATE});
  assert.deepEqual(MC.compare(p, d, F.read(w.emn.text, w.emp.text)).map(x => x.label), [], "an unchanged board proposes nothing");
  // A file cut short inside a section is refused, not read as a board that lost what followed.
  const cut = w.emn.text.slice(0, w.emn.text.indexOf(".END_PLACEMENT"));
  assert.throws(() => F.read(cut, w.emp.text), /ends inside its \.PLACEMENT section/);
}
// Component heights come from the model's tessellated extent: a model in metres, one placed by a mapped
// item 3 mm up, and one with a line whose base point is 499 m away (the raw points gave 0.002, 3 and 499000).
{
  const cube = (u, z = 1, extra = "", root = 92) => {
    let d = "", n = 10; const id = () => ++n, P = [[0,0,0],[z,0,0],[z,z,0],[0,z,0],[0,0,z],[z,0,z],[z,z,z],[0,z,z]].map(q => { const i = id(); d += "#" + i + "=CARTESIAN_POINT('',(" + q.map(v => v.toFixed(4)).join(",") + "));"; return i; });
    const faces = [[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]].map(f => { const l = id(), b = id(), fc = id(); d += "#" + l + "=POLY_LOOP('',(" + f.map(k => "#" + P[k]).join(",") + "));#" + b + "=FACE_OUTER_BOUND('',#" + l + ",.T.);#" + fc + "=FACE('',(#" + b + "));"; return fc; });
    d += "#90=CLOSED_SHELL('',(" + faces.map(x => "#" + x).join(",") + "));#91=FACETED_BREP('c',#90);#92=SHAPE_REPRESENTATION('',(#91),#2);#2=GEOMETRIC_REPRESENTATION_CONTEXT(3);" + extra +
      "#200=PRODUCT('c','c','',(#203));#203=PRODUCT_CONTEXT('',#204,'mechanical');#204=APPLICATION_CONTEXT('');#201=PRODUCT_DEFINITION_FORMATION('','',#200);" +
      "#202=PRODUCT_DEFINITION('design','',#201,#205);#205=PRODUCT_DEFINITION_CONTEXT('part definition',#204,'design');#206=PRODUCT_DEFINITION_SHAPE('','',#202);#207=SHAPE_DEFINITION_REPRESENTATION(#206,#" + root + ");";
    return "ISO-10303-21;\nHEADER;\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN'));\nENDSEC;\nDATA;\n#1=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(" + u + ",.METRE.));\n" + d + "\nENDSEC;\nEND-ISO-10303-21;\n";
  };
  const placed = "#93=CARTESIAN_POINT('',(0.,0.,0.));#94=DIRECTION('',(0.,0.,1.));#95=DIRECTION('',(1.,0.,0.));#96=AXIS2_PLACEMENT_3D('',#93,#94,#95);#97=REPRESENTATION_MAP(#96,#92);" +
    "#98=CARTESIAN_POINT('',(0.,0.,3.));#99=AXIS2_PLACEMENT_3D('',#98,#94,#95);#100=MAPPED_ITEM('',#97,#99);#101=SHAPE_REPRESENTATION('',(#100),#2);";
  const far = "#93=CARTESIAN_POINT('',(0.,0.,499000.));#94=DIRECTION('',(0.,0.,1.));#95=VECTOR('',#94,1.);#96=LINE('',#93,#95);";
  const p = mcadBoard(), d = p.documents[0];
  [cube("$", 0.002), cube(".MILLI.", 1, placed, 101), cube(".MILLI.", 1, far)].forEach((stepText, k) => {
    p.library.push({id: "m" + k, name: "M" + k, prefix: "X", footprint: {name: "M" + k, pads: [{number: "1", x: 0, y: 0, w: 1, h: 1}]}});
    d.items.push({id: "pM" + k, kind: "part", def: "m" + k, ref: "X" + k, x: 20 + 5 * k, y: 30, angle: 0, model3d: {stepText}});
  });
  assert.deepEqual(MC.snapshot(p, d).parts.filter(q => /^X/.test(q.ref)).map(q => q.height), [2, 4, 1]);
  assert.match(F.write(p, d, {date: DATE}).emp.text, /"M0" "[^"]*" MM 2\n/);
}
// An accepted outline keeps the file's arcs exactly, and what the file did not change stays the board's own, byte for byte.
{
  const BS = WaffleBoardShape, p = mcadBoard(), d = p.documents[0], arcs = c => c.filter(g => g.kind === "arc");
  BS.apply(d, {contour: d.boardShape.contour, cutouts: [...d.boardShape.cutouts, [BS.arc([45, 20], 2, 0, 360, true)]]}, "test");
  const w = F.write(p, d, {date: DATE}).emn.text, outline = JSON.stringify([d.outline, d.boardShape.contour, d.boardShape.sig, d.boardShape.cutouts[1]]);
  // MCAD moves the rectangular cutout only.
  const [cut] = MC.compare(p, d, F.read(w.replace(/^1 (\S+) (\S+) 0$/gm, (_, x, y) => "1 " + (+x + 2) + " " + y + " 0")));
  assert.equal(cut.label, "Board cutouts changed (2 cutouts)");
  MC.apply(p, d, cut);
  assert.equal(JSON.stringify([d.outline, d.boardShape.contour, d.boardShape.sig, d.boardShape.cutouts[1]]), outline);
  assert.equal(BS.contourBounds(d.boardShape.cutouts[0])[0], 22);
  assert.equal(BS.fresh(d), d.boardShape);
  // MCAD makes the corner fillet 5 -> 3 mm and the round cutout 2 -> 1 mm.
  const edited = w.replace(/60 -5 (\S+)/, "60 -3 $1").replace(/55 0 (\S+)/, "57 0 $1").replace(/^2 47 -20 360$/m, "2 46 -20 360");
  const [out] = MC.compare(p, d, F.read(edited)).filter(x => x.kind === "outline");
  MC.apply(p, d, out);
  const [fillet] = arcs(d.boardShape.contour);
  assert.equal(d.boardShape.contour.length, 5); assert.ok(Math.abs(fillet.r - 3) < 1e-5 && Math.hypot(fillet.c[0] - 57, fillet.c[1] - 3) < 1e-5, JSON.stringify(fillet));
  assert.deepEqual(d.boardShape.cutouts[1].map(g => [g.kind, g.r]), [["arc", 1]]);
}
// IDF 2.0 (KiCad 8, utils/idftools): a hole is diameter, x, y, type, component; a placement has no height. Later or unknown versions are refused.
{
  const p = mcadBoard(), d = p.documents[0], w = F.write(p, d, {date: DATE}).emn.text;
  const v2 = w.replace("BOARD_FILE 3.0", "BOARD_FILE 2.0").replace(/^(\.\w+) ECAD$/gm, "$1")
    .replace(/^(\S+ \S+ \S+) N?PTH (\S+) (\S+) ECAD$/gm, "$1 $3 $2").replace(/^(\S+ \S+) 0 (\S+ (?:TOP|BOTTOM)) \w+$/gm, "$1 $2 PLACED");
  const des = F.read(v2.replace(".END_DRILLED_HOLES", "0.9 44 -32 PIN J1\n0.3 25 -5 VIA NOREFDES\n.END_DRILLED_HOLES"));
  assert.deepEqual(des.parts.map(q => [q.ref, q.x, q.y, q.angle, q.side]), [["R1", 10, 10, 0, "Top"], ["U1", 40, 12, 90, "Bottom"], ["J1", 45, 32, 180, "Top"]]);
  assert.deepEqual(MC.compare(p, d, des).map(x => x.label), [], "the same board in IDF 2.0 proposes nothing");
  for (const v of ["4.0", "1.0", "20"]) assert.throws(() => F.read(w.replace("BOARD_FILE 3.0", "BOARD_FILE " + v)), /IDF version .* can't be read/);
}
// Nothing goes missing in silence, with or without the app's trace: an unplaced component, a short drill record, a section not read,
// the side of a keep-out, a part the file lacks and another board thickness.
{
  const p = mcadBoard(), d = p.documents[0], w = F.write(p, d, {date: DATE}).emn.text, say = t => MC.compare(p, d, F.read(t));
  const one = (t, words) => { const s = say(t); assert.deepEqual([s.length, s[0]?.kind], [1, "info"], s.map(x => x.label).join("; ")); assert.match(s[0].label, words); };
  one(w.replace(/^10 -10 0 0 TOP PLACED$/m, "0 0 0 0 TOP UNPLACED"), /Not placed in the file.*R1/);
  one(w.replace(/^3 56 -36 PTH BOARD MTG ECAD$/m, "3 56 -36"), /1 incomplete \.DRILLED_HOLES/);
  one(w + ".OTHER_OUTLINE MCAD\nX 1 TOP\n.END_OTHER_OUTLINE\n", /not read: \.OTHER_OUTLINE/);
  one(w.replace(/^"R0603" .*\n.*\n/m, ""), /does not have R1/);
  one(w.replace(/(\.BOARD_OUTLINE ECAD\n)\S+/, "$10.8"), /thickness of 0\.8 mm/);
  const [top] = say(w.replace(".PLACEMENT", ".PLACE_KEEPOUT MCAD\nTOP 3\n0 50 -10 0\n0 55 -10 0\n0 55 -5 0\n0 50 -10 0\n.END_PLACE_KEEPOUT\n.PLACEMENT"));
  assert.deepEqual([top.kind, top.after.layer], ["keepout-add", "Top"]);
}
// Areas an IDF section can't state in full ("other", heights off the board, a route or via height) come back unchanged, as do
// plated pin holes and slots when they were written.
{
  const p = mcadBoard(), d = p.documents[0], area = (id, x, mcadKind, mcadZ) => d.items.push({id, kind: "graphic", layer: "Keepout", points: [[x, 2], [x + 4, 2], [x + 4, 6], [x, 6]], fill: true, closed: true, width: 0, mcadKind, mcadZ});
  area("a1", 2, "other", [0, 3]); area("a2", 8, "component", [2, 5]); area("a3", 14, "via", [0, 1]); area("a4", 20, "keepin", [1, 4]);
  p.library.find(x => x.id === "conn").footprint.pads.push({number: "3", x: 0, y: -1.5, w: 2, h: 1, drill: .6, slotLength: 1.6, shape: "oval"});
  for (const o of [{}, {pinHoles: true, vias: true}]) { const w = F.write(p, d, {date: DATE, ...o}); assert.deepEqual(MC.compare(p, d, F.read(w.emn.text, w.emp.text)).map(x => x.label), []); }
}
// A keep-in is a .PLACE_OUTLINE. The area of a named group of components is none; an unnamed one is a keep-in of Waffle 0.8.9.
{
  const p = mcadBoard(), d = p.documents[0], ring = "0 50 -10 0\n0 55 -10 0\n0 55 -5 0\n0 50 -10 0\n";
  Object.assign(d.items.find(i => i.id === "k1"), {mcadKind: "keepin", mcadZ: [0, 5]});
  const w = F.write(p, d, {date: DATE});
  assert.match(w.emn.text, /\.PLACE_OUTLINE ECAD\nBOTH 5\n0 /); assert.doesNotMatch(w.emn.text, /PLACE_REGION/);
  assert.deepEqual(MC.compare(p, d, F.read(w.emn.text)), []);
  const region = first => MC.compare(p, d, F.read(w.emn.text.replace(".PLACEMENT", ".PLACE_REGION MCAD\n" + first + "\n" + ring + ".END_PLACE_REGION\n.PLACEMENT"))).map(x => x.label);
  assert.deepEqual(region('TOP "POWER"'), ["Areas for groups of components were not read: POWER."]);
  assert.deepEqual(region('TOP "" 4'), ["New keep-in up to 4 mm"]);
  // An area that can't be read is no removal.
  assert.deepEqual(MC.compare(p, d, F.read(w.emn.text.replace(/(\.PLACE_OUTLINE ECAD\nBOTH 5\n)[^.]*?(\.END)/, "$10 5 -5 0\n0 9 -5 0\n$2").replace(/(BOTH 5\n)[\s\S]*?(\.END_PLACE_OUTLINE)/, "$10 5 -5 0\n0 9 -5 0\n$2"))).map(x => x.kind), ["info"]);
  // The board file alone says that heights were not compared.
  assert.match(MC.compare(p, d, WaffleIDF.read(w.emn.text)).map(x => x.label).join(), /^Component heights are in the library file \(\.emp\)/);
}
// Two boards of one name get files of their own.
{
  const p = mcadBoard(), e = {...mcadBoard().documents[0], id: "pcb2"};
  p.documents.push(e);
  assert.deepEqual([F.write(p, p.documents[0], {date: DATE}).emn.name, WaffleIDX.baseline(p, e, {date: DATE}).name], ["Board-pcb1.emn", "Board-pcb2-baseline.idx"]);
}
// A tool that writes curves as short lines, or some as arcs and some as lines: runs of lines are fitted, the file's arcs stay.
{
  const BS = WaffleBoardShape, p = mcadBoard(), d = p.documents[0], q = mcadBoard(), e = q.documents[0];
  const corner = (c, a) => BS.arc(c, 5, a + 90, a, false), short = g => BS.polySegments(BS.arcPoints(g, .005), false);
  const fillets = [corner([57, 5], 0), corner([57, 35], 270), corner([5, 35], 180), corner([5, 5], 90)];
  const ring = parts => parts.flatMap((g, i) => [...g, BS.line(BS.ends(g.at(-1))[1], BS.ends(parts[(i + 1) % 4][0])[0])]);
  const round = g => Math.round(g.r * 1e3) / 1e3;
  for (const lines of [[0, 1, 2, 3], [1, 2]]) {
    BS.apply(e, {contour: ring(fillets.map((g, i) => lines.includes(i) ? short(g) : [g])), cutouts: [BS.polySegments(BS.flattenContour([BS.arc([22, 20], 6, 0, 360, true)], .005), true)]}, "test");
    for (const des of [F.read(F.write(q, e, {date: DATE}).emn.text), WaffleIDX.read(WaffleIDX.baseline(q, e, {date: DATE, record: false}).text)]) {
      const copy = JSON.parse(JSON.stringify(p)), doc = copy.documents[0];
      MC.apply(copy, doc, MC.compare(copy, doc, des).find(x => x.kind === "outline"));
      const {contour, cutouts} = doc.boardShape;
      assert.deepEqual([contour.length, contour.filter(g => g.kind === "arc").map(round)], [8, [5, 5, 5, 5]], des.source + " " + lines);
      assert.deepEqual(cutouts.map(c => c.map(g => g.kind + round(g))), [["arc6", "arc6"]]);
      assert.ok(contour.every((g, i) => Math.hypot(...BS.ends(g)[1].map((v, k) => v - BS.ends(contour[(i + 1) % 8])[0][k])) < .01), "closed");
    }
  }
}
{
  const p = mcadBoard(), d = p.documents[0], w = F.write(p, d, {date: DATE}).emn.text;
  for (const v of ["V3.0", "3,0"]) assert.equal(MC.compare(p, d, F.read(w.replace("BOARD_FILE 3.0", "BOARD_FILE " + v))).length, 0);
}
// A connector that MCAD moved has its own holes at the new place: they are no new holes of the board.
{
  const p = mcadBoard(), d = p.documents[0], q = mcadBoard(), e = q.documents[0], n = d.items.length;
  delete d.items.find(i => i.id === "pJ1").locked;
  Object.assign(e.items.find(i => i.id === "pJ1"), {x: 45.5, angle: 90});
  const offered = () => MC.receive(p, d, F.read(F.write(q, e, {date: DATE}).emn.text)).proposals.map(x => x.kind + ":" + x.key);
  assert.deepEqual(offered(), ["place:pJ1"]);
  MC.accept(p, d, MC.pending(d)[0].id);
  assert.deepEqual([d.items.length, offered()], [n, []]);
}
// An accepted outline is the file's shape: lines too coarse for an arc stay lines, and the same file has nothing more to propose.
{
  const BS = WaffleBoardShape, turn = (n, r, c, from = 0, to = 360) => Array.from({length: n + (to - from < 360)}, (_, i) => (from + (to - from) * i / n) * Math.PI / 180).map(t => [c[0] + r * Math.cos(t), c[1] + r * Math.sin(t)].map(MC.r4));
  const lines = P => BS.polySegments(P, true), arcs = c => c.filter(g => g.kind === "arc").length;
  const coarse = lines([[55, 5, -90], [55, 35, 0], [5, 35, 90], [5, 5, 180]].flatMap(([x, y, a]) => turn(5, 5, [x, y], a, a + 90)));
  const wave = lines([[0, 40], ...turn(60, 1, [0, 0]).map((_, i) => [i, MC.r4(3 * Math.sin(i / 5))]), [60, 40]]), hole = lines(turn(18, 6, [30, 20]));
  for (const [name, contour, cutouts] of [["18-gon", lines(turn(18, 20, [30, 25])), []], ["corners", coarse, [hole]], ["wave", wave, []], ["cutout", mcadBoard().documents[0].boardShape.contour, [hole]]]) {
    const q = mcadBoard(), e = q.documents[0];
    BS.apply(e, {contour, cutouts}, "test");
    for (const des of [F.read(F.write(q, e, {date: DATE}).emn.text), WaffleIDX.read(WaffleIDX.baseline(q, e, {date: DATE, record: false}).text)]) {
      const p = mcadBoard(), d = p.documents[0], offered = () => MC.compare(p, d, des).filter(x => x.kind === "outline");
      MC.apply(p, d, offered()[0]);
      assert.equal(offered().length, 0, name + " " + des.source);
      assert.equal(arcs(d.boardShape.contour), arcs(contour), name);
      assert.deepEqual(d.boardShape.cutouts.map(c => [c.length, arcs(c)]), cutouts.map(c => [c.length, 0]), name);
    }
  }
  // A STEP model's curves arrive as the chords of its mesh, up to 0.02 mm off: they are arcs again.
  const mesh = g => { const P = BS.arcPoints(g, .02); return P.slice(1).map((b, i) => BS.line(P[i].map(MC.r4), b.map(MC.r4))); };
  const outline = [BS.line([0, 0], [57, 0]), ...mesh(BS.arc([57, 5], 5, 90, 0, false)), BS.line([62, 5], [62, 40]), BS.line([62, 40], [0, 40]), BS.line([0, 40], [0, 0])].map(g => g.a);
  for (const source of ["step", "enclosure"]) {
    const p = mcadBoard(), d = p.documents[0], offered = () => MC.receive(p, d, {source, full: true, board: {ident: null, outline, cutouts: null}}).proposals.filter(x => x.kind === "outline");
    MC.accept(p, d, offered()[0].id);
    assert.deepEqual([arcs(d.boardShape.contour), offered().length], [1, 0], source);
  }
}
console.log("SHIM-OK");
