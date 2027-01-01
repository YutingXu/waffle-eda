"use strict";
// EasyEDA import (app/packages/import-export-eagle-easyeda/import-easyeda.js): Standard JSON schematics and boards, and the
// Professional line format inside an .epro ZIP, and the V3 record log. Fixtures in tests/fixtures/import are
// synthetic documents written for this test (MIT, like the rest of the repository).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
for (const f of ["model", "sch-objects", "board-shape", "board-shape-sources", "stackup", "polygon-pour", "kicad-export", "sexpr", "import-formats", "import-easyeda-log", "import-easyeda", "import-easyeda-pro", "net-intent", "signals", "rules", "import-link", "hierarchy", "zip"]) require(require("../support/app-source-paths.cjs").appFile(f + ".js"));
const A = Waffle, I = WaffleImportFormats, enc = new TextEncoder();
const bytes = n => new Uint8Array(fs.readFileSync(path.join(__dirname, "../fixtures/import", n)));
const near = (a, b, tol = 1e-3) => Math.abs(a - b) <= tol;
const nearP = (p, q, tol = 1e-3) => !!p && near(p[0], q[0], tol) && near(p[1], q[1], tol);
const valid = r => { const p = A.project("EasyEDA"); p.documents = r.documents; p.library = r.library; WaffleImportLink.reconcile(p, p.documents); return A.validate(p); };
const pinAt = (doc, defs, ref, n, kind) => {
  for (const part of doc.items.filter(i => i.kind === "part" && i.ref === ref)) {
    const hit = A.pins(part, defs.get(part.def), kind).find(q => q.number === n);
    if (hit) return hit;
  }
  return null;
};

// ------------------------------------------------------------------ helpers
{
  const lines = WaffleEasyEDAImport.svgPath("M 0 0 L 10 0 A 5 5 0 0 1 10 10 Z m 20 0 h 5 v 5");
  assert.equal(lines.length, 2);
  for (const p of lines[0].slice(2, -2)) assert.ok(near(Math.hypot(p[0] - 10, p[1] - 5), 5, 1e-6), "arc radius");
  assert.ok(lines[0].slice(2, -2).every(p => p[0] >= 10 - 1e-9), "sweep flag picks the right side");
  assert.deepEqual(lines[1], [[20, 0], [25, 0], [25, 5]]);
  // Deflate: fixed, dynamic and stored blocks round-trip through the ZIP reader.
  const files = I.unzip(bytes("demo-easyeda.epro"));
  assert.ok(files.get("README.txt").length > 10 && /^\["DOCTYPE"/.test(I.utf8(files.get("PCB/board1.epcb"))));
  assert.deepEqual(Array.from(I.base64("V2FmZmxl")), Array.from(enc.encode("Waffle")));
}

{
  const {pointSeg} = require("../support/segment-distance.cjs");
  const a = Math.PI / 6, u = [12 * Math.cos(a), 12 * Math.sin(a)], v = [-3 * Math.sin(a), 3 * Math.cos(a)];
  const d = "M " + u.join(" ") + " A 12 3 30 0 1 " + u.map(n => -n).join(" ");
  const source = {head: {docType: "3"}, shape: ["ARC~1~3~~" + d]};
  const [board] = I.readSet([{name: "ellipse.json", bytes: enc.encode(JSON.stringify(source))}])[0].documents;
  const [poly] = board.items;
  assert.equal(poly.layer, "Silk");
  assert.ok(nearP(poly.points[0], u.map(n => n * .254), .00005));
  assert.ok(nearP(poly.points.at(-1), u.map(n => -n * .254), .00005));
  for (let i = 0; i <= 512; i++) {
    const t = i * Math.PI / 512, at = u.map((x, j) => .254 * (x * Math.cos(t) + v[j] * Math.sin(t)));
    const miss = Math.min(...poly.points.slice(1).map((b, j) => pointSeg(at, poly.points[j], b)));
    assert.ok(miss <= .00516, "EasyEDA rotated arc chord error " + miss);
  }
}

// ------------------------------------------------------------------ Standard schematic
{
  const [r] = I.readSet([{name: "demo-easyeda-sch.json", bytes: bytes("demo-easyeda-sch.json")}]);
  valid(r);
  const doc = r.documents[0], defs = new Map(r.library.map(d => [d.id, d]));
  assert.equal(doc.kind, "schematic");
  assert.ok(nearP(pinAt(doc, defs, "R1", "1", "schematic").at, [96.52, 76.2]) && nearP(pinAt(doc, defs, "R1", "2", "schematic").at, [106.68, 76.2]));
  assert.ok(nearP(pinAt(doc, defs, "R2", "1", "schematic").at, [127, 71.12]) && nearP(pinAt(doc, defs, "R2", "2", "schematic").at, [127, 81.28]), "rotated symbol");
  const R1 = doc.items.find(i => i.ref === "R1"), R2 = doc.items.find(i => i.ref === "R2");
  assert.deepEqual([R1.value, defs.get(R1.def).footprintName, R1.parameters.Manufacturer, R2.angle], ["10k", "R0603", "Acme", 90]);
  assert.deepEqual(defs.get(R2.def).symbol.pins.map(q => [q.x, q.y]), [[-5.08, 0], [5.08, 0]], "rotated copies are stored unrotated");
  const power = doc.items.filter(i => i.kind === "power").map(p => [p.text, p.style, p.direction, p.x, p.y]).sort();
  assert.deepEqual(power, [["GND", "gnd", 3, 127, 86.36], ["VCC", "bar", 3, 93.98, 71.12]]);
  assert.ok(doc.items.some(i => i.kind === "netlabel" && i.text === "SIG") && doc.items.some(i => i.kind === "junction") && doc.items.some(i => i.kind === "noerc"));
  assert.ok(doc.items.some(i => i.kind === "label" && /fixture/.test(i.text)) && doc.items.some(i => i.kind === "graphic"));
  const c = A.connectivity(doc, defs), net = (ref, n) => c.byPin.get(doc.items.find(i => i.ref === ref).id + "/" + n);
  assert.deepEqual([net("R1", "2"), net("R2", "1"), net("R2", "2"), net("R1", "1")], ["SIG", "SIG", "GND", "VCC"]);
  // Sub-parts U1.1 and U1.2 become gates of one definition.
  const us = doc.items.filter(i => i.kind === "part" && i.ref === "U1");
  assert.equal(us.length, 2); assert.equal(us[0].def, us[1].def);
  assert.deepEqual([defs.get(us[0].def).symbol.parts, us.map(u => u.unit).sort()], [2, [1, 2]]);
  assert.ok(nearP(pinAt(doc, defs, "U1", "7", "schematic").at, [172.72, 76.2]));
  assert.deepEqual(A.pins(us.find(u => u.unit === 2), defs.get(us[0].def), "schematic").map(q => q.number).sort(), ["6", "7"]);
  console.log("PASS EasyEDA Standard schematic: symbols, rotation, pins, wires, labels, net flags and nets");
}

// ------------------------------------------------------------------ Standard PCB
{
  const [r] = I.readSet([{name: "demo-easyeda-pcb.json", bytes: bytes("demo-easyeda-pcb.json")}]);
  const p = valid(r), board = r.documents[0], defs = new Map(r.library.map(d => [d.id, d]));
  const box = A.bounds(board.outline);
  assert.ok(nearP(box.slice(0, 2), [0, 0]) && nearP(box.slice(2), [50.8, 25.4]), "outline relative to the canvas origin");
  assert.equal(board.boardShape.cutouts.length, 1);
  assert.ok(board.items.some(i => i.kind === "pad" && i.plated === false && near(i.drill, 3.048) && nearP([i.x, i.y], [48.26, 22.86])));
  const R1 = board.items.find(i => i.ref === "R1"), J1 = board.items.find(i => i.ref === "J1"), R3 = board.items.find(i => i.ref === "R3");
  assert.deepEqual([R1.value, R1.layer, R1.angle], ["10k", "Top", 0]);
  assert.ok(nearP(pinAt(board, defs, "R1", "1", "pcb").at, [10.668, 12.7]) && nearP(pinAt(board, defs, "R1", "2", "pcb").at, [14.732, 12.7]));
  assert.deepEqual([pinAt(board, defs, "R1", "1", "pcb").w, pinAt(board, defs, "R1", "1", "pcb").h], [1.524, 2.032]);
  assert.deepEqual(R1.pinNets, {1: "SIG", 2: "GND"});
  const fp = defs.get(R1.def).footprint;
  assert.ok(fp.shapes.some(s => s.layer === "Silk") && fp.shapes.some(s => s.style === "package"));
  // EasyEDA turns components the other way from Waffle (checked on real boards): LIB rotation 90 is -90.
  assert.equal(J1.angle, -90);
  const j = pinAt(board, defs, "J1", "1", "pcb");
  assert.ok(nearP(j.at, [38.1, 10.16]) && nearP(pinAt(board, defs, "J1", "2", "pcb").at, [38.1, 15.24]));
  assert.deepEqual([j.shape, j.layer, j.drill, j.angle], ["round", "Multi", 1.016, 0]);
  assert.equal(R3.layer, "Bottom");
  assert.deepEqual(R3.pinNets, {1: "GND"});
  const tracks = board.items.filter(i => i.kind === "track");
  assert.deepEqual(tracks.map(t => [t.layer, t.net, t.width, t.points.length]).sort(), [["Bottom", "GND", .254, 4], ["Top", "SIG", .254, 4]]);
  const via = board.items.find(i => i.kind === "via");
  assert.deepEqual([via.x, via.y, via.diameter, via.drill, via.net], [25.4, 7.62, .6096, .3048, "SIG"]);
  const pour = board.items.find(i => i.kind === "polygon");
  assert.deepEqual([pour.layer, pour.net, pour.clearance, pour.points.length, pour.removeDeadCopper], ["Bottom", "GND", .508, 4, true]);
  WafflePolygonPour.validate(pour);
  assert.ok(board.items.some(i => i.kind === "graphic" && i.layer === "Silk" && i.points.length > 3), "silk arc");
  assert.ok(board.items.some(i => i.kind === "label" && i.text === "EASYEDA"));
  assert.deepEqual(WaffleRules.stored(board, p).defaults, {clearance: .1524, trackWidth: .254, viaDrill: .3048});
  const k = WaffleKiCad.exportBoard(p, board);
  assert.deepEqual([k.counts.components, k.counts.vias, k.counts.segments], [3, 1, 6]);
  console.log("PASS EasyEDA Standard PCB: footprints, rotation, sides, pads, holes, tracks, vias, copper areas, outline and rules");
}

// ------------------------------------------------------------------ Professional .epro
{
  const [r] = I.readSet([{name: "demo-easyeda.epro", bytes: bytes("demo-easyeda.epro")}]);
  valid(r);
  const board = r.documents.find(d => d.kind === "pcb"), sheet = r.documents.find(d => d.kind === "schematic"), defs = new Map(r.library.map(d => [d.id, d]));
  const box = A.bounds(board.outline);
  assert.ok(nearP(box.slice(0, 2), [0, 0]) && nearP(box.slice(2), [50.8, 25.4]));
  const R1 = board.items.find(i => i.ref === "R1");
  assert.ok(nearP([R1.x, R1.y], [12.7, 12.7]));
  assert.ok(nearP(pinAt(board, defs, "R1", "1", "pcb").at, [11.684, 12.7]) && nearP(pinAt(board, defs, "R1", "2", "pcb").at, [13.716, 12.7]));
  assert.deepEqual(R1.pinNets, {1: "SIG", 2: "GND"});
  assert.equal(defs.get(R1.def).footprint.name, "R0603");
  assert.ok(board.items.some(i => i.kind === "track" && i.net === "SIG"));
  const via = board.items.find(i => i.kind === "via");
  assert.deepEqual([via.diameter, via.drill], [.6096, .3048]);
  assert.ok(board.items.some(i => i.kind === "polygon" && i.layer === "Bottom" && i.net === "GND"));
  assert.ok(nearP(pinAt(sheet, defs, "R1", "1", "schematic").at, [20.32, 25.4]));
  assert.ok(sheet.items.some(i => i.kind === "power" && i.text === "GND"));
  const c = A.connectivity(sheet, defs), id = sheet.items.find(i => i.ref === "R1").id;
  assert.deepEqual([c.byPin.get(id + "/1"), c.byPin.get(id + "/2")], ["SIG", "GND"]);
  console.log("PASS EasyEDA Pro archive: ZIP, board outline, footprints from the project library, pads, nets, pours, symbols and wires");
}
// ------------------------------------------------------------------ Pro: physical layers, stiffeners and own layers
{
  // Thicknesses are in mil. A V2 board lists its layers from top to bottom, a V3 board numbers them.
  const phys = [[3, null, 0, null, null], [5, "", 1.063, 3.3, .02], [1, null, .472, null, null], [361, "FR4", .984, 4.5, 0], [2, null, .472, null, null], [6, "", 1.063, 3.3, .02]];
  const layers = [[1, "TOP", "Top Layer"], [2, "BOTTOM", "Bottom Layer"], [59, "BOTTOM_STIFFENER", "Bottom Stiffener Layer"], [71, "CUSTOM", "Fold lines"], [72, "CUSTOM", "Custom2"]];
  const area = [["R", 0, 100, 200, 100, 0, 0]];
  const v2 = [["DOCTYPE", "PCB", "1.8"], ...layers.map(l => ["LAYER", ...l, 3, "#fff", 1, "#777", .5]), ...phys.map(p => ["LAYER_PHYS", ...p, 1]),
    ["LINE", "e1", 0, "", 71, 0, 0, 200, 0, 5, 0], ["FPC_FILL", "e2", 0, 59, "Polyimide", .1, area, 0]].map(r => JSON.stringify(r)).join("\n");
  const rec = (type, id, data, ticket) => JSON.stringify({type, id, ticket}) + "||" + JSON.stringify(data) + "|";
  const v3 = [rec("DOCHEAD", "DOCHEAD", {docType: "PCB", uuid: "a", client: "c"}, 1), ...layers.map(([layerId, layerType, layerName]) => rec("LAYER", JSON.stringify(["LAYER", layerId]), {layerId, layerType, layerName, use: true}, 2)),
    ...phys.map(([id, material, thickness, permittivity, lossTangent], i) => rec("LAYER_PHYS", JSON.stringify(["LAYER_PHYS", id]), {material, thickness, permittivity, lossTangent, zIndex: i}, 3)).reverse(),
    rec("LINE", "e1", {netName: "", layerId: 71, startX: 0, startY: 0, endX: 200, endY: 0, width: 5}, 4), rec("FPC_FILL", "e2", {layerId: 59, material: "Polyimide", thickness: .1, path: area}, 5)].join("\n");
  for (const [name, text] of [["flex.epcb", v2], ["flex.epcb2", v3]]) {
    const doc = I.readSet([{name, bytes: enc.encode(text)}])[0].documents[0];
    assert.deepEqual(doc.stackup.layers.filter(l => l.type !== "Overlay").map(l => [l.type, l.thickness, l.dk]),
      [["Solder Mask", .027, 3.3], ["Signal", .012, undefined], ["Dielectric", .025, 4.5], ["Signal", .012, undefined], ["Solder Mask", .027, 3.3]], name);
    assert.deepEqual(doc.items.map(i => [i.kind, i.layer, !!i.fill]), [["graphic", "Mechanical 2", false], ["graphic", "Mechanical 3", true]], name);
    assert.deepEqual(doc.layerNames, {"Mechanical 2": "Fold lines", "Mechanical 3": "Bottom Stiffener Layer"}, name);
    assert.equal(doc.stackup.main, undefined, "the file does not say that it is flex");
    for (const want of [/^Stiffeners of the file: Polyimide 0\.1 mm on Bottom Stiffener Layer$/, /uses EasyEDA's stiffener layers.*turn on Flex/, /layer "Fold lines" \(Mechanical 2\), layer "Bottom Stiffener Layer"/])
      assert.ok(doc.notes.some(n => want.test(n)), name + " " + want);
  }
  const bare = I.readSet([{name: "bare.epcb", bytes: enc.encode(v2.split("\n").filter(l => !l.includes("PHYS")).join("\n"))}])[0].documents[0];
  assert.equal(bare.stackup, undefined);
  assert.ok(bare.notes.some(n => /gives no thickness/.test(n)));
  // A panel lists the same table once for each of its boards. A table without the dielectric is not used, and the note says why.
  const read = lines => I.readSet([{name: "more.epcb", bytes: enc.encode(lines.join("\n"))}])[0].documents[0], lines = v2.split("\n"), table = lines.filter(l => l.includes("PHYS"));
  const panel = read([...lines, ...table, ...table]), partial = read(lines.filter(l => !l.includes("FR4")));
  assert.deepEqual(panel.stackup?.layers.map(l => l.thickness), read(lines).stackup.layers.map(l => l.thickness));
  assert.ok(!panel.notes.some(n => /standard layer stack/.test(n)));
  assert.equal(partial.stackup, undefined);
  assert.deepEqual(partial.notes.filter(n => /standard layer stack/.test(n)).map(n => n.split(",")[0]), ["The thicknesses in the file do not cover every copper layer and what is between them"]);
}

// ------------------------------------------------------------------ Pro V3 and V4: .eprj3 folders and .epro2 archives
{
  const names = ["sch/Main/Amplifier.esch2", "sch/Main/Input.esch2", "pcb/Main board.epcb2"];
  const folder = names.map(n => ({name: path.basename(n), bytes: bytes("eprj3/" + n)}));
  const archive = (...extra) => WaffleZip.create([{name: "project2.json", data: enc.encode("{}")},
    {name: "Demo.epru", data: enc.encode(folder.map(f => I.utf8(f.bytes)).join("") + extra.join(""))}], {date: new Date(2000, 0, 1)});
  const read = files => {
    const rs = I.readSet(files), documents = rs.flatMap(r => r.documents), library = rs.flatMap(r => r.library || []);
    valid({documents, library});
    const defs = new Map(library.map(d => [d.id, d])), p = A.project("EasyEDA"); p.documents = documents; p.library = library;
    return {documents, defs, nets: WaffleHierarchy.compile(p).nets, doc: name => documents.find(d => d.name === name)};
  };
  const index = {name: "Demo.eprj3", bytes: bytes("eprj3/Demo.eprj3")};
  for (const [label, files] of [["folder", [index, ...folder]], ["archive", [{name: "Demo.epro2", bytes: archive()}]]]) {
    const {documents, defs, nets, doc} = read(files), input = doc("Input"), amplifier = doc("Amplifier"), board = documents.find(d => d.kind === "pcb");
    assert.equal(documents.length, 3, label + ": a deleted sheet stays out");
    if (label === "archive") assert.deepEqual(documents.map(d => d.name), ["Main board", "Input", "Amplifier"], "sheets follow the project's order");
    // The last edit of a record wins, by ticket and then client; a deleted record is gone.
    assert.deepEqual(input.items.filter(i => i.kind === "label").map(i => [i.text, i.x, i.y]), [["Input stage", 25.4, 25.4]]);
    // Sheet Y points down, or up where the record says so.
    assert.ok(nearP(pinAt(input, defs, "R1", "1", "schematic").at, [20.32, 50.8]) && nearP(pinAt(input, defs, "R1", "2", "schematic").at, [30.48, 50.8]));
    assert.ok(nearP(pinAt(input, defs, "R2", "2", "schematic").at, [50.8, 71.12]), "a rotated part whose record points up");
    // A value that names the device shows its name, not its id.
    assert.deepEqual(input.items.filter(i => i.kind === "part").map(i => [i.ref, i.value]), [["R1", "RC0603"], ["R2", "4k7"]]);
    assert.ok(input.items.some(i => i.kind === "offsheet" && i.text === "OUT") && input.items.some(i => i.kind === "power" && i.text === "GND"));
    // Parts of one symbol are named by opaque ids; a pin type is the "Pin Type" attribute.
    assert.deepEqual(amplifier.items.filter(i => i.kind === "part").map(i => [i.ref, i.unit]), [["U1", 1], ["U1", 2]]);
    const amp = defs.get(amplifier.items.find(i => i.kind === "part").def).symbol;
    assert.deepEqual(amp.pins.map(q => [q.number, q.part, q.electrical]), [["1", 1, 0], ["2", 1, 2], ["4", 2, 0], ["5", 2, 2]]);
    assert.deepEqual(defs.get(amplifier.items.find(i => i.kind === "part").def).schDrawing.pins.map(t => [t.part, t.number, t.name]),
      [[1, "1", "IN1"], [1, "2", "OUT1"], [2, "4", "IN2"], [2, "5", "OUT2"]], "each part shows its own pin text");
    const resistor = defs.get(input.items.find(i => i.ref === "R1").def);
    assert.deepEqual(resistor.schDrawing.pins.map(t => [t.number, t.name]), [["1", ""], ["2", ""]], "a name EasyEDA hides stays hidden");
    assert.deepEqual(resistor.symbol.pins.map(q => [q.name, q.hideName, q.orientation, q.length]), [["A", true, "left", 2.54], ["B", true, "right", 2.54]]);
    assert.ok(amp.shapes.some(s => s.kind === "circle" && s.part === 1 && near(s.r, .381)), "a round ellipse (a pin-1 dot) is a circle");
    assert.ok(amp.shapes.some(s => s.part === 1 && s.points?.length > 3 && s.points.some(q => nearP(q, [1.27, 1.27], .01))), "a symbol arc passes through its middle point");
    // The short symbol joins SIG and OUT, which the port carries to the other sheet.
    const net = pin => nets.find(n => n.pins.some(q => q.ref + "." + q.pin.number === pin))?.pins.map(q => q.ref + "." + q.pin.number).sort();
    assert.deepEqual(net("U1.1"), ["R1.2", "R2.2", "U1.1"]);
    assert.deepEqual(net("U1.2"), ["U1.2", "U1.4"]);
    // The board: outline (the 3D shell is not one), layers, a bottom part, plated and unplated holes, pad nets.
    const box = A.bounds(board.outline);
    assert.ok(nearP(box.slice(0, 2), [0, -25.4]) && nearP(box.slice(2), [50.8, 0]));
    const part = ref => board.items.find(i => i.ref === ref);
    assert.deepEqual([part("R1").pinNets, part("R2").pinNets, part("R2").layer], [{1: "GND", 2: "SIG"}, {1: "SIG", 2: "OUT"}, "Bottom"]);
    assert.ok(nearP(pinAt(board, defs, "R1", "2", "pcb").at, [13.462, -12.7]));
    assert.deepEqual(defs.get(part("U1").def).footprint.pads.map(q => [q.number, !!q.drill, q.plated !== false]), [["1", true, true], ["2", true, true], ["4", true, true], ["5", true, true], ["", true, false]]);
    assert.deepEqual(defs.get(part("R1").def).footprint.pads.map(q => q.drill), [0, 0], "a zero-size hole is no hole");
    const tracks = board.items.filter(i => i.kind === "track");
    assert.deepEqual(tracks.map(i => i.layer), ["Top", "Inner 1"]);
    assert.ok(nearP(tracks[1].points.at(-1), [22.86, -15.24]), "the centre arc ends where the record says");
    assert.ok(board.items.some(i => i.kind === "polygon" && i.layer === "Bottom" && i.net === "GND"));
  }
  // The names and content that say what to do, damage, and a log with nothing to place.
  assert.throws(() => I.readSet([index]), /\.eprj3 together with the \.esch2 and \.epcb2/);
  const damaged = I.readSet([{name: "Demo.epro2", bytes: archive('{"type":"LINE","id":"x"}||{"broken\n', "no record\n", '{"type":"constructor","id":"y"}||{}|\n')}])[0];
  assert.equal(damaged.documents.length, 3);
  assert.ok(damaged.notes.some(n => /Damaged EasyEDA records/.test(n)));
  const panel = '{"type":"DOCHEAD"}||{"docType":"PANEL","client":"a","uuid":"p"}|\n{"type":"META","id":"META","ticket":1}||{"title":"Panel"}|\n';
  assert.throws(() => I.readSet([{name: "Panel.epro2", bytes: WaffleZip.create([{name: "Panel.epru", data: enc.encode(panel)}], {date: new Date(2000, 0, 1)})}]), /No supported documents/);
  console.log("PASS EasyEDA Pro V3 and V4: .eprj3 folder and .epro2 archive, edit replay, axes, parts, ports, short symbols, pads and layers");
}
// A malformed track must not shift the coordinate pairing of the remaining tokens.
{
  const input = {head: {docType: "3"}, shape: [
    "TRACK~1~1~MALFORMED~10 20 foo 30 40 50~broken~0",
    "TRACK~1~1~GOOD~0 20 30 40~good~0"
  ]};
  const [result] = I.readSet([{name: "points.json", bytes: enc.encode(JSON.stringify(input))}]);
  const tracks = result.documents[0].items.filter(i => i.kind === "track");
  assert.deepEqual(tracks.map(track => track.net), ["GOOD"]);
  assert.deepEqual(tracks[0].points, [[0, 5.08], [7.62, 10.16]]);
  assert.ok(result.notes.some(note => /malformed required values/.test(note)));
}
// A Pro arc is sampled to the 0.005 mm chord tolerance in millimetres, not in its file's mil: a
// semicircle of r 100 mm takes the 158 segments it needs (it took 986 when the tolerance was read in mil).
{
  const {pointSeg} = require("../support/segment-distance.cjs");
  const end = 200 / .0254, rows = [["DOCTYPE", "PCB", "1.1"], ["ARC", "a1", 0, "", 3, 0, 0, end, 0, 180, 5]];
  const [r] = I.readSet([{name: "arc.epcb", bytes: enc.encode(rows.map(x => JSON.stringify(x)).join("\n"))}]);
  const arc = r.documents[0].items.find(i => i.points?.length > 2);
  let worst = 0;
  for (let i = 0; i <= 2048; i++) {
    const t = Math.PI * i / 2048, at = [100 - 100 * Math.cos(t), 100 * Math.sin(t)].map((v, k) => k ? v * Math.sign(arc.points[arc.points.length >> 1][1]) : v);
    worst = Math.max(worst, Math.min(...arc.points.slice(1).map((q, j) => pointSeg(at, arc.points[j], q))));
  }
  assert.ok(arc.points.length - 1 >= 158 && arc.points.length - 1 <= 160, (arc.points.length - 1) + " segments");
  assert.ok(worst <= .005 + 1e-4, "chord error " + worst + " (points are rounded to 0.0001 mm)");
  // The same in a path: an arc segment (158) and a circle of r 100 mm (315).
  const paths = [["DOCTYPE", "PCB", "1.1"], ["POLY", "p1", 0, "", 3, 5, [0, 0, "ARC", 180, end, 0]], ["POLY", "p2", 0, "", 3, 5, ["CIRCLE", 0, 0, 100 / .0254]]];
  const [q] = I.readSet([{name: "paths.epcb", bytes: enc.encode(paths.map(x => JSON.stringify(x)).join("\n"))}]);
  const counts = q.documents[0].items.filter(i => i.points?.length > 2).map(i => i.points.length - 1).sort((x, y) => x - y);
  assert.ok(counts.length === 2 && counts[0] >= 158 && counts[0] <= 160 && counts[1] >= 315 && counts[1] <= 317, "path arc and circle segments " + counts);
}
// Pro pad nets name their component by id, so a PADNET row may come before the COMPONENT row.
{
  const pro = (name, rows) => I.readSet([{name, bytes: enc.encode(rows.map(r => JSON.stringify(r)).join("\n"))}])[0];
  for (const net of [["PADNET", "n1", 0, "c1", "1", "SIG"], ["PAD_NET", "c1", "1", "SIG", "p1"]]) {
    const comp = ["COMPONENT", "c1", 0, 1, 0, 0, 0, {}];
    for (const rows of [[net, comp], [comp, net]]) {
      const r = pro("nets.epcb", [["DOCTYPE", "PCB", "1.1"], ...rows]);
      assert.deepEqual(r.documents[0].items.find(i => i.kind === "part").pinNets, {1: "SIG"}, net[0] + " in either order");
    }
  }
  // A value that is present but not a number rejects its record instead of reading as 0.
  const malformed = r => assert.ok(r.notes.some(note => /malformed required values/.test(note)));
  const wire = pro("wire.esch", [["DOCTYPE", "SCH", "1.1"], ["WIRE", "w1", [[0, 0, 10, 0, "X", 30, 40, 30]], "st"], ["WIRE", "w2", [[0, 0, 10, 0]], "st"]]);
  assert.deepEqual(wire.documents[0].items.filter(i => i.kind === "wire").map(w => w.points), [[[0, 0], [2.54, 0]]]);
  malformed(wire); valid(wire);
  const line = pro("line.epcb", [["DOCTYPE", "PCB", "1.1"], ["LINE", "l1", 0, "N", 1, 10, 10, "bad", 20, 10], ["LINE", "l2", 0, "N", 1, 0, 0, 10, 0, 10]]);
  assert.deepEqual(line.documents[0].items.filter(i => i.kind === "track").map(t => t.points), [[[0, 0], [.254, 0]]]);
  malformed(line);
  const path = pro("path.epcb", [["DOCTYPE", "PCB", "1.1"], ["POLY", "p1", 0, "", 3, 10, [0, 0, "L", 10, "X", 20, 0]], ["VIA", "v1", 0, "", "", "nope", 0, 12, 24]]);
  assert.deepEqual(path.documents[0].items.filter(i => i.kind === "graphic" || i.kind === "via"), []);
  malformed(path);
  // A Pro schematic component with a malformed position is skipped without failing the sheet.
  const comp = pro("comp.esch", [["DOCTYPE", "SCH", "1.1"], ["COMPONENT", "c1", "sym.1", "bad", 0, 0, 0], ["WIRE", "w1", [[0, 0, 10, 0]], "st"]]);
  assert.equal(comp.documents[0].items.filter(i => i.kind === "wire").length, 1);
  malformed(comp);
  // Standard: a bad footprint child drops that child only, and a stray path token rejects the path.
  const std = {head: {docType: "3"}, shape: [
    "LIB~100~100~package`R0603`~0~~g1~~~#@$TRACK~1~3~~100 100 bad 110#@$TRACK~1~3~~90 100 110 100~t2~0#@$TEXT~P~100~95~0.8~0~0~3~~4~R1~~~t3",
    "ARC~1~3~~M 0 0 A 5 5 0 0 1 X 10 10~a1~0",
    "ARC~1~3~~M 0 0 A 5 5 0 0 1 10~a2~0"
  ]};
  const [board] = I.readSet([{name: "std.json", bytes: enc.encode(JSON.stringify(std))}]);
  const R1 = board.documents[0].items.find(i => i.kind === "part");
  assert.equal(R1.ref, "R1");
  assert.deepEqual(board.library.find(d => d.id === R1.def).footprint.shapes.map(s => s.points.length), [2]);
  assert.equal(board.documents[0].items.filter(i => i.kind === "graphic").length, 0, "malformed arc paths are skipped");
  malformed(board);
  assert.throws(() => WaffleEasyEDAImport.svgPath("M 0 0 L 10 X 20 30"), /Invalid EasyEDA path/);
  const [sheet] = I.readSet([{name: "sheet.json", bytes: enc.encode(JSON.stringify({head: {docType: "1"}, shape: ["J~bad~0", "J~10~0"]}))}]);
  assert.deepEqual(sheet.documents[0].items.filter(i => i.kind === "junction").map(j => [j.x, j.y]), [[2.54, 0]]);
  console.log("PASS EasyEDA malformed numbers reject their record; pad nets read in any order");
}
// A record is read in full before anything is added, and only required fields reject it: a
// malformed minor field (rotation, drill, label angle or position) reads as its default with a note.
{
  const pro = (name, rows) => I.readSet([{name, bytes: enc.encode(rows.map(r => JSON.stringify(r)).join("\n"))}])[0];
  const std = (name, data) => I.readSet([{name, bytes: enc.encode(JSON.stringify(data))}])[0];
  const skippedNote = r => r.notes.some(note => /malformed required values/.test(note));
  const minorNote = r => r.notes.some(note => /optional values were replaced by their defaults/.test(note));
  // A Pro wire with a malformed later segment is skipped whole, so no segment is left without its net.
  const wires = pro("w.esch", [["DOCTYPE", "SCH", "1.1"], ["WIRE", "w1", [[0, 0, 10, 0], [10, 0, 10, "X"]], "st"], ["WIRE", "w2", [[0, 20, 10, 20]], "st"],
    ["ATTR", "a1", "w1", "NET", "VCC", false, 0, 0, 0], ["ATTR", "a2", "w2", "NET", "VCC", false, 1, 0, 20, "bad"]]);
  const sheetItems = wires.documents[0].items;
  assert.deepEqual(sheetItems.filter(i => i.kind === "wire").map(w => [w.points, w.net]), [[[[0, -5.08], [2.54, -5.08]], "VCC"]]);
  // The wire's net label keeps its place when only its angle is malformed.
  assert.deepEqual(sheetItems.filter(i => i.kind === "netlabel").map(l => [l.text, l.angle]), [["VCC", 0]]);
  assert.ok(skippedNote(wires) && minorNote(wires)); valid(wires);
  // Standard footprint pad: a malformed rotation keeps the pad and its net; a malformed position drops it.
  const board = std("s.json", {head: {docType: "3"}, shape: [
    "LIB~100~100~package`R`~0~~g1~~~#@$PAD~RECT~100~100~6~6~1~NETA~1~0~~0~p1#@$PAD~RECT~110~100~6~6~1~NETB~2~0~~bad~p2#@$PAD~RECT~bad~100~6~6~1~NETC~3~0~~0~p3#@$TEXT~P~100~95~0.8~0~0~3~~4~R1~~~t3",
    "VIA~120~100~2.4~SIG~bad~v1~~"]});
  const part = board.documents[0].items.find(i => i.kind === "part");
  assert.deepEqual(part.pinNets, {1: "NETA", 2: "NETB"});
  assert.deepEqual(board.library.find(d => d.id === part.def).footprint.pads.map(p => [p.number, p.angle]), [["1", 0], ["2", 0]]);
  // A via with a malformed drill keeps the default drill (half its diameter).
  assert.deepEqual(board.documents[0].items.filter(i => i.kind === "via").map(v => [v.net, v.drill]), [["SIG", .3048]]);
  assert.ok(skippedNote(board) && minorNote(board));
  // A Pro pad with a malformed rotation keeps its place and net.
  const pad = pro("pad.epcb", [["DOCTYPE", "PCB", "1.1"], ["PAD", "p1", 0, "SIG", 1, "1", 0, 0, "bad", null, ["RECT", 20, 20]]]);
  assert.deepEqual(pad.documents[0].items.filter(i => i.kind === "pad").map(p => [p.net, p.angle, p.w]), [["SIG", 0, .508]]);
  assert.ok(minorNote(pad) && !skippedNote(pad));
  // A Standard symbol pin whose name label has a malformed position keeps its connection point and its text.
  const pin = (n, label) => "P~show~0~" + n + "~" + (370 + 10 * n) + "~300~180~g" + n + "~0^^" + (370 + 10 * n) + "~300^^M " + (370 + 10 * n) + " 300 h 10~#880000^^" + label + "~300~0~P" + n + "~start~~~#0000FF^^1~380~300~0~" + n + "~end~~~#0000FF";
  const sheet = std("sym.json", {head: {docType: "1"}, shape: ["LIB~400~300~package`R0603`pre`R?`~bad~0~gge1~0#@$T~P~395~285~0~#000080~Arial~~~~~comment~R1~1~start~gge2~0#@$" + pin(1, "1~bad") + "#@$" + pin(2, "1~395")]});
  const sym = sheet.documents[0].items.find(i => i.kind === "part");
  const {symbol, schDrawing} = sheet.library.find(d => d.id === sym.def);
  assert.deepEqual(symbol.pins.map(p => [p.number, p.x, p.y]), [["1", -5.08, 0], ["2", -2.54, 0]]);
  assert.deepEqual(schDrawing.pins.map(t => [t.number, t.name]), [["1", "P1"], ["2", "P2"]]);
  assert.ok(!symbol.shapes.some(s => s.kind === "text"), "pin text is stored once, as pin text");
  assert.ok(minorNote(sheet) && !skippedNote(sheet));
  // A slotted pad with malformed slot points keeps its slotLength and reports a minor note instead of dropping.
  const badSlot = std("slot.json", {head: {docType: "3"}, shape: [
    "PAD~OVAL~100~100~12~6~11~~1~1.5~~30~~8~bad_pts~Y~p1"
  ]});
  const spad = badSlot.documents[0].items.find(i => i.kind === "pad");
  assert.ok(spad && spad.slotLength > spad.drill);
  assert.ok(minorNote(badSlot) && !skippedNote(badSlot));
  // A closed path or polygon that already ends on its start is not closed a second time, and a pin line of no
  // length draws nothing: before, each Standard save and reopen added a point to every closed shape and a
  // zero-length path per pin.
  assert.deepEqual(WaffleEasyEDAImport.svgPath("M 0 0 L 10 0 L 10 10 L 0 0 Z"), [[[0, 0], [10, 0], [10, 10], [0, 0]]]);
  assert.deepEqual(WaffleEasyEDAImport.svgPath("M 0 0 L 10 0 L 10 10 Z"), [[[0, 0], [10, 0], [10, 10], [0, 0]]]);
  const flat = n => "P~show~0~" + n + "~" + (370 + 10 * n) + "~300~180~g" + n + "~0^^" + (370 + 10 * n) + "~300^^M " + (370 + 10 * n) + " 300 h 0~#880000^^0~300~0~P" + n + "~start~~~#0000FF^^1~380~300~0~" + n + "~end~~~#0000FF";
  const closed = std("closed.json", {head: {docType: "1"}, shape: ["LIB~400~300~package`R0603`pre`R?`~0~0~gge1~0#@$PG~380 290 420 290 420 310 380 310 380 290~#880000~1~0~none~gge2~0#@$" +
    "PG~380 295 390 295 390 305~#880000~1~0~none~gge3~0#@$" + flat(1) + "#@$" + flat(2)]});
  const drawn = closed.library.find(d => d.symbol).symbol;
  assert.deepEqual(drawn.shapes.map(s => [s.kind, s.points.length]), [["path", 5], ["path", 4]], "one closing point each, and no pin line of no length");
  assert.equal(drawn.pins.length, 2);
  console.log("PASS EasyEDA records parse in full before they are added; malformed minor fields read as defaults; closed shapes close once");
}

assert.throws(() => I.read("x.json", enc.encode('{"head":{"docType":"2"}}')), /library/);
assert.throws(() => I.read("x.json", enc.encode('{"a":1}')), /not an EasyEDA/);
