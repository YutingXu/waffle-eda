"use strict";

const assert = require("node:assert/strict");
const WaffleCommandsHeadless = require("../support/command-host.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "kernel/runtime/project-session", "parts", "sch-objects", "sch-object-tools", "hierarchy", "stackup", "viastack", "hdi",
  "find-replace", "rooms", "pcb-draw", "arrange", "legacy-command-contract", "proposal", "commit", "headless-keeper", "sheet-followers", "commands-headless", "spatial", "pcb-appearance", "pcb-pours", "polygon-pour",
  "wire-edit", "edit-selection", "channels", "sch-place", "eco", "rules", "pcb-edit", "teardrops", "smart-guides", "query-fields", "sch-author", "sch-appearance", "erc", "panel", "drawing"])
  require(appFile(name + ".js"));
const A = Waffle, H = WaffleCommandsHeadless;

// A rejected add_items batch leaves the existing item list intact.
{
  const project = A.project("Add items");
  const pcb = project.documents.find(doc => doc.kind === "pcb");
  const via = {id: "existing", kind: "via", x: 1, y: 2, diameter: .6, drill: .3, layer: "Multi"};
  pcb.items.push(via);
  const items = pcb.items;
  const first = {...via, id: "added", x: 3};
  for (const invalid of [{kind: "not-a-kind"}, {...via}]) {
    assert.throws(() => H.run(project, "add_items", {document_id: pcb.id, items: [first, invalid]}));
    assert.deepEqual(items, [via], "reject the entire batch");
    assert.equal(pcb.items, items);
    assert.equal(pcb.items[0], via);
  }
  assert.deepEqual(H.run(project, "add_items", {document_id: pcb.id, items: [first]}).added, ["added"]);
  assert.deepEqual(pcb.items.map(item => item.id), ["existing", "added"]);
}

// add_items builds schematic objects through WaffleSchObjects.make: the smallest item of every
// schematic kind is accepted, a power port is the one add_power_port places, and a refused batch
// names the item, its kind and the field, and adds nothing.
{
  const project = A.project("Schematic items"), sch = project.documents.find(doc => doc.kind === "schematic");
  const smallest = [{kind: "power", x: 10, y: 10, text: "+3V3"}, {kind: "port", x: 0, y: 0, text: "SDA"}, {kind: "offsheet", x: 0, y: 5, text: "N"},
    {kind: "sheetsymbol", x: 40, y: 40}, {kind: "bus", points: [[0, 0], [10, 0]]}, {kind: "busentry", x: 5, y: 0}, {kind: "noerc", x: 1, y: 1},
    {kind: "directive", x: 3, y: 3, directiveKind: "netClass", netClass: "PWR"}, {kind: "compilemask", x: 0, y: 0, w: 10, h: 10},
    {kind: "blanket", x: 0, y: 0, w: 10, h: 10}, {kind: "textframe", x: 0, y: 0, w: 10, h: 10, text: "Note"},
    {kind: "signalharness", points: [[0, 0], [10, 0]]}, {kind: "harnessconnector", x: 0, y: 0, w: 10, h: 10}];
  for (const item of smallest) assert.doesNotThrow(() => H.run(project, "add_items", {document_id: sch.id, items: [item]}), item.kind);
  const fields = ({id, ...rest}) => rest, byId = id => sch.items.find(item => item.id === id);
  for (const net of ["GND", "AGND", "EARTH", "+3V3", "-12V", "USB_DP"]) {
    const placed = WaffleSchAuthor.addPowerPort(project, {sheet: sch.id, net, x: 25.4, y: 25.4});
    const added = H.run(project, "add_items", {document_id: sch.id, items: [{kind: "power", x: 25.4, y: 25.4, text: net}]}).added[0];
    assert.deepEqual(fields(byId(added)), fields(byId(placed.id)), net + ": add_items and add_power_port place the same port");
  }
  const before = sch.items.slice();
  assert.throws(() => H.run(project, "add_items", {document_id: sch.id, items: [{kind: "noerc", x: 0, y: 0}, {kind: "port", x: 0, y: 0, text: "A", io: "in"}]}),
    {message: "item[1] (port): io \"in\" is not valid; it is one of unspecified, input, output, bidirectional. Nothing was added."});
  assert.throws(() => H.run(project, "add_items", {document_id: sch.id, items: [{kind: "power", x: 0, y: 0, text: "GND", style: "triangle"}]}),
    {message: "item[0] (power): style \"triangle\" is not valid; it is one of circle, arrow, bar, wave, gnd, signal, earth. Nothing was added."});
  assert.deepEqual(sch.items, before, "a refused batch adds nothing");
}

// add_items makes an internal plane pour with its pullback on a Plane-type inner layer, numbered for
// its layer by the pour engine; it refuses one on any other layer.
{
  const project = A.project("Plane");
  const pcb = project.documents.find(doc => doc.kind === "pcb");
  pcb.stackup = WaffleStackup.preset(6);
  const plane = {kind: "polygon", points: [[0, 0], [20, 0], [20, 10]], layer: "Inner 1", net: "GND", boardClearance: .5, powerPlane: {}};
  const added = H.run(project, "add_items", {document_id: pcb.id, items: [plane, {...plane, net: "VCC", layer: "Inner 4"}, {...plane, net: "GND2"}]}).added;
  assert.deepEqual(added.map(id => pcb.items.find(i => i.id === id).powerPlane.sourceLayer), ["PLANE1", "PLANE2", "PLANE1"]);
  assert.equal(pcb.items.find(i => i.id === added[0]).boardClearance, .5);
  for (const layer of ["Top", "Inner 2"])
    assert.throws(() => H.run(project, "add_items", {document_id: pcb.id, items: [{...plane, layer}]}), /layer stack type is Plane/);
  assert.throws(() => H.run(project, "add_items", {document_id: pcb.id, items: [{...plane, powerPlane: {sourceLayer: "MID1"}}]}));
}

// Align rebuilds the teardrops of what it moved.
{
  const def = {id: "d", name: "D", prefix: "R", symbol: {shapes: [], pins: []},
    footprint: {pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}};
  const project = A.project("Teardrops", [def]), pcb = project.documents.find(doc => doc.kind === "pcb"), defs = new Map([["d", def]]);
  const part = (id, x, y) => ({id, kind: "part", def: "d", ref: id, value: "", x, y, pinNets: {1: "N"}});
  pcb.items.push(part("a", 10, 10), part("b", 20, 12), {id: "t", kind: "track", layer: "Top", net: "N", width: .25, points: [[10, 10], [10, 20]]});
  pcb.items.push(...WaffleTeardrops.plan(pcb, defs, {}).add);
  assert.ok(pcb.items.some(item => item.teardrop));
  H.run(project, "align", {document_id: pcb.id, ids: ["a", "b"], mode: "right"});
  assert.equal(pcb.items.find(item => item.id === "a").x, 20);
  assert.deepEqual(WaffleRules.staleTeardrops(pcb, defs), []);
}

// Align, distribute and rotate end as an edit in the editor does: an attached dimension goes with its objects.
{
  const project = A.project("Dimensions"), pcb = project.documents.find(doc => doc.kind === "pcb");
  const via = (id, x, y) => ({id, kind: "via", x, y, diameter: .6, drill: .3, net: ""}), item = id => pcb.items.find(i => i.id === id);
  const dim = {...WafflePCBDraw.dimensionItem("aligned", [[10, 10], [20, 12]], {offset: -2, refs: [{id: "a"}, {id: "c"}]}), id: "d", locked: true};
  pcb.items.push(via("a", 10, 10), via("b", 13, 11), via("c", 20, 12), dim);
  const measures = why => assert.deepEqual(item("d").points, [[item("a").x, item("a").y], [item("c").x, item("c").y]], why);
  H.run(project, "align", {document_id: pcb.id, ids: ["a", "c"], mode: "top"}); assert.equal(item("c").y, 10); measures("align");
  H.run(project, "distribute", {document_id: pcb.id, ids: ["a", "b", "c"], axis: "x", gap: 4}); assert.notEqual(item("c").x, 20); measures("distribute");
  const was = item("c").x; H.run(project, "rotate", {document_id: pcb.id, ids: ["a", "c"]}); assert.notEqual(item("c").x, was); measures("rotate");
}

// A union that a locked member holds is not turned or flipped in part, as in the editor.
{
  const project = A.project("Union"), pcb = project.documents.find(doc => doc.kind === "pcb");
  pcb.items.push(...["a", "b", "free"].map((id, k) => ({id, kind: "via", x: 10 * k, y: 0, diameter: .6, drill: .3, net: "", ...(k < 2 && {unionId: "union:1"}), ...(k === 1 && {locked: true})})));
  const text = JSON.stringify(project), run = (name, args) => H.run(project, name, {document_id: pcb.id, ...args});
  for (const ids of [["a", "b", "free"], ["a", "free"]]) {
    assert.throws(() => run("rotate", {ids}), /Nothing changed: Grouped objects stay together\. .*locked/); assert.equal(JSON.stringify(project), text);
  }
  assert.throws(() => run("flip_side", {ids: ["a"]}), /Grouped objects stay together/); assert.equal(JSON.stringify(project), text);
  assert.deepEqual(run("rotate", {ids: ["b", "free"]}).skipped, ["b"], "a locked object chosen with others outside its union is skipped, as before");
  assert.equal(run("rotate", {ids: ["a", "b"], include_locked: true}).rotated.length, 2);
}

// Rotate, mirror and align in the Master channel reach the linked channels, and one of a linked channel is its override.
{
  const pins = [["1", -2.54], ["2", 2.54]].map(([number, x]) => ({number, name: number, x, y: 0}));
  const project = A.project("Channels", [{id: "r", name: "R", prefix: "R", symbol: {shapes: [], pins}}]), sch = project.documents.find(doc => doc.kind === "schematic");
  const frame = (id, x) => ({id, kind: "textframe", role: "frame", x, y: 0, w: 38.1, h: 25.4, text: id});
  const part = (id, ref, x, y) => ({id, kind: "part", def: "r", ref, value: "10k", x, y, angle: 0, pinNets: {}}), item = id => sch.items.find(i => i.id === id);
  sch.items.push(frame("f1", 0), frame("f2", 50.8), part("a1", "R1_CH1", 10.16, 7.62), part("b1", "R2_CH1", 20.32, 17.78), part("a2", "R1_CH2", 60.96, 7.62), part("b2", "R2_CH2", 71.12, 17.78));
  const channel = (n, role, members) => ({id: "c" + n, label: "CH" + n, role, ordinal: n, dx: (n - 1) * 50.8, dy: 0, frameId: "f" + n, members});
  sch.channelGroups = [{id: "g", prefix: "CH", channels: [channel(1, "master", {a: "a1", b: "b1"}), channel(2, "linked", {a: "a2", b: "b2"})]}];
  const defs = () => new Map(project.library.map(d => [d.id, d])), inStep = () => WaffleSchChannels.inStep(project, sch, defs(), sch.channelGroups[0]);
  const run = (name, args) => H.run(project, name, {document_id: sch.id, ...args});
  assert.ok(inStep());
  run("rotate", {ids: ["a1"]}); assert.deepEqual([item("a1").angle, item("a2").angle, item("b2").angle, inStep()], [90, 90, 0, true]);
  run("mirror", {ids: ["b1"], axis: "x"}); assert.ok(item("b1").mirror && item("b2").mirror && inStep());
  run("align", {ids: ["a1", "b1"], mode: "hcenter"}); assert.ok(Math.abs(item("b2").x - item("b1").x - 50.8) < 1e-9 && item("a1").x === item("b1").x && inStep());
  run("rotate", {ids: ["a2"]}); assert.deepEqual([item("a1").angle, item("a2").angle, sch.channelGroups[0].channels[1].overrides.a.includes("angle"), inStep()], [90, 180, true, true]);
  // A locked copy goes along, as in the editor, and is named. A locked object that was asked for itself still stays.
  item("b2").locked = true;
  assert.deepEqual(run("rotate", {ids: ["b1"]}).followed, ["b2"]); assert.ok(item("b1").angle === 90 && item("b2").angle === 90 && inStep());
  assert.deepEqual(run("mirror", {ids: ["b1"], axis: "x"}).followed, ["b2"]); assert.ok(!item("b1").mirror && !item("b2").mirror && inStep());
  assert.deepEqual(run("align_to_grid", {ids: ["b1"], grid: 5.08}).followed, ["b2"]); assert.ok(inStep());
  const stays = run("rotate", {ids: ["b2"]}); assert.deepEqual([stays.rotated, stays.skipped, stays.followed], [[], ["b2"], undefined]);
}

// Distribute works around a locked object, says so when only locked ones would move, and moves them when asked to.
{
  const project = A.project("Posts"), pcb = project.documents.find(doc => doc.kind === "pcb"), xs = () => pcb.items.map(i => +i.x.toFixed(6));
  const run = (at, args) => {
    pcb.items = at.map((x, k) => ({id: "v" + k, kind: "via", x, y: 0, diameter: 1, drill: .5, net: "", ...(k === 1 && {locked: true})}));
    return H.run(project, "distribute", {document_id: pcb.id, ids: pcb.items.map(i => i.id), axis: "x", ...args});
  };
  const says = ({skipped, kept, locked_moved}) => [skipped, kept, locked_moved], stayed = "locked objects stayed where they are";
  let r = run([0, 10, 12, 30]); assert.deepEqual(xs(), [0, 10, 20, 30]); assert.deepEqual(says(r), [["v1"], [stayed], []]);
  r = run([0, 10, 12, 30], {gap: 1}); assert.deepEqual(xs(), [8, 10, 12, 14]); assert.deepEqual(says(r), [["v1"], [stayed], []]);
  // The given gap can't hold on both sides of what lies between two locked objects.
  r = run([9, 0, 3], {gap: 1}); assert.deepEqual(xs(), [4, 0, 2]); assert.deepEqual(says(r), [["v1"], [stayed], []]);
  pcb.items = [0, 3, 9].map((x, k) => ({id: "v" + k, kind: "via", x, y: 0, diameter: 1, drill: .5, net: "", ...(k !== 1 && {locked: true})}));
  r = H.run(project, "distribute", {document_id: pcb.id, ids: ["v0", "v1", "v2"], axis: "x", gap: 1}); assert.deepEqual(xs(), [0, 4.5, 9]);
  assert.deepEqual(says(r), [["v0", "v2"], [stayed, "objects between two locked ones share the room there evenly, not at the given gap"], []]);
  r = H.run(project, "distribute", {document_id: pcb.id, ids: ["v0", "v1", "v2"], axis: "x", gap: 3.5}); assert.deepEqual(says(r), [["v0", "v2"], [stayed], []], "the gap they have");
  assert.throws(() => run([0, 3, 30]), /locked/); assert.deepEqual(xs(), [0, 3, 30]);
  r = run([0, 3, 30], {include_locked: true}); assert.deepEqual(xs(), [0, 15, 30]); assert.deepEqual(says(r), [undefined, undefined, ["v1"]]);
}

// Exact IDs win over a name on an earlier document.
{
  const project = A.project("Document lookup");
  const [sch, pcb] = project.documents;
  const grid = sch.grid;
  sch.name = pcb.id;
  const changed = H.run(project, "set_grid", {document_id: pcb.id, grid: 1.5});
  assert.equal(changed.document_id, pcb.id);
  assert.equal(pcb.grid, 1.5);
  assert.equal(sch.grid, grid);
  assert.equal(H.run(project, "set_grid", {document_id: pcb.name, grid: .5}).document_id, pcb.id);
  assert.equal(pcb.grid, .5);
}

// sheet_setup sets a sheet's size and orientation through the Properties inspector's writer
// (WaffleSchAppearance.setSheetSetup) and reads them without either; add_document takes the same setup
// for a schematic. Every refusal names the argument and the choices, and changes nothing.
{
  const project = A.project("Sheet setup"), [sch, pcb] = project.documents, run = args => H.run(project, "sheet_setup", args);
  assert.equal(H.kind("sheet_setup", {}), "read");
  assert.equal(H.kind("sheet_setup", {orientation: "portrait"}), "edit");
  const altiumA4 = {size: "Altium A4", orientation: "landscape", width: 292.1, height: 193.04};
  assert.deepEqual(run({}), {document_id: sch.id, ...altiumA4}, "a sheet saved without a setup is Altium A4");
  sch.sheet = {titleBlock: "iso", zones: {x: 3}};
  assert.deepEqual(run({document_id: sch.name, size: "A3", orientation: "portrait"}),
    {document_id: sch.id, before: altiumA4, size: "A3", orientation: "portrait", width: 297, height: 420});
  assert.deepEqual(sch.sheet, {titleBlock: "iso", size: "A3", orientation: "portrait"}, "the zones of the old paper go; the title block stays");
  const kept = sch.sheet;
  assert.deepEqual(run({size: "A3"}).size, "A3");
  assert.equal(sch.sheet, kept, "the same size again changes nothing");
  const refused = [
    [{document_id: pcb.id, size: "A3"}, "document_id " + JSON.stringify(pcb.id) + " (Board layout) is a PCB layout; this command takes a schematic sheet. list_documents lists the documents with their IDs."],
    [{size: "B5"}, "size \"B5\" is not a size this sheet offers; it is one of " + WaffleSchAppearance.sheetSizes.map(s => s.name).join(", ") + ", none (none: an infinite sheet)."],
    [{size: "source"}, /^size "source" is not a size this sheet offers; it is one of A4, A3, /],
    [{orientation: "upright"}, "orientation \"upright\" is not an orientation; it is one of landscape, portrait."],
  ];
  for (const [args, message] of refused) assert.throws(() => run(args), {message}, JSON.stringify(args));
  assert.equal(sch.sheet, kept, "a refusal changes nothing");
  // An infinite sheet has no orientation until it gets a paper size again.
  assert.deepEqual(run({size: "none"}), {document_id: sch.id, before: {size: "A3", orientation: "portrait", width: 297, height: 420}, size: "none"});
  assert.throws(() => run({orientation: "landscape"}), /^Error: orientation "landscape" needs a paper size, and this sheet is infinite; give size too, one of A4, /);
  assert.deepEqual(run({size: "ANSI B", orientation: "landscape"}).width, 431.8);
  assert.equal(sch.sheet.infinite, undefined);
  // A sheet that keeps its source document's frame offers only that frame and an infinite sheet.
  sch.schDrawing = {width: 250, height: 180};
  assert.deepEqual(run({}), {document_id: sch.id, size: "source", width: 250, height: 180});
  assert.throws(() => run({size: "A3"}), {message: "size \"A3\" is not a size this sheet offers (it keeps the frame of its source document); it is one of source, none (none: an infinite sheet)."});
  assert.throws(() => run({orientation: "portrait"}), /orientation "portrait" does not apply: this sheet keeps the frame of its source document/);
  assert.equal(run({size: "none"}).size, "none");
  assert.deepEqual(run({size: "source"}), {document_id: sch.id, before: {size: "none"}, size: "source", width: 250, height: 180});
  delete sch.schDrawing;
  // add_document: a schematic with its setup; a board refuses one and is not added.
  const added = H.run(project, "add_document", {kind: "schematic", name: "Power", size: "A3"});
  assert.deepEqual(added.sheet, {size: "A3", orientation: "landscape", width: 420, height: 297});
  assert.deepEqual(project.documents.find(d => d.id === added.document_id).sheet, {size: "A3"});
  // In a project from KiCad the new sheet joins its nets by KiCad's rules, as the others do.
  const kicad = Waffle.project("KiCad"); kicad.documents.find(d => d.kind === "schematic").netNaming = "kicad";
  H.run(kicad, "add_document", {kind: "schematic", name: "Power"});
  assert.equal(kicad.documents.at(-1).netNaming, "kicad");
  assert.throws(() => H.run(project, "add_document", {kind: "pcb", name: "Board 2", orientation: "portrait"}),
    {message: "orientation sets up a schematic sheet; kind is \"pcb\", so leave it out or use kind \"schematic\"."});
  assert.throws(() => H.run(project, "add_document", {kind: "schematic", name: "Bad", size: "A5"}), /^Error: size "A5" is not a size this sheet offers/);
  assert.deepEqual(project.documents.map(d => d.name), ["Schematic", "Board layout", "Power"]);
  A.validate(project);
}

// Without document_id, a command acts on the document that holds the given ids.
{
  const project = WaffleParts.example(), pcb = project.documents.find(d => d.kind === "pcb"), sch = project.documents.find(d => d.kind === "schematic");
  const j1 = pcb.items.find(i => i.kind === "part" && i.ref === "J1"), schematic = JSON.stringify(sch);
  const r = H.run(project, "find_replace", {query: "J1", replacement: "ZZ9", scope: "selection", ids: [j1.id]});
  assert.equal(r.replaced, 1);
  assert.equal(j1.ref, "ZZ9");
  assert.equal(JSON.stringify(sch), schematic, "the schematic is not searched");
  assert.equal(H.run(project, "rotate", {ids: [j1.id]}).document_id, pcb.id);
  // An id that is not on the searched document is an error, not zero matches.
  assert.throws(() => H.run(project, "find_replace", {query: "J1", scope: "selection", ids: [j1.id], document_id: sch.id}), /has no object/);
}

// On a project whose first document is a sheet of notes, a command goes where its objects belong: board-only
// item kinds to the first PCB layout, a designator to the one document that holds it. A document of the wrong
// kind, a batch mixing board-only and schematic-only kinds, and a designator on several documents or none are refused.
{
  const project = WaffleParts.example(), [sch, pcb] = project.documents, notes = A.sheet("schematic", "00 Notebook");
  project.documents.unshift(notes);
  pcb.items.find(i => i.ref === "C2").ref = "C505";
  const track = {kind: "track", layer: "Top", width: .2, points: [[1, 1], [2, 1]], net: "GND"}, wire = {kind: "wire", points: [[0, 0], [10.16, 0]]};
  const via = {kind: "via", x: 3, y: 3, diameter: .6, drill: .3};
  const added = H.run(project, "add_items", {items: [track, via]});
  assert.equal(added.document_id, pcb.id, "a track and a via go to the board");
  assert.deepEqual(notes.items, []);
  const before = JSON.stringify(project);
  assert.throws(() => H.run(project, "add_items", {document_id: notes.id, items: [track]}),
    {message: "document_id " + JSON.stringify(notes.id) + " (00 Notebook) is a schematic sheet; items[0].kind \"track\" goes on a PCB layout. list_documents lists the documents with their IDs."});
  assert.throws(() => H.run(project, "add_items", {document_id: pcb.name, items: [wire]}), /^Error: document_id "Sensor board" is a PCB layout; items\[0\]\.kind "wire" goes on a schematic sheet/);
  assert.throws(() => H.run(project, "add_items", {items: [track, wire]}), {message: "items[0].kind \"track\" goes on a PCB layout and items[1].kind \"wire\" on a schematic sheet: send them in separate calls."});
  assert.equal(JSON.stringify(project), before, "a refusal adds nothing");
  assert.equal(H.run(project, "add_items", {document_id: notes.id, items: [{kind: "label", x: 0, y: 0, text: "Notes"}]}).document_id, notes.id, "text goes on either");
  for (const item of [{kind: "textframe", x: 0, y: 0, w: 10, h: 5, text: "Board note"}, {kind: "image", x: 0, y: 0, w: 5, h: 5, src: "data:image/png;base64,iVBORw0KGgo="}])
    assert.equal(H.run(project, "add_items", {items: [item]}).document_id, pcb.id, item.kind + " is not forced to a sheet");
  const selected = H.run(project, "select", {kinds: ["track", "via"]});
  assert.ok(selected.document_id === pcb.id && added.added.every(id => selected.ids.includes(id)), "select with board-only kinds: the board");
  assert.equal(H.run(project, "select", {kinds: ["part"]}).document_id, pcb.id, "without a target or a board-only kind, the board (as list_items)");
  // Selection-filter groups (WafflePCBEdit KINDS, SCH_KINDS): a sheet-only group implies a sheet, a board-only one the board, a shared one nothing.
  for (const [kinds, doc] of [[["wires"], notes], [["labels", "power"], notes], [["tracks", "pads"], pcb], [["parts", "text"], pcb]])
    assert.equal(H.run(project, "select", {kinds}).document_id, doc.id, kinds.join(", "));
  assert.throws(() => H.run(project, "select", {kinds: ["vias", "wires"]}), {message: "kinds[0] \"vias\" goes on a PCB layout and kinds[1] \"wires\" on a schematic sheet: send them in separate calls."});
  const example = WaffleParts.example();
  for (const [group, kind, n] of [["wires", "wire", 7], ["labels", "netlabel", 11]]) {
    const hit = H.run(example, "select", {kinds: [group]});
    assert.deepEqual([hit.document_id, hit.ids.length], [example.documents[0].id, n], group);
    assert.deepEqual(hit.ids, H.run(example, "select", {kinds: [kind]}).ids, group + " selects what " + kind + " does");
  }
  assert.deepEqual(H.run(project, "rotate", {designators: ["C505"]}).rotated, [pcb.items.find(i => i.ref === "C505").id]);
  for (const command of ["rotate", "set_locked"])
    assert.throws(() => H.run(project, command, {designators: ["R1"], locked: true}),
      {message: "More than one document holds designators R1 (Analog front end, Sensor board). Give document_id; list_documents lists the documents."}, command);
  assert.throws(() => H.run(project, "rotate", {designators: ["Q9"]}), {message: "No one document holds designators Q9. Give document_id; list_documents lists the documents."});
  assert.throws(() => H.run(project, "edit_components", {changes: [{designator: "R1", value: "1k"}]}), /More than one document holds designators R1 /);
  assert.equal(H.run(project, "edit_components", {changes: [{designator: "C505", value: "1u"}]}).document_id, pcb.id);
  const grid = notes.grid;
  assert.equal(H.run(project, "set_grid", {grid: .5}).document_id, pcb.id, "set_grid without document_id: the board");
  assert.equal(notes.grid, grid);
}

// An HDI preset must fit before the command changes the board or its rules.
{
  const project = A.project("HDI preflight");
  const pcb = project.documents.find(d => d.kind === "pcb");
  const args = {document_id: pcb.id, build_up: "2"};
  for (const layers of ["2", "4"]) {
    pcb.stackup = {version: 1, layers: WaffleStackup.preset(layers).layers};
    const before = JSON.stringify(project);
    assert.throws(() => H.run(project, "hdi_setup", args), /more copper layers/);
    assert.equal(JSON.stringify(project), before);
  }
  pcb.stackup = {version: 1, layers: WaffleStackup.preset("6").layers};
  assert.equal(H.run(project, "hdi_setup", {...args, rules: false}).build_up, "2+2+2");
  assert.equal(H.run(project, "hdi_setup", {...args, build_up: "none"}).build_up, null);
  assert.equal(pcb.hdi, undefined);
}

// A junction read back from a sheet carries its automatic mark, and add_items takes it as read. An added
// junction then follows the rule for a moved or pasted one: on a bare crossing it joins, as a manual junction
// that later edits keep; where it joins nothing new it is removed. Any mark but true is refused, by name.
{
  const project = A.project("Junction round trip"), sch = project.documents.find(doc => doc.kind === "schematic");
  const H1 = {id: "H", kind: "wire", points: [[20.32, 0], [30.48, 0]]}, V = {id: "V", kind: "wire", points: [[25.4, -5.08], [25.4, 5.08]]};
  sch.items.push({id: "bar", kind: "wire", points: [[0, 0], [10.16, 0]]}, {id: "stem", kind: "wire", points: [[5.08, 0], [5.08, 5.08]]}, H1, V);
  WaffleWireEdit.finish(sch, new Map(), sch.items.slice(0, 2), {});
  const read = JSON.parse(JSON.stringify(sch.items.find(i => i.kind === "junction")));
  assert.equal(read.auto, true);
  const add = item => H.run(project, "add_items", {document_id: sch.id, items: [{...read, id: undefined, ...item}]}).added;
  const joined = () => { const n = A.connectivity(sch, new Map()).wireGroup; return n.get("H") === n.get("V"); };
  assert.deepEqual([add({x: 2.54}), sch.items.filter(i => i.kind === "junction").length], [[], 1], "on a wire's interior it joins nothing and goes");
  assert.equal(joined(), false);
  const [id] = add({x: 25.4}), dot = sch.items.find(i => i.id === id);
  assert.deepEqual([dot.x, dot.y, dot.auto, joined()], [25.4, 0, undefined, true], "on a bare crossing it joins, as a manual junction");
  const before = WaffleWireEdit.wireSnapshot(sch, new Map(), [V]);
  V.points = [[25.4, -5.08], [25.4, 7.62]];
  WaffleWireEdit.finish(sch, new Map(), [V], {beforePolys: before});
  assert.ok(sch.items.includes(dot) && joined(), "and a later edit of a crossing wire keeps it");
  for (const auto of [false, "true", 1, null, "yes"])
    assert.throws(() => add({auto}), /junction item\[0\]: auto is true .* or absent/, JSON.stringify(auto));
}

async function sheetSyncRegression() {
  const S = WaffleSchObjects, resistor = WaffleParts.catalogue.find(d => d.id === "std-r");
  for (const command of ["headless", "editor"]) {
    const project = A.project("Sheet sync", [resistor]), parent = project.documents[0];
    const child = A.sheet("schematic", "Child"), defs = new Map([[resistor.id, resistor]]);
    project.documents.push(child);
    const symbol = S.make("sheetsymbol", [0, 0], {w:20.32, h:10.16, name:"U", sheet:child.id,
      entries:[{id:"a", name:"A", side:"right", offset:5.08, io:"output"}]});
    const entry = S.entryPoint(symbol, symbol.entries[0]), tail = [entry[0] + 10, entry[1]];
    parent.items.push(symbol, {id:"wire", kind:"wire", points:[entry, tail]},
      {id:"label", kind:"netlabel", x:tail[0], y:tail[1], text:"KEEP"});
    const part = A.instantiate(project, resistor, [10.16, 0]);
    const pin = A.pins(part, resistor, child.kind).find(p => p.number === "1").at;
    child.items.push(part, S.make("port", [0, 0], {text:"A", io:"output"}),
      {id:"child-wire", kind:"wire", points:[[0, 0], pin]},
      S.make("port", [0, 10], {text:"LONG_PORT_NAME_THAT_WIDENS", io:"output"}));
    const net = () => WaffleHierarchy.compile(project, {defs, scope:"hierarchical"}).netOf(child.id, part.id, "1");
    assert.equal(net(), "KEEP");
    if (command === "headless") {
      const result = H.run(project, "sync_sheet_entries", {document_id:parent.id, id:symbol.id});
      assert.deepEqual(result.added, ["LONG_PORT_NAME_THAT_WIDENS"]);
    } else {
      await S.command("sch-sync-entries", {project:() => project, doc:() => parent, defs:() => defs,
        selected:() => symbol, edit:fn => fn(), info() {}});
    }
    assert.equal(symbol.entries.length, 2);
    assert.ok(symbol.w > entry[0], "the new port expands the symbol");
    assert.equal(net(), "KEEP", command + " sync keeps the existing entry on its parent net");
  }
}

// A stale cell must neither hide another cell's source nor block unrelated edits.
{
  const project = A.project("Panel sources"), board = project.documents.find(d => d.kind === "pcb");
  const override = A.sheet("pcb", "Override"), skipped = A.sheet("pcb", "Skipped");
  board.name = override.id; // deleting the override would silently rebind the cell to this board
  const panel = WafflePanel.create(project, {board:board.id, name:"Mixed", rows:1, cols:3,
    cells:{"0,0":{board:"missing"}, "0,1":{board:override.id}, "0,2":{board:skipped.id, skip:true}}});
  project.documents.push(override, skipped, panel);
  const remove = document_id => H.run(project, "delete_document", {document_id});
  assert.throws(() => remove("missing"), /no document/);
  assert.throws(() => remove(override.id), /panel Mixed/);
  assert.ok(project.documents.includes(override));
  remove(skipped.id);
  remove(board.id); // every active cell overrides the default
  panel.panel.cells["0,1"].board = "OVERRIDE";
  assert.throws(() => remove(override.id), /panel Mixed/);
  project.documents.push(A.sheet("pcb", override.name));
  assert.throws(() => remove(override.name), /ambiguous/i);
}

// delete_document refuses dangling sheetsymbol, panel, and drawing references.
{
  const project = A.project("Delete guard");
  const [sch, pcb] = project.documents;
  const child = A.sheet("schematic", "Child");
  const panel = {...A.sheet("panel", "Panel1"), panel: {board: pcb.id}};
  const drawing = {...A.sheet("drawing", "Drawing1"), drawing: {board: pcb.id}};
  project.documents.push(child, panel, drawing);
  sch.items.push(WaffleSchObjects.make("sheetsymbol", [0, 0], {w: 10, h: 10, name: "U_CHILD", sheet: child.id, entries: []}));
  assert.throws(() => H.run(project, "delete_document", {document_id: child.id}), /Schematic/);
  assert.throws(() => H.run(project, "delete_document", {document_id: pcb.id}), /panel Panel1/);
  H.run(project, "delete_document", {document_id: panel.id});
  assert.throws(() => H.run(project, "delete_document", {document_id: pcb.id}), /drawing Drawing1/);
  const override = A.sheet("pcb", "Detail board");
  project.documents.push(override);
  drawing.drawing.views = [{board:"missing"}, {board:override.id}];
  assert.throws(() => H.run(project, "delete_document", {document_id: override.id}), /drawing Drawing1/);
  H.run(project, "delete_document", {document_id: "drawing1"});
  H.run(project, "delete_document", {document_id: override.id});
}

// room: add with each binding, set_points, delete; locked rooms and crossing outlines are refused.
{
  const project = A.project("Rooms");
  const pcb = project.documents.find(doc => doc.kind === "pcb");
  project.library.push({id: "d", name: "D", footprint: {pads: [], shapes: [], courtyard: [[-1, -1], [1, -1], [1, 1], [-1, 1]]}});
  pcb.items.push({id: "u1", kind: "part", ref: "U1", def: "d", x: 2, y: 2}, {id: "u2", kind: "part", ref: "U2", def: "d", x: 50, y: 50});
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]], run = args => H.run(project, "room", {document_id: pcb.id, ...args});
  assert.deepEqual(run({action: "add", points: sq}).room.members, ["U1"], "no binding: the parts inside");
  assert.deepEqual(run({action: "add", points: sq, designators: ["U2"], name: "Far"}).room.members, ["U2"]);
  assert.equal(run({action: "add", points: sq, component_class: "Power"}).room.component_class, "Power");
  assert.deepEqual(run({action: "add", points: sq, empty: true, name: "Blank"}).room.members, []);
  assert.throws(() => run({action: "add", points: [[0, 0], [10, 10], [10, 0], [0, 10]]}), /cross itself/);
  assert.deepEqual(run({action: "set_points", room_id: "Far", points: [[40, 40], [60, 40], [60, 60]]}).room.points, [[40, 40], [60, 40], [60, 60]]);
  pcb.rooms.find(r => r.name === "Far").locked = true;
  assert.throws(() => run({action: "delete", room_id: "Far"}), /locked/);
  assert.throws(() => run({action: "set_points", room_id: "Far", points: sq}), /locked/);
  assert.equal(run({action: "delete", room_ids: ["Room", "Blank"]}).deleted.length, 2);
  assert.deepEqual(pcb.rooms.map(r => r.name), ["Far", "Room_2"]);
  assert.throws(() => run({action: "delete", room_id: "nope"}), /no room nope/);
  // arrange packs the room's components inside its outline (a locked room's components still move).
  const far = run({action: "arrange", room_id: "Far"});
  assert.equal(far.moved, 1); const u2 = pcb.items.find(i => i.id === "u2");
  assert.ok(WaffleRooms.inside(pcb.rooms.find(r => r.name === "Far"), [u2.x, u2.y]), "U2 is inside room Far");
  assert.throws(() => run({action: "arrange", room_id: "Room_2"}), /no components/);
}

// add_items stores a layer as the board keeps it. A display or Altium name maps to its key (Top Overlay is Silk); an Altium
// mechanical layer above 16 that the import keeps under its source name (MECHANICAL17) and a layer an item of the board
// already carries stay as given, so an item read back adds on the layer it came from.
{
  const project = WaffleParts.example(), board = () => project.documents[1];
  board().items.push({id: "m17", kind: "graphic", layer: "MECHANICAL17", points: [[0, 0], [5, 0]], width: .2});
  const {id, ...read} = JSON.parse(JSON.stringify(board().items.at(-1)));
  const add = layer => H.run(project, "add_items", {document_id: board().id, items: [{...read, layer}]}), stored = done => board().items.find(i => i.id === done.added[0]).layer;
  const back = add("MECHANICAL17");
  assert.deepEqual([stored(back), back.layers], ["MECHANICAL17", undefined], "MECHANICAL17 round trip");
  for (const [given, layer] of [["MECHANICAL26", "MECHANICAL26"], ["Top Overlay", "Silk"], ["Mechanical 17", "Mechanical 17"], ["mechanical17", "Mechanical 17"]])
    assert.equal(stored(add(given)), layer, given);
  assert.throws(() => add("MECHANICAL33"), /items\[0\]\.layer "MECHANICAL33" is no layer of /);
  // A display name already stored on the board by an older build still maps to its key for a new item.
  board().items.push({id: "old-paste", kind: "graphic", layer: "Top Paste", points: [[0, 0], [5, 0]], width: .2});
  assert.equal(stored(add("Top Paste")), "Top paste", "a carried display name maps to its key");
}

// designator_height on a part with no placed designator places one where the board draws its reference now (the default
// anchor, refAt, an imported label), so it stays drawn at the new height; a placed one keeps its position and angle. A part
// whose board draws no reference is refused.
{
  for (const name of ["stroke-font", "pcb-text-rich", "pcb-text", "designator-place"]) require(appFile(name + ".js"));
  const project = WaffleParts.example(), pcb = project.documents[1], defs = new Map(project.library.map(d => [d.id, d]));
  const part = ref => pcb.items.find(i => i.ref === ref), shown = ref => {
    const t = [...WafflePCBAppearance.partText(pcb, part(ref), defs.get(part(ref).def))].find(x => x.field === "ref").text, b = WafflePCBText.hitBox(t, {layer: t.layer});
    return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  };
  part("C1").refAt = [1, -2];
  part("U1").boardLabels = [{field: "ref", at: [-2, -3], angle: 90, size: 1, layer: "Silk", mirrored: false, justify: "bottom-left"}];
  part("J1").boardLabels = [{field: "value", at: [0, 3], angle: 0, size: 1, layer: "Silk", mirrored: false}];
  part("R2").designator = {x: .5, y: -2, angle: 90, height: .8};
  const before = Object.fromEntries(["R1", "C1", "U1"].map(ref => [ref, shown(ref)]));
  const height = ref => H.run(project, "edit_components", {document_id: pcb.id, changes: [{designator: ref, designator_height: 1.2}]});
  for (const ref of ["R1", "C1", "U1"]) {
    height(ref);
    const label = WaffleDesignators.label(part(ref), defs.get(part(ref).def));
    assert.ok(label && label.height === 1.2, ref + " is drawn at the new height");
    assert.ok(Math.hypot(label.center[0] - before[ref][0], label.center[1] - before[ref][1]) < 1e-3, ref + " stays where it was drawn");
  }
  height("R2");
  assert.deepEqual(part("R2").designator, {x: .5, y: -2, angle: 90, height: 1.2});
  const untouched = JSON.stringify(project);
  assert.throws(() => height("J1"), {message: "changes[0].designator_height: the board draws no designator for J1 to resize. Run place_designators first."});
  assert.equal(JSON.stringify(project), untouched);
  // A reference the import keeps hidden is resized where it sits and stays hidden.
  part("J1").hiddenBoardLabels = [{field: "ref", at: [-2, -3], angle: 0, size: 1, layer: "Silk", mirrored: false}];
  const drawn = () => [...WafflePCBAppearance.partText(pcb, part("J1"), defs.get(part("J1").def))].filter(t => t.field === "ref").length;
  assert.equal(drawn(), 0);
  height("J1");
  assert.deepEqual([part("J1").designator.height, part("J1").showRef, drawn()], [1.2, false, 0], "a hidden designator stays hidden at its new height");
}

// Issue #918: explicit PCB designator_placement, shadow warnings on refAt/valueAt, show_ref/show_value,
// dnp:false override, model validation, and component-swap text parity.
{
  for (const name of ["mask-openings", "fab-outputs", "component-swap", "bom"]) require(appFile(name + ".js"));
  const project = A.project("Issue918"), pcb = project.documents.find(doc => doc.kind === "pcb");
  pcb.outline = [[0, 0], [30, 0], [30, 30], [0, 30]];
  project.library.push({
    id: "fp1", name: "FP1", prefix: "U",
    symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
    footprint: {name: "FP1", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}
  });
  const defs = new Map(project.library.map(d => [d.id, d]));
  const part = {id: "u1", kind: "part", def: "fp1", ref: "U1", value: "IC", x: 10, y: 10, angle: 0, layer: "Top",
    designator: {x: 0, y: 0, angle: 0, height: 1.04}};
  pcb.items.push(part);
  const silk = () => {
    const m = WaffleFabOutputs.analyse(project, pcb, {pourFill: "stored", pourCheck: false});
    const o = WaffleFabOutputs.settle({date: new Date(0), origin: "absolute"});
    const layer = WaffleFabOutputs.gerberLayers(m, o).find(l => l.key === "Silk");
    return WaffleFabOutputs.gerber(m, layer, o).content.split("\n").filter(l => !l.startsWith("%TF.CreationDate")).join("\n");
  };
  const activeRefText = p => [...WafflePCBAppearance.partText(pcb, p, defs.get(p.def))].find(e => e.field === "ref");
  const silkBefore = silk();

  // 1. Writing refAt while explicit designator exists warns and does not move visible silkscreen.
  const rShadow = H.run(project, "edit_components", {document_id: pcb.id, changes: [{component_id: "u1", refAt: [0, 10.5]}]});
  assert.equal(rShadow.warnings?.length, 1);
  assert.match(rShadow.warnings[0], /shadowed.*designator_placement/i);
  assert.equal(silk(), silkBefore, "shadowed refAt does not move Gerber silkscreen");

  // 2. designator_placement moves explicit designator, preserves angle/height, and changes Gerber silkscreen.
  const rMove = H.run(project, "edit_components", {document_id: pcb.id, changes: [{component_id: "u1", designator_placement: {x: 0, y: 10.5}}]});
  assert.equal(rMove.warnings, undefined);
  assert.deepEqual(part.designator, {x: 0, y: 10.5, angle: 0, height: 1.04});
  assert.deepEqual(activeRefText(part).center, [10, 20.5]);
  assert.notEqual(silk(), silkBefore, "designator_placement visibly moves Gerber silkscreen");

  // 3. Clearing designator_placement to null + setting refAt falls back to left-anchored refAt without warning.
  const rFallback = H.run(project, "edit_components", {document_id: pcb.id,
    changes: [{component_id: "u1", designator_placement: null, refAt: [1.5, -2.0]}]});
  assert.equal(rFallback.warnings, undefined);
  assert.equal(part.designator, undefined);
  const fbText = activeRefText(part);
  assert.equal(fbText.kind, "reference");
  assert.equal(fbText.text.justify, "bottom-left");
  assert.deepEqual([fbText.text.x, fbText.text.y], [11.5, 8]);

  // 4. Imported boardLabels shadows refAt; valueAt warns on PCB; hiddenBoardLabels reports hidden and stays hidden on placement.
  const imp = {id: "u2", kind: "part", def: "fp1", ref: "U2", value: "REG", x: 20, y: 10, angle: 0, layer: "Top",
    boardLabels: [], hiddenBoardLabels: [{field: "ref", at: [0, -2], angle: 0, size: 0.9, layer: "Silk", mirrored: false}]};
  pcb.items.push(imp);
  const rImp = H.run(project, "edit_components", {document_id: pcb.id, changes: [{component_id: "u2", refAt: [1, 1], valueAt: [2, 2]}]});
  assert.equal(rImp.warnings?.length, 3);
  assert.ok(rImp.warnings.some(w => /boardLabels/.test(w)));
  assert.ok(rImp.warnings.some(w => /hidden/.test(w)));
  assert.ok(rImp.warnings.some(w => /valueAt.*schematic/.test(w)));
  assert.equal(WafflePCBAppearance.labelVisible(pcb, imp, "ref"), false);
  assert.equal(activeRefText(imp), undefined, "hiddenBoardLabels stays hidden before show_ref:true");
  // Moving a hidden imported part via designator_placement:{x,y} preserves hiddenness unless show_ref:true.
  const rHiddenMove = H.run(project, "edit_components", {document_id: pcb.id, changes: [{component_id: "u2", designator_placement: {x: 1, y: 2}}]});
  assert.equal(imp.showRef, false, "designator_placement:{x,y} preserves hidden state on hiddenBoardLabels part");
  assert.equal(rHiddenMove.warnings?.length, 1);
  // Clear designator back to hiddenBoardLabels, then show_ref:true unhides it.
  H.run(project, "edit_components", {document_id: pcb.id, changes: [{component_id: "u2", designator_placement: null, show_ref: true}]});
  assert.equal(imp.showRef, true);
  assert.equal(WafflePCBAppearance.labelVisible(pcb, imp, "ref"), true);
  assert.equal(activeRefText(imp)?.kind, "annotation", "show_ref:true unhides hiddenBoardLabels");
  // Empty designator_placement:{} and conflicting height are refused.
  assert.throws(() => H.run(project, "edit_components", {document_id: pcb.id, changes: [{component_id: "u2", designator_placement: {}}]}), /at least one/);
  assert.throws(() => H.run(project, "edit_components", {document_id: pcb.id, changes: [{component_id: "u2", designator_placement: {x: 1, y: 2, height: 1}, designator_height: 1.5}]}), /not both/);

  // 5. dnp:false runs after parameters and delegates to Waffle.partParameters.isDnp.
  H.run(project, "edit_components", {document_id: pcb.id, changes: [{component_id: "u2", dnp: false, parameters: {DNP: "yes"}}]});
  assert.equal(imp.dnp, false, "dnp:false overrides DNP parameter added in the same edit");
  assert.equal(WaffleBOM.isDnp(imp, defs.get(imp.def)), false);
  H.run(project, "edit_components", {document_id: pcb.id, changes: [{component_id: "u2", dnp: false, parameters: {DNP: null, Status: "Active"}}]});
  assert.equal(imp.dnp, undefined, "clean part with Status:Active deletes dnp instead of writing dnp:false");

  // 6. model.validate rejects malformed designator; component-swap swaps & cross-side mirrors PCB labels.
  const u3 = {id: "u3", kind: "part", def: "fp1", ref: "U3", value: "BUF", x: 15, y: 20, angle: 0, layer: "Top",
    designator: {x: 0, y: -1.5, angle: 90, height: 0.8}};
  pcb.items.push(u3);
  assert.throws(() => A.validate({...project, documents: project.documents.map(d => d !== pcb ? d :
    {...d, items: d.items.map(i => i !== u3 ? i : {...i, designator: {x: 1}})})}, {normalize: false}));
  part.designator = {x: 1, y: 2, angle: 0, height: 0.9};
  const swapPlan = WaffleSwap.planSwap(pcb, defs, [part.id, u3.id], {text: true});
  assert.ok(swapPlan.ok);
  assert.deepEqual(swapPlan.ops.find(o => o.id === part.id).set.designator, {x: 0, y: -1.5, angle: 90, height: 0.8});
  assert.deepEqual(swapPlan.ops.find(o => o.id === u3.id).set.designator, {x: 1, y: 2, angle: 0, height: 0.9});
  // Cross-side swap with side:false mirrors boardLabels & designator to match destination side.
  const bot = {id: "u4", kind: "part", def: "fp1", ref: "U4", value: "BOT", x: 25, y: 20, angle: 0, layer: "Bottom",
    designator: {x: -2, y: 1, angle: 90, height: 0.8},
    boardLabels: [{field: "ref", at: [-1, -1], angle: 0, size: 1, layer: "Bottom silk", mirrored: true}]};
  pcb.items.push(bot);
  const crossSwap = WaffleSwap.planSwap(pcb, defs, [u3.id, bot.id], {side: false, text: true});
  assert.ok(crossSwap.ok);
  const toTop = crossSwap.ops.find(o => o.id === u3.id).set;
  assert.equal(toTop.boardLabels[0].layer, "Silk", "cross-side swap with side:false mirrors Bottom silk to Silk on Top part");
  assert.equal(toTop.boardLabels[0].mirrored, false);
  assert.deepEqual(toTop.designator, {x: 2, y: 1, angle: 270, height: 0.8});
}

require("../support/async-suite.cjs")(async () => {
  await sheetSyncRegression();
  console.log("headless edits: ok");
});
