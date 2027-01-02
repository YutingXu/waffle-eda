"use strict";
if (!globalThis.WaffleJobs && typeof require === "function") require("../../kernel/jobs/jobs.js");
if (!globalThis.WaffleFaults && typeof require === "function") require("../../kernel/faults/faults.js");
if (!globalThis.WaffleHoldingsHost && typeof require === "function") require("./holdings-host.js");
// Runs a job of WaffleJobs for the page: a worker of its own, used for all its requests. The page itself never
// computes a request; when no worker can start or it dies twice, the job fails and says so.
//   run(kind, input, {key, cause, revision}) -> {id, done, cancel(), subscribe(fn(progress)) -> stop()}
//   done resolves to {value, revision}, the revision being the one given at the start; error.cancelled marks a cancel
//   ask(kind, input, {signal, progress(detail)}) -> the value of one run, which signal cancels. progress hears what
//   the worker says; what it throws ends the run
//   open({init, worker, holding}) -> {run, fresh(), close()}   a session, in the kinds' own worker unless one is given: its runs share one worker, which is kept between them. A run
//   ends the one before it. init() gives the parts of what every run reads (an iterable), sent to each new worker of
//   the session before its first request; it hears how long, in ms, sending the last part took. fresh() ends the kept
//   worker, so that the next run starts a new one; close() ends the session, its run too. holding: {id, owner, of,
//   bytes}, for WaffleHoldings.
// A kind's worker is {source() -> text or nothing, file}, one of the two at least, or {make() -> a worker that is not the
// page's own, such as an extension's in its sandbox}, and may say for all kinds that have it:
//   most        how many run at once (all): the next jobs wait their turn. Read whenever one begins or ends
//   idleMs      how long one that has nothing to do is kept for the next job (0). One that answered with an error is
//               not kept: it can be out of memory
//   silenceMs   how long a request may go without an answer or progress (for ever). Then its job fails: it is not asked
//               again, because it would most likely hang again
// The worker posts {type: "ready"} once it runs, then answers {type: "solve", id, work, job} with {type: "progress",
// id, value} messages and one {type: "result", id, value} or {type: "error", id, message, code}. A work that refuses what it was
// asked, with nothing wrong in the worker, posts {type: "refused", id, message, help}: the job's value is then {refused: true,
// reason, help} (help as Waffle.refuse has it), and the worker is kept with what it holds. It answers each {type: "init",
// id, part} with {type: "more", id}, so the page has a turn between two parts, or with an error, which ends the job. Two
// parts are on their way at a time: the worker unpacks one while the page has other work. The request goes once it has all.
// Anything else is a broken worker. A lost request is asked again, so its input is cloned, and the page keeps its own. For
// an input that is large and can be had again, give a function() -> {job, transfer}, or a promise of it: it is called for
// each ask, and what it throws ends the job. The page then holds no copy while the worker works.
//   lasting({service, start, restore, ...})   the one worker of a service that holds state: below
// A job's error has code "worker-not-started", "worker-lost" (twice) or "worker-silent" when that is why it failed.
globalThis.WaffleJobHost = (() => {
  const J = globalThis.WaffleJobs, T = globalThis.WaffleTrace, {hold} = globalThis.WaffleHoldingsHost, now = () => globalThis.performance.now();
  const SECOND_WAY = 4000, GIVE_UP = 15000; // ms: when to try the packaged file beside a silent start, and when to stop waiting
  const stopped = (run, why) => "The " + run.words.name + " stopped: its background worker " + why + ". Nothing was changed. Try again.";
  // homes: where the runs of one worker, or of one session, get their workers. idle: each kept one and its timer.
  const runs = new Map(), homes = new Map();
  const home = (worker = {}, init = null, session = false) => ({worker, idleMs: worker.idleMs || 0, init, session, busy: 0, waiting: new Set(), giving: false, idle: new Map()});
  const full = ({busy, worker: {most = Infinity}}) => busy >= most;
  function homeOf(worker) {
    if (!homes.has(worker)) homes.set(worker, home(worker));
    return homes.get(worker);
  }

  function end(worker) {
    worker.onmessage = worker.onmessageerror = worker.onerror = null;
    worker.terminate();
  }
  function take(from, worker) { clearTimeout(from.idle.get(worker)?.timer); from.idle.delete(worker); }
  function letGo(from, worker) { take(from, worker); end(worker); }
  function keep(from, worker, stamp) {
    worker.onmessage = null;
    worker.onmessageerror = worker.onerror = event => { event.preventDefault?.(); letGo(from, worker); };
    const timer = from.idleMs < Infinity ? setTimeout(letGo, from.idleMs, from, worker) : 0;
    timer.unref?.(); // never keeps a CLI process alive
    from.idle.set(worker, {timer, stamp});
  }
  function quit(run) {
    clearTimeout(run.timer); run.parts = null;
    const {ready: worker} = run;
    if (worker && run.home.idleMs && !run.waits && !run.failed) { run.workers.delete(worker); keep(run.home, worker, run.stamp); }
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
    const {source, file, make, engine} = run.worker;
    // Stateless pools upgrade idle workers when WaffleEngine becomes available; stateful open() sessions stay put.
    const stamp = engine && !run.home.session ? (globalThis.WaffleEngine?.variant || "") : "";
    run.stamp = stamp;
    for (const [kept, info] of [...run.home.idle]) {
      if (info.stamp === stamp) {
        take(run.home, kept); adopt(run, kept);
        run.ready = kept; run.span?.start(); send(run); return;
      }
      letGo(run.home, kept);
    }
    run.ways = make ? [make] : [() => {
      const text = source?.();
      if (!text) return undefined;
      const prelude = engine ? (globalThis.WaffleEngine?.workerSource?.() || "") : "";
      return WaffleWorkerPool.blobWorker(prelude ? prelude + "\n" + text : text);
    }, () => file && WaffleWorkerPool.script(file)];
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
    else if (type === "refused" && !run.parts) { heardAll(run); follow(run, J.answer(run.id, id, {value: {refused: true, reason: message, ...(data.help && {help: data.help})}})); }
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
    try { run.ready.postMessage({type: "solve", id, work, job, signed: WaffleLayers.signed.pairs()}, transfer); }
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
  function open({init, worker, holding} = {}) {
    const own = home({idleMs: Infinity}, init, true), held = holding && hold({...holding, busy: () => !!own.busy});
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
      close() { own.idleMs = 0; current?.cancel(); fresh(); held?.end(); }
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
  /** One worker that is kept for what it holds, and replaced when it is lost: a service of WaffleFaults, which says
   *  whether it is started again. What waited is asked again then, each request alone, so that one which loses its worker
   *  again is known: it is given up, and the others go on.
   *    service      for WaffleFaults.service; name and says are also in the messages
   *    subject(...args) -> {id, says}, if it is given: what a request is about, for WaffleFaults.lost. One that was given up
   *                 is refused (code "service-failed") until it is tried again. Without it every request is its own, once
   *    start(heard, lost) -> io, or a promise of it: {run(...args) -> promise, close(error)}. Once its worker is gone every run
   *                 rejects with code "worker-lost". Asked again, it is called with the same args, so it builds its message
   *                 anew each time: one that was posted may be empty (what was transferred, or freed once it was
   *                 answered). Only with "discard", where nothing is asked twice, may it hand the args themselves over.
   *                 One whose worker lives, but no longer holds what it needs, rejects
   *                 with "worker-outdated". heard(arg) says that the worker has begun the request with that argument: the time
   *                 it may be silent starts again. lost(error) says that the worker is gone, also when nothing was asked of it
   *    restore(io, n)   the one place where a new worker is told what it starts from; n counts the workers before it. May
   *                 be a promise. Returns nothing, or a function(...args) -> the error of a request that no longer holds
   *    told(...args)    this request only tells the worker what its owner knows: lost, it is done
   *    silenceMs(begun, ...args)   how long this request may go without an answer (0: for ever). Then it fails, and is
   *                 not asked again: it would most likely hang again
   *    holding      what it holds, for WaffleHoldings: {of(), bytes(), needed()}. By its rule it is let go, and the next
   *                 request starts another. One that is replayed is not: its owner would have to give it everything again
   *    busy()       it works on something its owner sent beside the requests, and says with used() when that has ended
   *    revision()   the design's, for the record of failures
   *  -> {run(...args) -> promise with drop(error), which gives the request up; open() starts the worker ahead of its
   *      first request; close(error) ends it with all that waits: the next request begins anew; retry(); used(); state} */
  function lasting({service, subject, start, restore = () => null, told = () => false, silenceMs = () => 0, holding, busy = () => false, revision}) {
    const F = globalThis.WaffleFaults, requests = new Set(), coded = (text, code, cause) => Object.assign(Error(text, {cause}), {code});
    let key = 0, io = null, stands = null, started = 0, renewing = null, held = null, cold = 0, why = null, next = null, dropped = null, asks = 0;   // why, next, dropped: the last loss, what was decided, and the request given up then
    const running = () => !!requests.size || !!renewing || busy();
    // It holds something from the start of a worker to its end. The first answer says what it takes to have it.
    function stand(worker) {
      if (io) held.end();
      io = worker; stands = null;
      if (!io) return;
      cold = now();
      held = hold({id: service.id, owner: service.owner, ...holding, busy: running, ...(service.recovery !== "replay" && {letGo})});
    }
    function letGo(why) { if (why === "left") close(); else end(); }
    function end(error) { const was = io; stand(null); was?.close(error); }
    const state = () => key ? F.state(key) : "ready", used = () => { if (io) held.used(); };
    function begin() { key ||= F.service(service); }
    function left(request) { clearTimeout(request.timer); const waited = requests.delete(request); if (waited) used(); return waited; }
    function done(request, value) {
      if (!left(request)) return;
      if (io && cold) { held.built(now() - cold); cold = 0; }
      request.resolve(value);
    }
    function fail(request, error) { if (left(request)) request.reject(error); }
    const refused = request => coded(F.refused(key, request.id) + (why ? " " + why.message : ""), "service-failed", why);
    // (What a worker says counts for itself alone: one that was replaced may still have a word on its way.)
    function launch() {
      let own = null;
      const heard = arg => { for (const request of requests) if (own && request.asked === own && request.args.includes(arg)) listen(request, true); };
      started++;
      const made = start(heard, error => { if (own) gone(own, "crash", error); });
      return made.then ? made.then(opened => own = opened) : own = made;
    }
    // The worker is gone: once for each. What it was asked ends or waits again as each answer comes (ask): one that was
    // answered before it was lost is not asked again. What it was not asked yet waits for the next, or has failed.
    function gone(was, kind, error, silent) {
      if (was !== io) return;
      const asked = silent ? [silent] : renewing ? undefined : [...requests].filter(request => request.asked === was);
      stand(null); why = error;
      next = F.lost(key, kind, revision?.(), asked);   // (before it is closed: what it held says which revision)
      dropped = next.do === "drop" ? asked[0] : null;
      for (const request of requests) {
        clearTimeout(request.timer);
        if (next.do === "fail" && !request.asked) fail(request, refused(request));
      }
      was.close(error);
      globalThis.console?.warn?.("A background worker was lost (" + service.name + "). " + error.message);
    }
    function ended(request, error) {
      request.asked = null; clearTimeout(request.timer);
      if (told(...request.args)) done(request, true);
      else if (error.code === "worker-outdated") return;
      else if (next.do === "fail" || request === dropped && request.says) fail(request, refused(request));
      else if (!next.again) fail(request, error);
      else if (request === dropped)
        fail(request, coded("The " + service.name + " stopped twice on the same step. If memory is short, close other projects, then try again. " + error.message, "worker-stopped", error));
    }
    function listen(request, begun) {
      clearTimeout(request.timer);
      const ms = silenceMs(begun, ...request.args);
      if (ms) request.timer = setTimeout(() => {
        const was = request.asked, error = Object.assign(coded("The " + service.name + " stopped responding.", "worker-lost"), {hung: true});
        gone(was, "silent", error, request);
        fail(request, request === dropped && request.says ? refused(request) : error); send();
      }, ms);
    }
    function send() {
      if (renewing || F.state(key) === "failed") return;
      if (!requests.size) return;
      if (!stands) { renew(); return; }
      const alone = [...requests].some(request => F.suspect(key, request.id));
      for (const request of requests) {
        if (!request.asked) ask(request);
        if (alone) break;
      }
    }
    function ask(request) {
      const asked = request.asked = io;
      listen(request, false);
      asked.run(...request.args).then(value => { if (asked === io) F.ok(key, request.id); done(request, value); }, error => {
        const lost = error?.code === "worker-lost";
        if (lost) gone(asked, "crash", error);
        else if (asked === io && !error?.cancelled) F.ok(key, request.id);   // (one its sender gave up says nothing of the worker)
        if (!requests.has(request)) return;
        if (!lost && error?.code !== "worker-outdated") { fail(request, error); return; }
        ended(request, error);
        if (!lost && asked === io && !renewing) renew();   // it is told again what it starts from
      }).then(send);
    }
    // Gives a worker what it starts from, a new one if there is none. What cannot start fails all that waits.
    async function renew() {
      const mine = renewing = {};
      let fresh = io;
      try {
        fresh ||= launch();
        if (fresh.then) fresh = await fresh;
        if (renewing !== mine) { fresh?.close(); return; }
        if (io !== fresh) stand(fresh);
        const given = restore(io, started - 1), holds = given?.then ? await given : given;
        if (renewing !== mine) return;
        if (io !== fresh) {
          if (next?.do === "fail") for (const request of requests) if (!request.asked) fail(request, refused(request));
          renewing = null; send(); return;
        }
        stands = holds || (() => null);
        for (const request of requests) { const error = stands(...request.args); if (error) fail(request, error); }
      } catch (error) {
        if (renewing !== mine) return;
        if (io || !fresh?.run) next = F.lost(key, error?.code === "worker-lost" ? "crash" : "start", revision?.());   // (else gone has said so)
        stand(null); why = error; fresh?.close?.();
        for (const request of requests)
          if (told(...request.args)) done(request, true); else fail(request, next.do === "fail" ? refused(request) : error);
      }
      renewing = null;
      send();
    }
    function close(error = Object.assign(Error("The " + service.name + " was closed."), {name: "AbortError", cancelled: true})) {
      renewing = null;
      for (const request of requests) fail(request, error);
      end(error);
      if (key) F.close(key);
      key = 0;
    }
    return Object.freeze({
      get state() { return state(); }, used,
      open() { if (!io) { begin(); stand(launch()); } },
      run(...args) {
        begin();
        const request = {args, ...(subject?.(...args) || {id: ++asks}), asked: null, timer: 0};
        if (F.refused(key, request.id)) return Object.assign(Promise.reject(refused(request)), {drop() {}});
        const answer = new Promise((resolve, reject) => { request.resolve = resolve; request.reject = reject; });
        requests.add(request); send();
        return Object.assign(answer, {drop(error) {
          if (!requests.has(request)) return;
          fail(request, error);
          if (!requests.size) F.calm(key);
          send();
        }});
      },
      retry() { if (key) F.retry(key); }, close
    });
  }
  // Follow WaffleFaults from diagnostics even if job-host loaded before worker-pool.
  globalThis.WaffleDiagnostics?.follow?.(globalThis.WaffleFaults);
  return Object.freeze({run, ask, open, task, lasting});
})();
