"use strict";
// Eagle 6–9 XML import (app/packages/import-export-eagle-easyeda/import-eagle.js). Fixtures in tests/fixtures/import are
// synthetic designs written for this test (MIT, like the rest of the repository).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const f of ["model", "sch-objects", "hierarchy", "board-shape", "board-shape-sources", "stackup", "polygon-pour", "kicad-export", "sexpr", "import-formats", "import-eagle", "net-intent", "signals", "rules", "import-link", "library-pairing", "library-panel"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const A = Waffle, I = WaffleImportFormats, enc = new TextEncoder();
const fixture = n => fs.readFileSync(path.join(__dirname, "../fixtures/import", n), "utf8");
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;
const nearP = (p, q, tol = 1e-3) => !!p && near(p[0], q[0], tol) && near(p[1], q[1], tol);

// ------------------------------------------------------------------ the layer stack and the designer's own layers
{
  // Copper and isolation are listed by layer number: here layers 1, 2, 15 and 16 are in use.
  const list = (values, n) => Array.from({length: n}, (_, i) => values[i + 1] || "9mm").join(" ");
  const board = (setup, isolate) => `<?xml version="1.0"?><eagle version="9.6.2"><drawing><layers><layer number="101" name="Stiffener_BOT" color="4" fill="1"/><layer number="150" name="Notes" color="4" fill="1"/></layers><board>
    <plain><wire x1="0" y1="0" x2="5" y2="0" width="0.1" layer="101"/><wire x1="0" y1="1" x2="5" y2="1" width="0.1" layer="150"/><wire x1="0" y1="2" x2="5" y2="2" width="0.1" layer="101"/></plain>
    <libraries/><designrules name="d"><param name="layerSetup" value="${setup}"/><param name="mtCopper" value="${list({1: "0.018mm", 2: "0.012mm", 15: "0.012mm", 16: "0.018mm"}, 16)}"/><param name="mtIsolate" value="${list(isolate, 15)}"/></designrules>
    <elements/><signals/></board></drawing></eagle>`;
  const read = (setup, isolate) => I.readSet([{name: "flex.brd", bytes: enc.encode(board(setup, isolate))}])[0].documents[0];
  const build = doc => doc.stackup?.layers.filter(l => /Signal|Dielectric/.test(l.type)).map(l => [l.thickness, l.dielectric]);
  const two = read("(1*16)", {1: "0.05mm"});
  assert.deepEqual(build(two), [[.018, undefined], [.05, "Core"], [.018, undefined]]);
  const four = read("(1+2*15+16)", {1: "2mil", 2: "0.1mm", 15: "0.06mm"});
  assert.deepEqual(build(four), [[.018, undefined], [.0508, "Prepreg"], [.012, undefined], [.1, "Core"], [.012, undefined], [.06, "Prepreg"], [.018, undefined]]);
  assert.deepEqual(WaffleStackup.copperLayers(four), ["Top", "Inner 1", "Inner 2", "Bottom"], "a layer of the setup counts before anything is drawn on it");
  assert.equal(read("(1*16)", {1: "0mm"}).stackup, undefined, "no stack without every thickness");
  assert.deepEqual(two.items.filter(i => i.kind === "graphic").map(i => i.layer), ["Mechanical 2", "Mechanical 3", "Mechanical 2"]);
  assert.deepEqual(two.layerNames, {"Mechanical 2": "Stiffener_BOT", "Mechanical 3": "Notes"});
  assert.match(two.notes.find(n => /stay drawings/.test(n)), /layer "Stiffener_BOT" \(Mechanical 2\) \(2\)\. .*Add stiffener/);
  assert.ok(!two.notes.some(n => /omitted/.test(n)), "nothing on these layers is left out");
}

// ------------------------------------------------------------------ one arc from a chord, one from three points
// Every importer builds its arcs with WaffleImportFormats.geom: a chord and an included angle (Eagle,
// EasyEDA, IDF) gives the native arc whose ends are the chord's, and the three-point constructor
// through those ends and the arc's middle gives the same circle back.
{
  const g = I.geom;
  let seed = 11;
  const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let i = 0; i < 200; i++) {
    const a = [rnd() * 20 - 10, rnd() * 20 - 10], b = [rnd() * 20 - 10, rnd() * 20 - 10], angle = (rnd() - .5) * 700;
    const arc = g.arcFromChord(a, b, angle);
    assert.ok(arc && A.pathArc({kind: "graphic", points: A.arcProjection(arc), arc}), "a valid native arc for " + angle);
    assert.ok(nearP(A.arcPoint(arc, arc.start), a, 1e-9) && nearP(A.arcPoint(arc, arc.end), b, 1e-9), "its ends are the chord's");
    assert.ok(near(A.arcSweep(arc), angle, 1e-9), "it turns the included angle");
    const m = A.arcPoint(arc, arc.start + angle / 2), back = g.arcFrom3(a, m, b);
    assert.ok(back && nearP(back.c, arc.c, 1e-5 * arc.r) && near(back.r, arc.r, 1e-6 * arc.r) && back.ccw === arc.ccw, "the three-point arc is the same arc " + JSON.stringify([arc, back]));
    const flat = g.arcByAngle([a[0], -a[1]], [b[0], -b[1]], angle);
    assert.ok(flat.every(p => near(Math.hypot(p[0] - arc.c[0], -p[1] - arc.c[1]), arc.r, 1e-5)), "the Y-up polyline lies on it");
    // and spans it evenly from end to end: every chord is the same length.
    const chords = flat.slice(1).map((p, k) => Math.hypot(p[0] - flat[k][0], p[1] - flat[k][1]));
    assert.ok(chords.every(c => near(c, chords[0], 1e-5)), "evenly spaced from its start " + angle);
  }
  // Nearly straight input gives no arc: a radius or centre beyond 1e8 mm is a straight edge.
  assert.equal(g.arcFrom3([0, 0], [1, 1e-9], [2, 0]), null, "three nearly collinear points");
  assert.equal(g.chordCircle([0, 0], [1, 0], 1e-8), null, "a chord turning 1e-8 degrees");
  assert.equal(g.arcFromChord([0, 0], [1, 0], 1e-8), null);
  assert.equal(g.arcFromChord([0, 0], [1, 0], 0), null);
  assert.equal(g.arcFromChord([0, 0], [0, 0], 90), null);
  for (const turn of [360, -360, 800]) assert.equal(g.arcFromChord([0, 0], [1, 0], turn), null, "no arc turns a full circle or more");
}

// ------------------------------------------------------------------ arcs keep the 0.005 mm chord tolerance
// KiCad, Eagle and EasyEDA arcs are sampled so that no chord strays more than 0.005 mm from the
// true arc (sagitta r(1 - cos(step / 2))), at any radius up to 10 m.
{
  const g = I.geom, sag = (pts, c, r) => Math.max(...pts.slice(1).map((p, i) => r - Math.hypot((p[0] + pts[i][0]) / 2 - c[0], (p[1] + pts[i][1]) / 2 - c[1])));
  for (const r of [1, 10, 32, 33, 100, 1000, 10000]) {
    const quarter = g.arc3([r, 0], [r * Math.SQRT1_2, r * Math.SQRT1_2], [0, r]), circle = g.circlePoints([0, 0], r), turn = g.arcByAngle([r, 0], [-r, 0], 180);
    for (const [name, pts] of [["arc3", quarter], ["circlePoints", circle], ["arcByAngle", turn]])
      assert.ok(sag(pts, [0, 0], r) <= .005 + 2e-6, name + " r " + r + " chord error " + sag(pts, [0, 0], r));
  }
  assert.equal(g.circlePoints([0, 0], 5e4).length, 3601, "a 50 m circle stops at the 3600-segment budget");
  assert.equal(g.arc3([100, 0], [100 * Math.SQRT1_2, 100 * Math.SQRT1_2], [0, 100]).length, 80, "a quarter arc of r 100 needs 79 segments at 0.005 mm, no more");
}

// ------------------------------------------------------------------ curved wires keep their arc
// A curved package wire (also on a mirrored element) and a curved board drawing keep the exact arc
// beside the sampled points, through the same ends and middle as Eagle's curve.
{
  const text = fixture("demo-eagle.brd")
    .replace('<wire x1="-1.5" y1="0.7" x2="1.5" y2="0.7" width="0.127" layer="21"/>', '$&<wire x1="-1" y1="0" x2="1" y2="0" width="0.127" layer="21" curve="-180"/>')
    .replace('<wire x1="-1.27" y1="1.27" x2="3.81" y2="1.27" width="0.127" layer="21"/>', '$&<wire x1="0" y1="2" x2="2" y2="0" width="0.127" layer="21" curve="90"/>')
    .replace("<plain>", '<plain><wire x1="20" y1="20" x2="30" y2="20" width="0.2" layer="21" curve="180"/>')
    .replace('<wire x1="20" y1="5" x2="35" y2="5" width="0.254" layer="16"/>', '$&<wire x1="35" y1="5" x2="38.1" y2="8.3" width="0.254" layer="16" curve="-77.3"/>');
  const [r] = I.readSet([{name: "curves.brd", bytes: enc.encode(text)}]);
  const mid = s => { const g = A.pathArc(s); return g && A.arcPoint(g, g.start + A.arcSweep(g) / 2); };
  const shapeOf = name => r.library.find(d => d.footprint?.name === name).footprint.shapes.find(s => s.arc);
  const R = shapeOf("R0603"), H = shapeOf("HDR2"), plain = r.documents[0].items.find(i => i.kind === "graphic" && i.arc);
  assert.ok(R && H && plain, "curved package and board wires keep an arc");
  assert.ok(nearP(R.points[0], [-1, 0]) && nearP(R.points.at(-1), [1, 0]) && nearP(mid(R), [0, -1]), "package arc " + JSON.stringify(mid(R)));
  // J1 is mirrored (MR0), so its package is drawn reflected in X.
  assert.ok(nearP(H.points[0], [0, -2]) && nearP(H.points.at(-1), [-2, 0]) && nearP(mid(H), [Math.SQRT2 - 2, Math.SQRT2 - 2]), "mirrored package arc " + JSON.stringify(mid(H)));
  assert.ok(nearP(plain.points[0], [20, -20]) && nearP(plain.points.at(-1), [30, -20]) && nearP(mid(plain), [25, -15]), "board arc " + JSON.stringify(mid(plain)));
  // Each arc is the one a saved project reads back (format-2-values.js), so outputs do not move after the first save.
  for (const f of ["format-2-units", "format-2-values"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
  const track = r.documents[0].items.find(i => i.kind === "track" && i.arc), V = WaffleFormat2Values;
  assert.ok(track && A.pathArc(track), "a curved copper wire keeps its arc");
  for (const item of [R, H, plain, track]) assert.deepEqual(V.decode(V.encode(item.arc)), item.arc, "a saved " + item.kind + " arc reads back as imported");
}
// A small curved wire turns exactly its curve: the arc is its chord's own, not the arc through a middle
// rounded to the file grid, which turned a 20 degree arc of 0.6 mm radius by 20.009 degrees (and an EAGLE
// round trip, writing that sweep back, a little further each time). Also in a mirrored element's package.
{
  const small = '<wire x1="-1.69" y1="0.1" x2="-1.9" y2="0.14" width="0.1" layer="21" curve="-20"/>';
  const text = fixture("demo-eagle.brd").replace("<plain>", "<plain>" + small)
    .replace('<wire x1="-1.27" y1="1.27" x2="3.81" y2="1.27" width="0.127" layer="21"/>', "$&" + small);
  const [r] = I.readSet([{name: "small.brd", bytes: enc.encode(text)}]);
  const arcs = [r.documents[0].items.find(i => i.kind === "graphic" && i.arc), r.library.find(d => d.footprint?.name === "HDR2").footprint.shapes.find(s => s.arc)];
  assert.deepEqual(arcs.map(s => +A.arcSweep(A.pathArc(s)).toFixed(6)), [-20, 20], "the board arc and the mirrored package arc turn 20 degrees");
  assert.ok(nearP(arcs[0].points[0], [-1.69, -0.1], 1e-9) && nearP(arcs[0].points.at(-1), [-1.9, -0.14], 1e-9) && nearP(arcs[1].points[0], [1.69, -0.1], 1e-9), "from the wire's own ends");
}
// A curved drawn wire is sampled once, so it spends its points from the 2,000,000-point import budget
// (sexpr.js BUDGET) once: wires worth 1.2 M points import.
{
  const board = wires => fixture("demo-eagle.brd").replace("<plain>", "<plain>" + wires);
  const wire = '<wire x1="0" y1="0" x2="400" y2="0" width="0.2" layer="21" curve="350"/>';
  const one = I.readSet([{name: "one.brd", bytes: enc.encode(board(wire))}])[0].documents[0].items.find(i => i.kind === "graphic" && i.arc).points.length;
  const count = Math.ceil(1.2e6 / one), [r] = I.readSet([{name: "many.brd", bytes: enc.encode(board(wire.repeat(count)))}]);
  assert.equal(r.documents[0].items.filter(i => i.kind === "graphic" && i.arc).length, count, count + " wires of " + one + " points");
}

// ------------------------------------------------------------------ XML reader
{
  const x = WaffleEagleImport.parseXML('<?xml version="1.0"?><!DOCTYPE eagle [<!ENTITY x "y">]><!-- c --><a k="1 &amp; 2" j=\'q\'><b/><t>&gt;NAME</t><![CDATA[<raw>]]></a>');
  const a = x.children[0];
  assert.deepEqual([a.name, a.attrs.k, a.attrs.j, a.children.length, a.children[1].text, a.text], ["a", "1 & 2", "q", 2, ">NAME", "<raw>"]);
  assert.throws(() => WaffleEagleImport.parseXML("<a><b></a>"), /Malformed/);
}

// ------------------------------------------------------------------ the encoding the XML declaration names
// A file declared windows-1252 reads µ (byte B5) as µ, not as U+FFFD; a UTF-8 byte order mark wins over the
// declaration, and an encoding nobody can decode is refused by name.
{
  const latin = fixture("demo-eagle.brd").replace('encoding="utf-8"', 'encoding="windows-1252"').replace('value="10k"', 'value="10µ"');
  assert.match(latin, /encoding="windows-1252"/);
  const bytes = Uint8Array.from(latin, ch => ch.charCodeAt(0));
  const [r] = I.readSet([{name: "latin.brd", bytes}]);
  assert.equal(r.documents[0].items.find(i => i.ref === "R1").value, "10µ", "a windows-1252 file decodes as declared");
  const E = WaffleEagleImport;
  assert.equal(E.decodeXML(Uint8Array.from([0xef, 0xbb, 0xbf, ...enc.encode('<?xml version="1.0" encoding="windows-1252"?><a b="µ"/>')])), '<?xml version="1.0" encoding="windows-1252"?><a b="µ"/>');
  assert.throws(() => E.decodeXML(enc.encode('<?xml version="1.0" encoding="x-none"?><a/>')), /encoding that cannot be read: x-none/);
  // The refusal is the reader's, not the runtime's: a decoder that takes any label (as a test shell's did) changes nothing.
  const host = globalThis.TextDecoder;
  globalThis.TextDecoder = class { constructor(label) { this.encoding = String(label); } decode() { return "mojibake"; } };
  try { assert.throws(() => E.decodeXML(enc.encode('<?xml version="1.0" encoding="x-none"?><a/>')), /encoding that cannot be read: x-none/, "a lax decoder is not trusted"); }
  finally { globalThis.TextDecoder = host; }
}

// ------------------------------------------------------------------ the file's nets, not what touches
// Eagle connects by net segment (pinrefs and the segment's own wires); Waffle joins whatever lies on a wire.
// A pin on the interior of another net's wire, two nets' wires crossing at shared bends with no junction,
// and two nets' wires overlapping on one line each stayed one merged net before.
{
  const schematic = (parts, nets) => '<?xml version="1.0" encoding="utf-8"?><eagle version="9.6.2"><drawing><schematic><libraries><library name="t"><symbols>' +
    '<symbol name="R"><pin name="1" x="-5.08" y="0" length="short" direction="pas"/><pin name="2" x="5.08" y="0" length="short" direction="pas" rot="R180"/></symbol></symbols>' +
    '<devicesets><deviceset name="R" prefix="R"><gates><gate name="G$1" symbol="R" x="0" y="0"/></gates><devices><device name=""><technologies><technology name=""/></technologies></device></devices></deviceset></devicesets></library></libraries>' +
    "<parts>" + parts.map(([n]) => '<part name="' + n + '" library="t" deviceset="R" device=""/>').join("") + "</parts><sheets><sheet><instances>" +
    parts.map(([n, x, y]) => '<instance part="' + n + '" gate="G$1" x="' + x + '" y="' + y + '"/>').join("") + "</instances><nets>" +
    nets.map(([name, pins, wires]) => '<net name="' + name + '"><segment>' + pins.map(p => '<pinref part="' + p.split(".")[0] + '" gate="G$1" pin="' + p.split(".")[1] + '"/>').join("") +
      wires.map(w => '<wire x1="' + w[0] + '" y1="' + w[1] + '" x2="' + w[2] + '" y2="' + w[3] + '" width="0.1524" layer="91"/>').join("") + "</segment></net>").join("") +
    "</nets></sheet></sheets></schematic></drawing></eagle>";
  const netsOf = text => {
    const [r] = I.readSet([{name: "apart.sch", bytes: enc.encode(text)}]), p = A.project("Apart");
    p.documents = r.documents; p.library = r.library;
    const nets = WaffleHierarchy.compile(p, {defs: new Map(r.library.map(d => [d.id, d]))}).nets.filter(n => n.pins.length > 1);
    return {notes: r.documents[0].notes, nets: Object.fromEntries(nets.map(n => [n.name, n.pins.map(q => q.ref + "." + q.pin.name).sort().join(" ")]))};
  };
  const cases = {
    // R1.2 and R4.1 (net B, joined pin to pin) lie on the middle of net A's wire.
    "a pin on another net's wire": schematic([["R1", 0, 0], ["R2", 10.16, -5.08], ["R3", 10.16, 5.08], ["R4", 10.16, 0]],
      [["A", ["R2.1", "R3.1"], [[5.08, -5.08, 5.08, 5.08]]], ["B", ["R1.2", "R4.1"], []]]),
    // Net A runs along y = 0 and net B up x = 10.16; both bend at (10.16, 0), with no junction.
    "wires crossing at shared bends": schematic([["R1", 0, 0], ["R2", 20.32, 0], ["R3", 0, -10.16], ["R4", 20.32, 10.16]],
      [["A", ["R1.2", "R2.1"], [[5.08, 0, 10.16, 0], [10.16, 0, 15.24, 0]]],
       ["B", ["R3.2", "R4.1"], [[5.08, -10.16, 10.16, -10.16], [10.16, -10.16, 10.16, 0], [10.16, 0, 10.16, 10.16], [10.16, 10.16, 15.24, 10.16]]]]),
    // Net B's middle wire lies on net A's wire from x = 10.16 to 12.7.
    "overlapping wires of two nets": schematic([["R1", 0, 0], ["R2", 20.32, 0], ["R3", 15.24, -5.08], ["R4", 7.62, 5.08]],
      [["A", ["R1.2", "R2.1"], [[5.08, 0, 15.24, 0]]], ["B", ["R3.1", "R4.2"], [[10.16, -5.08, 10.16, 0], [10.16, 0, 12.7, 0], [12.7, 0, 12.7, 5.08]]]])
  };
  const expected = {"a pin on another net's wire": {A: "R2.1 R3.1", B: "R1.2 R4.1"}, "wires crossing at shared bends": {A: "R1.2 R2.1", B: "R3.2 R4.1"},
    "overlapping wires of two nets": {A: "R1.2 R2.1", B: "R3.1 R4.2"}};
  for (const [name, text] of Object.entries(cases)) {
    const got = netsOf(text);
    assert.deepEqual(got.nets, expected[name], name + ": the nets are the file's");
    assert.ok(got.notes.some(n => /cut open/.test(n)), name + ": the import report says the drawing changed");
  }
}

// ------------------------------------------------------------------ a smashed label on a layer Waffle lacks
// A smashed element draws its NAME attribute, not its package's >NAME text. On a layer with no Waffle
// counterpart (33, tFinish) the part shows no name, and the import says so: it used to keep the package
// text's label on silk, where EAGLE draws nothing, with the attribute's place as the part's refAt.
{
  const text = fixture("demo-eagle.brd").replace('<element name="R1" library="atrium-test" package="R0603" value="10k" x="20" y="10" rot="R90"/>',
    '<element name="R1" library="atrium-test" package="R0603" value="10k" x="20" y="10" rot="R90" smashed="yes"><attribute name="NAME" x="23" y="12" size="1" layer="33"/></element>');
  const [r] = I.readSet([{name: "finish.brd", bytes: enc.encode(text)}]), R1 = r.documents[0].items.find(i => i.ref === "R1");
  assert.deepEqual([R1.refAt, R1.showRef, R1.boardLabels, R1.hiddenBoardLabels], [undefined, undefined, [], undefined], "no name label, shown or hidden");
  assert.ok(r.documents[0].notes.includes("Part labels on unsupported Eagle layers omitted"), r.documents[0].notes.join("; "));
}

// ------------------------------------------------------------------ board
{
  const [r] = I.readSet([{name: "demo-eagle.brd", bytes: enc.encode(fixture("demo-eagle.brd"))}]);
  const board = r.documents[0], defs = new Map(r.library.map(d => [d.id, d]));
  const p = A.project("Eagle"); p.documents = [board]; p.library = r.library; WaffleImportLink.reconcile(p, p.documents); A.validate(p);
  const R1 = board.items.find(i => i.ref === "R1"), J1 = board.items.find(i => i.ref === "J1");
  const pad = (part, n) => A.pins(part, defs.get(part.def), "pcb").find(q => q.number === n);
  assert.deepEqual([R1.angle, R1.layer, R1.value], [-90, "Top", "10k"]);
  assert.ok(nearP(pad(R1, "1").at, [20, -9.2]) && nearP(pad(R1, "2").at, [20, -10.8]));
  assert.equal(pad(R1, "1").shape, "roundrect");
  assert.equal(J1.layer, "Bottom");
  assert.ok(nearP(pad(J1, "1").at, [35, -10]) && nearP(pad(J1, "2").at, [32.46, -10]), "mirrored element");
  // HDR2 draws no >NAME or >VALUE and J1 has no smashed attributes: EAGLE shows no label, nor does Waffle.
  assert.deepEqual(J1.boardLabels, [], "an element with no name or value text draws none");
  assert.deepEqual([pad(J1, "1").shape, pad(J1, "1").w, pad(J1, "1").drill, pad(J1, "1").layer], ["rect", 1.508, 1, "Multi"]);
  assert.deepEqual(R1.pinNets, {1: "SIG", 2: "GND"});
  assert.deepEqual(J1.pinNets, {1: "SIG", 2: "GND"});
  assert.ok(defs.get(R1.def).footprint.shapes.some(s => s.layer === "Silk") && defs.get(R1.def).footprint.shapes.some(s => s.style === "package"));
  assert.ok(nearP(R1.refAt, [-1, -1]));
  assert.ok(defs.get(J1.def).footprint.shapes.some(s => s.layer === "Bottom silk"), "mirrored silk swaps sides");
  const tracks = board.items.filter(i => i.kind === "track");
  assert.deepEqual(tracks.map(t => t.layer).sort(), ["Bottom", "Inner 1", "Top"]);
  assert.ok(tracks.every(t => t.net === "SIG" && t.width === .254));
  const vias = board.items.filter(i => i.kind === "via");
  assert.ok(near(vias.find(v => !v.fromLayer).diameter, .8064));
  // Restring wins over a smaller library diameter (0.6 mm), and the unnamed inner rule defaults to the outer 8 mil.
  assert.ok(near(vias.find(v => v.fromLayer).diameter, .7064) && !vias.some(v => v.padStack));
  assert.deepEqual([vias.find(v => v.fromLayer).fromLayer, vias.find(v => v.fromLayer).toLayer], ["Top", "Inner 1"]);
  const pour = board.items.find(i => i.kind === "polygon");
  assert.deepEqual([pour.layer, pour.net, pour.clearance, pour.pourIndex, pour.removeDeadCopper], ["Bottom", "GND", .4, 1, true]);
  WafflePolygonPour.validate(pour);
  assert.ok(board.items.some(i => i.kind === "pad" && i.plated === false && i.drill === 3.2));
  assert.ok(board.items.some(i => i.kind === "label" && i.text === "ATRIUM" && i.layer === "Silk"));
  assert.ok(WaffleBoardShape.fresh(board));
  assert.equal(board.boardShape.cutouts.length, 1);
  assert.ok(board.boardShape.contour.some(s => s.kind === "arc"));
  for (const q of board.outline) if (q[0] < 10 && q[1] < -20) assert.ok(near(Math.hypot(q[0] - 10, q[1] + 20), 10, 2e-3), "rounded corner radius");
  const box = A.bounds(board.outline);
  assert.ok(nearP(box.slice(0, 2), [0, -30]) && nearP(box.slice(2), [50, 0]));
  const rules = WaffleRules.stored(board, p); // the board's rules in the project rule book
  assert.deepEqual(rules.defaults, {clearance: .2032, trackWidth: .254, viaDrill: .35});
  assert.deepEqual(rules.nets, {GND: {clearance: .3, trackWidth: .5, viaDrill: .4}});
  // The import exports to KiCad without losing copper.
  const k = WaffleKiCad.exportBoard(p, board);
  assert.deepEqual([k.counts.components, k.counts.pads, k.counts.vias, k.counts.segments], [2, 5, 2, 3]);
  console.log("PASS Eagle board: elements, mirrored parts, pads, vias, polygons, outline arcs and cutouts, classes and rules");
}

// ------------------------------------------------------------------ schematic
{
  const [r] = I.readSet([{name: "demo-eagle.sch", bytes: enc.encode(fixture("demo-eagle.sch"))}]);
  assert.equal(r.documents.length, 2);
  const p = A.project("Eagle"); p.documents = r.documents; p.library = r.library; WaffleImportLink.reconcile(p, p.documents); A.validate(p);
  const [s1, s2] = r.documents, defs = new Map(r.library.map(d => [d.id, d]));
  const pin = (doc, ref, n) => {
    for (const part of doc.items.filter(i => i.kind === "part" && i.ref === ref)) {
      const hit = A.pins(part, defs.get(part.def), "schematic").find(q => q.number === n);
      if (hit) return hit.at;
    }
    return null;
  };
  assert.ok(nearP(pin(s1, "R1", "2"), [25.4, -50.8]));
  assert.ok(nearP(pin(s1, "R2", "1"), [40.64, -40.64]) && nearP(pin(s1, "R2", "2"), [40.64, -50.8]), "rotated");
  assert.ok(nearP(pin(s1, "IC1", "3"), [53.34, -53.34]), "gate A +IN is pad 3");
  assert.ok(nearP(pin(s1, "IC1", "7"), [53.34, -25.4]) && nearP(pin(s1, "IC1", "5"), [68.58, -27.94]), "mirrored gate B");
  const ics = s1.items.filter(i => i.kind === "part" && i.ref === "IC1");
  assert.equal(ics.length, 2); assert.equal(ics[0].def, ics[1].def, "one gated definition");
  assert.deepEqual([defs.get(ics[0].def).symbol.parts, ics.map(i => [i.unit, !!i.mirror])], [2, [[1, false], [2, true]]]);
  assert.equal(A.gateLabel(ics[1], defs.get(ics[1].def)).ref, "IC1B");
  const gnd = s1.items.find(i => i.kind === "power");
  assert.deepEqual([gnd.text, gnd.style, gnd.direction, gnd.x, gnd.y], ["GND", "gnd", 3, 40.64, -38.1]);
  const label = s1.items.find(i => i.kind === "netlabel");
  assert.deepEqual([label.text, label.x, label.y], ["SIG", 45.72, -53.34]);
  assert.ok(s1.items.some(i => i.kind === "junction"));
  assert.ok(s1.items.some(i => i.kind === "label" && /fixture/.test(i.text)));
  const c = A.connectivity(s1, defs), net = (ref, n) => {
    for (const part of s1.items.filter(i => i.kind === "part" && i.ref === ref)) { const v = c.byPin.get(part.id + "/" + n); if (v) return v; }
    return null;
  };
  assert.equal(net("R1", "2"), "SIG"); assert.equal(net("R2", "2"), "SIG"); assert.equal(net("IC1", "3"), "SIG");
  assert.equal(net("R2", "1"), "GND");
  assert.equal(net("IC1", "1"), net("IC1", "7"));
  assert.ok(nearP(pin(s2, "R3", "2"), [25.4, -20.32]));
  assert.ok(s2.items.some(i => i.kind === "wire" && i.net === "SIG"), "cross-sheet net names");
  const R1 = s1.items.find(i => i.ref === "R1");
  assert.deepEqual([R1.value, defs.get(R1.def).footprintName, R1.link], ["10k", "R0603", "eagle-R1"]);
  assert.ok(nearP(R1.refAt, [-3.81, -1.4986]));
  console.log("PASS Eagle schematic: sheets, gates, mirrored and rotated symbols, supplies, labels and nets");
}
// Bad Eagle wire coordinates are skipped without replacing them with zero.
{
  const brd = `<?xml version="1.0"?><eagle version="9.6.2"><drawing><board>
    <plain><wire x1="oops" y1="10" x2="20" y2="10" width="0.2" layer="1"/></plain>
    <signals><signal name="SIG">
      <wire x1="5" y1="oops" x2="20" y2="10" width="0.2" layer="1"/>
      <wire x1="0" y1="8" x2="20" y2="8" width="0.2" layer="1"/>
    </signal></signals>
    </board></drawing></eagle>`;
  const [result] = I.readSet([{name: "bad-wires.brd", bytes: enc.encode(brd)}]);
  const tracks = result.documents[0].items.filter(i => i.kind === "track");
  assert.deepEqual(tracks.map(t => t.points), [[[0,-8],[20,-8]]]);
  assert.ok(result.notes.some(note => /malformed required values/.test(note)));
}

// Copper widths and SMD dimensions use the same millimetre conversion as board rules.
{
  const brd = `<?xml version="1.0"?><eagle version="9.6.2"><drawing><board>
    <libraries><library name="L"><packages><package name="P">
      <smd name="1" x="0" y="0" dx="40mil" dy="20mil" layer="1"/>
      <smd name="2" x="4" y="0" dx="1.2" dy="8e-1" layer="1"/>
    </package></packages></library></libraries>
    <designrules name="d"><param name="mdWireWire" value="8mil"/><param name="msWidth" value="10mil"/></designrules>
    <elements><element name="U1" library="L" package="P" x="0" y="0"/></elements>
    <plain><wire x1="0" y1="2" x2="5" y2="2" width="0.3mm" layer="1"/></plain>
    <signals><signal name="N"><contactref element="U1" pad="1"/>
      <wire x1="0" y1="1" x2="5" y2="1" width="10mil" layer="1"/>
    </signal></signals>
  </board></drawing></eagle>`;
  const [result] = I.readSet([{name: "units.brd", bytes: enc.encode(brd)}]);
  const board = result.documents[0], pads = result.library[0].footprint.pads;
  assert.equal(board.rules.defaults.clearance, .2032);
  assert.equal(board.rules.defaults.trackWidth, .254);
  const tracks = board.items.filter(i => i.kind === "track");
  assert.deepEqual(tracks.map(t => [t.net, t.width]), [["N", .254], ["", .3]]);
  assert.deepEqual(pads.map(pad => [pad.w, pad.h]), [[1.016,.508],[1.2,.8]]);
}

// Drills, holes, vias, radii and coordinates convert their unit suffix too: "32mil" is not 32 mm.
{
  const brd = `<?xml version="1.0"?><eagle version="9.6.2"><drawing><board>
    <libraries><library name="L"><packages><package name="P">
      <pad name="1" x="0" y="0" drill="32mil" diameter="60mil"/>
      <hole x="100mil" y="0" drill="40mil"/>
      <circle x="0" y="0" radius="50mil" width="10mil" layer="21"/>
    </package></packages></library></libraries>
    <elements><element name="U1" library="L" package="P" x="0" y="0"/></elements>
    <plain><circle x="0" y="0" radius="1in" width="0" layer="20"/><hole x="10" y="10" drill="125mil"/>
      <wire x1="0" y1="0" x2="200mil" y2="0" width="8mil" layer="21"/></plain>
    <signals><signal name="N"><contactref element="U1" pad="1"/>
      <via x="5" y="0" drill="12mil" diameter="24mil" extent="1-16"/></signal></signals>
  </board></drawing></eagle>`;
  const [result] = I.readSet([{name: "mil-drills.brd", bytes: enc.encode(brd)}]);
  const board = result.documents[0], {pads, shapes} = result.library[0].footprint;
  assert.deepEqual(pads.map(p => [p.x, p.drill, p.w].map(v => +v.toFixed(4))), [[0, .8128, 1.524], [2.54, 1.016, 1.016]]);
  assert.deepEqual(shapes.map(s => [s.r, s.width].map(v => +v.toFixed(4))), [[1.27, .254]]);
  // With no design rules the default via restring (8 mil, unverified against Eagle) makes the 24 mil land 28 mil.
  assert.deepEqual(board.items.filter(i => i.kind === "via").map(v => [v.drill, v.diameter].map(n => +n.toFixed(4))), [[.3048, .7112]]);
  assert.deepEqual(board.items.filter(i => i.kind === "pad").map(h => +h.drill.toFixed(4)), [3.175]);
  assert.equal(board.boardShape.contour[0].r, 25.4);
  const silk = board.items.find(i => i.kind === "graphic");
  assert.ok(nearP(silk.points.at(-1), [5.08, 0]) && near(silk.width, .2032));
}

{
  const original = fixture("demo-eagle.sch");
  const bad = '<wire x1="oops" y1="10" x2="20" y2="10" width=".2" layer="94"/>';
  const good = '<wire x1="2" y1="10" x2="20" y2="10" width=".2" layer="94"/>';
  const sch = original.replace('<symbol name="R">', '<symbol name="R">' + bad)
    .replace('<plain>', '<plain>' + bad + good)
    .replace('<busses>', '<busses><bus name="A[1..2]"><segment>' + bad + good + '</segment></bus>')
    .replace('<net name="SIG" class="0">', '<net name="SIG" class="0"><segment>' + bad + good + '</segment>');
  const r = I.read("bad-wires.sch", enc.encode(sch));
  const items = r.documents[0].items;
  assert.ok(items.some(i => i.ref === "R1"), "a bad symbol stroke keeps its component");
  const part = items.find(i => i.ref === "R1"), def = r.library.find(d => d.id === part.def);
  assert.ok(def.symbol.pins.length && def.symbol.shapes.some(s => s.width === .254));
  for (const kind of ["bus", "graphic", "wire"]) {
    assert.ok(items.some(i => i.kind === kind && nearP(i.points[0],[2,-10]) && nearP(i.points[1],[20,-10])),
      kind + " keeps the valid wire");
    assert.ok(!items.some(i => i.kind === kind && nearP(i.points[0],[0,-10])),
      kind + " skips the bad wire");
  }
  assert.ok(r.notes.some(note => /malformed required values/.test(note)));
}

// Pin functions draw through the symbol editor's own pin art (Waffle.pinArt, marked pinArt): an
// inverted or clock pin keeps its length, and opening and saving the symbol in the editor
// (WaffleLibrary.symbolModel, buildSymbol) draws each bubble and wedge once.
{
  const [r] = I.readSet([{name: "census.sch", bytes: fs.readFileSync(path.join(__dirname, "../fixtures/census/eagle/census.sch"))}]);
  const def = r.library.find(d => d.symbol?.pins.some(p => p.inverted)), L = WaffleLibrary;
  const art = sym => ({bubbles: sym.shapes.filter(s => s.kind === "circle" && s.pinArt).length, wedges: sym.shapes.filter(s => s.kind === "path" && s.pinArt && s.points.length === 3).length,
    lengths: L.symbolModel(sym).pins.filter(p => p.inverted || p.clock).map(p => p.length)});
  const imported = art(def.symbol);
  assert.deepEqual(imported, {bubbles: 2, wedges: 2, lengths: [7.62, 2.54, 2.54]}, "EN (clk, long), IO (dotclk) and OUT (dot) keep their lengths");
  assert.ok(def.symbol.pins.every(p => p.orientation && Number.isFinite(p.length)), "every pin has the editor's orientation and length");
  let sym = def.symbol;
  for (let save = 1; save <= 2; save++) {
    sym = L.buildSymbol(L.symbolModel(sym)).symbol;
    assert.deepEqual(art(sym), imported, "editor save " + save + " draws the pin art once");
  }
}

// Eagle joins a power pin (direction pwr) that no net references to the net named after the pin, on
// every sheet and ignoring case; a power pin wired to another net stays there, without a review row.
// The join is a zero-length named wire on the pin, as the KiCad importer makes for hidden power inputs.
{
  const sch = `<?xml version="1.0"?><eagle version="9.6.2"><drawing><schematic><libraries><library name="L">
    <packages><package name="SO8">${[1, 2, 3, 4, 5, 6, 7].map(n => `<smd name="${n}" x="${n}" y="0" dx="0.5" dy="0.5" layer="1"/>`).join("")}</package>
      <package name="R0603"><smd name="1" x="-0.8" y="0" dx="0.9" dy="0.9" layer="1"/><smd name="2" x="0.8" y="0" dx="0.9" dy="0.9" layer="1"/></package></packages>
    <symbols>
      <symbol name="IC"><pin name="VCC" x="-10.16" y="2.54" length="short" direction="pwr"/><pin name="VDD" x="-10.16" y="-2.54" length="short" direction="pwr"/>
        <pin name="GND@1" x="-2.54" y="-7.62" length="short" direction="pwr" rot="R90"/><pin name="GND@2" x="2.54" y="-7.62" length="short" direction="pwr" rot="R90"/>
        <pin name="IO" x="10.16" y="0" length="short" rot="R180"/></symbol>
      <symbol name="PWR"><pin name="VBAT" x="0" y="5.08" length="short" direction="pwr" rot="R270"/><pin name="AGND" x="0" y="-5.08" length="short" direction="pwr" rot="R90"/></symbol>
      <symbol name="R"><pin name="1" x="-5.08" y="0" length="short" direction="pas"/><pin name="2" x="5.08" y="0" length="short" direction="pas" rot="R180"/></symbol>
      <symbol name="GND-SUP"><pin name="GND" x="0" y="0" length="point" direction="sup"/></symbol>
    </symbols>
    <devicesets>
      <deviceset name="IC" prefix="U"><gates><gate name="A" symbol="IC" x="0" y="0"/><gate name="P" symbol="PWR" x="0" y="0" addlevel="request"/></gates>
        <devices><device name="" package="SO8"><connects><connect gate="A" pin="VCC" pad="1"/><connect gate="A" pin="VDD" pad="2"/><connect gate="A" pin="GND@1" pad="3"/>
          <connect gate="A" pin="GND@2" pad="4"/><connect gate="A" pin="IO" pad="5"/><connect gate="P" pin="VBAT" pad="6"/><connect gate="P" pin="AGND" pad="7"/></connects></device></devices></deviceset>
      <deviceset name="R" prefix="R"><gates><gate name="G$1" symbol="R" x="0" y="0"/></gates>
        <devices><device name="" package="R0603"><connects><connect gate="G$1" pin="1" pad="1"/><connect gate="G$1" pin="2" pad="2"/></connects></device></devices></deviceset>
      <deviceset name="GND" prefix="SUPPLY"><gates><gate name="1" symbol="GND-SUP" x="0" y="0" addlevel="request"/></gates><devices><device name=""/></devices></deviceset>
    </devicesets></library></libraries>
    <parts><part name="U1" library="L" deviceset="IC" device=""/><part name="R1" library="L" deviceset="R" device=""/><part name="SUPPLY1" library="L" deviceset="GND" device=""/></parts>
    <sheets>
      <sheet><instances><instance part="U1" gate="A" x="50.8" y="50.8"/></instances>
        <nets><net name="VCC_3V3"><segment><pinref part="U1" gate="A" pin="VDD"/><wire x1="40.64" y1="48.26" x2="30.48" y2="48.26" width="0.1524" layer="91"/></segment></net></nets></sheet>
      <sheet><instances><instance part="R1" gate="G$1" x="50.8" y="50.8"/><instance part="SUPPLY1" gate="1" x="40.64" y="50.8"/></instances>
        <nets><net name="Gnd"><segment><pinref part="R1" gate="G$1" pin="1"/><pinref part="SUPPLY1" gate="1" pin="GND"/><wire x1="45.72" y1="50.8" x2="40.64" y2="50.8" width="0.1524" layer="91"/></segment></net>
          <net name="VCC"><segment><pinref part="R1" gate="G$1" pin="2"/><wire x1="55.88" y1="50.8" x2="60.96" y2="50.8" width="0.1524" layer="91"/></segment></net></nets></sheet>
    </sheets></schematic></drawing></eagle>`;
  const rows = [];
  const [r] = I.readSet([{name: "power-pins.sch", bytes: enc.encode(sch)}], {fidelity: {add: (kind, status, source, reason) => rows.push({kind, status, source, reason})}});
  const p = A.project("Eagle"); p.documents = r.documents; p.library = r.library; WaffleImportLink.reconcile(p, p.documents); A.validate(p);
  const [s1, s2] = r.documents, defs = new Map(r.library.map(d => [d.id, d]));
  const U1 = s1.items.find(i => i.ref === "U1"), R1 = s2.items.find(i => i.ref === "R1"), c1 = A.connectivity(s1, defs);
  assert.deepEqual(["1", "2", "3", "4", "5"].map(n => c1.byPin.get(U1.id + "/" + n)), ["VCC", "VCC_3V3", "Gnd", "Gnd", undefined],
    "unwired power pins join the nets named after them (GND@1 and GND@2 join Gnd, spelled as the net is); VDD stays on its wire; IO is no power pin");
  assert.deepEqual(s1.items.filter(i => i.kind === "wire" && i.implicitNet).map(w => [w.net, w.points.length, nearP(w.points[0], w.points[1], 0)]).sort(),
    [["Gnd", 2, true], ["Gnd", 2, true], ["VCC", 2, true]], "each join is a zero-length named wire");
  assert.ok(!s2.items.some(i => i.implicitNet), "the supply symbol is a power port, not a joined power pin");
  const nets = WaffleHierarchy.compile(p, {defs});
  assert.equal(nets.netOf(s1.id, U1.id, "3"), nets.netOf(s2.id, R1.id, "1"), "the joined Gnd is the Gnd of sheet 2");
  assert.equal(nets.netOf(s1.id, U1.id, "1"), nets.netOf(s2.id, R1.id, "2"), "the joined VCC is the VCC of sheet 2");
  assert.notEqual(nets.netOf(s1.id, U1.id, "1"), nets.netOf(s1.id, U1.id, "3"));
  const review = kind => rows.filter(x => x.kind === kind && /review/.test(x.reason || ""));
  assert.equal(rows.filter(x => /review/.test(x.reason || "")).length, 1, "one row, for the unplaced power gate; the pin wired elsewhere is no review");
  assert.equal(review("part")[0]?.status, "approximated");
  assert.match(review("part")[0].reason, /Gate P \(add level request\) is not placed; Eagle joins its power pins VBAT, AGND to the nets named after them/);
  assert.ok(["Unwired power pins joined", "Power pins of gates that are not placed"].every(t => r.notes.some(n => n.startsWith(t))));
  assert.ok(!r.notes.some(n => /another name/.test(n)));
  console.log("PASS Eagle power pins: unwired pins join their named nets across sheets; unplaced power gates are reported");
}

// Eagle connects by pin reference, not by where things lie. An unwired power pin that the end of
// another net's wire touches gets no join (it would merge that net into GND) and is reported; a shared
// power gate (add level request, placed on gate A) joins its pins on every gate, once per place.
{
  const sch = `<?xml version="1.0"?><eagle version="9.6.2"><drawing><schematic><libraries><library name="L">
    <packages><package name="DIP14">${[1, 2, 3, 4, 5, 6, 7, 14].map(n => `<pad name="${n}" x="${n}" y="0" drill="0.8"/>`).join("")}</package>
      <package name="SO3">${[1, 2, 3].map(n => `<smd name="${n}" x="${n}" y="0" dx="0.5" dy="0.5" layer="1"/>`).join("")}</package>
      <package name="R0603"><smd name="1" x="-0.8" y="0" dx="0.9" dy="0.9" layer="1"/><smd name="2" x="0.8" y="0" dx="0.9" dy="0.9" layer="1"/></package></packages>
    <symbols>
      <symbol name="NAND"><pin name="I1" x="-7.62" y="2.54" length="short" direction="in"/><pin name="I2" x="-7.62" y="-2.54" length="short" direction="in"/><pin name="O" x="7.62" y="0" length="short" direction="out" rot="R180"/></symbol>
      <symbol name="PWRN"><pin name="VCC" x="0" y="7.62" length="short" direction="pwr" rot="R270"/><pin name="GND" x="0" y="-7.62" length="short" direction="pwr" rot="R90"/></symbol>
      <symbol name="ODD"><pin name="VDD" x="-7.62" y="2.54" length="short" direction="pwr"/><pin name="GND" x="-7.62" y="-2.54" length="short" direction="pwr"/><pin name="X" x="7.62" y="0" length="short" rot="R180"/></symbol>
      <symbol name="R"><pin name="1" x="-5.08" y="0" length="short" direction="pas"/><pin name="2" x="5.08" y="0" length="short" direction="pas" rot="R180"/></symbol>
    </symbols>
    <devicesets>
      <deviceset name="7400" prefix="IC"><gates><gate name="A" symbol="NAND" x="0" y="0"/><gate name="B" symbol="NAND" x="0" y="0"/><gate name="P" symbol="PWRN" x="0" y="0" addlevel="request"/></gates>
        <devices><device name="N" package="DIP14"><connects><connect gate="A" pin="I1" pad="1"/><connect gate="A" pin="I2" pad="2"/><connect gate="A" pin="O" pad="3"/><connect gate="B" pin="I1" pad="4"/>
          <connect gate="B" pin="I2" pad="5"/><connect gate="B" pin="O" pad="6"/><connect gate="P" pin="GND" pad="7"/><connect gate="P" pin="VCC" pad="14"/></connects></device></devices></deviceset>
      <deviceset name="ODD" prefix="U"><gates><gate name="G$1" symbol="ODD" x="0" y="0"/></gates>
        <devices><device name="" package="SO3"><connects><connect gate="G$1" pin="VDD" pad="1"/><connect gate="G$1" pin="GND" pad="2"/><connect gate="G$1" pin="X" pad="3"/></connects></device></devices></deviceset>
      <deviceset name="R" prefix="R"><gates><gate name="G$1" symbol="R" x="0" y="0"/></gates>
        <devices><device name="" package="R0603"><connects><connect gate="G$1" pin="1" pad="1"/><connect gate="G$1" pin="2" pad="2"/></connects></device></devices></deviceset>
    </devicesets></library></libraries>
    <parts><part name="IC1" library="L" deviceset="7400" device="N"/><part name="U5" library="L" deviceset="ODD" device=""/><part name="R2" library="L" deviceset="R" device=""/></parts>
    <sheets><sheet><instances>
      <instance part="IC1" gate="A" x="50.8" y="50.8"/><instance part="IC1" gate="P" x="50.8" y="50.8"/><instance part="IC1" gate="B" x="101.6" y="50.8" rot="R90"/>
      <instance part="U5" gate="G$1" x="50.8" y="101.6"/><instance part="R2" gate="G$1" x="25.4" y="99.06"/></instances>
      <nets><net name="SIG"><segment><pinref part="R2" gate="G$1" pin="2"/><wire x1="43.18" y1="99.06" x2="30.48" y2="99.06" width="0.1524" layer="91"/></segment></net></nets>
    </sheet></sheets></schematic></drawing></eagle>`;
  const rows = [];
  const [r] = I.readSet([{name: "power-overlap.sch", bytes: enc.encode(sch)}], {fidelity: {add: (kind, status, source, reason) => rows.push({kind, status, source, reason})}});
  const p = A.project("Eagle"); p.documents = r.documents; p.library = r.library; WaffleImportLink.reconcile(p, p.documents); A.validate(p);
  const [s] = r.documents, defs = new Map(r.library.map(d => [d.id, d])), c = A.connectivity(s, defs);
  const part = (ref, unit) => s.items.find(i => i.ref === ref && (unit == null || i.unit === unit)), U5 = part("U5"), R2 = part("R2");
  // U5 GND (no pin reference) lies on the end of SIG's wire. Eagle joins it to GND and keeps SIG apart, so the
  // wire is cut back from the pin and the pin joins GND.
  assert.equal(c.byPin.get(U5.id + "/1"), "VDD", "the untouched power pin is joined");
  assert.equal(c.byPin.get(U5.id + "/2"), "GND", "the touched power pin is joined too");
  assert.ok(s.items.some(i => i.implicitNet && i.net === "GND" && nearP(i.points[0], A.world([-7.62, 2.54], U5))), "through a zero-length named wire");
  assert.ok(!c.nets.some(n => n.conflict), "no net carries two names");
  const nets = WaffleHierarchy.compile(p, {defs});
  assert.notEqual(nets.netOf(s.id, R2.id, "2"), nets.netOf(s.id, part("IC1", 1).id, "7"), "SIG is not merged into GND");
  const cutRows = rows.filter(x => x.kind === "wire" && /Cut open where net GND touches it/.test(x.reason || ""));
  assert.equal(cutRows.length, 1, "the report names the cut wire");
  assert.equal(cutRows[0].status, "approximated");
  assert.ok(!rows.some(x => x.kind === "instance" && /touches/.test(x.reason || "")), "nothing is left for review");
  assert.ok(r.notes.some(n => n.startsWith("Wires that another net touched without an Eagle connection were cut open")));
  // The shared power pins VCC (14) and GND (7) join on gate A and on gate B (turned), once each.
  for (const unit of [1, 2]) assert.deepEqual(["14", "7"].map(n => c.byPin.get(part("IC1", unit).id + "/" + n)), ["VCC", "GND"], "shared power pins join on unit " + unit);
  const joins = s.items.filter(i => i.implicitNet).map(i => i.net + " " + A.pointKey(i.points[0]));
  assert.equal(joins.length, 6, "VCC and GND on each gate, and U5 VDD and GND");
  assert.equal(new Set(joins).size, joins.length, "no place is joined twice");
  assert.ok(!rows.some(x => /not placed/.test(x.reason || "")), "the shared power gate is placed with its part");
  console.log("PASS Eagle power pins: a pin touched by another net's wire joins its own net and the wire is cut back; shared power pins join on every gate");
}

// An overlapped shared power pin (where power gate P sits on gate A) produces a single review row, not one per instance.
{
  const sch = `<?xml version="1.0"?><eagle version="9.6.2"><drawing><schematic><libraries><library name="L">
    <packages><package name="DIP14">${[1, 2, 3, 4, 5, 6, 7, 14].map(n => `<pad name="${n}" x="${n}" y="0" drill="0.8"/>`).join("")}</package></packages>
    <symbols>
      <symbol name="NAND"><pin name="I1" x="-7.62" y="2.54" length="short" direction="in"/><pin name="I2" x="-7.62" y="-2.54" length="short" direction="in"/><pin name="O" x="7.62" y="0" length="short" direction="out" rot="R180"/></symbol>
      <symbol name="PWRN"><pin name="VCC" x="0" y="7.62" length="short" direction="pwr" rot="R270"/><pin name="GND" x="0" y="-7.62" length="short" direction="pwr" rot="R90"/></symbol>
    </symbols>
    <devicesets>
      <deviceset name="7400" prefix="IC"><gates><gate name="A" symbol="NAND" x="0" y="0"/><gate name="B" symbol="NAND" x="0" y="0"/><gate name="P" symbol="PWRN" x="0" y="0" addlevel="request"/></gates>
        <devices><device name="N" package="DIP14"><connects><connect gate="A" pin="I1" pad="1"/><connect gate="A" pin="I2" pad="2"/><connect gate="A" pin="O" pad="3"/><connect gate="B" pin="I1" pad="4"/>
          <connect gate="B" pin="I2" pad="5"/><connect gate="B" pin="O" pad="6"/><connect gate="P" pin="GND" pad="7"/><connect gate="P" pin="VCC" pad="14"/></connects></device></devices></deviceset>
    </devicesets></library></libraries>
    <parts><part name="IC1" library="L" deviceset="7400" device="N"/></parts>
    <sheets><sheet><instances>
      <instance part="IC1" gate="A" x="50.8" y="50.8"/><instance part="IC1" gate="P" x="50.8" y="50.8"/><instance part="IC1" gate="B" x="101.6" y="50.8"/>
    </instances>
      <nets><net name="BUS_A"><segment><wire x1="40.64" y1="58.42" x2="50.8" y2="58.42" width="0.1524" layer="91"/></segment></net></nets>
    </sheet></sheets></schematic></drawing></eagle>`;
  const rows = [];
  const [r] = I.readSet([{name: "shared-power-overlap.sch", bytes: enc.encode(sch)}], {fidelity: {add: (kind, status, source, reason) => rows.push({kind, status, source, reason})}});
  const [s] = r.documents, defs = new Map(r.library.map(d => [d.id, d])), c = A.connectivity(s, defs);
  // BUS_A's wire ends on the shared VCC pin (gate P sits on gate A): the wire is cut back once and VCC joins once.
  const cutRows = rows.filter(x => x.kind === "wire" && /Cut open/.test(x.reason || ""));
  assert.deepEqual(cutRows.map(x => x.reason), ["Cut open where net VCC touches it: Eagle keeps them apart, and Waffle joins what touches a wire."], "one row for the wire, not one for gate A and one for gate P");
  assert.equal(s.items.filter(i => i.implicitNet && i.net === "VCC" && nearP(i.points[0], [50.8, -58.42])).length, 1, "the shared VCC pin joins once");
  const joins = s.items.filter(i => i.implicitNet);
  assert.equal(joins.length, 4, "gate A VCC and GND, and gate B VCC and GND");
  assert.ok(!c.nets.some(n => n.conflict), "BUS_A is not merged into VCC");
  console.log("PASS Eagle shared power pin overlap: the touching wire is cut back once");
}

// Case-insensitive Eagle unwired power pins:
// (a) unwired pwr pins "gnd" and "GND" at different coordinates join one net (also covering @A suffix),
// (b) co-located "gnd" and "GND" deduplicate with no false conflict,
// (c) Sheet 1 <net name="gnd"> + Sheet 2 wire <net name="GND"> touching unwired pwr pin "GND" produces
//     no spurious conflict warning and no dual-name net conflict.
{
  const schAB = `<?xml version="1.0"?><eagle version="9.6.2"><drawing><schematic><libraries><library name="L">
    <packages><package name="P2"><smd name="1" x="0" y="0" dx="0.5" dy="0.5" layer="1"/><smd name="2" x="1" y="0" dx="0.5" dy="0.5" layer="1"/></package></packages>
    <symbols>
      <symbol name="S1"><pin name="gnd" x="0" y="0" length="short" direction="pwr"/><pin name="GND@A" x="0" y="0" length="short" direction="pwr"/></symbol>
      <symbol name="S2"><pin name="GND" x="0" y="0" length="short" direction="pwr"/><pin name="IO" x="5.08" y="0" length="short" direction="io"/></symbol>
    </symbols>
    <devicesets>
      <deviceset name="D1" prefix="U"><gates><gate name="G$1" symbol="S1" x="0" y="0"/></gates>
        <devices><device name="" package="P2"><connects><connect gate="G$1" pin="gnd" pad="1"/><connect gate="G$1" pin="GND@A" pad="2"/></connects></device></devices></deviceset>
      <deviceset name="D2" prefix="U"><gates><gate name="G$1" symbol="S2" x="0" y="0"/></gates>
        <devices><device name="" package="P2"><connects><connect gate="G$1" pin="GND" pad="1"/><connect gate="G$1" pin="IO" pad="2"/></connects></device></devices></deviceset>
    </devicesets></library></libraries>
    <parts><part name="U1" library="L" deviceset="D1" device=""/><part name="U2" library="L" deviceset="D2" device=""/></parts>
    <sheets><sheet><instances>
      <instance part="U1" gate="G$1" x="10.16" y="10.16"/><instance part="U2" gate="G$1" x="30.48" y="10.16"/>
    </instances><nets/></sheet></sheets></schematic></drawing></eagle>`;
  const rowsAB = [];
  const [rAB] = I.readSet([{name: "case-pwr.sch", bytes: enc.encode(schAB)}], {fidelity: {add: (kind, status, source, reason) => rowsAB.push({kind, status, source, reason})}});
  const [sAB] = rAB.documents, defsAB = new Map(rAB.library.map(d => [d.id, d])), cAB = A.connectivity(sAB, defsAB);
  const u1 = sAB.items.find(i => i.ref === "U1"), u2 = sAB.items.find(i => i.ref === "U2");
  assert.equal(cAB.byPin.get(u1.id + "/1"), "gnd", "first unwired pwr pin establishes canonical spelling");
  assert.equal(cAB.byPin.get(u1.id + "/2"), "gnd", "co-located GND@A joins the same net without conflict");
  assert.equal(cAB.byPin.get(u2.id + "/1"), "gnd", "separate GND pwr pin joins the same net as gnd");
  assert.equal(sAB.items.filter(i => i.implicitNet).length, 2, "co-located gnd + GND@A emit one wire; U2 emits one wire");
  assert.ok(!cAB.nets.some(n => n.conflict), "no dual-name net conflict");
  assert.equal(rowsAB.filter(x => /touches/.test(x.reason || "")).length, 0, "no false overlap conflict on co-located gnd/GND");

  const schC = `<?xml version="1.0"?><eagle version="9.6.2"><drawing><schematic><libraries><library name="L">
    <packages><package name="P1"><smd name="1" x="0" y="0" dx="0.5" dy="0.5" layer="1"/></package></packages>
    <symbols><symbol name="S"><pin name="GND" x="0" y="0" length="short" direction="pwr"/></symbol>
      <symbol name="R"><pin name="1" x="0" y="0" length="short" direction="pas"/></symbol></symbols>
    <devicesets>
      <deviceset name="D" prefix="U"><gates><gate name="G$1" symbol="S" x="0" y="0"/></gates>
        <devices><device name="" package="P1"><connects><connect gate="G$1" pin="GND" pad="1"/></connects></device></devices></deviceset>
      <deviceset name="R" prefix="R"><gates><gate name="G$1" symbol="R" x="0" y="0"/></gates>
        <devices><device name="" package="P1"><connects><connect gate="G$1" pin="1" pad="1"/></connects></device></devices></deviceset>
    </devicesets></library></libraries>
    <parts><part name="R1" library="L" deviceset="R" device=""/><part name="U1" library="L" deviceset="D" device=""/></parts>
    <sheets>
      <sheet><instances><instance part="R1" gate="G$1" x="10.16" y="10.16"/></instances>
        <nets><net name="gnd"><segment><pinref part="R1" gate="G$1" pin="1"/><wire x1="10.16" y1="10.16" x2="20.32" y2="10.16" width="0.1524" layer="91"/></segment></net></nets></sheet>
      <sheet><instances><instance part="U1" gate="G$1" x="10.16" y="10.16"/></instances>
        <nets><net name="GND"><segment><wire x1="0" y1="10.16" x2="10.16" y2="10.16" width="0.1524" layer="91"/></segment></net></nets></sheet>
    </sheets></schematic></drawing></eagle>`;
  const rowsC = [];
  const [rC] = I.readSet([{name: "case-cross-sheet.sch", bytes: enc.encode(schC)}], {fidelity: {add: (kind, status, source, reason) => rowsC.push({kind, status, source, reason})}});
  const [, sC2] = rC.documents, defsC = new Map(rC.library.map(d => [d.id, d])), cC2 = A.connectivity(sC2, defsC);
  assert.equal(rowsC.filter(x => /touches/.test(x.reason || "")).length, 0, "same net spelled gnd/GND across sheets is not a conflict");
  assert.equal(sC2.items.filter(i => i.implicitNet).length, 0, "no redundant differently-cased zero-length wire on top of existing GND wire");
  assert.ok(!cC2.nets.some(n => n.conflict), "no dual-name net conflict on sheet 2");
  assert.equal(cC2.byPin.get(sC2.items.find(i => i.ref === "U1").id + "/1"), "GND");
  console.log("PASS Eagle case-insensitive unwired power pins: shared spelling, co-located dedup, cross-sheet case match");
}

assert.throws(() => I.read("lib.lbr", enc.encode('<?xml version="1.0"?><eagle><drawing><library/></drawing></eagle>')), /No supported documents/);
const sampleLbr = I.read("sample.lbr", enc.encode('<?xml version="1.0"?><eagle><drawing><library><packages><package name="P1"><smd name="1" x="0" y="0" dx="1" dy="1" layer="1"/></package></packages><symbols><symbol name="S1"><pin name="A" x="0" y="0" length="short"/></symbol></symbols><devicesets><deviceset name="DEV1" prefix="U"><gates><gate name="G$1" symbol="S1" x="0" y="0"/></gates><devices><device name="" package="P1"><connects><connect gate="G$1" pin="A" pad="1"/></connects></device></devices></deviceset></devicesets></library></drawing></eagle>'));
assert.equal(sampleLbr.library.length, 1);
assert.equal(sampleLbr.library[0].footprint.name, "P1");
