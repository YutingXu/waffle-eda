"use strict";
// Speculative exact pour refill on drag pause:
//   1. Mirror-safety in live-pour-worker.js (cold skip, completed overlay, real mid-solve cancel,
//      thrown error, WaffleSignals.projectOf restoration, isolated components map)
//   2. WaffleLivePourClient.speculate() / cancelSpeculate() / canSpeculate() (strict checks,
//      empty-overlay short-circuit, no journal.changed() call, timeout, committed ask cancel)
//   3. End-to-end drag-pause trigger, promotion (resolved & pending), back-to-back drags,
//      strict promotion certification (net/diameter/rule/outline/library/sub-0.00004mm delta),
//      Edit #2 interrupting pending await, worker error during onDragPause with zero unhandled
//      rejections, zero-delta drop vs normal drop ("change" then "move-end"), miss/late
//      ThresholdController feedback, WafflePower.idle() skip, overlay cap,
//      lazy waffle-adaptive-sensors-ready binding, and zero-timer reset cleanup.
//   4. What follows a drop is predicted with it (WaffleBoardEdit.afterDrop): the predicted objects are those the
//      drop changes, the copper is that of a full refill, and planning ahead changes nothing.

const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {appFile} = require("../support/app-source-paths.cjs");
// The worker runs in this global, which has the modules it would import; its board's rows are guarded.
require("../support/packed-mirror.cjs").guard();
require("../support/follow.cjs").page({runs: true});

function load(names) {
  for (const name of names) require(appFile(name + ".js"));
}

load([
  "uuid-v7",
  "model",
  "signals",
  "parts",
  "spatial",
  "pcb-appearance",
  "sch-appearance",
  "pcb-pours",
  "board-shape",
  "polygon-pour",
  "undo-store",
  "stackup",
  "connectivity",
  "rules",
  "edit-selection",
  "edit-summary",
  "router",
  "pcb-draw",
  "teardrops",
  "designator-place",
  "designator-plan",
  "board-edit",
  "finding-table",
  "live-pour-client",
  "adaptive-stats",
  "adaptive",
  "adaptive-sensors",
  "packed-board"
]);

if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};

const A = globalThis.Waffle;
const Signals = globalThis.WaffleSignals;
const PP = globalThis.WafflePolygonPour;
const Client = globalThis.WaffleLivePourClient;
const Adaptive = globalThis.WaffleAdaptive;
const Sensors = globalThis.WaffleAdaptiveSensors;
const Undo = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal;

const workerPath = appFile("live-pour-worker.js");
const workerSource = readFileSync(workerPath, "utf8");

const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const RULES = {format: "atrium-rules", version: 1, units: "mm", defaults: {clearance: 0.2, trackWidth: 0.15, viaDrill: 0.3}, nets: {}};
const wait = (ms = 2) => new Promise(r => setTimeout(r, ms));

async function until(check, label, maxAttempts = 600) {
  for (let i = 0; i < maxAttempts && !check(); i++) await wait(2);
  assert.ok(check(), label);
}

// Structured-clone equivalent that preserves typed arrays in both Node and JSC.
function cloneMsg(v) {
  if (v == null || typeof v !== "object") return v;
  if (ArrayBuffer.isView(v)) return new v.constructor(v);
  if (Array.isArray(v)) return v.map(cloneMsg);
  const out = {};
  for (const k of Object.keys(v)) out[k] = cloneMsg(v[k]);
  return out;
}

// Point-in-pour helper to verify real solved copper geometry.
function covered(doc, pid, x, y) {
  const pip = (r, px, py) => {
    let ins = false;
    const n = r.length >> 1;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const x1 = r[2 * j], y1 = r[2 * j + 1], x2 = r[2 * i], y2 = r[2 * i + 1];
      if ((y1 > py) !== (y2 > py) && px < x1 + (py - y1) * (x2 - x1) / (y2 - y1)) ins = !ins;
    }
    return ins;
  };
  const regions = (doc.pcbDrawing?.pours || []).filter(g => g.polygon === pid);
  return regions.some(g => {
    const rs = PP.rings(g);
    return pip(rs[0], x, y) && !rs.slice(1).some(h => pip(h, x, y));
  });
}

// Isolated in-process worker harness wrapping live-pour-worker.js (works identically in Node & JSC).
function createInProcessWorker(hooks = {}) {
  let terminated = false;
  const sentToWorker = [];
  const sentFromWorker = [];
  let holdSpecReply = false;
  let heldSpecReplies = [];

  const env = Object.create(globalThis);
  env.WaffleDRCWorker = null;
  env.WaffleTranslatorWorkerModules = {"polygon-pour": []};
  env.importScripts = () => {};
  env.postMessage = msg => {
    if (terminated) return;
    const cloned = cloneMsg(msg);
    sentFromWorker.push(cloned);
    const deliver = () => {
      if (terminated) return;
      hooks.onFromWorker?.(cloned);
      port.onmessage?.({data: cloned});
    };
    if (holdSpecReply && cloned.speculative) {
      heldSpecReplies.push(deliver);
      return;
    }
    setTimeout(deliver, 0);
  };

  new Function("globalThis", "importScripts", workerSource)(env, () => {});

  const port = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    sentToWorker,
    sentFromWorker,
    setHoldSpecReply(v) {
      holdSpecReply = !!v;
      if (!holdSpecReply && heldSpecReplies.length) {
        const list = heldSpecReplies.splice(0);
        for (const fn of list) setTimeout(fn, 0);
      }
    },
    releaseHeldSpec() {
      holdSpecReply = false;
      const list = heldSpecReplies.splice(0);
      for (const fn of list) setTimeout(fn, 0);
    },
    postMessage(data) {
      if (terminated) return;
      const cloned = cloneMsg(data);
      sentToWorker.push(cloned);
      hooks.onToWorker?.(cloned);
      if (cloned.type === "cancel") {
        // Cancel is delivered promptly so running jobs observe cancelled.has(id).
        env.onmessage({data: cloned});
      } else {
        setTimeout(() => { if (!terminated) env.onmessage({data: cloned}); }, 0);
      }
    },
    terminate() {
      terminated = true;
      heldSpecReplies.length = 0;
    }
  };
  return port;
}

function makeBoard(title = "SpecBoard") {
  const project = A.project(title, globalThis.WaffleParts.catalogue);
  const doc = project.documents.find(d => d.kind === "pcb");
  const defs = new Map(project.library.map(d => [d.id, d]));
  doc.outline = rect(0, 0, 40, 30);
  doc.rules = RULES;
  const gndVia = {id: "v-gnd", kind: "via", x: 5, y: 5, net: "GND", diameter: 0.65, drill: 0.3, layer: "Multi"};
  const sigVia = {id: "v-sig", kind: "via", x: 10, y: 15, net: "SIG", diameter: 1.0, drill: 0.4, layer: "Multi"};
  const pour = PP.make(rect(1, 1, 39, 29), {id: "p-gnd", net: "GND", layer: "Top", pourIndex: 0});
  doc.items = [gndVia, sigVia, pour];
  PP.apply(doc, defs, {project});
  return {project, doc, defs, sigVia, pour};
}

// Lightweight fake DOM + canvas for WaffleAdaptiveSensors drag-pause testing.
function makeFakeEnv() {
  const docListeners = new Map();
  const winListeners = new Map();
  const add = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  };
  const rem = (map, type, fn) => map.get(type)?.delete(fn);
  const fire = (map, type, ev) => {
    for (const fn of [...(map.get(type) || [])]) fn(ev);
  };
  const canvas = {tagName: "CANVAS"};
  const fakeDoc = {
    baseURI: "https://waffle.test/app/index.html",
    hidden: false,
    visibilityState: "visible",
    addEventListener: (t, fn) => add(docListeners, t, fn),
    removeEventListener: (t, fn) => rem(docListeners, t, fn),
    emit: (t, ev) => fire(docListeners, t, ev)
  };
  const fakeWin = {
    addEventListener: (t, fn) => add(winListeners, t, fn),
    removeEventListener: (t, fn) => rem(winListeners, t, fn),
    emit: (t, ev) => fire(winListeners, t, ev)
  };
  return {canvas, fakeDoc, fakeWin};
}

// Controllable editor host backed by WaffleUndoStore so journal deltas & revisions work end-to-end.
function makeHost(project, doc, defs, canvas) {
  let rev = 1, drag = null, selection = [], tool = "select";
  const listeners = new Map();
  const emit = (type, detail) => {
    for (const fn of [...(listeners.get(type) || [])]) fn(detail);
  };
  Undo.reset?.();
  Undo.mark?.(project);
  return {
    project: () => project,
    doc: () => doc,
    defs: () => defs,
    canvas: () => canvas,
    tool: () => tool,
    revision: () => rev,
    selection: () => selection,
    drag: () => drag,
    info() {},
    invalidate() {},
    redraw() {},
    registerAction() {},
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type).delete(fn);
    },
    onEdit(f, o) { return this.on("change", f, o); },
    setDrag(d, sel = []) { drag = d; selection = sel; },
    edit(fn, source) {
      Undo.mark(project);
      fn();
      J.record(project);
      rev++;
      emit("change", {source});
    },
    derive(fn, opts) {
      fn();
      J.record(project);
      rev++;
      emit("change", {source: opts?.source || "pours"});
    },
    emit
  };
}

function makeTestHarness(title, board = makeBoard(title)) {
  Adaptive.setTestEnabled(true);
  Adaptive.clear("all");
  Sensors._reset();
  PP.live.reset();

  const {canvas, fakeDoc, fakeWin} = makeFakeEnv();
  const host = makeHost(board.project, board.doc, board.defs, canvas);

  let workerPort = null;
  let powerIdle = false;
  const savedDoc = globalThis.document;
  const savedWorker = globalThis.Worker;
  const savedPool = globalThis.WaffleWorkerPool;
  const savedPower = globalThis.WafflePower;

  globalThis.document = fakeDoc;
  globalThis.Worker = function () {};
  globalThis.WafflePower = {
    visible: () => true,
    efficient: () => false,
    idle: () => powerIdle,
    onChange: () => () => {}
  };
  globalThis.WaffleKernelHost?.provide?.("power", globalThis.WafflePower);
  globalThis.WaffleWorkerPool = {
    start() {
      workerPort = createInProcessWorker();
      return workerPort;
    }
  };

  let t = 1000;
  const scheduled = [];
  Sensors.setClock({
    now: () => t,
    setTimeout: (fn, ms) => {
      const entry = {id: scheduled.length + 1, fn, at: t + ms, cancelled: false};
      scheduled.push(entry);
      return entry.id;
    },
    clearTimeout: id => {
      const e = scheduled.find(x => x.id === id);
      if (e) e.cancelled = true;
    }
  });
  const fireDue = () => {
    for (const e of scheduled) {
      if (!e.cancelled && e.at <= t) { e.cancelled = true; e.fn(); }
    }
  };
  const advance = ms => { t += ms; fireDue(); };

  Sensors.attach(host, {doc: fakeDoc, win: fakeWin});
  PP.live.setMode("live");
  WaffleFollowHost.attach(host); PP.live.attach(host);
  PP.tiles.enable(false);

  return {
    ...board,
    canvas,
    fakeDoc,
    fakeWin,
    host,
    get workerPort() { return workerPort; },
    setPowerIdle(v) { powerIdle = !!v; },
    advance,
    tick(ms) { t += ms; },
    fireDue,
    cleanup() {
      PP.live.reset();
      Sensors._reset();
      Adaptive.clear("all");
      Adaptive.setTestEnabled(null);
      globalThis.document = savedDoc;
      globalThis.Worker = savedWorker;
      globalThis.WaffleWorkerPool = savedPool;
      globalThis.WafflePower = savedPower;
      globalThis.WaffleKernelHost?.provide?.("power", savedPower ?? null);
    }
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log("  ok:", name);
}

async function main() {
  console.log("WaffleAdaptive speculative exact pour refill tests:");

  // ---------------------------------------------------------------------------
  // 1. Direct worker mirror-safety tests
  // ---------------------------------------------------------------------------
  await test("worker: cold speculateRefill skips cleanly without initializing or corrupting mirror", async () => {
    const w = createInProcessWorker();
    const replies = [];
    w.onmessage = ({data}) => replies.push(data);
    w.postMessage({type: "speculateRefill", id: 1, overlay: [{id: "v-sig", item: {id: "v-sig", kind: "via", x: 20, y: 15}}], known: [], failed: {}});
    await until(() => replies.length >= 1, "cold skip reply arrives");
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0], {type: "result", id: 1, speculative: true, skipped: true});
    w.terminate();
  });

  await test("worker: completed & true mid-solve cancelled speculateRefill leaves mirror & WaffleSignals intact", async () => {
    const {project, doc, defs, sigVia, pour} = makeBoard("WorkerMirrorSafety");
    assert.ok(!covered(doc, pour.id, 10, 15), "SIG via initially cleared at (10,15)");
    assert.ok(covered(doc, pour.id, 22, 15), "GND pour initially solid at (22,15)");

    const w = createInProcessWorker();
    const client = Client.create(() => w);
    let changedCalled = 0;
    const vEntry = {seq: 1, floor: 0, outer: 0, pours: 1, project: 0, library: 0, parameters: 0, items: 1};
    const journal = {
      projectDocumentVersions: p => p.documents.map(() => vEntry),
      orderedItemChanges: () => ({change: {seq: 1, ids: new Set(), items: new Map()}, append: []}),
      recordedChanges: () => ({seq: 1, ids: new Set(), items: new Map()}),
      changed: () => { changedCalled++; return {seq: 1, ids: new Set(), items: new Map()}; }
    };

    let mirrorDoc = null;
    let mirrorProject = null;
    let sawScratchProject = false;
    let sawParallelTrue = false;
    const origSteps = PP._internal.liveWorkerSteps;
    const origYield = PP._internal.yieldTurn;

    try {
      // Capture mirror doc & committed project during initial refill.
      PP._internal.liveWorkerSteps = function* (d, df, opts) {
        if (!mirrorDoc) {
          mirrorDoc = d;
          mirrorProject = opts.project;
        } else {
          if (opts.project !== mirrorProject) sawScratchProject = true;
          if (opts.parallel) sawParallelTrue = true;
        }
        return yield* origSteps.call(this, d, df, opts);
      };

      // Warm up the mirror with a real committed refill.
      const r0 = await client.refill(doc, defs, project, journal, new Set(), {}, () => true);
      assert.deepEqual(r0.ids, [], "fresh board has 0 stale pours");
      const meta0 = client.canSpeculate(doc, defs, project, journal);
      assert.ok(meta0 && meta0.seq === 1 && Array.isArray(meta0.versions), "mirror is warm and idle with {seq, versions}");
      assert.equal(client.sameVersions(meta0.versions, client.versionsFor(project, journal), doc), true, "exposed versionsFor/sameVersions match");
      assert.equal(changedCalled, 0, "canSpeculate never calls journal.changed()");
      assert.ok(mirrorDoc && mirrorProject, "captured worker mirror doc and project");
      assert.equal(Signals.projectOf(mirrorDoc), mirrorProject, "WaffleSignals attached to mirror project");

      // Strict canSpeculate checks: rejects mismatched defs / project / missing journal.
      assert.equal(client.canSpeculate(doc), null, "canSpeculate rejects missing args");
      assert.equal(client.canSpeculate(doc, new Map(), project, journal), null, "canSpeculate rejects mismatched defs");
      assert.equal(client.canSpeculate(doc, defs, {...project}, journal), null, "canSpeculate rejects mismatched project");
      assert.equal(client.canSpeculate(doc, defs, project, null), null, "canSpeculate rejects null journal");

      // Empty overlay short-circuits immediately without posting to worker.
      const sentBeforeEmpty = w.sentToWorker.length;
      assert.equal(
        await client.speculate(doc, {overlay: [], defs, project, journal, known: [], failed: {}}, () => true),
        null,
        "empty overlay returns null immediately"
      );
      assert.equal(w.sentToWorker.length, sentBeforeEmpty, "empty overlay posted 0 messages to worker");

      // 1a. Completed speculative solve with via moved from (10,15) -> (22,15).
      const movedVia = {...sigVia, x: 22, y: 15};
      const spec = await client.speculate(doc, {overlay: [{id: sigVia.id, item: movedVia}], defs, project, journal, known: [], failed: {}}, () => true);
      assert.ok(spec && spec.drawing, "speculative solve produced solved copper");
      assert.deepEqual(spec.ids, [pour.id], "pour became stale under moved via");
      assert.equal(spec.transport.mode, "speculative");
      assert.equal(sawScratchProject, true, "speculateRefill ran against scratchProject");
      assert.equal(sawParallelTrue, false, "speculateRefill ran with parallel: false");
      assert.equal(Signals.projectOf(mirrorDoc), mirrorProject, "WaffleSignals.projectOf(doc) restored to original project after speculateRefill");

      // Verify speculative copper geometry clears (22,15) and fills (10,15).
      const prevPours = doc.pcbDrawing.pours;
      const lookup = WafflePCBPours.runLookup(prevPours);
      const specRegions = spec.rows.map(row => typeof row === "number" ? prevPours[row] : row?.fields ? WafflePCBPours.fromRuns(row.fields, row.runs, spec.runs, lookup) : row);
      const fakeDoc = {...doc, pcbDrawing: {...doc.pcbDrawing, pours: specRegions}};
      assert.ok(covered(fakeDoc, pour.id, 10, 15), "speculative copper fills old via spot (10,15)");
      assert.ok(!covered(fakeDoc, pour.id, 22, 15), "speculative copper clears new via spot (22,15)");

      // 1b. True mid-solve cancel: trigger cancelSpeculate() INSIDE liveWorkerSteps/yieldTurn after speculateRefill starts!
      let midSolveStarted = false;
      let cancelledMidSolve = false;
      let specCancelId = null;
      PP._internal.liveWorkerSteps = function* (d, df, opts) {
        midSolveStarted = true;
        return yield* origSteps.call(this, d, df, opts);
      };
      PP._internal.yieldTurn = async function () {
        if (midSolveStarted && !cancelledMidSolve) {
          cancelledMidSolve = true;
          assert.equal(client.cancelSpeculate(), true, "cancelSpeculate fired mid-solve");
        }
        return origYield.call(this);
      };
      const specRepliesBefore = w.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length;
      const movedVia2 = {...sigVia, x: 28, y: 15};
      const pCancel = client.speculate(doc, {overlay: [{id: sigVia.id, item: movedVia2}], defs, project, journal, known: [], failed: {}}, () => true);
      await until(() => w.sentToWorker.some(m => m.type === "speculateRefill" && m.id > spec.request), "mid-solve speculateRefill posted");
      specCancelId = w.sentToWorker.filter(m => m.type === "speculateRefill").at(-1).id;
      assert.equal(await pCancel, null, "mid-solve cancelled speculate resolves null");
      await wait(20);
      assert.equal(midSolveStarted, true, "speculateRefill actually entered liveWorkerSteps before cancel");
      assert.equal(cancelledMidSolve, true, "cancelSpeculate actually fired mid-solve inside yieldTurn");
      assert.equal(
        w.sentFromWorker.filter(m => m.type === "result" && m.speculative === true && m.id === specCancelId).length,
        0,
        "worker posted ZERO speculative result reply after mid-solve cancel"
      );
      assert.equal(
        w.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length,
        specRepliesBefore,
        "no extra speculative result messages emitted"
      );
      assert.equal(Signals.projectOf(mirrorDoc), mirrorProject, "WaffleSignals.projectOf(doc) restored after mid-solve cancel");
      PP._internal.liveWorkerSteps = origSteps;
      PP._internal.yieldTurn = origYield;

      // 1c. Unknown overlay id skips cleanly.
      const skipped = await client.speculate(doc, {overlay: [{id: "does-not-exist", item: {id: "does-not-exist", kind: "via", x: 1, y: 1}}], defs, project, journal, known: [], failed: {}}, () => true);
      assert.equal(skipped, null, "unknown overlay id skipped cleanly");
      assert.equal(Signals.projectOf(mirrorDoc), mirrorProject, "WaffleSignals.projectOf(doc) intact after skipped speculateRefill");

      // 1d. Verify mirror STILL has original via at (10,15) by issuing a real journal refill with no changes!
      const rAfter = await client.refill(doc, defs, project, journal, new Set(), {}, () => true);
      assert.equal(rAfter.transport.mode, "journal", "mirror stayed warm in journal mode after speculate & cancel");
      assert.deepEqual(rAfter.ids, [], "committed mirror still matches original (10,15) board -> 0 stale pours");
      assert.equal(changedCalled, 0, "journal.changed() was never invoked");
    } finally {
      PP._internal.liveWorkerSteps = origSteps;
      PP._internal.yieldTurn = origYield;
      client.close();
    }
  });

  await test("worker: error inside speculateRefill does not corrupt mirror, sessions, or WaffleSignals", async () => {
    const {project, doc, defs, sigVia} = makeBoard("WorkerSpecError");
    const w = createInProcessWorker();
    const client = Client.create(() => w);
    const vEntry = {seq: 1, floor: 0, outer: 0, pours: 1, project: 0, library: 0, parameters: 0, items: 1};
    const journal = {
      projectDocumentVersions: p => p.documents.map(() => vEntry),
      orderedItemChanges: () => ({change: {seq: 1, ids: new Set(), items: new Map()}, append: []}),
      recordedChanges: () => ({seq: 1, ids: new Set(), items: new Map()})
    };
    let mirrorDoc = null, mirrorProject = null;
    const origSteps = PP._internal.liveWorkerSteps;
    try {
      PP._internal.liveWorkerSteps = function* (d, df, opts) {
        if (!mirrorDoc) { mirrorDoc = d; mirrorProject = opts.project; }
        return yield* origSteps.call(this, d, df, opts);
      };
      await client.refill(doc, defs, project, journal, new Set(), {}, () => true);

      // Inject a one-shot throw inside liveWorkerSteps to simulate a speculative failure.
      let threw = false;
      PP._internal.liveWorkerSteps = function* (...args) {
        if (!threw) { threw = true; throw new Error("deliberate speculative failure"); }
        return yield* origSteps.apply(this, args);
      };
      try {
        await assert.rejects(
          () => client.speculate(doc, {overlay: [{id: sigVia.id, item: {...sigVia, x: 20}}], defs, project, journal, known: [], failed: {}}, () => true),
          /deliberate speculative failure/
        );
      } finally {
        PP._internal.liveWorkerSteps = origSteps;
      }

      // Mirror and WaffleSignals must still be intact and usable for committed journal refill!
      assert.equal(Signals.projectOf(mirrorDoc), mirrorProject, "WaffleSignals.projectOf(doc) restored after error");
      assert.ok(client.canSpeculate(doc, defs, project, journal), "mirror survived speculative error");
      const rAfter = await client.refill(doc, defs, project, journal, new Set(), {}, () => true);
      assert.equal(rAfter.transport.mode, "journal", "committed refill still uses warm journal mirror");
      assert.deepEqual(rAfter.ids, [], "committed board items were restored in finally");
    } finally {
      PP._internal.liveWorkerSteps = origSteps;
      client.close();
    }
  });

  await test("worker: acceptSpeculate keeps DRC mirror history, was, recordedChanges & orderedItemChanges accurate", async () => {
    const {project, doc, defs, sigVia, pour} = makeBoard("DRCMirrorSpecAccept");
    const posted = [];
    const drcChecks = [];
    let readerPos = null, readerKnown = new Set();

    const env = Object.create(globalThis);
    env.WaffleTranslatorWorkerModules = {"polygon-pour": []};
    env.importScripts = () => {};
    env.postMessage = msg => posted.push(cloneMsg(msg));
    env.WaffleDRCWorker = {
      async check(proj, mirrorDoc, mirrorDefs, req, changes) {
        const j = changes.reader;
        const seq = j.recordedChanges(mirrorDoc, null).seq;
        const recCh = readerPos == null ? null : j.recordedChanges(mirrorDoc, readerPos);
        const recSides = readerPos == null ? null : j.recordedSides(mirrorDoc, readerPos);
        const ordered = readerPos == null ? undefined : j.orderedItemChanges(mirrorDoc, readerPos, id => readerKnown.has(id));
        const viaNow = mirrorDoc.items.find(i => i.id === sigVia.id);
        drcChecks.push({
          id: req.id,
          viaX: viaNow?.x,
          changeIds: [...changes.ids].sort(),
          wasX: changes.was.get(sigVia.id)?.x ?? null,
          histIds: recCh?.ids ? [...recCh.ids].sort() : null,
          histSeq: seq,
          moved: readerPos != null && seq > readerPos,
          sides: recSides?.sides ? recSides.sides.map(s => [s.item.id, s.was?.x ?? null, s.present ? s.item.x : null]).sort() : null,
          ordered: ordered ? ordered.append.map(x => x.id) : null,
          hasDrawing: !!mirrorDoc.pcbDrawing?.pours?.length
        });
        if (req.operation === "online") {
          readerPos = seq;
          readerKnown = new Set(mirrorDoc.items.map(x => x.id));
        }
        return {ok: true};
      },
      forget() {}
    };

    new Function("globalThis", "importScripts", workerSource)(env, () => {});
    const send = data => env.onmessage({data: cloneMsg(data)});
    const {documents, library, ...projFields} = project;
    const {items, pcbDrawing, ...docFields} = doc;
    const {pours, ...drawingFields} = pcbDrawing || {};
    const ver = {seq: 1, floor: 0, outer: 0, meanders: 0, project: 0, parameters: 0, library: 0, pours: 1};

    send({type: "reset", fields: projFields, board: project.documents.indexOf(doc)});
    for (let i = 0; i < documents.length; i++) {
      if (i === project.documents.indexOf(doc)) {
        send({type: "document", index: i, fields: docFields, drawing: drawingFields});
        send({type: "items", index: i, rows: items});
        send({type: "copper", index: i, rows: pours || []});
      } else {
        const {items: oi, pcbDrawing: op, ...of} = documents[i];
        send({type: "document", index: i, fields: of, drawing: null});
        if (oi?.length) send({type: "items", index: i, rows: oi});
      }
    }
    send({type: "definitions", rows: [...defs.values()]});
    send({type: "drc", id: 1, operation: "online", incremental: true, from: 0, version: ver});
    await until(() => drcChecks.length === 1, "initial DRC settled");
    assert.equal(drcChecks[0].viaX, 10);

    // Speculate without accepting -> MUST NOT touch committed mirror or DRC history!
    send({type: "speculateRefill", id: 2, overlay: [{id: sigVia.id, item: {...sigVia, x: 24}}], known: [], failed: {}});
    await until(() => posted.some(m => m.type === "result" && m.id === 2 && m.speculative === true), "unaccepted speculateRefill finished");
    // Stale/wrong acceptSpeculate id is ignored.
    send({type: "acceptSpeculate", id: 999});
    send({type: "drc", id: 3, operation: "online", incremental: true, from: 1, version: ver});
    await until(() => drcChecks.length === 2, "DRC after unaccepted speculation settled");
    assert.equal(drcChecks[1].viaX, 10, "unaccepted speculation did NOT mutate mirror items");
    assert.deepEqual(drcChecks[1].changeIds, [], "unaccepted speculation did NOT pollute changedItems");
    assert.equal(drcChecks[1].moved, false, "unaccepted speculation did NOT advance DRC journal position");
    assert.deepEqual(drcChecks[1].histIds, [], "unaccepted speculation recorded 0 journal history entries");

    // Speculate AND acceptSpeculate -> MUST sync items, drawing, history, was, recordedChanges, recordedSides, orderedItemChanges!
    send({type: "speculateRefill", id: 4, overlay: [{id: sigVia.id, item: {...sigVia, x: 22}}], known: [], failed: {}});
    await until(() => posted.some(m => m.type === "result" && m.id === 4 && m.speculative === true), "accepted speculateRefill finished");
    send({type: "acceptSpeculate", id: 4});
    send({type: "drc", id: 5, operation: "online", incremental: true, from: 1, version: {...ver, pours: 2}});
    await until(() => drcChecks.length === 3, "DRC after acceptSpeculate settled");

    const after = drcChecks[2];
    assert.equal(after.viaX, 22, "acceptSpeculate updated mirror item to x=22");
    assert.deepEqual(after.changeIds, [sigVia.id], "acceptSpeculate recorded replaced id in changedItems");
    assert.equal(after.wasX, 10, "acceptSpeculate preserved original pre-drag item in was");
    assert.equal(after.moved, true, "acceptSpeculate advanced DRC journal position");
    assert.deepEqual(after.histIds, [sigVia.id], "journal.recordedChanges reports accepted speculative item");
    assert.deepEqual(after.sides, [[sigVia.id, 10, 22]], "journal.recordedSides reports old x=10 -> new x=22");
    assert.deepEqual(after.ordered, [], "journal.orderedItemChanges preserves in-place item order");
    assert.equal(after.hasDrawing, true, "acceptSpeculate committed speculative copper drawing");
    assert.equal(posted.filter(m => m.error).length, 0, "zero worker errors");
  });

  // ---------------------------------------------------------------------------
  // 2. WaffleLivePourClient.speculate() invariants
  // ---------------------------------------------------------------------------
  await test("client: cold skip, cancelSpeculate keeps mirror, committed refill cancels specActive without resetting mirror", async () => {
    const {project, doc, defs, sigVia} = makeBoard("ClientSpec");
    let created = 0;
    let workerPort = null;
    const client = Client.create(() => {
      created++;
      workerPort = createInProcessWorker();
      return workerPort;
    });

    try {
      Undo.reset();
      Undo.mark(project);

      // Cold client: never starts a worker.
      assert.equal(client.canSpeculate(doc, defs, project, J), null);
      assert.equal(await client.speculate(doc, {overlay: [{id: sigVia.id, item: sigVia}], defs, project, journal: J}), null);
      assert.equal(created, 0, "speculate() never starts a worker when cold");

      // Warm up via real Undo-backed journal refill.
      const r0 = await client.refill(doc, defs, project, J, new Set(), {}, () => true);
      assert.equal(created, 1);
      assert.deepEqual(r0.ids, []);
      assert.ok(client.canSpeculate(doc, defs, project, J));

      // Hold speculative reply so specActive is in-flight when a committed refill arrives!
      workerPort.setHoldSpecReply(true);
      const specPromise = client.speculate(doc, {overlay: [{id: sigVia.id, item: {...sigVia, x: 20, y: 15}}], defs, project, known: [], failed: {}, journal: J}, () => true);
      await until(() => workerPort.sentToWorker.some(m => m.type === "speculateRefill"), "speculateRefill posted");
      const specReqId = workerPort.sentToWorker.find(m => m.type === "speculateRefill").id;

      // Now start a real committed refill while specActive is pending!
      Undo.mark(project);
      sigVia.x = 14;
      J.record(project);
      const commitPromise = client.refill(doc, defs, project, J, new Set(), {}, () => true);

      // Speculative promise should resolve null immediately (cancelled) without resetting mirror!
      assert.equal(await specPromise, null, "committed ask cancels in-flight specActive cleanly");
      assert.ok(
        workerPort.sentToWorker.some(m => m.type === "cancel" && m.id === specReqId),
        "client sent {type:'cancel', id: specActive.id} before committed refill"
      );

      // While committed refill is running, canSpeculate is null (busy mirror).
      assert.equal(client.canSpeculate(doc, defs, project, J), null, "canSpeculate is null while active refill is running");
      workerPort.setHoldSpecReply(false);
      const committed = await commitPromise;
      assert.equal(committed.transport.mode, "journal", "committed refill preserved warm journal mirror (mirror was NOT nulled!)");
      assert.equal(committed.ids.length, 1);
    } finally {
      client.close();
    }
  });

  // ---------------------------------------------------------------------------
  // 3. End-to-end promotion + back-to-back drags + ThresholdController feedback
  // ---------------------------------------------------------------------------
  await test("e2e: drag pause -> promotion, back-to-back drags, pending await, miss/late, power & overlay gates", async () => {
    const h = makeTestHarness("E2EPromote");
    const {project, doc, defs, sigVia, pour, canvas, fakeDoc, host} = h;

    try {
      // Warm up mirror via one real edit & committed live refill.
      host.edit(() => { sigVia.x = 12; });
      await until(() => !PP.live.busy && h.workerPort !== null, "initial warm refill settles");
      const refillsBefore = h.workerPort.sentToWorker.filter(m => m.type === "refill").length;
      const resetsBefore = h.workerPort.sentToWorker.filter(m => m.type === "reset").length;
      assert.equal(refillsBefore, 1, "warm-up performed 1 committed refill");
      assert.equal(resetsBefore, 1, "warm-up performed 1 initial snapshot reset");
      assert.ok(!covered(doc, pour.id, 12, 15), "warmed copper clears (12,15)");
      assert.ok(covered(doc, pour.id, 24, 15), "warmed copper fills (24,15)");

      // --- Before a refill has loaded the engine a pause solves nothing ahead and loads nothing ---
      host.setDrag({kind: "move", before: {pos: 1}, items: [sigVia], lastDelta: [12, 0]}, [sigVia.id]);
      sigVia.x = 24;
      globalThis.WaffleLazy = {engine: () => () => { throw Error("a drag loaded the engine"); }};
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 1, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 140, clientY: 100, pointerId: 1, pointerType: "mouse"});
      h.advance(200);
      delete globalThis.WaffleLazy;
      assert.equal(PP.live.speculativeStats().started, 0);
      sigVia.x = 12;
      fakeDoc.emit("pointercancel", {pointerId: 1});
      host.setDrag(null, []);
      h.tick(50);

      // --- Drag #1: pause -> resolved speculation -> matching drop promotes & syncs mirror via acceptSpeculate ---
      host.setDrag({kind: "move", before: {pos: 1}, items: [sigVia], lastDelta: [12, 0]}, [sigVia.id]);
      sigVia.x = 24;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 1, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 140, clientY: 100, pointerId: 1, pointerType: "mouse"});
      h.advance(200);

      await until(
        () => h.workerPort.sentFromWorker.some(m => m.type === "result" && m.speculative === true),
        "speculative pour refill completes during drag pause"
      );
      await wait(10);
      assert.equal(PP.live.speculativeStats().started, 1);

      // Release pointer at EXACT speculated position (24,15), commit ("change"), then emit "move-end" (exact editor.js order!).
      h.tick(50);
      fakeDoc.emit("pointerup", {target: canvas, clientX: 140, clientY: 100, pointerId: 1, pointerType: "mouse"});
      host.setDrag(null, []);
      host.edit(() => { sigVia.x = 24; });
      host.emit("move-end");

      await until(() => !PP.live.busy, "post-drop live refill settles");

      const refillsAfter1 = h.workerPort.sentToWorker.filter(m => m.type === "refill").length;
      assert.equal(refillsAfter1, refillsBefore, "PROMOTION #1: zero committed worker refill was sent after normal drop");
      assert.equal(h.workerPort.sentToWorker.filter(m => m.type === "acceptSpeculate").length, 1, "PROMOTION #1 sent acceptSpeculate to sync worker mirror");
      assert.ok(covered(doc, pour.id, 12, 15), "promoted copper fills old via location (12,15)");
      assert.ok(!covered(doc, pour.id, 24, 15), "promoted copper clears new via location (24,15)");
      assert.deepEqual(PP.stale(doc, defs, {project}), [], "promoted copper matches committed board with 0 stale pours");

      const stats = PP.live.speculativeStats();
      assert.equal(stats.hits, 1);
      assert.equal(stats.promotions, 1);
      assert.equal(stats.active, false);
      assert.equal(stats.hasBoardRef, false, "zero retained board refs after promotion");

      const timingDesc = Adaptive.describe().timing.join("\n");
      assert.ok(timingDesc.includes("pour-refill"), "ThresholdController recorded pour-refill hit");
      assert.ok(timingDesc.includes("100% hit"), "ThresholdController shows 100% hit rate");

      // --- Drag #2 back-to-back right after Drag #1 promotion: speculates AND promotes on warm mirror with ZERO snapshot resend! ---
      const specRepliesBeforeDrag2 = h.workerPort.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length;
      host.setDrag({kind: "move", before: {pos: 2}, items: [sigVia], lastDelta: [-8, 0]}, [sigVia.id]);
      sigVia.x = 16;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 140, clientY: 100, pointerId: 2, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 110, clientY: 100, pointerId: 2, pointerType: "mouse"});
      h.advance(200);
      await until(
        () => h.workerPort.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length > specRepliesBeforeDrag2,
        "Drag #2 speculates immediately on warm mirror right after Drag #1 promotion"
      );
      await wait(10);
      // Commit Drag #2 -> PROMOTES on warm mirror with ZERO committed refill and ZERO full-snapshot resend!
      fakeDoc.emit("pointerup", {target: canvas, clientX: 110, clientY: 100, pointerId: 2, pointerType: "mouse"});
      host.setDrag(null, []);
      host.edit(() => { sigVia.x = 16; });
      host.emit("move-end");
      await until(() => !PP.live.busy, "Drag #2 promoted refill settles");
      assert.equal(h.workerPort.sentToWorker.filter(m => m.type === "refill").length, refillsBefore, "Drag #2 PROMOTED with ZERO committed refill!");
      assert.equal(h.workerPort.sentToWorker.filter(m => m.type === "reset").length, resetsBefore, "Drag #2 PROMOTED with ZERO full-snapshot resend!");
      assert.equal(h.workerPort.sentToWorker.filter(m => m.type === "acceptSpeculate").length, 2, "Drag #2 sent acceptSpeculate to keep mirror warm");
      assert.equal(PP.live.speculativeStats().promotions, 2);
      assert.ok(!covered(doc, pour.id, 16, 15), "Drag #2 promoted copper cleared (16,15)");
      assert.ok(covered(doc, pour.id, 24, 15), "Drag #2 promoted copper filled old Drag #1 spot (24,15)");
      assert.deepEqual(PP.stale(doc, defs, {project}), [], "Drag #2 promoted copper has 0 stale pours");

      // --- Drag #2b: r.ids.length === 0 promotion (drag outside pour) still calls acceptSpeculate so mirror stays warm! ---
      const farVia = {id: "v-far", kind: "via", x: 0.2, y: 0.2, net: "SIG", diameter: 0.3, drill: 0.15, layer: "Multi"};
      host.edit(() => { doc.items.push(farVia); });
      await until(() => !PP.live.busy, "adding farVia settles in journal mode");
      assert.equal(h.workerPort.sentToWorker.filter(m => m.type === "reset").length, resetsBefore, "journal edit after promoted drags needed ZERO snapshot reset!");
      const specRepliesBeforeNoop = h.workerPort.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length;
      const refillsBeforeNoop = h.workerPort.sentToWorker.filter(m => m.type === "refill").length;
      const acceptsBeforeNoop = h.workerPort.sentToWorker.filter(m => m.type === "acceptSpeculate").length;
      host.setDrag({kind: "move", before: {pos: 20}, items: [farVia], lastDelta: [0.1, 0]}, [farVia.id]);
      farVia.x = 0.3;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 50, clientY: 50, pointerId: 20, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 60, clientY: 50, pointerId: 20, pointerType: "mouse"});
      h.advance(200);
      await until(
        () => h.workerPort.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length > specRepliesBeforeNoop,
        "zero-stale-pour speculative solve finished"
      );
      await wait(10);
      fakeDoc.emit("pointerup", {target: canvas, clientX: 60, clientY: 50, pointerId: 20, pointerType: "mouse"});
      host.setDrag(null, []);
      host.edit(() => { farVia.x = 0.3; });
      host.emit("move-end");
      await until(() => !PP.live.busy, "zero-stale-pour promotion settled");
      assert.equal(h.workerPort.sentToWorker.filter(m => m.type === "refill").length, refillsBeforeNoop, "r.ids.length === 0 promoted without committed refill");
      assert.equal(h.workerPort.sentToWorker.filter(m => m.type === "acceptSpeculate").length, acceptsBeforeNoop + 1, "r.ids.length === 0 promotion STILL sent acceptSpeculate to keep mirror synced");

      // --- Case B: Pending speculation at pointerup right after zero-stale promotion -> awaited & promoted ---
      const specCountBeforeB = h.workerPort.sentToWorker.filter(m => m.type === "speculateRefill").length;
      h.workerPort.setHoldSpecReply(true);
      host.setDrag({kind: "move", before: {pos: 3}, items: [sigVia], lastDelta: [10, 0]}, [sigVia.id]);
      sigVia.x = 26;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 3, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 150, clientY: 100, pointerId: 3, pointerType: "mouse"});
      h.advance(200);

      await until(
        () => h.workerPort.sentToWorker.filter(m => m.type === "speculateRefill").length === specCountBeforeB + 1,
        "pending speculative refill posted while held on warm mirror"
      );
      const refillsBeforePending = h.workerPort.sentToWorker.filter(m => m.type === "refill").length;

      // Release pointer & commit BEFORE speculative reply arrives!
      h.tick(10);
      fakeDoc.emit("pointerup", {target: canvas, clientX: 150, clientY: 100, pointerId: 3, pointerType: "mouse"});
      host.setDrag(null, []);
      host.edit(() => { sigVia.x = 26; });
      host.emit("move-end");

      // Now release held speculative reply -> run() awaits handle.promise and promotes it!
      await wait(5);
      h.workerPort.releaseHeldSpec();
      await until(() => !PP.live.busy, "pending-speculation promotion settles");

      assert.equal(
        h.workerPort.sentToWorker.filter(m => m.type === "refill").length,
        refillsBeforePending,
        "early circuit breaker awaited pending speculation and promoted without a second worker refill"
      );
      assert.equal(h.workerPort.sentToWorker.filter(m => m.type === "reset").length, resetsBefore, "still ZERO snapshot resends across consecutive promotions");
      assert.ok(!covered(doc, pour.id, 26, 15), "pending-promoted copper clears (26,15)");
      assert.equal(PP.live.speculativeStats().promotions, 4);

      // --- Case C: Moving after pause cancels speculation & records miss (mirror already warm!) ---
      const specCountBeforeC = h.workerPort.sentToWorker.filter(m => m.type === "speculateRefill").length;
      h.workerPort.setHoldSpecReply(true);
      host.setDrag({kind: "move", before: {pos: 4}, items: [sigVia], lastDelta: [-4, 0]}, [sigVia.id]);
      sigVia.x = 22;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 4, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 120, clientY: 100, pointerId: 4, pointerType: "mouse"});
      h.advance(200);
      await until(
        () => h.workerPort.sentToWorker.filter(m => m.type === "speculateRefill").length === specCountBeforeC + 1,
        "speculative refill posted before move cancel"
      );
      const missesBefore = PP.live.speculativeStats().misses;
      h.tick(20);
      sigVia.x = 28;
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 180, clientY: 100, pointerId: 4, pointerType: "mouse"});
      h.workerPort.releaseHeldSpec();
      assert.equal(PP.live.speculativeStats().misses, missesBefore + 1, "moving after pause recorded a miss");
      assert.equal(PP.live.speculativeStats().active, false);
      assert.equal(PP.live.speculativeStats().hasBoardRef, false);

      sigVia.x = 26;
      fakeDoc.emit("pointercancel", {pointerId: 4});
      host.setDrag(null, []);

      // --- Case D: Releasing BEFORE pause threshold records "late" (only when eligible; never for reroute, zero-delta, or >64 items) ---
      const lateBefore = PP.live.speculativeStats().late;
      host.setDrag({kind: "move", before: {pos: 5}, items: [sigVia], lastDelta: [2, 0]}, [sigVia.id]);
      sigVia.x = 28;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 5, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 130, clientY: 100, pointerId: 5, pointerType: "mouse"});
      h.tick(15);
      const board = globalThis.WaffleBoardEdit, plans = [];
      globalThis.WaffleBoardEdit = {...board, afterDrop: (...args) => { plans.push(args); return board.afterDrop(...args); }};
      fakeDoc.emit("pointerup", {target: canvas, clientX: 130, clientY: 100, pointerId: 5, pointerType: "mouse"});
      globalThis.WaffleBoardEdit = board;
      assert.equal(plans.length, 0, "what follows a drop nobody paused before is not worked out only to be counted");
      host.setDrag(null, []);
      sigVia.x = 26;
      assert.equal(PP.live.speculativeStats().late, lateBefore + 1, "releasing before pause threshold recorded late");

      // Reroute drag releasing early must NOT record "late".
      host.setDrag({kind: "move", before: {pos: 6}, items: [sigVia], lastDelta: [2, 0], reroute: {}}, [sigVia.id]);
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 6, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 130, clientY: 100, pointerId: 6, pointerType: "mouse"});
      h.tick(15);
      fakeDoc.emit("pointerup", {target: canvas, clientX: 130, clientY: 100, pointerId: 6, pointerType: "mouse"});
      host.setDrag(null, []);
      assert.equal(PP.live.speculativeStats().late, lateBefore + 1, "reroute drag did NOT record late");

      // Quick zero-delta drag releasing early must NOT record "late".
      host.setDrag({kind: "move", before: {pos: 61}, items: [sigVia], lastDelta: [0, 0]}, [sigVia.id]);
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 61, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 130, clientY: 100, pointerId: 61, pointerType: "mouse"});
      h.tick(15);
      fakeDoc.emit("pointerup", {target: canvas, clientX: 130, clientY: 100, pointerId: 61, pointerType: "mouse"});
      host.setDrag(null, []);
      assert.equal(PP.live.speculativeStats().late, lateBefore + 1, "zero-delta drag did NOT record late");

      // Quick >64-item drag releasing early must NOT record "late".
      const bigItems = Array.from({length: 65}, (_, i) => ({id: "big-" + i, kind: "via", x: 2 + (i % 10), y: 2 + Math.floor(i / 10), net: "SIG", diameter: 0.4, drill: 0.2, layer: "Multi"}));
      host.setDrag({kind: "move", before: {pos: 62}, items: bigItems, lastDelta: [1, 0]}, bigItems.map(x => x.id));
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 62, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 130, clientY: 100, pointerId: 62, pointerType: "mouse"});
      h.tick(15);
      fakeDoc.emit("pointerup", {target: canvas, clientX: 130, clientY: 100, pointerId: 62, pointerType: "mouse"});
      host.setDrag(null, []);
      assert.equal(PP.live.speculativeStats().late, lateBefore + 1, "quick >64-item drag did NOT record late");

      // --- Case F: WafflePower.idle() === true skips speculation (both sensors timer gate & onDragPause gate) ---
      h.setPowerIdle(true);
      const specCountBeforeIdle = h.workerPort.sentToWorker.filter(m => m.type === "speculateRefill").length;
      const skippedPowerBefore = PP.live.speculativeStats().skippedPower;
      host.setDrag({kind: "move", before: {pos: 7}, items: [sigVia], lastDelta: [-5, 0]}, [sigVia.id]);
      sigVia.x = 21;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 7, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 140, clientY: 100, pointerId: 7, pointerType: "mouse"});
      assert.equal(Sensors.activeTimerCount(), 0, "Sensors arms 0 pause timers when already power-idle");
      h.advance(200);
      await wait(10);
      assert.equal(
        h.workerPort.sentToWorker.filter(m => m.type === "speculateRefill").length,
        specCountBeforeIdle,
        "WafflePower.idle() === true before pointermove skips speculation"
      );
      fakeDoc.emit("pointercancel", {pointerId: 7});
      host.setDrag(null, []);
      h.setPowerIdle(false);
      // Now enter power-idle AFTER pointermove armed the pause timer: onDragPause gate catches it too.
      host.setDrag({kind: "move", before: {pos: 71}, items: [sigVia], lastDelta: [-5, 0]}, [sigVia.id]);
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 71, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 140, clientY: 100, pointerId: 71, pointerType: "mouse"});
      h.setPowerIdle(true);
      h.advance(200);
      await wait(10);
      assert.equal(
        h.workerPort.sentToWorker.filter(m => m.type === "speculateRefill").length,
        specCountBeforeIdle,
        "WafflePower.idle() === true at pause fire skips speculation"
      );
      assert.equal(PP.live.speculativeStats().skippedPower, skippedPowerBefore + 1);
      fakeDoc.emit("pointercancel", {pointerId: 71});
      host.setDrag(null, []);
      sigVia.x = 26;
      h.setPowerIdle(false);

      // --- Case G: Overlay > 64 items skips speculation ---
      host.setDrag({kind: "move", before: {pos: 8}, items: bigItems, lastDelta: [1, 0]}, bigItems.map(x => x.id));
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 8, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 140, clientY: 100, pointerId: 8, pointerType: "mouse"});
      h.advance(200);
      await wait(10);
      assert.equal(
        h.workerPort.sentToWorker.filter(m => m.type === "speculateRefill").length,
        specCountBeforeIdle,
        "overlay exceeding 64 items skips speculation"
      );
      fakeDoc.emit("pointercancel", {pointerId: 8});
      host.setDrag(null, []);

      // --- Case H: live.reset() clears all state, unsubscribes, zero active timers ---
      PP.live.reset();
      const afterReset = PP.live.speculativeStats();
      assert.equal(afterReset.active, false);
      assert.equal(afterReset.hasBoardRef, false);
      assert.equal(afterReset.started, 0);
      assert.equal(Sensors.activeTimerCount(), 0, "Sensors has 0 active timers after live.reset()");
      Adaptive.flush();
      assert.equal(Adaptive.activeTimerCount(), 0, "Adaptive has 0 active timers after flush()");
    } finally {
      h.cleanup();
    }
  });

  // The refill promoted from a drag brings back the inputs the pour's basis names, and other copper than the basis has.
  await test("e2e: an object dragged back over an import's own fill gets one promoted refill, with its own basis", async () => {
    const h = makeTestHarness("DragBack"), {project, doc, defs, sigVia, pour, canvas, fakeDoc, host} = h;
    try {
      doc.pcbDrawing.pours = [globalThis.WafflePCBPours.region([rect(2, 2, 30, 28)], "Top", "GND", {polygon: pour.id, source: "altium"})];
      const first = pour.copperBasis = PP.copperBases(doc, doc.pcbDrawing.pourSignatures, [pour.id]).get(pour.id);
      J.record(project);
      host.edit(() => { sigVia.x = 24; });
      await until(() => !PP.live.busy && h.workerPort !== null, "the refill away from its place settles");
      assert.equal(pour.copperBasis, first);
      const sent = type => h.workerPort.sentToWorker.filter(m => m.type === type).length, refills = sent("refill");
      host.setDrag({kind: "move", before: {pos: 1}, items: [sigVia], lastDelta: [-14, 0]}, [sigVia.id]);
      sigVia.x = 10;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 140, clientY: 100, pointerId: 1, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 100, clientY: 100, pointerId: 1, pointerType: "mouse"});
      h.advance(200);
      await until(() => h.workerPort.sentFromWorker.some(m => m.type === "result" && m.speculative === true), "the drag's refill is solved ahead");
      await wait(10);
      fakeDoc.emit("pointerup", {target: canvas, clientX: 100, clientY: 100, pointerId: 1, pointerType: "mouse"});
      host.setDrag(null, []);
      host.edit(() => { sigVia.x = 10; });
      host.emit("move-end");
      await until(() => !PP.live.busy, "the promoted refill settles");
      assert.deepEqual([sent("acceptSpeculate"), sent("refill")], [1, refills]);
      assert.equal(pour.copperBasis.inputs, first.inputs);
      assert.notEqual(pour.copperBasis.contours, first.contours);
      assert.deepEqual(PP.stale(doc, defs, {project}), []);
      const copper = doc.pcbDrawing.pours;
      host.edit(() => { doc.items.push({id: "t-bottom", kind: "track", layer: "Bottom", net: "SIG", width: 0.2, points: [[3, 5], [9, 5]]}); });
      await until(() => !PP.live.busy, "an edit no pour reads settles");
      assert.equal(sent("refill"), refills + 1);
      assert.ok(doc.pcbDrawing.pours === copper, "the worker's board has the new basis too");
    } finally { h.cleanup(); }
  });

  // ---------------------------------------------------------------------------
  // 4. Strict promotion certification (net / diameter / rule / outline / library / sub-0.00004mm delta)
  // ---------------------------------------------------------------------------
  await test("e2e: promotion rejected on net, diameter, rule, outline, library changes & sub-0.00004mm delta", async () => {
    const h = makeTestHarness("StrictCert");
    const {project, doc, defs, sigVia, pour, canvas, fakeDoc, host} = h;

    try {
      host.edit(() => { sigVia.x = 12; });
      await until(() => !PP.live.busy && h.workerPort !== null, "initial warm refill settles");

      const cases = [
        {name: "net change at same (x,y)", targetX: 20, mutate: () => { sigVia.x = 20; sigVia.net = "SIG2"; }},
        {name: "diameter change at same (x,y)", targetX: 22, mutate: () => { sigVia.x = 22; sigVia.diameter = 1.6; }},
        {name: "rule change at same (x,y)", targetX: 24, mutate: () => { sigVia.x = 24; doc.rules = {...RULES, defaults: {...RULES.defaults, clearance: 0.45}}; }},
        {name: "outline change at same (x,y)", targetX: 26, mutate: () => { sigVia.x = 26; doc.outline = rect(0, 0, 42, 30); }},
        {name: "library change at same (x,y)", targetX: 28, mutate: () => { sigVia.x = 28; project.library[0].value = "MODIFIED"; }},
        {name: "sub-0.00004mm coordinate delta", targetX: 30, mutate: () => { sigVia.x = 30.00004; }}
      ];

      let pid = 10;
      for (const c of cases) {
        pid++;
        const specRepliesBefore = h.workerPort.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length;
        const promosBefore = PP.live.speculativeStats().promotions;
        const refillsBefore = h.workerPort.sentToWorker.filter(m => m.type === "refill").length;
        const prevX = sigVia.x;

        host.setDrag({kind: "move", before: {pos: pid}, items: [sigVia], lastDelta: [c.targetX - prevX, 0]}, [sigVia.id]);
        sigVia.x = c.targetX;
        fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: pid, pointerType: "mouse"});
        h.tick(20);
        fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 140, clientY: 100, pointerId: pid, pointerType: "mouse"});
        h.advance(200);
        await until(
          () => h.workerPort.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length > specRepliesBefore,
          "speculative solve completed for " + c.name
        );
        await wait(10);

        // Restore pre-drag state, then apply drop mutation (simulating commit with extra/different change).
        fakeDoc.emit("pointerup", {target: canvas, clientX: 140, clientY: 100, pointerId: pid, pointerType: "mouse"});
        host.setDrag(null, []);
        sigVia.x = prevX;
        host.edit(c.mutate);
        host.emit("move-end");
        await until(() => !PP.live.busy, "fallback refill settled for " + c.name);

        assert.equal(PP.live.speculativeStats().promotions, promosBefore, "REJECTED promotion on " + c.name);
        assert.equal(
          h.workerPort.sentToWorker.filter(m => m.type === "refill").length,
          refillsBefore + 1,
          "ran full committed fallback refill on " + c.name
        );
        assert.deepEqual(PP.stale(doc, defs, {project}), [], "board copper exact with 0 stale pours after " + c.name);
      }
    } finally {
      h.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Edit #2 arriving while run() awaits pending speculative handle
  // ---------------------------------------------------------------------------
  await test("e2e: Edit #2 during pending await immediately cancels speculation and completes Edit #2", async () => {
    const h = makeTestHarness("Edit2Interrupt");
    const {project, doc, defs, sigVia, pour, canvas, fakeDoc, host} = h;

    try {
      host.edit(() => { sigVia.x = 12; });
      await until(() => !PP.live.busy && h.workerPort !== null, "warm refill settles");

      h.workerPort.setHoldSpecReply(true);
      host.setDrag({kind: "move", before: {pos: 1}, items: [sigVia], lastDelta: [12, 0]}, [sigVia.id]);
      sigVia.x = 24;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 20, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 140, clientY: 100, pointerId: 20, pointerType: "mouse"});
      h.advance(200);

      await until(() => h.workerPort.sentToWorker.some(m => m.type === "speculateRefill"), "pending speculation posted");
      const specReqId = h.workerPort.sentToWorker.find(m => m.type === "speculateRefill").id;

      // Drop & commit Edit #1 while speculative reply is STILL held -> run() awaits matched.handle.promise!
      fakeDoc.emit("pointerup", {target: canvas, clientX: 140, clientY: 100, pointerId: 20, pointerType: "mouse"});
      host.setDrag(null, []);
      host.edit(() => { sigVia.x = 24; });
      host.emit("move-end");

      // Wait until run() has started and is awaiting the pending speculative handle!
      await until(() => PP.live.running !== null, "Edit #1 run() is awaiting pending speculative handle");
      assert.equal(PP.live.speculativeStats().promotions, 0, "Edit #1 has not promoted yet");

      // Now issue Edit #2 WHILE speculative reply is STILL held (never released)!
      host.edit(() => { sigVia.x = 30; });

      await until(
        () => h.workerPort.sentToWorker.some(m => m.type === "cancel" && m.id === specReqId),
        "Edit #2 immediately cancelled pending speculative handle"
      );

      // Edit #2 must complete cleanly WITHOUT ever releasing held speculative reply!
      await until(() => !PP.live.busy, "Edit #2 completed without deadlocking on held speculation");
      assert.equal(PP.live.speculativeStats().promotions, 0, "Edit #1 did not promote stale copper");
      assert.ok(!covered(doc, pour.id, 30, 15), "Edit #2 copper clears (30,15)");
      assert.ok(covered(doc, pour.id, 24, 15), "Edit #2 copper fills old Edit #1 spot (24,15)");
      assert.deepEqual(PP.stale(doc, defs, {project}), [], "0 stale pours after Edit #2");
    } finally {
      h.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // 6. Worker error during onDragPause: zero unhandled rejections & clears specState
  // ---------------------------------------------------------------------------
  await test("e2e: worker error during onDragPause produces zero unhandled rejections and clears specState", async () => {
    const h = makeTestHarness("WorkerPauseError");
    const {sigVia, canvas, fakeDoc, host} = h;
    const origSteps = PP._internal.liveWorkerSteps;
    const unhandled = [];
    const onUnhandled = err => unhandled.push(err);
    if (typeof process !== "undefined" && typeof process.on === "function") {
      process.on("unhandledRejection", onUnhandled);
    }

    try {
      host.edit(() => { sigVia.x = 12; });
      await until(() => !PP.live.busy && h.workerPort !== null, "warm refill settles");

      // Inject one-shot worker error on speculative refill.
      let threw = false;
      PP._internal.liveWorkerSteps = function* (...args) {
        if (!threw) { threw = true; throw new Error("pause-time speculative worker error"); }
        return yield* origSteps.apply(this, args);
      };

      host.setDrag({kind: "move", before: {pos: 1}, items: [sigVia], lastDelta: [10, 0]}, [sigVia.id]);
      sigVia.x = 22;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 30, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 140, clientY: 100, pointerId: 30, pointerType: "mouse"});
      h.advance(200);

      await until(
        () => h.workerPort.sentFromWorker.some(m => m.type === "result" && m.speculative === true && m.error),
        "worker posted speculative error result"
      );
      await wait(25);

      assert.equal(unhandled.length, 0, "ZERO unhandled promise rejections on worker error during onDragPause");
      assert.equal(PP.live.speculativeStats().active, false, "specState cleared after worker error");
      assert.equal(PP.live.speculativeStats().hasBoardRef, false, "zero retained board ref after worker error");
    } finally {
      PP._internal.liveWorkerSteps = origSteps;
      if (typeof process !== "undefined" && typeof process.off === "function") {
        process.off("unhandledRejection", onUnhandled);
      }
      h.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // 7. Zero-delta drop ("move-end" without "change") vs normal drop ("change" then "move-end")
  // ---------------------------------------------------------------------------
  await test("e2e: zero-delta drop clears specState & cancels worker while normal drop still promotes", async () => {
    const h = makeTestHarness("ZeroDeltaDrop");
    const {project, doc, defs, sigVia, pour, canvas, fakeDoc, host} = h;

    try {
      host.edit(() => { sigVia.x = 12; });
      await until(() => !PP.live.busy && h.workerPort !== null, "warm refill settles");

      // Part A: Zero-delta drop (pointerup + move-end WITHOUT "change").
      h.workerPort.setHoldSpecReply(true);
      host.setDrag({kind: "move", before: {pos: 1}, items: [sigVia], lastDelta: [10, 0]}, [sigVia.id]);
      sigVia.x = 22;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 40, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 140, clientY: 100, pointerId: 40, pointerType: "mouse"});
      h.advance(200);

      await until(() => h.workerPort.sentToWorker.some(m => m.type === "speculateRefill"), "zero-delta speculateRefill posted");
      const zeroReqId = h.workerPort.sentToWorker.find(m => m.type === "speculateRefill").id;
      assert.equal(PP.live.speculativeStats().active, true, "specState active before zero-delta drop");

      // Simulate editor.js finalizeDrag when UNDO.unchanged is true: NO "change" emitted, only "move-end"!
      const missesBeforeZero = PP.live.speculativeStats().misses;
      fakeDoc.emit("pointerup", {target: canvas, clientX: 140, clientY: 100, pointerId: 40, pointerType: "mouse"});
      sigVia.x = 12;
      host.setDrag(null, []);
      host.emit("move-end");

      assert.equal(PP.live.speculativeStats().active, false, "zero-delta move-end cleared specState");
      assert.equal(PP.live.speculativeStats().hasBoardRef, false, "zero-delta move-end dropped board ref");
      assert.equal(PP.live.speculativeStats().misses, missesBeforeZero + 1, "zero-delta move-end on PENDING speculation recorded miss");
      assert.ok(
        h.workerPort.sentToWorker.some(m => m.type === "cancel" && m.id === zeroReqId),
        "zero-delta move-end cancelled worker speculation"
      );
      h.workerPort.releaseHeldSpec();
      await wait(10);

      // Part A2: Escape cancel on a PENDING speculation (firing move-end BEFORE sensors' keydown Escape) records exactly 1 miss!
      const specCountBeforeEsc = h.workerPort.sentToWorker.filter(m => m.type === "speculateRefill").length;
      h.workerPort.setHoldSpecReply(true);
      host.setDrag({kind: "move", before: {pos: 101}, items: [sigVia], lastDelta: [8, 0]}, [sigVia.id]);
      sigVia.x = 20;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 401, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 130, clientY: 100, pointerId: 401, pointerType: "mouse"});
      h.advance(200);
      await until(() => h.workerPort.sentToWorker.filter(m => m.type === "speculateRefill").length === specCountBeforeEsc + 1, "escape speculateRefill posted");
      const missesBeforeEsc = PP.live.speculativeStats().misses;
      sigVia.x = 12;
      host.setDrag(null, []);
      host.emit("move-end");
      fakeDoc.emit("keydown", {key: "Escape"});
      assert.equal(PP.live.speculativeStats().misses, missesBeforeEsc + 1, "Escape / move-end on pending speculation recorded exactly 1 miss");
      assert.equal(PP.live.speculativeStats().active, false);
      h.workerPort.releaseHeldSpec();
      await wait(10);

      // Part B: Normal drop ("change" then "move-end") STILL promotes!
      const refillsBefore = h.workerPort.sentToWorker.filter(m => m.type === "refill").length;
      const specRepliesBefore = h.workerPort.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length;
      host.setDrag({kind: "move", before: {pos: 2}, items: [sigVia], lastDelta: [14, 0]}, [sigVia.id]);
      sigVia.x = 26;
      fakeDoc.emit("pointerdown", {button: 0, target: canvas, clientX: 100, clientY: 100, pointerId: 41, pointerType: "mouse"});
      h.tick(20);
      fakeDoc.emit("pointermove", {buttons: 1, target: canvas, clientX: 150, clientY: 100, pointerId: 41, pointerType: "mouse"});
      h.advance(200);
      await until(
        () => h.workerPort.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length > specRepliesBefore,
        "normal drop speculative solve resolved"
      );
      await wait(10);

      fakeDoc.emit("pointerup", {target: canvas, clientX: 150, clientY: 100, pointerId: 41, pointerType: "mouse"});
      host.setDrag(null, []);
      host.edit(() => { sigVia.x = 26; });
      host.emit("move-end");
      await until(() => !PP.live.busy, "normal drop promotion settles");

      assert.equal(h.workerPort.sentToWorker.filter(m => m.type === "refill").length, refillsBefore, "normal drop promoted despite synchronous move-end after change");
      assert.equal(PP.live.speculativeStats().promotions, 1);
      assert.ok(!covered(doc, pour.id, 26, 15), "normal drop promoted copper clears (26,15)");
      assert.deepEqual(PP.stale(doc, defs, {project}), [], "0 stale pours after normal drop promotion");
    } finally {
      h.cleanup();
    }
  });

  // ---------------------------------------------------------------------------
  // 8. Lazy waffle-adaptive-sensors-ready binding & cleanup
  // ---------------------------------------------------------------------------
  await test("lazy binding: subscribes on waffle-adaptive-sensors-ready with {once:true} and cleans up on reset", async () => {
    PP.live.reset();
    const savedSensors = globalThis.WaffleAdaptiveSensors;
    const savedAdd = globalThis.addEventListener;
    const savedRemove = globalThis.removeEventListener;
    const winListeners = new Map();
    let lastOpts = null;
    let subscribed = 0, unsubscribed = 0;

    globalThis.WaffleAdaptiveSensors = undefined;
    globalThis.addEventListener = (type, fn, opts) => {
      if (!winListeners.has(type)) winListeners.set(type, new Map());
      winListeners.get(type).set(fn, opts);
      lastOpts = opts;
    };
    globalThis.removeEventListener = (type, fn) => winListeners.get(type)?.delete(fn);

    try {
      const {project, doc, defs} = makeBoard("LazyReady");
      const {canvas} = makeFakeEnv();
      const host = makeHost(project, doc, defs, canvas);
      WaffleFollowHost.attach(host); PP.live.attach(host);
      assert.equal(winListeners.get("waffle-adaptive-sensors-ready")?.size || 0, 1, "registered lazy waffle-adaptive-sensors-ready listener");
      assert.equal(lastOpts?.once, true, "registered with {once: true}");

      // Reset before event fires must remove the listener cleanly.
      PP.live.reset();
      assert.equal(winListeners.get("waffle-adaptive-sensors-ready")?.size || 0, 0, "live.reset() removed unfired waffle-adaptive-sensors-ready listener");

      // Re-attach and fire waffle-adaptive-sensors-ready.
      WaffleFollowHost.attach(host); PP.live.attach(host);
      assert.equal(winListeners.get("waffle-adaptive-sensors-ready")?.size || 0, 1);
      globalThis.WaffleAdaptiveSensors = {
        onDragPause(fn, opts) {
          assert.equal(opts?.consumer, "pour-refill");
          subscribed++;
          return () => { unsubscribed++; };
        }
      };
      for (const [fn, opts] of [...(winListeners.get("waffle-adaptive-sensors-ready") || [])]) {
        if (opts?.once) winListeners.get("waffle-adaptive-sensors-ready").delete(fn);
        fn();
      }
      assert.equal(subscribed, 1, "bound to onDragPause when waffle-adaptive-sensors-ready fired");
      assert.equal(winListeners.get("waffle-adaptive-sensors-ready")?.size || 0, 0, "removed waffle-adaptive-sensors-ready listener after binding");

      PP.live.reset();
      assert.equal(unsubscribed, 1, "live.reset() cleaned up onDragPause subscription");
    } finally {
      PP.live.reset();
      globalThis.WaffleAdaptiveSensors = savedSensors;
      globalThis.addEventListener = savedAdd;
      globalThis.removeEventListener = savedRemove;
    }
  });

  // ---------------------------------------------------------------------------
  // 9. What follows a drop is predicted with it
  // ---------------------------------------------------------------------------
  // The example board with a pour over it, its teardrops and an attached dimension, dragged as the editor does it:
  // the objects move under an undo mark, and the drop settles them.
  function makeRoutedBoard() {
    const project = globalThis.WaffleParts.example(), doc = project.documents.find(d => d.kind === "pcb");
    const defs = new Map(project.library.map(d => [d.id, d])), T = globalThis.WaffleTeardrops;
    T.apply(doc, T.plan(doc, defs, {}));
    const find = (kind, net, layer) => doc.items.find(i => i.kind === kind && i.net === net && (!layer || i.layer === layer));
    const pour = PP.make(rect(1, 1, 35, 21), {id: "p-gnd", net: "GND", layer: "Top", pourIndex: 0});
    const cutout = {id: "cut", kind: "region", layer: "Top", cutout: true, points: rect(25, 14, 28, 17)};
    doc.items.push(pour, cutout, {id: "loose", kind: "via", x: 30, y: 4, net: "", layer: "Multi", diameter: 0.8, drill: 0.4});
    PP.apply(doc, defs, {project});
    return {project, doc, defs, pour, cutout, find, part: ref => doc.items.find(i => i.ref === ref),
      dimension(refs, more) {
        const item = globalThis.WafflePCBDraw.dimensionItem("aligned", [[0, 0], [9, 4]], {offset: 2, refs});
        doc.items.push(Object.assign(item, {id: "dim"}, more));
        globalThis.WaffleBoardEdit.followDimensions(project, [{doc}]);
      }};
  }
  const B = globalThis.WaffleBoardEdit, text = JSON.stringify, rows = list => [...list].sort((a, b) => a.id < b.id ? -1 : 1);
  // One drag: `hold` says what is in the hand, `by` how far it goes, `between` what else happens before the drop.
  // Returns the harness's counters, what was predicted ({overlay, removed}) and what the drop changed.
  async function dragOnce(prepare, {by = [0.3, 0.2], between, dropAt = by, cancel = false} = {}) {
    const board = makeRoutedBoard(), held = prepare(board), h = makeTestHarness("Follow", board), {project, doc, defs, host} = h;
    const drag = {kind: "move", lastDelta: by, ...held}, settled = (touched, designators) => B.settle(doc, project, defs, {touched, designators});
    const place = held.segment ? to => { drag.item.points = held.item.points.map((p, k) => [held.from[k][0] + to[0], held.from[k][1] + to[1]]); held.segment.stretch(to); }
      : (drag.translation = globalThis.WaffleEditSelection.translation(doc, defs, held.items), to => drag.translation.apply(...to));
    try {
      host.edit(() => { doc.items.find(i => i.id === "loose").x += 0.5; });
      await until(() => !PP.live.busy && h.workerPort !== null, "the mirror is warm");
      B.recorded(doc, project, defs);
      const sent = type => h.workerPort.sentToWorker.filter(m => m.type === type), refills = sent("refill").length;
      drag.before = Undo.mark(project);
      place(by);
      const lifted = text(project), seq = J.recordedChanges(doc, null).seq;
      host.setDrag(drag);
      h.fakeDoc.emit("pointerdown", {button: 0, target: h.canvas, clientX: 100, clientY: 100, pointerId: 1, pointerType: "mouse"});
      h.tick(20);
      h.fakeDoc.emit("pointermove", {buttons: 1, target: h.canvas, clientX: 140, clientY: 100, pointerId: 1, pointerType: "mouse"});
      h.advance(200);
      const asked = () => sent("speculateRefill").at(-1);
      for (let k = 0; k < 5 && !asked(); k++) await wait();
      if (asked()) { await until(() => h.workerPort.sentFromWorker.some(m => m.type === "result" && m.speculative), "the prediction is worked out"); await wait(10); }
      assert.equal(text(project), lifted, "planning what follows leaves the project as it was");
      assert.deepEqual([J.unrecorded(), J.recordedChanges(doc, null).seq], [false, seq], "and the undo journal");
      between?.(board, host);
      h.tick(50);
      h.fakeDoc.emit("pointerup", {target: h.canvas, clientX: 140, clientY: 100, pointerId: 1, pointerType: "mouse"});
      host.setDrag(null);
      const from = J.recordedChanges(doc, null).seq;
      let changed = null;
      if (cancel) { place([0, 0]); host.emit("move-end"); assert.deepEqual([...J.recordedChanges(doc, from).ids], []); }
      else host.edit(() => {
        place(dropAt);
        const items = B.inHand(drag) || held.items, made = settled([{doc, items}], B.designatorsOf(drag));
        J.record(project, {doc, items: [...items, ...made.followed]});
        const {ids} = J.recordedChanges(doc, from), now = new Map(doc.items.map(i => [i.id, i]));
        changed = {rows: JSON.parse(text(rows([...ids].filter(id => now.has(id)).map(id => now.get(id))))), removed: [...ids].filter(id => !now.has(id)).sort()};
      });
      if (!cancel) host.emit("move-end");
      await until(() => !PP.live.busy, "the drop settles");
      const got = asked(), {hits, misses, active} = PP.live.speculativeStats();
      // The copper on the board, however it came about, is that of a refill of the whole board.
      const whole = JSON.parse(text({...project, documents: project.documents.map(d => d === doc ? {...d, items: d.items} : d)})), copy = whole.documents.find(d => d.id === doc.id);
      delete copy.pcbDrawing; delete copy.sourcePourSignature;
      PP.apply(copy, new Map(whole.library.map(d => [d.id, d])), {project: whole});
      const copper = d => JSON.parse(text({pours: d.pcbDrawing.pours.map(p => ({...p, rings: PP.rings(p)})), signatures: d.pcbDrawing.pourSignatures}));
      assert.deepEqual(copper(doc), copper(copy), "the copper equals a full refill");
      // The next edit is solved on the worker's own copy of the board: it has to be the same board.
      const ahead = got && {rows: JSON.parse(text(rows(got.overlay.map(e => e.item)))), removed: [...got.removed].sort()}, full = sent("refill").length - refills;
      host.edit(() => { doc.items.find(i => i.id === "loose").x += 0.5; });
      await until(() => !PP.live.busy, "the next edit settles");
      assert.deepEqual(PP.stale(doc, defs, {project}), []);
      return {hits, misses, active, full, ahead, changed, sends: sent("reset").length};
    } finally { h.cleanup(); }
  }
  const hit = async (name, prepare, follows, options) => {
    const r = await dragOnce(prepare, options);
    assert.deepEqual(r.ahead, r.changed, name + ": what was predicted is what the drop changed");
    assert.deepEqual([r.hits, r.misses, r.full], [1, 0, 0], name + ": used, not refilled again");
    assert.equal(r.sends, 1, name + ": the worker's board stays in step");
    follows?.(r.ahead, name + ": what follows is in it");
  };
  const miss = async (name, prepare, options) => {
    const r = await dragOnce(prepare, options);
    assert.deepEqual([r.hits, r.active], [0, false], name + ": not used");
    return r;
  };
  // The via three tracks of VDD end on, and those tracks.
  const via = b => b.find("via", "VDD"), onVia = b => { const v = via(b); return [v, ...b.doc.items.filter(i => i.kind === "track" && [i.points[0], i.points.at(-1)].some(p => p[0] === v.x && p[1] === v.y))]; };
  const plain = b => ({items: [b.doc.items.find(i => i.id === "loose")]});
  const measured = more => b => { b.dimension([{id: "loose"}, {id: b.part("U1").id, local: [1, 0]}], more); return plain(b); };
  const dimension = (p, why) => assert.ok(p.rows.some(i => i.id === "dim"), why), gone = (p, why) => assert.ok(p.removed.length, why);
  const again = (p, why) => assert.ok(p.rows.some(i => i.teardrop), why), beside = (p, why) => assert.ok(p.rows.some(i => i.designator), why);

  await test("e2e: what follows a drop is predicted with it, for each kind of drag", async () => {
    await hit("one via", plain);
    await hit("a via with a dimension", measured(), dimension);
    await hit("a via with a locked dimension", measured({locked: true}), dimension);
    await hit("a via that leaves its tracks", b => ({items: [via(b)]}), gone);
    await hit("a via with its tracks", b => ({items: onVia(b)}), again);
    const fixed = b => { const v = via(b); for (const t of b.doc.items) if (t.teardrop && t.teardropAnchor === v.id) t.locked = true; return {items: [v]}; };
    await hit("a via with locked teardrops, which stay", fixed, p => assert.deepEqual([p.rows.length, p.removed], [1, []]));
    await hit("a part with teardrops", b => ({items: [b.part("R2")]}), again);
    await hit("a part with its tracks", b => ({items: [b.part("C1"), ...b.doc.items.filter(i => i.kind === "track" && i.net === "FILTER")]}), again);
    await hit("a part whose designator follows", b => ({items: [b.part("J2")], designators: true}), beside);
    await hit("several objects", b => ({items: [b.part("C2"), ...onVia(b), b.find("track", "BUF")]}), gone);
    await hit("a union", b => { const v = via(b), part = b.part("R1"); v.unionId = part.unionId = "union:1"; return {items: B.mates(b.doc, v)}; }, gone);
    await hit("a cutout", b => ({items: [b.cutout]}));
    await hit("a polygon", b => ({items: [b.pour]}));
    await hit("a track segment with its follower", b => {
      const [item, wire] = b.doc.items.filter(i => i.kind === "track" && i.net === "GND" && i.layer === "Bottom"), from = item.points.map(p => p.slice()), end = wire.points.map(p => p.slice());
      return {item, from, segment: {followers: [{wire}], stretch: to => { wire.points = [[end[0][0] + to[0], end[0][1] + to[1]], ...end.slice(1)]; }}};
    }, gone);
  });

  await test("e2e: a prediction that is not the board after the drop is thrown away", async () => {
    await miss("another drop point", plain, {dropAt: [0.9, 0.2]});
    await miss("an edit before the drop", plain, {between: ({find}, host) => host.edit(() => { find("track", "VIN").width += 0.1; })});
    await miss("a rule changed before the drop", plain, {between: ({doc}, host) => host.edit(() => { doc.rules = {...RULES, defaults: {...RULES.defaults, clearance: 0.35}}; })});
    await miss("a dimension put on it before the drop", plain, {between: (b, host) => host.edit(() => measured()(b))});
    await miss("its teardrops locked before the drop", b => ({items: [via(b)]}), {between: ({doc}, host) => host.edit(() => { for (const t of doc.items) if (t.teardrop) t.locked = true; })});
    await miss("a cancelled drag", b => ({items: [via(b)]}), {cancel: true});
    const route = more => ({reroute: {state: {connections: 0, rigid: 0, buses: 0, ...more}}});
    assert.equal(B.inHand({kind: "move", before: {}, items: [{id: "x"}], ...route()}).length, 1, "a router session without a track changes nothing");
    for (const drag of [{reroute: {}}, route({connections: 1}), route({rigid: 1}), route({buses: 1}), {slide: true}, {kind: "resize"}, {before: null}])
      assert.equal(B.inHand({kind: "move", before: {}, items: [{id: "x"}], ...drag}), null, "a drop that does more than move is not predicted");
  });

  // ---------------------------------------------------------------------------
  // 10. Owner overlaySignature precision & field coverage
  // ---------------------------------------------------------------------------
  await test("overlaySignature: owner fastHasher(true) covers geometryFields, settings, fpPrint, sub-0.00004mm precision", () => {
    const sig = PP._internal.overlaySignature;
    const a = {id: "v1", kind: "via", layer: "Multi", x: 10.12345, y: 20.5, net: "SIG", diameter: 1.0, drill: 0.4};
    const b = {id: "t1", kind: "track", layer: "Top", width: 0.2, net: "GND", points: [[1, 2], [3.5, 4.5]]};
    assert.equal(sig(3, [a, b]), sig(3, [b, a]), "order independent");
    assert.notEqual(sig(3, [a]), sig(4, [a]), "revision sensitive");
    assert.notEqual(sig(3, [a]), sig(3, [{...a, x: 10.12349}]), "sub-0.00004mm coordinate sensitive");
    assert.notEqual(sig(3, [a]), sig(3, [{...a, net: "OTHER"}]), "net sensitive");
    assert.notEqual(sig(3, [a]), sig(3, [{...a, diameter: 1.2}]), "diameter sensitive");
    assert.notEqual(sig(3, [b]), sig(3, [{...b, points: [[1, 2], [3.6, 4.5]]}]), "points sensitive");

    // Polygon settings sensitivity.
    const poly = PP.make(rect(0, 0, 10, 10), {id: "p1", net: "GND", layer: "Top", clearance: 0.2});
    assert.notEqual(
      sig(3, [poly]),
      sig(3, [{...poly, clearance: 0.4}]),
      "polygon settings sensitive"
    );

    // Part fpPrint sensitivity (and deterministic without defs).
    const part = {id: "u1", kind: "part", def: "d1", x: 5, y: 5, angle: 0, layer: "Top"};
    const defs1 = new Map([["d1", {id: "d1", name: "R", footprint: {name: "0603", pads: [{number: "1", x: -0.8, y: 0, w: 0.8, h: 0.8, layer: "Top"}], shapes: []}}]]);
    const defs2 = new Map([["d1", {id: "d1", name: "R", footprint: {name: "0603", pads: [{number: "1", x: -1.0, y: 0, w: 0.8, h: 0.8, layer: "Top"}], shapes: []}}]]);
    assert.equal(sig(3, [part]), sig(3, [part]), "deterministic when defs omitted");
    assert.notEqual(sig(3, [part], defs1), sig(3, [part], defs2), "part footprint sensitive with defs");
  });

  console.log(`\nAll ${passed} adaptive-speculative-pour tests passed.`);
}

require("../support/async-suite.cjs")(main);
