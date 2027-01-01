"use strict";
// Schematic ergonomics and import fidelity: bus syntax (D[0..7], KiCad groups USB{DP DM}),
// bus aliasing across sheets, bus-width ERC, sheet symbol drag-to-size with entry reflow,
// bus entries that meet the bus, Altium COMPONENTKIND / No ERC / harness notes (ERC and
// BOM), and Eagle normally closed solder jumpers as net ties. Synthetic data, plus snapshot
// assertions on the real designs cached by the importer validation when they are present
// (optional ATRIUM_TEST_FIXTURES directory; skipped when missing).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const {load, defsOf, altiumRec} = require("./support/helpers.cjs");
load(["model", "kernel/runtime/project-session", "parts", "sch-objects", "sch-object-tools", "hierarchy", "multichannel", "messages", "erc", "net-ties", "bom", "board-shape", "board-shape-sources", "stackup", "polygon-pour",
  "sexpr", "import-formats", "import-kicad", "import-eagle", "import-easyeda-log", "import-easyeda", "import-easyeda-pro", "import-link", "source-file", "sch-import", "altium-rules", "pcb-pours", "pcb-import", "io", "connectivity"], {cfb: true});
const A = Waffle, S = WaffleSchObjects, H = WaffleHierarchy, E = WaffleERC;
const R = WaffleParts.catalogue.find(d => d.id === "std-r");
const add = (doc, item) => (doc.items.push(item), item);
const place = (doc, ref, x, y) => add(doc, {id: A.id(), kind: "part", def: R.id, ref, value: "10k", link: A.id(), x, y, angle: 0, pinNets: {}});
const pin = (part, n) => A.pins(part, R, "schematic").find(p => p.number === String(n)).at;
const label = (doc, text, at) => add(doc, {id: A.id(), kind: "netlabel", x: at[0], y: at[1], text});
const fx = n => fs.readFileSync(path.join(__dirname, "../fixtures/import", n), "utf8"), enc = new TextEncoder();

// 1. Bus syntax: vectors, KiCad groups (spaces or commas, vector members), widths, aliases.
{
  assert.deepEqual(S.busMembers("D[0..3]"), ["D0", "D1", "D2", "D3"]);
  assert.deepEqual(S.busMembers("D[3..1]"), ["D3", "D2", "D1"]);
  assert.deepEqual(S.busMembers("USB{DP DM}"), ["USB.DP", "USB.DM"]);
  assert.deepEqual(S.busMembers("I2C{SCL, SDA}"), ["I2C.SCL", "I2C.SDA"]);
  assert.deepEqual(S.busMembers("{TX RX}"), ["TX", "RX"]);
  assert.deepEqual(S.busMembers("M{A[0..1] CLK}"), ["M.A0", "M.A1", "M.CLK"]);
  assert.deepEqual(S.busMembers("NET1"), ["NET1"]);
  assert.ok(S.isBus("U{TX RX}") && S.isBus("D[0..7]") && !S.isBus("D7") && !S.isBus("{}"));
  assert.deepEqual([S.busWidth("D[0..7]"), S.busWidth("U{TX RX}"), S.busWidth("D0")], [8, 2, 1]);
  assert.deepEqual(S.busAlias("DQ[0..3]", "DPC[2..5]"), [["DQ2", "DPC2"], ["DQ3", "DPC3"]], "vectors alias by index");
  assert.deepEqual(S.busAlias("UART{TX RX}", "UART_TRG{RX TX}"), [["UART.TX", "UART_TRG.TX"], ["UART.RX", "UART_TRG.RX"]], "groups alias by member name");
  assert.deepEqual(S.busAlias("D[0..1]", "U{TX RX}"), [], "a vector and a group do not alias");
}

// 2. Two differently named buses drawn as one bus join their members across the hierarchy
//    (KiCad bus-to-bus renaming), for vectors and for groups.
function aliasProject() {
  const p = A.project("Bus alias", WaffleParts.catalogue), top = p.documents[0];
  p.documents = [top];
  const childA = A.sheet("schematic", "A"), childB = A.sheet("schematic", "B");
  p.documents.push(childA, childB);
  // Child A: port DQ[0..3] and member labels on resistor pins; child B: DPC[0..3] and a group.
  const ra = place(childA, "RA", 20, 0), rb = place(childB, "RB", 20, 0), rc = place(childB, "RC", 40, 0), rd = place(childA, "RD", 40, 0);
  add(childA, S.make("port", [0, 0], {text:"DQ[0..3]", io:"bidirectional"}));
  label(childA, "DQ1", pin(ra, 1));
  add(childB, S.make("port", [0, 0], {text:"DPC[0..3]", io:"bidirectional"}));
  label(childB, "DPC1", pin(rb, 1));
  add(childA, S.make("port", [0, 10], {text:"UART{TX RX}", io:"bidirectional"}));
  label(childA, "UART.TX", pin(rd, 1));
  add(childB, S.make("port", [0, 10], {text:"U2{TX RX}", io:"bidirectional"}));
  label(childB, "U2.TX", pin(rc, 1));
  const sa = add(top, S.make("sheetsymbol", [0, 0], {name:"A", sheet:childA.id, w:20.32, h:15.24, entries:[
    {id:"a1", name:"DQ[0..3]", side:"right", offset:5.08, io:"bidirectional"}, {id:"a2", name:"UART{TX RX}", side:"right", offset:10.16, io:"bidirectional"}]}));
  const sb = add(top, S.make("sheetsymbol", [60.96, 0], {name:"B", sheet:childB.id, w:20.32, h:15.24, entries:[
    {id:"b1", name:"DPC[0..3]", side:"left", offset:5.08, io:"bidirectional"}, {id:"b2", name:"U2{TX RX}", side:"left", offset:10.16, io:"bidirectional"}]}));
  const bus1 = add(top, S.make("bus", [0, 0], {points:[S.entryPoint(sa, sa.entries[0]), S.entryPoint(sb, sb.entries[0])]}));
  const bus2 = add(top, S.make("bus", [0, 0], {points:[S.entryPoint(sa, sa.entries[1]), [40.64, 10.16]]}));
  add(top, S.make("bus", [0, 0], {points:[[40.64, 10.16], S.entryPoint(sb, sb.entries[1])]})); // two segments meeting at a vertex
  p.erc = {version:1, scope:"hierarchical", checks:{}, matrix:{}};
  return {p, top, childA, childB, ra, rb, rc, rd, sa, sb, bus1, bus2};
}
{
  const t = aliasProject(), c = H.compile(t.p);
  const net = (doc, part, n) => c.netOf(doc.id, part.id, String(n));
  assert.ok(net(t.childA, t.ra, 1), "DQ1 is a net");
  assert.equal(net(t.childA, t.ra, 1), net(t.childB, t.rb, 1), "DQ1 (child A) joins DPC1 (child B) through the drawn bus");
  assert.equal(net(t.childA, t.rd, 1), net(t.childB, t.rc, 1), "UART.TX joins U2.TX through the drawn group bus");
  assert.notEqual(net(t.childA, t.ra, 1), net(t.childA, t.rd, 1));
  // Without the bus wire, they stay apart.
  t.top.items = t.top.items.filter(i => i !== t.bus1);
  const c2 = H.compile(t.p);
  assert.notEqual(c2.netOf(t.childA.id, t.ra.id, "1"), c2.netOf(t.childB.id, t.rb.id, "1"));
  assert.equal(S.busNetworks(t.top).length, 1, "the two group segments are one bus network");
}

// 3. ERC: mismatched bus widths on one bus, and between a sheet entry and its child port.
{
  const t = aliasProject();
  t.sb.entries[0].name = "DPC[0..7]";
  t.childB.items.find(i => i.text === "DPC[0..3]").text = "DPC[0..7]";
  let m = E.run(t.p).messages.filter(x => x.check === "busWidth");
  assert.equal(m.length, 1, "one bus carries DQ[0..3] and DPC[0..7]");
  assert.match(m[0].text, /DQ\[0\.\.3\] \(4\).*DPC\[0\.\.7\] \(8\)/);
  t.childB.items.find(i => i.text === "DPC[0..7]").text = "DPC[0..15]";
  m = E.run(t.p).messages.filter(x => x.check === "busWidth");
  assert.ok(m.some(x => /Sheet entry DPC\[0\.\.7\] on B is 8 wide; port DPC\[0\.\.15\] on B is 16/.test(x.text)), m.map(x => x.text).join("; "));
  assert.equal(E.CHECKS.find(x => x.id === "busWidth").level, "Warning");
  // Matching widths are clean.
  const ok = aliasProject();
  assert.equal(E.run(ok.p).messages.filter(x => x.check === "busWidth").length, 0);
}

// 4. Sheet symbol drag-to-size: 8 grips; far edges keep entries in place; shrinking reflows
//    them on the grid inside the side; the size never drops below what the entries need; cancel.
{
  const s = S.make("sheetsymbol", [0, 0], {name:"U", sheet:"", w:20.32, h:20.32, entries:[
    {id:"e1", name:"A", side:"left", offset:2.54, io:"input"}, {id:"e2", name:"B", side:"left", offset:12.7, io:"input"},
    {id:"e3", name:"C", side:"left", offset:17.78, io:"input"}, {id:"e4", name:"Y", side:"right", offset:5.08, io:"output"}]});
  assert.equal(S.grips(s).length, 8);
  assert.equal(S.resizeAt(s, [10, 10], 1), null, "no grip in the middle");
  let r = S.resizeAt(s, [20.32, 20.32], 1);
  assert.deepEqual([r.grip.u, r.grip.v], [1, 1]);
  r.move([30.48, 25.4]);
  assert.deepEqual([s.w, s.h], [30.48, 25.4]);
  assert.deepEqual(s.entries.map(e => e.offset), [2.54, 12.7, 17.78, 5.08], "growing keeps entries");
  r.move([30.48, 12.7]);
  assert.deepEqual([s.h], [12.7]);
  assert.deepEqual(s.entries.map(e => +e.offset.toFixed(2)), [2.54, 7.62, 10.16, 5.08], "shrinking reflows the left side in order, on the grid");
  r.move([30.48, 0]);
  assert.equal(s.h, 10.16, "never smaller than its entries need (3 left entries + 1 grid)");
  r.cancel();
  assert.deepEqual([s.x, s.y, s.w, s.h, s.entries.map(e => e.offset)], [0, 0, 20.32, 20.32, [2.54, 12.7, 17.78, 5.08]]);
  // The top-left grip moves the origin; entries keep their place on the sheet.
  r = S.resizeAt(s, [0, 0], 1);
  r.move([-5.08, -5.08]);
  assert.deepEqual([s.x, s.y, s.w, s.h], [-5.08, -5.08, 25.4, 25.4]);
  assert.deepEqual(S.entryPoint(s, s.entries[0]), [-5.08, 2.54], "entry A stays at its sheet position on the new left edge");
  // Text frames size too, without entries.
  const f = S.make("textframe", [0, 0], {w:10.16, h:5.08, text:"x"});
  S.resizeAt(f, [10.16, 5.08], .5).move([20.32, 7.62]);
  assert.deepEqual([f.w, f.h], [20.32, 7.62]);
  // Inspector-style height change reflows too.
  const g = S.make("sheetsymbol", [0, 0], {name:"V", w:20.32, h:20.32, entries:[{id:"x", name:"Q", side:"left", offset:17.78, io:"input"}]});
  g.h = 7.62; S.reflow(g);
  assert.equal(g.entries[0].offset, 5.08);
}

// 5. Place › Bus Entry meets the bus: it turns to reach the bus, or a click on the bus puts
//    the bus end there.
{
  const p = A.project("Entry", WaffleParts.catalogue), sch = p.documents[0];
  add(sch, S.make("bus", [0, 0], {points:[[0, 0], [0, 50.8]]}));
  const ctx = {doc:() => sch, project:() => p, edit:fn => fn(), info() {}, redraw() {}, draw() {}, setTool() {}, tool() {}};
  S.command("sch-bus-entry", ctx);
  const ghost = S.preview([2.54, 10.16]);
  assert.ok(A.nearSegment(S.busEntryEnd(ghost), [0, 0], [0, 50.8]) < 1e-6, "the far end lands on the bus: " + JSON.stringify(S.busEntryEnd(ghost)));
  const onBus = S.preview([0, 20.32]);
  assert.deepEqual(S.busEntryEnd(onBus).map(v => +v.toFixed(4)), [0, 20.32], "clicking on the bus keeps the bus end at the click");
  assert.ok(Math.abs(onBus.x) > 1, "the wire end is off the bus");
  S.cancel?.();
}

// 6. Altium: COMPONENTKIND, No ERC, buses, bus entries, sheet entries and harness notes.
//    Graphical and mechanical parts leave ERC and the BOM; net ties are ties; jumpers kept. Altium writes the types
//    from 5 on in fields of their own.
function altiumAscii() {
  const rows = [{RECORD: 31, FONTIDCOUNT: 1, SIZE1: 10, FONTNAME1: "Arial", SHEETSTYLE: 0}];
  const comp = (lib, kind, ref, x, pins) => {
    const at = rows.length;
    rows.push({RECORD: 1, LIBREFERENCE: lib, ...(kind > 4 ? {COMPONENTKIND: 0, ["COMPONENTKINDVERSION" + (kind - 3)]: kind} : kind != null ? {COMPONENTKIND: kind} : {}), "LOCATION.X": x, "LOCATION.Y": 500, CURRENTPARTID: 1, DISPLAYMODE: 0},
      ...pins.map((n, k) => ({RECORD: 2, OWNERINDEX: at, OWNERPARTID: 1, DESIGNATOR: n, NAME: "P" + n, "LOCATION.X": x + k * 30, "LOCATION.Y": 500, PINLENGTH: 10, ELECTRICAL: 4, PINCONGLOMERATE: 0})),
      {RECORD: 34, OWNERINDEX: at, NAME: "Designator", TEXT: ref, "LOCATION.X": x, "LOCATION.Y": 520});
  };
  [["Logo", 2, "LOGO1", 100, ["1"]], ["Heatsink", 1, "HS1", 200, ["1", "2"]], ["Res", null, "R1", 300, ["1", "2"]], ["NetTie", 4, "NT1", 400, ["1", "2"]], ["Jumper", 6, "W1", 500, ["1", "2"]], ["TestPoint", 5, "TP1", 700, ["1"]]].forEach(a => comp(...a));
  rows.push(
    {RECORD: 18, NAME: "UART", HARNESSTYPE: "UART", "LOCATION.X": 100, "LOCATION.Y": 300, WIDTH: 40, STYLE: 0, IOTYPE: 3},
    {RECORD: 22, "LOCATION.X": 310, "LOCATION.Y": 500},
    {RECORD: 26, LOCATIONCOUNT: 2, X1: 100, Y1: 200, X2: 400, Y2: 200},
    {RECORD: 25, TEXT: "D[0..3]", "LOCATION.X": 150, "LOCATION.Y": 200},
    {RECORD: 37, "LOCATION.X": 200, "LOCATION.Y": 190, "CORNER.X": 210, "CORNER.Y": 200});
  const sym = rows.length;
  rows.push(
    {RECORD: 15, "LOCATION.X": 600, "LOCATION.Y": 300, XSIZE: 80, YSIZE: 60},
    {RECORD: 32, OWNERINDEX: sym, TEXT: "Child"}, {RECORD: 33, OWNERINDEX: sym, TEXT: "Child.SchDoc"},
    {RECORD: 16, OWNERINDEX: sym, NAME: "D[0..3]", SIDE: 0, DISTANCEFROMTOP: 2, IOTYPE: 3},
    {RECORD: 16, OWNERINDEX: sym, NAME: "BUSH", SIDE: 1, DISTANCEFROMTOP: 3, IOTYPE: 0, HARNESSTYPE: "SPI"},
    {RECORD: 215, "LOCATION.X": 0, "LOCATION.Y": 0});
  return altiumRec(rows, "\r\n");
}
{
  const res = WaffleSCH.read("Kinds.SchDoc", null, altiumAscii());
  const doc = res.documents[0], defs = defsOf(res);
  const byRef = ref => doc.items.find(i => i.kind === "part" && i.ref === ref), kind = ref => defs.get(byRef(ref).def).componentKind || "standard";
  assert.deepEqual(["LOGO1", "HS1", "R1", "NT1", "W1", "TP1"].map(kind), ["graphical", "mechanical", "standard", "netTieNoBom", "jumper", "standardNoBom"]);
  assert.equal(defs.get(byRef("NT1").def).symbol.netTie, true, "net tie kinds are net ties");
  assert.equal(S.componentKind(byRef("HS1"), defs.get(byRef("HS1").def)), "mechanical");
  assert.equal(S.componentKind({componentKind:"Net Tie (No BOM)"}), "netTieNoBom");
  assert.equal(S.componentKind({componentKind:2}), "graphical");
  const kinds = doc.items.reduce((m, i) => (m[i.kind] = (m[i.kind] || 0) + 1, m), {});
  assert.deepEqual([kinds.noerc, kinds.bus, kinds.busentry, kinds.sheetsymbol, kinds.harnessconnector], [1, 1, 1, 1, 1]);
  const sym = doc.items.find(i => i.kind === "sheetsymbol");
  assert.deepEqual([sym.name, sym.file, sym.entries.map(e => e.name + ":" + e.side)], ["Child", "Child.SchDoc", ["D[0..3]:left", "BUSH:right"]]);
  assert.equal(sym.entries.find(e => e.name === "BUSH").harnessType, "SPI");
  assert.equal(doc.items.find(i => i.kind === "netlabel" && i.text === "UART")?.harnessType, "UART");
  const notes = res.notes.join(" ");
  assert.match(notes, /Component types kept for ERC and BOM: 1 × graphical, 1 × mechanical, 1 × net tie \(no BOM\), 1 × jumper, 1 × standard \(no BOM\)/);
  // ERC: no pin messages for graphical or mechanical parts; R1 pin 1 has a No ERC marker.
  const p = A.project("Kinds"); p.documents = [doc]; p.library = res.library; A.validate(p);
  const msgs = E.run(p).messages;
  const pins = msgs.filter(m => /^(Unconnected|Floating input) pin/.test(m.text)).map(m => m.text.split(" ")[2]);
  assert.ok(!pins.some(t => /^(LOGO1|HS1)-/.test(t)), pins.join(","));
  assert.ok(pins.includes("R1-2") && !pins.includes("R1-1"), "R1-2 reported, R1-1 has a No ERC marker: " + pins.join(","));
  assert.ok(!msgs.some(m => /LOGO1/.test(m.text)), "graphical parts are not annotated, footprinted or netlisted");
  // BOM: graphical, mechanical and (no BOM) parts are left out.
  const c = WaffleBOM.collect(p, {source:"schematic"}), why = Object.fromEntries(c.excluded.map(e => [e.ref, e.reason]));
  assert.deepEqual(["LOGO1", "HS1", "NT1", "TP1", "R1", "W1"].map(r => why[r] === "Not in BOM"), [true, true, true, true, false, false], JSON.stringify(why));
}

// 7. Eagle: normally closed solder jumpers (package copper joining pads) are net ties on the
//    schematic and the board; open jumpers and ordinary packages are not.
{
  const PKG = `<package name="SMT-JUMPER_2_NC_TRACE">
<smd name="1" x="-0.508" y="0" dx="0.635" dy="1.27" layer="1"/>
<smd name="2" x="0.508" y="0" dx="0.635" dy="1.27" layer="1"/>
<polygon width="0.0127" layer="1"><vertex x="-0.6985" y="0.127"/><vertex x="0.0254" y="0.127"/><vertex x="0.0254" y="-0.127"/><vertex x="-0.6985" y="-0.127"/></polygon>
<polygon width="0.0127" layer="1"><vertex x="-0.0254" y="0.127"/><vertex x="0.6985" y="0.127"/><vertex x="0.6985" y="-0.127"/><vertex x="-0.0254" y="-0.127"/></polygon>
</package>
<package name="SOLDERJUMPER_CLOSEDWIRE">
<smd name="1" x="-0.762" y="0" dx="1.1684" dy="1.6002" layer="1"/>
<smd name="2" x="0.762" y="0" dx="1.1684" dy="1.6002" layer="1"/>
<smd name="WIRE" x="0" y="0" dx="0.635" dy="0.2032" layer="1"/>
</package>
<package name="SMT-JUMPER_2_NO">
<smd name="1" x="-0.508" y="0" dx="0.635" dy="1.27" layer="1"/>
<smd name="2" x="0.508" y="0" dx="0.635" dy="1.27" layer="1"/>
</package>
`;
  const dev = (name, pkg) => `<deviceset name="${name}" prefix="SJ"><gates><gate name="G$1" symbol="R" x="0" y="0"/></gates><devices><device name="" package="${pkg}"><connects><connect gate="G$1" pin="1" pad="1"/><connect gate="G$1" pin="2" pad="2"/></connects><technologies><technology name=""/></technologies></device></devices></deviceset>\n`;
  let sch = fx("demo-eagle.sch").replace("</packages>", PKG + "</packages>").replace("</devicesets>", dev("JUMPER-SMT_2_NC_TRACE", "SMT-JUMPER_2_NC_TRACE") + dev("JUMPER-SMT_2_NO", "SMT-JUMPER_2_NO") + "</devicesets>")
    .replace("<parts>", '<parts>\n<part name="SJ1" library="atrium-test" deviceset="JUMPER-SMT_2_NC_TRACE" device=""/>\n<part name="SJ2" library="atrium-test" deviceset="JUMPER-SMT_2_NO" device=""/>')
    .replace("<instances>", '<instances>\n<instance part="SJ1" gate="G$1" x="80" y="50.8"/>\n<instance part="SJ2" gate="G$1" x="80" y="40.64"/>');
  let brd = fx("demo-eagle.brd").replace("</packages>", PKG + "</packages>")
    .replace("<elements>", '<elements>\n<element name="SJ1" library="atrium-test" package="SMT-JUMPER_2_NC_TRACE" value="" x="50" y="10"/>\n<element name="SJ3" library="atrium-test" package="SOLDERJUMPER_CLOSEDWIRE" value="" x="60" y="10"/>\n<element name="SJ2" library="atrium-test" package="SMT-JUMPER_2_NO" value="" x="70" y="10"/>')
    .replace('<signal name="SIG">', '<signal name="SIG">\n<contactref element="SJ1" pad="1"/><contactref element="SJ3" pad="1"/><contactref element="SJ2" pad="1"/>')
    .replace('<signal name="GND" class="1">', '<signal name="GND" class="1">\n<contactref element="SJ1" pad="2"/><contactref element="SJ3" pad="2"/><contactref element="SJ2" pad="2"/>');
  const [rs, rb] = WaffleImportFormats.readSet([{name: "j.sch", bytes: enc.encode(sch)}, {name: "j.brd", bytes: enc.encode(brd)}]);
  const sdefs = defsOf(rs), bdefs = defsOf(rb);
  const part = (r, ref) => r.documents.flatMap(d => d.items).find(i => i.kind === "part" && i.ref === ref);
  assert.deepEqual(sdefs.get(part(rs, "SJ1").def).symbol.netTieGroups, [["1", "2"]], "NC jumper symbol is a net tie");
  assert.ok(!sdefs.get(part(rs, "SJ2").def).symbol.netTie, "NO jumper is not a tie");
  assert.ok(!sdefs.get(part(rs, "R1").def).symbol.netTie, "ordinary parts are not ties");
  const f1 = bdefs.get(part(rb, "SJ1").def).footprint, f3 = bdefs.get(part(rb, "SJ3").def).footprint;
  assert.deepEqual([f1.netTie, f1.netTieGroups], [true, [["1", "2"]]], "two touching trace halves join the pads");
  assert.deepEqual([f3.netTie, f3.pads.map(q => q.number), f3.shapes.some(s => s.layer === "Top" && s.fill)], [true, ["1", "2"], true], "the bridge pad becomes tie copper");
  assert.ok(!bdefs.get(part(rb, "SJ2").def).footprint.netTie);
  assert.ok(rs.notes.some(n => /Normally closed solder jumpers import as net ties/.test(n)));
  // On the board, the closed jumpers' copper is an allowed short between SIG and GND.
  const board = rb.documents[0], shorts = WaffleConnectivity.inspect(board, bdefs).shorts;
  assert.ok(!shorts.some(s => /SJ[13]/.test(s.fromLabel + s.toLabel)), JSON.stringify(shorts.map(s => s.fromLabel + "~" + s.toLabel)));
}

// 8. KiCad: sheets always use hierarchical net scope now that bus groups expand.
{
  const [r] = WaffleImportFormats.readSet([{name: "root.kicad_sch", bytes: enc.encode(fx("root.kicad_sch").replace(/\(label "([^"]+)"/, '(label "G{A B}"'))}]);
  assert.equal(r.documents[0].netScope, "hierarchical");
  assert.ok(!r.notes.some(n => /bus groups/.test(n)));
}

// 8b. KiCad bus aliases: Waffle has none, so a group that names one (PHY{ULPI}) lists the alias's
//     members, defined on another sheet as KiCad allows, and the members join across the sheets as in
//     KiCad. A brace after ~ is an overbar, part of a name: ~{RST} is no bus.
{
  const res = '(symbol "Device:R" (symbol "R_1_1" (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1")) (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))))';
  const u = k => "c0000000-0000-4000-8000-0000000000" + String(k).padStart(2, "0");
  const part = (ref, k) => `(symbol (lib_id "Device:R") (at 50.8 50.8 0) (unit 1) (uuid ${u(k)}) (property "Reference" "${ref}" (at 0 0 0)) (property "Value" "10k" (at 0 0 0)))`;
  const pins = (pre, k) => `${part("R" + k, k)} (label "${pre}.~{RST}" (at 50.8 46.99 0)) (label "${pre}.D1" (at 50.8 54.61 0))`;
  const root = `(kicad_sch (version 20231120) (uuid ${u(10)}) (lib_symbols ${res}) ${pins("BUS", 1)}
    (sheet (at 101.6 38.1) (size 25.4 25.4) (uuid ${u(11)}) (property "Sheetname" "phy") (property "Sheetfile" "phy.kicad_sch") (pin "PHY{ULPI}" bidirectional (at 101.6 50.8 180)))
    (bus (pts (xy 76.2 50.8) (xy 101.6 50.8))) (label "BUS{ULPI}" (at 76.2 50.8 0)))`;
  const phy = `(kicad_sch (version 20231120) (uuid ${u(12)}) (lib_symbols ${res}) (bus_alias "ULPI" (members "D[0..1]" "~{RST}")) ${pins("PHY", 2)}
    (hierarchical_label "PHY{ULPI}" (shape bidirectional) (at 25.4 50.8 180)))`;
  const read = WaffleImportFormats.readSet([{name: "root.kicad_sch", bytes: enc.encode(root)}, {name: "phy.kicad_sch", bytes: enc.encode(phy)}]);
  const p = A.project("alias"); p.documents = read.flatMap(r => r.documents); p.library = read.flatMap(r => r.library);
  WaffleImportLink.reconcile(p, p.documents); A.validate(p);
  const [top, child] = p.documents, c = H.compile(p, {defs: new Map(p.library.map(d => [d.id, d]))});
  const net = (doc, n) => c.netOf(doc.id, doc.items.find(i => i.kind === "part").id, n);
  assert.equal(child.items.find(i => i.kind === "port").text, "PHY{D[0..1] ~{RST}}", "the alias written out as its members");
  assert.ok(net(top, "1") && net(top, "2") && net(top, "1") !== net(top, "2"));
  assert.deepEqual([net(top, "1"), net(top, "2")], [net(child, "1"), net(child, "2")], "BUS.~{RST} meets PHY.~{RST} and BUS.D1 PHY.D1 through the alias");
  assert.ok(!S.isBus("~{RST}") && !S.isBus("PHY.~{RST}") && !S.isBus("${TITLE}"), "markup braces are no bus group");
  assert.deepEqual(S.busMembers("P{A ~{B}}"), ["P.A", "P.~{B}"]);
}

// 9. Snapshots on real designs (when the importer validation's downloads are present).
const DL = process.env.ATRIUM_TEST_FIXTURES;
const SETS = {
  "kicad-video": "bus_pci.kicad_sch|esvideo.kicad_sch|graphic.kicad_sch|modul.kicad_sch|muxdata.kicad_sch|pal-ntsc.kicad_sch|rams.kicad_sch|video.kicad_pcb|video.kicad_pro|video.kicad_sch",
  "kicad-royalblue": "Connectors.kicad_sch|Debugger.kicad_sch|nPM1300.kicad_sch|nRF54L15.kicad_sch|RoyalBlue54L-Feather.kicad_pcb|RoyalBlue54L-Feather.kicad_pro|RoyalBlue54L-Feather.kicad_sch",
  "eagle-redboard-artemis": "RedBoard-Artemis.brd|RedBoard-Artemis.sch",
  "eagle-pyportal": "Adafruit PyPortal Pynt.brd|Adafruit PyPortal Pynt.sch",
  "eagle-thingplus-c6": "Thing_Plus_ESP32_C6.brd|Thing_Plus_ESP32_C6.sch",
  "altium-cubesat-eps": "buck_boost.SchDoc|EPS.PcbDoc|EPS.SchDoc|ideal_diode.SchDoc|main_connector.SchDoc|MPPT_charger.SchDoc|peripherals.SchDoc|uC.SchDoc",
};
function realSet(name) {
  if (!DL) return null;
  const files = SETS[name].split("|").map(f => path.join(DL, name, f));
  if (!files.every(f => fs.existsSync(f))) return null;
  const p = A.project(name); p.documents = []; p.library = []; p.importNotes = [];
  const alt = files.filter(f => /\.(schdoc|pcbdoc)$/i.test(f)), other = files.filter(f => !alt.includes(f));
  if (other.length) for (const r of WaffleImportFormats.readSet(other.map(f => ({name:path.basename(f), bytes:new Uint8Array(fs.readFileSync(f))})))) {
    p.documents.push(...r.documents); p.library.push(...r.library); p.importNotes.push(...(r.notes || []));
  }
  for (const f of alt) {const r = WaffleAltiumIO.read(path.basename(f), new Uint8Array(fs.readFileSync(f))); p.documents.push(...(r.documents || [])); p.library.push(...(r.library || [])); p.importNotes.push(...(r.notes || []));}
  WaffleImportLink.reconcile(p, p.documents); A.validate(p);
  const defs = new Map(p.library.map(d => [d.id, d])), c = H.compile(p, {defs}), sch = new Map();
  for (const n of c.nets) for (const q of n.pins) sch.set(q.ref + "." + q.pin.number, n.name);
  const board = p.documents.find(d => d.kind === "pcb"), b2s = new Map();
  for (const i of board?.items || []) if (i.kind === "part") for (const [n, net] of Object.entries(i.pinNets || {})) {
    const s = sch.get(i.ref + "." + n); if (!net || !s) continue;
    if (!b2s.has(net)) b2s.set(net, new Set()); b2s.get(net).add(s);
  }
  const ties = p.documents.flatMap(d => d.items.filter(i => i.kind === "part" && (defs.get(i.def)?.symbol?.netTie || defs.get(i.def)?.footprint?.netTie)).map(i => d.kind[0] + ":" + i.ref));
  return {p, defs, board, scope:c.effective, splits:[...b2s.values()].filter(v => v.size > 1).length, ties:ties.sort(),
    shorts:board ? WaffleConnectivity.inspect(board, defs).shorts.length : 0, notes:[...new Set(p.importNotes)]};
}
let real = 0;
{
  const v = realSet("kicad-video");
  if (v) {real++; assert.deepEqual([v.scope, v.splits], ["hierarchical", 0], "video: DQ/DPC bus renaming joins (66 split nets before)");
    assert.equal(E.run(v.p).messages.filter(m => m.check === "busWidth").length, 0, "video: renamed buses agree in width (DQ[0..31] on DPC[0..31], PCA[0..1] on PC_A[0..1])");}
  const r = realSet("kicad-royalblue");
  if (r) {real++; assert.deepEqual([r.scope, r.splits], ["hierarchical", 0], "RoyalBlue: UART{TX RX} on UART_TRG{TX RX} joins (4 split nets before)");}
  const e = realSet("eagle-redboard-artemis");
  if (e) {real++; assert.deepEqual(e.ties, ["p:JP16", "p:JP17", "s:JP16", "s:JP17"]); assert.equal(e.shorts, 2, "only the VDD track over JP17 remains");}
  const pp = realSet("eagle-pyportal");
  if (pp) {real++; assert.deepEqual([pp.ties.length, pp.shorts], [2, 1], "SJ4 (closed wire) is a tie; SJ1 is bridged by a board track");}
  const t = realSet("eagle-thingplus-c6");
  if (t) {real++; assert.equal(t.ties.filter(x => x.startsWith("s:")).length, 8, "every NC jumper on the schematic"); assert.equal(t.shorts, 0);}
  const cs = realSet("altium-cubesat-eps");
  if (cs) {real++; assert.ok(cs.p.documents.some(d => d.items.some(i => i.harnessType === "UART" || i.entries?.some(e => e.harnessType === "UART"))), "cubesat-eps preserves UART harnessType");}
}

// 12. KiCad schematics read as KiCad reads them. Each project below is written by hand in KiCad's form and
// compared by pin groups; with KICAD_CLI set, KiCad's own netlist must give the same groups.
{
  const cp = require("node:child_process"), os = require("node:os");
  const ROOT = "aaaaaaaa-0000-4000-8000-000000000001", S = n => "bbbbbbbb-0000-4000-8000-00000000000" + n;
  let count = 0;
  const uuid = () => "cccccccc-0000-4000-8000-" + String(++count).padStart(12, "0");
  const field = (name, value) => `(property "${name}" "${value}" (at 0 0 0) (effects (font (size 1.27 1.27))))`;
  const pinAt = (number, x, y, angle, type = "passive", name = "~", hide = "") =>
    `(pin ${type} line (at ${x} ${y} ${angle}) (length 1.27) ${hide} (name "${name}" (effects (font (size 1.27 1.27)))) (number "${number}" (effects (font (size 1.27 1.27)))))`;
  const symbol = (id, units, head = "") => `(symbol "${id}" ${head} ${field("Reference", head ? "#PWR" : "R")} ${field("Value", id.split(":")[1])}` +
    units.map((pins, n) => `(symbol "${id.split(":")[1]}_${n + 1}_1" ${pins})`).join("") + ")";
  const libs = [symbol("T:R", [pinAt(1, 0, 3.81, 270) + pinAt(2, 0, -3.81, 90)]),
    symbol("T:DUAL", [pinAt(1, 0, 3.81, 270), pinAt(2, 0, 3.81, 270)]),
    symbol("T:IC", [pinAt(1, 0, 3.81, 270) + pinAt(8, 0, -3.81, 90, "power_in", "VCC", "hide")]),
    symbol("T:VCC", [pinAt(1, 0, 0, 90, "power_in", "VCC", "hide")], "(power)"),
    symbol("T:LOC", [pinAt(1, 0, 0, 90, "power_in", "LOC", "hide")], "(power local)")].join("\n");
  const at = (...path) => ["", ROOT, ...path].join("/");
  // placed: [[path, reference, unit, variants]]
  const part = (lib, x, placed, {flags = "(in_bom yes) (on_board yes) (dnp no)", value = lib, y = 50, extra = ""} = {}) => `(symbol (lib_id "T:${lib}") (at ${x} ${y} 0) (unit 1) ${flags} (uuid "${uuid()}")
    ${field("Reference", placed[0][1])} ${field("Value", value)} ${extra} (instances (project "root" ${placed.map(([p, ref, unit = 1, more = ""]) => `(path "${p}" (reference "${ref}") (unit ${unit}) ${more})`).join(" ")})))`;
  const text = (kind, name, x, y = 46.19, more = "") => `(${kind} "${name}" ${kind === "label" ? "" : "(shape input)"} (at ${x} ${y} 0) (effects (font (size 1.27 1.27))) (uuid "${uuid()}") ${more})`;
  const line = (kind, ...points) => `(${kind} (pts ${points.map(p => `(xy ${p.join(" ")})`).join(" ")}) (stroke (width 0) (type default)) (uuid "${uuid()}"))`;
  const child = (n, file, pins = [], flags = "", name = "S" + n) => `(sheet (at ${60 + 40 * n} 50) (size 20 20) ${flags} (stroke (width 0) (type solid)) (fill (color 0 0 0 0)) (uuid "${S(n)}")
    ${field("Sheetname", name)} ${field("Sheetfile", file)} ${pins.map((p, k) => `(pin "${p}" input (at ${60 + 40 * n} ${55 + 5 * k} 180) (uuid "${uuid()}") (effects (font (size 1.27 1.27))))`).join(" ")})`;
  const file = (items, {id = uuid(), version = 20250114, extra = ""} = {}) => `(kicad_sch (version ${version}) (generator "eeschema") (uuid "${id}") (paper "A4") (lib_symbols ${libs}) ${items.join("\n")} ${extra})`;
  const top = (items, o) => file(items, {id: ROOT, ...o});

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-kicad-sch-"));
  const read = files => {
    const results = WaffleImportFormats.readSet((Array.isArray(files) ? files : Object.entries(files)).map(([name, content]) => ({name: path.basename(name), path: name, bytes: enc.encode(content)})));
    const project = A.project("kicad"); project.documents = results.flatMap(r => r.documents); project.library = results.flatMap(r => r.library);
    WaffleImportLink.reconcile(project, project.documents);
    WaffleImportLink.applyVariants(project, results.find(r => r.variants));
    return {project, notes: results.flatMap(r => r.notes).join("\n"), parts: project.documents.flatMap(d => d.items.filter(i => i.kind === "part"))};
  };
  const groups = nets => nets.map(n => n.filter(p => !p.startsWith("#")).sort().join(" ")).filter(n => n.includes(" ")).sort();
  function same(name, files, expected) {
    const result = read(files), defs = defsOf(result.project);
    const nets = H.compile(result.project, {defs, scope: result.project.documents[0].netScope}).nets.map(n => n.pins.map(p => p.ref + "." + p.pin.number));
    assert.deepEqual(groups(nets), expected.slice().sort(), name);
    if (process.env.KICAD_CLI) {
      const folder = path.join(temp, name.replace(/\W+/g, "-")), out = path.join(folder, "out.net");
      for (const [n, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(folder, n)), {recursive: true}); fs.writeFileSync(path.join(folder, n), content); }
      fs.writeFileSync(path.join(folder, "root.kicad_pro"), "{}");
      const run = cp.spawnSync(process.env.KICAD_CLI, ["sch", "export", "netlist", "-o", out, path.join(folder, "root.kicad_sch")], {encoding: "utf8"});
      assert.equal(run.status, 0, run.stderr);
      const {one, all, val} = WaffleSexpr, listed = all(one(WaffleSexpr.parse(fs.readFileSync(out, "utf8")), "nets"), "net").map(n => all(n, "node").map(v => val(v, "ref") + "." + val(v, "pin")));
      assert.deepEqual(groups(listed), expected.slice().sort(), name + " in KiCad");
    }
    return result;
  }
  try {
    const two = (a, b, ...more) => ({"root.kicad_sch": top([child(1, "a.kicad_sch"), child(2, "b.kicad_sch"), ...more]), "a.kicad_sch": file(a), "b.kicad_sch": file(b)});
    const R = (ref, x, ...path) => part("R", x, [[at(...path), ref]]);
    same("a global label joins its name on every sheet, and a power symbol of that name", two([R("R1", 50, S(1)), text("global_label", "VCC", 50)],
      [R("R2", 50, S(2)), part("VCC", 50, [[at(S(2)), "#PWR01"]], {y: 46.19})], R("R3", 20), text("global_label", "VCC", 20)), ["R1.1 R2.1 R3.1"]);
    same("a local power symbol stays on its sheet", {"root.kicad_sch": top([child(1, "a.kicad_sch"), child(2, "b.kicad_sch")], {version: 20260306}),
      ...Object.fromEntries([1, 2].map(n => [" ab"[n] + ".kicad_sch", file([R("R" + n, 50, S(n)), R("R" + (n + 2), 80, S(n)), text("label", "LOC", 80),
        part("LOC", 50, [[at(S(n)), "#PWR0" + n]], {y: 46.19})], {version: 20260306})]))}, ["R1.1 R3.1", "R2.1 R4.1"]);
    same("a hidden power pin joins its net on every sheet, also when it is wired", two([part("IC", 50, [[at(S(1)), "R1"]])],
      [part("IC", 50, [[at(S(2)), "R2"]]), R("R3", 80, S(2)), line("wire", [50, 53.81], [80, 53.81])]), ["R1.8 R2.8 R3.2"]);
    for (const [version, net] of [[20211123, "R1.1 R2.1"], [20250114, "R1.1 R3.1"]]) same("format " + version + " names a power symbol's net", {"root.kicad_sch": top([R("R1", 50),
      part("VCC", 50, [[at(), "#PWR01"]], {value: "OTHER", y: 46.19}), R("R2", 80), text("global_label", "VCC", 80), R("R3", 110), text("global_label", "OTHER", 110)], {version})}, [net]);
    const bus = (range, from) => [0, 1].flatMap(n => [R("R" + (from + n), 50 + 20 * n, S(1)), text("label", range[n], 50 + 20 * n)]);
    same("vector buses pair their members by position from the low end", {"root.kicad_sch": top([child(1, "a.kicad_sch", ["Q[4..5]"]), line("bus", [100, 55], [40, 55]), text("label", "D[1..0]", 60, 55),
      R("R1", 20), text("label", "D0", 20), R("R2", 40), text("label", "D1", 40)]), "a.kicad_sch": file([...bus(["Q4", "Q5"], 3), text("hierarchical_label", "Q[4..5]", 150, 100), line("bus", [150, 100], [170, 100])])}, ["R1.1 R3.1", "R2.1 R4.1"]);
    // A sheet pin's bus is its own: pins of one name on two buses, on two buses without a label, beside a wire of
    // the pin's member name, and on a wider bus. A pin alone on its bus joins the wires named as its members.
    const ram = {"ram.kicad_sch": file([0, 1].flatMap(n => [part("R", 50 + 20 * n, [1, 2].map(s => [at(S(s)), `R${s}${n}`])), text("label", "D" + n, 50 + 20 * n)]).concat(text("hierarchical_label", "D[0..1]", 150, 100), line("bus", [150, 100], [170, 100])))};
    const rams = (labels, ...more) => ({"root.kicad_sch": top([child(1, "ram.kicad_sch", ["D[0..1]"]), child(2, "ram.kicad_sch", ["D[0..1]"]), line("bus", [100, 55], [90, 55]), line("bus", [140, 55], [130, 55]),
      ...labels.flatMap((l, n) => l ? [text("label", l, 90 + 40 * n, 55)] : []), ...more.flatMap((l, n) => [R("R" + (n + 1), 20 + 10 * n), text("label", l, 20 + 10 * n)])]), ...ram});
    same("two sheet pins of one name on two buses", rams(["DQ[0..1]", "DQ[2..3]"], "DQ0", "DQ1", "DQ2", "DQ3"), ["R1.1 R10.1", "R11.1 R2.1", "R20.1 R3.1", "R21.1 R4.1"]);
    same("two sheet pins on buses without a label", rams([]), []);
    same("a wire named as a sheet pin's member is not on the pin's bus", rams(["A[0..1]", "B[0..1]"], "A0", "D0", "B1"), ["R1.1 R10.1", "R21.1 R3.1"]);
    same("a wire named as the member of a sheet pin that names its bus", rams(["A[0..1]"], "A0", "D0"), ["R1.1 R10.1", "R2.1 R20.1"]);
    same("buses join by the one that names them", {"root.kicad_sch": top([line("bus", [20, 80], [60, 80]), text("label", "A[0..1]", 20, 80), text("label", "B[0..3]", 40, 80), text("label", "C[4..7]", 60, 80),
      ...["A0", "B0", "B3", "C7"].flatMap((l, n) => [R("R" + (n + 1), 20 + 10 * n), text("label", l, 20 + 10 * n)])])}, ["R1.1 R2.1"]);
    // A sheet pin's vector counts through the members of a group; a pin's bus does not meet a label with one member's name.
    const through = (pin, group, above, below) => ({"root.kicad_sch": top([child(1, "a.kicad_sch", [pin]), line("bus", [100, 55], [60, 55]), text("label", group, 70, 55), ...above.flatMap((l, n) => [R("R" + (n + 1), 20 + 10 * n), text("label", l, 20 + 10 * n)])]),
      "a.kicad_sch": file([...below.flatMap((l, n) => [R("R1" + n, 50 + 20 * n, S(1)), text("label", l, 50 + 20 * n)]), text("hierarchical_label", pin, 150, 100), line("bus", [150, 100], [170, 100])])});
    same("a sheet pin's vector on a group", through("C[4..6]", "K{NB NA X}", ["K.NA", "K.NB", "K.X"], ["C4", "C5", "C6"]), ["R1.1 R11.1", "R10.1 R2.1", "R12.1 R3.1"]);
    same("a sheet pin's vector on a group with a vector", through("C[0..2]", "K{B[0..1] X}", ["K.B0", "K.B1", "K.X"], ["C0", "C1", "C2"]), ["R1.1 R10.1", "R11.1 R2.1", "R12.1 R3.1"]);
    for (const [pin, member] of [["{NA NB}", "NB"], ["N[0..1]", "N1"]]) same("a sheet pin " + pin + " over the label " + member, {"root.kicad_sch": top([child(1, "a.kicad_sch", [pin]), R("R1", 20), text("label", member, 20)]),
      "a.kicad_sch": file([R("R2", 50, S(1)), text("hierarchical_label", member, 50)])}, []);

    // Global names that meet through a sheet pin stay two nets, and the one higher in the hierarchy holds.
    const supply = (above, below) => ({"root.kicad_sch": top([child(1, "a.kicad_sch", ["VIN"]), text(...above, 100, 55), R("R1", 20), text(...above, 20), R("R2", 40), text(...below, 40)]),
      "a.kicad_sch": file([R("R3", 50, S(1)), text("hierarchical_label", "VIN", 50), text(...below, 50), R("R4", 80, S(1)), text(...below, 80)])});
    for (const names of [["VDD", "+3V3"], ["+3V3", "VDD"]]) {
      const {project} = same("global names meet through a sheet pin " + names[0], supply(...names.map(n => ["global_label", n])), ["R1.1 R3.1 R4.1"]);
      assert.deepEqual(H.compile(project, {scope: "hierarchical"}).nets.filter(n => n.names.length).map(n => n.name).sort(), names.slice().sort());
    }
    same("a global name gives way when its net has a hierarchical label that no sheet pin meets", {"root.kicad_sch": top([child(1, "a.kicad_sch"), R("R1", 20), text("global_label", "VDD", 20), R("R2", 40), text("global_label", "+3V3", 40)]),
      "a.kicad_sch": file([child(2, "b.kicad_sch", ["P"]), text("label", "VDD", 140, 55), R("R3", 50, S(1)), text("hierarchical_label", "VDD", 50), R("R4", 80, S(1)), text("global_label", "VDD", 80)]),
      "b.kicad_sch": file([R("R5", 50, S(1), S(2)), text("hierarchical_label", "P", 50), text("global_label", "+3V3", 50)])}, ["R2.1 R3.1 R4.1 R5.1"]);
    same("two global names on one wire are one net", {"root.kicad_sch": top([R("R1", 20), text("global_label", "VDD", 20), text("global_label", "+3V3", 20), R("R2", 40), text("global_label", "VDD", 40), R("R3", 60), text("global_label", "+3V3", 60)])}, ["R1.1 R2.1 R3.1"]);
    same("a sheet pin without a label joins the wires whose second name is the pin's", {"root.kicad_sch": top([child(1, "a.kicad_sch", ["EN"]), R("R1", 20), text("label", "EN", 20), text("global_label", "PWR_EN", 20)]),
      "a.kicad_sch": file([R("R2", 50, S(1)), text("hierarchical_label", "EN", 50)])}, ["R1.1 R2.1"]);
    same("a local label names a net before a hierarchical one, also when it comes later in the alphabet", {"root.kicad_sch": top([child(1, "a.kicad_sch")]),
      "a.kicad_sch": file([child(2, "b.kicad_sch", ["EN"]), R("R1", 20, S(1)), text("label", "RUN", 20), text("hierarchical_label", "EN", 20)]),
      "b.kicad_sch": file([R("R2", 50, S(1), S(2)), text("hierarchical_label", "EN", 50)])}, ["R1.1 R2.1"]);

    // A sheet added to a KiCad project joins its nets by the same rules.
    {
      const {project, parts} = read({"root.kicad_sch": top([R("R1", 50), text("global_label", "EN", 50)])}), sheet = A.projectSheet(project, "New");
      project.documents.push(sheet);
      sheet.items.push({...A.clone(parts[0]), id: "r2", link: "r2", ref: "R2", x: 50, y: 50}, {id: "g", kind: "offsheet", x: 50, y: 46.19, text: "EN"});
      assert.deepEqual(groups(H.compile(project).nets.map(n => n.pins.map(p => p.ref + "." + p.pin.number))), ["R1.1 R2.1"]);
      assert.equal("netNaming" in A.projectSheet(A.project("Own"), "New"), false);
    }

    // Repeated sheets inside repeated sheets, the unit of each placement, and a copy where units differ.
    const nested = same("every placement of a nested sheet keeps its references", {"root.kicad_sch": top([child(1, "m.kicad_sch"), child(2, "m.kicad_sch")]),
      "m.kicad_sch": file([child(3, "l.kicad_sch"), child(4, "l.kicad_sch")]),
      "l.kicad_sch": file([1, 2].map(n => part("R", 50, [[1, 3], [1, 4], [2, 3], [2, 4]].map(([m, l]) => [at(S(m), S(l)), "R" + n + m + l]))))}, ["13", "14", "23", "24"].map(n => `R1${n}.1 R2${n}.1`).concat(["13", "14", "23", "24"].map(n => `R1${n}.2 R2${n}.2`)));
    assert.deepEqual(Object.keys(nested.parts[0].instanceRefs).sort(), H.instances(nested.project).instances.filter(i => i.doc.name === "l").map(i => i.id).sort());
    const units = same("each placement keeps its own unit", {"root.kicad_sch": top([child(1, "a.kicad_sch"), child(2, "a.kicad_sch")]),
      "a.kicad_sch": file([part("DUAL", 50, [[at(S(1)), "U1", 1], [at(S(2)), "U1", 2]]), part("R", 80, [[at(S(1)), "R1"], [at(S(2)), "R2"]]), line("wire", [50, 46.19], [80, 46.19])])}, ["R1.1 U1.1", "R2.1 U1.2"]);
    assert.deepEqual(units.parts.filter(p => p.ref === "U1").map(p => p.unit), [1, 2]);
    assert.equal(new Set(units.parts.filter(p => p.ref === "U1").map(p => p.link)).size, 1, "both units belong to one footprint");
    assert.match(units.notes, /different units or exclusions.*a, a \(S2\)/);

    // Sheet files resolve from the folder of the sheet that names them.
    const sub = (n, name) => file([R("R" + n, 50, S(n)), R("R" + (n + 2), 80, S(n)), text("label", name, 50), text("label", name, 80)]);
    const folders = {"root.kicad_sch": top([child(1, "psu/io.kicad_sch"), child(2, "mcu/io.kicad_sch")]), "psu/io.kicad_sch": sub(1, "P"), "mcu/io.kicad_sch": sub(2, "M")};
    const refsBelow = ({project}) => project.documents[0].items.filter(i => i.kind === "sheetsymbol").map(s => project.documents.find(d => d.id === s.sheet)?.items.find(i => i.kind === "part").ref);
    assert.deepEqual(refsBelow(same("two files of one name in two folders", folders, ["R1.1 R3.1", "R2.1 R4.1"])), ["R1", "R2"]);
    const {"mcu/io.kicad_sch": missing, ...rest} = folders;
    assert.deepEqual(refsBelow(read(rest)), ["R1", undefined], "a missing file does not borrow its namesake");
    assert.deepEqual(refsBelow(read({"root.kicad_sch": folders["root.kicad_sch"], "old/io.kicad_sch": missing})), [undefined, undefined], "a file of that name in another folder is not the sheet");
    assert.deepEqual(refsBelow(read([["root.kicad_sch", top([child(1, "psu/io.kicad_sch")])], ["io.kicad_sch", folders["psu/io.kicad_sch"]]])), ["R1"], "without folders the name tells");
    const flat = read(Object.entries(folders).map(([n, t]) => [path.basename(n), t]));
    assert.deepEqual(refsBelow(flat), [undefined, undefined]); assert.match(flat.notes, /S1 is not linked: several selected files are named io\.kicad_sch/);

    // Contacts KiCad leaves open, and those it joins.
    const open = read({"root.kicad_sch": top([line("wire", [40, 46.19], [90, 46.19]), R("R1", 50), R("R2", 60), `(junction (at 60 46.19) (diameter 0) (color 0 0 0 0) (uuid "${uuid()}"))`, R("R3", 90)])}).notes;
    assert.match(open, /has no junction there.*Check: R1 pin 1 at 50, 46\.19 mm$/m);

    // Exclusions of a part and of a sheet, a label's net class, alternate pin functions and design variants.
    const kept = read({"root.kicad_sch": top([child(1, "a.kicad_sch", [], "(in_bom no) (on_board no) (dnp yes)"), part("R", 50, [[at(), "R1"]], {flags: "(exclude_from_sim yes) (in_bom no) (on_board yes) (dnp no)", extra: `(pin "2" (uuid "${uuid()}") (alternate "TX"))`}),
      text("label", "N", 50, 46.19, field("Net Class", "HV")), part("R", 80, [[at(), "R2", 1, '(variant (name "Lite") (dnp yes))']]),
      part("R", 90, [[at(), "R3", 1, '(variant (name "Lite") (in_bom no) (field (name "Value") (value "5k")) (field (name "MPN") (value "X")))']])]), "a.kicad_sch": file([R("R4", 50, S(1))])});
    const byRef = new Map(kept.parts.map(p => [p.ref, p]));
    assert.deepEqual(["R1", "R2", "R4"].map(r => [byRef.get(r).dnp, byRef.get(r).excludeFromBOM]), [[undefined, true], [undefined, undefined], [true, true]]);
    assert.equal(kept.project.documents[0].items.find(i => i.kind === "netlabel").netClass, "HV");
    assert.match(kept.notes, /out of the board.*: R4\./); assert.match(kept.notes, /exclude from simulation.*: R1\./); assert.match(kept.notes, /R1 pin 2 \(TX\)/); assert.match(kept.notes, /not kept: Lite R3\./);
    assert.deepEqual(kept.project.variants.map(v => [v.name, v.parts]), [["Lite", {[byRef.get("R2").link]: {fitted: false}, [byRef.get("R3").link]: {alternate: {value: "5k", params: {MPN: "X"}}}}]]);
    // A variant leaves a part out when the part or a sheet above it says so for itself.
    const lite = flag => `(variant (name "Lite") (dnp ${flag}))`, sheets = [["no", "yes"], ["yes", "no"], ["no", ""]];
    const levels = read({"root.kicad_sch": top(sheets.map(([dnp, flag], n) => child(n + 1, n + ".kicad_sch", [], `(dnp ${dnp})`).replace(/\)$/, `(instances (project "root" (path "/${ROOT}" (page "2") ${flag && lite(flag)}))))`)), {version: 20260306}),
      ...Object.fromEntries(sheets.map((_, n) => [n + ".kicad_sch", file(["", "yes", "no"].map((flag, k) => part("R", 50 + 20 * k, [[at(S(n + 1)), `R${n}${k}`, 1, flag && lite(flag)]])), {version: 20260306})]))});
    assert.deepEqual(levels.parts.filter(p => levels.project.variants[0].parts[p.link]?.fitted ?? !p.dnp).map(p => p.ref), ["R10", "R12", "R20", "R22"]);

    // KiCad's order of names: global label, power, then the label nearest the root, then alphabetical.
    const named = (...labels) => H.compile(read({"root.kicad_sch": top([R("R1", 50), ...labels])}).project, {scope: "hierarchical"}).nets.find(n => n.names.length).name;
    assert.equal(named(text("global_label", "ZG", 50), part("VCC", 50, [[at(), "#PWR01"]], {y: 46.19}), text("label", "A", 50)), "ZG");
    assert.equal(named(part("VCC", 50, [[at(), "#PWR01"]], {y: 46.19}), text("label", "A", 50)), "VCC");
    assert.equal(named(text("label", "B", 50), text("label", "A", 50)), "A");
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
  console.log("PASS KiCad schematics: net scopes, buses, placements, units, folders, open contacts, exclusions, variants and names");
}
console.log("sch-bus-import: all checks passed" + (real ? " (" + real + " real designs)" : " (real designs not present; synthetic checks only)"));
