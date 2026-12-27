"use strict";
// Runs a job of WaffleJobs for the page: a worker of its own, used for all its requests. The page itself never
// computes a request; when no worker can start or it dies twice, the job fails and says so.
//   run(kind, input, {key, cause, revision}) -> {id, done, cancel(), subscribe(fn(progress)) -> stop()}
//   done resolves to {value, revision}, the revision being the one given at the start; error.cancelled marks a cancel
//   ask(kind, input, {signal, progress(detail)}) -> the value of one run, which signal cancels. progress hears what
//   the worker says; what it throws ends the run
//   open({init, worker}) -> {run, fresh(), close()}   a session, in the kinds' own worker unless one is given: its runs share one worker, which is kept between them. A run
//   ends the one before it. init() gives the parts of what every run reads (an iterable), sent to each new worker of
//   the session before its first request; it hears how long, in ms, sending the last part took. fresh() ends the kept
//   worker, so that the next run starts a new one; close() ends the session, its run too.
// A kind's worker is {source() -> text or nothing, file}, one of the two at least, or {make() -> a worker that is not the
// page's own, such as an extension's in its sandbox}, and may say for all kinds that have it:
//   most        how many run at once (all): the next jobs wait their turn. Read whenever one begins or ends
//   idleMs      how long one that has nothing to do is kept for the next job (0). One that answered with an error is
//               not kept: it can be out of memory
//   silenceMs   how long a request may go without an answer or progress (for ever). Then its job fails: it is not asked
//               again, because it would most likely hang again
// The worker posts {type: "ready"} once it runs, then answers {type: "solve", id, work, job} with {type: "progress",
// id, value} messages and one {type: "result", id, value} or {type: "error", id, message, code}. It answers each {type: "init",
// id, part} with {type: "more", id}, so the page has a turn between two parts, or with an error, which ends the job. Two
// parts are on their way at a time: the worker unpacks one while the page has other work. The request goes once it has all.
// Anything else is a broken worker. A lost request is asked again, so its input is cloned, and the page keeps its own. For
// an input that is large and can be had again, give a function() -> {job, transfer}, or a promise of it: it is called for
// each ask, and what it throws ends the job. The page then holds no copy while the worker works.
// A job's error has code "worker-not-started", "worker-lost" (twice) or "worker-silent" when that is why it failed.
globalThis.WaffleJobHost = (() => {
  const J = globalThis.WaffleJobs, T = globalThis.WaffleTrace;
  const SECOND_WAY = 4000, GIVE_UP = 15000; // ms: when to try the packaged file beside a silent start, and when to stop waiting
  const stopped = (run, why) => "The " + run.words.name + " stopped: its background worker " + why + ". Nothing was changed. Try again.";
  // homes: where the runs of one worker, or of one session, get their workers. idle: each kept one and its timer.
  const runs = new Map(), homes = new Map();
  const home = (worker = {}, init = null) => ({worker, idleMs: worker.idleMs || 0, init, busy: 0, waiting: new Set(), giving: false, idle: new Map()});
  const full = ({busy, worker: {most = Infinity}}) => busy >= most;
  function homeOf(worker) {
    if (!homes.has(worker)) homes.set(worker, home(worker));
    return homes.get(worker);
  }

  function end(worker) {
    worker.onmessage = worker.onmessageerror = worker.onerror = null;
    worker.terminate();
  }
  function take(from, worker) { clearTimeout(from.idle.get(worker)); from.idle.delete(worker); }
  function letGo(from, worker) { take(from, worker); end(worker); }
  function keep(from, worker) {
    worker.onmessage = null;
    worker.onmessageerror = worker.onerror = event => { event.preventDefault?.(); letGo(from, worker); };
    const timer = from.idleMs < Infinity ? setTimeout(letGo, from.idleMs, from, worker) : 0;
    timer.unref?.(); // never keeps a CLI process alive
    from.idle.set(worker, timer);
  }
  function quit(run) {
    clearTimeout(run.timer); run.parts = null;
    const {ready: worker} = run;
    if (worker && run.home.idleMs && !run.waits && !run.failed) { run.workers.delete(worker); keep(run.home, worker); }
    for (const worker of run.workers) end(worker);
    run.workers.clear(); run.ready = null;
  }
  // A run has its place from its first request to its end, also while a new worker takes over from a lost one.
  function enter(run) {
    run.home.waiting.add(run);
    if (!run.home.giving) give(run.home);
  }
  // Gives the free places away, in the order in which they were asked for.
  function give(home) {
    home.giving = false;
    for (const run of home.waiting) {
      if (full(home)) return;
      home.waiting.delete(run); home.busy++; run.placed = true;
      start(run);
    }
  }
  function leave(run) {
    const {home} = run;
    home.waiting.delete(run);
    if (!run.placed) return;
    home.busy--;
    // Not at once: whoever cancels this run may be about to cancel those that wait too, and none of them should start.
    if (home.waiting.size && !home.giving) { home.giving = true; void Promise.resolve().then(() => give(home)); }
  }
  // This worker failed: the table asks for the request once more, or ends the job.
  function fail(run, reason, code) {
    quit(run);
    const act = J.lost(run.id, run.request.id, reason);
    if (code && act?.error) act.error.code = code;
    follow(run, act);
  }
  const unstarted = run => fail(run, "The " + run.words.name + " could not start its background worker. Reopen Waffle and try again.", "worker-not-started");
  function start(run) {
    run.failed = false;
    const [kept] = run.home.idle.keys();
    if (kept) {
      take(run.home, kept); adopt(run, kept);
      run.ready = kept; run.span?.start(); send(run); return;
    }
    const {source, file, make} = run.worker;
    run.ways = make ? [make] : [() => { const text = source(); return text && WaffleWorkerPool.blobWorker(text); }, () => file && WaffleWorkerPool.script(file)];
    run.timer = setTimeout(() => {
      run.timer = setTimeout(() => unstarted(run), GIVE_UP - SECOND_WAY);
      startNext(run);
    }, SECOND_WAY);
    startNext(run);
  }
  // Starts a worker the next way there is; the first one that is ready wins.
  function startNext(run) {
    let worker = null;
    while (!worker && run.ways.length) try { worker = run.ways.shift()(); } catch { /* silent: probe, this way is blocked here */ }
    if (!worker) { if (!run.workers.size) unstarted(run); return; }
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
    if (run.ready) { fail(run, stopped(run, "stopped twice"), "worker-lost"); return; }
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
      if (run.home.init) { run.parts = run.home.init()[Symbol.iterator](); run.sent = 0; feed(run); if (run.parts) feed(run); } else send(run);
    } else if (run.ready !== worker || id !== run.request.id) broken(run, worker);
    else if (type === "more" && run.parts) { run.sent--; feed(run); }
    else if (type === "progress") { listen(run); follow(run, J.progress(run.id, id, value)); }
    else if (type === "result" && value !== undefined) { heardAll(run); follow(run, J.answer(run.id, id, {value})); }
    else if (type === "error") {
      const error = Object.assign(Error(message), data.code && {code: data.code});
      heardAll(run); run.failed = true;
      follow(run, run.parts ? J.fail(run.id, error) : J.answer(run.id, id, {error})); // told half: the job ends
    } else broken(run, worker);
  }
  function heardAll(run) { clearTimeout(run.timer); run.waits = false; }
  // Waits for the worker's next word, for as long as its kind may be silent.
  function listen(run) {
    clearTimeout(run.timer);
    const {silenceMs} = run.worker;
    if (silenceMs) run.timer = setTimeout(() => follow(run, J.fail(run.id, Object.assign(Error(stopped(run, "gave no answer for " + silenceMs / 1000 + " seconds")), {code: "worker-silent"}))), silenceMs);
  }
  // Sends the next part of what the session's runs read, then the request itself.
  function feed(run) {
    const {request: {id}, ready} = run, from = performance.now();
    run.waits = true;
    try {
      const {done, value: part} = run.parts.next(run.took);
      if (done) { if (!run.sent) { run.parts = null; send(run); } return; }
      run.sent++;
      ready.postMessage({type: "init", id, part});
    } catch (error) { follow(run, J.fail(run.id, error)); return; }
    run.took = performance.now() - from;
  }
  function send(run) {
    const {input} = run.request;
    run.waits = true;
    if (typeof input === "function") make(run, input); else post(run, {job: input});
  }
  async function make(run, input) {
    const {request, ready} = run, waited = () => run.request === request && run.ready === ready;   // not cancelled or lost meanwhile
    try { const made = await input(); if (waited()) post(run, made); }
    catch (error) { if (waited()) follow(run, J.fail(run.id, error)); }
  }
  function post(run, {job, transfer = []}) {
    const {id, work} = run.request;
    listen(run);
    try { run.ready.postMessage({type: "solve", id, work, job}, transfer); }
    catch (error) { fail(run, "The " + run.words.name + " could not be sent to its background worker: " + error.message); }
  }
  // Does what the table decided.
  function follow(run, act) {
    if (act?.do === "end") { settle(run, act); return; }
    if (act?.do === "ask") {
      run.request = act.request;
      if (run.ready) send(run); else if (run.placed) start(run); else enter(run);
    }
    if (act?.progress) { run.progress = act.progress; for (const fn of run.watching) fn(run.progress); }
  }
  function settle(run, {state, value, revision, error}) {
    quit(run); leave(run); runs.delete(run.id); run.watching.clear();
    if (state === "done") { run.span?.ready(); run.resolve({value, revision}); } else run.reject(error);
    run.span?.end(state === "done" ? "completed" : state);
  }
  function run(kind, input, options) { return begin(kind, input, options, homeOf(J.workerOf(kind))); }
  function begin(kind, input, options, home, worker = J.workerOf(kind)) {
    // Null unless someone records performance.
    const words = J.wordsOf(kind), span = WaffleDiagnostics.performance?.queue(words.record, "compute");
    const run = {id: 0, worker, words, span, home, placed: false, workers: new Set(), ready: null, waits: false, failed: false, parts: null, sent: 0, took: 0, ways: [], timer: 0, request: null, progress: null, watching: new Set()};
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
  async function ask(kind, input, {signal, progress} = {}) {
    const cancelled = () => Object.assign(Error("The " + J.wordsOf(kind).name + " was cancelled."), {name: "AbortError", cancelled: true});
    if (signal?.aborted) throw cancelled();
    const job = run(kind, input);
    let fault = null;
    if (progress) job.subscribe(({detail}) => {
      if (!detail || fault) return;
      try { progress(detail); } catch (error) { fault = error; job.cancel(); } // silent: cancelled, and thrown below
    });
    signal?.addEventListener("abort", job.cancel, {once: true});
    try { return (await job.done).value; }
    catch (error) { throw fault || (error.cancelled ? cancelled() : error); }
    finally { signal?.removeEventListener("abort", job.cancel); }
  }
  function open({init, worker} = {}) {
    const own = home({idleMs: Infinity}, init);
    let current = null;
    const fresh = () => { for (const worker of own.idle.keys()) letGo(own, worker); };
    return Object.freeze({
      run(kind, input, options) {
        if (!own.idleMs) throw Error("The session is closed.");
        const mine = current = begin(kind, input, {...options, key: own}, own, worker), over = () => { if (current === mine) current = null; };
        mine.done.then(over, over);
        return mine;
      },
      fresh,
      close() { own.idleMs = 0; current?.cancel(); fresh(); }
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
  return Object.freeze({run, ask, open, task});
})();
