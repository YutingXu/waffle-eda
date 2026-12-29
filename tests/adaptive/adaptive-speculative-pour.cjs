"use strict";
// Speculative exact pour refill on drag pause: mirror-safety, client invariants,
// end-to-end promotion/certification/interruption/reset, afterDrop prediction, overlaySignature.
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {appFile} = require("../support/app-source-paths.cjs");
const {
  makeEventTarget, makeHostEmitter, makeClock, makeMockPower, makePointer, makeTestRunner, cloneMsg, wait, until, withGlobals,
} = require("../support/adaptive-harness.cjs");

require("../support/packed-mirror.cjs").guard();
require("../support/follow.cjs").page({runs: true});

for (const name of [
  "uuid-v7", "model", "signals", "parts", "spatial", "pcb-appearance", "sch-appearance",
  "pcb-pours", "board-shape", "polygon-pour", "undo-store", "stackup", "connectivity",
  "rules", "edit-selection", "edit-summary", "router", "pcb-draw", "teardrops",
  "designator-place", "designator-plan", "board-edit", "finding-table",
  "live-pour-client", "adaptive-stats", "adaptive", "adaptive-sensors", "packed-board",
]) require(appFile(name + ".js"));

if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};

const A = globalThis.Waffle, Signals = globalThis.WaffleSignals, PP = globalThis.WafflePolygonPour;
const Client = globalThis.WaffleLivePourClient, Adaptive = globalThis.WaffleAdaptive;
const Sensors = globalThis.WaffleAdaptiveSensors, Undo = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal;
const workerSource = readFileSync(appFile("live-pour-worker.js"), "utf8");
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const RULES = {format: "atrium-rules", version: 1, units: "mm", defaults: {clearance: 0.2, trackWidth: 0.15, viaDrill: 0.3}, nets: {}};

function covered(doc, pid, x, y) {
  const pip = (r, px, py) => {
    let ins = false;
    for (let i = 0, n = r.length >> 1, j = n - 1; i < n; j = i++) {
      const x1 = r[2 * j], y1 = r[2 * j + 1], x2 = r[2 * i], y2 = r[2 * i + 1];
      if ((y1 > py) !== (y2 > py) && px < x1 + (py - y1) * (x2 - x1) / (y2 - y1)) ins = !ins;
    }
    return ins;
  };
  return (doc.pcbDrawing?.pours || []).filter(g => g.polygon === pid).some(g => {
    const rs = PP.rings(g);
    return pip(rs[0], x, y) && !rs.slice(1).some(h => pip(h, x, y));
  });
}

function makeStubJournal(onChanged) {
  const vEntry = {seq: 1, floor: 0, outer: 0, pours: 1, project: 0, library: 0, parameters: 0, items: 1};
  const empty = () => ({seq: 1, ids: new Set(), items: new Map()});
  return {
    projectDocumentVersions: p => p.documents.map(() => vEntry),
    orderedItemChanges: () => ({change: empty(), append: []}),
    recordedChanges: empty,
    ...(onChanged ? {changed: () => { onChanged(); return empty(); }} : {}),
  };
}

function createInProcessWorker(hooks = {}) {
  let terminated = false, holdSpecReply = false;
  const sentToWorker = [], sentFromWorker = [], heldSpecReplies = [];
  const env = Object.create(globalThis);
  env.WaffleDRCWorker = null; env.WaffleTranslatorWorkerModules = {"polygon-pour": []}; env.importScripts = () => {};
  env.postMessage = msg => {
    if (terminated) return;
    const cloned = cloneMsg(msg); sentFromWorker.push(cloned);
    const deliver = () => { if (!terminated) { hooks.onFromWorker?.(cloned); port.onmessage?.({data: cloned}); } };
    if (holdSpecReply && cloned.speculative) { heldSpecReplies.push(deliver); return; }
    setTimeout(deliver, 0);
  };
  new Function("globalThis", "importScripts", workerSource)(env, () => {});
  const flushHeld = () => { for (const fn of heldSpecReplies.splice(0)) setTimeout(fn, 0); };
  const port = {
    onmessage: null, onerror: null, onmessageerror: null, sentToWorker, sentFromWorker,
    setHoldSpecReply(v) { holdSpecReply = !!v; if (!holdSpecReply) flushHeld(); },
    releaseHeldSpec() { holdSpecReply = false; flushHeld(); },
    postMessage(data) {
      if (terminated) return;
      const cloned = cloneMsg(data); sentToWorker.push(cloned); hooks.onToWorker?.(cloned);
      if (cloned.type === "cancel") env.onmessage({data: cloned});
      else setTimeout(() => { if (!terminated) env.onmessage({data: cloned}); }, 0);
    },
    terminate() { terminated = true; heldSpecReplies.length = 0; },
  };
  return port;
}

function makeBoard(title = "SpecBoard") {
  const project = A.project(title, globalThis.WaffleParts.catalogue), doc = project.documents.find(d => d.kind === "pcb");
  const defs = new Map(project.library.map(d => [d.id, d]));
  doc.outline = rect(0, 0, 40, 30); doc.rules = RULES;
  const gndVia = {id: "v-gnd", kind: "via", x: 5, y: 5, net: "GND", diameter: 0.65, drill: 0.3, layer: "Multi"};
  const sigVia = {id: "v-sig", kind: "via", x: 10, y: 15, net: "SIG", diameter: 1.0, drill: 0.4, layer: "Multi"};
  const pour = PP.make(rect(1, 1, 39, 29), {id: "p-gnd", net: "GND", layer: "Top", pourIndex: 0});
  doc.items = [gndVia, sigVia, pour];
  PP.apply(doc, defs, {project});
  return {project, doc, defs, sigVia, pour};
}

function makeHost(project, doc, defs, canvas) {
  let rev = 1, drag = null, selection = [];
  const em = makeHostEmitter();
  Undo.reset?.(); Undo.mark?.(project);
  return {
    project: () => project, doc: () => doc, defs: () => defs, canvas: () => canvas, tool: () => "select",
    revision: () => rev, selection: () => selection, drag: () => drag,
    info() {}, invalidate() {}, redraw() {}, registerAction() {}, ...em, onEdit: (f, o) => em.on("change", f, o),
    setDrag(d, sel = []) { drag = d; selection = sel; },
    edit(fn, source) { Undo.mark(project); fn(); J.record(project); rev++; em.emit("change", {source}); },
    derive(fn, opts) { fn(); J.record(project); rev++; em.emit("change", {source: opts?.source || "pours"}); },
  };
}

const moveDrag = (pos, items, dx, extra) => ({kind: "move", before: {pos}, items, lastDelta: [dx, 0], ...extra});

function makeTestHarness(title, board = makeBoard(title)) {
  Adaptive.setTestEnabled(true); Adaptive.clear("all"); Sensors._reset(); PP.live.reset();
  const canvas = {tagName: "CANVAS"}, fakeWin = makeEventTarget();
  const fakeDoc = Object.assign(makeEventTarget(), {baseURI: "https://waffle.test/app/index.html", hidden: false, visibilityState: "visible"});
  const host = makeHost(board.project, board.doc, board.defs, canvas);
  const power = makeMockPower(false), clock = makeClock(1000), ptr = makePointer(fakeDoc, canvas);
  let workerPort = null;
  const saved = {doc: globalThis.document, worker: globalThis.Worker, pool: globalThis.WaffleWorkerPool, power: globalThis.WafflePower};
  globalThis.document = fakeDoc; globalThis.Worker = function () {}; globalThis.WafflePower = power;
  globalThis.WaffleKernelHost?.provide?.("power", power);
  globalThis.WaffleWorkerPool = {start: () => (workerPort = createInProcessWorker())};

  Sensors.setClock(clock); Sensors.attach(host, {doc: fakeDoc, win: fakeWin});
  PP.live.setMode("live"); globalThis.WaffleFollowHost.attach(host); PP.live.attach(host); PP.tiles.enable(false);

  const sent = type => workerPort.sentToWorker.filter(m => m.type === type);
  const specReplies = () => workerPort.sentFromWorker.filter(m => m.type === "result" && m.speculative === true);
  async function warm(x = 12) {
    host.edit(() => { board.sigVia.x = x; });
    await until(() => !PP.live.busy && workerPort !== null, "initial warm refill settles");
  }
  async function dragPause({id = 1, drag, sel = [], x0 = 100, x1 = 140, pauseMs = 200, waitSpec = true, dropEdit = null, afterUp} = {}) {
    const repliesBefore = specReplies().length;
    host.setDrag(drag, sel); ptr.down(id, x0, 100); clock.tick(20); ptr.move(id, x1, 100, {buttons: 1});
    if (pauseMs) clock.advance(pauseMs);
    if (waitSpec) { await until(() => specReplies().length > repliesBefore, "speculative refill completes"); await wait(10); }
    if (dropEdit) {
      clock.tick(50); ptr.up(id, x1, 100); host.setDrag(null, []); afterUp?.(); host.edit(dropEdit); host.emit("move-end");
      await until(() => !PP.live.busy, "post-drop live refill settles");
    }
  }
  return {
    ...board, canvas, fakeDoc, fakeWin, host, ptr, sent, specReplies, warm, dragPause,
    get workerPort() { return workerPort; },
    setPowerIdle: v => power.setIdleSilent(v), advance: ms => clock.advance(ms), tick: ms => clock.tick(ms),
    cleanup() {
      PP.live.reset(); Sensors._reset(); Adaptive.clear("all"); Adaptive.setTestEnabled(null);
      globalThis.document = saved.doc; globalThis.Worker = saved.worker;
      globalThis.WaffleWorkerPool = saved.pool; globalThis.WafflePower = saved.power;
      globalThis.WaffleKernelHost?.provide?.("power", saved.power ?? null);
    },
  };
}

const {test, run} = makeTestRunner("adaptive-speculative-pour", {summary: n => `\nAll ${n} adaptive-speculative-pour tests passed.`});

// 1. Direct worker mirror-safety tests
test("worker: cold speculateRefill skips cleanly without initializing or corrupting mirror", async () => {
  const w = createInProcessWorker(), replies = [];
  w.onmessage = ({data}) => replies.push(data);
  w.postMessage({type: "speculateRefill", id: 1, overlay: [{id: "v-sig", item: {id: "v-sig", kind: "via", x: 20, y: 15}}], known: [], failed: {}});
  await until(() => replies.length >= 1, "cold skip reply arrives");
  assert.deepEqual(replies, [{type: "result", id: 1, speculative: true, skipped: true}]);
  w.terminate();
});

test("worker: completed & true mid-solve cancelled speculateRefill leaves mirror & WaffleSignals intact", async () => {
  const {project, doc, defs, sigVia, pour} = makeBoard("WorkerMirrorSafety");
  assert.ok(!covered(doc, pour.id, 10, 15) && covered(doc, pour.id, 22, 15));
  const w = createInProcessWorker(), client = Client.create(() => w);
  let changedCalled = 0, mirrorDoc = null, mirrorProject = null, sawScratch = false, sawParallel = false;
  const journal = makeStubJournal(() => changedCalled++), origSteps = PP._internal.liveWorkerSteps, origYield = PP._internal.yieldTurn;
  try {
    PP._internal.liveWorkerSteps = function* (d, df, opts) {
      if (!mirrorDoc) { mirrorDoc = d; mirrorProject = opts.project; }
      else { if (opts.project !== mirrorProject) sawScratch = true; if (opts.parallel) sawParallel = true; }
      return yield* origSteps.call(this, d, df, opts);
    };
    const r0 = await client.refill(doc, defs, project, journal, new Set(), {}, () => true);
    const meta0 = client.canSpeculate(doc, defs, project, journal);
    assert.ok(r0.ids.length === 0 && meta0?.seq === 1 && Array.isArray(meta0.versions) && client.sameVersions(meta0.versions, client.versionsFor(project, journal), doc));
    assert.deepEqual([changedCalled, Signals.projectOf(mirrorDoc)], [0, mirrorProject]);

    for (const args of [[doc], [doc, new Map(), project, journal], [doc, defs, {...project}, journal], [doc, defs, project, null]]) assert.equal(client.canSpeculate(...args), null);
    const sentBeforeEmpty = w.sentToWorker.length;
    assert.equal(await client.speculate(doc, {overlay: [], defs, project, journal, known: [], failed: {}}, () => true), null);
    assert.equal(w.sentToWorker.length, sentBeforeEmpty);

    const spec = await client.speculate(doc, {overlay: [{id: sigVia.id, item: {...sigVia, x: 22, y: 15}}], defs, project, journal, known: [], failed: {}}, () => true);
    assert.ok(spec?.drawing && spec.transport.mode === "speculative" && sawScratch && !sawParallel && Signals.projectOf(mirrorDoc) === mirrorProject);
    assert.deepEqual(spec.ids, [pour.id]);
    const prevPours = doc.pcbDrawing.pours, lookup = globalThis.WafflePCBPours.runLookup(prevPours);
    const specRegions = spec.rows.map(r => (typeof r === "number" ? prevPours[r] : r?.fields ? globalThis.WafflePCBPours.fromRuns(r.fields, r.runs, spec.runs, lookup) : r));
    const fakeDoc = {...doc, pcbDrawing: {...doc.pcbDrawing, pours: specRegions}};
    assert.ok(covered(fakeDoc, pour.id, 10, 15) && !covered(fakeDoc, pour.id, 22, 15));

    let midSolveStarted = false, cancelledMidSolve = false;
    PP._internal.liveWorkerSteps = function* (d, df, opts) { midSolveStarted = true; return yield* origSteps.call(this, d, df, opts); };
    PP._internal.yieldTurn = async function () {
      if (midSolveStarted && !cancelledMidSolve) { cancelledMidSolve = true; assert.equal(client.cancelSpeculate(), true); }
      return origYield.call(this);
    };
    const repliesBefore = w.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length;
    const pCancel = client.speculate(doc, {overlay: [{id: sigVia.id, item: {...sigVia, x: 28, y: 15}}], defs, project, journal, known: [], failed: {}}, () => true);
    await until(() => w.sentToWorker.some(m => m.type === "speculateRefill" && m.id > spec.request), "mid-solve posted");
    const specCancelId = w.sentToWorker.filter(m => m.type === "speculateRefill").at(-1).id;
    assert.equal(await pCancel, null); await wait(20);
    assert.ok(midSolveStarted && cancelledMidSolve && Signals.projectOf(mirrorDoc) === mirrorProject);
    assert.equal(w.sentFromWorker.filter(m => m.type === "result" && m.speculative === true && m.id === specCancelId).length, 0);
    assert.equal(w.sentFromWorker.filter(m => m.type === "result" && m.speculative === true).length, repliesBefore);
    PP._internal.liveWorkerSteps = origSteps; PP._internal.yieldTurn = origYield;

    const unknown = [{id: "does-not-exist", item: {id: "does-not-exist", kind: "via", x: 1, y: 1}}];
    assert.equal(await client.speculate(doc, {overlay: unknown, defs, project, journal, known: [], failed: {}}, () => true), null);
    assert.equal(Signals.projectOf(mirrorDoc), mirrorProject);
    const rAfter = await client.refill(doc, defs, project, journal, new Set(), {}, () => true);
    assert.deepEqual([rAfter.transport.mode, rAfter.ids, changedCalled], ["journal", [], 0]);
  } finally { PP._internal.liveWorkerSteps = origSteps; PP._internal.yieldTurn = origYield; client.close(); }
});

test("worker: error inside speculateRefill does not corrupt mirror, sessions, or WaffleSignals", async () => {
  const {project, doc, defs, sigVia} = makeBoard("WorkerSpecError");
  const w = createInProcessWorker(), client = Client.create(() => w), journal = makeStubJournal();
  let mirrorDoc = null, mirrorProject = null, threw = false;
  const origSteps = PP._internal.liveWorkerSteps;
  try {
    PP._internal.liveWorkerSteps = function* (d, df, opts) { if (!mirrorDoc) { mirrorDoc = d; mirrorProject = opts.project; } return yield* origSteps.call(this, d, df, opts); };
    await client.refill(doc, defs, project, journal, new Set(), {}, () => true);
    PP._internal.liveWorkerSteps = function* (...args) { if (!threw) { threw = true; throw new Error("deliberate speculative failure"); } return yield* origSteps.apply(this, args); };
    try {
      const specOpts = {overlay: [{id: sigVia.id, item: {...sigVia, x: 20}}], defs, project, journal, known: [], failed: {}};
      await assert.rejects(() => client.speculate(doc, specOpts, () => true), /deliberate speculative failure/);
    } finally { PP._internal.liveWorkerSteps = origSteps; }
    assert.ok(Signals.projectOf(mirrorDoc) === mirrorProject && client.canSpeculate(doc, defs, project, journal));
    const rAfter = await client.refill(doc, defs, project, journal, new Set(), {}, () => true);
    assert.deepEqual([rAfter.transport.mode, rAfter.ids], ["journal", []]);
  } finally { PP._internal.liveWorkerSteps = origSteps; client.close(); }
});

test("worker: acceptSpeculate keeps DRC mirror history, was, recordedChanges & orderedItemChanges accurate", async () => {
  const {project, doc, defs, sigVia} = makeBoard("DRCMirrorSpecAccept");
  const posted = [], drcChecks = [];
  let readerPos = null, readerKnown = new Set();
  const env = Object.create(globalThis);
  env.WaffleTranslatorWorkerModules = {"polygon-pour": []}; env.importScripts = () => {}; env.postMessage = msg => posted.push(cloneMsg(msg));
  env.WaffleDRCWorker = {
    async check(proj, mirrorDoc, mirrorDefs, req, changes) {
      const j = changes.reader, seq = j.recordedChanges(mirrorDoc, null).seq;
      const recCh = readerPos == null ? null : j.recordedChanges(mirrorDoc, readerPos);
      const recSides = readerPos == null ? null : j.recordedSides(mirrorDoc, readerPos);
      const ordered = readerPos == null ? undefined : j.orderedItemChanges(mirrorDoc, readerPos, id => readerKnown.has(id));
      drcChecks.push({
        viaX: mirrorDoc.items.find(i => i.id === sigVia.id)?.x, changeIds: [...changes.ids].sort(),
        wasX: changes.was.get(sigVia.id)?.x ?? null, histIds: recCh?.ids ? [...recCh.ids].sort() : null,
        moved: readerPos != null && seq > readerPos,
        sides: recSides?.sides ? recSides.sides.map(s => [s.item.id, s.was?.x ?? null, s.present ? s.item.x : null]).sort() : null,
        ordered: ordered ? ordered.append.map(x => x.id) : null, hasDrawing: !!mirrorDoc.pcbDrawing?.pours?.length,
      });
      if (req.operation === "online") { readerPos = seq; readerKnown = new Set(mirrorDoc.items.map(x => x.id)); }
      return {ok: true};
    },
    forget() {},
  };
  new Function("globalThis", "importScripts", workerSource)(env, () => {});
  const send = data => env.onmessage({data: cloneMsg(data)});
  const {documents, library, ...projFields} = project, {items, pcbDrawing, ...docFields} = doc, {pours, ...drawingFields} = pcbDrawing || {};
  const ver = {seq: 1, floor: 0, outer: 0, meanders: 0, project: 0, parameters: 0, library: 0, pours: 1};

  send({type: "reset", fields: projFields, board: project.documents.indexOf(doc)});
  documents.forEach((d, i) => {
    if (d === doc) {
      send({type: "document", index: i, fields: docFields, drawing: drawingFields});
      send({type: "items", index: i, rows: items}); send({type: "copper", index: i, rows: pours || []});
    } else {
      const {items: oi, pcbDrawing: op, ...of} = d;
      send({type: "document", index: i, fields: of, drawing: null});
      if (oi?.length) send({type: "items", index: i, rows: oi});
    }
  });
  send({type: "definitions", rows: [...defs.values()]});
  send({type: "drc", id: 1, operation: "online", incremental: true, from: 0, version: ver});
  await until(() => drcChecks.length === 1, "initial DRC settled"); assert.equal(drcChecks[0].viaX, 10);

  send({type: "speculateRefill", id: 2, overlay: [{id: sigVia.id, item: {...sigVia, x: 24}}], known: [], failed: {}});
  await until(() => posted.some(m => m.type === "result" && m.id === 2 && m.speculative === true), "unaccepted finished");
  send({type: "acceptSpeculate", id: 999});
  send({type: "drc", id: 3, operation: "online", incremental: true, from: 1, version: ver});
  await until(() => drcChecks.length === 2, "DRC after unaccepted settled");
  assert.deepEqual([drcChecks[1].viaX, drcChecks[1].changeIds, drcChecks[1].moved, drcChecks[1].histIds], [10, [], false, []]);

  send({type: "speculateRefill", id: 4, overlay: [{id: sigVia.id, item: {...sigVia, x: 22}}], known: [], failed: {}});
  await until(() => posted.some(m => m.type === "result" && m.id === 4 && m.speculative === true), "accepted finished");
  send({type: "acceptSpeculate", id: 4});
  send({type: "drc", id: 5, operation: "online", incremental: true, from: 1, version: {...ver, pours: 2}});
  await until(() => drcChecks.length === 3, "DRC after accept settled");
  assert.deepEqual(drcChecks[2], {viaX: 22, changeIds: [sigVia.id], wasX: 10, histIds: [sigVia.id], moved: true, sides: [[sigVia.id, 10, 22]], ordered: [], hasDrawing: true});
  assert.equal(posted.filter(m => m.error).length, 0);
});

// 2. Client invariants
test("client: cold skip, cancelSpeculate keeps mirror, committed refill cancels specActive without resetting mirror", async () => {
  const {project, doc, defs, sigVia} = makeBoard("ClientSpec");
  let created = 0, workerPort = null;
  const client = Client.create(() => { created++; return (workerPort = createInProcessWorker()); });
  try {
    Undo.reset(); Undo.mark(project);
    assert.equal(client.canSpeculate(doc, defs, project, J), null);
    assert.equal(await client.speculate(doc, {overlay: [{id: sigVia.id, item: sigVia}], defs, project, journal: J}), null);
    assert.equal(created, 0);

    const r0 = await client.refill(doc, defs, project, J, new Set(), {}, () => true);
    assert.ok(created === 1 && r0.ids.length === 0 && client.canSpeculate(doc, defs, project, J));

    workerPort.setHoldSpecReply(true);
    const specPromise = client.speculate(doc, {overlay: [{id: sigVia.id, item: {...sigVia, x: 20, y: 15}}], defs, project, known: [], failed: {}, journal: J}, () => true);
    await until(() => workerPort.sentToWorker.some(m => m.type === "speculateRefill"), "speculateRefill posted");
    const specReqId = workerPort.sentToWorker.find(m => m.type === "speculateRefill").id;

    Undo.mark(project); sigVia.x = 14; J.record(project);
    const commitPromise = client.refill(doc, defs, project, J, new Set(), {}, () => true);
    assert.equal(await specPromise, null);
    assert.ok(workerPort.sentToWorker.some(m => m.type === "cancel" && m.id === specReqId));
    assert.equal(client.canSpeculate(doc, defs, project, J), null);
    workerPort.setHoldSpecReply(false);
    const committed = await commitPromise;
    assert.deepEqual([committed.transport.mode, committed.ids.length], ["journal", 1]);
  } finally { client.close(); }
});

// 3. E2E promotion, back-to-back, pending await, miss/late, power & overlay gates, reset
test("e2e: drag pause -> promotion, back-to-back drags, pending await, miss/late, power & overlay gates", async () => {
  const h = makeTestHarness("E2EPromote"), {project, doc, defs, sigVia, pour, host, ptr, sent} = h;
  try {
    await h.warm(12);
    const refillsBefore = sent("refill").length, resetsBefore = sent("reset").length;
    assert.deepEqual([refillsBefore, resetsBefore, !covered(doc, pour.id, 12, 15), covered(doc, pour.id, 24, 15)], [1, 1, true, true]);

    // Before engine loads, pause solves nothing ahead and loads nothing
    sigVia.x = 24;
    await withGlobals({WaffleLazy: {engine: () => () => { throw Error("a drag loaded the engine"); }}}, () =>
      h.dragPause({id: 1, drag: moveDrag(1, [sigVia], 12), sel: [sigVia.id], waitSpec: false})
    );
    assert.equal(PP.live.speculativeStats().started, 0);
    sigVia.x = 12; ptr.cancel(1); host.setDrag(null, []); h.tick(50);

    // Drag #1 & #2 back-to-back on warm mirror with ZERO snapshot resend
    sigVia.x = 24;
    await h.dragPause({id: 1, drag: moveDrag(1, [sigVia], 12), sel: [sigVia.id], dropEdit: () => { sigVia.x = 24; }});
    assert.deepEqual([sent("refill").length, sent("acceptSpeculate").length], [refillsBefore, 1]);
    assert.ok(covered(doc, pour.id, 12, 15) && !covered(doc, pour.id, 24, 15));
    assert.deepEqual(PP.stale(doc, defs, {project}), []);
    const st1 = PP.live.speculativeStats(), timingDesc = Adaptive.describe().timing.join("\n");
    assert.deepEqual([st1.hits, st1.promotions, st1.active, st1.hasBoardRef], [1, 1, false, false]);
    assert.ok(timingDesc.includes("pour-refill") && timingDesc.includes("100% hit"));

    sigVia.x = 16;
    await h.dragPause({id: 2, drag: moveDrag(2, [sigVia], -8), sel: [sigVia.id], x0: 140, x1: 110, dropEdit: () => { sigVia.x = 16; }});
    assert.deepEqual([sent("refill").length, sent("reset").length, sent("acceptSpeculate").length, PP.live.speculativeStats().promotions], [refillsBefore, resetsBefore, 2, 2]);
    assert.ok(!covered(doc, pour.id, 16, 15) && covered(doc, pour.id, 24, 15));
    assert.deepEqual(PP.stale(doc, defs, {project}), []);

    // Drag #2b: r.ids.length === 0 promotion still sends acceptSpeculate
    const farVia = {id: "v-far", kind: "via", x: 0.2, y: 0.2, net: "SIG", diameter: 0.3, drill: 0.15, layer: "Multi"};
    host.edit(() => { doc.items.push(farVia); }); await until(() => !PP.live.busy, "farVia settles");
    assert.equal(sent("reset").length, resetsBefore);
    const refillsBeforeNoop = sent("refill").length, acceptsBeforeNoop = sent("acceptSpeculate").length;
    farVia.x = 0.3;
    await h.dragPause({id: 20, drag: moveDrag(20, [farVia], 0.1), sel: [farVia.id], x0: 50, x1: 60, dropEdit: () => { farVia.x = 0.3; }});
    assert.deepEqual([sent("refill").length, sent("acceptSpeculate").length], [refillsBeforeNoop, acceptsBeforeNoop + 1]);

    // Case B: Pending speculation at pointerup awaited & promoted
    const specBeforeB = sent("speculateRefill").length, refillsBeforePending = sent("refill").length;
    h.workerPort.setHoldSpecReply(true); sigVia.x = 26;
    await h.dragPause({id: 3, drag: moveDrag(3, [sigVia], 10), sel: [sigVia.id], x1: 150, waitSpec: false});
    await until(() => sent("speculateRefill").length === specBeforeB + 1, "pending posted");
    h.tick(10); ptr.up(3, 150, 100); host.setDrag(null, []); host.edit(() => { sigVia.x = 26; }); host.emit("move-end");
    await wait(5); h.workerPort.releaseHeldSpec(); await until(() => !PP.live.busy, "pending promotion settles");
    assert.deepEqual([sent("refill").length, sent("reset").length, PP.live.speculativeStats().promotions], [refillsBeforePending, resetsBefore, 4]);
    assert.ok(!covered(doc, pour.id, 26, 15));

    // Case C: Moving after pause cancels speculation & records miss
    const specBeforeC = sent("speculateRefill").length, missesBefore = PP.live.speculativeStats().misses;
    h.workerPort.setHoldSpecReply(true); sigVia.x = 22;
    await h.dragPause({id: 4, drag: moveDrag(4, [sigVia], -4), sel: [sigVia.id], x1: 120, waitSpec: false});
    await until(() => sent("speculateRefill").length === specBeforeC + 1, "posted before move cancel");
    h.tick(20); sigVia.x = 28; ptr.move(4, 180, 100, {buttons: 1}); h.workerPort.releaseHeldSpec();
    assert.deepEqual([PP.live.speculativeStats().misses, PP.live.speculativeStats().active, PP.live.speculativeStats().hasBoardRef], [missesBefore + 1, false, false]);
    sigVia.x = 26; ptr.cancel(4); host.setDrag(null, []);

    // Case D: Early release -> "late" only when eligible
    const lateBefore = PP.live.speculativeStats().late;
    const bigItems = Array.from({length: 65}, (_, i) => ({id: "big-" + i, kind: "via", x: 2 + (i % 10), y: 2 + Math.floor(i / 10), net: "SIG", diameter: 0.4, drill: 0.2, layer: "Multi"}));
    const earlyDrop = (id, drag, sel, onUp) => {
      host.setDrag(drag, sel); ptr.down(id, 100, 100); h.tick(20); ptr.move(id, 130, 100, {buttons: 1}); h.tick(15);
      onUp ? onUp() : ptr.up(id, 130, 100); host.setDrag(null, []);
    };
    sigVia.x = 28;
    const boardEdit = globalThis.WaffleBoardEdit, plans = [];
    earlyDrop(5, moveDrag(5, [sigVia], 2), [sigVia.id], () => {
      withGlobals({WaffleBoardEdit: {...boardEdit, afterDrop: (...args) => { plans.push(args); return boardEdit.afterDrop(...args); }}}, () => ptr.up(5, 130, 100));
    });
    sigVia.x = 26;
    assert.deepEqual([plans.length, PP.live.speculativeStats().late], [0, lateBefore + 1]);
    for (const [id, drag, sel] of [
      [6, moveDrag(6, [sigVia], 2, {reroute: {}}), [sigVia.id]],
      [61, moveDrag(61, [sigVia], 0), [sigVia.id]],
      [62, moveDrag(62, bigItems, 1), bigItems.map(x => x.id)],
    ]) { earlyDrop(id, drag, sel); assert.equal(PP.live.speculativeStats().late, lateBefore + 1); }

    // Case F-H: WafflePower.idle(), >64 items overlay cap, live.reset()
    h.setPowerIdle(true);
    const specBeforeIdle = sent("speculateRefill").length, skippedPowerBefore = PP.live.speculativeStats().skippedPower;
    sigVia.x = 21;
    await h.dragPause({id: 7, drag: moveDrag(7, [sigVia], -5), sel: [sigVia.id], pauseMs: 0, waitSpec: false});
    assert.equal(Sensors.activeTimerCount(), 0); h.advance(200); await wait(10);
    assert.equal(sent("speculateRefill").length, specBeforeIdle);
    ptr.cancel(7); host.setDrag(null, []); h.setPowerIdle(false);

    await h.dragPause({id: 71, drag: moveDrag(71, [sigVia], -5), sel: [sigVia.id], pauseMs: 0, waitSpec: false});
    h.setPowerIdle(true); h.advance(200); await wait(10);
    assert.deepEqual([sent("speculateRefill").length, PP.live.speculativeStats().skippedPower], [specBeforeIdle, skippedPowerBefore + 1]);
    ptr.cancel(71); host.setDrag(null, []); sigVia.x = 26; h.setPowerIdle(false);

    await h.dragPause({id: 8, drag: moveDrag(8, bigItems, 1), sel: bigItems.map(x => x.id), waitSpec: false});
    await wait(10); assert.equal(sent("speculateRefill").length, specBeforeIdle); ptr.cancel(8); host.setDrag(null, []);

    PP.live.reset();
    const afterReset = PP.live.speculativeStats();
    assert.deepEqual([afterReset.active, afterReset.hasBoardRef, afterReset.started, Sensors.activeTimerCount()], [false, false, 0, 0]);
    Adaptive.flush(); assert.equal(Adaptive.activeTimerCount(), 0);
  } finally { h.cleanup(); }
});

test("e2e: an object dragged back over an import's own fill gets one promoted refill, with its own basis", async () => {
  const h = makeTestHarness("DragBack"), {project, doc, defs, sigVia, pour, host, sent} = h;
  try {
    doc.pcbDrawing.pours = [globalThis.WafflePCBPours.region([rect(2, 2, 30, 28)], "Top", "GND", {polygon: pour.id, source: "altium"})];
    const first = pour.copperBasis = PP.copperBases(doc, doc.pcbDrawing.pourSignatures, [pour.id]).get(pour.id);
    J.record(project); await h.warm(24); assert.equal(pour.copperBasis, first);
    const refills = sent("refill").length; sigVia.x = 10;
    await h.dragPause({id: 1, drag: moveDrag(1, [sigVia], -14), sel: [sigVia.id], x0: 140, x1: 100, dropEdit: () => { sigVia.x = 10; }});
    assert.deepEqual([sent("acceptSpeculate").length, sent("refill").length], [1, refills]);
    assert.ok(pour.copperBasis.inputs === first.inputs && pour.copperBasis.contours !== first.contours);
    assert.deepEqual(PP.stale(doc, defs, {project}), []);
    const copper = doc.pcbDrawing.pours;
    host.edit(() => { doc.items.push({id: "t-bottom", kind: "track", layer: "Bottom", net: "SIG", width: 0.2, points: [[3, 5], [9, 5]]}); });
    await until(() => !PP.live.busy, "unrelated edit settles");
    assert.ok(sent("refill").length === refills + 1 && doc.pcbDrawing.pours === copper);
  } finally { h.cleanup(); }
});

// 4-7. Certification, Edit #2 interrupt, worker error on pause, zero-delta & escape vs normal drop
test("e2e: promotion rejected on net, diameter, rule, outline, library changes & sub-0.00004mm delta", async () => {
  const h = makeTestHarness("StrictCert"), {project, doc, defs, sigVia, sent} = h;
  try {
    await h.warm(12);
    const cases = [
      ["net", 20, () => { sigVia.x = 20; sigVia.net = "SIG2"; }],
      ["diameter", 22, () => { sigVia.x = 22; sigVia.diameter = 1.6; }],
      ["rule", 24, () => { sigVia.x = 24; doc.rules = {...RULES, defaults: {...RULES.defaults, clearance: 0.45}}; }],
      ["outline", 26, () => { sigVia.x = 26; doc.outline = rect(0, 0, 42, 30); }],
      ["library", 28, () => { sigVia.x = 28; project.library[0].value = "MODIFIED"; }],
      ["sub-0.00004mm", 30, () => { sigVia.x = 30.00004; }],
    ];
    let pid = 10;
    for (const [name, targetX, mutate] of cases) {
      pid++;
      const promosBefore = PP.live.speculativeStats().promotions, refillsBefore = sent("refill").length, prevX = sigVia.x;
      sigVia.x = targetX;
      await h.dragPause({id: pid, drag: moveDrag(pid, [sigVia], targetX - prevX), sel: [sigVia.id], afterUp: () => { sigVia.x = prevX; }, dropEdit: mutate});
      assert.deepEqual([PP.live.speculativeStats().promotions, sent("refill").length], [promosBefore, refillsBefore + 1], name);
      assert.deepEqual(PP.stale(doc, defs, {project}), []);
    }
  } finally { h.cleanup(); }
});

test("e2e: Edit #2 during pending await immediately cancels speculation and completes Edit #2", async () => {
  const h = makeTestHarness("Edit2Interrupt"), {project, doc, defs, sigVia, pour, host, ptr, sent} = h;
  try {
    await h.warm(12); h.workerPort.setHoldSpecReply(true); sigVia.x = 24;
    await h.dragPause({id: 20, drag: moveDrag(1, [sigVia], 12), sel: [sigVia.id], waitSpec: false});
    await until(() => sent("speculateRefill").length > 0, "pending posted");
    const specReqId = sent("speculateRefill")[0].id;
    ptr.up(20, 140, 100); host.setDrag(null, []); host.edit(() => { sigVia.x = 24; }); host.emit("move-end");
    await until(() => PP.live.running !== null, "Edit #1 awaiting pending handle");
    assert.equal(PP.live.speculativeStats().promotions, 0);
    host.edit(() => { sigVia.x = 30; });
    await until(() => sent("cancel").some(m => m.id === specReqId), "Edit #2 cancelled pending handle");
    await until(() => !PP.live.busy, "Edit #2 completed");
    assert.ok(PP.live.speculativeStats().promotions === 0 && !covered(doc, pour.id, 30, 15) && covered(doc, pour.id, 24, 15));
    assert.deepEqual(PP.stale(doc, defs, {project}), []);
  } finally { h.cleanup(); }
});

test("e2e: worker error during onDragPause produces zero unhandled rejections and clears specState", async () => {
  const h = makeTestHarness("WorkerPauseError"), {sigVia} = h;
  const origSteps = PP._internal.liveWorkerSteps, unhandled = [], onUnhandled = err => unhandled.push(err);
  process?.on?.("unhandledRejection", onUnhandled);
  try {
    await h.warm(12);
    let threw = false;
    PP._internal.liveWorkerSteps = function* (...args) { if (!threw) { threw = true; throw new Error("pause-time speculative worker error"); } return yield* origSteps.apply(this, args); };
    sigVia.x = 22;
    await h.dragPause({id: 30, drag: moveDrag(1, [sigVia], 10), sel: [sigVia.id], waitSpec: false});
    await until(() => h.workerPort.sentFromWorker.some(m => m.type === "result" && m.speculative === true && m.error), "error result posted");
    await wait(25);
    assert.deepEqual([unhandled.length, PP.live.speculativeStats().active, PP.live.speculativeStats().hasBoardRef], [0, false, false]);
  } finally { PP._internal.liveWorkerSteps = origSteps; process?.off?.("unhandledRejection", onUnhandled); h.cleanup(); }
});

test("e2e: zero-delta drop clears specState & cancels worker while normal drop still promotes", async () => {
  const h = makeTestHarness("ZeroDeltaDrop"), {project, doc, defs, sigVia, pour, host, ptr, sent} = h;
  try {
    await h.warm(12);
    h.workerPort.setHoldSpecReply(true); sigVia.x = 22;
    await h.dragPause({id: 40, drag: moveDrag(1, [sigVia], 10), sel: [sigVia.id], waitSpec: false});
    await until(() => sent("speculateRefill").length > 0, "zero-delta posted");
    const zeroReqId = sent("speculateRefill")[0].id, missesBeforeZero = PP.live.speculativeStats().misses;
    assert.equal(PP.live.speculativeStats().active, true);
    ptr.up(40, 140, 100); sigVia.x = 12; host.setDrag(null, []); host.emit("move-end");
    assert.deepEqual([PP.live.speculativeStats().active, PP.live.speculativeStats().hasBoardRef, PP.live.speculativeStats().misses], [false, false, missesBeforeZero + 1]);
    assert.ok(sent("cancel").some(m => m.id === zeroReqId));
    h.workerPort.releaseHeldSpec(); await wait(10);

    const specBeforeEsc = sent("speculateRefill").length;
    h.workerPort.setHoldSpecReply(true); sigVia.x = 20;
    await h.dragPause({id: 401, drag: moveDrag(101, [sigVia], 8), sel: [sigVia.id], x1: 130, waitSpec: false});
    await until(() => sent("speculateRefill").length === specBeforeEsc + 1, "escape posted");
    const missesBeforeEsc = PP.live.speculativeStats().misses;
    sigVia.x = 12; host.setDrag(null, []); host.emit("move-end"); h.fakeDoc.emit("keydown", {key: "Escape"});
    assert.deepEqual([PP.live.speculativeStats().misses, PP.live.speculativeStats().active], [missesBeforeEsc + 1, false]);
    h.workerPort.releaseHeldSpec(); await wait(10);

    const refillsBefore = sent("refill").length; sigVia.x = 26;
    await h.dragPause({id: 41, drag: moveDrag(2, [sigVia], 14), sel: [sigVia.id], x1: 150, dropEdit: () => { sigVia.x = 26; }});
    assert.deepEqual([sent("refill").length, PP.live.speculativeStats().promotions, !covered(doc, pour.id, 26, 15)], [refillsBefore, 1, true]);
    assert.deepEqual(PP.stale(doc, defs, {project}), []);
  } finally { h.cleanup(); }
});

// 8. Lazy waffle-adaptive-sensors-ready binding & cleanup
test("lazy binding: subscribes on waffle-adaptive-sensors-ready with {once:true} and cleans up on reset", async () => {
  PP.live.reset();
  const winL = new Map();
  let lastOpts = null, subscribed = 0, unsubscribed = 0;
  await withGlobals({
    WaffleAdaptiveSensors: undefined,
    addEventListener(type, fn, opts) { if (!winL.has(type)) winL.set(type, new Map()); winL.get(type).set(fn, opts); lastOpts = opts; },
    removeEventListener(type, fn) { winL.get(type)?.delete(fn); },
  }, () => {
    try {
      const {project, doc, defs} = makeBoard("LazyReady"), host = makeHost(project, doc, defs, {tagName: "CANVAS"});
      const readyCount = () => winL.get("waffle-adaptive-sensors-ready")?.size || 0;
      globalThis.WaffleFollowHost.attach(host); PP.live.attach(host);
      assert.deepEqual([readyCount(), lastOpts?.once], [1, true]);
      PP.live.reset(); assert.equal(readyCount(), 0);

      globalThis.WaffleFollowHost.attach(host); PP.live.attach(host);
      globalThis.WaffleAdaptiveSensors = {onDragPause(fn, opts) { assert.equal(opts?.consumer, "pour-refill"); subscribed++; return () => { unsubscribed++; }; }};
      for (const [fn, opts] of [...(winL.get("waffle-adaptive-sensors-ready") || [])]) {
        if (opts?.once) winL.get("waffle-adaptive-sensors-ready").delete(fn);
        fn();
      }
      assert.deepEqual([subscribed, readyCount()], [1, 0]);
      PP.live.reset(); assert.equal(unsubscribed, 1);
    } finally { PP.live.reset(); }
  });
});

// 9. What follows a drop is predicted with it
function makeRoutedBoard() {
  const project = globalThis.WaffleParts.example(), doc = project.documents.find(d => d.kind === "pcb");
  const defs = new Map(project.library.map(d => [d.id, d])), T = globalThis.WaffleTeardrops;
  T.apply(doc, T.plan(doc, defs, {}));
  const find = (kind, net, layer) => doc.items.find(i => i.kind === kind && i.net === net && (!layer || i.layer === layer));
  const pour = PP.make(rect(1, 1, 35, 21), {id: "p-gnd", net: "GND", layer: "Top", pourIndex: 0});
  const cutout = {id: "cut", kind: "region", layer: "Top", cutout: true, points: rect(25, 14, 28, 17)};
  doc.items.push(pour, cutout, {id: "loose", kind: "via", x: 30, y: 4, net: "", layer: "Multi", diameter: 0.8, drill: 0.4});
  PP.apply(doc, defs, {project});
  return {
    project, doc, defs, pour, cutout, find, part: ref => doc.items.find(i => i.ref === ref),
    dimension(refs, more) {
      doc.items.push(Object.assign(globalThis.WafflePCBDraw.dimensionItem("aligned", [[0, 0], [9, 4]], {offset: 2, refs}), {id: "dim"}, more));
      globalThis.WaffleBoardEdit.followDimensions(project, [{doc}]);
    },
  };
}
const B = globalThis.WaffleBoardEdit, text = JSON.stringify, rows = list => [...list].sort((a, b) => (a.id < b.id ? -1 : 1));

async function dragOnce(prepare, {by = [0.3, 0.2], between, dropAt = by, cancel = false} = {}) {
  const board = makeRoutedBoard(), held = prepare(board), h = makeTestHarness("Follow", board), {project, doc, defs, host, ptr, sent} = h;
  const drag = {kind: "move", lastDelta: by, ...held};
  const place = held.segment
    ? to => { drag.item.points = held.item.points.map((p, k) => [held.from[k][0] + to[0], held.from[k][1] + to[1]]); held.segment.stretch(to); }
    : (drag.translation = globalThis.WaffleEditSelection.translation(doc, defs, held.items), to => drag.translation.apply(...to));
  try {
    host.edit(() => { doc.items.find(i => i.id === "loose").x += 0.5; });
    await until(() => !PP.live.busy && h.workerPort !== null, "mirror warm");
    B.recorded(doc, project, defs);
    const refills = sent("refill").length;
    drag.before = Undo.mark(project); place(by);
    const lifted = text(project), seq = J.recordedChanges(doc, null).seq;
    await h.dragPause({id: 1, drag, waitSpec: false});
    const asked = () => sent("speculateRefill").at(-1);
    for (let k = 0; k < 5 && !asked(); k++) await wait();
    if (asked()) { await until(() => h.specReplies().length > 0, "prediction worked out"); await wait(10); }
    assert.deepEqual([text(project), J.unrecorded(), J.recordedChanges(doc, null).seq], [lifted, false, seq]);
    between?.(board, host);
    h.tick(50); ptr.up(1, 140, 100); host.setDrag(null);
    const from = J.recordedChanges(doc, null).seq;
    let changed = null;
    if (cancel) { place([0, 0]); host.emit("move-end"); assert.deepEqual([...J.recordedChanges(doc, from).ids], []); }
    else {
      host.edit(() => {
        place(dropAt);
        const items = B.inHand(drag) || held.items, made = B.settle(doc, project, defs, {touched: [{doc, items}], designators: B.designatorsOf(drag)});
        J.record(project, {doc, items: [...items, ...made.followed]});
        const {ids} = J.recordedChanges(doc, from), now = new Map(doc.items.map(i => [i.id, i]));
        changed = {rows: JSON.parse(text(rows([...ids].filter(id => now.has(id)).map(id => now.get(id))))), removed: [...ids].filter(id => !now.has(id)).sort()};
      });
      host.emit("move-end");
    }
    await until(() => !PP.live.busy, "drop settles");
    const got = asked(), {hits, misses, active} = PP.live.speculativeStats();
    const whole = JSON.parse(text({...project, documents: project.documents.map(d => (d === doc ? {...d, items: d.items} : d))}));
    const copy = whole.documents.find(d => d.id === doc.id);
    delete copy.pcbDrawing; delete copy.sourcePourSignature;
    PP.apply(copy, new Map(whole.library.map(d => [d.id, d])), {project: whole});
    const copper = d => JSON.parse(text({pours: d.pcbDrawing.pours.map(p => ({...p, rings: PP.rings(p)})), signatures: d.pcbDrawing.pourSignatures}));
    assert.deepEqual(copper(doc), copper(copy));
    const ahead = got && {rows: JSON.parse(text(rows(got.overlay.map(e => e.item)))), removed: [...got.removed].sort()}, full = sent("refill").length - refills;
    host.edit(() => { doc.items.find(i => i.id === "loose").x += 0.5; });
    await until(() => !PP.live.busy, "next edit settles"); assert.deepEqual(PP.stale(doc, defs, {project}), []);
    return {hits, misses, active, full, ahead, changed, sends: sent("reset").length};
  } finally { h.cleanup(); }
}

const hit = async (name, prepare, follows, options) => {
  const r = await dragOnce(prepare, options);
  assert.deepEqual(r.ahead, r.changed, name);
  assert.deepEqual([r.hits, r.misses, r.full, r.sends], [1, 0, 0, 1], name);
  follows?.(r.ahead, name);
};
const miss = async (name, prepare, options) => { const r = await dragOnce(prepare, options); assert.deepEqual([r.hits, r.active], [0, false], name); return r; };
const via = b => b.find("via", "VDD");
const onVia = b => { const v = via(b); return [v, ...b.doc.items.filter(i => i.kind === "track" && [i.points[0], i.points.at(-1)].some(p => p[0] === v.x && p[1] === v.y))]; };
const plain = b => ({items: [b.doc.items.find(i => i.id === "loose")]});
const measured = more => b => { b.dimension([{id: "loose"}, {id: b.part("U1").id, local: [1, 0]}], more); return plain(b); };
const dimension = (p, why) => assert.ok(p.rows.some(i => i.id === "dim"), why), gone = (p, why) => assert.ok(p.removed.length, why);
const again = (p, why) => assert.ok(p.rows.some(i => i.teardrop), why), beside = (p, why) => assert.ok(p.rows.some(i => i.designator), why);

test("e2e: what follows a drop is predicted with it, for each kind of drag", async () => {
  await hit("one via", plain);
  await hit("a via with a dimension", measured(), dimension);
  await hit("a via with a locked dimension", measured({locked: true}), dimension);
  await hit("a via that leaves its tracks", b => ({items: [via(b)]}), gone);
  await hit("a via with its tracks", b => ({items: onVia(b)}), again);
  const lockedDrops = b => { const v = via(b); for (const t of b.doc.items) if (t.teardrop && t.teardropAnchor === v.id) t.locked = true; return {items: [v]}; };
  await hit("a via with locked teardrops", lockedDrops, p => assert.deepEqual([p.rows.length, p.removed], [1, []]));
  await hit("a part with teardrops", b => ({items: [b.part("R2")]}), again);
  await hit("a part with its tracks", b => ({items: [b.part("C1"), ...b.doc.items.filter(i => i.kind === "track" && i.net === "FILTER")]}), again);
  await hit("a part whose designator follows", b => ({items: [b.part("J2")], designators: true}), beside);
  await hit("several objects", b => ({items: [b.part("C2"), ...onVia(b), b.find("track", "BUF")]}), gone);
  await hit("a union", b => { const v = via(b), part = b.part("R1"); v.unionId = part.unionId = "union:1"; return {items: B.mates(b.doc, v)}; }, gone);
  await hit("a cutout", b => ({items: [b.cutout]}));
  await hit("a polygon", b => ({items: [b.pour]}));
  await hit("a track segment with its follower", b => {
    const [item, wire] = b.doc.items.filter(i => i.kind === "track" && i.net === "GND" && i.layer === "Bottom");
    const from = item.points.map(p => p.slice()), end = wire.points.map(p => p.slice());
    return {item, from, segment: {followers: [{wire}], stretch: to => { wire.points = [[end[0][0] + to[0], end[0][1] + to[1]], ...end.slice(1)]; }}};
  }, gone);
});

test("e2e: a prediction that is not the board after the drop is thrown away", async () => {
  await miss("another drop point", plain, {dropAt: [0.9, 0.2]});
  await miss("an edit before the drop", plain, {between: ({find}, host) => host.edit(() => { find("track", "VIN").width += 0.1; })});
  await miss("a rule changed before the drop", plain, {between: ({doc}, host) => host.edit(() => { doc.rules = {...RULES, defaults: {...RULES.defaults, clearance: 0.35}}; })});
  await miss("a dimension put on it before the drop", plain, {between: (b, host) => host.edit(() => measured()(b))});
  await miss("its teardrops locked before the drop", b => ({items: [via(b)]}), {between: ({doc}, host) => host.edit(() => { for (const t of doc.items) if (t.teardrop) t.locked = true; })});
  await miss("a cancelled drag", b => ({items: [via(b)]}), {cancel: true});
  const route = more => ({reroute: {state: {connections: 0, rigid: 0, buses: 0, ...more}}});
  assert.equal(B.inHand({kind: "move", before: {}, items: [{id: "x"}], ...route()}).length, 1);
  for (const drag of [{reroute: {}}, route({connections: 1}), route({rigid: 1}), route({buses: 1}), {slide: true}, {kind: "resize"}, {before: null}]) {
    assert.equal(B.inHand({kind: "move", before: {}, items: [{id: "x"}], ...drag}), null);
  }
});

// 10. Owner overlaySignature precision & field coverage
test("overlaySignature: owner fastHasher(true) covers geometryFields, settings, fpPrint, sub-0.00004mm precision", () => {
  const sig = PP._internal.overlaySignature;
  const a = {id: "v1", kind: "via", layer: "Multi", x: 10.12345, y: 20.5, net: "SIG", diameter: 1.0, drill: 0.4};
  const b = {id: "t1", kind: "track", layer: "Top", width: 0.2, net: "GND", points: [[1, 2], [3.5, 4.5]]};
  assert.equal(sig(3, [a, b]), sig(3, [b, a]));
  for (const [rev, items] of [[4, [a]], [3, [{...a, x: 10.12349}]], [3, [{...a, net: "OTHER"}]], [3, [{...a, diameter: 1.2}]]]) {
    assert.notEqual(sig(3, [a]), sig(rev, items));
  }
  assert.notEqual(sig(3, [b]), sig(3, [{...b, points: [[1, 2], [3.6, 4.5]]}]));

  const poly = PP.make(rect(0, 0, 10, 10), {id: "p1", net: "GND", layer: "Top", clearance: 0.2});
  assert.notEqual(sig(3, [poly]), sig(3, [{...poly, clearance: 0.4}]));

  const part = {id: "u1", kind: "part", def: "d1", x: 5, y: 5, angle: 0, layer: "Top"};
  const mkDefs = px => new Map([["d1", {id: "d1", name: "R", footprint: {name: "0603", pads: [{number: "1", x: px, y: 0, w: 0.8, h: 0.8, layer: "Top"}], shapes: []}}]]);
  assert.equal(sig(3, [part]), sig(3, [part]));
  assert.notEqual(sig(3, [part], mkDefs(-0.8)), sig(3, [part], mkDefs(-1.0)));
});

require("../support/async-suite.cjs")(run);
