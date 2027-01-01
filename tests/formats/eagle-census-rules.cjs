"use strict";
// The Eagle census rules (tests/e2e/census-eagle.cjs) can fail. Each case imports a vendored Eagle
// design, breaks one held value in the model or one Import Report reason or note, and expects the
// row that accounts for it to turn from passing to lost. A rule that passes whatever the model holds
// would hide the losses it is there to find.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../..");
require("../e2e/modules.cjs").load(root);
const Census = require("../e2e/census-eagle.cjs");

const FIXTURES = Object.fromEntries(Census.FIXTURES.map(f => [f.id, f.files.map(p => ({name: path.basename(p), bytes: new Uint8Array(fs.readFileSync(path.join(root, p)))}))]));
const imported = Object.fromEntries(Object.entries(FIXTURES).map(([id, files]) => [id, WaffleTranslators.import(files, {name: id, source_rules: "use"})]));
const rowsOf = (id, result) => new Map(Census.account(Census.census(FIXTURES[id]), result, FIXTURES[id]).map(r => [r.id, r]));
const clone = v => JSON.parse(JSON.stringify(v));

const pcb = m => m.documents.find(d => d.kind === "pcb");
const sheets = m => m.documents.filter(d => d.kind === "schematic");
const part = (m, ref) => pcb(m).items.find(i => i.kind === "part" && i.ref === ref);
const footprint = (m, ref) => m.library.find(d => d.id === part(m, ref).def).footprint;
const label = (m, ref, field) => [...part(m, ref).boardLabels || [], ...part(m, ref).hiddenBoardLabels || []].find(l => l.field === field);
const symbolPin = (m, name) => m.library.flatMap(d => d.symbol?.pins || []).filter(p => p.name === name);
const plainLabel = (m, text) => pcb(m).items.find(i => i.kind === "label" && i.text === text);
const device = (m, name) => m.library.find(d => d.name === name);
const packageOf = (m, name) => m.library.filter(d => d.footprint?.name === name).map(d => d.footprint);
// Remove a report reason (from every row reference) or a note that names a property.
function untell(result, pattern) {
  for (const row of result.report?.kinds || []) for (const r of row.references || []) if (pattern.test(r.reason || "")) r.reason = r.reason.replace(pattern, "");
  const keep = t => !pattern.test(t);
  if (result.report?.notes) result.report.notes = result.report.notes.filter(keep);
  if (result.model.importNotes) result.model.importNotes = result.model.importNotes.filter(keep);
  for (const d of result.model.documents) if (d.notes) d.notes = d.notes.filter(keep);
}

const CASES = [
  // held: the model's own field
  ["eagle-census", "board/elements/element.locked", m => { delete part(m, "U1").locked; }],
  ["eagle-census", "board/elements/element.populate", m => { delete part(m, "J1").dnp; }],
  ["eagle-census", "board/elements/element.rot", m => { for (const l of part(m, "U2").boardLabels) l.upright = true; }],
  ["eagle-census", "board/mfgpreviewcolors/mfgpreviewcolor.color", m => { pcb(m).stackup.layers.findLast(l => l.type === "Solder Mask").color = "#1f7a3d"; }],
  ["eagle-census", "board/plain/circle.width", m => { for (const i of pcb(m).items) if (i.kind === "graphic" && i.fill === true && i.points?.length > 8) delete i.fill; }],
  ["eagle-census", "board/plain/hole.drill", m => { for (const i of pcb(m).items) if (i.kind === "pad") i.drill += 0.5; }],
  ["eagle-census", "board/plain/text.x", m => { plainLabel(m, "CENSUS").x += 1; }],
  ["eagle-census", "board/plain/text.ratio", m => { plainLabel(m, "CENSUS").width = .1; }],
  ["eagle-census", "board/plain/text.align", m => { delete plainLabel(m, "CENSUS").justify; }],
  ["eagle-census", "board/plain/text.distance", m => { delete plainLabel(m, "BOTTOM\nTWO LINES").lineSpacing; }],
  ["eagle-census", "board/plain/rectangle.layer", m => { for (const i of pcb(m).items) if (i.keepoutRestrictions === 1) i.keepoutRestrictions = 31; }],
  ["eagle-census", "board/plain/rectangle.layer", m => { for (const i of pcb(m).items) if (i.keepout && i.layer === "Top") i.layer = "Bottom"; }],
  ["eagle-census", "board/plain/polygon.pour", m => { for (const i of pcb(m).items) delete i.cutout; }],
  ["eagle-census", "board/plain/polygon.isolate", m => { for (const i of pcb(m).items) if (i.kind === "polygon" && !i.net) delete i.clearance; }],
  ["eagle-census", "board/plain/polygon.thermals", m => { for (const i of pcb(m).items) if (i.kind === "polygon" && !i.net && !i.cutout) i.connectStyle = "relief"; }],
  ["eagle-census", "board/libraries/library/packages/package/smd.stop", m => { for (const p of footprint(m, "U1").pads) delete p.tent; }],
  ["eagle-census", "board/libraries/library/packages/package/smd.cream", m => { for (const p of footprint(m, "U1").pads) delete p.noPaste; }],
  ["eagle-census", "board/libraries/library/packages/package/pad.diameter", m => { for (const p of footprint(m, "J1").pads) delete p.padStack; }],
  ["eagle-census", "board/libraries/library/packages/package/pad.shape", m => { for (const p of footprint(m, "J1").pads) if (p.shape === "oval") p.w = 2 * p.h; }],
  ["eagle-census", "board/libraries/library/packages/package/pad.stop", m => { for (const p of footprint(m, "J1").pads) delete p.tent; }],
  ["eagle-census", "board/libraries/library/packages/package/circle.radius", m => { for (const s of footprint(m, "U1").shapes) if (s.kind === "circle") s.r += 0.5; }],
  ["eagle-census", "board/libraries/library/packages/package/rectangle.layer", m => { for (const s of footprint(m, "U1").shapes) if (s.keepout) delete s.keepout; }],
  ["eagle-census", "board/libraries/library/packages/package/text.align", m => { for (const s of footprint(m, "U1").shapes) if (s.kind === "text") delete s.justify; }],
  ["eagle-census", "board/libraries/library/packages/package/text.size", m => { label(m, "U2", "ref").size = 2; }],
  ["eagle-census", "board/libraries/library/packages/package/text.ratio", m => { label(m, "U2", "ref").width = .5; }],
  ["eagle-census", "board/libraries/library/packages/package/text.rot", m => { for (const s of footprint(m, "U1").shapes) if (s.kind === "text") s.angle += 90; }],
  ["eagle-census", "board/libraries/library/packages/package/text.layer", m => { label(m, "U2", "value").layer = "Silk"; }],
  ["eagle-census", "board/elements/element/attribute.size", m => { label(m, "U1", "ref").size = 3; }],
  ["eagle-census", "board/elements/element/attribute.layer", m => { label(m, "U1", "ref").layer = "Bottom silk"; }],
  ["eagle-census", "board/elements/element/attribute.ratio", m => { label(m, "U1", "ref").width = .5; }],
  ["eagle-census", "board/elements/element/attribute.rot", m => { label(m, "U1", "ref").angle += 90; }],
  ["eagle-census", "board/elements/element/attribute.align", m => { label(m, "U1", "ref").justify = "center"; }],
  ["eagle-census", "board/signals/signal/via.shape", m => { for (const v of pcb(m).items) if (v.kind === "via") delete v.shape; }],
  ["eagle-census", "board/signals/signal/via.alwaysstop", m => { for (const v of pcb(m).items) if (v.kind === "via") delete v.tent; }],
  ["eagle-census", "board/signals/signal/via.diameter", m => { for (const v of pcb(m).items) if (v.kind === "via" && v.padStack) v.padStack.Mid.diameter = v.padStack.Top.diameter; }],
  ["eagle-census", "board/signals/signal/wire.curve", m => { for (const i of pcb(m).items) delete i.arc; }],
  ["eagle-census", "board/libraries/library/packages/package/smd.roundness", m => { for (const p of footprint(m, "U1").pads) delete p.roundrectRadiusRatio; }],
  ["eagle-census", "board/classes/class.name", m => { m.signals.tags = m.signals.tags.filter(t => t.name !== "power"); }],
  ["eagle-census", "schematic/libraries/library/symbols/symbol/pin.visible", m => { for (const p of symbolPin(m, "NC")) delete p.hideNumber; }],
  ["eagle-census", "schematic/libraries/library/symbols/symbol/pin.function", m => { for (const p of symbolPin(m, "OUT")) delete p.inverted; }],
  ["eagle-census", "schematic/libraries/library/symbols/symbol/pin.direction", m => { for (const p of symbolPin(m, "NC")) delete p.noConnect; }],
  ["eagle-census", "schematic/libraries/library/symbols/symbol/pin.length", m => { for (const d of m.library) if (d.symbol) d.symbol.shapes = d.symbol.shapes.filter(s => s.kind !== "circle" || s.r !== .5); }],
  ["eagle-census", "schematic/libraries/library/symbols/symbol/circle.radius", m => { for (const d of m.library) if (d.symbol) for (const s of d.symbol.shapes) if (s.kind === "circle") s.r += 0.5; }],
  ["eagle-census", "schematic/sheets/sheet/plain/text.x", m => { for (const d of sheets(m)) for (const i of d.items) if (i.kind === "label") i.x += 1; }],
  ["eagle-census", "schematic/sheets/sheet/nets/net/segment/wire.width", m => { for (const d of sheets(m)) for (const i of d.items) if (i.kind === "wire") delete i.width; }],
  ["eagle-census", "schematic/sheets/sheet/busses/bus/segment/wire.width", m => { for (const d of sheets(m)) for (const i of d.items) if (i.kind === "bus") delete i.width; }],
  ["eagle-census", "schematic/sheets/sheet/nets/net/segment/label.size", m => { for (const d of sheets(m)) for (const i of d.items) if (i.kind === "netlabel") delete i.size; }],
  // a library file: the same rules, with every package and device placed once at the origin
  ["eagle-lib-census", "library/devicesets/deviceset", m => { device(m, "74HC00N").name = device(m, "74LS00N").name = "74*00?N"; }],
  ["eagle-lib-census", "library/devicesets/deviceset.prefix", m => { device(m, "74LS00N").prefix = device(m, "74HC00N").prefix = "U"; }],
  ["eagle-lib-census", "library/devicesets/deviceset/description", m => { device(m, "SENSORLP-QFN").description = device(m, "SENSORHP-QFN").description = ""; }],
  ["eagle-lib-census", "library/devicesets/deviceset/devices/device/connects/connect.pad", m => { delete device(m, "SENSORLP-QFN").pinMap; }],
  ["eagle-lib-census", "library/devicesets/deviceset/devices/device/technologies/technology", m => { m.library = m.library.filter(d => d.name !== "74HC00N"); }],
  ["eagle-lib-census", "library/devicesets/deviceset/devices/device/technologies/technology/attribute.value", m => { device(m, "SENSORHP-QFN").parameters.POWER = "1mW"; }],
  ["eagle-lib-census", "library/packages/package/description", m => { for (const f of packageOf(m, "TH-CENSUS")) delete f.description; for (const d of m.library) if (d.name === "EDGE-CENSUS") d.description = ""; }],
  ["eagle-lib-census", "library/packages/package/smd.x", m => { for (const f of packageOf(m, "QFN-CENSUS")) f.pads[0].x += .1; }],
  ["eagle-lib-census", "library/packages/package/pad.drill", m => { for (const f of packageOf(m, "TH-CENSUS")) f.pads[1].drill += .1; }],
  ["eagle-lib-census", "library/packages/package/rectangle.rot", m => { for (const f of packageOf(m, "EDGE-CENSUS")) for (const s of f.shapes) if (s.layer === "Keepout") s.points = [[-1, -3], [1, -3], [1, -4], [-1, -4], [-1, -3]]; }],
  ["eagle-lib-census", "library/symbols/symbol", m => { device(m, "SPARE").name = "U1"; }],
  ["eagle-lib-census", "library/symbols/symbol/pin", m => { device(m, "SPARE").symbol.pins.pop(); }],
  ["eagle-lib-census", "library/symbols/symbol/pin.name", m => { device(m, "SPARE").symbol.pins[1].name = "OTHER"; }],
  ["eagle-lib-census", "library/symbols/symbol/wire.x1", m => { for (const d of m.library) for (const s of d.symbol?.shapes || []) if (s.points) s.points = s.points.map(p => [p[0] + 1, p[1]]); }],
  ["eagle-lib-census", "library/symbols/symbol/pin.y", m => { for (const d of m.library) for (const p of d.symbol?.pins || []) p.y += 1; }],
  ["eagle-lib-census", "library/symbols/symbol/pin.visible", m => { device(m, "SENSORLP-QFN").symbol.shapes.push({kind: "text", text: "NC", x: 7.62, y: 9, size: 1, part: 1}); }],
  // reported: the row passes only while the Import Report names the property
  ["eagle-census", "board/libraries/library.urn", (m, r) => untell(r, /Eagle library names, URNs.*/)],
  ["eagle-census", "schematic/parts/part.package3d_urn", (m, r) => untell(r, /Eagle library names, URNs.*/)],
  ["eagle-census", "board/designrules.name", (m, r) => untell(r, /The Eagle design rule set name.*/)],
  ["eagle-census", "board/plain/text.font", (m, r) => untell(r, /Proportional and fixed Eagle fonts are drawn in the vector font\./)],
  ["eagle-census", "board/plain/wire.style", (m, r) => untell(r, /Dashed and dotted Eagle line styles are drawn solid\./)],
  ["eagle-census", "board/signals/signal/wire.cap", (m, r) => untell(r, /Flat Eagle line ends are drawn round\./)],
  ["eagle-census", "board/plain/polygon.width", (m, r) => untell(r, /The pour's pen width is not applied[^.]*\./)],
  ["eagle-census", "board/signals/signal/polygon.width", (m, r) => untell(r, /The pour's pen width is not applied[^.]*\./)],
  ["eagle-census", "board/libraries/library/packages/package/smd.thermals", (m, r) => untell(r, /Solid pour connections \(thermals=no\)[^.]*\./)],
  ["eagle-census", "board/classes/class/clearance.value", (m, r) => untell(r, /The class clearance applies[^.]*\./)],
  ["eagle-census", "board/signals/signal/contactref.routetag", (m, r) => untell(r, /Partial routing \(route=any\) and route tags are not kept\./)],
  ["eagle-census", "board/elements/element/attribute.display", (m, r) => untell(r, /Attribute display "both" shows the value only\./)],
  ["eagle-census", "schematic.xreflabel", (m, r) => untell(r, /Eagle cross-reference label and part formats.*/)],
  ["eagle-census", "schematic/libraries/library/symbols/symbol.name", (m, r) => untell(r, /Eagle symbol names are not kept.*/)],
  ["eagle-census", "schematic/libraries/library/symbols/symbol/pin.swaplevel", (m, r) => untell(r, /Pin swap levels are not kept\./)],
  ["eagle-census", "schematic/libraries/library/symbols/symbol/text.size", (m, r) => untell(r, /The part's name and value text style[^.]*\./)],
  ["eagle-census", "schematic/libraries/library/symbols/symbol/text.rot", (m, r) => untell(r, /Text rotation is not kept\./)],
  ["eagle-census", "schematic/libraries/library/devicesets/deviceset.uservalue", (m, r) => untell(r, /The device set's user-value flag[^.]*\./)],
  ["eagle-census", "schematic/libraries/library/devicesets/deviceset/gates/gate.addlevel", (m, r) => untell(r, /Gate add levels[^.]*\./)],
  ["eagle-census", "schematic/libraries/library/devicesets/deviceset/gates/gate.x", (m, r) => untell(r, /Eagle gate offsets.*/)],
  ["eagle-demo", "schematic/libraries/library/devicesets/deviceset/gates/gate.y", (m, r) => untell(r, /Eagle gate offsets.*/)],
  ["eagle-census", "schematic/libraries/library/devicesets/deviceset/gates/gate.swaplevel", (m, r) => untell(r, /Gate swap levels are not kept\./)],
  ["eagle-census", "schematic/libraries/library/devicesets/deviceset/devices/device/connects/connect.route", (m, r) => untell(r, /route=any \(any one of the pads[^.]*\./)],
  ["eagle-census", "schematic/sheets/sheet/plain/text.layer", (m, r) => untell(r, /Guide-layer text[^.]*\./)],
  ["eagle-census", "schematic/sheets/sheet/plain/text.align", (m, r) => untell(r, /Text alignment is not kept\./)],
  ["eagle-census", "schematic/sheets/sheet/instances/instance/attribute.layer", (m, r) => untell(r, /The part's name and value text style[^.]*\./)],
  ["eagle-census", "schematic/sheets/sheet/nets/net.class", (m, r) => untell(r, /Schematic net classes are not kept\./)],
  ["eagle-census", "schematic/sheets/sheet/nets/net/segment/label.xref", (m, r) => untell(r, /Cross-reference labels import as plain net labels\./)],
  ["eagle-census", "schematic/sheets/sheet/nets/net/segment/label.ratio", (m, r) => untell(r, /Text stroke ratio is not kept\./)],
  ["eagle-lib-census", "library/packages/package.urn", (m, r) => untell(r, /Eagle library names, URNs.*/)],
  ["eagle-lib-census", "library/packages/package/text.y", (m, r) => untell(r, /A library definition holds no text[^.]*\. The position[^.]*\./)],
  ["eagle-lib-census", "library/symbols/symbol/text.x", (m, r) => untell(r, /A library definition holds no text[^.]*\. The position[^.]*\./)],
  ["eagle-lib-census", "library/symbols/symbol/pin.direction", (m, r) => untell(r, /A supply symbol in a library[^.]*\./)],
  ["eagle-lib-census", "library/devicesets/deviceset/devices/device/technologies/technology/attribute.constant", (m, r) => untell(r, /constant=yes[^.]*\./)],
  ["eagle-lib-census", "library/devicesets/deviceset/gates/gate.x", (m, r) => untell(r, /Eagle gate offsets.*/)],
  ["eagle-demo", "board/libraries/library.name", (m, r) => untell(r, /Eagle library names, URNs.*/)]
];

const baseline = Object.fromEntries(Object.keys(FIXTURES).map(id => [id, rowsOf(id, imported[id])]));
for (const [id, rows] of Object.entries(baseline)) {
  const failing = [...rows.values()].filter(r => r.gating && !r.pass).map(r => r.id);
  assert.deepEqual(failing, [], id + ": every Eagle census row is accounted for");
}
for (const [id, row, breakIt] of CASES) {
  assert.ok(baseline[id].get(row)?.pass, id + " " + row + " passes before the change");
  const broken = clone(imported[id]);
  breakIt(broken.model, broken);
  const after = rowsOf(id, broken).get(row);
  assert.ok(after && !after.pass && after.metric.lost > 0, id + " " + row + " rejects the broken value: " + JSON.stringify(after?.metric));
}
console.log("PASS Eagle census: every row accounted for; " + CASES.length + " rules each reject a changed value or a missing report reason");
