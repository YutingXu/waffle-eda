"use strict";
// The components of an imported project as library parts (app/packages/library/library-harvest.js), read again from its
// files by the import worker's adapter (role "harvest"), and saved together in a library folder (library-sources.js saveAll).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../..");
require(root + "/tests/e2e/modules.cjs").load(root);
require(root + "/app/packages/library/library-sources.js");
const A = Waffle, H = WaffleLibraryHarvest, S = WaffleLibrarySources;
const read = (role, edit = f => f) => {
  const dir = path.join(root, "tests/fixtures/altium/pidp11-io-expander");
  const files = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"].map(name => ({name, bytes: new Uint8Array(fs.readFileSync(path.join(dir, name)))}));
  return harvestOf(edit(files), role);
};
const harvestOf = (files, role) => {
  return WaffleTranslators.import(files, {translator: "altium", role});
};
const lands = [["1", -1, 0], ["2", 1, 0]];
const pads = (net, noise = 0) => lands.map(([number, x, y]) => ({kind: "pad", number, x: x + noise, y, shape: "rect", w: 1, h: 1.2, drill: 0, angle: 0, layer: "Top", ...(net && {net})}));
const symbol = {shapes: [], pins: [{x: -5, y: 0, number: "1", name: ""}, {x: 5, y: 0, number: "2", name: ""}]};
const from = {kind: "altium-schdoc", file: "Main.SchDoc", entry: "RES", library: "Lab.SchLib"};
const resistor = (id, value, extra) => ({id, name: "RES", prefix: "R", value, category: "Imported symbols", symbol: A.clone(symbol), source: {...from}, ...extra});
// A design as the importer gives it: each placement has a footprint definition of its own, and copies of a sheet share a link.
function design(parts, defs) {
  const project = A.project("Lab", defs), sheet = A.sheet("schematic", "Main"), board = A.sheet("pcb", "Main");
  sheet.sourceName = "Main.SchDoc"; board.sourceName = "Main.PcbDoc"; sheet.items = []; board.items = [];
  for (const [ref, def, footprint, placed = {}, {link = "l-" + ref, on = ref, part} = {}] of parts) {
    if (def) sheet.items.push({id: "s-" + sheet.items.length, kind: "part", def, x: 0, y: 0, angle: 0, ref, value: "", link, ...(part && {part})});
    if (!footprint) continue;
    project.library.push({id: "f-" + ref, name: footprint.name, category: "PCB footprints", footprint});
    board.items.push({id: "b-" + ref, kind: "part", def: "f-" + ref, x: 0, y: 0, angle: 0, layer: "Top", ref: on, value: "", link, ...placed});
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
    assert.ok(model.library.some(d => d.footprint.bodyModels), "and the STEP models in the board");
    assert.deepEqual(read("harvest", files => files.filter(f => !/SchDoc$/.test(f.name))).provenance.notes, ["Referenced file could not be opened: PiDP11IOExpander.SchDoc"], "a sheet that is not there is said");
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
    assert.deepEqual([...states.values()].filter(r => r.state !== "same").map(r => [r.state, r.id, r.there.id, r.fields]), [["different", changed[0].id, changed[0].id, ["description"]]]);
    // A file that cannot be read is said of its own component alone.
    const broken = await H.compare(model.library, pairing.rows, async id => { if (id === model.library[0].id) throw Error("Changed on disk."); return find(id); });
    assert.deepEqual([...broken.values()].map(r => r.message || r.state), ["Changed on disk.", ...model.library.slice(1).map(() => "same")]);

    // A component that is refused holds up no other, and a stop leaves the rest unwritten.
    const more = ["a", "b", "c"].map(id => ({...A.clone(model.library[0]), id: "new-" + id}));
    const mixed = await S.saveAll(S.library("lab"), [more[0], {...more[1], symbol: {shapes: [], pins: [{x: 0}]}}, more[2]], model);
    assert.deepEqual(mixed.map(r => !!r.error), [false, true, false]);
    const heavy = {...more[0], id: "new-heavy", description: "x".repeat(S.LIMITS.component)};
    assert.match((await S.saveAll(S.library("lab"), [heavy], model))[0].error.message, /larger than 16 MB/);
    const stop = new AbortController(), before = files.size;
    const part = await S.saveAll(S.library("lab"), ["d", "e"].map(id => ({...more[0], id: "new-" + id})), model, {signal: stop.signal, progress: () => stop.abort()});
    assert.equal(part.length, 1); assert.equal(files.size, before + 1);
    // The library's own file is never written over when it cannot be read, or is another component's.
    const lab = async () => (await S.scan(folder, {provider})).library, [mine] = model.library, file = [...files.keys()].find(p => p.endsWith("-" + mine.id + ".json")), good = files.get(file);
    for (const [text, why] of [[good.replace(/}\s*$/, ",}"), /cannot be read/], [JSON.stringify({...JSON.parse(good), id: "somebody-else"}), /holds another component/]]) {
      files.set(file, text);
      const [refused] = await S.saveAll(await lab(), [mine], model);
      assert.match(refused.error.message, why); assert.equal(files.get(file), text);
    }
    files.set(file, good);
    // What a save over the library's component replaces there is said, its 3D model and category as well.
    const at = model.library.findIndex(d => d.footprint.bodies3d?.length), there = A.clone(model.library[at]);
    Object.assign(there, {description: "Edited", category: "Connectors"}); there.footprint.bodies3d = [];
    const over = (await H.compare([model.library[at]], [pairing.rows[at]], async id => id === there.id ? there : null)).get(there.id);
    assert.match(H.remarks(pairing.rows[at], over), /^Differs from the library's in description, category, footprint drawing or 3D model/);
    // The files are written when only reading the folder again fails.
    const list = provider.list, now = await lab(), count = files.size;
    provider.list = async () => { if (files.size > count) throw Error("The folder is gone."); return list(); };
    const [kept] = await S.saveAll(now, [{...more[0], id: "new-last"}], model);
    assert.equal(kept.rev, 1); assert.match(kept.note, /could not be read again: The folder is gone/);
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
  {
    // Which component a part is: its link and designator together, by the first gate.
    const defs = [resistor("a", "10k"), resistor("b", "22k"), resistor("g1", "MCU"), resistor("g2", "A comment")];
    const of = parts => { const {library, report} = H.harvest(design(parts, defs)); return report.rows.map((r, i) => [r.refs.join(), library[i].value, r.missing]).sort((a, b) => a[0] < b[0] ? -1 : 1); };
    for (const fp of [r0402(), null]) assert.deepEqual(of([["R1", "a", fp, {}, {link: "x"}], ["R9", "b", fp, {}, {link: "x"}]]),
      [["R1", "10k", fp ? undefined : "footprint"], ["R9", "22k", fp ? undefined : "footprint"]], "copies of a sheet share their links, not their components");
    assert.deepEqual(of([["R6", "a", r0402(), {}, {on: "R6X"}], ["R6", null, r0402(), {}, {on: "R6Y"}]]), [["R6X,R6Y", "10k", undefined]], "the parts of a repeated channel are its one part on the sheet");
    assert.deepEqual(of([["R1", "a", null, {}, {link: "x"}], ["R9", "b", null, {}, {link: "x"}], ["R7", null, r0402(), {}, {link: "x"}]]).map(r => r[2]), ["footprint", "symbol", "footprint"], "one that could be either is neither");
    assert.deepEqual(of([["C17", "a", r0402(), {}, {link: "x"}], ["C35", null, r0402(), {}, {link: "x"}]]).map(r => [r[0], r[2]]), [["C17", undefined], ["C35", "symbol"]], "a copy whose sheet is not there is not the part it was copied with");
    assert.deepEqual(of([["U1", "g2", null, {}, {part: 7}], ["U1", "g1", r0402(), {}, {part: 1}], ["U1", "g2", null, {}, {part: 12}]]), [["U1", "MCU", undefined]]);

    // A different component never takes the place of another that the design uses, whichever has more parts.
    const cap = (id, volt) => ({...resistor(id, "100n"), parameters: {Voltage: volt}}), caps = [cap("b", "16V"), cap("c", "50V")];
    const one = H.harvest(design([["C1", "c", r0402()]], caps)).library[0], two = H.harvest(design([["C1", "b", r0402()], ["C2", "b", r0402()], ["C3", "c", r0402()]], caps));
    assert.equal(two.library[0].id, one.id, "the one with the most parts has the plain ID");
    const known = {...one, state: "released"}, at = async rows => [...(await H.compare(two.library, two.report.rows, async id => rows.find(d => d.id === id))).values()];
    const states = await at([known]);
    assert.deepEqual(states.map(r => r.state), ["new", "same"]); assert.notEqual(states[0].id, one.id);
    assert.deepEqual((await at([known, {...two.library[0], id: states[0].id}])).map(r => r.state), ["same", "same"], "and is found there the next time");
    // Changed there since, it may be either of them: neither replaces it.
    const unsure = await at([{...known, description: "Edited"}]);
    assert.deepEqual(unsure.map(r => [r.state, r.there, r.like.description]), [["new", undefined, "Edited"], ["new", undefined, "Edited"]]);
    assert.ok(unsure.every(r => r.id !== one.id)); assert.deepEqual(unsure.map(r => r.fields), [["parameters", "description"], ["description"]]);
    const more = H.fresh({model: {library: two.library}, provenance: {pairing: {rows: two.report.rows}, notes: ["Referenced file could not be opened: B.SchDoc"]}}, [known]);
    assert.deepEqual(more.library.map(d => [d.id, d.parameters.Voltage]), [[states[0].id, "16V"]]);
    assert.deepEqual(more.report.notes, ["Referenced file could not be opened: B.SchDoc", "RES (C3): Not the same as C1: parameters."]);

    // Altium's way to leave a pad without paste is meant, so a library takes the component.
    const bare = r0402(); bare.pads = bare.pads.map(p => ({...p, drill: 0, layer: "Top", pasteExpansion: -2}));
    const dry = H.harvest(design([["TP1", "a", bare]], defs)).library[0];
    assert.ok(dry.footprint.pads.every(p => p.noPaste)); assert.deepEqual(WaffleLibrary.validateDef(dry).errors, []);

    // A part on the bottom side is drawn from below, and is the same component.
    const lying = (layer, face, y) => ({name: "ODD", pads: [...pads(), {...pads()[0], number: "3", y, angle: y * 10, h: 3, tent: {[face]: true}}].map(p => ({...p, layer})), shapes: []});
    const over = lying("Top", "top", 4), under = lying("Bottom", "bottom", -4);
    const sides = H.harvest(design([["Q1", "a", over], ["Q2", "a", under, {layer: "Bottom"}]], defs));
    assert.deepEqual(sides.report.rows.map(r => [r.refs, r.drawings]), [[["Q1", "Q2"], undefined]]);
    assert.notEqual(WaffleLibraryPairing.lands(under), WaffleLibraryPairing.lands(over));

    // The solder mask is the board's: one component, which says so.
    const masked = H.harvest(design([["R1", "a", r0402()], ["R2", "a", {...r0402(), pads: pads().map(p => ({...p, maskExpansion: .05}))}]], defs));
    assert.deepEqual(masked.report.rows.map(r => [r.refs.length, r.drawings]), [[2, 2]]);
    // A sheet has one gate of a part placed, and the symbol of all of them.
    const sheet = ["|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0|WEIGHT=8", "|RECORD=31",
      "|RECORD=1|LIBREFERENCE=OPAMP|PARTCOUNT=3|CURRENTPARTID=2|LOCATION.X=100|LOCATION.Y=100|OWNERPARTID=-1|UNIQUEID=OPAMP001|SOURCELIBRARYNAME=C:\\\\Lab\\\\Amps.SchLib",
      ...[1, 2].map(gate => "|RECORD=2|OWNERINDEX=1|OWNERPARTID=" + gate + "|PINLENGTH=10|PINCONGLOMERATE=0|LOCATION.X=100|LOCATION.Y=100|NAME=IN|DESIGNATOR=" + gate),
      "|RECORD=34|OWNERINDEX=1|OWNERPARTID=-1|LOCATION.X=100|LOCATION.Y=110|TEXT=U1|NAME=Designator"].join("\r\n");
    const amp = harvestOf([{name: "Main.SchDoc", bytes: new TextEncoder().encode(sheet)}], "harvest").model.library[0];
    assert.deepEqual([amp.symbol.parts, amp.symbol.pins.map(p => [p.number, p.part]), amp.source.library, amp.source.entry], [2, [["1", 1], ["2", 2]], "Amps.SchLib", "OPAMP"]);
    console.log("PASS a part keeps its own component on copied sheets, channels and gates, and no component takes another's place");
  }
  {
    const land = o => ({number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", drill: 0, angle: 0, layer: "Top", ...o}), text = (o, as) => WaffleLibraryPairing.lands({pads: [land(o)]}, as);
    const stack = (mid, angle = 0, bottom = {w: 2, h: 2, shape: "round"}) => ({w: 2, h: 2, shape: "round", drill: .8, layer: "Multi", angle, padStack: {Top: {w: 2, h: 2, shape: "round"}, Mid: {w: 2, h: 2, shape: mid}, Bottom: bottom}});
    const slot = o => ({w: 2, h: 2, drill: .5, slotLength: .9, layer: "Multi", ...o}), oblong = {w: 2, h: 4, shape: "rect"};
    for (const [what, a, b] of [["corner radius", {shape: "roundrect", roundrectRadiusRatio: .05}, {shape: "roundrect", roundrectRadiusRatio: .5}], ["slot angle", slot(), slot({slotAngle: 90})],
      ["inner land", stack("round"), stack("rect")], ["turned oblong land on one layer", stack("round", 0, oblong), stack("round", 90, oblong)], ["mask", {maskExpansion: .05}, {maskExpansion: -10}],
      ["paste", {}, {pasteExpansion: -1}], ["tenting", {}, {tent: {bottom: true}}],
      ["a layer's own angle", stack("round", 0, oblong), stack("round", 0, {...oblong, angle: 45})], ["outline", {shape: "custom", poly: [[0, 0], [1, 0], [1, 1]]}, {shape: "custom", poly: [[0, 0], [5, 0], [1, 1]]}], ["turned oblong", {h: 2}, {h: 2, angle: 90}], ["45 degrees", {}, {angle: 45}], ["shape", {}, {shape: "round"}]]) assert.notEqual(text(a), text(b), what);
    for (const [what, a, b] of [["half a turn", {h: 2}, {h: 2, angle: 180}], ["a square's quarter", {}, {angle: -90}], ["a round land", {shape: "round"}, {shape: "round", angle: 37}],
      ["round on every layer", stack("round"), stack("round", 90)], ["a slot's half turn", slot(), slot({angle: 180})]]) assert.equal(text(a), text(b), what);
    assert.equal(text({maskExpansion: .05}, {openings: false}), text({}, {openings: false}));
    console.log("PASS lands differ by every layer, corner, slot and opening, and not by a turn that leaves them alike");
  }
});
