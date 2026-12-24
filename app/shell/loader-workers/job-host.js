"use strict";
// Runs a job of WaffleJobs for the page: one worker per job, used for all its requests and ended with it. The page
// itself never computes a request; when no worker can start or it dies twice, the job fails and says so.
//   run(kind, input, {key, cause, revision}) -> {id, done, cancel(), subscribe(fn(progress)) -> stop()}
//   done resolves to {value, revision}, the revision being the one given at the start; error.cancelled marks a cancel
// The worker posts {type: "ready"} once it runs, then answers {type: "solve", id, work, job} with {type: "progress",
// id, value} messages and one {type: "result", id, value} or {type: "error", id, message}. Anything else is a broken
// worker. An input is cloned, never transferred: a lost request is asked again with the same input.
globalThis.WaffleJobHost = (() => {
  const J = globalThis.WaffleJobs, T = globalThis.WaffleTrace;
  const SECOND_WAY = 4000, GIVE_UP = 15000; // ms: when to try the packaged file beside a silent start, and when to stop waiting
  const NOT_STARTED = "The background worker for this analysis did not start.", STOPPED = "The background worker for this analysis stopped twice.";
  const runs = new Map();

  function end(worker) {
    worker.onmessage = worker.onmessageerror = worker.onerror = null;
    worker.terminate();
  }
  function quit(run) {
    clearTimeout(run.timer);
    for (const worker of run.workers) end(worker);
    run.workers.clear(); run.ready = null;
  }
  // This worker failed: the table asks for the request once more, or ends the job.
  const fail = (run, reason) => { quit(run); follow(run, J.lost(run.id, run.request.id, reason)); };
  function start(run) {
    const {source, file} = J.workerOf(run.kind);
    run.ways = [() => WaffleWorkerPool.blobWorker(source()), () => WaffleWorkerPool.script(file)];
    run.timer = setTimeout(() => {
      run.timer = setTimeout(() => fail(run, NOT_STARTED), GIVE_UP - SECOND_WAY);
      startNext(run);
    }, SECOND_WAY);
    startNext(run);
  }
  // Starts a worker the next way there is; the first one that is ready wins.
  function startNext(run) {
    let worker = null;
    while (!worker && run.ways.length) try { worker = run.ways.shift()(); } catch { /* silent: probe, this way is blocked here */ }
    if (!worker) { if (!run.workers.size) fail(run, NOT_STARTED); return; }
    T.count(run.id, "worker");
    run.workers.add(worker);
    worker.onmessage = ({data}) => heard(run, worker, data);
    worker.onmessageerror = () => broken(run, worker);
    worker.onerror = event => { event.preventDefault?.(); broken(run, worker); };
  }
  function broken(run, worker) {
    if (run.ready) { fail(run, STOPPED); return; }
    run.workers.delete(worker); end(worker);
    startNext(run);
  }
  function heard(run, worker, data) {
    const {type, id, value, message} = data || {};
    if (type === "ready" && !run.ready) {
      clearTimeout(run.timer);
      for (const other of run.workers) if (other !== worker) { run.workers.delete(other); end(other); }
      run.ready = worker;
      run.span?.start();
      send(run);
    } else if (run.ready !== worker || id !== run.request.id) broken(run, worker);
    else if (type === "progress") follow(run, J.progress(run.id, id, value));
    else if (type === "result" && value) follow(run, J.answer(run.id, id, {value}));
    else if (type === "error") follow(run, J.answer(run.id, id, {error: Error(message)}));
    else broken(run, worker);
  }
  function send(run) {
    const {id, work, input} = run.request;
    try { run.ready.postMessage({type: "solve", id, work, job: input}); }
    catch (error) { fail(run, "The analysis could not be sent to its background worker: " + error.message); }
  }
  // Does what the table decided.
  function follow(run, act) {
    if (act?.do === "end") { settle(run, act); return; }
    if (act?.do === "ask") {
      run.request = act.request;
      if (run.ready) send(run); else start(run);
    }
    if (act?.progress) { run.progress = act.progress; for (const fn of run.watching) fn(run.progress); }
  }
  function settle(run, {state, value, revision, error}) {
    quit(run); runs.delete(run.id); run.watching.clear();
    if (state === "done") { run.span?.ready(); run.resolve({value, revision}); } else run.reject(error);
    run.span?.end(state === "done" ? "completed" : state);
  }
  function run(kind, input, options) {
    // Null unless someone records performance.
    const span = WaffleDiagnostics.performance?.queue("analysis", "compute");
    const run = {id: 0, kind, span, workers: new Set(), ready: null, ways: [], timer: 0, request: null, progress: null, watching: new Set()};
    const done = new Promise((resolve, reject) => { run.resolve = resolve; run.reject = reject; });
    const act = J.start(kind, input, options);
    run.id = act.id; runs.set(run.id, run);
    if (act.replaced) settle(runs.get(act.replaced.id), act.replaced);
    follow(run, act);
    return Object.freeze({
      id: run.id, done,
      cancel: () => follow(run, J.cancel(run.id)),
      subscribe(fn) { run.watching.add(fn); if (run.progress) fn(run.progress); return () => run.watching.delete(fn); }
    });
  }
  return Object.freeze({run});
})();
