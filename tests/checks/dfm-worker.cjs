"use strict";
// The editor's DFM check runs in the board's design rule worker, on its packed copy of the board: it finds there what
// WaffleDFM.run finds on the board itself, with the mask openings of the project's output job sets and the panels that
// place the board, and tells how far it is. (That a cancelled one ends at its next step: drc-worker-cancel.cjs.)
// Run: node tests/checks/dfm-worker.cjs   (Node worker threads; skipped in JavaScriptCore)
if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs"), {thread} = require("../support/packed-mirror.cjs");
for (const m of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "pcb-text-rich", "pcb-text", "designator-place", "board-shape", "hierarchy", "component-classes", "query", "stackup", "rules", "viastack",
  "polygon-pour", "fab-presets", "packages/fab-outputs/presets/jlcpcb", "diagnostics", "fab-outputs", "output-jobs", "panel", "dfm", "undo-store", "finding-table", "live-pour-client", "drc-worker-source"]) require(appFile(m + ".js"));
const D = WaffleDFM, U = WaffleUndoStore, J = WaffleJournal, L = WaffleFabPresets.limits("jlcpcb-2l"), rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const track = (id, points, o) => ({id, kind: "track", points, width: .25, layer: "Top", net: "A", ...o});
// Silkscreen with a hole in it.
function ring(id) {
  const outer = rect(28, 18, 34, 23), S = WaffleBoardShape;
  return {id, kind: "graphic", layer: "Silk", fill: true, points: outer, regionShape: {version: 1, contour: S.fromPolygon(outer).contour, cutouts: [S.fromPolygon(rect(31, 20.5, 32, 21)).contour], sig: S.signature(outer)}};
}

const project = Waffle.project("DFM"), board = project.documents.find(d => d.kind === "pcb"), pad = {number: "1", x: 0, y: 0, w: 1.2, h: 1.2, drill: 1.1, layer: "Multi"};
project.library.push({id: "pkg", footprint: {pads: [pad, {...pad, number: "2", x: 1.5, drill: 0, layer: "Top", w: .6}], shapes: [{kind: "line", layer: "Silk", width: .05, points: [[-1, 0], [2.5, 0]]}, {kind: "text", layer: "Silk", text: "S", x: 0, y: 2, size: .3, width: .04}]}});
Object.assign(board, {outline: rect(0, 0, 50, 40), rules: WaffleRules.create(), items: [
  track("acute", [[5, 5], [10, 5], [5, 6]]), track("thin", [[5, 9], [10, 9]], {width: .03}), track("edge", [[.1, 12], [.1, 20]]),
  {id: "v1", kind: "via", x: 20, y: 10, diameter: .6, drill: .3, layer: "Multi", net: "A", maskExpansion: 0}, {id: "v2", kind: "via", x: 20.65, y: 10, diameter: .6, drill: .55, layer: "Multi", net: "B", maskExpansion: 0},
  {id: "v3", kind: "via", x: 25, y: 30, diameter: .5, drill: .05, layer: "Multi", net: "B"},
  {id: "P1", kind: "part", ref: "R1", def: "pkg", x: 30, y: 20, angle: 30, layer: "Top", pinNets: {1: "A", 2: "B"}}, {id: "P2", kind: "part", ref: "R2", def: "pkg", x: 31.4, y: 21, angle: 0, layer: "Bottom", pinNets: {}},
  {id: "near", kind: "pad", number: "1", x: 33.1, y: 20, w: .8, h: .8, shape: "rect", layer: "Top", net: "C"}, {id: "label", kind: "label", layer: "Silk", text: "Small", x: 30, y: 20, size: .4, width: .04},
  {id: "art", kind: "graphic", layer: "Silk", width: .05, points: [[29, 20], [31, 20]]}, {id: "box", kind: "graphic", layer: "Silk", fill: true, points: rect(20, 9.8, 21, 10.2)}, ring("ring"),
  WafflePolygonPour.make(rect(35, 5, 45, 15), {id: "pour", net: "A", layer: "Top"}), {id: "hot", kind: "pad", number: "1", x: 40, y: 10, w: 1, h: 1, shape: "rect", layer: "Top", net: "A"}]});
board.pcbDrawing = {annotations: {}, pours: [WafflePCBPours.region([rect(35, 5, 45, 5.05)], "Top", "A", {polygon: "pour"})]};
board.sourcePourSignature = "0".repeat(16);
project.outputJobs = [{name: "Opened", outputs: [{kind: "gerber", options: {tentVias: false}}]}];
project.documents.push({id: "panel", kind: "panel", name: "Panel", panel: {board: board.id, rows: 1, cols: 2, separation: "vscore"}});
U.reset(); U.mark(project);

const client = WaffleLivePourClient.create(() => {
  const w = thread("const {parentPort, workerData} = require(\"node:worker_threads\"); globalThis.postMessage = (m, t) => parentPort.postMessage(m, t);" +
    "new Function(\"require\", \"module\", workerData)(); parentPort.on(\"message\", data => globalThis.onmessage({data}));", {workerData: WaffleDRCWorkerSource});
  const port = {postMessage: m => w.postMessage(m), terminate: () => w.terminate()};
  w.on("message", data => port.onmessage?.({data})); w.on("error", e => port.onerror?.(e));
  return port;
});
const defs = new Map(project.library.map(d => [d.id, d])), told = [];
const ask = progress => client.check(board, defs, project, J, () => true, {operation: "dfm", version: J.documentVersions(board, project, true), preferences: {}, limits: L, inputs: D.inputs(project, board), progress});

require("../support/async-suite.cjs")(async () => {
  try {
    const {ms, ...here} = D.run(board, defs, L, {project}), {ms: _, ...there} = (await ask(p => told.push(p))).result;
    assert.deepEqual(there, here);
    // Every kind of object, the job set's openings and the panel had a part in it.
    for (const check of ["acid", "sliver", "maskWeb", "ring", "silkPad", "minHole", "text", "panel"]) assert.ok(here.byCheck[check], check + " is found");
    assert.ok(here.issues.some(i => i.outputs?.size), "the openings are the job set's");
    assert.deepEqual(told.map(p => [p.done, p.total]), [0, 1, 2, 3, 4].map(k => [k, 5]));
    assert.ok(told.every(p => p.label));
    // Cancelled: the next one finds the same.
    await assert.rejects(ask(() => client.cancel()), e => e.cancelled === true);
    assert.deepEqual((await ask()).result.issues, here.issues);
  } finally { client.close(); }
  console.log("PASS dfm-worker: the board's worker finds what the check finds on the board");
});
