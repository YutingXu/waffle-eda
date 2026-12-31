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
