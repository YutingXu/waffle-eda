"use strict";
const {deq, load} = require("../support/format2-test.cjs"), {nativeCAD, nativeRecords, nativeRoundTrip} = require("../support/native-cad.cjs");
load("note-fields", "calculation-helpers", "calculation-intent", "calculation-core", "calculation-records",
  "calculation-design", "calculation-graph", "calculation-checks", "calculations");
const p = nativeCAD("calculation"), doc = p.documents[0], block = doc.items.find(i => i.calculation);
const {read, manifest} = nativeRecords("calculation"), member = WaffleFormat2Model.manifest(manifest).members.find(m => m.id === doc.id);
const row = WaffleFormat2Model.parse(read(member.path)).get(block.id);
const evalBlock = prj => WaffleCalculations.evaluateSnapshot(prj, {documentId: doc.id}).records.find(r => r.blockId === block.id).result;
const first = evalBlock(p); doc.items.find(i => i.id === "r5").value = "20k";
const again = nativeRoundTrip(p), disp = evalBlock(again).display; again.documents[0].items.find(i => i.id === "r5").id = "replacement";
deq([row.kind, row.text, row.calculation.bindings.map(b => b.target.itemId), first.display, again.documents[0].items.find(i => i.id === block.id).calculation, disp, evalBlock(again).ok],
  ["calculation", "f_c = 1/(2π·R5·C3)", ["r5", "c3"], "15.92 kHz", block.calculation, "7.958 kHz", false]);
console.log("Native calculation storage retains authored bindings and evaluates both RC states.");
