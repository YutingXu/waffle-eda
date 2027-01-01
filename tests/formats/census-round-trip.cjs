"use strict";
// What an import holds, an export to the same format keeps or names. Each fixture of a source census (tests/e2e/census-*.cjs)
// is imported, exported without its original files and imported again, and the census of the source is taken of both
// models: a field that the first one holds and the second does not has to be in the export report. And the parts come back as
// they were, with nothing added: a census of the source says nothing of what the source does not have.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../..");
require("../e2e/modules.cjs").load(root);

// census: the module. write(model, fidelity, entries) -> the exported files, entries being the census of the source. told: [rows that the format cannot write, what the
// export report says of them], tried in order. own: part parameters the format needs, which the export adds and names.
const FORMATS = [{
  census: require("../e2e/census-easyeda.cjs"),
  write: (model, fidelity, entries) => WaffleEasyEDAExport.export(model, {edition: entries.documents[0].edition === "pro" ? "pro" : "standard"}, fidelity).files,
  own: ["Unique ID", "Device"],
  // What the importer takes from elsewhere in the file, so that a wrong one comes back right: the side of a Standard part (its
  // pads say it) and the place of a pin's bubble (drawn again from the pin), which is at the body end of the line.
  written(model, entries) {
    const num = list => String(list).match(/-?[\d.]+/g)?.map(Number), lib = entries.filter(e => e.kind === "std-pcb/LIB"), board = model.documents.find(d => d.kind === "pcb");
    if (lib.length) assert.deepEqual(lib.map(e => e.fields.side), board.items.filter(i => i.kind === "part").map(i => i.layer === "Bottom" ? "2" : "1"), "the sides of the parts");
    for (const {kind, fields: f} of entries) if (kind === "std-sch/LIB/P" && f["inverted.visible"] === "1") {
      const [x, y, u, v] = num(f["line.path"]), off = Math.hypot(u - x, v - y), at = [+f["inverted.x"], +f["inverted.y"]];
      const away = Math.hypot(at[0] - u, at[1] - v) * .254;
      assert.ok(Math.abs(away - .5) < .01 && Math.abs(Math.hypot(at[0] - x, at[1] - y) + away / .254 - off) < .01, "the bubble of pin " + f["number.text"] + " is at " + at);
    }
  },
  told: [[/^pro-pcb\/POLY/, /^track: One line is written for each segment/]]
}];

// A part with its pins and the fields it shows. (Dashed lines are not compared: EasyEDA's importer draws them solid and says so,
// so that it gives the export none. eagle-easyeda-systemic.cjs looks at the dashes of other models.)
const partsOf = model => model.documents.flatMap(d => d.items.filter(i => i.kind === "part").map(p => {
  const symbol = d.kind === "schematic" && model.library.find(x => x.id === p.def).symbol, shows = (field, flag) => p[flag] !== false && (!p.boardLabels || p.boardLabels.some(l => l.field === field));
  return {ref: p.ref, value: p.value, shown: [shows("ref", "showRef"), !p.value || shows("value", "showValue")], parameters: {...p.parameters}, left: p.excludeFromBOM === true, pins: symbol && symbol.pins.map(({id, nativeId, nativeIdOwner, ...pin}) => pin), shapes: symbol && symbol.shapes.length};
}));
// The number of holes in each filled region that is not one cut outline.
const holesOf = model => [...model.documents.flatMap(d => d.items), ...model.library.flatMap(d => d.footprint?.shapes || [])].filter(i => i.regionShape).map(i => i.regionShape.cutouts.length).sort();
const failures = [], seen = new Set();
let held = 0, named = 0;
for (const {census, write, told, own, written} of FORMATS) for (const {id, files} of census.FIXTURES) {
  const source = files.map(p => ({name: path.basename(p), bytes: new Uint8Array(fs.readFileSync(path.join(root, p)))}));
  const read = files => WaffleTranslators.import(files, {name: id, source_rules: "use"}), entries = census.census(source), report = [];
  const first = read(source), take = model => new Map(census.account(entries, {model, report: {kinds: [], notes: []}}, source).map(r => [r.id, r])), before = take(JSON.parse(JSON.stringify(first.model)));
  const saved = write(first.model, {add(kind, status, ref, reason) { if (status !== "kept") report.push(kind + ": " + reason); }}, entries).map(f => ({name: f.name, bytes: f.bytes || new TextEncoder().encode(f.text)}));
  written(first.model, census.census(saved));
  const second = read(saved);
  const after = take(second.model);
  const were = partsOf(first.model), are = partsOf(second.model);
  are.forEach((p, i) => { for (const k of own) if (were[i] && p.parameters[k] && !were[i].parameters[k] && report.some(r => r.startsWith(k + ": "))) delete p.parameters[k]; });
  assert.deepEqual(are, were, id + ": its parts");
  assert.deepEqual(holesOf(second.model), holesOf(first.model), id + ": the holes of its regions");
  for (const [row, {metric}] of before) {
    held += metric.held;
    const now = after.get(row), gone = metric.held - now.metric.held;
    if (gone <= 0) continue;
    const at = told.findIndex(([rows, says]) => rows.test(row) && report.some(r => says.test(r)));
    if (at >= 0) { named += gone; seen.add(told[at]); }
    else failures.push(id + " " + row + ": " + gone + " of " + metric.held + " gone; " + (now.detail[0] || "its object is gone"));
  }
}
assert.equal(failures.length, 0, "held by the import, and neither kept nor named by the export:\n" + failures.join("\n"));
for (const {told} of FORMATS) assert.deepEqual(told.filter(t => !seen.has(t)).map(String), [], "nothing is lost that these rows speak for");
console.log("PASS census round trip: " + held + " held fields, " + named + " named in the export report");
