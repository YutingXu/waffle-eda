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
for (const name of ["job-host", "import-worker-client", "translator-jobs", "design-session", "agent-draft"]) require(appFile(name + ".js"));

const project = WaffleParts.example(), front = project.documents.find(d => d.kind === "pcb");
let revision = 0;
globalThis.WaffleNavHost = {project: () => project, projectEpoch: () => 1, revision: () => revision, authoredRevision: () => revision, folderProject: () => undefined, doc: () => front,
  edit(change) { change(); revision++; WaffleJournal.sync(project); }};
globalThis.WaffleLazy = {need: async names => [].concat(names).map(n => globalThis[n]), loadedFiles: () => design};

require("../support/async-suite.cjs")(async () => {
  const {used, picture} = await require("../support/agent-draft-scenario.cjs")();
  assert.deepEqual(used, ["autoroute_nets", "compare_draft", "connect_pins", "delete_objects", "find_objects", "find_parts", "get_context", "inspect_net", "inspect_part", "move_parts", "place_part",
    "pour_copper", "route_connection", "run_drc", "run_erc", "set_values", "show_picture", "stitch_vias", "undo_step", "update_board"], "every tool was used");
  // The picture is a whole PNG file: its one block of pixels opens, with a row for each line.
  const png = Buffer.from(picture, "base64"), width = png.readUInt32BE(16), height = png.readUInt32BE(20), size = png.readUInt32BE(33);
  assert.equal(inflateSync(png.subarray(41, 41 + size)).length, (width * 4 + 1) * height);
  assert.equal(page.alive(), 0, "no worker is left");
  assert.ok(MODULES.includes("mcp/agent-draft-tools.js"));
  console.log("agent draft: every tool, taking back, edits of the user, Stop and refusals");
});
