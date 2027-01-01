"use strict";
if (!globalThis.WaffleTrace && typeof require === "function") require("../trace/trace.js");
// Long calculations as jobs (app/kernel/jobs/jobs.js): pure state machine for WaffleJobHost & runNow.
globalThis.WaffleJobs = (() => {
  const T = globalThis.WaffleTrace, works = new Map(), kinds = new Map(), jobs = new Map();
  // A script that runs again, as after a load that failed (lazy.js), registers the same with what it did not have before
  // (a worker of the script that failed): its last run counts.
  const text = value => JSON.stringify(value, (key, v) => typeof v === "function" ? String(v) : v);
  const again = (was, def) => Object.keys(was).every(key => was[key] == null || text(was[key]) === text(def[key]));
  const register = (map, def) => { if (map.has(def.id) && !again(map.get(def.id), def)) throw Error(def.id + " is registered twice."); map.set(def.id, Object.freeze({...def})); };
  const find = (map, id) => { if (!map.has(id)) throw Error(id + " is not registered."); return map.get(id); };
  const end = (job, state, res) => { jobs.delete(job.id); if (job.request) T.close(job.request.id, state); T.close(job.id, state); return {do: "end", id: job.id, state, revision: job.revision, ...res}; };
  const fail = (job, error) => end(job, "failed", {error});
  const resume = (job, how, x) => { job.busy = true; try { return job.body[how](x); } finally { job.busy = false; } };
  const stop = (job, state, error) => { try { if (!resume(job, "return").done) throw Error(job.kind.id + " asked for more while it was being stopped."); } catch (f) { return fail(job, f); } return end(job, state, {error}); };
  const cancelled = (job, reason) => stop(job, "cancelled", Object.assign(Error(reason), {cancelled: true}));
  const ask = job => ({do: "ask", id: job.id, request: job.request, progress: job.progress});
  const waiting = (id, reqId) => { const j = jobs.get(id); return j?.request?.id === reqId ? j : null; };
  function step(job, how, x) {
    for (;;) {
      let next; try { next = resume(job, how, x); } catch (e) { return job.cancel ? cancelled(job, job.cancel) : fail(job, e); }
      if (job.cancel) return cancelled(job, job.cancel);
      if (next.done) return end(job, "done", {value: next.value});
      const {work, input, progress} = next.value || {};
      if (work && works.has(work)) { job.request = {id: T.open("request", work, {parent: job.id}), work, input}; return ask(job); }
      if (!progress) return stop(job, "failed", Error(job.kind.id + " may only yield a registered work or progress."));
      job.progress = progress; how = "next"; x = undefined;
    }
  }
  function start(kindId, input, {key = null, cause = "user", revision = null} = {}) {
    const kind = find(kinds, kindId), before = key === null ? null : [...jobs.values()].find(j => j.key === key);
    const replaced = before ? cancel(before.id, "A new run took its place.") : null;
    const job = {id: T.open("job", kind.id, {owner: kind.owner, cause}), kind, key, revision, body: null, busy: false, cancel: "", request: null, progress: null, lost: false, reached: 0};
    jobs.set(job.id, job);
    try { job.body = kind.run(input); } catch (e) { return {...fail(job, e), replaced}; }
    return {...step(job, "next"), replaced};
  }
  const cancel = (id, reason = "Cancelled.") => { const j = jobs.get(id); return !j ? null : j.busy ? ((j.cancel = reason), null) : cancelled(j, reason); };
  const progress = (id, reqId, detail) => { const j = waiting(id, reqId); if (!j || j.lost && detail?.done < j.reached) return null; if (detail?.done !== undefined) j.reached = detail.done; return {do: "show", id, progress: {...j.progress, detail}}; };
  function answer(id, reqId, {value, error}) {
    const j = waiting(id, reqId); if (!j) return null;
    T.close(reqId, error ? "failed" : "done"); j.request = null; j.lost = false; j.reached = 0;
    return error ? step(j, "throw", error) : step(j, "next", value);
  }
  const lost = (id, reqId, reason) => { const j = waiting(id, reqId); if (!j) return null; T.count(reqId, "lost"); return j.lost ? stop(j, "failed", Error(reason)) : ((j.lost = true), ask(j)); };
  function runNow(kindId, input, {onProgress, cause = "now"} = {}) {
    let act = start(kindId, input, {cause});
    const {id} = act, tell = next => { if (next?.progress) onProgress?.(next.progress); }, reject = error => ({error});
    while (act.do === "ask") {
      const {request} = act; let result; tell(act);
      try { result = {value: find(works, request.work).compute(request.input, detail => tell(progress(id, request.id, detail)))}; } catch (e) { result = reject(e); }
      act = answer(id, request.id, result);
    }
    if (act.state !== "done") throw act.error; return act.value;
  }
  return Object.freeze({work: d => register(works, d), kind: d => register(kinds, d), workerOf: id => find(kinds, id).worker,
    wordsOf: id => { const {name, record} = find(kinds, id); return {name, record}; }, start, cancel, progress, answer, lost,
    fail: (id, err) => { const j = jobs.get(id); return j ? stop(j, "failed", err) : null; }, runNow});
})();
