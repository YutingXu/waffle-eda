"use strict";
// Runs a job of WaffleJobs for the page: one worker per job, used for all its requests and ended with it. The page
// itself never computes a request; when no worker can start or it dies twice, the job fails and says so.
//   run(kind, input, {key, cause, revision}) -> {id, done, cancel(), subscribe(fn(progress)) -> stop()}
//   done resolves to {value, revision}, the revision being the one given at the start; error.cancelled marks a cancel
//   open({init}) -> {run, fresh(), close()}   a session: its runs share one worker, which is kept between them. A run
//   ends the one before it. init() gives the parts of what every run reads (an iterable), sent to each new worker of
//   the session before its first request; it hears how long, in ms, sending the last part took. fresh() ends the kept
//   worker, so that the next run starts a new one; close() ends the session, its run too.
// The worker posts {type: "ready"} once it runs, then answers {type: "solve", id, work, job} with {type: "progress",
// id, value} messages and one {type: "result", id, value} or {type: "error", id, message}. It answers each {type: "init",
// id, part} with {type: "more", id}, so the page has a turn between two parts, or with an error, which ends the job.
// Anything else is a broken worker. An input is cloned, never transferred: a lost request is asked again with the same input.
globalThis.WaffleJobHost = (() => {
  const J = globalThis.WaffleJobs, T = globalThis.WaffleTrace;
  const SECOND_WAY = 4000, GIVE_UP = 15000; // ms: when to try the packaged file beside a silent start, and when to stop waiting
  const workerOf = run => "The background worker for this " + run.words.name;
  const notStarted = run => workerOf(run) + " did not start.", stoppedTwice = run => workerOf(run) + " stopped twice.";
  const runs = new Map();

  function end(worker) {
    worker.onmessage = worker.onmessageerror = worker.onerror = null;
    worker.terminate();
  }
  function quit(run) {
    clearTimeout(run.timer); run.parts = null;
    const {session, ready: worker} = run;
    if (worker && session && !session.closed && !run.waits) { // it has answered all that it was asked
      run.workers.delete(worker);
      session.worker = worker; worker.onmessage = null;
      worker.onmessageerror = worker.onerror = event => { event.preventDefault?.(); session.fresh(); };
    }
    for (const worker of run.workers) end(worker);
    run.workers.clear(); run.ready = null;
  }
  // This worker failed: the table asks for the request once more, or ends the job.
  const fail = (run, reason) => { quit(run); follow(run, J.lost(run.id, run.request.id, reason)); };
  function start(run) {
    const kept = run.session?.worker;
    if (kept) { run.session.worker = null; adopt(run, kept); run.ready = kept; run.span?.start(); send(run); return; }
    const {source, file} = J.workerOf(run.kind);
    run.ways = [() => WaffleWorkerPool.blobWorker(source()), () => WaffleWorkerPool.script(file)];
    run.timer = setTimeout(() => {
      run.timer = setTimeout(() => fail(run, notStarted(run)), GIVE_UP - SECOND_WAY);
      startNext(run);
    }, SECOND_WAY);
    startNext(run);
  }
  // Starts a worker the next way there is; the first one that is ready wins.
  function startNext(run) {
    let worker = null;
    while (!worker && run.ways.length) try { worker = run.ways.shift()(); } catch { /* silent: probe, this way is blocked here */ }
    if (!worker) { if (!run.workers.size) fail(run, notStarted(run)); return; }
    T.count(run.id, "worker");
    adopt(run, worker);
  }
  function adopt(run, worker) {
    run.workers.add(worker);
    worker.onmessage = ({data}) => heard(run, worker, data);
    worker.onmessageerror = () => broken(run, worker);
    worker.onerror = event => { event.preventDefault?.(); broken(run, worker); };
  }
  function broken(run, worker) {
    if (run.ready) { fail(run, stoppedTwice(run)); return; }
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
      if (run.session?.init) { run.parts = run.session.init()[Symbol.iterator](); feed(run); } else send(run);
    } else if (run.ready !== worker || id !== run.request.id) broken(run, worker);
    else if (type === "more" && run.parts) feed(run);
    else if (type === "progress") follow(run, J.progress(run.id, id, value));
    else if (type === "result" && value) { run.waits = false; follow(run, J.answer(run.id, id, {value})); }
    else if (type === "error" && run.parts) follow(run, J.fail(run.id, Error(message))); // told half: the job ends, the worker is not kept
    else if (type === "error") { run.waits = false; follow(run, J.answer(run.id, id, {error: Error(message)})); }
    else broken(run, worker);
  }
  // Sends the next part of what the session's runs read, then the request itself.
  function feed(run) {
    const {request: {id}, ready} = run, from = performance.now();
    run.waits = true;
    try {
      const {done, value: part} = run.parts.next(run.took);
      if (done) { run.parts = null; send(run); return; }
      ready.postMessage({type: "init", id, part});
    } catch (error) { follow(run, J.fail(run.id, error)); return; }
    run.took = performance.now() - from;
  }
  function send(run) {
    const {id, work, input} = run.request;
    run.waits = true;
    try { run.ready.postMessage({type: "solve", id, work, job: input}); }
    catch (error) { fail(run, "The " + run.words.name + " could not be sent to its background worker: " + error.message); }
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
  function run(kind, input, options) { return begin(kind, input, options, null); }
  function begin(kind, input, options, session) {
    // Null unless someone records performance.
    const words = J.wordsOf(kind), span = WaffleDiagnostics.performance?.queue(words.record, "compute");
    const run = {id: 0, kind, words, span, session, workers: new Set(), ready: null, waits: false, parts: null, took: 0, ways: [], timer: 0, request: null, progress: null, watching: new Set()};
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
  function open({init} = {}) {
    const session = {init, worker: null, closed: false, fresh};
    let current = null;
    function fresh() { if (session.worker) end(session.worker); session.worker = null; }
    return Object.freeze({
      run(kind, input, options) {
        if (session.closed) throw Error("The session is closed.");
        const mine = current = begin(kind, input, {...options, key: session}, session), over = () => { if (current === mine) current = null; };
        mine.done.then(over, over);
        return mine;
      },
      fresh,
      close() { session.closed = true; current?.cancel(); fresh(); }
    });
  }
  /** Work of the page around its jobs, under the one handle that a dialog shows: the same as run() gives. Cancel ends
   *  it at once, whatever it waits for; what comes later is dropped. body is given
   *    signal      aborted by a cancel
   *    show(p)     its own progress
   *    use(job)    waits for a job, which a cancel ends too, and resolves to its value */
  function task(body) {
    const stop = new AbortController(), watching = new Set();
    let progress = null, job = null, over = false, give, refuse;
    const done = new Promise((resolve, reject) => { give = resolve; refuse = reject; });
    const end = (how, x) => { if (over) return; over = true; watching.clear(); how(x); };
    const show = p => { if (over) return; progress = p; for (const fn of watching) fn(p); };
    async function use(next) {
      stop.signal.throwIfAborted();
      job = next;
      try { return (await next.done).value; } finally { job = null; }
    }
    body({signal: stop.signal, show, use}).then(x => end(give, x), error => { end(refuse, error); }); // silent: cancelled; else done has it
    return Object.freeze({
      done,
      cancel() {
        if (over) return;
        const reason = Object.assign(Error("Cancelled."), {cancelled: true});
        stop.abort(reason); job?.cancel(); end(refuse, reason);
      },
      subscribe(fn) { if (over) return () => {}; watching.add(fn); if (progress) fn(progress); return () => watching.delete(fn); }
    });
  }
  return Object.freeze({run, open, task});
})();
