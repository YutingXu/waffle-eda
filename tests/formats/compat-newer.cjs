"use strict";
const {assert, eq, deq, load, str, fileText, errCode, readFixtureBytes} = require("../support/format2-test.cjs");
require("../support/native-cad.cjs");
load("parts", "sch-objects", "rules", "project-rules", "signals", "output-jobs");
const F = WaffleFormat2, M = WaffleFormat2Model, bytes = n => readFixtureBytes("format-2/future", n), read = n => M.parse(bytes(n));
const ref = (n, u) => ({limits: [0, null, {exact: [n, u]}], mode: "μ"});
function editRow(file, id, change) {
  const orig = file.get(id), amended = change(Waffle.clone(orig)), edited = F.applyDelta(file, {put: [amended]});
  const before = fileText(file).split("\n"), after = fileText(edited.file).split("\n"), reopened = M.parse(F.serialize(edited.file));
  deq([edited.changedRows, file.get(id), after.filter((_, i) => after[i] !== before[i]), reopened.header.formatVersion], [1, orig, [F.canonical(amended)], file.header.formatVersion]);
  return reopened;
}

const manifest = read("Future.waffle"), {project, members} = M.manifest(manifest);
const rule = editRow(manifest, "fr", r => (r.value.name = "Bench clearance", r)), signal = editRow(rule, "fg", r => (r.value.tags = ["Bench"], r));
const drawing = read("Assembly.wdraw"), view = editRow(drawing, "fv", r => (r.value.x += 1e6, r));
const lib = read("libraries/Probe.wlib"), part = editRow(lib, "fl-settings", r => (r.value.footprint.name = "Calibrated probe", r));
const sheet = read("Logic.wsch"), doc = M.document(sheet, {name: "Logic"}), label = doc.items.find(i => i.id === "fa");
const saved = M.parse(F.serialize(F.edit(sheet, M.documentEdits(sheet, doc, {put: [{...label, text: "CAL"}]}))));
const currentBytes = str(bytes("Logic.wsch")).replace('"2.1"', '"2.0"'), current = M.parse(currentBytes);
const wave = bytes("Wave.wwave"), opaque = M.parse(wave, {opaque: true});
deq([
  project.rules.list[0].scope.future, project.signals.signals[0].legs[0].future, project.projectExtensions["org.example.calibration"].future,
  M.manifest(rule).project.rules.list[0].name, rule.get("fr").value.scope.future, M.manifest(signal).project.signals.signals[0].tags,
  signal.get("fg").value.legs[0].future, signal.get("fe"), members.find(i => i.id === "fw").kind,
  M.document(view, {name: "Assembly"}).drawing.views[0].options.future, M.document(view).drawing.views[0].x - M.document(drawing).drawing.views[0].x,
  M.library(part).footprint.name, M.library(part).footprint.future, doc.items.map(i => i.id), sheet.isOpaque("fz"), fileText(saved),
  saved.get("fa").future, saved.get("fz").future, current.isOpaque("fz"), fileText(current), opaque.readOnly, F.serialize(opaque),
], [
  ref(11, "nm"), ref(13, "ohm"), ref(17, "pF"), "Bench clearance", ref(11, "nm"), ["Bench"], ref(13, "ohm"), manifest.get("fe"), "opaque",
  ref(29, "nm"), 1, "Calibrated probe", ref(31, "μm"), ["fa"], true, str(bytes("Logic.wsch")).replace('"text":"SENSE"', '"text":"CAL"'),
  ref(19, "nm"), ref(23, "nA"), true, currentBytes, true, wave,
]);
assert.throws(() => F.edit(saved, {remove: ["fz"]}), errCode("read-only-format"));
assert.throws(() => M.parse(currentBytes.replace('"id":"fs"', '"id":"fs","requires":["continuation-parts-v1"]')), errCode("unsupported-feature"));
assert.throws(() => F.edit(opaque, {put: [{kind: "future", id: "new"}]}), errCode("read-only-format"));
console.log("Newer native rule, signal, drawing, footprint, schematic and opaque waveform owners preserve their original fields");
