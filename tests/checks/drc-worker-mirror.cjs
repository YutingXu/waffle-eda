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
  const G = globalThis, posted = [], calls = [], gates = new Map();
  const saved = {postMessage:G.postMessage, onmessage:G.onmessage, WaffleDRCWorker:G.WaffleDRCWorker};
  G.postMessage = m => posted.push(m);
  G.WaffleDRCWorker = {async check(project, doc, defs, request, changes, stopped) {
    calls.push({id:request.id, from:request.from, ids:[...changes.ids].sort(), order:doc.items.map(i => i.id).join("")});
    if (request.hold) await new Promise(r => gates.set(request.id, r));
    return {stopped:stopped()};
  }, forget() {}};
  try {
    new Function(readFileSync(resolve(app, "packages/pcb-pours/live-pour-worker.js"), "utf8"))();
    const send = data => G.onmessage({data});
    const row = (id, width = 1) => ({id, kind:"track", width});
    const drc = (id, from, o = {}) => send({type:"drc", id, operation:"online", incremental:true, from, ...o});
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
    assert.deepEqual(calls[1], {id:3, from:11, ids:["b", "c"], order:"abc"}, "the skipped check's edits and cursor carry over");
    // A check cancelled while it runs completes (the engine advances) but does not reply.
    send({type:"replace", rows:[row("a", 3)]}); drc(4, 13, {hold:true});
    await flush(); send({type:"cancel", id:4}); gates.get(4)(); await flush();
    drc(5, 14); await flush();
    assert.deepEqual(results(), [1, 3, 5]);
    assert.deepEqual(calls.at(-1), {id:5, from:14, ids:[], order:"abc"});
    // Only online and batch checks consume the edits; a certificate build does not.
    send({type:"replace", rows:[row("b", 3)]}); drc(6, 14, {operation:"certificates"});
    send({type:"replace", rows:[row("c", 3)]}); drc(7, 15); await flush();
    assert.deepEqual(calls.at(-1), {id:7, from:14, ids:["b", "c"], order:"abc"});
    // Undo of a delete and a list move: remove the changed rows and reinsert them at their positions.
    send({type:"remove", keys:["a", "c"]});
    send({type:"insert", index:0, rows:[row("c", 4)]});
    send({type:"insert", index:2, rows:[row("a", 4)]});
    send({type:"count", length:3});
    drc(8, 16); await flush();
    assert.deepEqual(calls.at(-1), {id:8, from:16, ids:["a", "c"], order:"cba"});
    console.log("worker queue: cancelled queued check skipped, running check discarded, edits and cursor carried over, rows reinserted in order");
  } finally {Object.assign(G, saved);}
}

// The editor-side client, with a recorded worker and recorded timers.
async function client() {
  const G = globalThis;
  for (const file of ["packages/pcb-pours/live-pour-client.js"]) new Function(readFileSync(resolve(app, file), "utf8"))();
  const timers = new Map(), realSet = G.setTimeout, realClear = G.clearTimeout;
  let n = 0;
  G.setTimeout = (fn, ms) => {timers.set(++n, {fn, ms}); return n;};
  G.clearTimeout = id => timers.delete(id);
  const fire = ms => {for (const [id, t] of timers) if (t.ms === ms) {timers.delete(id); t.fn(); return true;} return false;};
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
    assert.ok(fire(30000)); assert.equal(workers[0].terminated, 0, "a kept worker is not retired when idle");
    assert.ok(has(30000), "a kept worker is asked again after another idle period");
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
    assert.ok(fire(30000)); assert.equal(workers[1].terminated, 1, "an idle worker nobody keeps is retired");
    // A worker that cannot start is reported as unavailable, and the same client's next check starts one.
    let blocked = true;
    const before = workers.length, later = WaffleLivePourClient.create(() => blocked ? null : factory());
    const retry = () => later.check(doc, new Map(), project, {}, () => true, {operation:"online"});
    await assert.rejects(retry(), e => e.unavailable === true);
    await assert.rejects(retry(), e => e.unavailable === true);
    assert.equal(workers.length, before);
    blocked = false;
    p = retry(); await flush();
    assert.equal(workers.length, before + 1, "the next check starts the worker");
    assert.ok(workers.at(-1).posted.some(m => m.type === "reset"), "a worker started on retry receives the whole board");
    reply(workers.at(-1)); await p;
    console.log("client: superseded and cancelled checks keep the worker, kept worker survives idle, hung worker times out, unavailable worker reported and retried");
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

(async () => {
  await queue();
  await client();
  differential();
})().catch(e => {console.error(e); process.exitCode = 1;});
