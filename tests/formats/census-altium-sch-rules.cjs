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
  const altiumSch = cachedCorpusFixtures("altium-sch", {tier:"full", cacheDir:"/tmp/waffle-test-cache"});
  assert.deepEqual(altiumSch.map(f => f.id), ["pidp11-io-expander", "snes-tap", "midas-communication", "cm4-5-shim", "esp32c3-haptic", "garganturam"],
    "full tier selects every Altium corpus project with SchDocs");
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

  const altiumPcb = cachedCorpusFixtures("altium", {tier:"full", cacheDir:"/tmp/waffle-test-cache"});
  assert.ok(altiumPcb.every(f => f.absFiles.some(p => /\.pcbdoc$/i.test(p))), "altium PCB format still includes .PcbDoc files");
}
console.log("PASS Altium schematic census rules: every row accounted for; " + (CASES.length + 9) + " checks verified");
