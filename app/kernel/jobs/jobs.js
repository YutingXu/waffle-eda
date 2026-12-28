"use strict";
if (!globalThis.WaffleTrace && typeof require === "function") require("../trace/trace.js");
// Long calculations as jobs: what a run asks for next, and how it ends. Two drivers use the same table:
// WaffleJobHost (the page: workers, timers, promises) and runNow (MCP, workers, tests: straight through).
// This file decides and does nothing itself: it names no timer, promise, worker or part of the page.
//
//   work({id, owner, compute})      compute(input, onProgress) -> value: pure, the same function in a worker and here.
//                                   A work without it is never done here
//   kind({id, owner, run, worker, name, record})  run(input) is a generator; worker is {source() -> text, file}, the one
//                                   worker that answers every work the body asks for. name: what the user calls the job
//                                   ("analysis"), for its driver's messages; record: the area its time is recorded under
// The body yields {work, input}, which returns the value or throws the solver's own error, or {progress}: its own
// object, where done and total count solves. It never yields a promise. It reads the board and everything else that
// an edit can change before its first request, because the page edits on while a worker solves.
//
// Each call returns what its driver must do next, or null when there is nothing to do (a late or unknown answer):
//   {do: "ask", id, request: {id, work, input}, progress}   send this input to the job's worker
//   {do: "show", id, progress}                              progress.detail is what the worker said last
//   {do: "end", id, state: "done" | "failed" | "cancelled", value, error, revision}   once; revision is the one given
//                                                           at the start, the design that the value belongs to
globalThis.WaffleJobs = (() => {
  const T = globalThis.WaffleTrace, works = new Map(), kinds = new Map(), jobs = new Map();
  // A script that runs again, as after a load that failed (lazy.js), registers the same with what it did not have before
  // (a worker of the script that failed): its last run counts.
  const text = value => JSON.stringify(value, (key, v) => typeof v === "function" ? String(v) : v);
  const again = (was, def) => Object.keys(was).every(key => was[key] == null || text(was[key]) === text(def[key]));
  function register(map, def) {
    if (map.has(def.id) && !again(map.get(def.id), def)) throw Error(def.id + " is registered twice.");
    map.set(def.id, Object.freeze({...def}));
  }
  function find(map, id) {
    if (!map.has(id)) throw Error(id + " is not registered.");
    return map.get(id);
  }
  function end(job, state, result) {
    jobs.delete(job.id);
    if (job.request) T.close(job.request.id, state);
    T.close(job.id, state);
    return {do: "end", id: job.id, state, revision: job.revision, ...result};
  }
  const fail = (job, error) => end(job, "failed", {error});
  function resume(job, how, x) {
    job.busy = true;
    try { return job.body[how](x); } finally { job.busy = false; }
  }
  // Ends a job from outside. return() runs the body's finally blocks and none of its catch blocks, so a body that
  // tolerates a failed solve cannot carry on.
  function stop(job, state, error) {
    try { if (!resume(job, "return").done) throw Error(job.kind.id + " asked for more while it was being stopped."); }
    catch (fault) { return fail(job, fault); }
    return end(job, state, {error});
  }
  const cancelled = (job, reason) => stop(job, "cancelled", Object.assign(Error(reason), {cancelled: true}));
  const ask = job => ({do: "ask", id: job.id, request: job.request, progress: job.progress});
  function step(job, how, x) {
    for (;;) {
      let next = null;
      try { next = resume(job, how, x); } catch (error) { return job.cancel ? cancelled(job, job.cancel) : fail(job, error); }
      if (job.cancel) return cancelled(job, job.cancel);
      if (next.done) return end(job, "done", {value: next.value});
      const {work, input, progress} = next.value || {};
      if (work && works.has(work)) {
        job.request = {id: T.open("request", work, {parent: job.id}), work, input};
        return ask(job);
      }
      if (!progress) return stop(job, "failed", Error(job.kind.id + " may only yield a registered work or progress."));
      job.progress = progress; how = "next"; x = undefined;
    }
  }
  // The job, when this request is the one it is waiting for.
  const waiting = (id, requestId) => { const job = jobs.get(id); return job?.request?.id === requestId ? job : null; };

  /** A new run with the same key ends the one before it: replaced is that job's end, for its driver. */
  function start(kindId, input, {key = null, cause = "user", revision = null} = {}) {
    const kind = find(kinds, kindId), before = key === null ? null : [...jobs.values()].find(job => job.key === key);
    const replaced = before ? cancel(before.id, "A new run took its place.") : null;
    const job = {id: T.open("job", kind.id, {owner: kind.owner, cause}), kind, key, revision, body: null, busy: false, cancel: "", request: null, progress: null, lost: false, reached: 0};
    jobs.set(job.id, job);
    try { job.body = kind.run(input); } catch (error) { return {...fail(job, error), replaced}; }
    return {...step(job, "next"), replaced};
  }
  function cancel(id, reason = "Cancelled.") {
    const job = jobs.get(id);
    if (!job) return null;
    if (!job.busy) return cancelled(job, reason);
    job.cancel = reason;   // the body is running: the job ends when it next yields
    return null;
  }
  function progress(id, requestId, detail) {
    const job = waiting(id, requestId);
    if (!job || job.lost && detail?.done < job.reached) return null; // a new worker, still doing what the lost one had done
    if (detail?.done !== undefined) job.reached = detail.done;
    return {do: "show", id, progress: {...job.progress, detail}};
  }
  function answer(id, requestId, {value, error}) {
    const job = waiting(id, requestId);
    if (!job) return null;
    T.close(requestId, error ? "failed" : "done");
    job.request = null; job.lost = false; job.reached = 0;
    return error ? step(job, "throw", error) : step(job, "next", value);
  }
  /** The request's worker is gone. It is asked for once more in a new worker. The body never hears of a loss: it
   *  could take it for a solve that failed on its own and finish without that part. */
  function lost(id, requestId, reason) {
    const job = waiting(id, requestId);
    if (!job) return null;
    T.count(requestId, "lost");
    if (job.lost) return stop(job, "failed", Error(reason));
    job.lost = true;
    return ask(job);
  }
  /** No worker can be given what the job reads. The body never hears of it, as with a loss. */
  function abort(id, error) {
    const job = jobs.get(id);
    return job ? stop(job, "failed", error) : null;
  }
  /** A whole job here and now: its value, or its error thrown. */
  function runNow(kindId, input, {onProgress, cause = "now"} = {}) {
    let act = start(kindId, input, {cause});
    const {id} = act, tell = next => { if (next?.progress) onProgress?.(next.progress); };
    while (act.do === "ask") {
      const {request} = act, reject = error => ({error});
      let result;
      tell(act);
      try { result = {value: find(works, request.work).compute(request.input, detail => tell(progress(id, request.id, detail)))}; }
      catch (error) { result = reject(error); }
      act = answer(id, request.id, result);
    }
    if (act.state !== "done") throw act.error;
    return act.value;
  }
  return Object.freeze({work: def => register(works, def), kind: def => register(kinds, def), workerOf: kindId => find(kinds, kindId).worker,
    wordsOf(kindId) { const {name, record} = find(kinds, kindId); return {name, record}; }, start, cancel, progress, answer, lost, fail: abort, runNow});
})();
