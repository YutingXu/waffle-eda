"use strict";
// The page's driver of kernel jobs (app/shell/loader-workers/job-host.js) on real threads, with each fault a worker
// can have. Whatever happens, a job ends once, its workers end with it, and the page computes nothing.
const assert = require("node:assert/strict");
const threads = require("../support/worker-threads.cjs"), {setFlagsFromString} = require("node:v8"), {runInNewContext} = require("node:vm");
let refuse = () => false;
const page = threads.install({refuse: text => refuse(text)});
const {setTimeout: wait} = globalThis;
globalThis.setTimeout = (fn, ms, ...rest) => wait(fn, ms >= 1000 ? ms / 40 : ms, ...rest); // 4 s and 15 s of patience in 0.1 s and 0.375 s
require("../../app/shell/loader-workers/worker-pool.js");
require("../../app/kernel/jobs/jobs.js");
const spans = [];
globalThis.WaffleDiagnostics = {performance: {queue: (...name) => { const log = [name.join(" ")]; spans.push(log); return {start: () => log.push("start"), ready: () => log.push("ready"), end: how => log.push(how)}; }}};
require("../../app/shell/loader-workers/job-host.js");
const J = WaffleJobs, T = WaffleTrace, H = WaffleJobHost;

const ONCE = [], UP = `self.postMessage({type: "ready"});`;
const good = `self.onmessage = ({data: {id, work, job}}) => {
  if (job.x < 0) { self.postMessage({type: "error", id, message: "negative"}); return; }
  self.postMessage({type: "progress", id, value: {phase: work}}); self.postMessage({type: "result", id, value: {x: job.x + 1}}); };`;
const at = (x, fault) => good.replace("if (job.x < 0)", `if (job.x === ${x}) { ${fault}; return; }\n  if (job.x < 0)`);
const SOURCES = {
  good: good + UP, slow: at(2, "const t = Date.now(); while (Date.now() - t < 700); self.postMessage({type: 'result', id, value: {x: 3}})") + UP,
  silent: "0;", throws: "throw Error('no');",
  dies: at(2, "self.stopThread()") + UP, rubbish: at(2, "self.postMessage('?')") + UP, empty: at(2, `self.postMessage({type: "result", id})`) + UP, stranger: at(2, `self.postMessage({type: "result", id: 999, value: {x: 1}})`) + UP
};
J.work({id: "add", owner: "test", compute() { throw Error("The page computed."); }});
function* body(list) {
  const out = [];
  for (const [i, x] of list.entries()) {
    yield {progress: {done: i, total: list.length}};
    try { out.push((yield {work: "add", input: {x}}).x); } catch (e) { out.push(e.message); }
  }
  return out;
}
const kind = (id, blob, file = "none.js") => J.kind({id, owner: "test", run: body, worker: {source: () => SOURCES[typeof blob === "function" ? blob() : blob], file}});
kind("good", "good"); kind("slow", "slow"); kind("dies twice", "dies"); kind("rubbish twice", "rubbish"); kind("nothing starts", "throws");
for (const name of ["dies", "rubbish", "empty", "stranger"]) kind(name + " once", () => ONCE.pop() || "good");
// The packaged file here is the real solver file; its cores answer only their own works, so "add" is an error reply.
kind("silent", "silent", "packages/thermal/thermal-worker.js"); kind("throws", "throws", "packages/thermal/thermal-worker.js"); kind("silent both ways", "silent", "shared/engineering-constants/electrical-material.js");
const settled = handle => Promise.race([handle.done.then(({value, revision}) => ({value, revision}), error => ({error: error.message, cancelled: !!error.cancelled})), new Promise(give => wait(give, 10000, "never ended").unref())]);
const quiet = label => { assert.deepEqual(T.openSpans(), [], label + ": nothing left open"); assert.equal(page.alive(), 0, label + ": no worker left"); };

(async () => {
  {
    const said = [], a = H.run("good", [1, 2, -1], {revision: 5});
    a.subscribe(p => said.push([p.done, p.total, p.detail?.phase || ""].join()));
    assert.deepEqual(await settled(a), {value: [2, 3, "negative"], revision: 5}, "a solver's own error is the body's to judge");
    assert.deepEqual(said, ["0,3,", "0,3,add", "1,3,", "1,3,add", "2,3,"]);
    assert.equal(page.started.length, 1, "one worker for the whole job");
    assert.match(T.tree(a.id), /^job good \(test, user\), done, \d+ ms, worker 1\n {2}request add \(test\) x2, done, \d+ ms\n {2}request add \(test\), failed, \d+ ms$/);
    assert.deepEqual(spans.pop(), ["analysis compute", "start", "ready", "completed"]);
    quiet("a run");
  }
  for (let k = 1; k <= 3; k++) { // cancel at every request
    const from = page.started.length, a = H.run("good", [1, 2, 3]);
    a.subscribe(p => { if (p.done === k - 1 && p.detail) a.cancel(); });
    assert.deepEqual(await settled(a), {error: "Cancelled.", cancelled: true});
    assert.equal(page.started[from].asked.length, k, "nothing is asked after the cancel at request " + k);
    a.cancel(); quiet("cancel at " + k);
  }
  {
    const early = H.run("good", [1]); early.cancel(); // before the worker is ready
    assert.equal((await settled(early)).cancelled, true); quiet("an early cancel");
    assert.deepEqual(spans.pop(), ["analysis compute", "cancelled"]);
    const a = H.run("good", [1, 2]), b = H.run("good", [5, 6]);
    a.cancel();
    assert.deepEqual([(await settled(a)).cancelled, (await settled(b)).value], [true, [6, 7]], "two runs do not touch each other");
    const c = H.run("good", [1], {key: "panel"}), d = H.run("good", [2], {key: "panel"});
    assert.deepEqual([(await settled(c)).cancelled, (await settled(d)).value], [true, [3]], "a new run with the same key takes over");
    quiet("two runs");
  }
  for (const fault of ["dies", "rubbish", "empty", "stranger"]) { // pop() gives the faulty source to the first worker only
    ONCE.push(fault);
    const from = page.started.length, a = H.run(fault + " once", [1, 2, 3]);
    assert.deepEqual((await settled(a)).value, [2, 3, 4], fault + " once: the same request in a new worker");
    assert.deepEqual(page.started.slice(from).map(w => w.asked.map(m => m.job.x)), [[1, 2], [2, 3]]);
    assert.match(T.tree(a.id), /lost 1/); quiet(fault + " once");
  }
  for (const fault of ["dies", "rubbish"]) {
    const from = page.started.length;
    assert.deepEqual(await settled(H.run(fault + " twice", [1, 2, 3])), {error: "The background worker for this analysis stopped twice.", cancelled: false}, "a tolerant body cannot finish without the lost part");
    assert.equal(page.started.length - from, 2); quiet(fault + " twice");
  }
  {
    const from = page.started.length, a = H.run("good", [() => 0]);
    assert.match((await settled(a)).error, /^The analysis could not be sent to its background worker: .*could not be cloned/, "an input that cannot be sent is not a failed solve");
    assert.equal(page.started.length - from, 2); quiet("not cloned");
  }
  for (const [name, starts] of [["silent", 2], ["throws", 2]]) {
    const from = page.started.length, a = H.run(name, [1, 2]), alive = [];
    a.subscribe(p => { if (p.done) alive.push(page.alive()); });
    const out = await settled(a);
    assert.deepEqual(alive, [1], name + ": the worker that lost the start is ended at once");
    assert.equal(out.value.length, 2, name + ": the packaged file answers"); assert.equal(page.started.length - from, starts); quiet(name);
  }
  for (const [name, starts] of [["nothing starts", 4], ["silent both ways", 4]]) {
    const from = page.started.length;
    assert.deepEqual(await settled(H.run(name, [1])), {error: "The background worker for this analysis did not start.", cancelled: false});
    assert.equal(page.started.length - from, starts, name + ": both ways, twice"); quiet(name);
  }
  {
    const from = page.started.length;
    assert.deepEqual(await settled(H.run("slow", [2])), {value: [3], revision: null}, "a solve may be silent for as long as it takes");
    assert.equal(page.started.length - from, 1); quiet("slow");
  }
  { // a run that ended keeps neither its input, nor what listened to it while its handle is still held
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc"), held = [], refs = {};
    const once = async (name, act) => {
      const input = [1, 2], heard = {}, a = H.run("good", input);
      a.subscribe(p => { heard.last = p; act(a, p); });
      refs[name + "'s listener"] = new WeakRef(heard);
      await settled(a); held.push(a);
    };
    const dropped = async () => { const input = [1, {}]; refs["last request"] = new WeakRef(input[1]); await settled(H.run("good", input)); };
    await once("finished run", () => {}); await once("cancelled run", (a, p) => p.done && queueMicrotask(a.cancel)); await dropped();
    for (const w of page.started) w.asked.length = 0; // the test's own record
    for (let i = 0; i < 5; i++) { await new Promise(next => wait(next, 20)); gc(); }
    assert.deepEqual(Object.keys(refs).filter(name => refs[name].deref()), [], "kept after the end"); assert.equal(held.length, 2); quiet("memory");
  }
  refuse = () => true;
  assert.equal((await settled(H.run("good", [1]))).error, "The background worker for this analysis did not start."); quiet("blocked");
  refuse = () => false;
  assert.deepEqual((await settled(H.run("good", [1]))).value, [2], "nothing is remembered as broken"); quiet("the end");
  await Promise.all(page.started.map(w => w.ended));
  page.restore(); globalThis.setTimeout = wait;
  console.log("job host: one worker per job, cancel, replacement, loss and start faults OK on " + page.started.length + " threads");
})().catch(error => { console.error(error); process.exit(1); });
