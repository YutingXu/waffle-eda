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
  // A real part-swap group missing from the model pin is caught as lost.
  ["Pin (RECORD=2).SWAPIDPART", (m, imp, entries) => { const e = entries.find(x => x.fields.SWAPIDPART != null); e.extra.utf8Decoded.SWAPIDPART = "G1¦&¦2"; }],
];
for (const [id, edit] of CASES) rejects(pidp, id, edit);

// ---------------------------------------------------------------- 3. an unrelated approximation excuses nothing
// A component whose own report entry says "Rounded rectangles use square corners." keeps its
// orientation and mirror rows honest: turning or unmirroring it is lost, not reported.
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
console.log("PASS Altium schematic census rules: every row accounted for; " + (CASES.length + 4) + " checks each reject a changed value");
