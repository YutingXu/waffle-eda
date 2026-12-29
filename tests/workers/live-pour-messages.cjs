"use strict";
// The live pour worker (app/packages/pcb-pours/live-pour-worker.js) answers a refill in messages of bounded size,
// also when new copper travels as runs: on a board with 2,500 vias in one pour, the first fill and a
// refill after one via moved send no message over 128 KB of copper (plus a little for the fields),
// and the copper the editor builds from them equals a full repour.
// Run: node tests/workers/live-pour-messages.cjs   (Node worker threads; skipped in JavaScriptCore)
if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.
const assert = require("node:assert/strict");
require("../support/follow.cjs").page({runs: true});
const {Worker} = require("node:worker_threads");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const app = resolve(__dirname, "../../app");
const {appFileFrom} = require("../support/app-source-paths.cjs");
const {thread} = require("../support/packed-mirror.cjs");
new Function(readFileSync(resolve(app, "translator-worker-modules.js"), "utf8"))();
for (const file of [...WaffleTranslatorWorkerModules["polygon-pour"], "viastack.js", "rooms.js", "dfa.js", "undo-store.js", "finding-table.js", "live-pour-client.js", "diagnostics.js"])
  require(appFileFrom(app, file));

const bootstrap = `
  const {parentPort, workerData:app} = require("node:worker_threads");
  const {readFileSync} = require("node:fs");
  const {resolve} = require("node:path");
  globalThis.importScripts = (...files) => {
    for (const file of files) new Function("require", "module", readFileSync(resolve(app,"packages","pcb-pours",file),"utf8"))();
  };
  globalThis.postMessage = data => parentPort.postMessage(data);
  importScripts("live-pour-worker.js");
  parentPort.on("message", data => globalThis.onmessage({data}));
`;
const G = globalThis, P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal;
G.document = {baseURI: "https://waffle.test/app/index.html"};
G.Worker = Worker;
// Bytes of a message as structured clone carries them (strings, typed arrays, numbers).
const weigh = v => typeof v === "string" ? v.length : ArrayBuffer.isView(v) ? v.byteLength :
  Array.isArray(v) ? v.reduce((n, x) => n + weigh(x), 8) : v && typeof v === "object" ? Object.values(v).reduce((n, x) => n + weigh(x), 8) : 8;
let sizes = [], parts = 0;
const posted = [];   // what the editor sends the mirror
G.WaffleWorkerPool = {start: file => WaffleWorkerPool.script(file), script() {
  const w = thread(bootstrap, {workerData: app});
  const client = {postMessage: data => { posted.push(data); w.postMessage(data); }, terminate: () => w.terminate()};
  w.on("message", data => { if (data.type === "regions" || data.type === "regionField") sizes.push(weigh(data)); if (data.runs?.some(r => r.more)) parts++; client.onmessage?.({data}); });
  w.on("error", e => client.onerror?.(e));
  return client;
}};

const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const project = Waffle.project("Live pour messages");
const board = project.documents.find(d => d.kind === "pcb");
const defs = new Map(project.library.map(d => [d.id, d]));
board.outline = rect(0, 0, 110, 110);
// 2,500 vias of other nets in a ground pour: one large island with 2,500 holes.
for (let k = 0; k < 2500; k++) board.items.push({id: "v" + k, kind: "via", layer: "Multi", net: "N" + (k % 7), x: 4 + (k % 50) * 2, y: 4 + Math.floor(k / 50) * 2, diameter: .6, drill: .3});
board.items.push({id: "anchor", kind: "via", layer: "Multi", net: "GND", x: 2, y: 2, diameter: .6, drill: .3});
board.items.push(P.make(rect(1, 1, 108, 108), {id: "gnd", net: "GND", layer: "Top"}));
WaffleSignals.attach(project);
P.apply(board, defs, {project, reuse: false});   // opened with its copper (poured on this thread)

let revision = 0;
const listeners = new Set(), previous = [], future = [];
const emit = source => { revision++; for (const fn of listeners) fn({source}); };
const host = {project: () => project, doc: () => board, defs: () => defs, revision: () => revision,
  on(name, fn) { if (name === "change") listeners.add(fn); }, info() {},
  edit(fn) { U.checkpoint(previous, future, U.mark(project)); fn(); J.record(project); emit(); },
  derive(fn) { fn(); J.record(project); emit("pours"); }};
const MAX = 131072 + 4096;

async function fill(label) {
  sizes = [];
  const out = await P.settle(board, defs, {project});
  assert.equal(out.state, "current", label);
  const copy = JSON.parse(JSON.stringify(project)), expected = copy.documents.find(d => d.kind === "pcb");
  WaffleSignals.attach(copy);
  P.apply(expected, defs, {project: copy, reuse: false});
  assert.deepEqual(JSON.parse(JSON.stringify(board.pcbDrawing.pours)), JSON.parse(JSON.stringify(expected.pcbDrawing.pours)), label + ": the copper equals a full repour");
  const largest = Math.max(0, ...sizes);
  console.log(`  ${label}: ${sizes.length} messages, the largest ${(largest / 1024).toFixed(1)} KB, ${(sizes.reduce((a, b) => a + b, 0) / 1024).toFixed(0)} KB in all`);
  assert.ok(sizes.length > 0, label + ": copper travelled");
  assert.ok(largest <= MAX, label + ": no message over " + MAX + " bytes (largest " + largest + ")");
}

require("../support/async-suite.cjs")(async () => {
  P.live.setMode("live"); WaffleFollowHost.attach(host); P.live.attach(host); P.live.useWorker(true);
  host.edit(() => { board.items.find(i => i.id === "v1").x += .01; });
  await fill("first fill");
  // The board's copper reaches the mirror as runs (bytes) with each region's fields: no region's text
  // is joined for it, and a message holds at most one run over the 128 KB a message aims at.
  {
    const copper = posted.filter(m => m.type === "copper").flatMap(m => m.rows), runs = posted.filter(m => m.type === "runs");
    assert.ok(copper.length > 0 && runs.length > 0, "copper went to the mirror with its runs");
    assert.ok(copper.every(row => row.fields && Array.isArray(row.runs) && row.fields.data === null), "every region went as fields and run ids");
    assert.ok(!posted.some(m => m.type === "field" && m.field === "data"), "no copper text was sent");
    assert.ok(runs.every(m => m.runs.every(run => run.bytes instanceof Uint8Array)), "runs are bytes");
    assert.ok(runs.every(m => weigh(m) <= MAX || m.runs.length === 1), "run messages are bounded");
    const ids = runs.flatMap(m => m.runs.map(run => run.id));
    assert.equal(new Set(ids).size, ids.length, "a run is sent once");
  }
  host.edit(() => { board.items.find(i => i.id === "v1300").x += .4; });
  await fill("one via moved");
  // A new pour over the same vias: all of its island's runs are new to the editor.
  host.edit(() => { board.items.push({...P.make(rect(1, 1, 108, 108), {id: "bottom", net: "GND", layer: "Bottom"}), clearance: .37}); });
  await fill("a new pour");
  // A jagged outline of 36,000 vertices: one ring, and so one run, larger than a message as it is held.
  host.edit(() => { const p = board.items.find(i => i.id === "bottom"); p.removeDeadCopper = false; p.points = Array.from({length: 36000}, (_, k) => [55 + (53 - k % 2) * Math.cos(2 * Math.PI * k / 36000), 55 + (53 - k % 2) * Math.sin(2 * Math.PI * k / 36000)]); });
  await fill("a run larger than a message");
  assert.ok(parts > 0, "a run larger than a message went in parts");
  P.live.reset();
  // A check loads no engine: its worker starts with the one the page has. An engine that loads later neither
  // restarts the worker nor sends it the board again (a full check).
  {
    const made = [], ended = [], sent = [], session = {};
    delete G.WaffleEngine;
    G.WaffleRules = {OPT_IN: {}};
    G.WaffleLazy = {release() {}, engine() { throw Error("a check asked for the engine"); }, };
    G.WaffleWorkerPool = {packaged(name, before) { assert.equal(name, "WaffleDRCWorkerSource"); const k = made.push(before() + "RULES") - 1; return {postMessage(m) { sent.push(m); }, terminate() { ended.push(k); }}; }};
    // The board goes to the worker in time slices: a check is on its way once its own message has been sent.
    const answers = [], checks = () => sent.filter(m => m.type === "drc").length, check = async () => {
      const before = checks();
      answers.push(WaffleLivePourClient.check(board, defs, project, () => true, {operation: "online"}, session).catch(error => error));
      for (let k = 0; k < 100000 && checks() === before; k++) await new Promise(done => setImmediate(done));
    };
    await check();
    assert.deepEqual([made.length, /ENGINE/.test(made[0])], [1, false]);
    G.WaffleEngine = {available: true, workerSource: () => "ENGINE"};
    await check();
    assert.deepEqual([made.length, ended], [1, []], "the worker runs on");
    assert.deepEqual(sent.filter(m => m.type === "drc").map(m => m.incremental), [false, true], "and checks from its mirror");
    assert.equal(sent.filter(m => m.type === "reset").length, 1);
    session.worker.close();
    await check();
    assert.match(made[1], /ENGINE\s+RULES$/, "a worker started once the engine has loaded carries it");
    session.worker.close();
    for (const answer of await Promise.all(answers)) assert.equal(answer.cancelled, true);
    // Two checks that begin together both get a worker: the first lets go of the source text once it has its own.
    delete G.WaffleDRCWorkerSource; made.length = 0;
    G.WaffleLazy = {release(name) { delete G[name]; }, need: async name => G[name] = "RULES"};
    const failed = [];
    for (const operation of ["online", "online"]) WaffleLivePourClient.check(board, defs, project, () => true, {operation}).catch(error => failed.push(error.message));
    await new Promise(done => setImmediate(done));
    assert.deepEqual([made.length, failed], [2, []]);
  }
  console.log("PASS live-pour-messages: worker replies stay within 128 KB a message, copper exact");
}, {exit: true});
