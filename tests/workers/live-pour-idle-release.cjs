"use strict";
// Verifies that live-pour-worker's nested solve pool and warm session caches:
//  1. Report their actual memory (sessions + nested solvers + WASM) to WaffleHoldings under "refill";
//  2. Release all nested solve workers, sessions, and module-level area caches on explicit release
//     and on idle quiescence, dropping WaffleHoldings bytes back to the board mirror alone;
//  3. Respawn nested solve workers seamlessly on the next edit using only a 1-row journal delta
//     (no board snapshot resend) with byte-identical copper and signatures vs a cold full repour;
//  4. Publish live copper with a concrete scoped journal hint (never undefined).
if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.
const assert = require("node:assert/strict");
const {Worker} = require("node:worker_threads");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const app = resolve(__dirname, "../../app");
const {appFileFrom} = require("../support/app-source-paths.cjs");
const packedMirror = require("../support/packed-mirror.cjs");
new Function(readFileSync(resolve(app, "translator-worker-modules.js"), "utf8"))();
for (const file of [...WaffleTranslatorWorkerModules["polygon-pour"], "viastack.js", "rooms.js", "dfa.js", "project-session.js", "undo-store.js", "finding-table.js", "live-pour-client.js", "diagnostics.js"]) {
  require(appFileFrom(app, file));
}
require(resolve(app, "engine-core.js"));
const {page: drive} = require("../support/follow.cjs");
drive({runs: true});

const bootstrap = `
  const {parentPort, workerData:{app, idleMs}, Worker:Thread} = require("node:worker_threads");
  const {readFileSync} = require("node:fs");
  const {resolve} = require("node:path");
  const sources = new Map();
  let active = 0, started = 0, terminated = 0;
  globalThis.Blob = class { constructor(parts) { this.text = parts.join(""); } };
  URL.createObjectURL = blob => { const id = "blob:test/" + sources.size; sources.set(id, blob.text); return id; };
  URL.revokeObjectURL = id => { sources.delete(id); };
  globalThis.Worker = class {
    constructor(url) {
      const code = sources.get(url) || "";
      const isProbe = code === "postMessage(0)";
      const shim = 'const {parentPort} = require("node:worker_threads"); globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer); globalThis.onmessage = null;';
      const w = this.w = new Thread(shim + "\\n" + code + ';parentPort.on("message", data => globalThis.onmessage && globalThis.onmessage({data}));', {eval:true});
      this.isSolver = !isProbe;
      if (this.isSolver) {
        active++; started++;
        parentPort.postMessage({type:"test-solvers", active, started, terminated});
      }
      w.on("message", data => this.onmessage?.({data}));
      w.on("error", e => this.onerror?.(e));
    }
    postMessage(data, transfer) { this.w.postMessage(data, transfer); }
    terminate() {
      if (this.isSolver) {
        this.isSolver = false; active--; terminated++;
        parentPort.postMessage({type:"test-solvers", active, started, terminated});
        // Simulate a late termination error event (as browsers can emit during worker shutdown);
        // stop() must detach handlers / lost() must ignore dead pools so solvers is never poisoned.
        const errHandler = this.onerror;
        if (errHandler) setTimeout(() => errHandler({preventDefault() {}}), 0);
      }
      return this.w.terminate();
    }
  };
  Object.defineProperty(globalThis, "navigator", {value:{hardwareConcurrency:8}, configurable:true});
  globalThis.importScripts = (...files) => {
    for (const file of files) {
      let text = readFileSync(resolve(app, "packages", "pcb-pours", file), "utf8");
      if (file === "live-pour-worker.js" && idleMs) {
        text = text.replace("const IDLE_SOLVER_MS = 30000,", "const IDLE_SOLVER_MS = " + idleMs + ",");
      }
      new Function("require", "module", text)();
    }
  };
  globalThis.postMessage = data => parentPort.postMessage(data);
  importScripts("live-pour-worker.js");
  parentPort.on("message", data => globalThis.onmessage({data}));
`;

const G = globalThis, P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal, H = WaffleHoldings;
G.document = {baseURI: "https://waffle.test/app/index.html"};
G.Worker = Worker;

let solverState = {active: 0, started: 0, terminated: 0};
let memoryEvents = 0;
let rawWorker = null;
G.WaffleWorkerPool = {
  blobWorker() { return null; },
  runs: async () => true,
  start: file => WaffleWorkerPool.script(file),
  script() {
    const w = rawWorker = packedMirror.thread(bootstrap, {workerData: {app, idleMs: 600}});
    const client = {
      postMessage(data) { w.postMessage(data); },
      terminate() { return w.terminate(); }
    };
    w.on("message", data => {
      if (data?.type === "test-solvers") { solverState = data; return; }
      if (data?.type === "memory") memoryEvents++;
      client.onmessage?.({data});
    });
    w.on("error", e => client.onerror?.(e));
    return client;
  }
};

const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
const wait = (ms = 10) => new Promise(r => setTimeout(r, ms));
async function until(pred, label) {
  for (let i = 0; i < 400 && !pred(); i++) await wait(10);
  assert.ok(pred(), label);
}

const project = Waffle.project("Idle release");
const board = project.documents.find(d => d.kind === "pcb");
const defs = new Map(project.library.map(d => [d.id, d]));
board.outline = rect(0, 0, 50, 40);
board.items.push(
  P.make(rect(1, 1, 49, 39), {id: "gnd_top", net: "GND", layer: "Top", removeDeadCopper: true}),
  P.make(rect(4, 4, 46, 36), {id: "vcc_top", net: "VCC", layer: "Top", pourIndex: 1}),
  P.make(rect(1, 1, 49, 39), {id: "gnd_bot", net: "GND", layer: "Bottom", removeDeadCopper: true})
);
for (let k = 0; k < 48; k++) {
  board.items.push({
    id: "v" + k, kind: "via", layer: "Multi", net: k % 4 === 0 ? "GND" : k % 4 === 1 ? "VCC" : "S" + (k % 5),
    x: 4 + (k % 8) * 5.2, y: 4 + Math.floor(k / 8) * 5.2, diameter: 0.7, drill: 0.3
  });
}
WaffleSignals.attach(project);
P.apply(board, defs, {project, reuse: false});
J.sync(project);

let revision = 0;
const listeners = new Set(), deriveHints = [], previous = [], future = [];
const emit = source => { revision++; for (const fn of listeners) fn({source}); };
const host = {
  project: () => project, doc: () => board, defs: () => defs, revision: () => revision,
  on(name, fn) { if (name === "change") listeners.add(fn); },
  onEdit(fn, o) { return this.on("change", fn, o); },
  drag: () => null, info() {},
  edit(fn, _l, touched) { U.checkpoint(previous, future, U.mark(project)); fn(); J.record(project, touched); emit(); },
  derive(fn, o) { deriveHints.push(o?.touched); fn(); J.record(project, o?.touched); emit("pours"); }
};

function exactAgainstCold(label) {
  const copy = JSON.parse(JSON.stringify(project)), expected = copy.documents.find(d => d.kind === "pcb");
  WaffleSignals.attach(copy);
  P.apply(expected, defs, {project: copy, reuse: false});
  assert.deepEqual(board.pcbDrawing.pours, expected.pcbDrawing.pours, label + ": copper matches cold repourAll");
  assert.deepEqual(board.pcbDrawing.pourSignatures, expected.pcbDrawing.pourSignatures, label + ": signatures match cold repourAll");
  assert.deepEqual(P.stale(board, defs, {project}), [], label + ": no stale pours left");
}

const holdingBytes = () => H.list().find(x => x.id === "refill")?.bytes ?? 0;

require("../support/async-suite.cjs")(async () => {
  P.live.setMode("live");
  P.tiles.enable(false);
  WaffleFollowHost.attach(host);
  P.live.attach(host);

  // 1. Edit a via: nested solve workers spawn and WaffleHoldings reports mirror + cache + solver bytes.
  const via = board.items.find(i => i.id === "v10");
  host.edit(() => { via.x += 0.4; }, undefined, {doc: board, items: [via]});
  assert.equal((await P.settle(board, defs, {project})).state, "current");
  exactAgainstCold("initial live edit");
  assert.ok(solverState.started >= 2, "nested solve workers started: " + solverState.started);
  assert.ok(solverState.active >= 2, "nested solve workers active right after edit: " + solverState.active);
  const activeBytes = holdingBytes();
  assert.ok(activeBytes > 30e6, "WaffleHoldings includes nested solvers and sessions: " + activeBytes);
  assert.ok(deriveHints.length > 0 && deriveHints.every(h => h && h.doc === board && Array.isArray(h.fields) && h.fields.includes("pcbDrawing")),
    "live copper commits supply a concrete scoped journal hint (never undefined)");

  // 2. Send a late cancel while idle (must NOT cancel restTimer), then wait for idle quiescence
  //    (600 ms in test): nested solve workers terminate and holdings drop.
  rawWorker.postMessage({type: "cancel", id: 999999});
  await until(() => solverState.active === 0 && memoryEvents > 0, "idle quiescence terminates all nested solve workers even after a late cancel");
  assert.equal(solverState.terminated, solverState.started, "every started nested solver was terminated");
  const idleBytes = holdingBytes();
  assert.ok(idleBytes > 0 && idleBytes < activeBytes, `WaffleHoldings bytes dropped on idle (${idleBytes} < ${activeBytes})`);
  assert.deepEqual(H.list().map(x => x.id), ["refill"], "board mirror remains registered under refill");

  // 3. Edit again after idle retirement: board mirror sends only a 1-row journal delta (no snapshot
  //    resend), nested solve workers respawn cleanly (not poisoned by termination errors), and copper
  //    matches cold repourAll byte-for-byte.
  const startedBefore = solverState.started;
  host.edit(() => { via.y += 0.35; }, undefined, {doc: board, items: [via]});
  assert.equal((await P.settle(board, defs, {project})).state, "current");
  exactAgainstCold("post-idle respawn edit");
  assert.equal(P.live.last.transport.mode, "journal", "post-idle edit uses warm board mirror (no snapshot resend)");
  assert.equal(P.live.last.transport.rows, 1, "post-idle edit sends only the 1 changed row");
  assert.ok(solverState.started > startedBefore && solverState.active >= 2, "nested solve workers respawned on demand");

  // 4. Explicit release via P.repour(...) on a stale board terminates nested solve workers and
  //    clears cacheBytes IMMEDIATELY (strictly before the 600 ms idle timer could fire).
  const memBefore = memoryEvents;
  host.edit(() => { via.x -= 0.25; }, undefined, {doc: board, items: [via]});
  const tRel = Date.now();
  await P.repour(board, defs, {project}, (fn, label, touched) => host.edit(fn, label, touched), () => {});
  await until(() => solverState.active === 0 && memoryEvents > memBefore, "P.repour release terminates nested solve workers");
  const relMs = Date.now() - tRel;
  assert.ok(relMs < 400, `P.repour released nested solvers immediately (${relMs} ms < 400 ms, before 600 ms idle timer)`);
  assert.equal(holdingBytes(), idleBytes, "WaffleHoldings drops immediately to mirror-only bytes after P.repour release");

  // 5. Follow-up edit after P.repour release still works identically.
  host.edit(() => { via.x += 0.15; }, undefined, {doc: board, items: [via]});
  assert.equal((await P.settle(board, defs, {project})).state, "current");
  exactAgainstCold("post-release edit");

  P.live.reset();
  console.log("live-pour-idle-release: ok (" + solverState.started + " nested solvers started, " + solverState.terminated + " retired; holdings " + (activeBytes / 1048576).toFixed(1) + " -> " + (idleBytes / 1048576).toFixed(1) + " MiB)");
}, {exit: true});
