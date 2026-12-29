"use strict";
const {assert, eq, deq, ok, match, load, clone} = require("../support/format2-test.cjs");
load("model", "sch-objects", "note-fields", "notebook", "calculation-helpers", "calculation-intent", "calculation-core", "calculation-records",
  "calculation-actions", "calculation-design", "calculation-graph", "calculation-checks", "calculations", "edit-selection",
  "selection-clipboard", "calculation-sheet", "diff", "project-history-summary", "rules", "project-rules");
const {Waffle: A, WaffleCalculationRecords: R, WaffleCalculations: C, WaffleCalculationActions: actions} = globalThis;
const part = {kind: "part", id: "res", def: "resistor", ref: "R5", value: "10k", x: 10, y: 10}, other = {kind: "part", id: "cap", def: "capacitor", ref: "C3", value: "1n", x: 20, y: 10};
const project = A.project("Timing", [{id: "resistor", name: "Resistor", prefix: "R", symbol: {pins: [], shapes: []}},
  {id: "capacitor", name: "Capacitor", prefix: "C", symbol: {pins: [], shapes: []}}]);
const doc = project.documents[0]; doc.id = "timing"; doc.items.push(part, other);
require("../support/async-suite.cjs")(async () => {
  const source = "frequency = 1/(2*pi*R5*C3)", bound = await C.bindSource(project, {documentId: doc.id, source});
  const note = R.backing({id: "block", x: 0, y: 0, source, bindings: bound.bindings, assertions: []});
  deq([bound.bindings.length, note.text, "source" in note.calculation, "role" in note, R.valid(note),
    R.valid({...note, calculation: {...note.calculation, result: 0}})], [2, source, false, false, true, false]);
  doc.items.push(note); A.validate(project);
  for (const extra of [{math: true}, {widget: {}}, {role: "frame"}, {kind: "label"}]) assert.throws(() => A.validate({...project, documents: [{...doc, items: [{...note, ...extra}]}]}));
  const original = clone(project), fixed = R.frozen(project, doc, "A").get(note.id);
  deq([fixed.result.display, project, fixed.result.warnings.some(m => /tolerance unknown/i.test(m))], ["15.92 kHz", original, true]);
  other.value = "10n"; const changed = R.frozen(project, doc, "B").get(note.id), changes = WaffleDiff.compare(original, project, {drc: false}).changes.filter(c => c.category === "notes");
  deq([changed.result.display, R.compareSides(note, fixed, note, changed)[0].kind, changes.length, changes[0].before.value.display, changes[0].after.value.display,
    WaffleHistorySummary.fromProjects(original, project, "all", true).regions.some(r => r.group === "Notes"),
    R.compareSides(note, fixed, R.backing({...R.read(note), source: "2", bindings: []}), null)[0].kind,
    R.staticOutput(R.read(note), changed, "KiCad").fidelity.blockId, R.staticOutput(R.read(note), changed, "Altium").text.includes("1.592 kHz")],
  ["1.592 kHz", "result", 1, "15.92 kHz", "1.592 kHz", true, "formula", "block", true]); match(changes[0].kind, /result/);
  part.ref = "R17"; eq(R.frozen(project, doc, "renamed").get(note.id).result.display, "1.592 kHz");
  doc.items.splice(doc.items.indexOf(part), 1, {...part, id: "replacement", ref: "R5"}); const missing = R.frozen(project, doc, "broken").get(note.id);
  deq([missing.result.ok, R.staticOutput(R.read(note), missing, "KiCad").fidelity.status], [false, "incomplete"]);
  doc.items[0] = part; part.ref = "R5"; other.value = "1n";
  const defs = new Map(project.library.map(d => [d.id, d]));
  const dec = WaffleSelectionClipboard.decode(WaffleSelectionClipboard.encode(WaffleEditSelection.capture(doc, defs, new Set([note.id, part.id]), false, null, project), "test").data);
  const copied = WaffleEditSelection.prepare(project, doc, dec, defs).items, noteCopy = copied.find(i => i.calculation), partCopy = copied.find(i => i.kind === "part"), foreign = clone(project);
  ok(noteCopy.id !== note.id && noteCopy.calculation.bindings[0].id !== bound.bindings[0].id);
  const movedP = clone(original), old = movedP.documents[0], child = A.sheet("schematic", "Extracted"), moved = old.items.splice(0, 1); child.items.push(...moved); movedP.documents.push(child);
  const retained = old.items.find(i => i.calculation); retained.calculation.bindings.forEach(b => { b.target.instanceId = "old"; });
  const paths = Object.assign(new Map(), {forTarget: (_i, _d, it) => it === "res" ? "wrapper" : "old"});
  const assertion = R.backing({id: "test-assert", x: 2, y: 2, source: "assert 3 V > 2 V", bindings: [], assertions: []}), primary = assertion.calculation.primaryAssertionId;
  doc.items.push(assertion); C.syncRules(project);
  deq([noteCopy.calculation.bindings.find(b => b.name === "R5").target.itemId, noteCopy.calculation.bindings.find(b => b.name === "C3").target.itemId,
    WaffleEditSelection.prepare(foreign, foreign.documents[0], dec, defs).items.find(i => i.calculation).calculation.bindings.find(b => b.name === "C3").target.detached,
    R.moveBindings(movedP, old.id, child.id, moved, paths)[0].items[0].id, retained.calculation.bindings.find(b => b.name === "R5").target.docId,
    retained.calculation.bindings.find(b => b.name === "C3").target.instanceId, Boolean(primary), assertion.calculation.assertions.length,
    project.rules.list.filter(r => r.origin?.assertion === primary).length, R.frozen(project, doc, 9).get(assertion.id).assertions[0].result.assertion.status],
  [partCopy.id, other.id, true, retained.id, child.id, "old", true, 0, 1, "pass"]);
  doc.items.pop(); C.syncRules(project); eq(project.rules.list.filter(r => r.origin?.assertion === primary).length, 0);
  let writes = 0; const host = {project: () => project, doc: () => doc, selection: () => [part.id], revision: () => 4, currentId: () => doc.id, edit: f => { writes++; f(); }, select() {}};
  const ready = await C.answer({queryId: 1, text: "3.3V/10mA", documentId: doc.id, projectRevision: 4, selection: [part.id]}, {host, project});
  const pure = await C.answer({queryId: 2, text: "10k || 4.7k", documentId: doc.id, projectRevision: 4, selection: [part.id]}, {host, project});
  part.locked = true; const lockedActs = actions.eligibleActions(ready, {host}); delete part.locked;
  project.atriumCompat = {readOnly: "2"}; const roActs = actions.eligibleActions(ready, {host}); delete project.atriumCompat;
  const origLen = doc.items.length, ins = await C.applyPaletteAnswer(ready, "insert", {host, docId: doc.id, selection: [part.id], point: [2.1234567, 3]});
  deq([ready.result?.ok, ready.actions, pure.actions, pure.display, C.resolvePaletteAnswer({...ready, resultKey: "fake"}), lockedActs, roActs, ins.status, writes, doc.items.length,
    doc.items.at(-1).x], [true, ["copy", "insert", "apply"], ["copy", "insert"], "3.197 k", null, ["copy", "insert", "apply"], ["copy"], "inserted", 1, origLen + 1, 2.123457]);
  const board = project.documents.find(d => d.kind === "pcb"), redraws = [];
  let registryChanged, completed, active = project, request; const rendered = new Promise(done => { completed = done; });
  globalThis.WaffleNavHost = {...host, project: () => active, doc: () => board, currentId: () => board.id,
    panes: () => [{docId: board.id}, {docId: doc.id}], invalidateDocument(id, art) { redraws.push([id, art]); completed(); }};
  globalThis.WaffleCalculationDisplay = {draw() {}}; globalThis.WaffleExtensionPalette = {mathFunctions: () => [], onMathFunctionsChanged(cb) { registryChanged = cb; }};
  WaffleCalculationSheet.draw({}, note, {doc}); await rendered; deq([redraws.splice(0), typeof registryChanged], [[[doc.id, true]], "function"]);
  registryChanged(); deq(redraws.splice(0), [[doc.id, true]]); globalThis.WaffleCalculations = {...C, evaluate(...a) { return request = C.evaluate(...a); }};
  WaffleCalculationSheet.draw({}, note, {doc}); active = clone(project); await assert.rejects(request, {name: "AbortError"}); deq(redraws, []);
  console.log("Calculation sheet records, live quantities, uncertainty, identity, copy, actions, Compare and export passed");
});
