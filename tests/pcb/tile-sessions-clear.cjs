"use strict";
// The tile engine lets go of its sessions when the page forgets its tile preview (polygon-pour.js
// forgetTilePreview: tiles turned off, live pours off, a board the preview cannot follow): the worker
// is told to clear them, so it does not hold every pour's shapes until the next build.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "parts", "spatial", "pcb-appearance", "pcb-pours", "board-shape", "polygon-pour", "worker-pool", "live-pour-client"]) require(appFile(name + ".js"));
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
require("../support/follow.cjs").page({runs: true});
const PP = WafflePolygonPour, A = Waffle;
const rect = (x0, y0, x1, y1) => [[x0,y0],[x1,y0],[x1,y1],[x0,y1]];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// A tile worker run in this thread (the engine and message handler the worker source is built from),
// recording each message it is sent. Any other worker cannot start, so pours solve here.
const ops = [], engines = [];
globalThis.Blob = class { constructor(parts) { this.text = parts.join(""); } };
globalThis.URL ||= {};
URL.createObjectURL = blob => blob.text.includes("const PourTiles=") ? "blob:tiles" : "blob:other";
URL.revokeObjectURL = () => {};
globalThis.Worker = class {
  constructor(url) {
    if (url !== "blob:tiles") throw Error("no worker");
    this.T = PP.tiles.engine(); engines.push(this.T);
  }
  postMessage(m) {
    ops.push(m.op);
    const reply = r => setTimeout(() => this.onmessage?.({data:r.msg}), 0);
    reply(PP.tiles.message(this.T, m, reply));
  }
  terminate() {}
};

require("../support/async-suite.cjs")(async () => {
  const project = A.project("Tile sessions", WaffleParts.catalogue), pcb = project.documents.find(d => d.kind === "pcb");
  pcb.outline = rect(0,0,40,25);
  pcb.rules = {format:"atrium-rules",version:1,units:"mm",defaults:{clearance:.2,trackWidth:.15,viaDrill:.3},nets:{}};
  pcb.items = Array.from({length:8}, (_, k) => ({id:"v" + k, kind:"via", x:4 + k * 4, y:10, net:k % 2 ? "SIG" : "GND", diameter:.6, drill:.3, layer:"Multi"}));
  pcb.items.push(PP.make(rect(1,1,39,24), {net:"GND", layer:"Top"}));
  const defs = new Map(project.library.map(def => [def.id, def]));
  PP.apply(pcb, defs, {});
  let revision = 0;
  const listeners = new Set();
  const H = {project:() => project, doc:() => pcb, defs:() => defs, revision:() => revision, info() {}, invalidate() {}, redraw() {},
    registerAction() {}, selection:() => [], drag:() => null,
    on(type, f) { if (type === "change") listeners.add(f); return () => listeners.delete(f); }, onEdit(f) { return this.on("change", f); },
    edit(fn) { fn(); revision++; for (const f of listeners) f(); }, derive(fn) { fn(); revision++; for (const f of listeners) f(); }};
  PP.tiles.enable(true); PP.live.setMode("live"); WaffleFollowHost.attach(H); PP.live.attach(H); PP.tiles.schedule();
  for (let k = 0; k < 2000 && !PP.tiles.state; k++) await wait(2);
  assert.ok(PP.tiles.state, "tile sessions built");
  assert.ok(ops.includes("init") && engines.length === 1 && engines[0].ids().length === 1, "the worker holds the pour's session: " + ops.join(","));
  PP.tiles.enable(false);
  await wait(5);
  assert.equal(ops.at(-1), "clear", "turning the tiles off clears the worker's sessions");
  assert.deepEqual(engines[0].ids(), [], "the worker holds no session");
  PP.live.reset();
  console.log("tile-sessions-clear: the tile worker lets go of its sessions with the page's preview");
});
