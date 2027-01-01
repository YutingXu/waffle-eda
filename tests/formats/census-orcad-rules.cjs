"use strict";
// The OrCAD census rules (tests/e2e/census-orcad.cjs) can fail. Each case changes one thing of the imported model, or takes
// a loss out of the Import Report, and names the row that must turn from accounted for to lost.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../.."), clone = v => JSON.parse(JSON.stringify(v));
require("../e2e/modules.cjs").load(root);
const C = require("../e2e/census-orcad.cjs"), {uncovered} = require("../e2e/census.cjs");

const open = id => {
  const files = C.FIXTURES.find(f => f.id === id).files.map(file => ({name: path.basename(file), bytes: new Uint8Array(fs.readFileSync(path.join(root, file)))}));
  return {entries: C.census(files), imported: WaffleTranslators.import(files, {name: id, source_rules: "use"})};
};
const boards = Object.fromEntries(C.FIXTURES.map(({id}) => [id, open(id)]));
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
  ["Page/part/property.value", m => { const p = first(m, "part", i => Object.keys(i.parameters || {}).length); p.parameters[Object.keys(p.parameters)[0]] = "other"; }],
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
  ["Page.name", m => { m.documents[0].name = "OTHER"; }],
  ["Page.name", m => { const [a, b] = m.documents; [a.name, b.name] = [b.name, a.name]; }, "orcad-clay"],
  ["Schematic/page.position", m => { m.documents.reverse(); }, "orcad-cutiepi"],
  ["Schematic.name", m => { for (const d of m.documents) d.netScope = "global"; }],
  ["Page/part/pin.net", m => { for (const d of m.documents) d.netScope = "flat"; }, "orcad-clay"],
  ["Page/part/pin.net", m => { const d = m.documents.find(d => d.items.some(i => i.kind === "sheetsymbol")), [a, b] = d.items.filter(i => i.kind === "sheetsymbol").map(s => [s.x + (s.entries[0].side === "right" ? s.w : 0), s.y + s.entries[0].offset]); d.items.push({id: "x", kind: "wire", points: [a, b]}); }, "orcad-clay"],
  ["Page/part.section", m => { for (const p of items(m, "part")) p.link = "same"; }],
  ["Page.width", m => { m.documents[0].schDrawing.width++; }],
  ["Page.pinToPin", m => { m.documents[0].grid = 1; }],
  ["Cache/part view/pin", m => { for (const p of pins(m)) p.number += "x"; }],
  ["Cache/part view/pin.name", m => { pins(m)[0].name += "x"; }],
  ["Cache/part view/pin.name", m => { pins(m).find(p => !p.hidden && !p.hideName).hideName = true; }],
  ["Cache/part view/pin.name", m => { pins(m).find(p => !p.hidden && !p.hideNumber).hideNumber = true; }],
  ["Page/part/pin.net", m => { for (const d of m.documents) d.items = d.items.filter(i => i.kind !== "wire"); }],
  ["Page/part/pin.net", m => { const {items} = m.documents[0], wires = items.filter(i => i.kind === "wire"); for (const w of wires) items.push({id: "x" + w.id, kind: "wire", points: [w.points[0], [0, 0]]}); }],
  ["Page/block", m => { first(m, "sheetsymbol").name = "OTHER"; }, "orcad-clay"],
  ["Page/block.contentsView", m => { const [a, b] = items(m, "sheetsymbol"); a.sheet = b.sheet; }, "orcad-clay"],
  ["Page/block/pin", m => { first(m, "sheetsymbol").entries[0].offset += 2.54; }, "orcad-clay"],
  ["Page/block/symbol/pin", m => { first(m, "sheetsymbol").entries[0].name = "OTHER"; }, "orcad-clay"],
  ["Page/block/symbol/pin.type", m => { first(m, "sheetsymbol").entries.find(e => e.io !== "unspecified").io = "unspecified"; }, "orcad-clay"],
  ["Page/block/symbol.x2", m => { first(m, "sheetsymbol").w += 2.54; }, "orcad-clay"],
  ["Occurrences/part", m => { first(m, "part", p => p.ref === "L7").ref = "L70"; }, "orcad-clay"],
  ["Occurrences/part/property.value", m => { first(m, "part", p => p.ref === "L7").parameters.Manufacturer = "ACME"; }, "orcad-clay"],
  ["Occurrences/title block/property.value", m => { m.documents[1].parameters["Page Number"] = "99"; }, "orcad-clay"],
  ["Page/title block/display.name", m => { first(m, "label", i => / 20\d\d$/.test(i.text)).text = "Friday, January 01, 2021"; }, "orcad-clay"],
  ["Occurrences/part", (m, i) => silence(i, /Its sheets are in/), "orcad-clay-top"],
  ["Cache/part view/pin.type", m => { pins(m)[0].electrical = 9; }],
  ["Cache/part view/pin.shape", m => { pins(m)[0].inverted = true; }],
  ["Cache/part view/pin.startX", m => { for (const p of pins(m)) p.length += 1; }],
  ["Page/part/pin/display", m => { for (const p of pins(m)) { delete p.hideName; delete p.hideNumber; } }],
  ["Cache/part view/line", m => { for (const s of shapes(m)) if (!s.closed && s.points) s.points[0][0] += .5; }],
  ["Cache/part view/rectangle.width", m => { for (const s of shapes(m)) s.width = 2; }],
  ["Cache/part view/rectangle.fill", m => { for (const s of shapes(m)) s.fill = true; }],
  ["Cache/part view/text", m => { for (const s of shapes(m)) if (s.text) s.text += "x"; }],
  ["Page/part/property.value", m => { for (const d of m.library) d.footprintName = "OTHER"; }],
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
// The fixtures have few placements that say something else than their page, so here are some, for the app and for the census:
// in the tree of the top design, a part of one block has a value, a property and pin numbers of its own, while a part with the
// same id in another block has not, and two parts are the sections of one package. The block WiFi opens the sheet of BUZZER once
// more: one part of it has no designator there, and the others have their own. A right import passes.
boards.placed = (() => {
  const records = WaffleOrcadRecords, VALUES = [["Value", "late"], ["Maker", "ACME"]], changes = [["BATTERY_CHARGER", 72, VALUES, ["2", "1"]], ["BUZZER", 174, [], ["3", "4"], "R9"], ["BUZZER", 158, [], [], "R9"]];
  const again = ref => ({"": "R70", R9: "R19", R8: ""})[ref] ?? ref + "0";
  const second = d => d.name === "RESISTOR" && d.devices.length === 1;
  globalThis.WaffleOrcadRecords = {...records, open: (...args) => {
    const design = records.open(...args), blocks = design.page(design.root, design.root.pages[0], () => {}).parts.filter(p => p.block);
    return {...design, page: (...names) => {
      const page = design.page(...names), [from, to] = ["BUZZER", "WiFi"].map(ref => page.parts.find(p => p.ref === ref)); if (to) Object.assign(to, {file: from.file, schematic: from.schematic});
      return page;
    }, occurrences: () => {
      const tree = design.occurrences();
      for (const [ref, id, values, numbers, name] of changes) { const block = blocks.find(b => b.ref === ref); if (block) Object.assign(tree.children.find(o => o.of === block.id).children.find(o => o.of === id), {...(name && {ref: name}), values, numbers: new Map(numbers.map((n, i) => [i, n]))}); }
      const [from, to] = ["BUZZER", "WiFi"].map(ref => tree.children.find(o => o.of === blocks.find(b => b.ref === ref)?.id)); if (to) Object.assign(to, {...from, of: to.of, ref: to.ref, children: from.children.map(o => ({...o, ref: again(o.ref)}))});
      return tree;
    }, package: (...names) => { const pack = design.package(...names), [first] = pack?.devices || []; return pack && second({name: names[1], devices: pack.devices}) ? {...pack, devices: [{...first, unit: "A"}, {...first, unit: "B", pins: first.pins.map((p, i) => ({...p, number: String(i + 3)}))}]} : pack; }};
  }};
  try {
    const {entries, imported} = open("orcad-clay"), all = kind => entries.filter(e => e.kind === kind);
    const add = (kind, parent, fields, extra) => { const e = {kind, id: kind + "#new" + entries.length, fields, extra: {file: parent.extra.file, parent, kids: [], ...extra}}; parent.extra.kids.push(e); entries.push(e); if (kind.endsWith("/property")) (parent.extra.props ||= new Map()).set(fields.name, fields.value); return e; };
    const blockOf = ref => all("Page/block").find(b => b.fields.reference === ref), insideOf = ref => all("Occurrences/part").find(o => o.fields.object === blockOf(ref).fields.id && o.extra.parent.kind === "Occurrences" && o.extra.file === blockOf(ref).extra.file);
    for (const [ref, id, values, numbers, name] of changes) {
      const inside = insideOf(ref), o = inside.extra.kids.find(k => k.fields.object === id && k.kind === "Occurrences/part");
      if (name) o.fields.designator = name;
      for (const [name, value] of values) add("Occurrences/part/property", o, {name, value});
      o.extra.kids = o.extra.kids.filter(k => k.kind !== "Occurrences/part/pin");
      numbers.forEach((value, position) => add("Occurrences/part/pin/property", add("Occurrences/part/pin", o, {id: 0, position}), {name: "Number", value}));
    }
    const under = e => [e, ...e.extra.kids.flatMap(under)], from = insideOf("BUZZER"), to = insideOf("WiFi"), old = new Set(to.extra.kids.flatMap(under));
    const copy = (e, parent) => { const made = add(e.kind, parent, {...e.fields}, {props: new Map()}); if (e.kind === "Occurrences/part") Object.assign(made.fields, {designator: again(e.fields.designator || e.fields.reference), reference: ""}); for (const k of e.extra.kids) copy(k, made); };
    to.extra.kids = []; for (const k of from.extra.kids) copy(k, to);
    Object.assign(blockOf("WiFi").fields, {contentsLibrary: blockOf("BUZZER").fields.contentsLibrary, contentsView: blockOf("BUZZER").fields.contentsView});
    entries.splice(0, entries.length, ...entries.filter(e => !old.has(e)));
    for (const pack of all("Cache/package")) if (second({name: pack.fields.name, devices: pack.extra.devices})) {
      const [one] = pack.extra.devices, two = add("Cache/package/section", pack, {...one.fields, unit: "B"}, {index: 1, props: new Map()}); one.fields.unit = "A"; pack.extra.devices.push(two);
      two.extra.pins = one.extra.pins.map((p, i) => add("Cache/package/section/pin", two, {...p.fields, number: String(i + 3)}, {position: i + 1}));
    }
    return {entries, imported};
  } finally { globalThis.WaffleOrcadRecords = records; }
})();
assert.deepEqual(failing(boards.placed), [], "what a placement says of a part is what the census expects");
{
  const {entries, imported} = boards.placed, {model} = imported, late = first(model, "part", p => p.value === "late");
  const change = edit => { const copy = clone(imported), part = first(copy.model, "part", p => p.id === late.id); edit(part, copy.model, copy); return failing({entries, imported: copy}); };
  const wrong = (row, edit) => assert.ok(change(edit).includes(row), row + " fails after " + edit);
  const page = entries.find(e => e.kind === "Page/part" && e.extra.file.startsWith("LM3658") && e.fields.id === 72);
  wrong("Page/part.value", part => { part.value = page.fields.value; });
  wrong("Occurrences/part/property.value", part => { part.value = page.fields.value; });
  wrong("Occurrences/part/property.value", part => { delete part.parameters.Maker; });
  wrong("Page/part.value", (part, m, i) => silence(i, /does not show/));
  wrong("Page/part.value", (part, m) => { first(m, "part", p => p.value.startsWith("TPS61201")).value = "late"; });
  wrong("Occurrences/part/pin/property.value", (part, m) => { const d = m.library.find(d => d.id === part.def); for (const p of d.symbol.pins) p.number = {1: "2", 2: "1"}[p.number] || p.number; });
  wrong("Page/part.section", (part, m) => { first(m, "part", p => p.unit === 2).unit = 1; });
  wrong("Page/part.section", (part, m) => { first(m, "part", p => p.unit === 2).link += "x"; });
  const twice = items(model, "part").filter(p => p.instanceRefs), refs = twice.map(p => Object.values(p.instanceRefs).join()).sort();
  assert.equal(refs.length, 5); assert.ok(refs.every(r => !r.startsWith(",") && !r.endsWith(",") && r.includes(",")), "each placement has a designator of its own: " + refs);
  const swap = p => { const [a, b] = Object.keys(p.instanceRefs); [p.instanceRefs[a], p.instanceRefs[b]] = [p.instanceRefs[b], p.instanceRefs[a]]; };
  for (const row of ["Page/part", "Occurrences/part"]) for (const {id} of twice) wrong(row, (part, m) => swap(first(m, "part", p => p.id === id)));
}
// A record that the reader finds and no rule knows is not passed over.
const strange = {kind: "Page/new record", id: "1", fields: {size: 1}, extra: {parent: null, kids: []}};
assert.ok(failing({...boards["orcad-beesafe"], entries: [...boards["orcad-beesafe"].entries, strange]}).some(id => id.startsWith(strange.kind)), "an unknown record fails");

assert.deepEqual(uncovered(JSON.parse(fs.readFileSync(path.join(root, "app/translators.json"), "utf8"))), []);
assert.deepEqual(uncovered([{id: "new", group: "design", adapter: {import: "design"}}]), ["new"], "a new design format needs a census");
console.log("OrCAD census rules: each rule fails on the loss it is for");
