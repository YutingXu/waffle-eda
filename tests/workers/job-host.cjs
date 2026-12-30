"use strict";
// The page's driver of kernel jobs (app/shell/loader-workers/job-host.js) on real threads, with each fault a worker
// can have. Whatever happens, a job ends once, its workers end with it, and the page computes nothing.
const assert = require("node:assert/strict");
const threads = require("../support/worker-threads.cjs"), {setFlagsFromString} = require("node:v8"), {runInNewContext} = require("node:vm");
let refuse = () => false;
const page = threads.install({refuse: text => refuse(text)});
const {setTimeout: wait} = globalThis;
globalThis.setTimeout = (fn, ms, ...rest) => wait(fn, ms >= 1000 ? ms / 40 : ms, ...rest); // 4 s and 15 s of patience in 0.1 s and 0.375 s
require("../../app/kernel/model/layers.js"); // (A job carries what the page found out of the copper of an earlier build.)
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
  // Its answers are of what it was given; asked for 0 it stops, once it has said how far it is.
  told: `let given = [];
    self.onmessage = ({data: {type, id, part, job}}) => {
      if (type === "init") { if (part === "bad") { self.postMessage({type: "error", id, message: "No room."}); return; } given.push(part); self.postMessage({type: "more", id}); return; }
      for (let done = 1; done <= 3; done++) self.postMessage({type: "progress", id, value: {done}});
      if (job.x === 0 && given[0] === "first") { self.stopThread(); return; }
      if (job.x < 0) { self.postMessage({type: "error", id, message: "negative"}); return; }
      self.postMessage({type: "result", id, value: {x: given.join() + ":" + job.x}}); };` + UP,
  line: `const pause = ms => { const t = Date.now(); while (Date.now() - t < ms); };
    self.onmessage = ({data: {id, job: {x}}}) => {
      if (x === "hang") return;
      if (x === "slow") pause(150);
      if (x === "tells") for (let done = 1; done <= 6; done++) { pause(100); self.postMessage({type: "progress", id, value: {done}}); }
      if (x === "locked") { self.postMessage({type: "refused", id, message: "R1 is locked."}); return; }
      self.postMessage(x < 0 ? {type: "error", id, message: "negative", code: "bad-number"} : {type: "result", id, value: typeof x === "string" ? x : x && {x: x + 1}}); };` + UP,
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
const kind = (id, blob, file = "none.js") => J.kind({id, owner: "test", name: id === "told" ? "release" : "analysis", record: id === "told" ? "manufacturing" : "analysis", run: body, worker: {source: () => SOURCES[typeof blob === "function" ? blob() : blob], file}});
kind("good", "good"); kind("slow", "slow"); kind("told", "told"); kind("dies twice", "dies"); kind("rubbish twice", "rubbish"); kind("nothing starts", "throws");
for (const name of ["dies", "rubbish", "empty", "stranger"]) kind(name + " once", () => ONCE.pop() || "good");
// The packaged file here is the real solver file; its cores answer only their own works, so "add" is an error reply.
kind("silent", "silent", "packages/thermal/thermal-worker.js"); kind("throws", "throws", "packages/thermal/thermal-worker.js"); kind("silent both ways", "silent", "shared/engineering-constants/electrical-material.js");
const settled = handle => Promise.race([handle.done.then(({value, revision}) => ({value, revision}), error => ({error: error.message, cancelled: !!error.cancelled, ...(error.code === "worker-lost" && {code: error.code})})), new Promise(give => wait(give, 10000, "never ended").unref())]);
const quiet = label => { assert.deepEqual(T.openSpans(), [], label + ": nothing left open"); assert.equal(page.alive(), 0, label + ": no worker left"); };

require("../support/async-suite.cjs")(async () => {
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
    assert.deepEqual(await settled(H.run(fault + " twice", [1, 2, 3])), {error: "The analysis stopped: its background worker stopped twice. Nothing was changed. Try again.", cancelled: false, code: "worker-lost"}, "a tolerant body cannot finish without the lost part");
    assert.equal(page.started.length - from, 2); quiet(fault + " twice");
  }
  {
    const from = page.started.length, a = H.run("good", [() => 0]);
    assert.match((await settled(a)).error, /^The analysis could not be sent to its background worker: .*could not be cloned/, "an input that cannot be sent is not a failed solve");
    assert.equal(page.started.length - from, 2);
    // A kind of another name says and records that name.
    const at = spans.length;
    assert.match((await settled(H.run("told", [() => 0]))).error, /^The release could not be sent to its background worker: /);
    assert.equal(spans[at][0], "manufacturing compute"); quiet("not cloned");
  }
  for (const times of [1, 2]) { // an answer that the page cannot receive: its worker is lost
    const from = page.started.length, a = H.run("slow", [1, 2]);
    for (let n = 0; n < times; n++) {
      for (let i = 0; i < 2000 && !page.started[from + n]?.asked.some(m => m.job.x === 2); i++) await new Promise(give => wait(give, 5));
      page.started[from + n].onmessageerror({});
    }
    const out = await settled(a);
    if (times === 1) assert.deepEqual(out.value, [2, 3], "asked again in a new worker"); else assert.match(out.error, /stopped twice/);
    assert.equal(page.started.length - from, 2); quiet("an answer that cannot be received");
  }
  { // an input that is made for each ask, and handed over
    J.kind({id: "made", owner: "test", name: "import", record: "import", run: function* (make) { return (yield {work: "add", input: make}).x; }, worker: {source: () => SOURCES[ONCE.pop() || "good"]}});
    const made = [], give = () => { const bytes = new Uint8Array(8); made.push(bytes); return {job: {x: 2, bytes}, transfer: [bytes.buffer]}; };
    assert.equal((await settled(H.run("made", give))).value, 3); assert.deepEqual(made.splice(0).map(b => b.byteLength), [0], "the page holds no copy");
    ONCE.push("dies");
    assert.equal((await settled(H.run("made", async () => give()))).value, 3); assert.deepEqual(made.splice(0).map(b => b.byteLength), [0, 0], "made again for the second ask");
    ONCE.push("dies"); let from = page.started.length;
    assert.equal((await settled(H.run("made", () => { if (made.length) throw Error("The file has changed."); return give(); }))).error, "The file has changed.");
    assert.equal(page.started.length - from, 2); made.length = 0; quiet("an input that cannot be made again");
    let asked = 0; assert.equal((await settled(H.run("made", () => { asked++; throw Error("No file."); }))).error, "No file."); assert.equal(asked, 1, "its error is no lost worker"); quiet("an input that cannot be made");
    // Cancelled, or its worker lost, while it is made: what comes late is not sent.
    const late = [], slow = () => new Promise(resolve => late.push(() => resolve(give()))), asks = async n => { for (let i = 0; i < 2000 && late.length < n; i++) await new Promise(next => wait(next, 5)); };
    from = page.started.length; const stopped = H.run("made", slow); await asks(1); stopped.cancel(); late.shift()();
    assert.equal((await settled(stopped)).cancelled, true); assert.equal(page.started[from].asked.length, 0); quiet("cancelled while its input is made");
    from = page.started.length; const again = H.run("made", slow); await asks(1); page.started[from].onerror({}); await asks(2); late[0](); await new Promise(next => wait(next, 20));
    assert.deepEqual(page.started.slice(from).map(w => w.asked.length), [0, 0]); late[1]();
    assert.equal((await settled(again)).value, 3); assert.deepEqual(page.started.slice(from).map(w => w.asked.length), [0, 1]); quiet("lost while its input is made");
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
    assert.deepEqual(await settled(H.run(name, [1])), {error: "The analysis could not start its background worker. Reopen Waffle and try again.", cancelled: false});
    assert.equal(page.started.length - from, starts, name + ": both ways, twice"); quiet(name);
  }
  {
    const from = page.started.length;
    assert.deepEqual(await settled(H.run("slow", [2])), {value: [3], revision: null}, "a solve may be silent for as long as it takes");
    assert.equal(page.started.length - from, 1); quiet("slow");
  }
  { // a session: one worker for its runs, told once what they all read
    const inits = w => w.asked.filter(m => m.type === "init").map(m => m.part), from = page.started.length, workers = () => page.started.slice(from);
    // Two parts are on their way at a time, and the request goes once the worker has them all.
    for (const parts of [[1, 2, 3], [1], []]) {
      const said = [], made = {postMessage(m) { said.push(m.type + (m.part ?? "")); this.id = m.id; }, terminate() {}}, hear = data => made.onmessage({data: {id: made.id, ...data}});
      const pair = H.open({init: () => parts, worker: {make: () => made}}), run = pair.run("told", [1]), all = parts.map(n => "init" + n);
      for (let k = 0; !made.onmessage && k < 50; k++) await new Promise(give => setTimeout(give, 2));
      hear({type: "ready"});
      for (let k = 0; k < parts.length; k++) { assert.deepEqual(said, all.slice(0, k + 2)); hear({type: "more"}); }
      assert.deepEqual(said, [...all, "solve"]);
      hear({type: "result", value: {x: 1}}); assert.deepEqual((await settled(run)).value, [1]); pair.close();
    }
    let name = "a", took = [];
    const s = H.open({init: function* () { for (const part of [name, "b", "c"]) took.push(yield part); }});
    assert.deepEqual((await settled(s.run("told", [1, 2], {revision: 4}))), {value: ["a,b,c:1", "a,b,c:2"], revision: 4});
    assert.ok(took.length === 3 && took.every(ms => ms >= 0), "it hears how long each part took");
    assert.deepEqual((await settled(s.run("told", [-1, 3]))).value, ["negative", "a,b,c:3"], "a solver's own error does not end the worker");
    assert.deepEqual([workers().length, inits(workers()[0]), page.alive()], [1, ["a", "b", "c"], 0], "but it is not kept for the next run");
    assert.deepEqual((await settled(s.run("told", [4]))).value, ["a,b,c:4"]); assert.equal(page.alive(), 1);
    assert.deepEqual(T.openSpans(), [], "a kept worker is no open job");
    name = "z"; s.fresh(); assert.equal(page.alive(), 0);
    assert.deepEqual((await settled(s.run("told", [1]))).value, ["z,b,c:1"], "a fresh worker is told again");
    const one = s.run("told", [1, 2, 3]), two = s.run("told", [4]);
    assert.deepEqual([(await settled(one)).cancelled, (await settled(two)).value], [true, ["z,b,c:4"]], "a run ends the one before it, and its worker");
    assert.deepEqual([workers().length, page.alive()], [4, 1]);
    const c = s.run("told", [5]); c.cancel(); assert.equal(page.alive(), 0, "a cancelled run's worker is not kept"); await settled(c);
    // Lost with a request on its way: the new worker is told everything again, and progress does not go back.
    name = "first"; const seen = [], lost = s.run("told", [1, 0]);
    lost.subscribe(p => { if (p.detail) { seen.push(p.done + "." + p.detail.done); if (p.done === 1) name = "again"; } });
    assert.deepEqual((await settled(lost)).value, ["first,b,c:1", "again,b,c:0"]);
    assert.deepEqual([...new Set(seen)], ["0.1", "0.2", "0.3", "1.1", "1.2", "1.3"]); assert.deepEqual(seen, [...seen].sort(), "never back");
    assert.deepEqual(inits(page.started.at(-1)), ["again", "b", "c"]);
    // An init that fails, on either side, fails the run with its own words.
    s.fresh(); name = "bad"; assert.equal((await settled(s.run("told", [1, 2]))).error, "No room.", "also when its body tolerates a failed solve"); assert.equal(page.alive(), 0, "a worker told half is not kept");
    const end = H.open({init: () => ["a", "b", "bad"]}); assert.equal((await settled(end.run("told", [1, 2]))).error, "No room.", "also when it is the last part that fails"); assert.equal(page.alive(), 0); end.close();
    const moved = H.open({init: function* () { yield "a"; throw Error("The design changed."); }});
    assert.equal((await settled(moved.run("told", [1]))).error, "The design changed."); assert.equal(page.alive(), 0); moved.close();
    name = "a"; const last = s.run("told", [1, 2]); s.close(); assert.equal((await settled(last)).cancelled, true);
    assert.throws(() => s.run("told", [1]), /session is closed/); quiet("a session");
    // A refusal is an answer: the worker is kept with what it holds, and is asked on.
    J.kind({id: "refusing", owner: "test", name: "import", record: "import", run: function* (x) { return yield {work: "add", input: {x}}; }, worker: {source: () => SOURCES.line}});
    const asked = H.open(), begun = page.started.length;
    assert.deepEqual((await settled(asked.run("refusing", "locked"))).value, {refused: true, reason: "R1 is locked."});
    assert.deepEqual((await settled(asked.run("refusing", 1))).value, {x: 2}); assert.equal(page.started.length - begun, 1); asked.close();
    const idle = H.open(); await settled(idle.run("good", [1])); assert.equal(page.alive(), 1); page.started.at(-1).onerror({}); assert.equal(page.alive(), 0, "a kept worker that dies is let go");
    assert.deepEqual((await settled(idle.run("good", [1]))).value, [2]); idle.close(); quiet("a kept worker's end");
  }
  { // a worker that says how many run at once, how long an idle one is kept, and how long it may be silent
    const line = [], asks = (x, options) => H.ask("line", x, options).then(value => value?.x ?? value, error => line.push(error) && error.message);
    const from = page.started.length, workers = () => page.started.slice(from), pause = ms => new Promise(give => wait(give, ms));
    J.kind({id: "line", owner: "test", name: "import", record: "import", run: function* (x) { return yield {work: "add", input: {x}}; }, worker: {source: () => SOURCES.line, most: 2, idleMs: 8000, silenceMs: 12000}});
    assert.deepEqual(await Promise.all([1, 2, 3, 4, 5].map(x => asks(x))), [2, 3, 4, 5, 6]);
    assert.deepEqual([workers().length, page.alive()], [2, 2], "two at once, and the next jobs in the same workers");
    assert.equal(await asks(null), null, "no value is an answer too");
    await pause(500); assert.equal(page.alive(), 0, "an idle worker ends after its time");
    // An error answer has its code, and its worker takes no other job.
    assert.equal(await asks(-1), "negative"); assert.equal(line.pop().code, "bad-number"); assert.equal(page.alive(), 0); assert.equal(await asks(1), 2);
    // A cancel ends its own job, whether it runs or waits.
    const at = workers().length, stop = [0, 1, 2].map(() => new AbortController());
    const four = [asks("hang", {signal: stop[0].signal}), asks("slow", {signal: stop[1].signal}), asks("slow", {signal: stop[2].signal}), asks(7)];
    stop[2].abort(); await pause(20); stop[0].abort();
    assert.deepEqual(await Promise.all(four), ["The import was cancelled.", "slow", "The import was cancelled.", 8]);
    assert.ok(line.splice(0).every(error => error.name === "AbortError" && error.cancelled)); assert.equal(workers().length - at, 2, "the kept worker, and one for each place taken again");
    assert.equal(await asks(1, {signal: stop[0].signal}), "The import was cancelled."); line.pop();
    // A place that comes free goes to who waited longest, also when another asks in the same turn; and one cancel of all
    // starts nobody who waited.
    const order = [], turns = {source: () => SOURCES.line, most: 1}, turn = (x, options) => H.ask("turn", x, options).catch(error => error.name);
    J.kind({id: "turn", owner: "test", name: "import", record: "import", run: function* (x) { return yield {work: "add", input: () => { order.push(x); return {job: {x}}; }}; }, worker: turns});
    const first = new AbortController(), held = [turn("hang", {signal: first.signal}), turn("a"), turn("b")];
    await pause(100); first.abort(); held.push(turn("c"));
    assert.deepEqual(await Promise.all(held), ["AbortError", "a", "b", "c"]); assert.deepEqual(order.splice(0), ["hang", "a", "b", "c"]);
    const all = new AbortController(), begun = page.started.length, many = [0, 1, 2, 3, 4].map(() => turn("hang", {signal: all.signal}));
    await pause(100); all.abort(); many.push(turn("d")); assert.deepEqual(await Promise.all(many), [...Array(5).fill("AbortError"), "d"]);
    assert.deepEqual(order, ["hang", "d"]); assert.equal(page.started.length - begun, 2);
    // Silence fails a job at once, with no second try, and progress is no silence.
    const hangs = workers().length, seen = [];
    assert.equal(await asks("hang"), "The import stopped: its background worker gave no answer for 12 seconds. Nothing was changed. Try again.");
    assert.ok(workers().length - hangs <= 1); assert.equal(line.pop().code, "worker-silent");
    assert.equal(await asks("tells", {progress: ({done}) => seen.push(done)}), "tells"); assert.deepEqual(seen, [1, 2, 3, 4, 5, 6]);
    assert.equal(await asks("tells", {progress() { throw Error("No room for it."); }}), "No room for it.", "what the listener throws ends the run"); line.pop();
    // No worker at all: the error says which it is, for one that has more to ask.
    refuse = () => true; await pause(500); assert.equal(await asks(1), "The import could not start its background worker. Reopen Waffle and try again."); assert.equal(line.pop().code, "worker-not-started");
    refuse = () => false; assert.equal(await asks(1), 2); await pause(500); quiet("a line");
  }
  { // a task: the page's own work and its jobs under one handle
    const ends = h => h.done.then(value => ({value}), error => ({error: error.message, cancelled: !!error.cancelled}));
    const seen = [], both = H.task(async ({show, use}) => { show({phase: "draw"}); return [await use(H.run("good", [1])), await use(H.run("good", [2]))]; });
    both.subscribe(p => seen.push(p.phase)); assert.deepEqual(await ends(both), {value: [[2], [3]]}); assert.deepEqual(seen, ["draw"], "who comes later sees where it is");
    assert.deepEqual(await ends(H.task(async () => { throw Error("No design."); })), {error: "No design.", cancelled: false});
    let aborted = null, late = "nothing", go; const held = new Promise(resolve => go = resolve);
    const waits = H.task(async ({signal, use}) => { await held; aborted = signal.aborted; try { return await use({get done() { late = "asked"; return Promise.resolve({value: 1}); }}); } catch (e) { late = e.message; throw e; } });
    waits.cancel(); waits.cancel(); assert.deepEqual(await ends(waits), {error: "Cancelled.", cancelled: true}, "it does not wait for what the page waits for");
    go(); await new Promise(r => setTimeout(r)); assert.deepEqual([aborted, late], [true, "Cancelled."], "and starts no job afterwards");
    const slow = H.task(({use}) => use(H.run("slow", [1]))); await new Promise(r => setTimeout(r)); slow.cancel(); assert.equal((await ends(slow)).cancelled, true); quiet("a cancelled task's job");
    both.cancel(); assert.deepEqual(await ends(both), {value: [[2], [3]]}, "a task that ended stays as it ended");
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
  assert.equal((await settled(H.run("good", [1]))).error, "The analysis could not start its background worker. Reopen Waffle and try again."); quiet("blocked");
  refuse = () => false;
  assert.deepEqual((await settled(H.run("good", [1]))).value, [2], "nothing is remembered as broken"); quiet("the end");
  await Promise.all(page.started.map(w => w.ended));
  page.restore(); globalThis.setTimeout = wait;
  console.log("job host: one worker per job or session, cancel, replacement, loss and start faults OK on " + page.started.length + " threads");
}, {exit: true});
