"use strict";
// Net tags (model.js): the net label, power port, port and off-sheet connector name the net at their point.
// Waffle.isNetTag and Waffle.netTagName say which objects do and what they name, Waffle.connectivity's byTag
// gives the net each tag and junction is on, and Waffle.itemNet the net of one object. Links anchor a net on any tag.
// node tests/schematic/net-tags.cjs
const assert = require("node:assert/strict");
for (const name of ["model", "sch-objects", "hierarchy", "uuid-v7", "link-record", "calculation-records", "links", "history-panel", "diff"]) require(require("../support/app-source-paths.cjs").appFile(name + ".js"));
const A = Waffle, S = WaffleSchObjects;

const project = A.project("Net tags", []), [sheet, board] = project.documents;
const tag = (kind, x, text, o) => ({...S.make(kind, [x, 0], {text, ...o}), id: A.id()});
const wire = {id: A.id(), kind: "wire", points: [[0, 0], [40, 0]]}, junction = {id: A.id(), kind: "junction", x: 40, y: 0};
const label = {id: A.id(), kind: "netlabel", x: 0, y: 0, text: "CLK"}, power = tag("power", 10, "CLK"), port = tag("port", 20, "CLK"), offsheet = tag("offsheet", 30, "CLK");
const conflict = {id: A.id(), kind: "netlabel", x: 40, y: 0, text: "CLK_ALT"}, bus = {id: A.id(), kind: "netlabel", x: 80, y: 0, text: "D[0..7]"};
const harness = tag("port", 90, "H", {harnessType: "USB"}), text = {id: A.id(), kind: "label", x: 0, y: 20, text: "CLK"};
sheet.items.push(wire, junction, label, power, port, offsheet, conflict, bus, harness, text);
board.items.push({id: A.id(), kind: "track", layer: "Top", width: .2, points: [[0, 0], [1, 0]], net: "VCC"});

assert.deepEqual(sheet.items.map(A.isNetTag), [false, false, true, true, true, true, true, true, true, false]);
assert.deepEqual([label, power, port, offsheet, bus, harness, text].map(A.netTagName), ["CLK", "CLK", "CLK", "CLK", "", "", ""],
  "a bus name, a harness port and plain text name no net");
const nets = A.connectivity(sheet, new Map());
assert.deepEqual([label, power, port, offsheet, conflict, junction].map(i => nets.byTag.get(i.id)), Array(6).fill("CLK"), "byTag: every tag and junction on the net, a conflicting tag too");
assert.equal(nets.byTag.has(text.id), false);
// itemNet is the connectivity's answer for every kind: the conflicting label is on CLK, and a junction is read
// from byTag without scanning the sheet's wires.
const at = item => A.itemNet(sheet, item, () => nets);
assert.deepEqual([label, power, port, offsheet, wire, junction, conflict, bus, harness].map(at), ["CLK", "CLK", "CLK", "CLK", "CLK", "CLK", "CLK", "", ""]);
assert.equal(A.itemNet(board, board.items[0]), "VCC");
let scans = 0;
const counted = {...sheet, items: new Proxy(sheet.items, {get: (t, k) => (k === "find" || k === "some" || k === "filter") ? (...a) => { scans++; return t[k](...a); } : t[k]})};
A.itemNet(counted, junction, () => nets);
assert.equal(scans, 0, "a junction's net needs no scan of the sheet");

// A net label with no text names nothing: it neither renames its net nor counts as a conflict.
{
  const w = {id: A.id(), kind: "wire", points: [[0, 0], [10, 0]]}, empty = {id: A.id(), kind: "netlabel", x: 0, y: 0, text: ""}, vcc = {id: A.id(), kind: "netlabel", x: 10, y: 0, text: "VCC"};
  const c = A.connectivity({kind: "schematic", items: [w, empty, vcc]}, new Map());
  assert.deepEqual([c.byWire.get(w.id), c.byTag.get(empty.id), c.nets[0].conflict], ["VCC", "VCC", false]);
}

// Links: a net anchor on a power port, port or off-sheet connector resolves to its net.
for (const item of [power, port, offsheet]) {
  const plan = WaffleLinks.anchorPlan(project, {documentId: sheet.id, ownerId: item.id, kind: "net"});
  assert.equal(plan.status, "found", item.kind + " anchors a net link");
  project.linkAnchors = {[plan.anchor.id]: plan.anchor};
  const index = WaffleLinks.fromProject(project), resolved = WaffleLinks.resolve(project, {projectId: project.id, objectId: plan.anchor.id}, index);
  assert.equal(resolved.target?.net, "CLK", item.kind + " link resolves to its net");
}
// Kind names: the history panel and the design diff name a net tag as the schematic does (WaffleSchObjects.LABELS).
{
  const tags = ["A", "B"].map(text => ({...S.make("offsheet", [0, 0], {text}), id: A.id()}));
  assert.equal(WaffleHistoryPanel.summarize([{path: "items", added: [], removed: tags, modified: [], doc: {id: sheet.id}}]).label, "Delete 2 off sheet connectors");
  const before = A.project("Kinds", []), after = JSON.parse(JSON.stringify(before));
  after.documents[0].items.push(tags[0]);
  assert.equal(WaffleDiff.compare(before, after).changes.find(c => c.target.id === tags[0].id)?.target.label, "Off sheet connector A");
  assert.equal(S.kindLabel("offsheet", "title"), "Off Sheet Connector");
}
console.log("PASS net tags: isNetTag, netTagName, connectivity byTag, itemNet, net links on power ports, ports and off-sheet connectors, and their kind names");
