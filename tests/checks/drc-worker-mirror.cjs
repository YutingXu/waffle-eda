"use strict";
// The DRC worker keeps its board mirror warm: a superseded check is cancelled, not terminated; the
// worker skips a cancelled queued check and keeps its edits for the next one; an owner keeps an idle
// worker; a hung worker times out; and journal deltas (list order, project fields, other documents)
// give the same findings as a fresh worker's full check (support/drc-differential.cjs).
if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.
const assert = require("node:assert/strict");
const {execFileSync} = require("node:child_process");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const root = process.argv[2] ? resolve(process.argv[2]) : resolve(__dirname, "../.."), app = resolve(root, "app");
const flush = () => new Promise(r => setImmediate(r));

// The worker's message loop, with the rule engines replaced by a recorder.
async function queue() {
  const G = globalThis, posted = [], calls = [], gates = new Map(), reads = [];
  // A reader of the mirror's journal, as the online engine is one: it reads the rows replaced since
  // its last pass (WaffleEditSummary reads the same three answers).
  let position = null, known = new Set();
  const saved = {postMessage:G.postMessage, onmessage:G.onmessage, WaffleDRCWorker:G.WaffleDRCWorker};
  G.postMessage = m => posted.push(m);
  const encCache = new WeakMap();
  G.WaffleDRCWorker = {
    rememberEnclosure(doc, enc) { if (doc && enc?.tris?.length) encCache.set(doc, enc); },
    async check(project, doc, defs, request, changes, stopped) {
      const held = encCache.get(doc);
      const encTris = request.enclosure?.cached ? (held && held.key === request.enclosure.key ? held.tris.length : 0) : (request.enclosure?.tris?.length || 0);
      calls.push({id:request.id, from:request.from, ids:[...changes.ids].sort(), order:doc.items.map(i => i.id).join(""), encTris});
      const journal = changes.reader, seq = journal.recordedChanges(doc, null).seq, sides = position == null ? null : journal.recordedSides(doc, position).sides;
      reads.push({id:request.id, moved:position != null && seq > position, versions:journal.documentVersions(doc),
        sides:sides && sides.map(e => [e.item.id, e.was ? e.was.width : null, e.present ? e.item.width : null]).sort(),
        ids:sides && [...journal.recordedChanges(doc, position).ids].sort(), other:journal.recordedSides({}, 0).seq,
        // The rows added at the end since the reader's pass, when every other row kept its place.
        ordered:position == null ? undefined : journal.orderedItemChanges(doc, position, id => known.has(id))?.append.map(x => x.id) ?? null});
      if (request.operation === "online") {position = seq; known = new Set(doc.items.map(x => x.id));}
      if (request.hold) await new Promise(r => gates.set(request.id, r));
      return {stopped:stopped()};
    },
    forget(doc) { encCache.delete(doc); }
  };
  try {
    for (const file of ["kernel/trace/kernel-host.js", "kernel/journal/fixed-journal.js", "kernel/model/packed-board.js", "kernel/model/layers.js", "packages/pcb-pours/live-pour-worker.js"]) new Function(readFileSync(resolve(app, file), "utf8"))();
    const send = data => G.onmessage({data});
    const row = (id, width = 1) => ({id, kind:"track", width});
    const version = {seq:0, floor:1, outer:7, meanders:2, project:3, parameters:4, library:5, pours:6, others:"0,0"};
    const drc = (id, from, o = {}) => send({type:"drc", id, operation:"online", incremental:true, from, version, ...o});
    const results = () => posted.filter(m => m.type === "result").map(m => m.id);
    send({type:"reset", fields:{}, board:0});
    send({type:"document", index:0, fields:{id:"board", kind:"pcb"}, drawing:null});
    send({type:"items", index:0, rows:[row("a"), row("b"), row("c")]});
    // A runs; B waits behind it and is cancelled; its edit stays for C.
    send({type:"replace", rows:[row("a", 2)]}); drc(1, 10, {hold:true});
    send({type:"replace", rows:[row("b", 2)]}); drc(2, 11);
    send({type:"cancel", id:2});
    await flush(); gates.get(1)(); await flush();
    assert.deepEqual(results(), [1], "the running check replies; the cancelled queued check is skipped");
    send({type:"replace", rows:[row("c", 2)]}); drc(3, 12); await flush();
    assert.deepEqual(calls.map(c => c.id), [1, 3]);
    assert.deepEqual(calls[1], {id:3, from:11, ids:["b", "c"], order:"abc", encTris:0}, "the skipped check's edits and cursor carry over");
    // A check cancelled while it runs completes (the engine advances) but does not reply.
    send({type:"replace", rows:[row("a", 3)]}); drc(4, 13, {hold:true});
    await flush(); send({type:"cancel", id:4}); gates.get(4)(); await flush();
    drc(5, 14); await flush();
    assert.deepEqual(results(), [1, 3, 5]);
    assert.deepEqual(calls.at(-1), {id:5, from:14, ids:[], order:"abc", encTris:0});
    // Only online and batch checks consume the edits; a certificate build does not.
    send({type:"replace", rows:[row("b", 3)]}); drc(6, 14, {operation:"certificates"});
    send({type:"replace", rows:[row("c", 3)]}); drc(7, 15); await flush();
    assert.deepEqual(calls.at(-1), {id:7, from:14, ids:["b", "c"], order:"abc", encTris:0});
    // Undo of a delete and a list move: remove the changed rows and reinsert them at their positions.
    send({type:"remove", keys:["a", "c"]});
    send({type:"insert", index:0, rows:[row("c", 4)]});
    send({type:"insert", index:2, rows:[row("a", 4)]});
    send({type:"count", length:3});
    drc(8, 16); await flush();
    assert.deepEqual(calls.at(-1), {id:8, from:16, ids:["a", "c"], order:"cba", encTris:0});
    // The mirror's journal: each row as it was before the reader's last pass and as it is now, whatever
    // checks were skipped or cancelled in between; the versions of everything else are the editor's.
    const read = id => reads.find(e => e.id === id);
    assert.equal(read(1).sides, null, "a first reader has no position yet");
    assert.deepEqual(read(3).sides, [["b", 1, 2], ["c", 1, 2]], "the rows replaced since the reader's pass, as they were and as they are");
    assert.deepEqual(read(3).ids, ["b", "c"]);
    assert.deepEqual(read(3).ordered, [], "rows replaced in place keep the order");
    assert.deepEqual([read(4).moved, read(4).sides], [true, [["a", 2, 3]]]);
    assert.deepEqual([read(5).moved, read(5).sides], [false, []], "a check cancelled while it ran read its edit: the next has nothing to read");
    assert.deepEqual(read(7).sides, [["b", 2, 3], ["c", 2, 3]], "a certificate build does not move the reader");
    assert.deepEqual(read(8).sides, [["a", 3, 4], ["c", 3, 4]], "rows removed and reinserted: as they were before the removal");
    assert.equal(read(8).ordered, null, "rows taken out and put back: the order is not known to have held");
    assert.deepEqual({...read(8).versions, seq:0}, {...version, outer:5}, "the editor's versions, stored length-tuning records left out");
    assert.equal(read(8).other, null, "another document is not in this journal");
    // A removed row is absent now; an added one was absent before.
    send({type:"remove", keys:["b"]}); send({type:"append", rows:[row("d", 5)]}); send({type:"replace", rows:[row("c", 6)]}); send({type:"replace", rows:[row("c", 7)]});
    drc(9, 17, {version:{...version, outer:8}}); await flush();
    assert.deepEqual(read(9).sides, [["b", 3, null], ["c", 4, 7], ["d", null, 5]]);
    assert.deepEqual(read(9).ordered, ["d"], "a row removed, one added at the end");
    assert.equal(read(9).versions.outer, 6);
    assert.equal(posted.filter(m => m.error).length, 0);
    // A new mirror starts the journal afresh: an earlier position cannot be read from it.
    const before = position;
    send({type:"reset", fields:{}, board:0});
    send({type:"document", index:0, fields:{id:"board", kind:"pcb"}, drawing:null});
    send({type:"items", index:0, rows:[row("a"), row("b")]});
    position = before; drc(10, null); await flush();
    assert.deepEqual([read(10).sides, read(10).versions.outer], [null, 5], "the reader's old position is before the new mirror's floor");
    // Cancelling a queued report/batch DRC request with a full enclosure MUST retain the uploaded
    // triangle mesh so a follow-up cached request on the same mirror still resolves it.
    const tris = new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const encKey = "d1|0,0,0|0|9";
    drc(11, null, {operation:"batch", hold:true});
    drc(12, null, {operation:"report", enclosure:{tris, key:encKey, name:"box.step", offset:[0, 0, 0], rz:0, gap:0.5}});
    send({type:"cancel", id:12});
    drc(13, null, {operation:"report", enclosure:{cached:true, key:encKey, name:"box.step", offset:[0, 0, 0], rz:0, gap:0.5}});
    await flush(); gates.get(11)(); await flush();
    assert.equal(calls.at(-1).id, 13);
    assert.equal(calls.at(-1).encTris, 9, "cancelled queued DRC still caches uploaded enclosure tris for the next cached request");
    console.log("worker queue: cancelled queued check skipped, running check discarded, edits and cursor carried over, rows reinserted in order, journal read from a reader's own position, enclosure cache preserved");
  } finally {Object.assign(G, saved);}
}

// The editor-side client, with a recorded worker and recorded timers.
async function client() {
  const G = globalThis;
  G.WaffleSchAppearance = {singleNegation:() => true}; // (a preference the client sends with a request)
  for (const file of ["prefs-theme-i18n/i18n.js", "loader-workers/job-host.js"]) require(resolve(app, "shell", file));
  for (const file of ["kernel/geometry/copper.js", "packages/drc/finding-table.js", "packages/pcb-pours/live-pour-client.js"]) new Function(readFileSync(resolve(app, file), "utf8"))();
  const timers = new Map(), realSet = G.setTimeout, realClear = G.clearTimeout;
  let n = 0;
  G.setTimeout = (fn, ms) => {timers.set(++n, {fn, ms}); return n;};
  G.clearTimeout = id => timers.delete(id);
  const fire = ms => {for (const [id, t] of timers) if (t.ms === ms) {timers.delete(id); t.fn(); return true;} return false;};
  // The wait of what is held (holdings-host.js), whatever is left of it, over.
  const realNow = performance.now.bind(performance);
  let later = 0;
  const rest = () => {const wait = [...timers].find(([, t]) => t.ms > 20000 && t.ms <= 30000); later += 30000; timers.delete(wait?.[0]); wait?.[1].fn(); return !!wait;};
  performance.now = () => realNow() + later;
  const workers = [];
  const factory = () => {
    const w = {posted:[], terminated:0, postMessage(m) {this.posted.push(m);}, terminate() {this.terminated++;}};
    workers.push(w);
    return w;
  };
  const project = {documents:[], library:[]}, doc = {id:"board", kind:"pcb", items:[{id:"a", kind:"track"}]};
  project.documents.push(doc);
  const has = ms => [...timers.values()].some(t => t.ms === ms);
  const started = w => w.onmessage({data:{type:"started", id:w.posted.filter(m => m.type === "drc").at(-1).id}});
  const reply = (w, result = {}) => {
    const id = w.posted.filter(m => m.type === "drc").at(-1).id;
    w.onmessage({data:{type:"result", id, result}});
  };
  try {
    let keep = true;
    const c = WaffleLivePourClient.create(factory, null, () => keep);
    const check = operation => c.check(doc, new Map(), project, {}, () => true, {operation});
    // A reply arms the idle timer; an owner that keeps the worker survives it.
    let p = check("online");
    await flush();
    // Its hung-worker limit starts when the worker starts it, after any Manual DRC ahead of it.
    assert.ok(has(90000 + 180000) && !has(90000), "a queued online check may wait behind a Manual DRC");
    started(workers[0]);
    assert.ok(has(90000) && !has(90000 + 180000), "a started online check has its own limit");
    reply(workers[0]); await p;
    assert.ok(rest()); assert.equal(workers[0].terminated, 0, "a kept worker is not retired when idle");
    assert.ok(rest(), "a kept worker is asked again after another idle period");
    // A newer check cancels the active one; the worker is not terminated.
    p = assert.rejects(check("online"), e => e.cancelled === true); await flush();
    const q = check("online"); await flush();
    await p;
    assert.equal(workers[0].posted.filter(m => m.type === "cancel").length, 1);
    reply(workers[0]); await q;
    // cancel() posts a cancel and keeps the worker.
    p = assert.rejects(check("batch"), e => e.cancelled === true); await flush();
    started(workers[0]);
    assert.ok(has(180000), "a manual check has a longer timeout");
    c.cancel();
    await p;
    assert.equal(workers.length, 1); assert.equal(workers[0].terminated, 0);
    // A hung worker is terminated by its timeout.
    p = assert.rejects(check("online"), e => e.hung === true && /stopped responding/.test(e.message)); await flush();
    started(workers[0]);
    assert.ok(fire(90000));
    await p;
    assert.equal(workers[0].terminated, 1);
    // Without its owner, the idle worker is retired.
    p = check("online"); await flush();
    reply(workers[1]); await p;
    keep = false;
    assert.ok(rest()); assert.equal(workers[1].terminated, 1, "an idle worker nobody keeps is retired");
    // A worker that cannot start is reported as unavailable, and the same client's next check tries again. After the
    // second start that failed in a row nothing is started until the user asks for it (again).
    let told = 0;
    const offFault = WaffleFaults.on(({stopped}) => { if (stopped) told++; });
    let blocked = true;
    const before = workers.length, later = WaffleLivePourClient.create(() => blocked ? null : factory());
    const retry = () => later.check(doc, new Map(), project, {}, () => true, {operation:"online"});
    await assert.rejects(retry(), e => e.unavailable === true);
    await assert.rejects(retry(), e => e.code === "service-failed" && /The board worker could not start/.test(e.message));
    assert.equal(workers.length, before);
    blocked = false;
    await assert.rejects(retry(), e => e.code === "service-failed"); await flush();
    assert.deepEqual([workers.length, told], [before, 1]);
    offFault();
    later.again();
    p = retry(); await flush();
    assert.equal(workers.length, before + 1, "the next check starts the worker");
    assert.ok(workers.at(-1).posted.some(m => m.type === "reset"), "a worker started on retry receives the whole board");
    reply(workers.at(-1)); await p;
    // Enclosure cache key is only committed after {type:"drc"} is actually posted to the worker:
    // if still() turns false before post(), the next request must still send full tris (not cached:true).
    const journal = {
      projectDocumentVersions: () => [{seq:1, floor:0, outer:0, pours:0, project:0, library:0, parameters:0, items:0}],
      orderedItemChanges: () => ({change:{ids:new Set(), items:new Map()}, append:[]})
    };
    const enc = {name:"case.step", digest:"enc-digest", tris:new Float64Array([0, 0, 0, 2, 0, 0, 0, 2, 0]), offset:[0, 0, 0], rz:0, gap:0.5};
    const cEnc = WaffleLivePourClient.create(factory, null, () => true);
    const pWarm = cEnc.check(doc, new Map(), project, journal, () => true, {operation:"online"});
    await flush();
    const wEnc = workers.at(-1);
    reply(wEnc); await pWarm;
    // Race: still() returns true during drive() (while deltas are sent), then false right before post({type:"drc"}).
    let stillCalls = 0;
    const pAborted = assert.rejects(
      cEnc.check(doc, new Map(), project, journal, () => (++stillCalls <= 2), {operation:"report", enclosure:enc}),
      e => e.cancelled === true
    );
    await pAborted;
    const postedBefore = wEnc.posted.filter(m => m.type === "drc");
    assert.equal(postedBefore.length, 1, "aborted request never posted {type:'drc'}");
    const pFull = cEnc.check(doc, new Map(), project, journal, () => true, {operation:"report", enclosure:enc});
    await flush();
    const drcFull = wEnc.posted.filter(m => m.type === "drc").at(-1);
    assert.ok(!drcFull.enclosure?.cached && drcFull.enclosure?.tris?.length === 9,
      "follow-up request after pre-post abort sends full enclosure tris, not cached:true");
    reply(wEnc); await pFull;
    // Once posted, the next incremental request on the warm mirror uses cached:true.
    const pCached = cEnc.check(doc, new Map(), project, journal, () => true, {operation:"report", enclosure:enc});
    await flush();
    const drcCached = wEnc.posted.filter(m => m.type === "drc").at(-1);
    assert.equal(drcCached.enclosure?.cached, true, "subsequent request reuses cached enclosure after successful post");
    reply(wEnc); await pCached;
    cEnc.close();
    console.log("client: superseded and cancelled checks keep the worker, kept worker survives idle, hung worker times out, unavailable worker reported and retried, enclosure encKey commits only on post");
  } finally {G.setTimeout = realSet; G.clearTimeout = realClear;}
}

// Incremental worker checks against a fresh worker's full check.
function differential() {
  const harness = resolve(__dirname, "support/drc-differential.cjs");
  const runs = [
    [{UNDODEL:"1", STRICT:"1"}, "1"], [{SCH:"1", STRICT:"1"}, "1"], [{SCH:"1", STRICT:"1", SCOPED:"1"}, "2"],
    [{EXTRA:"1", ORDER:"1"}, "1", "40"], [{EXTRA:"1", SCOPED:"1"}, "101", "30"],
    // As the editor: partial replies filled from held findings, and a Manual DRC after every third step.
    [{MANUAL:"1", EXTRA:"1", ORDER:"1"}, "3", "40"], [{MANUAL:"1", UNDODEL:"1", STRICT:"1"}, "1"], [{MANUAL:"1", BOARD:"bench", EXTRA:"1", ORDER:"1"}, "7", "30"],
    // Rules scoped by a net name, a room, a designator and a distance from a part, with edits that move
    // those scopes' answers: the mirror's own journal says what changed, and the scope table what follows.
    [{BOARD:"bench", SCOPES:"1", SCOPED:"1", EXTRA:"1", ORDER:"1"}, "11", "40"], [{MANUAL:"1", BOARD:"bench", SCOPES:"1", ORDER:"1"}, "12", "40"],
    // As the editor, which takes Un-Routed Net from its own connectivity: through edits, undo, redo, refills and
    // Manual DRC seeds, the worker keeps none and the editor's equal a fresh worker's.
    [{UNROUTED:"1", MANUAL:"1", EXTRA:"1"}, "3", "40"], [{UNROUTED:"1", MANUAL:"1", UNDODEL:"1", STRICT:"1"}, "1"], [{UNROUTED:"1", MANUAL:"1", BOARD:"bench"}, "7", "30"],
  ];
  for (const [env, seed, steps = "30"] of runs) {
    const label = JSON.stringify(env) + " seed " + seed;
    let out;
    try {out = execFileSync(process.execPath, [harness, root, seed, steps], {env:{...process.env, ...env}, encoding:"utf8", stdio:["ignore", "pipe", "pipe"]});}
    catch (e) {assert.fail(label + ": " + (e.stdout || e.message));}
    assert.doesNotMatch(out, /FAIL/, label);
    console.log("differential " + label + ": " + out.trim().split("\n").at(-1).slice(0, 160));
  }
}

// End-to-end client + live-pour-worker + real WaffleDRCWorker cancel-queued-enclosure regression.
async function enclosureCancelEndToEnd() {
  const G = globalThis;
  const saved = {
    postMessage: G.postMessage, onmessage: G.onmessage,
    WaffleDRCWorker: G.WaffleDRCWorker, WaffleSignals: G.WaffleSignals,
    WaffleDRCOnline: G.WaffleDRCOnline, WaffleDRCFixes: G.WaffleDRCFixes,
    WaffleRules: G.WaffleRules
  }, savedPrefsSlot = G.WaffleKernelHost.get("prefs");
  const seenEnc = [];
  let holdResolve = null, holdCalls = 0;
  try {
    G.WaffleSignals = {attach() {}};
    G.WaffleDRCOnline = {create: () => ({update: () => ({complete:true, violations:[]}), seed: () => [], seeded: () => true, wantsStore: () => false})};
    G.WaffleDRCFixes = {EXTRA:{}, extras: () => ({}), checks: () => [], augment() {}};
    G.WaffleRules = {stored: () => ({list:[]}), defaults: () => ({list:[]}), compiled: () => ({}), checkSelected: () => false,
      kit: {featureTable: () => ({key() {}, prune() {}, of() {}})},
      *checkBoardSteps(doc, defs, rules, opts) {
        seenEnc.push({op: opts.enclosure ? "enc" : "none", tris: opts.enclosure?.tris?.length || 0, name: opts.enclosure?.name || null});
        return {violations:[], rules:[], total:0, stats:{}, notes:[]};
      }
    };
    new Function(readFileSync(resolve(app, "packages/drc/drc-worker.js"), "utf8"))();
    // Hold the first check (operation:"certificates") so req 2 (full tris) is queued and cancelled before running.
    const realCheck = G.WaffleDRCWorker.check;
    G.WaffleDRCWorker = {
      ...G.WaffleDRCWorker,
      async check(project, doc, defs, request, changes, stopped) {
        if (request.operation === "certificates" && ++holdCalls === 1) {
          await new Promise(r => { holdResolve = r; });
          return {};
        }
        return realCheck(project, doc, defs, request, changes, stopped);
      }
    };
    let workerOnMessage = null;
    const bridge = {
      onmessage: null,
      postMessage(m) { queueMicrotask(() => workerOnMessage?.({data: m})); },
      terminate() {}
    };
    G.postMessage = data => queueMicrotask(() => bridge.onmessage?.({data}));
    new Function(readFileSync(resolve(app, "packages/pcb-pours/live-pour-worker.js"), "utf8"))();
    workerOnMessage = G.onmessage;

    const project = {documents:[], library:[]}, doc = {id:"b-enc", kind:"pcb", items:[{id:"a", kind:"track"}]};
    project.documents.push(doc);
    const journal = {
      projectDocumentVersions: () => [{seq:1, floor:0, outer:0, pours:0, project:0, library:0, parameters:0, items:0}],
      orderedItemChanges: () => ({change:{ids:new Set(), items:new Map()}, append:[]})
    };
    const enc = {name:"housing.step", digest:"abc123", tris:new Float64Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), offset:[0, 0, 0], rz:0, gap:0.5};
    const c = WaffleLivePourClient.create(() => bridge, null, () => true);
    const p1 = assert.rejects(c.check(doc, new Map(), project, journal, () => true, {operation:"certificates", preferences:{}}), e => e.cancelled === true);
    await flush(); await flush();
    assert.ok(holdResolve, "req 1 is holding inside the worker");
    const p2 = assert.rejects(c.check(doc, new Map(), project, journal, () => true, {operation:"report", enclosure:enc, preferences:{}}), e => e.cancelled === true);
    await flush();
    const p3 = c.check(doc, new Map(), project, journal, () => true, {operation:"report", enclosure:enc, preferences:{}});
    await flush();
    holdResolve();
    await p1; await p2;
    const r3 = await p3;
    assert.ok(r3?.result, "req 3 completed");
    assert.deepEqual(seenEnc, [{op:"enc", tris:9, name:"housing.step"}],
      "req 3 cached enclosure resolves full tris uploaded by cancelled queued req 2");
    c.close();
    console.log("enclosure cancel end-to-end: real WaffleDRCWorker preserves enclosure cache across cancelled queued DRC");
  } finally { Object.assign(G, saved); G.WaffleKernelHost.provide("prefs", savedPrefsSlot); }
}

// WaffleDRCWorker prefs lifecycle: single prefsService (no version churn across repeated checks)
// and restoration of any pre-existing in-process "prefs" provider.
async function drcWorkerPrefsLifecycle() {
  const G = globalThis, H = G.WaffleKernelHost;
  const saved = {
    WaffleDRCWorker: G.WaffleDRCWorker, WaffleSignals: G.WaffleSignals,
    WaffleDRCOnline: G.WaffleDRCOnline, WaffleDRCFixes: G.WaffleDRCFixes,
    WaffleRules: G.WaffleRules
  }, savedPrefsSlot = H.get("prefs");
  try {
    const seen = [];
    G.WaffleSignals = {attach() {}};
    G.WaffleDRCOnline = {create: () => ({update: () => ({complete:true, violations:[]}), seed: () => [], seeded: () => true, wantsStore: () => false})};
    G.WaffleDRCFixes = {EXTRA:{}, extras: () => ({}), checks: () => { seen.push(H.pref("checks.courtyard", false)); return []; }, augment() {}};
    G.WaffleRules = {stored: () => ({list:[]}), defaults: () => ({list:[]}), compiled: () => ({}), checkSelected: () => false,
      kit: {featureTable: () => ({key() {}, prune() {}, of() {}})}};
    new Function(readFileSync(resolve(app, "packages/drc/drc-worker.js"), "utf8"))();
    const project = {documents:[], library:[]}, doc = {id:"b-pref", kind:"pcb", items:[]};

    // 1. Real worker (slot starts null): installs prefsService once, zero version churn across checks.
    H.provide("prefs", null);
    const v0 = H.version("prefs");
    await G.WaffleDRCWorker.check(project, doc, new Map(), {operation:"extra", extra:"courtyard", preferences:{"checks.courtyard": true}}, {});
    const v1 = H.version("prefs"), installed = H.get("prefs");
    assert.equal(v1, v0 + 1, "first check installs prefsService once");
    await G.WaffleDRCWorker.check(project, doc, new Map(), {operation:"extra", extra:"courtyard", preferences:{"checks.courtyard": false}}, {});
    await G.WaffleDRCWorker.check(project, doc, new Map(), {operation:"extra", extra:"courtyard", preferences:{"checks.courtyard": true}}, {});
    assert.equal(H.version("prefs"), v1, "repeated checks do not bump version('prefs')");
    assert.strictEqual(H.get("prefs"), installed, "same prefsService stays installed");
    assert.deepEqual(seen, [true, false, true], "each check reads its own request.preferences");

    // 2. In-process caller with pre-existing "prefs" provider: restored after normal completion and after throw.
    const hostPrefs = {get: (k, fb) => k === "checks.courtyard" ? "host" : fb};
    H.provide("prefs", hostPrefs);
    seen.length = 0;
    await G.WaffleDRCWorker.check(project, doc, new Map(), {operation:"extra", extra:"courtyard", preferences:{"checks.courtyard": true}}, {});
    assert.deepEqual(seen, [true], "check sees request.preferences during run");
    assert.strictEqual(H.get("prefs"), hostPrefs, "pre-existing in-process prefs provider is restored");
    assert.equal(H.pref("checks.courtyard", false), "host");

    G.WaffleDRCFixes.checks = () => { throw Error("boom"); };
    await assert.rejects(G.WaffleDRCWorker.check(project, doc, new Map(), {operation:"extra", extra:"courtyard", preferences:{"checks.courtyard": false}}, {}), /boom/);
    assert.strictEqual(H.get("prefs"), hostPrefs, "pre-existing in-process prefs provider is restored even on throw");
    console.log("drc-worker prefs lifecycle: zero version churn in worker and clean in-process restoration");
  } finally { Object.assign(G, saved); H.provide("prefs", savedPrefsSlot); }
}

// Issue #727: real client + real worker bundle part-nudge Net Antennae parity when part pads omit pinNets or inherit footprint pad.net.
async function antennaePartNudgeWorker() {
  const {appFileFrom} = require(resolve(root, "tests/support/app-source-paths.cjs"));
  const {thread} = require("../support/packed-mirror.cjs");
  const G = globalThis, savedDoc = G.document, savedJournal = G.WaffleJournal;
  delete G.WaffleJournal;
  new Function(readFileSync(resolve(app, "translator-worker-modules.js"), "utf8"))();
  for (const file of [...WaffleTranslatorWorkerModules["polygon-pour"], "journal.js", "undo-store.js", "finding-table.js", "live-pour-client.js"])
    require(appFileFrom(app, file));
  require(resolve(app, "drc-worker-source.js"));
  const U = WaffleUndoStore, J = WaffleJournal;
  G.document = {baseURI: "https://waffle.test/app/index.html"};
  const workers = [], sent = [];
  const port = () => {
    const worker = thread(`
      const {parentPort,workerData} = require("node:worker_threads");
      globalThis.postMessage = msg => parentPort.postMessage(msg);
      new Function("require","module",workerData)();
      parentPort.on("message",data => globalThis.onmessage({data}));
    `, {later: true, workerData: WaffleDRCWorkerSource});
    workers.push(worker);
    const p = {postMessage(data) { sent.push(data.type); worker.postMessage(data); }, terminate: () => worker.terminate()};
    worker.on("message", data => p.onmessage?.({data}));
    worker.on("error", error => p.onerror?.(error));
    return p;
  };
  const ant = r => (r.violations || []).filter(v => v.type === "netAntennae").map(v => JSON.stringify([v.id, v.end, v.at, v.title])).sort();
  const ask = (client, doc, defs, project) => {
    const version = J.documentVersions(doc, project, true);
    const outer = [version.floor, version.outer, version.project, version.parameters, version.library].join("/");
    return client.check(doc, defs, project, J, () => true, {operation: "online", version, outer, preferences: {}, checkPours: true, seedOnline: true, budget: 30});
  };
  try {
    const conn = {
      id: "conn4-w", name: "CONN4", pins: [],
      footprint: {
        name: "CONN4", courtyard: [-1, -1, 9, 1], shapes: [],
        pads: [
          {number: "1", x: 0, y: 0, w: 1.2, h: 1.2, shape: "rect", layer: "Top"},
          {number: "2", x: 2.54, y: 0, w: 1.2, h: 1.2, shape: "rect", layer: "Top"},
          {number: "3", x: 5.08, y: 0, w: 1.2, h: 1.2, shape: "rect", layer: "Top"},
          {number: "4", x: 7.62, y: 0, w: 1.2, h: 1.2, shape: "rect", layer: "Top", net: "SHIELD"}
        ]
      }
    };
    for (const large of [false, true]) {
      const project = Waffle.project("Ant727Worker"), doc = project.documents.find(d => d.kind === "pcb");
      doc.outline = [[0, 0], [80, 0], [80, 60], [0, 60]];
      project.library.push(conn);
      const defs = new Map(project.library.map(d => [d.id, d]));
      if (large) {
        for (let k = 0; k < 70; k++) {
          doc.items.push(
            {id: "vg" + k, kind: "via", x: 5 + k * .9, y: 50, diameter: .5, drill: .25, layer: "Multi", net: "GND"},
            {id: "vu" + k, kind: "via", x: 5 + k * .9, y: 52, diameter: .5, drill: .25, layer: "Multi", net: ""},
            {id: "vs" + k, kind: "via", x: 5 + k * .9, y: 54, diameter: .5, drill: .25, layer: "Multi", net: "SHIELD"}
          );
        }
      }
      const part = {id: "j1", kind: "part", def: "conn4-w", ref: "J1", x: 20, y: 20, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "VCC"}};
      doc.items.push(
        part,
        {id: "pu", kind: "pad", layer: "Top", number: "1", net: "", x: 26.08, y: 30, w: 1, h: 1, shape: "rect"},
        {id: "ps", kind: "pad", layer: "Top", number: "1", net: "SHIELD", x: 28.62, y: 30, w: 1, h: 1, shape: "rect"},
        {id: "tu", kind: "track", layer: "Top", width: .25, net: "", points: [[26.08, 20], [26.08, 30]]},
        {id: "ts", kind: "track", layer: "Top", width: .25, net: "SHIELD", points: [[28.62, 20], [28.62, 30]]}
      );
      WaffleSignals.attach(project);
      const H = [], F = [];
      U.reset(); U.mark(project); J.touch(project); J.sync(project);
      const persistent = WaffleLivePourClient.create(port);
      const freshAnt = async () => { const c = WaffleLivePourClient.create(port); try { return ant(await ask(c, doc, defs, project)); } finally { c.close(); } };
      try {
        const init = await ask(persistent, doc, defs, project);
        assert.equal(ant(init).length, 2, "large=" + large + ": two stubs initially");
        assert.deepEqual(ant(init), await freshAnt(), "large=" + large + ": initial parity");
        sent.length = 0;
        U.checkpoint(H, F, U.mark(project)); part.x += 1; J.record(project);
        const nudged = await ask(persistent, doc, defs, project);
        assert.ok(!sent.includes("reset"), "large=" + large + ": nudge used delta transport");
        assert.equal(nudged.mode, "incremental", "large=" + large + ": online DRC stayed incremental");
        assert.deepEqual(ant(nudged), [], "large=" + large + ": both Net Antennae cleared after nudge");
        assert.deepEqual(ant(nudged), await freshAnt(), "large=" + large + ": parity after nudge");
        sent.length = 0;
        assert.ok(U.jump(H, F, U.mark(project), -1));
        const undone = await ask(persistent, doc, defs, project);
        assert.ok(!sent.includes("reset"), "large=" + large + ": undo used delta transport");
        assert.equal(ant(undone).length, 2, "large=" + large + ": both Net Antennae restored after undo");
        assert.deepEqual(ant(undone), await freshAnt(), "large=" + large + ": parity after undo");
      } finally { persistent.close(); U.reset(); }
    }
    console.log("antennae part-nudge worker (#727): omitted pinNets and footprint pad.net stay in parity across nudge and undo (small and >64 nets)");
  } finally {
    if (savedDoc === undefined) delete G.document; else G.document = savedDoc;
    if (savedJournal === undefined) delete G.WaffleJournal; else G.WaffleJournal = savedJournal;
    for (const w of workers) w.terminate();
  }
}

require("../support/async-suite.cjs")(async () => {
  await queue();
  await client();
  await enclosureCancelEndToEnd();
  await drcWorkerPrefsLifecycle();
  await antennaePartNudgeWorker();
  differential();
});
