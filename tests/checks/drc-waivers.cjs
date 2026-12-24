"use strict";
// DRC waivers (drc-waivers.js): saved with the board, hidden from markers and counts, listed in a
// "Waived (N)" Messages group, kept (marked) in reports. A waiver held "until-changed" turns stale when an
// object's geometry changes and is removed only by prune();
// tests/checks/waivers.cjs covers while-not-worse, the project store and diffs.
const assert = require("node:assert/strict");
for (const m of ["model", "waivers", "drc-waivers", "drc-view"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const W = WaffleDRCWaivers, V = WaffleDRCView;
const track = {id:"t1", kind:"track", layer:"Top", net:"A", width:.1, points:[[0, 0], [5, 0]]};
const via = {id:"v1", kind:"via", x:5, y:.3, diameter:.6, drill:.3, layer:"Multi", net:"B"};
const doc = {id:"b", kind:"pcb", name:"Board", items:[track, via, {id:"t2", kind:"track", layer:"Top", net:"A", width:.05, points:[[0, 3], [5, 3]]}]};
const clear = {type:"clearance", ruleId:"r1", ruleName:"Clearance", id:"t1", otherId:"v1", title:"Track ↔ Via", at:[5, 0], actual:.05, required:.2};
const width = {type:"width", ruleId:"r2", ruleName:"Width", id:"t2", title:"Track t2", at:[0, 3], actual:.05, required:.1};
const unrouted = {type:"unrouted", ruleId:"r3", ruleName:"UnRoutedNet", title:"Net A between X and Y"};
const result = {violations:[clear, width, unrouted], rules:[{id:"r1", name:"Clearance", count:1}, {id:"r2", name:"Width", count:1}, {id:"r3", name:"UnRoutedNet", count:1}], total:3, stats:{ms:1}, notes:[]};

assert.ok(W.canWaive(clear) && !W.canWaive(unrouted), "a violation must name an object");
assert.throws(() => W.add(doc, unrouted), /names no object/);
const w = W.add(doc, clear, {note:"checked with the fab", holds:"until-changed"});
assert.deepEqual([w.check, w.rule, w.objects, w.note], ["layout.clearance", "Clearance", ["t1", "v1"], "checked with the fab"]);
assert.equal(W.add(doc, {...clear}, {note:"again"}), w, "waiving the same violation again updates its note");
assert.equal(w.note, "again"); W.add(doc, clear, {note:"checked with the fab"});
assert.equal(doc.drcWaivers.length, 1);
// The rule IDs of default rule sets are regenerated: waivers match by rule type, rule name and objects.
const split = W.split(doc, [{...clear, ruleId:"other"}, width]);
assert.deepEqual([split.active.map(v => v.type), split.waived.map(x => x.waiver.id)], [["width"], [w.id]]);
// Counts leave the waived violation out; the waived list keeps it.
const applied = W.apply(doc, result);
assert.deepEqual([applied.result.total, applied.result.rules.map(r => r.count), applied.waived.length], [2, [0, 1, 1], 1]);
// Messages: a collapsible Waived (N) group.
let rows = V.toMessages(result, {doc});
assert.ok(rows.some(r => r.waivedSummary && /Waived \(1\)/.test(r.text)) && !rows.some(r => r.waiver), "collapsed");
assert.ok(rows.some(r => /Design rule check: 2 violations/.test(r.text)));
rows = V.toMessages(result, {doc, waivedOpen:true});
const listed = rows.filter(r => r.waiver);
assert.equal(listed.length, 1); assert.match(listed[0].text, /^Waived · .*checked with the fab/); assert.equal(listed[0].objectId, "t1");
assert.ok(!rows.some(r => r.drc === clear && !r.waiver), "the waived violation is not an Error row");
// Reports keep it, marked waived.
const html = W.reportSection(applied.waived, "mm");
assert.match(html, /Waived violations <small>\(1\)<\/small>/); assert.match(html, /checked with the fab/); assert.match(html, /\(waived\)/);
assert.doesNotMatch(W.reportSection([{violation:{...clear, title:"<b>x</b>"}, waiver:{note:"<script>"}}]), /<script>|<b>x/, "escaped");
// Geometry change clears it: moving the via (one of its objects) makes it stale; prune removes it.
assert.deepEqual(W.stale(doc), []);
via.x = 5.1;
assert.deepEqual(W.stale(doc).map(x => x.id), [w.id]);
assert.equal(W.split(doc, [clear]).active.length, 1, "a stale waiver no longer hides the violation");
assert.equal(W.list(doc)[0].current, false);
assert.deepEqual(W.prune(doc).map(x => x.id), [w.id]);
assert.equal(doc.drcWaivers, undefined, "the last waiver removed drops the field");
// Deleting an object clears it too; remove() by id.
const w2 = W.add(doc, width, {note:""});
doc.items = doc.items.filter(i => i.id !== "t2");
assert.deepEqual(W.prune(doc).map(x => x.id), [w2.id]);
const w3 = W.add(doc, clear);
assert.equal(W.remove(doc, w3.id), 1);
// Malformed saved entries are ignored and pruned.
doc.drcWaivers = [{id:"x"}, null];
assert.deepEqual(W.split(doc, [clear]).waived, []);
assert.equal(W.prune(doc).length, 2);
// The project validator accepts a board with waivers (saved with the board).
const p = Waffle.project("W"), board = Waffle.sheet("pcb", "Board");
board.items.push({...track}); p.documents = [board]; W.add(board, {...clear, otherId:undefined}, {note:"ok"});
assert.doesNotThrow(() => Waffle.validate(JSON.parse(JSON.stringify(p))));
{
  // Shorts are one per pair of nets in contact (and one per copper of no net that joins nets): a board
  // saved when an island reported one short keeps its waivers. A waiver of an island's short waives each
  // short of that island while the island's least contact is the one it named (the key that short had);
  // a waiver made now waives its own pair only.
  for (const m of ["parts", "board-shape", "net-ties", "connectivity", "rules", "checks"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const saved = {"id":"old-board","kind":"pcb","name":"Saved before","grid":0.25,"items":[{"id":"gnd-fill","kind":"graphic","layer":"Top","net":"GND","fill":true,"closed":true,"width":0,"points":[[0,0],[10,0],[10,6],[0,6]]},{"id":"s1","kind":"track","layer":"Top","net":"S1","width":0.2,"points":[[1,1],[1,4]]},{"id":"s2","kind":"track","layer":"Top","net":"S2","width":0.2,"points":[[3,1],[3,4]]},{"id":"s3","kind":"track","layer":"Top","net":"S3","width":0.2,"points":[[5,1],[5,4]]},{"id":"a","kind":"track","layer":"Top","net":"A","width":0.2,"points":[[20,0],[24,0]]},{"id":"b","kind":"track","layer":"Top","net":"B","width":0.2,"points":[[22,-2],[22,2]]}],"outline":[],"notes":[],"drcWaivers":[{"id":"w-old-island","key":"layout.short:2b3a63c768f42a45","check":"layout.short","holds":"until-changed","rule":"ShortCircuit","objects":["gnd-fill","s1"],"geometry":{"gnd-fill":"1f6b677b5fd2c359","s1":"ce18312e817c24e6"},"note":"fill joins the sense nets on purpose","created":"2026-11-30T10:00:00Z","title":"Copper region ↔ Track","at":[1,1],"ruleId":"short-1"},{"id":"w-old-pair","key":"layout.short:4f388d7b3cd549ab","check":"layout.short","holds":"until-changed","rule":"ShortCircuit","objects":["a","b"],"geometry":{"a":"c19f3440519761c4","b":"b713d524912c1d8e"},"note":"test points","created":"2026-11-30T10:00:00Z","title":"Track ↔ Track","at":[22,0],"ruleId":"short-1"}]};
  const project = Waffle.validate(JSON.parse(JSON.stringify({...Waffle.project("Saved before"), documents:[saved], library:[]})));
  const old = project.documents.find(d => d.kind === "pcb"), R = WaffleRules, shorts = () => R.drc(old, new Map(), R.defaults(), {types:["short"]}).violations;
  let found = shorts();
  assert.deepEqual(found.map(v => v.subject.nets.join()).sort(), ["A,B", "GND,S1", "GND,S2", "GND,S3"], "one short per pair of nets in contact");
  let parted = W.split(old, found);
  assert.deepEqual(parted.active, [], "the island's waiver waives each of its shorts, the pair's its own");
  assert.deepEqual(parted.waived.map(x => x.waiver.id).sort(), ["w-old-island", "w-old-island", "w-old-island", "w-old-pair"]);
  assert.deepEqual(W.list(old, found).map(w => w.state), ["holds", "holds"]);
  assert.equal(WaffleDRCFindings.fromDRC(found.find(v => v.subject.nets.join() === "GND,S2"), old).keys[0], "layout.short:2b3a63c768f42a45", "a short's key before shorts were per pair");
  // A short of the island that names neither of the waiver's objects is found by the island's ids.
  const apart = {...found.find(v => v.subject.nets.join() === "GND,S2"), id:"s2", otherId:"s3", subject:{nets:["S2", "S3"], island:["gnd-fill", "s1"]}};
  assert.deepEqual(W.split(old, [apart]).waived.map(x => x.waiver.id), ["w-old-island"]);
  // A new waiver names one pair: the island's other shorts stay.
  const fresh = Waffle.clone(old); fresh.drcWaivers = [];
  W.add(fresh, found.find(v => v.subject.nets.join() === "GND,S2"), {note:"S2 only"});
  parted = W.split(fresh, shorts());
  assert.deepEqual(parted.waived.map(x => x.violation.subject.nets.join()), ["GND,S2"], "a waiver made now waives its own pair");
  // A lesser contact of the island (a track of S0 at the fill's edge): the island's short of earlier
  // versions would have named it, so the old waiver no longer finds the island and is listed unused.
  old.items.push({id:"s0", kind:"track", layer:"Top", net:"S0", width:.2, points:[[-1, 2], [.5, 2]]});
  found = shorts();
  parted = W.split(old, found);
  assert.deepEqual(parted.active.map(v => v.subject.nets.join()).sort(), ["GND,S0", "GND,S1", "GND,S2", "GND,S3"]);
  assert.deepEqual(W.list(old, found).map(w => [w.id, w.state]), [["w-old-island", "unused"], ["w-old-pair", "holds"]]);
}
console.log("PASS DRC waivers: saved with the board, matched by rule and objects, hidden from counts, Waived group, report section, cleared on geometry change, island waivers of earlier versions");
