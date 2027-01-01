"use strict";
// The OrCAD census rules (tests/e2e/census-orcad.cjs) can fail. Each case changes one thing of the imported model, or takes
// a loss out of the Import Report, and names the row that must turn from accounted for to lost.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../.."), clone = v => JSON.parse(JSON.stringify(v));
require("../e2e/modules.cjs").load(root);
const C = require("../e2e/census-orcad.cjs"), {uncovered} = require("../e2e/census.cjs");

const boards = Object.fromEntries(C.FIXTURES.map(({id, files: [file]}) => {
  const files = [{name: path.basename(file), bytes: new Uint8Array(fs.readFileSync(path.join(root, file)))}];
  return [id, {entries: C.census(files), imported: WaffleTranslators.import(files, {name: id, source_rules: "use"})}];
}));
const failing = ({entries, imported}) => C.account(entries, imported).filter(r => !r.pass).map(r => r.id);
for (const [id, board] of Object.entries(boards)) assert.deepEqual(failing(board), [], id + " is accounted for");

const items = (m, kind) => m.documents.flatMap(d => d.items).filter(i => i.kind === kind), first = (m, kind, test = () => true) => items(m, kind).find(test);
const pins = m => m.library.flatMap(d => d.symbol.pins), shapes = m => m.library.flatMap(d => d.symbol.shapes);
const CASES = [
  ["Page/wire", m => { first(m, "wire").points[0][0] += .5; }],
  ["Page/wire", m => { const d = m.documents[0]; d.items.splice(d.items.findIndex(i => i.kind === "wire"), 1); }],
  ["Page/wire.dots", m => { for (const d of m.documents) d.items = d.items.filter(i => i.kind !== "junction"); }],
  ["Page/wire.color", m => { first(m, "wire").schPaint = {ink: "#123456"}; }],
  ["Page/wire.width", m => { first(m, "wire").schPaint = {width: .7}; }],
  ["Page/wire/label", m => { first(m, "netlabel").text += "X"; }, "orcad-cutiepi"],
  ["Page/wire/label.x", m => { first(m, "netlabel").x += .5; }, "orcad-cutiepi"],
  ["Page/wire/label.rotation", m => { first(m, "netlabel").angle += 90; }, "orcad-cutiepi"],
  ["Page/wire/label.font", m => { first(m, "netlabel", i => i.schPaint).schPaint.bold = true; }, "orcad-cutiepi"],
  ["Page/part", m => { first(m, "part").ref = "ZZ9"; }],
  ["Page/part.value", m => { first(m, "part").value = "other"; }],
  ["Page/part.rotation", m => { first(m, "part").angle += 90; }],
  ["Page/part.mirror", m => { const p = first(m, "part"); p.mirror = !p.mirror; }],
  ["Page/part.x", m => { first(m, "part").x += 12.7; }],
  ["Page/part/pin", m => { first(m, "part").x += .5; }],
  ["Page/part/pin.flagged", m => { for (const d of m.documents) d.items = d.items.filter(i => i.kind !== "noerc"); }],
  ["Page/part/property", m => { const p = first(m, "part", i => Object.keys(i.parameters || {}).length); p.parameters[Object.keys(p.parameters)[0]] = "other"; }],
  ["Page/part/display.x", m => { first(m, "part", i => i.showRef).refAt[0] += 1; }],
  ["Page/part/display.font", m => { first(m, "part", i => i.showRef).schPaint.ref.size *= 2; }],
  ["Page/part/display.rotation", m => { first(m, "part", i => i.showRef).schPaint.ref.baseline = "middle"; }],
  ["Page/part/display", m => { first(m, "part", i => i.showRef).showRef = false; }],
  ["Page/power symbol", m => { first(m, "power").text = "OTHER"; }],
  ["Page/power symbol.rotation", m => { const p = first(m, "power"); p.direction = (p.direction + 1) % 4; }],
  ["Page/power symbol.name", m => { const p = first(m, "power"); p.showName = !p.showName; }],
  ["Page/off-page connector.wire", m => { first(m, "offsheet").x += 2.54; }],
  ["Page/port.type", m => { first(m, "port").io = "unspecified"; }],
  ["Page/title block/property", m => { delete m.documents[0].parameters.Title; }],
  ["Page/title block/display.name", m => { first(m, "label", i => i.text === "A4").text = "A3"; }],
  ["Page/graphic.color", m => { delete first(m, "graphic", i => i.schPaint?.ink).schPaint.ink; }],
  ["Page/graphic/object/line.width", m => { first(m, "graphic", i => i.schPaint?.ink).width = 2; }],
  ["Page.width", m => { m.documents[0].schDrawing.width++; }],
  ["Page.pinToPin", m => { m.documents[0].grid = 1; }],
  ["Cache/part view/pin", m => { for (const p of pins(m)) p.number += "x"; }],
  ["Cache/part view/pin.name", m => { pins(m)[0].name += "x"; }],
  ["Cache/part view/pin.type", m => { pins(m)[0].electrical = 9; }],
  ["Cache/part view/pin.shape", m => { pins(m)[0].inverted = true; }],
  ["Cache/part view/pin.startX", m => { for (const p of pins(m)) p.length += 1; }],
  ["Page/part/pin/display", m => { for (const p of pins(m)) { delete p.hideName; delete p.hideNumber; } }],
  ["Cache/part view/line", m => { for (const s of shapes(m)) if (!s.closed && s.points) s.points[0][0] += .5; }],
  ["Cache/part view/rectangle.width", m => { for (const s of shapes(m)) s.width = 2; }],
  ["Cache/part view/rectangle.fill", m => { for (const s of shapes(m)) s.fill = true; }],
  ["Cache/part view/text", m => { for (const s of shapes(m)) if (s.text) s.text += "x"; }],
  ["Page/part/property", m => { for (const d of m.library) d.footprintName = "OTHER"; }],
  ["Cache/package/section/pin.group", m => { pins(m)[0].swapGroup = "3"; }],
  ["Cache/title block symbol/text", m => { for (const t of items(m, "label")) t.text += "."; }],
  // A loss that the Import Report no longer names.
  ["Page.zonesX", (m, i) => silence(i, /zones/)],
  ["Page/power symbol.symbol", (m, i) => silence(i, /Waffle's own symbol/)],
  ["Cache/part view/pin/display.font", (m, i) => silence(i, /Waffle's own places/)],
  ["Cache/part view/pin/property", (m, i) => silence(i, /properties of its pins/), "orcad-cutiepi"],
  ["Page/part/extension 2", (m, i) => silence(i, /mark on its designator/), "orcad-cutiepi"],
  ["Text", (m, i) => silence(i, /alphabet/), "orcad-cutiepi"]
];
function silence(imported, reason) { for (const k of imported.report.kinds) for (const r of k.references || []) if (reason.test(r.reason)) { r.status = "kept"; delete r.reason; } }
for (const [row, change, id = "orcad-beesafe"] of CASES) {
  const imported = clone(boards[id].imported);
  change(imported.model, imported);
  assert.ok(failing({...boards[id], imported}).includes(row), row + " fails after " + change);
}
// A record that the reader finds and no rule knows is not passed over.
const strange = {kind: "Page/new record", id: "1", fields: {size: 1}, extra: {parent: null, kids: []}};
assert.ok(failing({...boards["orcad-beesafe"], entries: [...boards["orcad-beesafe"].entries, strange]}).some(id => id.startsWith(strange.kind)), "an unknown record fails");

assert.deepEqual(uncovered(JSON.parse(fs.readFileSync(path.join(root, "app/translators.json"), "utf8"))), []);
assert.deepEqual(uncovered([{id: "new", group: "design", adapter: {import: "design"}}]), ["new"], "a new design format needs a census");
console.log("OrCAD census rules: each rule fails on the loss it is for");
