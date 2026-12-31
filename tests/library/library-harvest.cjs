"use strict";
// The components of an imported project as library parts (app/packages/library/library-harvest.js), read again from its
// files by the import worker's adapter (role "harvest"), and saved together in a library folder (library-sources.js saveAll).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../..");
require(root + "/tests/e2e/modules.cjs").load(root);
require(root + "/app/packages/library/library-sources.js");
const A = Waffle, H = WaffleLibraryHarvest, S = WaffleLibrarySources;
const read = role => {
  const dir = path.join(root, "tests/fixtures/altium/pidp11-io-expander");
  const files = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"].map(name => ({name, bytes: new Uint8Array(fs.readFileSync(path.join(dir, name)))}));
  return WaffleTranslators.import(files, {translator: "altium", role});
};
const lands = [["1", -1, 0], ["2", 1, 0]];
const pads = (net, noise = 0) => lands.map(([number, x, y]) => ({kind: "pad", number, x: x + noise, y, shape: "rect", w: 1, h: 1.2, drill: 0, angle: 0, layer: "Top", ...(net && {net})}));
const symbol = {shapes: [], pins: [{x: -5, y: 0, number: "1", name: ""}, {x: 5, y: 0, number: "2", name: ""}]};
const from = {kind: "altium-schdoc", file: "Main.SchDoc", entry: "RES", library: "Lab.SchLib"};
const resistor = (id, value, extra) => ({id, name: "RES", prefix: "R", value, category: "Imported symbols", symbol: A.clone(symbol), source: {...from}, ...extra});
// A design as the importer gives it: each placement has a footprint definition of its own.
function design(parts, defs) {
  const project = A.project("Lab", defs), sheet = A.sheet("schematic", "Main"), board = A.sheet("pcb", "Main");
  sheet.sourceName = "Main.SchDoc"; board.sourceName = "Main.PcbDoc"; sheet.items = []; board.items = [];
  for (const [ref, def, footprint, placed = {}] of parts) {
    if (def) sheet.items.push({id: "s-" + ref, kind: "part", def, x: 0, y: 0, angle: 0, ref, value: "", link: "l-" + ref});
    if (!footprint) continue;
    project.library.push({id: "f-" + ref, name: footprint.name, category: "PCB footprints", footprint});
    board.items.push({id: "b-" + ref, kind: "part", def: "f-" + ref, x: 0, y: 0, angle: 0, layer: "Top", ref, value: "", link: "l-" + ref, ...placed});
  }
  project.documents = [sheet, board];
  return project;
}
const r0402 = (net, noise, shapes = []) => ({name: "0402", pads: pads(net, noise), shapes});

require("../support/async-suite.cjs")(async () => {
  {
    const normal = read(), {model, provenance: {pairing}} = read("harvest");
    const placed = normal.model.documents.find(d => d.kind === "pcb").items.filter(i => i.kind === "part").length;
    assert.equal(pairing.parts, placed, "every placed part is in a component");
    assert.equal(pairing.rows.reduce((n, r) => n + r.refs.length, 0), placed);
    assert.equal(model.documents.length, 0);
    assert.ok(model.library.every(d => d.symbol && d.footprint && d.state === "draft" && d.source.kind === "altium-schdoc" && /^[0-9a-f]{64}$/.test(d.source.sha256)), "complete drafts that say where they came from");
    assert.ok(pairing.rows.every(r => !r.missing && !r.noPad.length && !r.noPin.length));
    assert.ok(model.library.some(d => d.footprint.bodies3d?.length), "3D models stay with the footprint");
    assert.ok(!JSON.stringify(model.library).includes('"net":'), "no net of the board");
    const again = read("harvest").model.library;
    assert.deepEqual(again.map(d => [d.id, H.content(d)]), model.library.map(d => [d.id, H.content(d)]), "the same files give the same components");
    console.log("PASS an Altium project gives complete draft components, the same every time");

    // Into a folder: one file for each, one scan, and nothing new the second time.
    const files = new Map(), lists = {n: 0};
    const provider = {list: async () => { lists.n++; return [...files].map(([path, text]) => ({path, size: text.length, mtime: 1, tag: WaffleLibraryStore.sha256(text)})); },
      read: async p => files.get(p), write: async (p, text) => { files.set(p, text); }};
    const folder = {id: "lab", name: "Lab", kind: "native", writable: true};
    const first = (await S.scan(folder, {provider})).library, find = async id => { const lib = S.library("lab"); return S.findEntry(lib, id) ? S.load(lib, id) : null; };
    assert.ok([...(await H.compare(model.library, pairing.rows, find)).values()].every(r => r.state === "new"));
    lists.n = 0;
    const steps = [], saved = await S.saveAll(first, model.library, model, {progress: done => steps.push(done)});
    assert.deepEqual(saved.map(r => [r.rev, r.error]), model.library.map(() => [1, undefined]));
    assert.equal(files.size, model.library.length); assert.equal(steps.length, files.size);
    assert.ok(lists.n <= 2, "the folder is listed once and scanned once, not for every component");
    assert.ok([...(await H.compare(model.library, pairing.rows, find)).values()].every(r => r.state === "same"), "a second harvest finds them all in the library");
    const changed = A.clone(model.library); changed[0].description = "Another";
    const states = await H.compare(changed, pairing.rows, find);
    assert.deepEqual([...states.values()].filter(r => r.state !== "same"), [{state: "different", id: changed[0].id}]);

    // A component that is refused holds up no other, and a stop leaves the rest unwritten.
    const more = ["a", "b", "c"].map(id => ({...A.clone(model.library[0]), id: "new-" + id}));
    const mixed = await S.saveAll(S.library("lab"), [more[0], {...more[1], symbol: {shapes: [], pins: [{x: 0}]}}, more[2]], model);
    assert.deepEqual(mixed.map(r => !!r.error), [false, true, false]);
    const stop = new AbortController(), before = files.size;
    const part = await S.saveAll(S.library("lab"), ["d", "e"].map(id => ({...more[0], id: "new-" + id})), model, {signal: stop.signal, progress: () => stop.abort()});
    assert.equal(part.length, 1); assert.equal(files.size, before + 1);
    console.log("PASS components are saved together: one listing, refusals apart, stop, and none twice");
  }
  {
    // Placement leaves its marks on the copies: a turned part is a hair off, one is on the other side, one has a 3D body.
    const body = {type: "extruded", layer: "Mechanical 1", side: "Top", ownerSide: "Top", sourceRecord: "componentbodies6/data#7", identifier: "", modelId: "", at: [0, 0], angle: 0, dz: 0, minZ: 0, maxZ: 1, rotation: [0, 0, 0], rings: [[[0, 0], [1, 0], [1, 1]]]};
    const project = design([["R1", "a", r0402("VCC", 2e-6), {angle: 90}], ["R2", "a", r0402("GND"), {bodies3d: [body], height: 1}], ["R3", "b", r0402()], ["R4", "a", {...r0402(), pads: pads().map(p => ({...p, w: 1.1}))}],
      ["R5", "c"], ["MK1", null, {name: "HOLE", pads: [], shapes: []}], ["U1", "u", {name: "SO", pads: [...pads(), {...pads()[0], number: "0", y: 3}, {...pads()[0], number: "9", y: 5}], shapes: []}]],
    [resistor("a", "10k"), resistor("b", "22k"), resistor("c", "33k", {footprintName: "0805"}),
      {id: "u", name: "DUAL", prefix: "U", value: "", source: {...from, entry: "DUAL"}, symbol: {parts: 2, shapes: [], pins: [{x: 0, y: 0, number: "1", name: "", part: 1}, {x: 0, y: 0, number: "2", name: "", part: 2}, {x: 0, y: 5, number: "3", name: "", part: 2}]}}]);
    const {library, report: {rows, parts}} = H.harvest(project), at = ref => rows.findIndex(r => r.refs.includes(ref));
    assert.equal(parts, 7);
    assert.deepEqual(rows[at("R1")].refs, ["R1", "R2"], "copies that differ only by their placement are one component");
    assert.equal(library[at("R1")].footprint.bodies3d.length, 1, "the copy with the 3D model is the one taken");
    assert.equal(library[at("R1")].footprint.height, 1); assert.equal(rows[at("R1")].drawings, 2);
    assert.notEqual(at("R3"), at("R1")); assert.notEqual(at("R4"), at("R1"), "other lands are another component");
    assert.deepEqual(rows[at("R4")].ids[0], rows[at("R1")].ids[0]); assert.notEqual(library[at("R4")].id, library[at("R1")].id, "with an ID of its own");
    assert.deepEqual(rows[at("R4")].beside, {ref: "R1", fields: ["footprint"]}, "and what sets it apart");
    assert.equal(rows[at("R5")].missing, "footprint"); assert.equal(library[at("R5")].footprintName, "0805");
    assert.equal(rows[at("MK1")].missing, "symbol");
    assert.deepEqual([rows[at("U1")].noPad, rows[at("U1")].noPin], [["3"], ["0", "9"]], "pins of every gate are checked, both ways");
    assert.equal(new Set(library.map(d => d.id)).size, library.length);
    const again = H.fresh({model: {library}, provenance: {pairing: {rows}}}, [library[at("R1")], {...library[at("R3")], value: "1k"}]);
    assert.equal(again.report.skipped, 1); assert.ok(!again.library.some(d => d.id === library[at("R3")].id || d.id === library[at("R1")].id), "a taken ID is not used twice");
    assert.equal(again.library.length, library.length - 1);
    console.log("PASS placements join by symbol, fields and lands; what lacks a half or a pin says so");
  }
});
