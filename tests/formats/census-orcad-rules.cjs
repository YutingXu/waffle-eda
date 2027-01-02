"use strict";
// The OrCAD census rules (tests/e2e/census-orcad.cjs) can fail. Each case changes one thing of the imported model, or takes
// a loss out of the Import Report, and names the row that must turn from accounted for to lost.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../.."), clone = typeof structuredClone === "function" ? structuredClone : v => JSON.parse(JSON.stringify(v));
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
  ["Cache/part view/text", m => { shapes(m).find(s => s.text === "SEL=1:D<->HSD2").y += 2; }, "orcad-cutiepi"],
  ["Page/graphic/object/text", m => { first(m, "label", i => i.text.startsWith("Imax =")).y += 2; }, "orcad-clay"],
  ["Page/part/property.value", m => { for (const d of m.library) d.footprintName = "OTHER"; }],
  ["Cache/package/section/pin.group", m => { pins(m)[0].swapGroup = "3"; }],
  ["Cache/title block symbol/text", m => { for (const t of items(m, "label")) t.text += "."; }],
  // Disconnecting ALL pins of a 2-pin net (both have net === undefined) must still fail Page/part/pin.net.
  ["Page/part/pin.net", m => {
    const compile = () => WaffleHierarchy.compile(Object.assign(Waffle.project("t", []), {documents: m.documents, library: m.library}), {scope: m.documents[0].netScope, defs: new Map(m.library.map(d => [d.id, d]))}).nets;
    const net = compile().find(n => n.name === "N24064");
    assert.equal(net.pins.length, 2);
    const pts = net.pins.map(p => p.pin.at);
    for (const d of m.documents) d.items = d.items.filter(i => i.kind !== "wire" || !i.points.some(q => pts.some(p => Math.hypot(q[0] - p[0], q[1] - p[1]) < 1e-2)));
    const after = compile();
    for (const p of net.pins) assert.equal(after.find(n => n.pins.some(q => q.part.ref === p.part.ref && q.pin.number === p.pin.number)), undefined);
  }],
  // A loss that the Import Report no longer names.
  ["Page.zonesX", (m, i) => silence(i, /zones/)],
  ["Page/power symbol.symbol", (m, i) => silence(i, /Waffle's own symbol/)],
  // Only 1 of N users of a shared Cache/* definition reporting a loss must NOT mask the unreported users.
  ["Cache/power symbol", (m, i) => {
    const refs = i.report.kinds.find(k => k.kind === "Power symbol").references.filter(r => /\/Power symbol GND \d+$/.test(r.source?.object || ""));
    assert.ok(refs.length > 1);
    for (const r of refs.slice(1)) { r.status = "kept"; delete r.reason; }
  }],
  ["Cache/part view/polygon.fill", (m, i) => {
    const refs = i.report.kinds.find(k => k.kind === "Part").references.filter(r => /fill is drawn in the colour/.test(r.reason || ""));
    assert.ok(refs.length > 1);
    for (const r of refs.slice(1)) r.reason = "Its colour is not kept.";
  }],
  ["Cache/part view/pin/display.font", (m, i) => silence(i, /Waffle's own places/)],
  ["Cache/part view/pin/property", (m, i) => silence(i, /properties of its pins/), "orcad-cutiepi"],
  ["Page/part/extension 2", (m, i) => silence(i, /mark on its designator/), "orcad-cutiepi"],
  ["Text", (m, i) => silence(i, /alphabet/), "orcad-cutiepi"],
  // Symbol library (.OLB) census rules: packages, views, pins, shapes, parameters, alternates, and power symbols.
  ["Packages/package", m => { m.library.shift(); }, "orcad-clay-olb"],
  ["Packages/package.name", m => { m.library[0].name = "OTHER"; }, "orcad-clay-olb"],
  ["Packages/package.prefix", m => { m.library.find(d => d.prefix).prefix = "ZZ"; }, "orcad-clay-olb"],
  [["Packages/part view/pin", "Packages/package/section/pin"], m => { for (const p of pins(m)) p.number += "x"; }, "orcad-clay-olb"],
  ["Packages/part view/pin.name", m => { pins(m)[0].name += "x"; }, "orcad-clay-olb"],
  ["Packages/part view/pin.type", m => { pins(m)[0].electrical = 9; }, "orcad-clay-olb"],
  ["Packages/part view/pin.startX", m => { for (const p of pins(m)) p.length += 1; }, "orcad-clay-olb"],
  ["Packages/part view/line", m => { for (const s of shapes(m)) if (!s.closed && s.points) s.points[0][0] += .5; }, "orcad-clay-olb"],
  ["Packages/part view/property", m => { delete m.library.find(d => d.parameters?.WATTS).parameters.WATTS; }, "orcad-clay-olb"],
  ["Packages/package.footprint", m => { m.library.find(d => d.footprintName).footprintName = "OTHER"; }, "orcad-beesafe-olb"],
  ["Packages/part cell.views", m => { for (const d of m.library) delete d.symbol.alternate; }, "orcad-beesafe-olb"],
  ["Packages/part view/text", m => { for (const s of shapes(m)) if (s.text) s.text += "x"; }, "orcad-beesafe-olb"],
  ["Packages/part view/pin/display.font", (m, i) => silence(i, /Waffle's own places/), "orcad-beesafe-olb"],
  ["Symbols/power symbol", m => { m.library.shift(); }, "orcad-power-olb"],
  ["Symbols/power symbol.name", m => { m.library[0].name = "OTHER"; }, "orcad-power-olb"],
  ["Symbols/power symbol/line", m => { for (const s of shapes(m)) if (s.points) s.points[0][0] += .5; }, "orcad-power-olb"],
  ["Symbols/power symbol/pin.hotX", m => { for (const p of pins(m)) p.x += .5; }, "orcad-power-olb"],
  ["Symbols/power symbol/pin.name", m => { for (const p of pins(m)) p.connectTo = "OTHER"; }, "orcad-power-olb"],
  ["Symbols/power symbol/pin.name", m => { for (const d of m.library) for (const p of d.symbol.pins) p.name = d.name; }, "orcad-power-olb"],
  ["Symbols/power symbol/pin.type", m => { for (const p of pins(m)) p.electrical = 4; }, "orcad-power-olb"]
];
function silence(imported, reason) { for (const k of imported.report.kinds) for (const r of k.references || []) if (reason.test(r.reason)) { r.status = "kept"; delete r.reason; } }
for (const [row, change, id = "orcad-beesafe"] of CASES) {
  const imported = clone(boards[id].imported);
  change(imported.model, imported);
  const failed = failing({...boards[id], imported});
  for (const r of Array.isArray(row) ? row : [row]) assert.ok(failed.includes(r), r + " fails after " + change);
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
// A used Cache/part cell with an unreported extra view must fail Cache/part cell.views,
// and pass when imported as alternates (d.symbol.alternate === true).
{
  const {entries, imported} = boards["orcad-beesafe"], cell = entries.find(e => e.kind === "Cache/part cell");
  assert.ok(cell, "beesafe has a Cache/part cell");
  cell.fields.views.push(cell.fields.name + ".Convert");
  try {
    assert.ok(failing({entries, imported}).includes("Cache/part cell.views"), "Cache/part cell.views fails on a used cell with an extra view");
    const records = WaffleOrcadRecords;
    globalThis.WaffleOrcadRecords = {...records, open: (...args) => {
      const design = records.open(...args);
      return {...design, symbol: (lib, name) => design.symbol(lib, name) || (name === cell.fields.name + ".Convert" ? design.symbol(lib, cell.fields.name + ".Normal") : null)};
    }};
    let withAlt;
    try { withAlt = open("orcad-beesafe").imported; }
    finally { globalThis.WaffleOrcadRecords = records; }
    assert.ok(withAlt.model.library.some(d => d.symbol?.alternate), "importer marks alternate symbol when .Convert view exists");
    assert.deepEqual(failing({entries, imported: withAlt}), [], "Cache/part cell.views passes when .Convert is imported as an alternate");
    const withoutAlt = clone(withAlt);
    for (const d of withoutAlt.model.library) delete d.symbol.alternate;
    assert.ok(failing({entries, imported: withoutAlt}).includes("Cache/part cell.views"), "Cache/part cell.views fails again without symbol.alternate");
  } finally { cell.fields.views.pop(); }
}

// Helper for synthetic OrCAD census cases built on orcad-beesafe's first page via a mocked WaffleOrcadRecords.
function withBeesafe(patchDesign, patchEntries) {
  const records = WaffleOrcadRecords;
  let targetPage = null;
  globalThis.WaffleOrcadRecords = {...records, open: (...args) => {
    const design = records.open(...args);
    targetPage = design.root.pages[0];
    return patchDesign(design, targetPage);
  }};
  try {
    const board = open("orcad-beesafe");
    const page = board.entries.find(e => e.kind === "Page" && e.fields.name === targetPage);
    assert.ok(page, "target page entry found: " + targetPage);
    const addEntry = (kind, parent, fields, extra = {}) => {
      const e = {kind, id: kind + "#syn" + board.entries.length, fields, extra: {file: parent ? parent.extra.file : page.extra.file, parent, kids: [], ...extra}};
      parent?.extra.kids.push(e); board.entries.push(e);
      return e;
    };
    patchEntries(board.entries, addEntry, page);
    return board;
  } finally { globalThis.WaffleOrcadRecords = records; }
}

// Multiline text at turns = 2 and turns = 3: census must match import-orcad.js's base = rows.length - 1.
for (const turns of [2, 3]) {
  const board = withBeesafe(
    (design, targetPage) => ({...design, page: (f, name, ...rest) => {
      const p = design.page(f, name, ...rest);
      if (name === targetPage) p.graphics.push({kind: "text", a: [100, 100], b: [110, 110], at: [100, 100], font: 1, colour: 48, turns, text: "Top line\nBottom line"});
      return p;
    }}),
    (entries, add, page) => {
      const g = add("Page/graphic", page, {name: "", library: "", symbol: "", id: 990001 + turns, y1: 100, x1: 100, y2: 110, x2: 110, x: 100, y: 100, color: 48, rotation: turns, mirror: 0, unusedTransform: 0, typeEcho: 2, unknownByte: 0, symbolKind: 2});
      const obj = add("Page/graphic/object", g, {name: "", library: "", color: 48, x1: 0, y1: 0, x2: 0, y2: 0});
      add("Page/graphic/object/text", obj, {x1: 100, y1: 100, x2: 110, y2: 110, x: 100, y: 100, font: 1, unknownHighFont: 0, text: "Top line\nBottom line"}, {drawing: "text"});
    }
  );
  assert.deepEqual(failing(board), [], "multiline text at turns=" + turns + " passes census");
  const bad = clone(board.imported);
  const top = first(bad.model, "label", i => i.text === "Top line");
  assert.ok(top, "imported Top line label at turns=" + turns);
  top.x = 100 * .254; top.y = 100 * .254; // stale base = 0 anchor
  assert.ok(failing({entries: board.entries, imported: bad}).includes("Page/graphic/object/text"), "multiline text at turns=" + turns + " fails when anchored with base=0");
}

// Unwired connector with positive box offset (lo > 0) and reversed box coordinates: span must use up(hi), not up(lo + hi).
for (const [x1, x2] of [[10, 20], [20, 10]]) {
  const symName = "SYN_PWR_" + x1 + "_" + x2;
  const board = withBeesafe(
    (design, targetPage) => ({...design,
      symbol: (lib, name) => name === symName ? {name: symName, library: "", pairs: [], colour: 48, primitives: [], box: [x1, 10, x2, 20], pins: [{pairs: [], bus: false, name: symName, start: [10, 10], hot: [10, 10], shape: 0x20, type: 4, displays: []}], displays: []} : design.symbol(lib, name),
      page: (f, name, ...rest) => {
        const p = design.page(f, name, ...rest);
        if (name === targetPage) p.globals.push({pairs: [], marked: false, name: 0, library: 0, symbol: symName, id: 990100 + x1, box: [200, 200, 210, 210], at: [200, 200], colour: 48, turns: 2, mirror: false, displays: [], wire: 0});
        return p;
      }}),
    (entries, add, page) => {
      const sym = add("Cache/power symbol", null, {name: symName, library: "", color: 48, x1, y1: 10, x2, y2: 20, id: 990100 + x1});
      sym.extra.pins = [add("Cache/power symbol/pin", sym, {name: symName, startX: 10, startY: 10, hotX: 10, hotY: 10, shape: 0x20, unknownWord: 0, type: 4, typeEcho: 0, unknownA: 0, unknownB: 0, unknownC: 0, bus: 0}, {position: 1})];
      add("Page/power symbol", page, {name: "", library: "", symbol: symName, id: 990100 + x1, y1: 200, x1: 200, y2: 210, x2: 210, x: 200, y: 200, color: 48, rotation: 2, mirror: 0, unusedTransform: 0, typeEcho: 37, unknownByte: 0, symbolKind: 33, wire: 0, onBus: 0});
    }
  );
  assert.deepEqual(failing(board), [], "unwired connector span with box [" + x1 + ", " + x2 + "] passes census");
  const bad = clone(board.imported);
  first(bad.model, "power", i => i.text === symName).x += 10 * .254; // stale up(lo + hi) shift
  assert.ok(failing({entries: board.entries, imported: bad}).includes("Page/power symbol.x"), "unwired connector fails Page/power symbol.x on stale span shift");
}

// Pictures: valid Page/graphic picture, rotated/mirrored title block picture, and undrawn pictures.
const validDib = (() => {
  const b = new Uint8Array(44), v = new DataView(b.buffer);
  v.setUint32(0, 40, true); v.setInt32(4, 1, true); v.setInt32(8, 1, true);
  v.setUint16(12, 1, true); v.setUint16(14, 24, true);
  b.set([0x10, 0x80, 0xf0, 0x00], 40);
  return b;
})();
const corruptDib = new Uint8Array([1, 2, 3, 4]);
// 1. Valid Page/graphic picture.
{
  const board = withBeesafe(
    (design, targetPage) => ({...design, page: (f, name, ...rest) => {
      const p = design.page(f, name, ...rest);
      if (name === targetPage) p.graphics.push({kind: "bitmap", a: [100, 100], b: [140, 130], data: validDib, turns: 0, colour: 48});
      return p;
    }}),
    (entries, add, page) => {
      const g = add("Page/graphic", page, {name: "", library: "", symbol: "", id: 990201, y1: 100, x1: 100, y2: 130, x2: 140, x: 100, y: 100, color: 48, rotation: 0, mirror: 0, unusedTransform: 0, typeEcho: 2, unknownByte: 0, symbolKind: 2});
      const obj = add("Page/graphic/object", g, {name: "", library: "", color: 48, x1: 0, y1: 0, x2: 0, y2: 0});
      add("Page/graphic/object/picture", obj, {x1: 100, y1: 100, x2: 140, y2: 130, rasterX: 0, rasterY: 0, pixelWidth: 1, pixelHeight: 1, data: validDib}, {drawing: "picture"});
    }
  );
  assert.deepEqual(failing(board), [], "valid Page/graphic picture passes census");
  for (const [row, edit] of [
    ["Page/graphic/object/picture", m => { first(m, "image").w += 1; }],
    ["Page/graphic/object/picture", m => { first(m, "image").h += 1; }],
    ["Page/graphic/object/picture.data", m => { first(m, "image").src = "not-a-data-url"; }]
  ]) {
    const bad = clone(board.imported); edit(bad.model);
    assert.ok(failing({entries: board.entries, imported: bad}).includes(row), row + " fails after " + edit);
  }
}
// 2. Rotated and mirrored title block pictures.
for (const {rotation, mirror} of [{rotation: 1, mirror: 0}, {rotation: 0, mirror: 1}]) {
  const tbSym = "SYN_TB_PIC_" + rotation + "_" + mirror;
  const board = withBeesafe(
    (design, targetPage) => ({...design,
      symbol: (lib, name) => name === tbSym ? {name: tbSym, library: "", pairs: [], colour: 48, primitives: [{kind: "bitmap", a: [10, 10], b: [50, 40], data: validDib}], box: [0, 0, 100, 100], pins: [], displays: []} : design.symbol(lib, name),
      page: (f, name, ...rest) => {
        const p = design.page(f, name, ...rest);
        if (name === targetPage) p.titleBlocks.push({pairs: [], marked: false, name: 0, library: 0, symbol: tbSym, id: 990300 + rotation * 2 + mirror, box: [0, 0, 100, 100], at: [300, 300], colour: 48, turns: rotation, mirror: !!mirror, displays: [], count: 0, number: 0});
        return p;
      }}),
    (entries, add, page) => {
      const sym = add("Cache/title block symbol", null, {name: tbSym, library: "", color: 48, x1: 0, y1: 0, x2: 100, y2: 100, id: 990300 + rotation * 2 + mirror});
      add("Cache/title block symbol/picture", sym, {x1: 10, y1: 10, x2: 50, y2: 40, rasterX: 0, rasterY: 0, pixelWidth: 1, pixelHeight: 1, data: validDib}, {drawing: "picture"});
      add("Page/title block", page, {name: tbSym, library: "", symbol: tbSym, id: 990300 + rotation * 2 + mirror, y1: 0, x1: 0, y2: 100, x2: 100, x: 300, y: 300, color: 48, rotation, mirror, unusedTransform: 0, typeEcho: 65, unknownByte: 0, symbolKind: 64, keepInCorner: 1, pageCount: 0, pageNumber: 0}, {props: new Map()});
    }
  );
  assert.deepEqual(failing(board), [], "rotated/mirrored title block picture (r=" + rotation + ", m=" + mirror + ") passes census");
  const unsaid = clone(board.imported); silence(unsaid, /rotated or mirrored picture is drawn upright/);
  assert.ok(failing({entries: board.entries, imported: unsaid}).includes("Cache/title block symbol/picture.data"), "silencing upright warning fails rotated/mirrored picture.data");
  const badSrc = clone(board.imported); first(badSrc.model, "image").src = "bad";
  assert.ok(failing({entries: board.entries, imported: badSrc}).includes("Cache/title block symbol/picture.data"), "corrupt src still fails picture.data even with upright warning");
}
// 3. Undrawn pictures (dropped Page/graphic picture and approximated title block picture).
{
  const dropped = withBeesafe(
    (design, targetPage) => ({...design, page: (f, name, ...rest) => {
      const p = design.page(f, name, ...rest);
      if (name === targetPage) p.graphics.push({kind: "bitmap", a: [100, 100], b: [140, 130], data: corruptDib, turns: 0, colour: 48});
      return p;
    }}),
    (entries, add, page) => {
      const g = add("Page/graphic", page, {name: "", library: "", symbol: "", id: 990401, y1: 100, x1: 100, y2: 130, x2: 140, x: 100, y: 100, color: 48, rotation: 0, mirror: 0, unusedTransform: 0, typeEcho: 2, unknownByte: 0, symbolKind: 2});
      const obj = add("Page/graphic/object", g, {name: "", library: "", color: 48, x1: 0, y1: 0, x2: 0, y2: 0});
      add("Page/graphic/object/picture", obj, {x1: 100, y1: 100, x2: 140, y2: 130, rasterX: 0, rasterY: 0, pixelWidth: 1, pixelHeight: 1, data: corruptDib}, {drawing: "picture"});
    }
  );
  assert.deepEqual(failing(dropped), [], "undrawn Page/graphic picture passes census when dropped in report");
  const unsaidDrop = clone(dropped.imported); silence(unsaidDrop, /Pictures of this type are not imported/);
  assert.ok(failing({entries: dropped.entries, imported: unsaidDrop}).includes("Page/graphic/object/picture"), "silencing dropped picture report fails Page/graphic/object/picture");

  const tbSym = "SYN_TB_UNDRAWN";
  const approx = withBeesafe(
    (design, targetPage) => ({...design,
      symbol: (lib, name) => name === tbSym ? {name: tbSym, library: "", pairs: [], colour: 48, primitives: [{kind: "line", a: [0, 0], b: [100, 0], style: 0, width: 0}, {kind: "bitmap", a: [10, 10], b: [50, 40], data: corruptDib}], box: [0, 0, 100, 100], pins: [], displays: []} : design.symbol(lib, name),
      page: (f, name, ...rest) => {
        const p = design.page(f, name, ...rest);
        if (name === targetPage) p.titleBlocks.push({pairs: [], marked: false, name: 0, library: 0, symbol: tbSym, id: 990402, box: [0, 0, 100, 100], at: [300, 300], colour: 48, turns: 0, mirror: false, displays: [], count: 0, number: 0});
        return p;
      }}),
    (entries, add, page) => {
      const sym = add("Cache/title block symbol", null, {name: tbSym, library: "", color: 48, x1: 0, y1: 0, x2: 100, y2: 100, id: 990402});
      add("Cache/title block symbol/line", sym, {x1: 0, y1: 0, x2: 100, y2: 0, style: 0, width: 0}, {drawing: "line"});
      add("Cache/title block symbol/picture", sym, {x1: 10, y1: 10, x2: 50, y2: 40, rasterX: 0, rasterY: 0, pixelWidth: 1, pixelHeight: 1, data: corruptDib}, {drawing: "picture"});
      add("Page/title block", page, {name: tbSym, library: "", symbol: tbSym, id: 990402, y1: 0, x1: 0, y2: 100, x2: 100, x: 300, y: 300, color: 48, rotation: 0, mirror: 0, unusedTransform: 0, typeEcho: 65, unknownByte: 0, symbolKind: 64, keepInCorner: 1, pageCount: 0, pageNumber: 0}, {props: new Map()});
    }
  );
  assert.deepEqual(failing(approx), [], "undrawn title block picture passes census when approximated in report");
  const unsaidApprox = clone(approx.imported); silence(unsaidApprox, /Pictures of this type are not imported/);
  assert.ok(failing({entries: approx.entries, imported: unsaidApprox}).includes("Cache/title block symbol/picture"), "silencing approximated picture report fails Cache/title block symbol/picture");
}

// Orphan Occurrences/part/pin/property (t.missing): neither name nor value is held or throws.
{
  const {entries, imported} = boards["orcad-beesafe"], occRoot = entries.find(e => e.kind === "Occurrences");
  const orphanPart = {kind: "Occurrences/part", id: "Occurrences/part#orphan", fields: {id: 999991, object: 999991, contents: "", reference: "U999", designator: ""}, extra: {file: occRoot.extra.file, parent: occRoot, kids: [], props: new Map()}};
  const orphanPin = {kind: "Occurrences/part/pin", id: "Occurrences/part/pin#orphan", fields: {id: 999992, position: 0}, extra: {file: occRoot.extra.file, parent: orphanPart, kids: [], props: new Map()}};
  const orphanProp = {kind: "Occurrences/part/pin/property", id: "Occurrences/part/pin/property#orphan", fields: {name: "Number", value: "1"}, extra: {file: occRoot.extra.file, parent: orphanPin, kids: []}};
  orphanPart.extra.kids.push(orphanPin); orphanPin.extra.kids.push(orphanProp);
  const rows = C.account([...entries, orphanPart, orphanPin, orphanProp], imported);
  const row = id => rows.find(r => r.id === id);
  assert.equal(row("Occurrences/part/pin/property").pass, false, "orphan pin property fails object row");
  assert.equal(row("Occurrences/part/pin/property.name").metric.held, 0, "orphan pin property name is not falsely held");
  assert.equal(row("Occurrences/part/pin/property.name").metric.unplaced, 1, "orphan pin property name is unplaced");
  assert.equal(row("Occurrences/part/pin/property.value").metric.unplaced, 1, "orphan pin property value is cleanly unplaced without throwing");
  assert.ok(!row("Occurrences/part/pin/property.value").detail.some(d => /check failed/.test(d)), "orphan pin property value does not throw");
}

// Partitioning ctx.users by definition kind: an unused Cache/part cell with the same name/library as a used Cache/power symbol stays unused.
{
  const {entries, imported} = boards["orcad-beesafe"], usedPower = entries.find(e => e.kind === "Page/power symbol");
  assert.ok(usedPower, "beesafe has a used power symbol");
  const unusedCell = {kind: "Cache/part cell", id: "Cache/part cell#collision", fields: {name: usedPower.fields.symbol, library: usedPower.fields.library, views: [usedPower.fields.symbol + ".Other"], id: 999993}, extra: {file: usedPower.extra.file, parent: null, kids: []}};
  assert.deepEqual(failing({entries: [...entries, unusedCell], imported}), [], "unused Cache/part cell does not collide with used Cache/power symbol of the same name");
}

// Rotated and mirrored multiline Cache/title block symbol/text: census matches originAnchored (base = 0, align = mirror ? right : left, baseline = top).
for (const mirror of [0, 1]) for (const turns of [0, 1, 2, 3]) {
  const tbSym = "SYN_TB_TXT_" + mirror + "_" + turns, id = 990500 + mirror * 4 + turns;
  const board = withBeesafe(
    (design, targetPage) => ({...design,
      symbol: (lib, name) => name === tbSym ? {name: tbSym, library: "", pairs: [], colour: 48, primitives: [{kind: "text", a: [10, 10], b: [60, 40], at: [10, 10], font: 1, colour: 48, turns: 0, text: "Line A\nLine B"}], box: [0, 0, 100, 100], pins: [], displays: []} : design.symbol(lib, name),
      page: (f, name, ...rest) => {
        const p = design.page(f, name, ...rest);
        if (name === targetPage) p.titleBlocks.push({pairs: [], marked: false, name: 0, library: 0, symbol: tbSym, id, box: [0, 0, 100, 100], at: [300, 300], colour: 48, turns, mirror: !!mirror, displays: [], count: 0, number: 0});
        return p;
      }}),
    (entries, add, page) => {
      const sym = add("Cache/title block symbol", null, {name: tbSym, library: "", color: 48, x1: 0, y1: 0, x2: 100, y2: 100, id});
      add("Cache/title block symbol/text", sym, {x1: 10, y1: 10, x2: 60, y2: 40, x: 10, y: 10, font: 1, text: "Line A\nLine B"}, {drawing: "text"});
      add("Page/title block", page, {name: tbSym, library: "", symbol: tbSym, id, y1: 0, x1: 0, y2: 100, x2: 100, x: 300, y: 300, color: 48, rotation: turns, mirror, unusedTransform: 0, typeEcho: 65, unknownByte: 0, symbolKind: 64, keepInCorner: 1, pageCount: 0, pageNumber: 0}, {props: new Map()});
    }
  );
  assert.deepEqual(failing(board), [], "title block multiline text passes census for mirror=" + mirror + " turns=" + turns);
  const badAlign = clone(board.imported), txt = items(badAlign.model, "label").find(i => i.text === "Line A");
  txt.schPaint.align = mirror ? "left" : "right";
  assert.ok(failing({entries: board.entries, imported: badAlign}).includes("Cache/title block symbol/text.font"), "wrong align fails Cache/title block symbol/text.font for mirror=" + mirror + " turns=" + turns);
}

// Library (.OLB) aliases and non-power Symbols/* (notApplicable): must fail when missing or unreported.
{
  const {entries, imported} = boards["orcad-beesafe-olb"], design = entries.find(e => e.kind === "Design");
  const targetPkg = entries.find(e => e.kind === "Packages/package").fields.name;
  const aliasEntry = {kind: "Part alias", id: "Part alias#syn", fields: {alias: "SYN_ALIAS", package: targetPkg}, extra: {file: design.extra.file, parent: design, kids: []}};
  assert.ok(failing({entries: [...entries, aliasEntry], imported}).includes("Part alias"), "missing OLB alias fails Part alias");
  const withAlias = clone(imported), baseDef = withAlias.model.library.find(d => d.name === targetPkg);
  const aliasDef = {...clone(baseDef), id: "syn-alias-id", name: "SYN_ALIAS"};
  withAlias.model.library.push(aliasDef);
  (withAlias.provenance.fields ||= []).push({type: "library", id: aliasDef.id, values: {source: {kind: "orcad-olb", file: design.extra.file, entry: "SYN_ALIAS"}}});
  assert.deepEqual(failing({entries: [...entries, aliasEntry], imported: withAlias}), [], "imported OLB alias passes census");
  aliasDef.prefix = "ZZ";
  assert.ok(failing({entries: [...entries, aliasEntry], imported: withAlias}).includes("Part alias.package"), "mismatched OLB alias fails Part alias.package");

  const portSym = {kind: "Symbols/port symbol", id: "Symbols/port symbol#syn", fields: {name: "SYN_PORT", library: "", color: 48, x1: 0, y1: 0, x2: 10, y2: 10}, extra: {file: design.extra.file, parent: null, kids: []}};
  const portLine = {kind: "Symbols/port symbol/line", id: "Symbols/port symbol/line#syn", fields: {x1: 0, y1: 0, x2: 10, y2: 0, style: 0, width: 0}, extra: {file: design.extra.file, parent: portSym, kids: [], drawing: "line"}};
  portSym.extra.kids.push(portLine);
  assert.ok(failing({entries: [...entries, portSym, portLine], imported}).includes("Symbols/port symbol"), "unreported non-power OLB symbol fails census");
  const withPort = clone(imported);
  withPort.report.kinds.push({kind: "Port symbol", status: "notApplicable", reason: "Port symbols are not library parts.", references: [{source: {file: design.extra.file, object: "SYN_PORT"}, status: "notApplicable", reason: "Port symbols are not library parts."}]});
  assert.deepEqual(failing({entries: [...entries, portSym, portLine], imported: withPort}), [], "notApplicable non-power OLB symbol passes census");

  // Report-row kind isolation: a Port symbol notApplicable row for PORT_IN must not mask a missing Package named PORT_IN.
  const portPkgStream = {kind: "Packages", id: "Packages#portin", fields: {stream: "Packages/PORT_IN"}, extra: {file: design.extra.file, parent: null, kids: []}};
  const portPkg = {kind: "Packages/package", id: "Packages/package#portin", fields: {name: "PORT_IN", library: "", prefix: "U", pcbLibrary: "", footprint: ""}, extra: {file: design.extra.file, parent: portPkgStream, kids: [], devices: [], props: new Map()}};
  portPkgStream.extra.kids.push(portPkg);
  const portInSym = {kind: "Symbols/port symbol", id: "Symbols/port symbol#portin", fields: {name: "PORT_IN", library: "", color: 48, x1: 0, y1: 0, x2: 10, y2: 10}, extra: {file: design.extra.file, parent: null, kids: []}};
  const withPortInReport = clone(imported);
  withPortInReport.report.kinds.push({kind: "Port symbol", status: "notApplicable", reason: "Port symbols are not library parts.", references: [{source: {file: design.extra.file, object: "PORT_IN"}, status: "notApplicable", reason: "Port symbols are not library parts."}]});
  assert.ok(failing({entries: [...entries, portPkgStream, portPkg, portInSym], imported: withPortInReport}).includes("Packages/package"), "Port symbol notApplicable row must not mask missing Package of same name");

  // Case-insensitive alias target lookup and Packages/copy outside rule.
  const lowerAlias = {kind: "Part alias", id: "Part alias#lower", fields: {alias: "SYN_ALIAS_LC", package: targetPkg.toLowerCase()}, extra: {file: design.extra.file, parent: design, kids: []}};
  const withLower = clone(imported), lcDef = {...clone(baseDef), id: "syn-alias-lc", name: "SYN_ALIAS_LC"};
  withLower.model.library.push(lcDef);
  (withLower.provenance.fields ||= []).push({type: "library", id: lcDef.id, values: {source: {kind: "orcad-olb", file: design.extra.file, entry: "SYN_ALIAS_LC"}}});
  const copyEntry = {kind: "Packages/copy", id: "Packages/copy#syn", fields: {stream: "Packages/FOO_pDboPackage_Copy_1", bytes: new Uint8Array(4)}, extra: {file: design.extra.file, parent: null, kids: []}};
  assert.deepEqual(failing({entries: [...entries, lowerAlias, copyEntry], imported: withLower}), [], "case-insensitive alias target and Packages/copy pass census");
}

// Strict multi-section .OLB part tagging: body shapes and section-specific pins require exact part tags, while shared pins may omit part.
{
  const {entries, imported} = boards["orcad-power-olb"], file = entries.find(e => e.kind === "Design").extra.file;
  const extraEntries = [];
  const add = (kind, parent, fields, extra = {}) => {
    const e = {kind, id: kind + "#ms" + extraEntries.length, fields, extra: {file, parent, kids: [], props: new Map(), ...extra}};
    parent?.extra.kids.push(e); extraEntries.push(e);
    return e;
  };
  const stream = add("Packages", null, {stream: "Packages/DUAL_OPAMP"});
  add("Packages/part cell", stream, {name: "DUAL_OPAMP", library: "", views: ["DUAL_OPAMP.Normal"]});
  const view = add("Packages/part view", stream, {name: "DUAL_OPAMP.Normal", library: "", color: 48, x1: 0, y1: 0, x2: 20, y2: 20, contentsLibrary: "", contentsView: "", prefix: "U?", value: "", flags: 3, unknownFlags: 0});
  add("Packages/part view/line", view, {x1: 0, y1: 0, x2: 20, y2: 0, style: 0, width: 0}, {drawing: "line"});
  view.extra.pins = [
    add("Packages/part view/pin", view, {name: "IN", startX: 0, startY: 10, hotX: -10, hotY: 10, shape: 0x20, unknownWord: 0, type: 0, typeEcho: 0, unknownA: 0, unknownB: 0, unknownC: 0, bus: 0}, {position: 1}),
    add("Packages/part view/pin", view, {name: "VCC", startX: 10, startY: 0, hotX: 10, hotY: -10, shape: 0x20, unknownWord: 0, type: 7, typeEcho: 7, unknownA: 0, unknownB: 0, unknownC: 0, bus: 0}, {position: 2})
  ];
  const pkg = add("Packages/package", stream, {name: "DUAL_OPAMP", library: "", prefix: "U?", pcbLibrary: "", footprint: ""});
  pkg.extra.devices = [["A", "1"], ["B", "2"]].map(([unit, num], index) => {
    const sec = add("Packages/package/section", pkg, {unit, cell: "DUAL_OPAMP"}, {index});
    sec.extra.pins = [
      add("Packages/package/section/pin", sec, {number: num, group: 0, ignored: 0}, {position: 1}),
      add("Packages/package/section/pin", sec, {number: "8", group: 0, ignored: 0}, {position: 2})
    ];
    return sec;
  });
  const base = clone(imported), msDef = {
    id: "syn-dual-opamp", name: "DUAL_OPAMP", category: "SYMLIB", prefix: "U", value: "DUAL_OPAMP", footprintName: "", parameters: {}, state: "draft", sourceName: file,
    symbol: {
      parts: 2,
      shapes: [
        {points: [[0, 0], [20 * .254, 0]], closed: false, width: .1524, style: "body", part: 1},
        {points: [[0, 0], [20 * .254, 0]], closed: false, width: .1524, style: "body", part: 2}
      ],
      pins: [
        {x: -10 * .254, y: 10 * .254, number: "1", name: "IN", hidden: false, electrical: 0, length: 10 * .254, part: 1},
        {x: -10 * .254, y: 10 * .254, number: "2", name: "IN", hidden: false, electrical: 0, length: 10 * .254, part: 2},
        {x: 10 * .254, y: -10 * .254, number: "8", name: "VCC", hidden: false, electrical: 7, length: 10 * .254}
      ]
    }
  };
  base.model.library.push(msDef);
  (base.provenance.fields ||= []).push({type: "library", id: msDef.id, values: {source: {kind: "orcad-olb", file, entry: "DUAL_OPAMP"}}});
  const allEntries = [...entries, ...extraEntries];
  assert.deepEqual(failing({entries: allEntries, imported: base}), [], "strict multi-section OLB package with U? prefix and shared pin passes census");
  const untaggedShape = clone(base); delete untaggedShape.model.library.at(-1).symbol.shapes[0].part;
  assert.ok(failing({entries: allEntries, imported: untaggedShape}).includes("Packages/part view/line"), "omitting part on multi-section body shape fails Packages/part view/line");
  const untaggedPin = clone(base); delete untaggedPin.model.library.at(-1).symbol.pins[0].part;
  const pinFails = failing({entries: allEntries, imported: untaggedPin});
  assert.ok(pinFails.includes("Packages/part view/pin"), "omitting part on section-specific pin fails Packages/part view/pin");
  assert.ok(pinFails.includes("Packages/package/section/pin"), "omitting part on section-specific pin fails Packages/package/section/pin");
}

// CIS VariantStore & Views/*/CISSchematic/* binary parsing (all 12 stream kinds, 0 unread bytes) and census rules + mutations.
{
  const CFB = require("../../app/shared/encoding-crypto/vendor/cfb.min.js");
  const {ERROR} = require("../e2e/orcad-reader.cjs");
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; };
  const pstr = s => { const buf = Buffer.from(s, "latin1"); const b = Buffer.alloc(2 + buf.length + 1); b.writeUInt16LE(buf.length, 0); buf.copy(b, 2); return b; };
  const lenPayload = s => { const buf = Buffer.from(s, "latin1"); return Buffer.concat([u32(buf.length), buf]); };

  const beeRaw = fs.readFileSync(path.join(root, "tests/fixtures/orcad/beesafe/BEESAFE.DSN"));
  const c = CFB.read(beeRaw, {type: "buffer"});
  // occId 27 -> R14 (partId 66526), occId 57 -> U3, occId 379 -> C4 (partId 81231); occId 999999 -> stale deleted occurrence.
  const cisStreams = {
    "CIS/VariantStore/VariantNames": Buffer.concat([u32(900), u32(2), pstr("Base_BOM"), pstr("Lite_BOM"), pstr("Lite_BOM")]),
    "CIS/VariantStore/BOM/BOMDataStream": lenPayload("2\xf9Base_BOM\xf9Lite_BOM"),
    "CIS/VariantStore/BOM/Base_BOM/Base_BOM": lenPayload("1\xf9Common"),
    "CIS/VariantStore/BOM/Base_BOM/BOMAmbugity": lenPayload("0"),
    "CIS/VariantStore/BOM/Base_BOM/BOMPartData": lenPayload("2\xf927\xf957"),
    "CIS/VariantStore/BOM/Lite_BOM/Lite_BOM": lenPayload("3\xf9Common\xf9DNP_Opt\xf9Missing_Grp"),
    "CIS/VariantStore/BOM/Lite_BOM/BOMAmbugity": u32(0),
    "CIS/VariantStore/BOM/Lite_BOM/BOMPartData": lenPayload("1\xf957"),
    "CIS/VariantStore/Groups/GroupsDataStream": lenPayload("Common\xb00\xb0\xb0DNP_Opt\xb01\xb0Sub1\xb0\xb0"),
    "CIS/VariantStore/Groups/Common/Common": lenPayload("0\xb0\xb057~0\xb0"),
    "CIS/VariantStore/Groups/Common/UpdateStorage/UpdateStorageGroupDataStream": Buffer.concat([u32(1), Buffer.from([0xfb])]),
    "CIS/VariantStore/Groups/DNP_Opt/DNP_Opt": lenPayload("1\xb027~0\xb0999999~0\xb0\xb0379~0\xb0"),
    "CIS/VariantStore/Groups/DNP_Opt/UpdateStorageGroupDataStream": lenPayload("379\xb0Value^Tolerance^PCB Footprint\xc01uF^5%^C0603~"),
    "CIS/CISSchematicStore/CISSchematicStream": Buffer.concat([u32(1), pstr("RaspberryPi_Hat")]),
    "Views/RaspberryPi_Hat/CISSchematic/VariantOCCStorage/VariantOCCStream": Buffer.concat([u32(0), u32(0)]),
    "Views/RaspberryPi_Hat/CISSchematic/SchematicInfoStorage/SchematicInfoStream": Buffer.concat([u32(1), pstr("SARA-G3")]),
    "Views/RaspberryPi_Hat/CISSchematic/SchematicInfoStorage/SARA-G3": Buffer.concat([
      u32(1), u32(66526), u32(1), pstr("DNP_Opt"), u32(1), pstr("DNP"),
      u32(1), u32(1), pstr("Value"), u32(1), pstr("0"), u32(1)
    ])
  };
  for (const [p, data] of Object.entries(cisStreams)) CFB.utils.cfb_add(c, "/" + p, data);
  const cisBytes = new Uint8Array(CFB.write(c, {type: "buffer"}));
  // CFB.write adds SheetJS's own "\x01Sh33tJ5" marker stream; filter it out so only design streams are checked.
  const cisEntries = C.census([{name: "BEESAFE.DSN", bytes: cisBytes}])
    .filter(e => e.fields?.stream !== "\x01Sh33tJ5");
  assert.deepEqual(cisEntries.filter(e => e.kind === ERROR), [], "populated CIS streams parse with zero unread bytes");
  for (const kind of [
    "CIS/variant names", "CIS/BOM list", "CIS/BOM variant", "CIS/BOM ambiguity", "CIS/BOM part data",
    "CIS/group list", "CIS/group", "CIS/group update", "CIS/schematic store", "CIS/variant occ",
    "CIS/schematic info list", "CIS/schematic info"
  ]) assert.ok(cisEntries.some(e => e.kind === kind), "orcad-reader emits " + kind);
  const commonUpd = cisEntries.find(e => e.kind === "CIS/group update" && e.extra.stream.includes("UpdateStorage/UpdateStorageGroupDataStream"));
  assert.equal(commonUpd?.fields.group, "Common", "nested UpdateStorage/UpdateStorageGroupDataStream resolves group to Common");
  assert.deepEqual(commonUpd?.fields.updates, [], "0xFB sentinel in CIS/group update yields empty updates");

  // Unknown streams under BOM/<dir>/ and Groups/<dir>/ must fail as Unread stream, and strict integer checks reject bad tokens.
  const badCfb = CFB.read(beeRaw, {type: "buffer"});
  CFB.utils.cfb_add(badCfb, "/CIS/VariantStore/BOM/Base_BOM/UnknownStream", lenPayload("0"));
  CFB.utils.cfb_add(badCfb, "/CIS/VariantStore/Groups/Common/UnknownStream", lenPayload("0\xb0"));
  CFB.utils.cfb_add(badCfb, "/CIS/VariantStore/Groups/BadFlag/BadFlag", lenPayload("2\xb0"));
  const badUnread = C.census([{name: "BEESAFE.DSN", bytes: new Uint8Array(CFB.write(badCfb, {type: "buffer"}))}])
    .filter(e => e.kind === ERROR && e.fields?.stream !== "\x01Sh33tJ5").map(e => e.fields.stream);
  assert.ok(badUnread.includes("CIS/VariantStore/BOM/Base_BOM/UnknownStream"), "unknown BOM stream fails as Unread stream");
  assert.ok(badUnread.includes("CIS/VariantStore/Groups/Common/UnknownStream"), "unknown Group stream fails as Unread stream");
  assert.ok(badUnread.includes("CIS/VariantStore/Groups/BadFlag/BadFlag"), "non-0/1 hasUpdate flag fails as Unread stream");

  // Import the synthetic CIS .DSN through real WaffleTranslators.import and verify the full census passes.
  const withCis = WaffleTranslators.import([{name: "BEESAFE.DSN", bytes: cisBytes}], {name: "orcad-beesafe-cis", source_rules: "use"});
  const r14 = first(withCis.model, "part", p => p.ref === "R14"), c4 = first(withCis.model, "part", p => p.ref === "C4");
  assert.ok(r14?.link && c4?.link, "BEESAFE has R14 and C4 with links");
  assert.deepEqual(failing({entries: cisEntries, imported: withCis}), [], "real WaffleTranslators.import of populated CIS DSN passes census");

  // Mutation 1: deleting a CIS BOM variant fails CIS/BOM variant.
  const deletedVar = clone(withCis);
  deletedVar.model.variants = deletedVar.model.variants.filter(v => v.name !== "Lite_BOM");
  assert.ok(failing({entries: cisEntries, imported: deletedVar}).includes("CIS/BOM variant"), "deleting a CIS BOM variant fails CIS/BOM variant");

  // Mutation 2: flipping a Section 0 DNP part's fitted flag to true fails CIS/BOM variant.groups.
  const flippedFit = clone(withCis);
  flippedFit.model.variants.find(v => v.name === "Lite_BOM").parts[r14.link] = {fitted: true};
  assert.ok(failing({entries: cisEntries, imported: flippedFit}).includes("CIS/BOM variant.groups"), "flipping DNP part fitted=true fails CIS/BOM variant.groups");

  // Mutation 3: removing a Section 0 DNP part override fails CIS/BOM variant.groups.
  const droppedPart = clone(withCis);
  delete droppedPart.model.variants.find(v => v.name === "Lite_BOM").parts[r14.link];
  assert.ok(failing({entries: cisEntries, imported: droppedPart}).includes("CIS/BOM variant.groups"), "removing DNP part override fails CIS/BOM variant.groups");

  // Mutation 4: deleting Section 1 alternate value or parameter fails CIS/BOM variant.groups.
  const deletedAltVal = clone(withCis);
  delete deletedAltVal.model.variants.find(v => v.name === "Lite_BOM").parts[c4.link].alternate.value;
  assert.ok(failing({entries: cisEntries, imported: deletedAltVal}).includes("CIS/BOM variant.groups"), "deleting Section 1 alternate value fails CIS/BOM variant.groups");
  const deletedAltParam = clone(withCis);
  delete deletedAltParam.model.variants.find(v => v.name === "Lite_BOM").parts[c4.link].alternate.params.Tolerance;
  assert.ok(failing({entries: cisEntries, imported: deletedAltParam}).includes("CIS/BOM variant.groups"), "deleting Section 1 alternate param fails CIS/BOM variant.groups");

  // Mutation 5: silencing footprint-change, missing-group, or subgroup report rows fails CIS/BOM variant.groups.
  for (const [label, pattern] of [
    ["footprint-change", /Footprint change on/i],
    ["missing-group", /CIS group .* is missing/i],
    ["subgroup", /subgroups in group .* are not decoded/i]
  ]) {
    const silenced = clone(withCis);
    silence(silenced, pattern);
    assert.ok(failing({entries: cisEntries, imported: silenced}).includes("CIS/BOM variant.groups"), "silencing " + label + " report row fails CIS/BOM variant.groups");
  }

  // Mutation 6: over-DNP on Base_BOM (groups: ["Common"]) fails CIS/BOM variant.groups.
  const overDnp = clone(withCis);
  overDnp.model.variants.find(v => v.name === "Base_BOM").parts[r14.link] = {fitted: false};
  assert.ok(failing({entries: cisEntries, imported: overDnp}).includes("CIS/BOM variant.groups"), "over-DNP on Base_BOM fails CIS/BOM variant.groups");

  // Mutation 7: orphan non-empty non-Common CIS/group with no BOM variants requires a dropped Assembly variant report row.
  const orphanCfb = CFB.read(beeRaw, {type: "buffer"});
  CFB.utils.cfb_add(orphanCfb, "/CIS/VariantStore/Groups/GroupsDataStream", lenPayload("Common\xb00\xb0\xb0Orphan_Grp\xb00\xb0\xb0"));
  CFB.utils.cfb_add(orphanCfb, "/CIS/VariantStore/Groups/Common/Common", lenPayload("0\xb0\xb057~0\xb0"));
  CFB.utils.cfb_add(orphanCfb, "/CIS/VariantStore/Groups/Orphan_Grp/Orphan_Grp", lenPayload("0\xb027~0\xb0"));
  const orphanBytes = new Uint8Array(CFB.write(orphanCfb, {type: "buffer"}));
  const orphanEntries = C.census([{name: "BEESAFE.DSN", bytes: orphanBytes}]).filter(e => e.fields?.stream !== "\x01Sh33tJ5");
  const orphanImported = WaffleTranslators.import([{name: "BEESAFE.DSN", bytes: orphanBytes}], {name: "orcad-beesafe-orphan-cis", source_rules: "use"});
  assert.deepEqual(failing({entries: orphanEntries, imported: orphanImported}), [], "orphan non-empty CIS/group with dropped report row passes census");
  const orphanSilenced = clone(orphanImported);
  silence(orphanSilenced, /not referenced by any BOM variant/i);
  assert.ok(failing({entries: orphanEntries, imported: orphanSilenced}).includes("CIS/group"), "silencing dropped report row on orphan CIS/group fails CIS/group");

  // Mutation 8: repeated-block hierarchical part (link@instId) must match the exact occurrence instance and reject baseKey leakage.
  const placedBase = clone(boards.placed.imported);
  const findOccByRef = ref => boards.placed.entries.find(e => e.kind === "Occurrences/part" && e.extra.parent?.kind === "Occurrences/part" && (e.fields.designator || e.fields.reference) === ref);
  const repPart = items(placedBase.model, "part").find(p => p.instanceRefs && Object.keys(p.instanceRefs).length === 2 && Object.values(p.instanceRefs).some(findOccByRef));
  assert.ok(repPart, "boards.placed has a repeated-block part with a named occurrence");
  const instEntries = Object.entries(repPart.instanceRefs);
  const [instB, refB] = instEntries.find(([, r]) => findOccByRef(r));
  const [instA] = instEntries.find(([k]) => k !== instB);
  const repOcc = findOccByRef(refB);
  assert.ok(repOcc, "found repeated-block Occurrences/part for " + refB);
  const origOccId = repOcc.fields.id;
  repOcc.fields.id = 888001;
  try {
    const file = repOcc.extra.file;
    const hierCis = [
      ...boards.placed.entries,
      {kind: "CIS/group", id: "CIS/group#hier", fields: {name: "OnlyB", hasUpdate: 0, section0: [{occId: 888001, subIndex: 0}], section1: []}, extra: {file, parent: null, kids: []}},
      {kind: "CIS/BOM variant", id: "CIS/BOM variant#hier", fields: {name: "DropInstB", groups: ["OnlyB"]}, extra: {file, parent: null, kids: []}}
    ];
    placedBase.model.variants = [{id: "v-hier", name: "DropInstB", parts: {[repPart.link + "@" + instB]: {fitted: false}}}];
    assert.deepEqual(failing({entries: hierCis, imported: placedBase}), [], "repeated-block link@instId CIS override passes census");

    const wrongInst = clone(placedBase);
    wrongInst.model.variants[0].parts = {[repPart.link + "@" + instA]: {fitted: false}};
    assert.ok(failing({entries: hierCis, imported: wrongInst}).includes("CIS/BOM variant.groups"), "wrong instance link@instId fails CIS/BOM variant.groups");

    const baseLeak = clone(placedBase);
    baseLeak.model.variants[0].parts = {[repPart.link]: {fitted: false}};
    assert.ok(failing({entries: hierCis, imported: baseLeak}).includes("CIS/BOM variant.groups"), "repeated-block baseKey fallback leaking fitted=false onto fitted sibling instA fails CIS/BOM variant.groups");

    const flippedHier = clone(placedBase);
    flippedHier.model.variants[0].parts = {[repPart.link + "@" + instB]: {fitted: true}};
    assert.ok(failing({entries: hierCis, imported: flippedHier}).includes("CIS/BOM variant.groups"), "flipping repeated-block fitted=true fails CIS/BOM variant.groups");
  } finally { repOcc.fields.id = origOccId; }
}

// A record that the reader finds and no rule knows is not passed over.
const strange = {kind: "Page/new record", id: "1", fields: {size: 1}, extra: {parent: null, kids: []}};
assert.ok(failing({...boards["orcad-beesafe"], entries: [...boards["orcad-beesafe"].entries, strange]}).some(id => id.startsWith(strange.kind)), "an unknown record fails");

assert.deepEqual(uncovered(JSON.parse(fs.readFileSync(path.join(root, "app/translators.json"), "utf8"))), []);
assert.deepEqual(uncovered([{id: "new", group: "design", adapter: {import: "design"}}]), ["new"], "a new design format needs a census");
console.log("OrCAD census rules: each rule fails on the loss it is for");
