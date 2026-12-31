"use strict";
// The agent's draft (packages/ai-assistant/agent-draft.js, mcp/agent-draft-tools.js) in Node, from the packaged worker on
// a real thread. browser-agent-draft.cjs runs the same work in the page.
require("../support/utc.cjs");
const assert = require("node:assert/strict"), {inflateSync} = require("node:zlib"), {appFile} = require("../support/app-source-paths.cjs");
const threads = require("../support/worker-threads.cjs"), app = require("node:path").join(__dirname, "../../app/");
require(app + "translator-worker-modules.js"); require(app + "worker-source.js");
const {design, "agent-draft": MODULES} = WaffleTranslatorWorkerModules;
for (const name of design) require(app + name);
for (const name of ["parts", "project-session", "undo-store", "worker-pool", "proposal"]) require(appFile(name + ".js"));
globalThis.WaffleDiagnostics = {performance: null};
const page = threads.install({});
for (const name of ["job-host", "import-worker-client", "translator-jobs", "design-session", "command-broker", "agent-tool-list", "agent-tools", "agent-draft"]) require(appFile(name + ".js"));

let project = WaffleParts.example(), front = project.documents.find(d => d.kind === "pcb"), epoch = 1, revision = 0;
globalThis.WaffleNavHost = {project: () => project, projectEpoch: () => epoch, revision: () => revision, authoredRevision: () => revision, folderProject: () => undefined, doc: () => front,
  edit(change) { change(); revision++; WaffleJournal.sync(project); }};
globalThis.WaffleLazy = {need: async names => [].concat(names).map(n => globalThis[n]), loadedFiles: () => design};

require("../support/async-suite.cjs")(async () => {
  const {used, picture} = await require("../support/agent-draft-scenario.cjs")();
  assert.deepEqual(used, ["autoroute_nets", "compare_draft", "connect_pins", "decoupling", "delete_objects", "find_objects", "find_parts", "get_context", "inspect_net", "inspect_part", "move_parts", "pdn_analyze", "place_part",
    "pour_copper", "route_connection", "run_drc", "run_erc", "set_values", "show_picture", "stitch_vias", "thermal_analyze", "undo_step", "update_board"], "every tool was used");
  // The picture is a whole PNG file: its one block of pixels opens, with a row for each line.
  const png = Buffer.from(picture, "base64"), width = png.readUInt32BE(16), height = png.readUInt32BE(20), size = png.readUInt32BE(33);
  assert.equal(inflateSync(png.subarray(41, 41 + size)).length, (width * 4 + 1) * height);
  WaffleAgentDraft.rest(); assert.equal(page.alive(), 0, "no worker is left");
  // What the user has open names the chosen variant, and get_context what it changes and which tools go by it. The draft itself is of the base design.
  for (const name of ["agent-brief", "variants"]) require(appFile(name + ".js"));
  const sees = () => { const said = WaffleAgentBrief.context({project, doc: front}).split("\n").find(l => l.startsWith("{")); return JSON.parse(said).variant; }, V = WaffleVariants;
  assert.equal(sees(), undefined);
  const cheap = V.create(project, {name: "Low cost"}), key = ref => V.keyOf(front.items.find(i => i.ref === ref));
  assert.equal(sees(), "none, the base design is shown");
  V.setActive(project, cheap.id);
  V.setParts(project, cheap.id, [key("C2")], {fitted: false}); V.setParts(project, cheap.id, [key("C1")], {alternate: {value: "22 nF"}}); epoch++;
  assert.deepEqual(sees(), {name: "Low cost", changes: "get_context lists them"});
  const draw = async draft => (await draft.run("show_picture"))._mcpImage.data, ask = WaffleAgentDraft.open(), {variants: [listed], variants_note: note} = await ask.run("get_context"), drawn = await draw(ask);
  const caps = (await ask.run("decoupling")).capacitors.total, analysed = [];
  for (const [tool, args] of [["si_analysis", {}], ["pdn_analyze", {net: "VDD"}], ["thermal_analyze", {}], ["stress_check", {}]]) { const {variant} = await ask.run(tool, args); analysed.push(variant?.name ?? variant); }
  const [{value}] = (await ask.run("inspect_part", {component_id: "C1"})).places; ask.close();
  assert.match(note, /inspect and change is the base design\. The pictures, decoupling and the analyses .* are of the variant that the user has chosen/);
  assert.deepEqual([caps, analysed, value], [0, Array(4).fill("Low cost"), "10 nF"]);
  V.setActive(project, null); epoch++;
  const base = WaffleAgentDraft.open(); assert.notEqual(drawn, await draw(base), "a picture shows what the variant fits"); base.close();
  assert.deepEqual([listed.name, listed.changes.map(({parts, value, not_fitted}) => [parts, value ?? not_fitted])], ["Low cost", [["C1", "22 nF"], ["C2", true]]]);
  // In a project from another program the sheets have symbols and the board land patterns of its own. A part that becomes another library
  // part keeps its land pattern, and the agent is told, with the footprint that the new part calls for.
  project = WaffleParts.example(); front = project.documents.find(d => d.kind === "pcb"); epoch++;
  for (const def of [...project.library]) {
    const {symbol, ...land} = structuredClone(def);
    project.library.push({...land, id: def.id + "-land"}); def.footprintName = def.footprint.name; delete def.footprint;
  }
  for (const part of front.items) if (part.kind === "part") part.def += "-land";
  project.library.find(d => d.id === front.items.find(i => i.ref === "C1").def).footprint.pads.push({kind: "via", number: "", x: 0, y: 0, w: .6, h: .6, diameter: .6, drill: .3, layer: "Multi", fromLayer: "Top", toLayer: "Bottom"}); // a land pattern can bring its vias
  const has = Waffle.placedFootprint(new Map(project.library.map(d => [d.id, d])), front.items.find(i => i.ref === "C1"), front).name;
  project.library.push({id: "other-cap", name: "CAP-47N", value: "47 nF", prefix: "C", footprintName: "CAPC3216", symbol: structuredClone(project.library.find(d => d.id === project.documents.find(d => d.kind === "schematic").items.find(i => i.ref === "C1").def).symbol)});
  const imported = WaffleAgentDraft.open(), given = await imported.run("set_values", {changes: [{designator: "C1", like: "CAP-47N"}]}), after = (await imported.run("inspect_part", {component_id: "C1"})).places; imported.close();
  assert.ok(given.notes.includes("C1 keeps its footprint " + has + " on " + front.name + ". Its new library part calls for CAPC3216."), JSON.stringify(given));
  assert.deepEqual(after.map(x => [x.value, x.pins.length]), [["47 nF", 2], ["47 nF", 2]]);
  // A sheet that is placed twice: its parts and nets go by the names that a channel's tab and the board show. All channels share a part, so a change is refused by one's name.
  const amp = Waffle.sheet("schematic", "Amp"), resistor = project.library.find(d => d.prefix === "R"), r9 = {id: "amp-r", kind: "part", ref: "R9", def: resistor.id, value: "10k", x: 50, y: 50, angle: 0}, [[x, y]] = Waffle.pins(r9, resistor, "schematic").map(p => p.at);
  amp.items.push(r9, {id: "amp-l", kind: "netlabel", text: "VSENSE", x, y, angle: 0});
  project.documents.find(d => d.kind === "schematic").items.push(WaffleSchObjects.make("sheetsymbol", [250, 150], {name: "Repeat(Ch,1,2)", sheet: amp.id, entries: []}));
  project.documents.push(amp);
  const square = [[1, 1], [4, 1], [4, 4], [1, 4]]; front.items.push({id: "bare", kind: "polygon", net: "BARE", layer: "Top", points: square}, {id: "shelf", kind: "polygon", net: "SHELF", layer: "Top", shelved: true, points: square});
  epoch++;
  const repeated = WaffleAgentDraft.open(), was = JSON.stringify(amp.items);
  try {
    for (const document_id of [undefined, amp.id]) {
      const {places: [there]} = await repeated.run("inspect_part", {component_id: "R9_Ch2", ...(document_id && {document_id})});
      assert.deepEqual([there.id, there.name, there.pins[0].net], ["amp-r", "R9_Ch2", "VSENSE_Ch2"]);
    }
    const {net, places: [on]} = await repeated.run("inspect_net", {net: "VSENSE_Ch2"});
    assert.deepEqual([net, on.document_id, on.pins.items.map(p => p.part)], ["VSENSE_Ch2", "Amp", ["R9_Ch2"]]);
    for (const what of [{part: "R9_Ch1"}, {net: "VSENSE_Ch1"}, {document_id: amp.id, highlight: ["R9_Ch1"]}]) assert.equal((await repeated.run("show_picture", {width: 200, ...what})).document_id, "Amp");
    for (const [tool, args] of [["set_values", {changes: [{designator: "R9_Ch2", value: "1k"}]}], ["set_values", {document_id: amp.id, changes: [{designator: "R9_Ch2", value: "1k"}]}], ["move_parts", {component: "R9_Ch2", dx: 5}],
      ["connect_pins", {sheet: amp.id, net: "VSENSE", pins: [{designator: "R9_Ch2", pin: "2"}]}], ["delete_objects", {document_id: amp.id, designators: ["R9_Ch2"]}]])
      assert.equal((await repeated.run(tool, args)).reason, "R9_Ch2 is R9 on the sheet Amp, which all its channels share. To change all of them, ask the user, then name R9.");
    assert.equal((await repeated.run("connect_pins", {sheet: amp.id, net: "VSENSE_Ch2", pins: [{designator: "R9", pin: "2"}]})).reason,
      "VSENSE_Ch2 is VSENSE on the sheet Amp, which all its channels share. To change all of them, ask the user, then name VSENSE.");
    assert.match((await repeated.run("inspect_part", {component_id: "R9_Ch3", document_id: amp.id})).reason, /No component R9_Ch3 is on Amp/, "not an empty answer");
    assert.equal(JSON.stringify(amp.items), was);
    // On the board as well, the name is of a part there and of the one on the sheet: neither is changed alone in silence. The board can be named.
    front.items.push({...structuredClone(front.items.find(i => i.ref === "R1")), id: "amp-r2", ref: "R9_Ch2", link: "amp-r@ch2", value: "10k"}); epoch++;
    const laid = "R9_Ch2 is on " + front.name + " (board, " + front.id + "), and it is R9 on the sheet Amp, which all its channels share. To change all of them, ask the user, then name R9. To change only " + front.name + ", give its document_id.";
    for (const args of [{changes: [{designator: "R9_Ch2", value: "1k"}]}, {all_documents: true, changes: [{designator: "R9_Ch2", value: "1k"}]}, {changes: [{designator: "R9_Ch2", like: "R1"}]}])
      assert.equal((await repeated.run("set_values", args)).reason, laid);
    assert.deepEqual((await repeated.run("set_values", {document_id: front.id, changes: [{designator: "R9_Ch2", value: "1k"}]})).step.documents, [front.name]);
    assert.deepEqual([(await repeated.run("inspect_net", {net: "BARE"})).places[0].pours, (await repeated.run("inspect_net", {net: "SHELF"})).places[0].pours], [[{id: "bare", layer: "Top", filled: false}], [{id: "shelf", layer: "Top", shelved: true}]]);
  } finally { repeated.close(); }
  // A sheet that is placed once, with a port of another name than its net has in the design: the net is found by both names, and the sheet's own one, which connect_pins needs there, is told.
  const sense = Waffle.sheet("schematic", "Sense"), r20 = {...r9, id: "sense-r", ref: "R20", link: "sense-r"}, r21 = {...r20, id: "sense-r2", ref: "R21", y: 80, link: "sense-r2"}, top = project.documents.find(d => d.kind === "schematic");
  const box = WaffleSchObjects.make("sheetsymbol", [250, 220], {name: "Sense", sheet: sense.id, entries: [{id: "e0", name: "SENSED", io: "input", side: "left", offset: 2.54}]}), entry = WaffleSchObjects.entryPoint(box, box.entries[0]);
  sense.items.push(r20, r21, WaffleSchObjects.make("port", [x, y], {text: "SENSED", io: "input"}));
  top.items.push(box, {id: "main-l", kind: "netlabel", text: "MAIN_IN", x: entry[0], y: entry[1], angle: 0});
  project.documents.push(sense); front.items.push({...structuredClone(front.items.find(i => i.ref === "R1")), id: "sense-b", ref: "R20", link: "sense-r", pinNets: {[Waffle.pins(r20, resistor, "schematic")[0].number]: "MAIN_IN"}});
  epoch++;
  const once = WaffleAgentDraft.open(), rowsOf = ({places}) => places.map(f => [f.document_id, f.name_on_sheet, f.pins.items.map(x => x.part)]);
  try {
    assert.deepEqual(rowsOf(await once.run("inspect_net", {net: "MAIN_IN"})).filter(([d]) => d !== top.name), [[front.name, undefined, ["R20"]], ["Sense", "SENSED", ["R20"]]]);
    assert.deepEqual(rowsOf(await once.run("inspect_net", {net: "MAIN_IN", document_id: sense.id})), [["Sense", "SENSED", ["R20"]]]);
    assert.deepEqual((await once.run("inspect_net", {net: "SENSED"})).named_elsewhere, [{document_id: front.name, net: "MAIN_IN"}]);
    assert.equal((await once.run("inspect_net", {net: "VSENSE_Ch2"})).places[0].name_on_sheet, "VSENSE");
    await once.run("connect_pins", {sheet: sense.id, net: "SENSED", pins: [{designator: "R21", pin: "1"}]});
    assert.deepEqual(rowsOf(await once.run("inspect_net", {net: "MAIN_IN", document_id: sense.id})), [["Sense", "SENSED", ["R20", "R21"]]]);
  } finally { once.close(); }
  // All channels of a sheet are on one net of the sheet above, whose real name ends like that of a channel: it is no name of one channel alone.
  const bias = Waffle.sheet("schematic", "Bias"), r30 = {...r9, id: "bias-r", ref: "R30", link: "bias-r"}, r31 = {...r30, id: "bias-r2", ref: "R31", y: 80, link: "bias-r2"};
  const twice = WaffleSchObjects.make("sheetsymbol", [250, 290], {name: "Repeat(Ch,1,2)", sheet: bias.id, entries: [{id: "e1", name: "REF", io: "input", side: "left", offset: 2.54}]}), tie = WaffleSchObjects.entryPoint(twice, twice.entries[0]);
  const real = {id: "ref-l", kind: "netlabel", text: "", x: tie[0], y: tie[1], angle: 0};
  bias.items.push(r30, r31, WaffleSchObjects.make("port", [x, y], {text: "REF", io: "input"}));
  top.items.push(twice, real); project.documents.push(bias);
  for (const net of ["REF_Ch1", "REF_Ch2"]) {
    real.text = net; epoch++;
    const both = WaffleAgentDraft.open();
    try {
      assert.deepEqual((await both.run("inspect_net", {net, document_id: bias.id})).places.map(f => f.name_on_sheet), ["REF", "REF"]);
      const {step, reason} = await both.run("connect_pins", {sheet: bias.id, net, pins: [{designator: "R31", pin: "1"}]});
      assert.deepEqual([step?.documents, reason], [["Bias"], undefined]);
    } finally { both.close(); }
  }
  // An imported board keeps the copper of its file until something fills it: the first step says that it is filled again.
  const bytes = require("node:fs").readFileSync(require("node:path").join(__dirname, "../fixtures/import/demo.kicad_pcb"));
  project = (await WaffleTranslatorClient.import([{name: "demo.kicad_pcb", bytes}], {})).model; front = project.documents.find(d => d.kind === "pcb"); epoch++;
  const copper = JSON.stringify(front.pcbDrawing), draft = WaffleAgentDraft.open(), component = front.items.find(i => i.kind === "part" && !i.locked).id;
  assert.ok(front.items.some(i => i.kind === "polygon" && !i.cutout));
  try {
    const {step, notes} = await draft.run("move_parts", {component, dx: 1});
    assert.equal(step?.ops, 1, "the copper that was filled again is in no step");
    const filled = a => (a.notes || []).filter(n => /imported board are filled again/.test(n)).length;
    assert.equal(filled({notes}), 1, "and the agent is told");
    assert.equal(filled(await draft.run("move_parts", {component, dx: 1})), 0, "once");
    // The filling alone is no work of the draft: a change that touches no copper brings and solves nothing.
    for (const _ of [1, 2]) await draft.run("undo_step");
    const {problems} = await draft.run("set_values", {changes: [{component_id: component, value: "7"}], document_id: front.id});
    assert.deepEqual([problems.introduced, problems.resolved], [0, 0]);
    assert.equal(JSON.stringify(front.pcbDrawing), copper, "the open board keeps its own");
  } finally { draft.close(); }
  assert.ok(MODULES.includes("mcp/agent-draft-tools.js"));
  console.log("agent draft: every tool, taking back, edits of the user, Stop and refusals");
}, {exit: true});   // the translator's worker waits for another file
