"use strict";
const {eq, deq, ok, load} = require("../support/format2-test.cjs"); load("model", "sch-objects", "hierarchy", "multichannel", "undo-store", "note-fields");
const F = WaffleNoteFields, A = Waffle, U = WaffleUndoStore, J = WaffleJournal;
const p = A.project("Preamp", [{id: "res", prefix: "R", value: "1k", parameters: {Tolerance: "1%", Power: "0.25 W"}, description: "Thin film"}]);
const doc = p.documents[0], child = A.sheet("schematic", "Outputs"); p.documents.push(child);
doc.parameters = [{name: "Owner", value: "Bench"}]; doc.sheet = {params: {Title: "Quiet input"}}; p.parameters = {Revision: "C", Current: {value: "10mA", unit: "A"}};
p.signals = {version: 1, signals: [{id: "rail", name: "VDD", kind: "single", legs: [{nets: ["CORE"]}], intent: {voltage: 3.3, confirmed: "2026-01-01"}},
  {id: "unknown", name: "12V", kind: "single", legs: [{nets: ["12V"]}]}]};
const r = {id: "abc", kind: "part", ref: "R1", def: "res", value: "4k7", x: 0, y: 0, parameters: {Tolerance: "2%"}};
const u = {id: "chip", kind: "part", ref: "U3", value: "INA", parameters: {Description: "Current sense", Offset: "10mV"}};
doc.items.push(r, u, {id: "jack", name: "Audio input", kind: "graphic", parameters: {Impedance: "10kΩ"}}); U.mark(p); U.prime();
const get = (s, b, o) => F.resolve(p, doc, s, b, o), val = get("{R1.Value}");
deq([val.raw, val.defaultUnit, val.kind, val.tolerance, val.toleranceSource, F.key(val.binding), get("R1").sourceId, get("R1.Power").raw,
  get("R1.Description").text, get("U3.Offset").raw, get("U3.Value").tolerance, get("Audio input.Impedance").raw, get("sheet.Title").text, get("sheet.Owner").text,
  get("project.Revision").raw, get("project.Current").defaultUnit, get("net VDD.voltage").raw, get("net CORE.voltage").defaultUnit, Boolean(get("net 12V.voltage").broken),
  get("sheet.CurrentDate", null, {now: "2026-03-14T14:00:00Z"}).text, F.altium("=Title"), F.altium("=CurrentDate"), F.complete(p, doc, "{U3.De").map(v => [v.expression, v.binding.itemId])],
["4k7", "Ω", "resistor", "2%", "placement", val.sourceId, val.sourceId, "0.25 W", "Thin film", "10mV", null, "10kΩ", "Quiet input", "Bench", "C", "A", 3.3, "V", true,
  "2026-03-14", "sheet.Title", "sheet.CurrentDate", [["U3.Description", "chip"], ["U3.Designator", "chip"]]]);
const history = [], future = [], m = U.mark(p); r.ref = "R42"; delete r.parameters.Tolerance; U.checkpoint(history, future, m); J.record(p, {doc, items: [r]});
deq([get("R1.Value", val.binding).label, get("R42").tolerance, get("R42").toleranceSource], ["R42.Value", "1%", "library"]);
const m2 = U.mark(p); doc.items.splice(0, 1, {...r, id: "different", ref: "R1", value: "22k"}); U.checkpoint(history, future, m2); J.record(p, {doc, items: [r]});
deq([get("R1").raw, Boolean(get("R1.Value", val.binding).broken)], ["22k", true]);
U.jump(history, future, U.mark(p), -1); J.record(p); eq(get("R1.Value", val.binding).raw, "4k7"); U.jump(history, future, U.mark(p), -1); J.record(p);
const rebased = F.remap(val.binding, {docIds: new Map([[doc.id, "d"]]), itemIds: {abc: "new"}}, true); child.items.push({...r, id: "r2", value: "2k"}); U.reset();
deq([get("R1.Value", val.binding).label, rebased.itemId, rebased.docId, rebased.detached, Boolean(F.remap(val.binding, {}, true).detached),
  get("R1.Value").code, get("Outputs::R1.Value").raw], ["R1.Value", "new", "d", undefined, true, "ambiguous", "2k"]);
child.items.length = 0; const s = WaffleSchObjects.make("sheetsymbol", [20, 10], {sheet: child.id, name: "Repeat(OUT,1,2)"});
doc.items.push(s); child.items.push({...u, id: "part-red", ref: "U4"}); const amb = get("U4.Offset"), picked = amb.candidates[1];
deq([amb.code, amb.candidates.length, get("U4.Offset", picked.binding).raw], ["ambiguous", 2, "10mV"]); s.name = "OUT"; ok(get("U4.Offset", picked.binding).broken);
p.parameters = [{id: "vref", name: "Sense", value: "10mV", unit: "V"}]; const stable = get("project.Sense"); deq([stable.binding.parameterId, stable.authoredUnit], ["vref", "V"]);
p.parameters[0].name = "Reference"; p.parameters[0].value = "20mV"; deq([get("project.Sense", stable.binding).raw, get("project.Reference").sourceId], ["20mV", stable.sourceId]);
p.parameters = [{id: "new", name: "Sense", value: "99V"}]; const rail = p.signals.signals[1]; rail.params = {voltage: "12"}; const defU = get("net 12V.voltage").defaultUnit;
rail.params.voltage = {value: 12, unit: "V"}; const special = {id: "sig-strange", name: 'Battery +/A::sense.1"\\a', kind: "single", legs: [], params: {voltage: {value: 48, unit: "V"}}};
p.signals.signals.push(special); const fmt = F.formatSignal(special.name);
deq([Boolean(get("project.Sense", stable.binding).broken), defU, get("net 12V.voltage").authoredUnit, get(fmt + ".voltage").signalId,
  F.complete(p, doc, "net").some(x => x.expression === fmt + ".voltage")], [true, "", "V", special.id, true]);
special.name = "48V"; deq([F.formatSignal(special.name), get("net 48V.voltage").raw], ["net 48V", 48]);
const q = A.project("Board", [{id: "cap", prefix: "C", value: "100n"}]), board = q.documents[0];
for (let k = 0; k < 200; k++) board.items.push({id: "c" + k, kind: "part", ref: "C" + k, def: "cap", value: "100n", x: k, y: 0});
board.items.push({id: "label", kind: "text", text: "{C7.Value}", x: 0, y: 5}); let walks = 0;
Object.defineProperty(board.items, Symbol.iterator, {configurable: true, value() { walks++; return Array.prototype.values.call(this); }});
U.reset(q); ok(J.isCleanFolder(q) && J.verifiedDocumentVersions(board, q));
for (let k = 0; k < 50; k++) { eq(F.resolve(q, board, "C7.Value").raw, "100n"); F.resolveInlineText("{C7.Value}", q, board); }
ok(walks <= 1); const target = board.items[7], before = U.mark(q); target.ref = "C700"; U.checkpoint([], [], before); J.record(q, {doc: board, items: [target]});
ok(F.resolve(q, board, "C700.Value").raw === "100n" && (F.resolve(q, board, "C7.Value").broken || F.resolve(q, board, "C7.Value").code === "missing"));
walks = 0; for (let k = 0; k < 50; k++) F.resolve(q, board, "C700.Value"); ok(walks <= 1);
console.log("PASS authored values, units, field inheritance, autocomplete, stable identities, copy, channels, history and the unedited index");
