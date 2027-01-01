"use strict";
// Job table & trace (app/kernel/jobs/jobs.js, app/kernel/trace/trace.js) + kernel purity scan.
const {assert, throwsAll, withoutAsync} = require("../support/kernel-test.cjs");
const fs = require("node:fs"), path = require("node:path"), {scan} = require("../support/app-scripts.cjs");
{ // Kernel purity scan: kernel service files stay free of DOM, workers, timers & promises.
  const BANNED = new RegExp("^(?:(?:set|clear)(?:Timeout|Interval|Immediate)|(?:request|cancel)(?:AnimationFrame|IdleCallback)|queueMicrotask|Promise|async|await|then|"
    + "scheduler|(?:Message|Broadcast)Channel|MessagePort|postMessage|(?:Shared|Service)?Worker|importScripts|"
    + "document|window|self|navigator|location|(?:local|session)Storage|indexedDB|caches|fetch|XMLHttpRequest|process)$");
  const names = (src, own = /^Waffle(?:Jobs|Trace|Follow|Faults|Holdings)$/) => [...new Set(scan(src).filter((t, k, all) =>
    t.t === "id" && (BANNED.test(t.v) || /^Waffle/.test(t.v) && !own.test(t.v)) && all[k + 1]?.v !== ":").map(t => t.v))];
  const readK = f => String(fs.readFileSync(path.join(__dirname, "../../app/kernel", f), "utf8"));
  assert.deepEqual(names("setTimeout(f); G.Worker; WafflePrefs.get(); async () => { await 1; }; x.then(f); // document\n say('window'); WaffleTrace.open(); ({worker: 1})"),
    ["setTimeout", "Worker", "WafflePrefs", "async", "await", "then"]);
  for (const f of ["jobs/jobs.js", "jobs/follow.js", "trace/trace.js", "faults/faults.js", "holdings/holdings.js"]) assert.deepEqual(names(readK(f)), [], f);
  for (const f of ["journal/journal.js", "journal/journal-diff.js", "journal/fixed-journal.js"]) assert.deepEqual(names(readK(f)).filter(n => !/^Waffle/.test(n)), [], f);
  assert.deepEqual(names(readK("transactions/commit.js"), /^Waffle(?:Commit|KernelHost|Copper|Revision(?:Record|Store)|Proposal|BoardEdit)?$/), []);
}
withoutAsync(() => {
  require("../../app/kernel/jobs/jobs.js");
  const J = WaffleJobs, T = WaffleTrace, heard = []; let computed = 0;
  const totals = () => T.rows().reduce((all, {type, counts}) => { for (const n in counts) { const k = type + " " + n; all[k] = (all[k] || 0) + counts[n]; } return all; }, {});
  const ended = () => assert.deepEqual(T.openSpans(), []);
  J.work({id: "add", owner: "test", compute: (x, onP) => { computed++; onP?.({phase: "adding"}); if (x < 0) throw Error("negative"); return x + 1; }});
  function* one(x) { return yield {work: "add", input: x}; }
  const kinds = {
    *sum(list) { let t = 0; for (const [i, x] of list.entries()) { yield {progress: {done: i, total: list.length}}; t += yield* one(x); } return t; },
    *tolerant(list) { const o = []; try { for (const x of list) try { o.push(yield* one(x)); } catch (e) { heard.push(e.message); o.push(null); } } finally { heard.push("finally"); } return o; },
    *stubborn() { try { yield* one(1); } finally { yield* one(2); } }, *stops(cancel) { cancel(); yield* one(1); return "not reached"; },
    *stray() { yield {work: "nobody", input: 1}; }, *late() { return "at once"; }
  };
  for (const [id, run] of Object.entries(kinds)) J.kind({id, owner: "test", run, worker: {file: id}});
  const said = [];
  assert.equal(J.runNow("sum", [1, 2, 3], {onProgress: p => said.push([p.done, p.total, p.detail?.phase || ""].join())}), 9);
  assert.deepEqual(said, ["0,3,", "0,3,adding", "1,3,", "1,3,adding", "2,3,", "2,3,adding"]);
  heard.length = 0; assert.deepEqual([J.runNow("tolerant", [1, -1, 3]), heard, J.runNow("late"), J.workerOf("sum").file], [[2, null, 4], ["negative", "finally"], "at once", "sum"]);
  throwsAll([[() => J.runNow("sum", [1, -1]), /^Error: negative$/], [() => J.runNow("stray", 0), /may only yield a registered work or progress/],
    [() => J.runNow("nothing", 0), /nothing is not registered/], [() => J.work({id: "add"}), /add is registered twice/]]); ended();
  // A script that runs again after a failed load brings the same, and what it had to do without.
  const kind = {id: "again", owner: "test", name: "again", record: "test", run: kinds.late};
  J.kind({...kind, worker: undefined}); J.kind({...kind, worker: {file: "again"}}); assert.equal(J.workerOf("again").file, "again");
  throwsAll([{name: "other"}, {record: "other"}, {owner: "other"}, {run: kinds.stops}, {worker: {file: "other"}}]
    .map(other => [() => J.kind({...kind, worker: {file: "again"}, ...other}), /again is registered twice/]));
  computed = 0; const a = J.start("sum", [10, 20], {cause: "test", revision: 7});
  assert.deepEqual([a.do, a.request.work, a.request.input, a.progress, a.replaced, J.progress(a.id, a.request.id, "half"), J.answer(a.id, a.request.id + 99, {value: 1})],
    ["ask", "add", 10, {done: 0, total: 2}, null, {do: "show", id: a.id, progress: {done: 0, total: 2, detail: "half"}}, null]);
  const b = J.answer(a.id, a.request.id, {value: 11}), end = J.answer(b.id, b.request.id, {value: 21});
  assert.deepEqual([b.do, b.request.input, J.answer(a.id, a.request.id, {value: 5}), J.lost(a.id, a.request.id, "late"), J.progress(a.id, a.request.id, "late"),
    end.do, end.state, end.value, end.revision, computed, J.answer(b.id, b.request.id, {value: 1}), J.cancel(b.id), J.lost(b.id, b.request.id, "late")],
  ["ask", 20, null, null, null, "end", "done", 32, 7, 0, null, null, null]); ended();
  for (let at = 0; at < 3; at++) {
    heard.length = 0; let act = J.start("tolerant", [1, 2, 3]); for (let i = 0; i < at; i++) act = J.answer(act.id, act.request.id, {value: 0});
    const ce = J.cancel(act.id);
    assert.deepEqual([ce.state, ce.error.message, ce.error.cancelled, heard, J.answer(act.id, act.request.id, {value: 0})], ["cancelled", "Cancelled.", true, ["finally"], null]); ended();
  }
  const busy = J.start("stops", () => assert.equal(J.cancel(T.openSpans()[0].id, "From inside."), null)), stubEnd = J.cancel(J.start("stubborn").id);
  assert.deepEqual([busy.do, busy.state, busy.error.message, stubEnd.state, /asked for more while it was being stopped/.test(stubEnd.error.message)],
    ["end", "cancelled", "From inside.", "failed", true]); ended();
  heard.length = 0; const l0 = J.start("tolerant", [1, 2]), again = J.lost(l0.id, l0.request.id, "gone"), nx = J.answer(again.id, again.request.id, {value: 2});
  assert.deepEqual([again.request === l0.request, J.lost(nx.id, nx.request.id, "gone").do], [true, "ask"]);
  const le = J.lost(nx.id, nx.request.id, "The solver stopped twice."); assert.deepEqual([le.state, le.error.message, heard], ["failed", "The solver stopped twice.", ["finally"]]); ended();
  const p0 = J.start("sum", [1, 2]), r0 = p0.request.id, sh = d => J.progress(p0.id, r0, {done: d})?.progress.detail.done;
  assert.deepEqual([sh(1), sh(5), sh(3), sh(5)], [1, 5, 3, 5]); J.lost(p0.id, r0, "gone");
  assert.deepEqual([sh(1), sh(4), sh(5), sh(6), J.progress(p0.id, r0, {phase: "mesh"}).progress.detail], [undefined, undefined, 5, 6, {phase: "mesh"}]);
  const p1 = J.answer(p0.id, r0, {value: 1}); J.lost(p1.id, p1.request.id, "gone");
  assert.equal(J.progress(p1.id, p1.request.id, {done: 1}).progress.detail.done, 1); J.cancel(p1.id); ended();
  const f0 = J.start("sum", [1, 2]), fa = J.fail(f0.id, Error("No room."));
  assert.deepEqual([fa.do, fa.state, fa.error.message, J.fail(f0.id, Error("again"))], ["end", "failed", "No room.", null]); ended();
  const k1 = J.start("sum", [1], {key: "panel"}), other = J.start("sum", [1], {key: "other"}), free = J.start("sum", [1]), k2 = J.start("sum", [2], {key: "panel"});
  J.kind({id: "refuses", owner: "test", run() { throw Error("Choose the source component."); }});
  const k3 = J.start("sum", [1], {key: "third"}), ref = J.start("refuses", null, {key: "third", revision: 7});
  assert.deepEqual([k2.replaced.id, k2.replaced.state, k2.replaced.error.cancelled, ref.do, ref.state, ref.error.message, ref.revision, ref.replaced.id, ref.replaced.state,
    T.openSpans().some(s => s.id === k3.id || s.id === ref.id), J.start("sum", [3]).replaced, J.answer(k1.id, k1.request.id, {value: 1}), J.answer(other.id, other.request.id, {value: 1}).value,
    T.openSpans().filter(s => s.type === "job").length], [k1.id, "cancelled", true, "end", "failed", "Choose the source component.", 7, k3.id, "cancelled", false, null, null, 1, 3]);
  assert.throws(() => J.runNow("refuses"), /Choose the source component\./);
  for (const {id, type} of [free, k2, ...T.openSpans()]) if (type !== "request") J.cancel(id); ended();
  const before = totals(), t0 = J.start("sum", [1, 2], {cause: "test"}); T.count(t0.id, "worker");
  assert.match(T.tree(t0.id), /^job sum \(test, test\), open, worker 1\n {2}request add \(test\), open$/);
  const t1 = J.answer(t0.id, t0.request.id, {value: 1}); J.lost(t1.id, t1.request.id, "gone"); J.answer(t1.id, t1.request.id, {error: Error("no")});
  assert.match(T.tree(t0.id), /^job sum \(test, test\), failed, \d+ ms, worker 1\n {2}request add \(test\), done, \d+ ms\n {2}request add \(test\), failed, \d+ ms, lost 1$/);
  const after = totals();
  assert.deepEqual(["job started", "job failed", "request started", "request done", "request failed", "request lost", "job worker"].map(n => after[n] - (before[n] || 0)), [1, 1, 2, 1, 1, 1, 1]);
  J.kind({id: "from a manifest", owner: "acme.secret-board", run: kinds.late});
  const mid = J.start("from a manifest").id, running = J.start("sum", [1]); assert.match(T.tree(mid), /^job from a manifest \(extension, user\)/);
  for (let i = 0; i < 5000; i++) J.runNow("late");
  assert.equal(T.tree(mid), ""); assert.match(T.tree(running.id), /^job sum/); J.cancel(running.id); ended();
});
console.log("jobs: ok");
