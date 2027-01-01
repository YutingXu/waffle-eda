"use strict";
// The Altium schematic census rules (tests/e2e/census-altium-sch.cjs) can fail. Each case runs the
// census on a vendored SchDoc with one model value, one source field or one Import Report reference
// changed, and expects the row that accounts for it to turn from passing to lost.
//
// It also proves that an approximated Import Report entry excuses only the fields its reason names
// (an unrelated note on a component must not excuse a rotation or mirror change), that an empty
// part-swap group ("¦&¦") is no information while a missing or mismatched real one is a loss, and
// that a FileHeader frame cut short by the end of its stream fails the census instead of ending the
// read without a word.
//
// Fixture: tests/fixtures/altium/pidp11-io-expander (PiDP-11 I/O Expander, BSD-2-Clause).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../..");
require("../e2e/modules.cjs").load(root);
const C = require("../e2e/census-altium-sch.cjs");
const {cachedCorpusFixtures} = require("../e2e/census.cjs");
const {references} = require("../e2e/census-report.cjs");

function load(id) {
  const fixture = C.FIXTURES.find(f => f.id === id);
  const files = fixture.files.map(f => ({name:path.basename(f), bytes:new Uint8Array(fs.readFileSync(path.join(root, f)))}));
  return {files, entries:C.census(files), imported:WaffleTranslators.import(files, {name:id, source_rules:"use"})};
}
const pidp = load("altium-sch-pidp11");
const clone = v => JSON.parse(JSON.stringify(v));
const items = m => m.documents.filter(d => d.kind === "schematic").flatMap(d => d.items);
const parts = m => items(m).filter(i => i.kind === "part");
const defOf = (m, it) => m.library.find(d => d.id === it.def);
const rowOf = (rows, id) => rows.find(r => r.id === id) || assert.fail("no census row " + id);

// Run the census with the model, the report and the source entries changed by edit(model, imported, entries).
function census(board, edit) {
  const imported = clone(board.imported);
  const entries = board.entries.map(e => ({...e, fields:{...e.fields}, extra:{...e.extra, utf8Decoded:{...e.extra.utf8Decoded}}}));
  if (edit) edit(imported.model, imported, entries);
  return C.account(entries, imported, board.files);
}
function rejects(board, id, edit) {
  assert.ok(rowOf(census(board), id).pass, id + " passes before the change");
  const r = rowOf(census(board, edit), id);
  assert.ok(!r.pass && r.metric.lost > 0, id + " should fail (lost) after the change: " + JSON.stringify(r.metric) + " " + edit);
}
// Mark one record's Import Report reference approximated with the given reason.
function approximate(imported, object, reason) {
  let hit = false;
  for (const row of imported.report?.kinds || []) {
    if (!row.references) continue;
    const refs = references(row);
    let touched = false;
    for (const r of refs) if (r.object === object) { r.status = "approximated"; r.reason = reason; touched = hit = true; }
    if (touched) row.references = refs.map(({file, object, ...rest}) => ({...rest, source:{file, object}}));
  }
  assert.ok(hit, "a report reference names " + object);
}

// ---------------------------------------------------------------- 1. accounted for
const base = census(pidp), failing = base.filter(r => r.gating && !r.pass);
assert.deepEqual(failing.map(r => r.id + " " + (r.detail || [])[0]), [], "every Altium schematic census row is accounted for");
assert.equal(rowOf(base, "Component (RECORD=1).ISMIRRORED").metric.held, 7, "the seven mirrored components hold their mirror");
assert.equal(rowOf(base, "Pin (RECORD=2).SWAPIDPART").metric.outside, 61, "an empty part-swap group is no information");
assert.equal(rowOf(base, "Implementation (RECORD=45)").metric.held, 23, "every current footprint implementation is located on its component definition");
assert.equal(rowOf(base, "Implementation (RECORD=45).MODELNAME").metric.held, 23, "every footprint name is checked on its component definition");

// ---------------------------------------------------------------- 2. each rule rejects a changed value
const mirrored = m => parts(m).filter(i => i.mirror);
const CASES = [
  ["Component (RECORD=1).ORIENTATION", m => { for (const i of parts(m)) i.angle = ((i.angle || 0) + 90) % 360; }],
  ["Component (RECORD=1).ISMIRRORED", m => { for (const i of mirrored(m)) delete i.mirror; }],
  // ORIENTATION=0 and ISMIRRORED=F are not written; the always-present LOCATION.X checks that frame.
  ["Component (RECORD=1).LOCATION.X", m => { for (const i of parts(m)) if (!i.mirror) i.mirror = true; }],
  ["Component (RECORD=1).LOCATION.X", m => { for (const i of parts(m)) if (!i.angle) i.angle = 270; }],
  ["Component (RECORD=1).LIBREFERENCE", m => { for (const d of m.library) d.name = "Other"; }],
  ["Component (RECORD=1).COMPONENTDESCRIPTION", m => { for (const d of m.library) d.description = "changed"; }],
  ["Pin (RECORD=2).NAME", m => { for (const d of m.library) for (const p of d.symbol?.pins || []) if (p.name) p.name += "X"; }],
  ["Pin (RECORD=2).ELECTRICAL", m => { for (const d of m.library) for (const p of d.symbol?.pins || []) p.electrical = ((p.electrical ?? 4) + 1) % 8; }],
  ["Pin (RECORD=2).PINCONGLOMERATE", m => { for (const d of m.library) for (const p of d.symbol?.pins || []) p.hidden = !p.hidden; }],
  ["Pin (RECORD=2).DESIGNATOR", m => { for (const d of m.library) for (const p of d.symbol?.pins || []) p.number = "N" + p.number; }],
  // A mirrored part whose pins the model draws unmirrored puts them elsewhere: the pins are not found.
  ["Pin (RECORD=2)", m => { const i = mirrored(m)[0], d = defOf(m, i); for (const p of d.symbol.pins) p.x = -p.x; }],
  ["Designator (RECORD=34).TEXT", m => { for (const i of parts(m)) i.ref += "X"; }],
  ["Parameter (RECORD=41).TEXT", m => { for (const i of parts(m)) i.value = "CHANGED"; for (const d of m.library) for (const k of Object.keys(d.parameters || {})) d.parameters[k] += "X"; }],
  ["Wire (RECORD=27).X<n>", m => { items(m).find(i => i.kind === "wire").points[0][0] += 1.27; }],
  ["PowerPort (RECORD=17).STYLE", m => { for (const i of items(m)) if (i.schPaint?.type === "power") i.schPaint.style += 1; }],
  ["PowerPort (RECORD=17).ORIENTATION", m => { for (const i of items(m)) if (i.schPaint?.type === "power") i.schPaint.direction = (i.schPaint.direction + 1) % 4; }],
  ["Junction (RECORD=29).LOCATION.X", m => { for (const i of items(m)) if (i.kind === "junction") i.x += 1; }],
  ["Implementation (RECORD=45)", m => { for (const d of m.library) if (d.footprintName) d.footprintName = "WRONG"; }],
  // A real part-swap group missing from the model pin is caught as lost.
  ["Pin (RECORD=2).SWAPIDPART", (m, imp, entries) => { const e = entries.find(x => x.fields.SWAPIDPART != null); e.extra.utf8Decoded.SWAPIDPART = "G1¦&¦2"; }],
];
for (const [id, edit] of CASES) rejects(pidp, id, edit);

// ---------------------------------------------------------------- 3. an unrelated approximation excuses nothing
// A component whose own report entry says "Rounded rectangles use square corners." keeps its
// orientation and mirror rows honest: turning or unmirroring it is lost, not reported. And an
// unlocated object whose report entry is approximated with a non-matching reason is also lost.
{
  const comp = pidp.entries.find(e => e.extra.recordNo === 1 && e.fields.ISMIRRORED === "T");
  const object = comp.extra.section + "#" + comp.extra.index;
  const find = (m, edit) => {
    const placed = parts(m).find(i => i.mirror && Math.abs(i.x - Number(comp.fields["LOCATION.X"]) * 0.254) < 1e-3 && Math.abs(i.y + Number(comp.fields["LOCATION.Y"]) * 0.254) < 1e-3);
    assert.ok(placed, "the mirrored component is in the model");
    edit(placed);
  };
  for (const [id, edit] of [["Component (RECORD=1).ISMIRRORED", i => { delete i.mirror; }], ["Component (RECORD=1).LOCATION.X", i => { i.angle = 90; }]]) {
    const r = rowOf(census(pidp, (m, imp) => { approximate(imp, object, "Rounded rectangles use square corners."); find(m, edit); }), id);
    assert.ok(!r.pass && r.metric.lost === 1 && r.metric.reported === 0, id + " is not excused by an unrelated approximation: " + JSON.stringify(r.metric));
  }
  // Removing a component from the model is lost even when its report entry is approximated.
  {
    const r = rowOf(census(pidp, (m, imp) => {
      approximate(imp, object, "Rounded rectangles use square corners.");
      for (const d of m.documents) if (d.kind === "schematic") d.items = d.items.filter(i => !(i.kind === "part" && i.mirror && Math.abs(i.x - Number(comp.fields["LOCATION.X"]) * 0.254) < 1e-3 && Math.abs(i.y + Number(comp.fields["LOCATION.Y"]) * 0.254) < 1e-3));
    }), "Component (RECORD=1)");
    assert.ok(!r.pass && r.metric.lost === 1 && r.metric.reported === 0, "an unlocated component is not excused by an approximated report entry: " + JSON.stringify(r.metric));
  }
  // A sheet-level parameter is excused only when its approximated reason matches the template-text rule.
  {
    const sheetParam = pidp.entries.find(e => e.extra.recordNo === 41 && !e.extra.template && e.extra.ownerRecord == null);
    assert.ok(sheetParam, "fixture has a sheet-level parameter");
    const spObj = sheetParam.extra.section + "#" + sheetParam.extra.index;
    const r = rowOf(census(pidp, (m, imp) => { approximate(imp, spObj, "Rounded rectangles use square corners."); }), "Parameter (RECORD=41)");
    assert.ok(!r.pass && r.metric.lost === 1, "a sheet parameter with a non-matching approximation reason is lost: " + JSON.stringify(r.metric));
  }
  // A component-owned parameter is never excused by the sheet-parameter reason when unlocated.
  {
    const compParam = pidp.entries.find(e => e.extra.recordNo === 41 && e.extra.owner === comp.extra.index);
    assert.ok(compParam, "fixture has a component-owned parameter");
    const cpObj = compParam.extra.section + "#" + compParam.extra.index;
    const r = rowOf(census(pidp, (m, imp) => {
      approximate(imp, cpObj, "Sheet parameter used for resolving template text.");
      for (const d of m.documents) if (d.kind === "schematic") d.items = d.items.filter(i => !(i.kind === "part" && i.mirror && Math.abs(i.x - Number(comp.fields["LOCATION.X"]) * 0.254) < 1e-3 && Math.abs(i.y + Number(comp.fields["LOCATION.Y"]) * 0.254) < 1e-3));
    }), "Parameter (RECORD=41)");
    assert.ok(!r.pass && r.metric.lost >= 1, "an unlocated component parameter is not excused by the sheet-parameter reason: " + JSON.stringify(r.metric));
  }
  // A port whose real report entry says "Port represented by a net label." must still fail if deleted.
  {
    const frames = load("altium-sch-frames");
    assert.ok(rowOf(census(frames), "Port (RECORD=18)").pass, "frames ports pass before deletion");
    const r = rowOf(census(frames, m => {
      for (const d of m.documents) if (d.kind === "schematic") d.items = d.items.filter(i => !(i.kind === "netlabel" && i.schPaint?.type === "port"));
    }), "Port (RECORD=18)");
    assert.ok(!r.pass && r.metric.lost > 0 && r.metric.reported === 0, "a deleted port is not excused by its approximated report entry: " + JSON.stringify(r.metric));
  }
  // A dropped record still explains its fields.
  const r = rowOf(census(pidp, (m, imp) => {
    approximate(imp, object, "Rounded rectangles use square corners.");
    for (const k of imp.report.kinds) if (k.references) {
      const refs = references(k);
      for (const x of refs) if (x.object === object) x.status = "dropped";
      k.references = refs.map(({file, object, ...rest}) => ({...rest, source:{file, object}}));
    }
    find(m, i => { delete i.mirror; });
  }), "Component (RECORD=1).ISMIRRORED");
  assert.ok(r.pass && r.metric.reported === 1, "a dropped record reports its fields: " + JSON.stringify(r.metric));
}

// ---------------------------------------------------------------- 4. a truncated frame fails the census
{
  const file = WaffleSourceFile.open(pidp.files[0].bytes), fh = file.read("FileHeader");
  const cut = fh.slice(0, fh.length - 7);  // the last record loses its end
  const files = [{name:pidp.files[0].name, bytes:new Uint8Array(file.write(new Map([["fileheader", cut]])))}];
  const entries = C.census(files), truncated = entries.filter(e => e.kind === "Truncated frame");
  assert.equal(truncated.length, 1, "the cut frame is a census entry");
  const r = rowOf(C.account(entries, pidp.imported, files), "Truncated frame");
  assert.ok(!r.pass && r.metric.lost === 1, "a truncated frame fails: " + JSON.stringify(r.metric));
}

// ---------------------------------------------------------------- 5. --tier full selects corpus SchDocs and .kicad_sch files
{
  assert.deepEqual(cachedCorpusFixtures("altium-sch", {tier:"fast", cacheDir:"/tmp/waffle-test-cache"}), [], "fast tier skips corpus SchDocs");
  const altiumSch = cachedCorpusFixtures("altium-sch", {tier:"full", cacheDir:"/tmp/waffle-test-cache"}).filter(f => !/-libraries$/.test(f.id));
  assert.deepEqual(altiumSch.map(f => f.id), ["pidp11-io-expander", "snes-tap", "midas-communication", "cm4-5-shim", "esp32c3-haptic", "garganturam"],
    "full tier selects every Altium corpus project with SchDocs");
  for (const format of ["altium", "altium-sch"]) {
    const libraries = cachedCorpusFixtures(format, {tier:"full", cacheDir:"/tmp/waffle-test-cache"}).filter(f => /-libraries$/.test(f.id));
    assert.deepEqual(libraries.map(f => f.id), ["snes-tap-libraries", "midas-communication-libraries", "esp32c3-haptic-libraries"], format + " selects every Altium corpus project with libraries");
    assert.ok(libraries.every(f => f.absFiles.every(p => /\.(sch|pcb)lib$/i.test(p))), "libraries are imported without the design");
  }
  for (const f of altiumSch) {
    assert.equal(f.translator, "altium", f.id + " uses altium translator");
    assert.ok(f.absFiles.length > 0 && f.absFiles.every(p => /\.schdoc$/i.test(p)), f.id + " passes only .SchDoc files");
  }
  assert.equal(altiumSch.find(f => f.id === "garganturam").absFiles.length, 11, "garganturam includes all 11 SchDoc sheets");

  const kicadSch = cachedCorpusFixtures("kicad-sch", {tier:"full", cacheDir:"/tmp/waffle-test-cache"});
  assert.deepEqual(kicadSch.map(f => f.id), ["oneincheye", "ds4-type-c-001", "nanocomp"],
    "full tier selects every KiCad corpus project with .kicad_sch files");
  for (const f of kicadSch) {
    assert.equal(f.translator, "kicad", f.id + " uses kicad translator");
    assert.ok(f.absFiles.length > 0 && f.absFiles.every(p => /\.kicad_sch$/i.test(p)), f.id + " passes only .kicad_sch files");
  }

  const altiumPcb = cachedCorpusFixtures("altium", {tier:"full", cacheDir:"/tmp/waffle-test-cache"}).filter(f => !/-libraries$/.test(f.id));
  assert.ok(altiumPcb.every(f => f.absFiles.some(p => /\.pcbdoc$/i.test(p))), "altium PCB format still includes .PcbDoc files");
}

const packSch = recs => {
  const R = WaffleAltiumRecords, cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, "/FileHeader", R.concatBytes(recs.map(s => R.textBlock(s))));
  return new Uint8Array(CFB.write(cfb, {type:"array"}));
};

// ---------------------------------------------------------------- 6. B5: 3-mode DISPLAYMODECOUNT/DISPLAYMODE and component-owned RECORD=4 text
{
  const schBytes = packSch([
    "HEADER=Protel for Windows - Schematic Capture Binary File Version 5.0|WEIGHT=9|MINORVERSION=2|UNIQUEID=B5HDRAAA",
    "RECORD=31|FONTIDCOUNT=1|SIZE1=10|FONTNAME1=Times New Roman",
    // Component at (100, 100) DXP, rotated 90° CCW (ORIENTATION=1) and mirrored (ISMIRRORED=T), 3 display modes, active mode=2
    "RECORD=1|LIBREFERENCE=B5_SYM|PARTCOUNT=2|DISPLAYMODECOUNT=3|DISPLAYMODE=2|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100|ORIENTATION=1|ISMIRRORED=T|UNIQUEID=B5COMPAA",
    "RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|NAME=Designator|TEXT=U1|LOCATION.X=100|LOCATION.Y=120",
    "RECORD=41|OWNERINDEX=1|OWNERPARTID=-1|NAME=Comment|TEXT=IC|LOCATION.X=100|LOCATION.Y=80",
    "RECORD=2|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=2|DESIGNATOR=1|NAME=A|ELECTRICAL=0|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=90|LOCATION.Y=100",
    "RECORD=14|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=0|LOCATION.X=95|LOCATION.Y=95|CORNER.X=105|CORNER.Y=105|ISSOLID=T",
    "RECORD=14|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=2|LOCATION.X=90|LOCATION.Y=90|CORNER.X=110|CORNER.Y=110|ISSOLID=T",
    "RECORD=4|OWNERINDEX=1|OWNERPARTID=1|OWNERPARTDISPLAYMODE=2|LOCATION.X=104|LOCATION.Y=106|TEXT=MODE2_TXT|FONTID=1|COLOR=128"
  ]);
  const b5Files = [{name:"B5.SchDoc", bytes:schBytes}];
  const b5Board = {
    files:b5Files,
    entries:C.census(b5Files),
    imported:WaffleTranslators.import(b5Files, {name:"b5-test", source_rules:"use"})
  };
  const b5Base = census(b5Board);
  const b5Failing = b5Base.filter(r => r.gating && !r.pass);
  assert.deepEqual(b5Failing.map(r => r.id + " " + (r.detail || [])[0]), [], "B5 synthetic 3-mode + component-owned RECORD=4 passes census cleanly");
  assert.equal(rowOf(b5Base, "Component (RECORD=1).DISPLAYMODECOUNT").metric.held, 1, "DISPLAYMODECOUNT=3 held");
  assert.equal(rowOf(b5Base, "Component (RECORD=1).DISPLAYMODE").metric.held, 1, "DISPLAYMODE=2 held");
  assert.equal(rowOf(b5Base, "Text (RECORD=4).TEXT").metric.held, 1, "component-owned RECORD=4 TEXT held");
  assert.equal(rowOf(b5Base, "Text (RECORD=4).LOCATION.X").metric.held, 1, "component-owned RECORD=4 LOCATION.X held");
  assert.equal(rowOf(b5Base, "Text (RECORD=4).LOCATION.Y").metric.held, 1, "component-owned RECORD=4 LOCATION.Y held");

  // Mutating displayModes count, displayMode index, or component-owned RECORD=4 text/position must be caught as lost
  rejects(b5Board, "Component (RECORD=1).DISPLAYMODECOUNT", m => { m.library[0].symbol.displayModes = ["Normal", "De Morgan"]; });
  rejects(b5Board, "Component (RECORD=1).DISPLAYMODE", m => { const p = parts(m)[0]; delete p.displayMode; p.alt = true; });
  rejects(b5Board, "Text (RECORD=4)", m => { const s = m.library[0].symbol.shapes.find(x => x.kind === "text"); s.text = "WRONG"; });
  rejects(b5Board, "Text (RECORD=4)", m => { const s = m.library[0].symbol.shapes.find(x => x.kind === "text"); s.x += 2.54; });
}

// ---------------------------------------------------------------- 7. settings that no vendored sheet has
{
  const sheet = [
    "HEADER=Protel for Windows - Schematic Capture Binary File Version 5.0|WEIGHT=30|MINORVERSION=2",
    "RECORD=31|FONTIDCOUNT=3|SIZE3=12|FONTNAME3=Verdana|SIZE1=10|FONTNAME1=Times New Roman|SIZE2=8|FONTNAME2=Arial|BOLD2=T|ROTATION2=90|SYSTEMFONT=1|TITLEBLOCKON=T|USECUSTOMSHEET=T|CUSTOMX=1200|CUSTOMX_FRAC=50000|CUSTOMY=800|CUSTOMMARGINWIDTH=25|FILEVERSIONINFO=H4s|TEMPLATEVAULTGUID=A1|AREACOLOR=15269887|BORDERON=T|CUSTOMXZONES=8|CUSTOMYZONES=5|SHEETNUMBERSPACESIZE=4",
    /* 1*/ "RECORD=1|LIBREFERENCE=AMP|PARTCOUNT=2|DISPLAYMODECOUNT=1|CURRENTPARTID=1|LOCATION.X=100|LOCATION.Y=100|ISMIRRORED=T|UNIQUEID=MADECOMP|VAULTGUID=A1|SYMBOLITEMGUID=B2",
    "RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|NAME=Designator|TEXT=U1|LOCATION.X=100|LOCATION.Y=120|FONTID=2|COLOR=255|ORIENTATION=1|JUSTIFICATION=4",
    "RECORD=41|OWNERINDEX=1|OWNERPARTID=-1|NAME=Grade|TEXT=A|LOCATION.X=100|LOCATION.Y=80|FONTID=2|COLOR=255|ORIENTATION=1|SHOWNAME=T",
    // The pin ends at (120, 100), as its component is mirrored. Its texts have a font and place of their own, it has a clock symbol and a function its name leaves out.
    "RECORD=2|OWNERINDEX=1|OWNERPARTID=1|DESIGNATOR=1|NAME=CLK|ELECTRICAL=0|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=110|LOCATION.Y=100|PINNAME_POSITIONCONGLOMERATE=17|NAME_CUSTOMPOSITION_MARGIN=3|NAME_CUSTOMFONTID=2|NAME_CUSTOMCOLOR=255|PINDESIGNATOR_POSITIONCONGLOMERATE=17|DESIGNATOR_CUSTOMPOSITION_MARGIN=5|DESIGNATOR_CUSTOMFONTID=2|SYMBOL_INNEREDGE=3|SYMBOL_LINEWIDTH=1|PINDEFINEDFUNCTIONSCOUNT=2|PINDEFINEDFUNCTION1=CLK|PINDEFINEDFUNCTION2=IO4",
    "RECORD=14|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=90|LOCATION.Y=90|CORNER.X=110|CORNER.Y=110|COLOR=255|AREACOLOR=65535|LINEWIDTH=2|ISSOLID=T|TRANSPARENT=T",
    "RECORD=4|OWNERINDEX=1|OWNERPARTID=1|LOCATION.X=95|LOCATION.Y=95|TEXT=NOTE|FONTID=1|COLOR=255|ORIENTATION=1|ISMIRRORED=T|JUSTIFICATION=6",
    /* 7*/ "RECORD=44|OWNERINDEX=1",
    "RECORD=45|OWNERINDEX=7|MODELNAME=SOT23|MODELTYPE=PCBLIB|ISCURRENT=T",
    "RECORD=48|OWNERINDEX=8",
    "RECORD=41|OWNERINDEX=9|NAME=altium.hash|TEXT=F00|ISHIDDEN=T",
    "RECORD=45|OWNERINDEX=7|MODELNAME=AMP_SI|MODELTYPE=SI|DESCRIPTION=Model of the amplifier|ISCURRENT=T|DATAFILECOUNT=1|MODELDATAFILEENTITY0=AMP|MODELDATAFILEKIND0=SI",
    "RECORD=48|OWNERINDEX=11",
    "RECORD=41|OWNERINDEX=12|NAME=Type|TEXT=IC",
    // The wire stops 0.5 mil short of the pin.
    "RECORD=27|LOCATIONCOUNT=2|X1=120|X1_FRAC=5000|Y1=100|X2=200|Y2=100|COLOR=255|LINEWIDTH=2",
    "RECORD=25|LOCATION.X=200|LOCATION.Y=100|TEXT=Clk|FONTID=2|COLOR=255|ORIENTATION=1|JUSTIFICATION=4",
    "RECORD=27|LOCATIONCOUNT=2|X1=200|Y1=200|X2=300|Y2=200",
    "RECORD=18|LOCATION.X=300|LOCATION.Y=200|WIDTH=40|WIDTH_FRAC=50000|HEIGHT=10|HEIGHT_FRAC=50000|STYLE=3|NAME=CLK|BORDERWIDTH=1|COLOR=255|AREACOLOR=65535|TEXTCOLOR=32768|ALIGNMENT=1|FONTID=3",
    "RECORD=17|STYLE=1|LOCATION.X=200|LOCATION.Y=200|TEXT=OUT|ISCROSSSHEETCONNECTOR=T|FONTID=1|COLOR=255",
    "RECORD=211|LOCATION.X=400|LOCATION.Y=100|CORNER.X=450|CORNER.Y=150|COLLAPSED=T",
    /*20*/ "RECORD=43|LOCATION.X=250|LOCATION.Y=200|NAME=Directive|ORIENTATION=2",
    "RECORD=41|OWNERINDEX=20|NAME=ClassName|TEXT=FAST|ISHIDDEN=T|JUSTIFICATION=2|ISMIRRORED=T",
    // This pin's name has the values of a place, font and colour of its own, and no flag that switches them on.
    "RECORD=2|OWNERINDEX=1|OWNERPARTID=1|DESIGNATOR=2|NAME=B|ELECTRICAL=0|PINCONGLOMERATE=24|PINLENGTH=10|LOCATION.X=110|LOCATION.Y=110|NAME_CUSTOMPOSITION_MARGIN=3|NAME_CUSTOMFONTID=2|NAME_CUSTOMCOLOR=255",
    "RECORD=4|LOCATION.X=500|LOCATION.Y=300|TEXT=FREE|FONTID=2|COLOR=255|ORIENTATION=1|JUSTIFICATION=4",
    // Two rectangles on each other, told apart by their looks.
    "RECORD=14|LOCATION.X=500|LOCATION.Y=400|CORNER.X=550|CORNER.Y=450|COLOR=255|AREACOLOR=65535|LINEWIDTH=3|ISSOLID=T",
    "RECORD=14|LOCATION.X=500|LOCATION.Y=400|CORNER.X=550|CORNER.Y=450|COLOR=32768|AREACOLOR=65535|LINEWIDTH=1|ISSOLID=F",
    "RECORD=41|OWNERINDEX=1|OWNERPARTID=-1|NAME=Secret|TEXT=S|ISHIDDEN=T",
    "RECORD=29|LOCATION.X=250|LOCATION.Y=200|COLOR=255",
    "RECORD=22|LOCATION.X=600|LOCATION.Y=100|COLOR=32768|SYMBOL=Thin Cross|ISACTIVE=T|SUPPRESSALL=T",
    "RECORD=209|LOCATION.X=600|LOCATION.Y=400|CORNER.X=700|CORNER.Y=450|TEXT=Read me|COLOR=255|TEXTCOLOR=16711680|AREACOLOR=65535|ISSOLID=T|FONTID=3|ALIGNMENT=2|TEXTMARGIN=5|AUTHOR=Someone|WORDWRAP=T|CLIPTORECT=T",
    "RECORD=28|LOCATION.X=600|LOCATION.Y=300|CORNER.X=700|CORNER.Y=350|TEXT==Title|TEXTCOLOR=255|FONTID=1|ALIGNMENT=1|WORDWRAP=T|CLIPTORECT=T",
  ];
  const make = sheet => { const files = [{name:"Made.SchDoc", bytes:packSch(sheet)}]; return {files, entries:C.census(files), imported:WaffleTranslators.import(files, {name:"made", source_rules:"use"})}; };
  const made = make(sheet);
  const rows = census(made), bad = rows.filter(r => !r.pass);
  assert.deepEqual(bad.map(r => r.id + " " + (r.detail || [])[0]), [], "every row of the made sheet is accounted for");
  const doc = m => m.documents.find(d => d.kind === "schematic"), def = m => m.library[0], pin = m => def(m).schDrawing.pins[0];
  const of = (e, recordNo) => e.find(x => x.extra.recordNo === recordNo).fields, kind = (m, k) => items(m).find(i => i.kind === k), port = m => items(m).find(i => i.schPaint?.type === "port");
  const sheetRow = f => "SheetSettings (RECORD=31)." + f, pinRow = f => "Pin (RECORD=2)." + f;
  // The Import Report no longer gives the reason for this record.
  const silent = (recordNo, name) => (m, imp, e) => { const x = e.find(y => y.extra.recordNo === recordNo && (!name || y.fields.NAME === name)).extra; approximate(imp, x.section + "#" + x.index, "Another reason."); };
  // One case for each field of a record, with the model value that holds it changed.
  const other = v => (typeof v === "number" ? v + 1 : typeof v === "boolean" ? !v : Array.isArray(v) || v == null ? ["x"] : v === "#123456" ? "#654321" : "#123456");
  const looks = (record, held, fields) => Object.entries(fields).map(([f, k]) => [record + "." + f, m => { const o = held(m); o[k] = other(o[k]); }]);
  const LOSSES = [
    // A wire end is joined to a pin only as far as the importer reaches, to a pin that is there, and with the note that counts it.
    ["Wire (RECORD=27).X<n>", m => { kind(m, "wire").points[0][0] -= 1.27; }],
    ["Wire (RECORD=27).X<n>", m => { def(m).symbol.pins[0].x = 0; }],
    ["Wire (RECORD=27).X<n>", m => { doc(m).notes = doc(m).notes.filter(n => !/extended to it/.test(n)); }],
    ["Wire (RECORD=27).X<n>", m => { doc(m).notes = doc(m).notes.map(n => n.replace(/^1 wire end /, "2 wire ends ").replace(/ was extended/, " were extended")); }],
    // A net name of another letter case needs its source spelling and the note that lists it.
    ["Port (RECORD=18).NAME", (m, imp) => { m.importNotes = m.importNotes.filter(n => !/letter case/.test(n)); imp.report.notes = (imp.report.notes || []).filter(n => !/letter case/.test(n)); }],
    ["Port (RECORD=18).NAME", (m, imp, e) => { of(e, 18).NAME = "CLk"; }],
    ["Port (RECORD=18).WIDTH_FRAC", m => { port(m).schPaint.width = 10.16; }],
    ["Port (RECORD=18).HEIGHT_FRAC", m => { port(m).schPaint.height = 2.54; }],
    ["Port (RECORD=18).BORDERWIDTH", silent(18)],
    ["PowerPort (RECORD=17).ISCROSSSHEETCONNECTOR", m => { for (const i of items(m)) if (i.schPaint) delete i.schPaint.offSheet; }],
    ["CompileMask (RECORD=211)", m => { doc(m).items = items(m).filter(i => i.kind !== "compilemask"); }],
    ["CompileMask (RECORD=211).CORNER.X", m => { kind(m, "compilemask").w += 2.54; }],
    ["CompileMask (RECORD=211).COLLAPSED", m => { kind(m, "compilemask").enabled = true; }],
    // The parameters of a footprint model are reported, and those of a simulation model are kept with it.
    ["Parameter (RECORD=41)", silent(41, "altium.hash")],
    ["Parameter (RECORD=41).NAME", m => { def(m).models[0].parameters = {}; }],
    ["Parameter (RECORD=41).TEXT", m => { def(m).models[0].parameters.Type = "RES"; }],
    ["Parameter (RECORD=41).SHOWNAME", m => { delete kind(m, "part").schPaint.parameters.Grade.caption; }],
    ["Parameter (RECORD=41).ORIENTATION", m => { kind(m, "part").schPaint.parameters.Grade.angle = 0; }],
    ["Designator (RECORD=34).ORIENTATION", m => { kind(m, "part").schPaint.ref.angle = 0; }],
    ["Designator (RECORD=34).JUSTIFICATION", m => { kind(m, "part").schPaint.ref.align = "left"; }],
    ["Text (RECORD=4).ISMIRRORED", (m, imp, e) => { of(e, 4).ISMIRRORED = "F"; }],
    ...["CUSTOMX", "CUSTOMX_FRAC", "USECUSTOMSHEET"].map(f => [sheetRow(f), m => { doc(m).schDrawing.width = 292.1; }]),
    [sheetRow("CUSTOMY"), m => { doc(m).schDrawing.height = 193; }],
    [sheetRow("TITLEBLOCKON"), silent(31)], [sheetRow("CUSTOMMARGINWIDTH"), silent(31)],
    [sheetRow("ROTATION<n>"), (m, imp, e) => { of(e, 34).ORIENTATION = "0"; }],
    [pinRow("NAME_CUSTOMFONTID"), m => { pin(m).nameFont.bold = false; }],
    [pinRow("DESIGNATOR_CUSTOMFONTID"), m => { pin(m).numberFont.size = 2.032; }],
    [pinRow("NAME_CUSTOMPOSITION_MARGIN"), m => { pin(m).nameMargin = .762; }],
    [pinRow("PINDESIGNATOR_POSITIONCONGLOMERATE"), m => { delete pin(m).numberMargin; }],
    [pinRow("PINNAME_POSITIONCONGLOMERATE"), (m, imp, e) => { of(e, 2).PINNAME_POSITIONCONGLOMERATE = "19"; }],   // turned, which the importer does not read
    ...["NAME_CUSTOMCOLOR", "SYMBOL_INNEREDGE", "SYMBOL_LINEWIDTH"].map(f => [pinRow(f), silent(2)]),
    ["Rectangle (RECORD=14).TRANSPARENT", silent(14)],
    // The functions of a pin are its name's parts and its alternates, neither more nor fewer.
    ...[["IO5"], undefined, ["IO4", "CLK"]].flatMap(alternates => ["PINDEFINEDFUNCTION<n>", "PINDEFINEDFUNCTIONSCOUNT"].map(f => [pinRow(f), m => { def(m).symbol.pins[0].alternates = alternates; }])),
    // A place or font that no flag switches on is not in the model.
    [pinRow("NAME_CUSTOMPOSITION_MARGIN"), m => { def(m).schDrawing.pins[1].nameMargin = -.762; }],
    [pinRow("NAME_CUSTOMFONTID"), m => { def(m).schDrawing.pins[1].nameFont = {family:"Arial", size:1.6256, bold:true}; }],
    // A wire end left beside the one pin it is drawn for.
    ["Wire (RECORD=27).X<n>", m => { kind(m, "wire").points[0][0] += .0127; doc(m).notes = doc(m).notes.filter(n => !/extended to it/.test(n)); }],
    // Looks: colours, pens, fonts, fills, alignment and turn of what the sheet draws.
    ...looks("Wire (RECORD=27)", m => kind(m, "wire").schPaint, {COLOR:"ink", LINEWIDTH:"width"}),
    ...looks("NetLabel (RECORD=25)", m => kind(m, "netlabel").schPaint, {COLOR:"ink", FONTID:"size", ORIENTATION:"angle", JUSTIFICATION:"align"}),
    ...looks("Port (RECORD=18)", m => port(m).schPaint, {COLOR:"ink", AREACOLOR:"paper", TEXTCOLOR:"textInk", ALIGNMENT:"align", FONTID:"family"}),
    ...looks("PowerPort (RECORD=17)", m => items(m).find(i => i.schPaint?.offSheet).schPaint, {COLOR:"ink", FONTID:"family"}),
    ...looks("Junction (RECORD=29)", m => kind(m, "junction").schPaint, {COLOR:"ink"}),
    ...looks("NoERC (RECORD=22)", m => kind(m, "noerc"), {COLOR:"color", SYMBOL:"symbol", SUPPRESSALL:"checks"}),
    ...looks("Designator (RECORD=34)", m => kind(m, "part").schPaint.ref, {COLOR:"ink", FONTID:"bold"}),
    ...looks("Parameter (RECORD=41)", m => kind(m, "part").schPaint.parameters.Grade, {COLOR:"ink", FONTID:"size"}),
    ["Parameter (RECORD=41).LOCATION.X", m => { kind(m, "part").schPaint.parameters.Grade.at[0] += 1; }],
    ["Parameter (RECORD=41).ISHIDDEN", m => { kind(m, "part").paramShow.Secret = true; }],
    ...looks("Rectangle (RECORD=14)", m => def(m).symbol.shapes.find(s => s.closed).schPaint, {COLOR:"ink", AREACOLOR:"fill", LINEWIDTH:"width"}),
    ["Rectangle (RECORD=14).ISSOLID", m => { delete def(m).symbol.shapes.find(s => s.closed).fill; }],
    ...looks("Rectangle (RECORD=14)", m => items(m).filter(i => i.kind === "graphic")[1].schPaint, {COLOR:"ink", AREACOLOR:"fill", LINEWIDTH:"width"}),
    ["Rectangle (RECORD=14).ISSOLID", m => { items(m).filter(i => i.kind === "graphic")[1].fill = true; }],
    ...looks("Text (RECORD=4)", m => def(m).symbol.shapes.find(s => s.text === "NOTE").schPaint, {COLOR:"ink", FONTID:"family", ORIENTATION:"angle", JUSTIFICATION:"baseline"}),
    ...looks("Text (RECORD=4)", m => kind(m, "label").schPaint, {COLOR:"ink", FONTID:"size", ORIENTATION:"angle", JUSTIFICATION:"align"}),
    ...["FONTID", "ALIGNMENT", "TEXTMARGIN", "AUTHOR"].map(f => ["Note (RECORD=209)." + f, silent(209)]),
    ...looks("Note (RECORD=209)", m => kind(m, "textframe"), {AREACOLOR:"fill", ISSOLID:"fill", FONTID:"size"}),
    ...looks("Note (RECORD=209)", m => kind(m, "textframe").schPaint, {COLOR:"ink", TEXTCOLOR:"textInk"}),
    ["TextFrame (RECORD=28).TEXTCOLOR", m => { items(m).find(i => i.richText).richText.blocks[0].runs[0].color = "#000080"; }],
    ["Note (RECORD=209).WORDWRAP", (m, imp, e) => { of(e, 209).WORDWRAP = "F"; }],
    // The sheet's own look.
    ...looks("SheetSettings (RECORD=31)", m => doc(m).schDrawing, {AREACOLOR:"paper", BORDERON:"border", CUSTOMXZONES:"zonesX", CUSTOMYZONES:"zonesY", SHEETNUMBERSPACESIZE:"zones"}),
    ...looks("SheetSettings (RECORD=31)", m => doc(m).schDrawing.font[1], {"FONTNAME<n>":"family", "SIZE<n>":"size", "BOLD<n>":"bold"}),
    [sheetRow("FONTIDCOUNT"), m => { doc(m).schDrawing.font.pop(); }],
    [sheetRow("SYSTEMFONT"), m => { def(m).schDrawing.pinFont.family = "Arial"; }],
    // A model of a component that is no footprint.
    ...looks("Implementation (RECORD=45)", m => def(m).models[0], {DESCRIPTION:"description", ISCURRENT:"current"}),
    ["Implementation (RECORD=45)", m => { def(m).models[0].type = "SIM"; }],
    ...looks("Implementation (RECORD=45)", m => def(m).models[0].dataFiles[0], {"MODELDATAFILEENTITY<n>":"entity", "MODELDATAFILEKIND<n>":"kind"}),
    ["Implementation (RECORD=45).DATAFILECOUNT", m => { def(m).models[0].dataFiles = []; }],
  ];
  for (const [id, edit] of LOSSES) rejects(made, id, edit);
  // Altium leaves a 0 out: without these fields the same records are black, and the pins inputs. What the importer once read
  // instead, dark red, navy and passive, is lost.
  const bare = make(sheet.map(r => r.replace(/\|(?:COLOR|TEXTCOLOR|ELECTRICAL)=\d+/g, "").replace(/(RECORD=(?:14|18|209)\b.*)\|AREACOLOR=\d+/, "$1"))), part = m => kind(m, "part").schPaint;
  assert.deepEqual(census(bare).filter(r => !r.pass).map(r => r.id + " " + (r.detail || [])[0]), []);
  const ZEROS = [["Wire (RECORD=27)", m => kind(m, "wire").schPaint, "#000080"], ["NetLabel (RECORD=25)", m => kind(m, "netlabel").schPaint, "#000080"], ["Junction (RECORD=29)", m => kind(m, "junction").schPaint, "#800000"],
    ["Port (RECORD=18)", m => port(m).schPaint, "#800000"], ["PowerPort (RECORD=17)", m => items(m).find(i => i.schPaint?.offSheet).schPaint, "#000080"], ["Text (RECORD=4)", m => kind(m, "label").schPaint, "#000080"],
    ["Text (RECORD=4)", m => def(m).symbol.shapes.find(s => s.text === "NOTE").schPaint, "#000080"], ["Rectangle (RECORD=14)", m => def(m).symbol.shapes.find(s => s.closed).schPaint, "#800000"],
    ["Designator (RECORD=34)", m => part(m).ref, "#000080"], ["Parameter (RECORD=41)", m => part(m).parameters.Grade, "#000080"]].map(([id, of, ink]) => [id + ".COLOR", m => { of(m).ink = ink; }]);
  ZEROS.push(["Port (RECORD=18).TEXTCOLOR", m => { port(m).schPaint.textInk = "#800000"; }], ["Rectangle (RECORD=14).AREACOLOR", m => { def(m).symbol.shapes.find(s => s.closed).schPaint.fill = "#ffffb0"; }],
    ["Port (RECORD=18).AREACOLOR", m => { port(m).schPaint.paper = "#ffff80"; }], ["Note (RECORD=209).AREACOLOR", m => { kind(m, "textframe").fill = "#ffffff"; }],
    ["Note (RECORD=209).COLOR", m => { delete kind(m, "textframe").schPaint; }], ["Note (RECORD=209).TEXTCOLOR", m => { kind(m, "textframe").schPaint.textInk = "#000080"; }],
    ["NoERC (RECORD=22).COLOR", m => { delete kind(m, "noerc").color; }], ["Pin (RECORD=2).ELECTRICAL", m => { def(m).symbol.pins[0].electrical = "passive"; }]);
  for (const [id, edit] of ZEROS) rejects(bare, id, edit);
  CASES.push(...LOSSES, ...ZEROS);
}
// ---------------------------------------------------------------- 8. libraries
// The two text libraries of the vendored fixtures, and a binary one made here, whose pins have more data in streams beside them.
{
  const R = WaffleAltiumRecords, text = s => R.textBlock(s), zlib = require("node:zlib");
  const pinRow = (n, data) => { const size = Buffer.alloc(4), packed = zlib.deflateSync(data); size.writeUInt32LE(packed.length); return R.binaryFrame(Buffer.concat([Buffer.from([0xd0, 1, 48 + n]), size, packed]), 1); };
  const ints = (...v) => { const b = Buffer.alloc(4 * v.length); v.forEach((x, i) => b.writeInt32LE(x, 4 * i)); return b; }, wide = s => { const b = Buffer.from(s, "utf16le"); return Buffer.concat([ints(b.length), b]); };
  const pin = (designator, name, xDxp, yDxp, conglomerate, ownerPartId = 1) => R.binaryFrame(R.writeBinaryPin({ownerPartId, displayMode: 0, electrical: 4, conglomerate, lengthDxp: 20, xDxp, yDxp, color: 0, name, designator}), 1);
  // The name's place (30 mil off) and its font 2; the number in font 2 alone.
  const look = Buffer.concat([Buffer.from([17]), ints(3 * 1e5), Buffer.from([2, 0]), ints(255), Buffer.from([16, 2, 0]), ints(0)]);
  const cfb = CFB.utils.cfb_new(), put = (at, bytes) => CFB.utils.cfb_add(cfb, "/" + at, bytes);
  put("FileHeader", text("|HEADER=Protel for Windows - Schematic Library Editor Binary File Version 5.0|WEIGHT=5|MINORVERSION=9|COMPCOUNT=1|LIBREF0=BIN|COMPDESCR0=Made|PARTCOUNT0=3|FONTIDCOUNT=2|SIZE1=10|FONTNAME1=Times New Roman|SIZE2=8|BOLD2=T|FONTNAME2=Arial" +
    "|SNAPGRIDON=T|SNAPGRIDSIZE=5|VISIBLEGRIDON=T|VISIBLEGRIDSIZE=10|DISPLAY_UNIT=4|SYSTEMFONT=2"));
  put("Storage", text("|HEADER=Icon storage|WEIGHT=0"));
  put("BIN/Data", R.concatBytes([text("|RECORD=1|LIBREFERENCE=BIN|COMPONENTDESCRIPTION=Made|PARTCOUNT=3|CURRENTPARTID=1|DISPLAYMODECOUNT=1|LOCATION.X=0|LOCATION.Y=0"),
    pin("1", "A", 10, 0, 24), pin("2", "B", -10, 0, 26, 2), text("|RECORD=14|OWNERINDEX=0|OWNERPARTID=1|LOCATION.X=-10|LOCATION.Y=-10|CORNER.X=10|CORNER.Y=10"),
    text("|RECORD=4|OWNERINDEX=0|OWNERPARTID=1|LOCATION.X=0|LOCATION.Y=5|TEXT=words|FONTID=2|ORIENTATION=1|JUSTIFICATION=4"),
    text("|RECORD=13|OWNERINDEX=0|OWNERPARTID=1|LOCATION.X=0|LOCATION.Y=0|CORNER.X=5|CORNER.Y=5|LINESTYLE=1"), text("|RECORD=34|OWNERINDEX=0|OWNERPARTID=-1|TEXT=Q?|NAME=Designator|LOCATION.X=0|LOCATION.Y=20|FONTID=2")]));
  put("BIN/PinFrac", R.concatBytes([text("|HEADER=PinFrac|WEIGHT=1"), pinRow(0, ints(50000, 25000, 30000))]));
  put("BIN/PinTextData", R.concatBytes([text("|HEADER=PinTextData|WEIGHT=1"), pinRow(0, look)]));
  put("BIN/PinFunctionData", R.concatBytes([text("|HEADER=PinFunctionData|WEIGHT=1"), pinRow(0, wide("|PINDEFINEDFUNCTIONSCOUNT=2|PINDEFINEDFUNCTION1=A|PINDEFINEDFUNCTION2=SDA"))]));
  put("BIN/PinSymbolLineWidth", R.concatBytes([text("|HEADER=PinSymbolLineWidth|WEIGHT=1"), pinRow(1, wide("|SYMBOL_LINEWIDTH=1"))]));
  const files = [{name: "Binary.SchLib", bytes: new Uint8Array(CFB.write(cfb, {type: "array"}))}];
  const binary = {files, entries: C.census(files).filter(e => !/sh33tj5/i.test(e.id)) /* the mark of the file writer */, imported: WaffleTranslators.import(files, {name: "binary library", source_rules: "use"})};
  const symbols = load("altium-lib-symbols"), pair = load("altium-lib-pair"), lib = load("altium-lib-census");
  for (const board of [symbols, pair, lib, binary]) assert.deepEqual(census(board).filter(r => r.gating && !r.pass).map(r => r.id + " " + (r.detail || [])[0]), [], "every row of " + board.files[0].name + " is accounted for");
  put("BIN/PinFuture", R.textBlock("|HEADER=PinFuture|WEIGHT=1"));
  const later = WaffleTranslators.import([{name: "Binary.SchLib", bytes: new Uint8Array(CFB.write(cfb, {type: "array"}))}], {name: "later", source_rules: "use"});
  assert.ok(later.model.importNotes.some(n => /pin data was not read \(pinfuture\)/.test(n)), "a pin stream that is not read is said");
  const own = (m, name) => m.library.find(d => d.name === name), sym = (m, name) => own(m, name).symbol;
  const unsaid = pattern => (m, imported) => { for (const k of imported.report.kinds) if (k.references) k.references = references(k).map(({file, object, ...rest}) => ({...rest, source: {file, object}, ...(pattern.test(rest.reason || "") ? {status: "kept", reason: ""} : {})})); };
  const at = (k, name) => k + " (RECORD=" + {Component: 1, Pin: 2, Text: 4, Bezier: 5, Arc: 12, EllipticalArc: 11, Line: 13, Rectangle: 14, Designator: 34, Parameter: 41, Implementation: 45, MapDefinition: 47}[k] + ")" + (name ? "." + name : "");
  const LIBRARY = [
    [symbols, at("Component"), m => { m.library = m.library.filter(d => d.name !== "OPA2333"); }],
    [symbols, at("Component", "PARTCOUNT"), m => { sym(m, "OPA2333").parts = 3; }],
    [symbols, at("Pin"), m => { const p = sym(m, "OPA2333").pins.find(q => q.part === 1); p.part = 2; }],  // the other gate
    [symbols, "Polygon (RECORD=7)", m => { for (const s of sym(m, "OPA2333").shapes) s.part = 2; }],
    [pair, at("Implementation"), m => { const d = own(m, "LMV321"); d.footprint.name = d.footprintName = "SOT23"; }],
    [lib, at("Designator", "TEXT"), m => { own(m, "SHAPES").prefix = "U"; }],
    [lib, at("Pin", "PINLENGTH"), m => { for (const s of sym(m, "MAPPED").shapes) if (s.points?.length === 2) s.points[1][0] *= 1.1; }],
    [lib, at("Arc"), m => { const s = sym(m, "SHAPES").shapes.find(x => x.arc && x.arc.r < 2.1); s.arc.end += 20; }],
    [lib, at("EllipticalArc"), m => { sym(m, "SHAPES").shapes.find(x => x.ellipse).ellipse.sweep *= .5; }],
    [lib, at("Bezier", "X<n>"), m => { sym(m, "SHAPES").shapes.find(x => x.bezier).bezier.controlPoints[1][0] += .2; }],
    [lib, at("MapDefinition", "DESIMP<n>"), m => { const d = own(m, "MAPPED"); for (const o of [d, d.footprint, ...(d.footprints || [])]) if (o?.pinMap) o.pinMap = {A: ["2"], K: ["1"]}; }],
    [lib, at("Text", "FONTID"), m => { sym(m, "SHAPES").shapes.find(x => x.text === "note").schPaint.family = "Times New Roman"; }],
    [lib, at("Line", "LINESTYLE"), unsaid(/dashed line is drawn solid/)],
    [lib, "Polyline (RECORD=6).ENDLINESHAPE", unsaid(/shapes at the ends of the line are not drawn/)],
    [lib, at("Designator", "LOCATION.Y"), unsaid(/keeps the text's value, not its position/)],
    [binary, "FileHeader.LIBREF<n>", m => { own(m, "BIN").name = "BIN2"; }],
    [binary, "FileHeader.PARTCOUNT<n>", m => { delete sym(m, "BIN").parts; }],
    [binary, "FileHeader.SNAPGRIDSIZE", m => { own(m, "BIN").schLibGrid.grid = 2.54; }],
    [binary, "FileHeader.VISIBLEGRIDON", m => { own(m, "BIN").schLibGrid.visibleGridOn = false; }],
    [binary, "FileHeader.SYSTEMFONT", m => { own(m, "BIN").schDrawing.pinFont.bold = false; }],
    [binary, "FileHeader.DISPLAY_UNIT", m => { own(m, "BIN").schLibGrid.displayUnit = 0; }],
    [binary, at("Pin"), m => { sym(m, "BIN").pins.find(p => p.number === "1").x -= .5 * .254; }],  // the fraction of its place
    [binary, at("Pin", "PINLENGTH_FRAC"), m => { for (const s of sym(m, "BIN").shapes) if (s.points?.length === 2 && !s.closed) s.points = s.points.map((p, i) => i ? p.map((v, k) => v + (k ? 0 : .3 * .254)) : p); }],
    [binary, at("Pin", "NAME_CUSTOMPOSITION_MARGIN"), m => { for (const p of own(m, "BIN").schDrawing.pins) delete p.nameMargin; }],
    [binary, at("Pin", "NAME_CUSTOMFONTID"), m => { for (const p of own(m, "BIN").schDrawing.pins) delete p.nameFont; }],
    [binary, at("Pin", "DESIGNATOR_CUSTOMFONTID"), m => { for (const p of own(m, "BIN").schDrawing.pins) delete p.numberFont; }],
    [binary, at("Pin", "PINDEFINEDFUNCTION<n>"), m => { delete sym(m, "BIN").pins.find(p => p.number === "1").alternates; }],
    [binary, at("Text", "ORIENTATION"), m => { sym(m, "BIN").shapes.find(x => x.text === "words").schPaint.angle = 0; }],
    [binary, at("Text", "JUSTIFICATION"), m => { sym(m, "BIN").shapes.find(x => x.text === "words").schPaint.align = "left"; }],
  ];
  for (const [board, id, edit] of LIBRARY) rejects(board, id, edit);
  // Written again, the library keeps its pin functions and its font for pins. Both writers report a pin text's own font and place.
  const write = (format, model = binary.imported.model) => WaffleTranslators.export(format, model, {scope: "libraries", name: "Again"});
  const again = write("altium"), read = WaffleTranslators.import(again.files, {name: "again", source_rules: "use"}).model, pins = m => sym(m, "BIN").pins.map(p => [p.number, p.name, p.alternates]);
  assert.deepEqual(pins(read), pins(binary.imported.model)); assert.ok(pins(read).some(p => p[2]?.includes("SDA")));
  assert.deepEqual(own(read, "BIN").schDrawing.pinFont, own(binary.imported.model, "BIN").schDrawing.pinFont);
  const said = result => result.report.notes.filter(n => /pin names and numbers/i.test(n)).length;
  assert.deepEqual([said(again), said(write("kicad"))], [1, 1]);
  // An Altium library has one font for pins: what has that font is not said, and a symbol with another or none is.
  const plain = structuredClone(binary.imported.model), texts = own(plain, "BIN").schDrawing.pins;
  for (const p of texts) delete p.nameMargin;
  assert.ok(texts.some(p => p.nameFont)); assert.equal(said(write("altium", plain)), 0);
  const other = structuredClone(plain); own(other, "BIN").schDrawing.pins.find(p => p.nameFont).nameFont.size *= 2;
  const mixed = structuredClone(plain); mixed.library.push(...symbols.imported.model.library.filter(d => d.name === "OPA2333").map(({schDrawing, ...d}) => d));
  assert.deepEqual([other, mixed].map(m => said(write("altium", m))), [1, 1]);
  CASES.push(...LIBRARY);
}
console.log("PASS Altium schematic census rules: every row accounted for; " + (CASES.length + 13) + " checks verified");
