"use strict";
// WaffleFollow: the work that follows an edit. What runs next, what is out of date, what is held, and what failed.
// It decides and never waits: it names no timer, promise, frame, worker or part of the page. Its driver
// (shell/workbench/follow-host.js) has those, and tells it of edits, drags and the window.
//
// Ranks, in the order they run: base (others read it), view (drawn from it), derive (content made from content),
// check, idle. After an edit nothing runs before its frame is painted, except work that is
// dispatched: a request to a warm worker, which computes while the frame paints.
//
//   stage(rank, key, fn, {short, dispatch}) -> {current, cancel}   work done once. The last one of a key counts, an
//       edit drops it. fn(current, deadline). short: may share a turn with the short work before it
//   client(spec)   work done again after each edit that moves what it reads:
//     id, owner    who it belongs to (the area its time is recorded under)
//     docs()       the documents (or the project) it is for now      key(doc)   names the work for one of them
//     reads(doc)   the version of what a pass reads, or null when that is not known. Work in flight goes on over an
//                  edit that leaves it as it was, and an answer that comes after it moved is dropped
//     due(doc, o)  whether a pass is needed                          enabled()
//     rank(doc)    default idle                                      delay(o, quiet)   ms; quiet: since the last edit
//     start(doc, slice, o) -> iterator. Each step is a place to stop: undefined goes on while the slice has time, WAIT
//                  ends the slice, any other value is given to the driver, which may wait for it and send the answer.
//                  It returns its result, or nothing when it gave up
//     drag         during a drag: "pause" (default: no step runs, an answer is kept for the drop), "go", or "preview"
//                  (runs only then). A function of the document, when it depends on it
//     dispatch(rank)  start ahead of the frame       yields(doc)   not this time: take the turn of its rank
//     unrecorded   "idle" (default) or "sync": record what the journal has not read yet before the first step
//     heavy, owes(doc)   in Efficiency mode a pass with o.heavy follows later, when the work is owed
//     efficiency   plan again when Efficiency mode changes           manual   only queue() starts it, an edit leaves it
//     onDocument(replaced)   done(doc, result)   failed(doc, error)   moved()   its work was planned or has ended
//   plan(id, o)    again from the start, whatever is in flight: what reads() cannot tell has changed. o: now, force, and
//                  doc: only that document's, the others' work goes on
//   queue(id, doc, rank, o)   cancel(id, doc)   pending(id, doc)   running(id)
//   state(id, doc) -> "current" | "pending" | "old" | "failed"     fault(id, doc) -> the error of the last pass that
//                  ended, if it failed: also while the next one is under way. cancel() forgets it
//   again(o)       returned by a pass that gave up: it is planned again
//   hold(rank, {owner, reason, limit}) -> release    nothing of this rank or later starts, dispatched work included
globalThis.WaffleFollow = (() => {
  const RANKS = Object.freeze({base: 0, view: 1, derive: 2, check: 3, idle: 4}), NAMES = Object.keys(RANKS), IDLE = RANKS.idle;
  const WAIT = Object.freeze({wait: true}), AGAIN = Symbol("again"), call = (fn, ...a) => fn(...a), now = () => globalThis.performance?.now?.() ?? Date.now();
  // Until a driver takes over, nothing runs.
  const NONE = {next() {}, dispatch() {}, timer() {}, untimer() {}, wait() {}, follow() {}, dragging: () => null, sparing: () => false,
    unrecorded: () => false, record() {}, span: () => null, carry: fn => fn, report() {}};
  const clients = new Map(), staged = new Map(), newest = new Map(), holds = new Set(), timers = new Map(), answers = new Map();
  const stats = {runs: 0, slices: 0, abandoned: 0, kept: 0, last: {}};
  let driver = NONE, asked = null, painted = false, seen = true, stepping = false, serial = 0;
  // edits: how many were seen (work notes it when it is made). owed: edits not planned yet. sent: a plan has left since
  // the last frame. cause: in the trace, what a plan asks for belongs to the last edit.
  let edits = 0, editedAt = -Infinity, owed = false, sent = false, cause = call, replacement = 0;

  function rankOf(name) {
    if (!Object.hasOwn(RANKS, name)) throw RangeError("Unknown rank: " + name);
    return RANKS[name];
  }
  function timer(ms, fn) { const id = ++serial; timers.set(id, driver.carry(fn)); driver.timer(id, ms); return id; }
  function untimer(id) { if (timers.delete(id)) driver.untimer(id); return 0; }

  // ---------------------------------------------------------------- the order
  function held() { let rank = Infinity; for (const h of holds) rank = Math.min(rank, h.rank); return rank; }
  function paused({c, d}) {
    const how = typeof c.drag === "function" ? attempt(c, d, () => c.drag(d)) : c.drag;
    return how !== "go" && !!driver.dragging() !== (how === "preview");
  }
  const may = (job, before = held()) => seen && job.rank < before && !(job.task && paused(job.task));
  function first() {
    const before = held();
    let best = null;
    for (const job of staged.values()) if ((!best || job.rank < best.rank) && may(job, before)) best = job;
    return best;
  }
  // Asks the driver for the turn the first work needs: "paint" (after the next frame is painted), "turn" (the next
  // task, so that input goes first), "idle", or null.
  function arrange() {
    if (stepping) return;
    const job = first(), when = !job ? null : !painted ? "paint" : job.rank === IDLE ? "idle" : "turn";
    if (when !== asked) driver.next(asked = when);
  }
  function repaint() { painted = false; if (asked) driver.next(asked = null); }
  function deliver(job, deadline) {
    staged.delete(job.key);
    if (job.task) slice(job, deadline);
    else if (job.span) job.span.run(job.fn, job.current, deadline);
    else job.fn(job.current, deadline);
  }
  function within(fn, ...a) {
    const outer = stepping;
    stepping = true;
    try { return fn(...a); } finally { stepping = outer; arrange(); }
  }
  function turn(job, deadline) {
    const end = now() + 6, share = {timeRemaining: () => Math.max(0, end - now())};
    deliver(job, job.short && job.rank === RANKS.view ? share : deadline);
    // Short neighbours share the turn while there is time. When a view takes another slice, that comes before derived work.
    while (painted && job.rank < RANKS.derive && share.timeRemaining() >= 2) {
      const next = first();
      if (!next?.short || next.rank <= job.rank || next.rank > RANKS.derive) return;
      deliver(job = next, share);
    }
  }
  /** The turn that was asked for. */
  function step(deadline) {
    const was = asked;
    asked = null;
    if (!seen) return;
    painted = true;
    within(() => { const job = first(); if (job && (job.rank < IDLE || was === "idle")) turn(job, was === "idle" ? deadline : undefined); });
  }
  /** Work that may go ahead of the frame: every listener of the edit has staged its own by now. */
  function dispatch(job) {
    const {c, d} = job.task || {};
    if (staged.get(job.key) !== job || !may(job) || c?.yields && attempt(c, d, () => c.yields(d))) return;
    if (staged.get(job.key) === job) within(turn, job); // (else yields() threw)
  }

  // ---------------------------------------------------------------- work done once
  function stage(rank, key, fn, o = {}) {
    const job = {key, rank: rankOf(rank), fn, short: !!o.short, current: () => newest.get(key) === job, span: null};
    staged.get(key)?.span?.end("cancelled");
    job.span = driver.span("editor", "request", rank);
    newest.set(key, job); staged.set(key, job);
    if (o.dispatch && may(job)) driver.dispatch(job);
    arrange();
    return {current: job.current, cancel() {
      if (!job.current()) return;
      newest.delete(key);
      if (staged.get(key) === job) { job.span?.end("cancelled"); staged.delete(key); arrange(); }
    }};
  }
  function hold(rank, {owner, reason, limit = 0}) {
    const h = {rank: rankOf(rank), owner, reason, since: now()};
    let due = 0;
    const release = () => { if (holds.delete(h)) { untimer(due); arrange(); } };
    holds.add(h);
    if (limit) due = timer(limit, release);
    arrange();
    return release;
  }

  // ---------------------------------------------------------------- the work of clients
  // A slice: idle time gives what is left of it (8 ms at most); the first step always runs.
  function sliceOf(deadline, rank) {
    const from = now(), cap = rank === RANKS.check ? 8 : !deadline || deadline.didTimeout || rank !== IDLE ? 6 : Math.min(8, Math.max(2, (deadline.timeRemaining?.() ?? 8) - 1));
    return {from, timeRemaining: () => Math.max(0, cap - (now() - from)), expired: () => now() - from >= cap};
  }
  const readsOf = (c, d) => { try { return c.reads(d) ?? null; } catch (error) { driver.report(c.id, error); return null; } };
  // What work read is not as it was. Where that is not known any edit counts, but for a manual client's.
  const moved = ({c, d, reads, edit}) => { const now = c.manual && reads === null ? null : readsOf(c, d); return now === null ? !c.manual && edit !== edits : now !== reads; };
  const rankFor = (c, d) => c.rank?.(d) || "idle";
  function drop(c, key) {
    const task = c.tasks.get(key);
    if (!task) return;
    c.tasks.delete(key); answers.delete(task.waits);
    if (staged.get(key)?.task === task) staged.delete(key);
    if (task.it) { stats.abandoned++; try { task.it.return?.(); } catch { /* silent: best-effort-cleanup */ } }
    task.span?.end("cancelled");
    c.moved?.();
  }
  function untime(c, d) { const t = c.timers.get(d); if (t) { untimer(t.id); c.timers.delete(d); c.moved?.(); } }
  // A hook of a client that throws is that client's failure for the document, and stops nobody else.
  function refuse(c, d, error) {
    untime(c, d);
    for (const task of [...c.tasks.values()]) if (task.d === d) drop(c, task.key);
    c.last.set(d, {state: "failed", error});
    c.moved?.();
    driver.report(c.id, error);
    c.failed?.(d, error);
  }
  function attempt(c, d, fn) { try { return fn(); } catch (error) { refuse(c, d, error); return undefined; } }
  // only: one document's work; without it, all of the client's.
  function stop(c, only) {
    for (const d of [...c.timers.keys()]) if (!only || d === only) untime(c, d);
    for (const task of [...c.tasks.values()]) if (!only || task.d === only) drop(c, task.key);
    if (!only) c.heavyTimer = untimer(c.heavyTimer);
  }
  function put(task, rank) {
    const {c, d, key} = task, job = {key, rank, task};
    staged.set(key, job);
    if (!task.it && c.dispatch && attempt(c, d, () => c.dispatch(NAMES[rank]))) driver.dispatch(job);
    arrange();
  }
  // Starts a document's work, or goes on with it. o.restart replaces what is in flight, once.
  function queue(c, d, rank, o = {}) {
    const key = c.key(d), was = c.tasks.get(key);
    if (!o.restart && was?.waits) return;
    if (!o.restart && was?.it) { put(was, rankOf(rank)); return; }
    drop(c, key);
    const task = {c, d, key, o: o.restart ? {...o, restart: false} : o, edit: edits, reads: readsOf(c, d), it: null, waits: 0, answer: null, over: false, ended: false, slice: null,
      span: driver.span(c.owner, c.manual ? "compute" : "check", c.id)};
    c.tasks.set(key, task);
    c.moved?.();
    put(task, rankOf(rank));
  }
  function end(task, state, error) {
    const {c, d, key} = task;
    task.ended = true;
    if (c.tasks.get(key) === task) c.tasks.delete(key);
    // (a pass that gave up tells nothing: a failure before it stands)
    if (state !== "old" || c.last.get(d)?.state !== "failed") c.last.set(d, {state, error, reads: task.reads, edit: task.edit});
    c.moved?.();
  }
  function fail(task, error) {
    answers.delete(task.waits);
    task.span?.end("failed");
    end(task, "failed", error);
    driver.report(task.c.id, error);
    task.c.failed?.(task.d, error);
  }
  function finish(task, value) {
    const {c, d} = task;
    if (value?.[AGAIN]) { drop(c, task.key); planClient(c, {...value[AGAIN], follows: true}); return; }
    end(task, value == null ? "old" : "done");
    if (value != null) { task.span?.ready(); c.done?.(d, value); }
    task.span?.end("completed");
    if (c.owes && !task.o.heavy) later(c, task.o, c.docs?.() || []);
    // It went on over an edit. If it gave up for that edit after all, nothing else asks for it again.
    if (task.over && !c.tasks.has(task.key)) ask(c, d, {});
  }
  const ask = (c, d, o) => attempt(c, d, () => { if (c.due(d, o)) queue(c, d, rankFor(c, d), o); });
  // What it read has moved. The edit that did it plans the work, unless nothing said so.
  function again(task) {
    const {c, d, o} = task;
    drop(c, task.key);
    if (!owed || c.manual) ask(c, d, o);
  }
  function slice(job, deadline) {
    const {task, rank} = job, {c, d} = task;
    if (!task.it && driver.unrecorded()) {
      const how = typeof c.unrecorded === "function" ? attempt(c, d, () => c.unrecorded(d)) : c.unrecorded;
      if (c.tasks.get(task.key) !== task) return; // (it threw)
      if (rank === IDLE && how === "sync") driver.record();
      if (rank !== IDLE || how === "sync") { put(task, IDLE); return; }
    }
    if (task.answer && moved(task)) { again(task); return; }
    if (task.span) task.span.turn(advance, task, rank, deadline); else advance(task, rank, deadline);
  }
  function advance(task, rank, deadline) {
    const {c, d} = task, mine = () => c.tasks.get(task.key) === task;
    task.slice = sliceOf(deadline, rank);
    stats.slices++;
    try {
      if (!task.it) {
        // The work reads the slice it is in through this view.
        const view = {timeRemaining: () => task.slice.timeRemaining(), expired: () => task.slice.expired(), rank: NAMES[rank]};
        task.span?.start();
        task.reads = readsOf(c, d); task.edit = edits;
        task.it = c.start(d, view, task.o);
        stats.runs++;
      }
      while (task.it) {
        const answer = task.answer;
        task.answer = null;
        const {done, value} = answer && "error" in answer ? task.it.throw(answer.error) : task.it.next(answer?.value);
        if (!mine()) { if (!done) task.it.return?.(); return; } // (it was ended from inside its own step)
        if (done) {
          stats.last[c.id] = {ms: Math.round((now() - task.slice.from) * 1000) / 1000, doc: d.id, rank: NAMES[rank]};
          finish(task, value);
          return;
        }
        if (value !== undefined && value !== WAIT) {
          const id = task.waits = ++serial;
          answers.set(id, {task, rank});
          driver.wait(id, value);
          return;
        }
        if (value === WAIT || task.slice.expired()) { put(task, IDLE); return; }
      }
      finish(task);
    } catch (error) {
      if (mine() || task.ended) fail(task, error); else driver.report(c.id, error);
    }
  }
  /** What a value came to that the driver waited for: {value} or {error}. It is heard at once, unless its rank is
   *  held, the window is hidden or a drag is on: then it is kept until the work may go on. */
  function answer(id, result) {
    const at = answers.get(id);
    if (!at) return;
    const {task, rank} = at;
    answers.delete(id); task.waits = 0; task.answer = result;
    const job = {key: task.key, rank, task};
    if (may(job)) within(slice, job); else put(task, rank);
  }

  // ---------------------------------------------------------------- planning
  const workOf = (c, d) => { const task = c.tasks.get(c.key(d)); return task?.d === d ? task : c.timers.get(d); };
  // o.follows: after an edit, or another document came in front. Work that read nothing of it goes on.
  // o.since (an edit): a document given work since that edit, before it was planned, keeps that.
  function planClient(c, {doc: only, ...o}) {
    if (c.manual) return;
    if (!o.follows || c.enabled && !c.enabled() || !seen) stop(c, only);
    if (c.enabled && !c.enabled()) return;
    if (!seen) { c.missed = true; return; }
    let docs;
    try { docs = c.docs?.() || []; } catch (error) { driver.report(c.id, error); return; }
    const mine = d => !only || d === only;
    const goes = d => { const work = workOf(c, d); return !!work && (o.since != null && work.edit >= o.since || !moved(work)); };
    const kept = new Set(docs.filter(d => mine(d) && attempt(c, d, () => goes(d))));
    for (const d of [...c.timers.keys()]) if (mine(d) && !kept.has(d)) untime(c, d);
    for (const task of [...c.tasks.values()]) if (kept.has(task.d)) { task.over = true; stats.kept++; } else if (mine(task.d)) drop(c, task.key);
    let planned = false;
    for (const d of docs) if (mine(d) && !kept.has(d)) attempt(c, d, () => {
      if (!c.due(d, o)) return;
      planned = true;
      const wait = o.now ? 0 : Math.max(0, +c.delay?.(o, now() - editedAt) || 0);
      if (!wait) { queue(c, d, rankFor(c, d), o); return; }
      const id = timer(wait, () => { untime(c, d); ask(c, d, o); });
      c.timers.set(d, {c, d, id, edit: edits, reads: readsOf(c, d)});
      c.moved?.();
    });
    if (c.heavy) later(c, o, docs, planned);
  }
  // Efficiency mode: the heavy pass after a while without edits, for a document still in work or that owes it.
  function later(c, o, docs, planned = false) {
    const waits = driver.sparing() && docs.some(d => attempt(c, d, () => { const work = workOf(c, d); return !!work && !work.o?.heavy || c.owes?.(d); }));
    if (planned || !waits) c.heavyTimer = untimer(c.heavyTimer);
    if (waits && !c.heavyTimer) c.heavyTimer = timer(8000, () => {
      c.heavyTimer = 0;
      const heavy = {...o, heavy: true, now: true, restart: true};
      for (const d of c.docs?.() || []) attempt(c, d, () => { if (c.tasks.has(c.key(d)) || c.due(d, heavy)) queue(c, d, "idle", heavy); });
    });
  }
  const planAll = o => { replacement = untimer(replacement); for (const c of [...clients.values()]) planClient(c, {follows: true, ...o}); };
  const known = id => { const c = clients.get(id); if (!c) throw Error(id + " is not a client."); return c; };
  function client(spec) {
    for (const name of ["id", "owner", "key", "reads", "due", "start"]) if (!spec?.[name]) throw Error("A client needs " + name + ".");
    if (clients.has(spec.id)) stop(clients.get(spec.id));
    clients.set(spec.id, {unrecorded: "idle", drag: "pause", ...spec, tasks: new Map(), timers: new Map(), last: new WeakMap(), heavyTimer: 0, missed: false});
  }
  function pending(id, d) {
    const c = clients.get(id), task = d && c?.tasks.get(c.key(d));
    // (The heavy pass of Efficiency mode is optional after the ordinary one.)
    return !!d && !!c && c.enabled?.() !== false && !!(c.timers.has(d) || task?.d === d && !task.o.heavy);
  }
  function state(id, d) {
    if (pending(id, d)) return "pending";
    const c = clients.get(id), last = d && c?.last.get(d);
    if (last?.state !== "done") return last?.state || "old";
    return (last.reads === null ? last.edit === edits : last.reads === readsOf(c, d)) ? "current" : "old";
  }

  // ---------------------------------------------------------------- what the driver says
  /** An edit is being made: what was staged for the design before it goes. Derived content that lands changes
   *  nothing the rest was staged for, which only waits for its paint. resume() when the edit has staged its own. */
  function edit(derived = false) {
    repaint();
    if (derived) return;
    for (const [key, job] of staged) if (!job.task) { job.span?.end("cancelled"); staged.delete(key); }
    newest.clear();
  }
  /** An edit was made. It is planned in a task of its own (the driver's follow), so that the edit's does not wait and a
   *  request leaves at once. Those that come after it and before the next frame are planned once, in that frame: one
   *  request carries them all, and at most one leaves between two frames. */
  function changed(derived = false) {
    edits++; cause = driver.carry(call);
    if (!derived) editedAt = now();
    if (owed || !clients.size) return;
    owed = true;
    if (!sent) driver.follow();
  }
  function follow() {
    if (!owed) return false;
    const by = cause;
    cause = call; owed = false; sent = true;
    by(planAll, {since: edits});
    return true;
  }
  /** A frame shows the edits. True: it planned them, so the next edit waits for the frame after it (opened()). */
  function frame() { if (!owed) sent = false; return follow(); }
  /** Another project: the work for the one before ends, and the new one's is planned once every listener has let go of it. */
  function left() {
    for (const c of clients.values()) stop(c);
    arrived(true);
    untimer(replacement);
    replacement = timer(0, () => { replacement = 0; planAll(); });
  }
  function arrived(replaced = false) { for (const c of clients.values()) try { c.onDocument?.(replaced); } catch (error) { driver.report(c.id, error); } }
  function show(on) {
    if (on === seen) return;
    seen = on;
    if (!on) { repaint(); return; }
    for (const c of clients.values()) if (c.missed) { c.missed = false; planClient(c, {}); }
    arrange();
  }

  return Object.freeze({WAIT, again: (o = {}) => ({[AGAIN]: o}), stage, hold, client, pending, state,
    plan: (id, o = {}) => cause(planClient, known(id), {...o, follows: false}),
    queue(id, d, rank = "idle", o) { const c = known(id); rankOf(rank); attempt(c, d, () => queue(c, d, rank, o)); },
    cancel(id, d) { const c = known(id); stop(c, d); if (d) c.last.delete(d); else c.last = new WeakMap(); c.moved?.(); arrange(); },
    fault(id, d) { const c = clients.get(id), last = d && c?.last.get(d); return last?.state === "failed" && c.enabled?.() !== false ? last.error : null; },
    running: id => (id ? [clients.get(id)] : [...clients.values()]).some(c => c && [...c.tasks.values()].some(task => task.it)),
    clients: () => [...clients.keys()],
    // armed: clients that wait for a timer. waiting: what is staged, in the order it was. holds: who holds what, and why.
    stats: () => ({...stats, last: {...stats.last}, armed: [...clients.values()].filter(c => c.timers.size || c.heavyTimer).map(c => c.id),
      waiting: [...staged.values()].map(({key, rank}) => ({key, rank: NAMES[rank]})), holds: [...holds].map(h => ({...h, rank: NAMES[h.rank]}))}),
    // For the driver.
    drive(d) { driver = {...NONE, ...d}; asked = null; arrange(); }, step, dispatch, answer, fire(id) { const fn = timers.get(id); if (timers.delete(id)) fn(); },
    edit, resume: arrange, repaint, changed, follow, frame, opened() { sent = false; }, left, arrived, replan: () => planAll({}), show,
    spare() { for (const c of clients.values()) if (c.efficiency) planClient(c, {}); },
    reset() { for (const c of clients.values()) stop(c); edit(); clients.clear(); for (const id of [...timers.keys()]) untimer(id); holds.clear(); answers.clear(); owed = sent = painted = false; seen = true; replacement = 0; cause = call; }});
})();
