"use strict";
// The job table and its trace (app/kernel/jobs/jobs.js, app/kernel/trace/trace.js): what each decision is, that a job
// ends once however it ends, and that both files, and the commit of an edit (app/kernel/transactions/commit.js), name
// nothing of a page, a worker or a clock that calls back. The
// suite runs with every timer and Promise.then removed, in Node and under JavaScriptCore. Workers are in
// tests/workers/job-host.cjs.
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const {scan} = require("../support/app-scripts.cjs");

// ---- What the kernel's files may name --------------------------------------------------------
{
  const BANNED = /^(?:(?:set|clear)(?:Timeout|Interval|Immediate)|(?:request|cancel)(?:AnimationFrame|IdleCallback)|queueMicrotask|Promise|async|await|then|scheduler|(?:Message|Broadcast)Channel|MessagePort|postMessage|(?:Shared|Service)?Worker|importScripts|document|window|self|navigator|location|(?:local|session)Storage|indexedDB|caches|fetch|XMLHttpRequest|process)$/;
  const names = (src, own = /^Waffle(?:Jobs|Trace|Follow|Faults|Holdings)$/) => [...new Set(scan(src).filter((t, k, all) => t.t === "id" && (BANNED.test(t.v) || /^Waffle/.test(t.v) && !own.test(t.v)) &&
    all[k + 1]?.v !== ":").map(t => t.v))];
  assert.deepEqual(names("setTimeout(f); G.Worker; WafflePrefs.get(); async () => { await 1; }; x.then(f); // document\n say('window'); WaffleTrace.open(); ({worker: 1})"),
    ["setTimeout", "Worker", "WafflePrefs", "async", "await", "then"], "the check sees what it should");
  for (const file of ["jobs/jobs.js", "jobs/follow.js", "trace/trace.js", "faults/faults.js", "holdings/holdings.js"])
    assert.deepEqual(names(String(fs.readFileSync(path.join(__dirname, "../../app/kernel", file), "utf8"))), [], file + " stays free of the page, workers and timers");
  // (The journal still names the modules layer-direction-baseline.json lists; its timers are its owner's, undo-store.js.)
  for (const file of ["journal/journal.js", "journal/fixed-journal.js"])
    assert.deepEqual(names(String(fs.readFileSync(path.join(__dirname, "../../app/kernel", file), "utf8"))).filter(n => !/^Waffle/.test(n)), [], file + " stays free of the page, workers and timers");
  // (WaffleBoardEdit is the kernel's own settle of a board. A package's follower names itself to the commit.)
  assert.deepEqual(names(String(fs.readFileSync(path.join(__dirname, "../../app/kernel/transactions/commit.js"), "utf8")),
    /^Waffle(?:Commit|Revision(?:Record|Store)|Proposal|BoardEdit)?$/), [], "the commit names the kernel alone");
}

const kept = {}, GONE = ["setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "queueMicrotask"];
for (const name of GONE) { kept[name] = globalThis[name]; delete globalThis[name]; }
const then = Promise.prototype.then;
Promise.prototype.then = () => { throw Error("the kernel waits for nothing"); };

require("../../app/kernel/jobs/jobs.js");
const J = WaffleJobs, T = WaffleTrace;
// How often each thing happened to each type of span: {"job started": 3, "request lost": 1}.
const totals = () => T.rows().reduce((all, {type, counts}) => { for (const name in counts) { const key = type + " " + name; all[key] = (all[key] || 0) + counts[name]; } return all; }, {});

let computed = 0;
J.work({id: "add", owner: "test", compute: (x, onProgress) => { computed++; onProgress?.({phase: "adding"}); if (x < 0) throw Error("negative"); return x + 1; }});
const heard = [];
function* one(x) { return yield {work: "add", input: x}; }
const kinds = {
  *sum(list) {
    let total = 0;
    for (const [i, x] of list.entries()) { yield {progress: {done: i, total: list.length}}; total += yield* one(x); }
    return total;
  },
  // A body that tolerates a failed solve, as the return nets of the PDN do.
  *tolerant(list) {
    const out = [];
    try { for (const x of list) try { out.push(yield* one(x)); } catch (e) { heard.push(e.message); out.push(null); } }
    finally { heard.push("finally"); }
    return out;
  },
  *stubborn() { try { yield* one(1); } finally { yield* one(2); } },
  *stops(cancel) { cancel(); yield* one(1); return "not reached"; },
  *stray() { yield {work: "nobody", input: 1}; },
  *late() { return "at once"; }
};
for (const [id, run] of Object.entries(kinds)) J.kind({id, owner: "test", run, worker: {file: id}});
const fresh = () => { heard.length = 0; };
const ended = () => assert.deepEqual(T.openSpans(), [], "nothing is left open");

// ---- Straight through ------------------------------------------------------------------------
{
  const said = [];
  assert.equal(J.runNow("sum", [1, 2, 3], {onProgress: p => said.push([p.done, p.total, p.detail?.phase || ""].join())}), 9);
  assert.deepEqual(said, ["0,3,", "0,3,adding", "1,3,", "1,3,adding", "2,3,", "2,3,adding"], "the body counts the solves and the solver's phase is detail");
  fresh(); assert.deepEqual(J.runNow("tolerant", [1, -1, 3]), [2, null, 4], "the solver's error is thrown into the body");
  assert.deepEqual(heard, ["negative", "finally"]);
  assert.throws(() => J.runNow("sum", [1, -1]), /^Error: negative$/, "an error the body leaves is the job's");
  assert.throws(() => J.runNow("stray", 0), /may only yield a registered work or progress/);
  assert.throws(() => J.runNow("nothing", 0), /nothing is not registered/);
  assert.throws(() => J.work({id: "add"}), /add is registered twice/);
  // (A script that runs again after a failed load brings the same, and what it had to do without.)
  const kind = {id: "again", owner: "test", name: "again", record: "test", run: kinds.late};
  J.kind({...kind, worker: undefined}); J.kind({...kind, worker: {file: "again"}});
  assert.equal(J.workerOf("again").file, "again");
  for (const other of [{name: "other"}, {record: "other"}, {owner: "other"}, {run: kinds.stops}, {worker: {file: "other"}}])
    assert.throws(() => J.kind({...kind, worker: {file: "again"}, ...other}), /again is registered twice/, JSON.stringify(other));
  assert.equal(J.runNow("late"), "at once", "a body that asks for nothing");
  assert.equal(J.workerOf("sum").file, "sum");
  ended();
}

// ---- One decision at a time ------------------------------------------------------------------
{
  computed = 0;
  const a = J.start("sum", [10, 20], {cause: "test", revision: 7});
  assert.deepEqual([a.do, a.request.work, a.request.input, a.progress, a.replaced], ["ask", "add", 10, {done: 0, total: 2}, null]);
  assert.deepEqual(J.progress(a.id, a.request.id, "half"), {do: "show", id: a.id, progress: {done: 0, total: 2, detail: "half"}});
  assert.equal(J.answer(a.id, a.request.id + 99, {value: 1}), null, "an answer to another request");
  const b = J.answer(a.id, a.request.id, {value: 11});
  assert.deepEqual([b.do, b.request.input], ["ask", 20]);
  for (const late of [J.answer(a.id, a.request.id, {value: 5}), J.lost(a.id, a.request.id, "late"), J.progress(a.id, a.request.id, "late")]) assert.equal(late, null, "a late reply to an answered request");
  const end = J.answer(b.id, b.request.id, {value: 21});
  assert.deepEqual([end.do, end.state, end.value, end.revision], ["end", "done", 32, 7], "the value carries the revision of the start");
  for (const late of [J.answer(b.id, b.request.id, {value: 1}), J.cancel(b.id), J.lost(b.id, b.request.id, "late")]) assert.equal(late, null, "a job ends once");
  assert.equal(computed, 0, "the table computes nothing itself");
  ended();
}

// ---- Cancel ----------------------------------------------------------------------------------
for (let at = 0; at < 3; at++) {
  fresh();
  let act = J.start("tolerant", [1, 2, 3]);
  for (let i = 0; i < at; i++) act = J.answer(act.id, act.request.id, {value: 0});
  const end = J.cancel(act.id);
  assert.deepEqual([end.state, end.error.message, end.error.cancelled, heard], ["cancelled", "Cancelled.", true, ["finally"]], "cancel at request " + at + " runs finally and no catch");
  assert.equal(J.answer(act.id, act.request.id, {value: 0}), null);
  ended();
}
{
  const busy = J.start("stops", () => assert.equal(J.cancel(T.openSpans()[0].id, "From inside."), null, "a running body cannot be stopped where it stands"));
  assert.deepEqual([busy.do, busy.state, busy.error.message], ["end", "cancelled", "From inside."], "it ends when it yields, before the request is made");
  const stubborn = J.start("stubborn");
  const end = J.cancel(stubborn.id);
  assert.deepEqual([end.state, /asked for more while it was being stopped/.test(end.error.message)], ["failed", true], "a finally that yields is a fault, not a hang");
  ended();
}

// ---- A lost worker ---------------------------------------------------------------------------
{
  fresh();
  const a = J.start("tolerant", [1, 2]);
  const again = J.lost(a.id, a.request.id, "gone");
  assert.equal(again.request, a.request, "the same request is asked for once more");
  const next = J.answer(again.id, again.request.id, {value: 2});
  assert.equal(J.lost(next.id, next.request.id, "gone").do, "ask", "each request has its own second try");
  const end = J.lost(next.id, next.request.id, "The solver stopped twice.");
  assert.deepEqual([end.state, end.error.message, heard], ["failed", "The solver stopped twice.", ["finally"]], "a loss ends the job; a tolerant body never hears of it");
  ended();
}

{ // progress of a request that starts again shows nothing until it is past what was shown
  const a = J.start("sum", [1, 2]), r = a.request.id, shown = done => J.progress(a.id, r, {done})?.progress.detail.done;
  assert.deepEqual([shown(1), shown(5), shown(3)], [1, 5, 3], "a solver may count in rounds");
  assert.equal(shown(5), 5); J.lost(a.id, r, "gone");
  assert.deepEqual([shown(1), shown(4), shown(5), shown(6)], [undefined, undefined, 5, 6]);
  assert.deepEqual(J.progress(a.id, r, {phase: "mesh"}).progress.detail, {phase: "mesh"}, "what is not counted is shown");
  const b = J.answer(a.id, r, {value: 1});
  J.lost(b.id, b.request.id, "gone");
  assert.equal(J.progress(b.id, b.request.id, {done: 1}).progress.detail.done, 1, "the next request counts from the start");
  J.cancel(b.id);
  ended();
}

{ // a worker that cannot be told what the job reads ends the job; its body is not asked
  const a = J.start("sum", [1, 2]), act = J.fail(a.id, Error("No room."));
  assert.deepEqual([act.do, act.state, act.error.message, J.fail(a.id, Error("again"))], ["end", "failed", "No room.", null]); ended();
}

// ---- One run per key -------------------------------------------------------------------------
{
  const a = J.start("sum", [1], {key: "panel"}), other = J.start("sum", [1], {key: "other"}), free = J.start("sum", [1]);
  const b = J.start("sum", [2], {key: "panel"});
  assert.deepEqual([b.replaced.id, b.replaced.state, b.replaced.error.cancelled], [a.id, "cancelled", true]);
  J.kind({id: "refuses", owner: "test", run() { throw Error("Choose the source component."); }});
  const c = J.start("sum", [1], {key: "third"}), refused = J.start("refuses", null, {key: "third", revision: 7});
  assert.deepEqual([refused.do, refused.state, refused.error.message, refused.revision, refused.replaced.id, refused.replaced.state], ["end", "failed", "Choose the source component.", 7, c.id, "cancelled"], "a run that cannot be planned is a failed job, and still takes the place of the one before");
  assert.ok(!T.openSpans().some(s => s.id === c.id || s.id === refused.id)); assert.throws(() => J.runNow("refuses"), /Choose the source component\./);
  assert.equal(J.start("sum", [3]).replaced, null, "runs without a key never replace each other");
  assert.equal(J.answer(a.id, a.request.id, {value: 1}), null);
  assert.equal(J.answer(other.id, other.request.id, {value: 1}).value, 1, "another key is left alone");
  assert.equal(T.openSpans().filter(s => s.type === "job").length, 3);
  for (const {id, type} of [free, b, ...T.openSpans()]) if (type !== "request") J.cancel(id);
  ended();
}

// ---- The trace -------------------------------------------------------------------------------
{
  const before = totals(), a = J.start("sum", [1, 2], {cause: "test"});
  T.count(a.id, "worker");
  assert.match(T.tree(a.id), /^job sum \(test, test\), open, worker 1\n {2}request add \(test\), open$/);
  const b = J.answer(a.id, a.request.id, {value: 1});
  J.lost(b.id, b.request.id, "gone"); J.answer(b.id, b.request.id, {error: Error("no")});
  assert.match(T.tree(a.id), /^job sum \(test, test\), failed, \d+ ms, worker 1\n {2}request add \(test\), done, \d+ ms\n {2}request add \(test\), failed, \d+ ms, lost 1$/);
  const after = totals(), gained = name => after[name] - (before[name] || 0);
  assert.deepEqual(["job started", "job failed", "request started", "request done", "request failed", "request lost", "job worker"].map(gained), [1, 1, 2, 1, 1, 1, 1]);

  J.kind({id: "from a manifest", owner: "acme.secret-board", run: kinds.late});
  const id = J.start("from a manifest").id;
  assert.match(T.tree(id), /^job from a manifest \(extension, user\)/, "a manifest's name is not kept");
  const running = J.start("sum", [1]);
  for (let i = 0; i < 5000; i++) J.runNow("late");
  assert.equal(T.tree(id), "", "old trees go");
  assert.match(T.tree(running.id), /^job sum/, "a running job's tree stays");
  J.cancel(running.id);
  ended();
}

Promise.prototype.then = then;
for (const name of GONE) if (kept[name]) globalThis[name] = kept[name];
console.log("jobs: decisions, cancel, loss, keys and trace OK without timers or promises");
