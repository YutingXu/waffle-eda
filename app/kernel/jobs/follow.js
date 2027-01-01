"use strict";
// Post-edit work scheduler (app/kernel/jobs/follow.js): pure state machine driven by follow-host.
globalThis.WaffleFollow = (() => {
  const RANKS = Object.freeze({base: 0, view: 1, derive: 2, check: 3, idle: 4}), NAMES = Object.keys(RANKS), IDLE = RANKS.idle;
  // KEEP: task finished without clearing an existing fault (and skips done()).
  const WAIT = Object.freeze({wait: true}), KEEP = Object.freeze({keep: true}), AGAIN = Symbol("again"), call = (fn, ...a) => fn(...a), now = () => globalThis.performance?.now?.() ?? Date.now();
  const NONE = {next() {}, dispatch() {}, timer() {}, untimer() {}, wait() {}, follow() {}, dragging: () => null, sparing: () => false, unrecorded: () => false, record() {}, span: () => null, carry: fn => fn, report() {}};
  const clients = new Map(), staged = new Map(), newest = new Map(), holds = new Set(), timers = new Map(), answers = new Map();
  const stats = {runs: 0, slices: 0, abandoned: 0, kept: 0, last: {}};
  let driver = NONE, asked = null, painted = false, seen = true, stepping = false, serial = 0, edits = 0, editedAt = -Infinity, owed = false, sent = false, cause = call, replacement = 0;

  const rankOf = name => { if (!Object.hasOwn(RANKS, name)) throw RangeError("Unknown rank: " + name); return RANKS[name]; };
  const timer = (ms, fn) => { const id = ++serial; timers.set(id, driver.carry(fn)); driver.timer(id, ms); return id; };
  const untimer = id => { if (timers.delete(id)) driver.untimer(id); return 0; };
  const held = () => { let r = Infinity; for (const h of holds) r = Math.min(r, h.rank); return r; };
  const paused = ({c, d}) => { const how = typeof c.drag === "function" ? attempt(c, d, () => c.drag(d)) : c.drag; return how !== "go" && !!driver.dragging() !== (how === "preview"); };
  const may = (job, before = held()) => seen && job.rank < before && !(job.task && paused(job.task));
  const first = () => { const before = held(); let best = null; for (const j of staged.values()) if ((!best || j.rank < best.rank) && may(j, before)) best = j; return best; };
  const arrange = () => { if (stepping) return; const j = first(), w = !j ? null : !painted ? "paint" : j.rank === IDLE ? "idle" : "turn"; if (w !== asked) driver.next(asked = w); };
  const repaint = () => { painted = false; if (asked) driver.next(asked = null); };
  const deliver = (j, dl) => { staged.delete(j.key); if (j.task) slice(j, dl); else if (j.span) j.span.run(j.fn, j.current, dl); else j.fn(j.current, dl); };
  const within = (fn, ...a) => { const outer = stepping; stepping = true; try { return fn(...a); } finally { stepping = outer; arrange(); } };
  function turn(job, deadline) {
    const end = now() + 6, share = {timeRemaining: () => Math.max(0, end - now())};
    deliver(job, job.short && job.rank === RANKS.view ? share : deadline);
    while (painted && job.rank < RANKS.derive && share.timeRemaining() >= 2) { const next = first(); if (!next?.short || next.rank <= job.rank || next.rank > RANKS.derive) return; deliver(job = next, share); }
  }
  const step = dl => { const was = asked; asked = null; if (!seen) return; painted = true; within(() => { const j = first(); if (j && (j.rank < IDLE || was === "idle")) turn(j, was === "idle" ? dl : undefined); }); };
  const dispatch = job => { const {c, d} = job.task || {}; if (staged.get(job.key) !== job || !may(job) || c?.yields && attempt(c, d, () => c.yields(d))) return; if (staged.get(job.key) === job) within(turn, job); };
  function stage(rank, key, fn, o = {}) {
    const job = {key, rank: rankOf(rank), fn, short: !!o.short, current: () => newest.get(key) === job, span: null};
    staged.get(key)?.span?.end("cancelled"); job.span = driver.span("editor", "request", rank);
    newest.set(key, job); staged.set(key, job); if (o.dispatch && may(job)) driver.dispatch(job); arrange();
    return {current: job.current, cancel() { if (!job.current()) return; newest.delete(key); if (staged.get(key) === job) { job.span?.end("cancelled"); staged.delete(key); arrange(); } }};
  }
  function hold(rank, {owner, reason, limit = 0}) {
    const h = {rank: rankOf(rank), owner, reason, since: now()}; let due = 0;
    const release = () => { if (holds.delete(h)) { untimer(due); arrange(); } };
    holds.add(h); if (limit) due = timer(limit, release); arrange(); return release;
  }
  const sliceOf = (dl, rank) => { const from = now(), cap = rank === RANKS.check ? 8 : !dl || dl.didTimeout || rank !== IDLE ? 6 : Math.min(8, Math.max(2, (dl.timeRemaining?.() ?? 8) - 1)); return {from, timeRemaining: () => Math.max(0, cap - (now() - from)), expired: () => now() - from >= cap}; };
  const readsOf = (c, d) => { try { return c.reads(d) ?? null; } catch (e) { driver.report(c.id, e); return null; } };
  const moved = ({c, d, reads, edit}) => { const cur = reads === null ? null : readsOf(c, d); return cur === null ? !c.manual && edit !== edits : cur !== reads; };
  const rankFor = (c, d) => c.rank?.(d) || "idle", untime = (c, d) => { const t = c.timers.get(d); if (t) { untimer(t.id); c.timers.delete(d); c.moved?.(); } };
  function drop(c, key) {
    const t = c.tasks.get(key); if (!t) return;
    c.tasks.delete(key); answers.delete(t.waits); if (staged.get(key)?.task === t) staged.delete(key);
    if (t.it) { stats.abandoned++; try { t.it.return?.(); } catch { /* silent: best-effort-cleanup */ } }
    t.span?.end("cancelled"); c.moved?.();
  }
  function attempt(c, d, fn) {
    try { return fn(); } catch (e) { untime(c, d); for (const t of [...c.tasks.values()]) if (t.d === d) drop(c, t.key); c.last.set(d, {state: "failed", error: e}); driver.report(c.id, e); c.moved?.(); c.failed?.(d, e); return undefined; }
  }
  function stop(c, only) { for (const d of [...c.timers.keys()]) if (!only || d === only) untime(c, d); for (const t of [...c.tasks.values()]) if (!only || t.d === only) drop(c, t.key); if (!only) c.heavyTimer = untimer(c.heavyTimer); }
  const put = (task, rank) => { const {c, d, key} = task, job = {key, rank, task}; staged.set(key, job); if (!task.it && c.dispatch && attempt(c, d, () => c.dispatch(NAMES[rank]))) driver.dispatch(job); arrange(); };
  function queue(c, d, rank, o = {}) {
    const key = c.key(d), was = c.tasks.get(key);
    if (!o.restart && was?.d === d && was.waits) return;
    if (!o.restart && was?.d === d && was.it) { put(was, rankOf(rank)); return; }
    drop(c, key);
    const task = {c, d, key, o: o.restart ? {...o, restart: false} : o, edit: edits, reads: readsOf(c, d), it: null, waits: 0, answer: null, over: false, ended: false, slice: null, span: driver.span(c.owner, c.manual ? "compute" : "check", c.id)};
    c.tasks.set(key, task); c.moved?.(); put(task, rankOf(rank));
  }
  const end = (t, state, error) => { const {c, d, key} = t; t.ended = true; if (c.tasks.get(key) === t) c.tasks.delete(key); if (state !== "old" || c.last.get(d)?.state !== "failed") c.last.set(d, {state, error, reads: t.reads, edit: t.edit}); c.moved?.(); };
  const fail = (t, err) => { answers.delete(t.waits); t.span?.end("failed"); end(t, "failed", err); driver.report(t.c.id, err); t.c.failed?.(t.d, err); };
  const ask = (c, d, o) => attempt(c, d, () => { if (c.due(d, o)) queue(c, d, rankFor(c, d), o); });
  function finish(task, value) {
    const {c, d} = task; if (value?.[AGAIN]) { drop(c, task.key); planClient(c, {...value[AGAIN], follows: true}); return; }
    const kept = value == null || value === KEEP;
    end(task, kept ? "old" : "done"); if (!kept) { task.span?.ready(); c.done?.(d, value); }
    task.span?.end("completed"); if (c.owes && !task.o.heavy) later(c, task.o, c.docs?.() || []); if (task.over && !c.tasks.has(task.key)) ask(c, d, {});
  }
  function slice(job, deadline) {
    const {task, rank} = job, {c, d} = task;
    if (!task.it && driver.unrecorded()) {
      const how = typeof c.unrecorded === "function" ? attempt(c, d, () => c.unrecorded(d)) : c.unrecorded;
      if (c.tasks.get(task.key) !== task) return;
      if (rank === IDLE && how === "sync") driver.record();
      if (rank !== IDLE || how === "sync") { put(task, IDLE); return; }
    }
    if (task.answer && moved(task)) { drop(c, task.key); if (!owed || c.manual) ask(c, d, task.o); return; }
    if (task.span) task.span.turn(advance, task, rank, deadline); else advance(task, rank, deadline);
  }
  function advance(task, rank, deadline) {
    const {c, d} = task, mine = () => c.tasks.get(task.key) === task; task.slice = sliceOf(deadline, rank); stats.slices++;
    try {
      if (!task.it) { const view = {timeRemaining: () => task.slice.timeRemaining(), expired: () => task.slice.expired(), rank: NAMES[rank]}; task.span?.start(); task.reads = readsOf(c, d); task.edit = edits; task.it = c.start(d, view, task.o); stats.runs++; }
      while (task.it) {
        const ans = task.answer; task.answer = null;
        const {done, value} = ans && "error" in ans ? task.it.throw(ans.error) : task.it.next(ans?.value);
        if (!mine()) { if (!done) task.it.return?.(); return; }
        if (done) { stats.last[c.id] = {ms: Math.round((now() - task.slice.from) * 1000) / 1000, doc: d.id, rank: NAMES[rank]}; finish(task, value); return; }
        if (value !== undefined && value !== WAIT) { const id = task.waits = ++serial; answers.set(id, {task, rank}); driver.wait(id, value); return; }
        if (value === WAIT || task.slice.expired()) { put(task, IDLE); return; }
      }
      finish(task);
    } catch (e) { if (mine() || task.ended) fail(task, e); else driver.report(c.id, e); }
  }
  const answer = (id, res) => { const at = answers.get(id); if (!at) return; const {task, rank} = at; answers.delete(id); task.waits = 0; task.answer = res; const j = {key: task.key, rank, task}; if (may(j)) within(slice, j); else put(task, rank); };
  const workOf = (c, d) => { const t = c.tasks.get(c.key(d)); return t?.d === d ? t : c.timers.get(d); };
  function planClient(c, {doc: only, ...o}) {
    if (c.manual) return;
    if (!o.follows || c.enabled && !c.enabled() || !seen) stop(c, only);
    if (c.enabled && !c.enabled()) return;
    if (!seen) { c.missed = true; return; }
    let docs; try { docs = c.docs?.() || []; } catch (e) { driver.report(c.id, e); return; }
    const mine = d => !only || d === only, goes = d => { const w = workOf(c, d); return !!w && (o.since != null && w.edit >= o.since || !moved(w)); };
    const kept = new Set(docs.filter(d => mine(d) && attempt(c, d, () => goes(d))));
    for (const d of [...c.timers.keys()]) if (mine(d) && !kept.has(d)) untime(c, d);
    for (const t of [...c.tasks.values()]) if (kept.has(t.d)) { t.over = true; stats.kept++; } else if (mine(t.d)) drop(c, t.key);
    let planned = false;
    for (const d of docs) if (mine(d) && !kept.has(d)) attempt(c, d, () => {
      if (!c.due(d, o)) return; planned = true;
      const wait = o.now ? 0 : Math.max(0, +c.delay?.(o, now() - editedAt) || 0);
      if (!wait) { queue(c, d, rankFor(c, d), o); return; }
      c.timers.set(d, {c, d, id: timer(wait, () => { untime(c, d); ask(c, d, o); }), edit: edits, reads: readsOf(c, d)}); c.moved?.();
    });
    if (c.heavy) later(c, o, docs, planned);
  }
  function later(c, o, docs, planned = false) {
    const waits = driver.sparing() && docs.some(d => attempt(c, d, () => { const w = workOf(c, d); return !!w && !w.o?.heavy || c.owes?.(d); }));
    if (planned || !waits) c.heavyTimer = untimer(c.heavyTimer);
    if (waits && !c.heavyTimer) c.heavyTimer = timer(8000, () => { c.heavyTimer = 0; const h = {...o, heavy: true, now: true, restart: true}; for (const d of c.docs?.() || []) attempt(c, d, () => { if (c.tasks.has(c.key(d)) || c.due(d, h)) queue(c, d, "idle", h); }); });
  }
  const planAll = o => { replacement = untimer(replacement); for (const c of [...clients.values()]) planClient(c, {follows: true, ...o}); };
  const known = id => { const c = clients.get(id); if (!c) throw Error(id + " is not a client."); return c; };
  function client(spec) { for (const n of ["id", "owner", "key", "reads", "due", "start"]) if (!spec?.[n]) throw Error("A client needs " + n + "."); if (clients.has(spec.id)) stop(clients.get(spec.id)); clients.set(spec.id, {unrecorded: "idle", drag: "pause", ...spec, tasks: new Map(), timers: new Map(), last: new WeakMap(), heavyTimer: 0, missed: false}); }
  const pending = (id, d) => { const c = clients.get(id), t = d && c?.tasks.get(c.key(d)); return !!d && !!c && c.enabled?.() !== false && !!(c.timers.has(d) || t?.d === d && !t.o.heavy); };
  const state = (id, d) => { if (pending(id, d)) return "pending"; const c = clients.get(id), l = d && c?.last.get(d); return l?.state !== "done" ? l?.state || "old" : (l.reads === null ? l.edit === edits : l.reads === readsOf(c, d)) ? "current" : "old"; };
  const edit = (derived = false) => { repaint(); if (derived) return; for (const [k, j] of staged) if (!j.task) { j.span?.end("cancelled"); staged.delete(k); } newest.clear(); };
  const changed = (derived = false) => { edits++; cause = driver.carry(call); if (!derived) editedAt = now(); if (!owed && clients.size) { owed = true; if (!sent) driver.follow(); } };
  const follow = () => { if (!owed) return false; const by = cause; cause = call; owed = false; sent = true; by(planAll, {since: edits}); return true; };
  const arrived = (rep = false) => { for (const c of clients.values()) try { c.onDocument?.(rep); } catch (e) { driver.report(c.id, e); } };
  const left = () => { for (const c of clients.values()) stop(c); arrived(true); untimer(replacement); replacement = timer(0, () => { replacement = 0; planAll(); }); };
  const show = on => { if (on === seen) return; seen = on; if (!on) { repaint(); return; } for (const c of clients.values()) if (c.missed) { c.missed = false; planClient(c, {}); } arrange(); };

  return Object.freeze({WAIT, KEEP, again: (o = {}) => ({[AGAIN]: o}), stage, hold, client, pending, state,
    plan: (id, o = {}) => cause(planClient, known(id), {...o, follows: false}),
    queue: (id, d, rank = "idle", o) => { const c = known(id); rankOf(rank); attempt(c, d, () => queue(c, d, rank, o)); },
    stop: (id, d) => { const c = known(id); stop(c, d); c.moved?.(); arrange(); },
    clearFault: (id, d) => { const c = known(id); if (!d || c.last.get(d)?.state !== "failed") return false; c.last.delete(d); c.moved?.(); return true; },
    cancel: (id, d) => { const c = known(id); stop(c, d); if (d) c.last.delete(d); else c.last = new WeakMap(); c.moved?.(); arrange(); },
    fault: (id, d) => { const c = clients.get(id), l = d && c?.last.get(d); return l?.state === "failed" && c.enabled?.() !== false ? l.error : null; },
    running: id => (id ? [clients.get(id)] : [...clients.values()]).some(c => c && [...c.tasks.values()].some(t => t.it)),
    clients: () => [...clients.keys()],
    stats: () => ({...stats, last: {...stats.last}, armed: [...clients.values()].filter(c => c.timers.size || c.heavyTimer).map(c => c.id), waiting: [...staged.values()].map(({key, rank}) => ({key, rank: NAMES[rank]})), holds: [...holds].map(h => ({...h, rank: NAMES[h.rank]}))}),
    drive: d => { driver = {...NONE, ...d}; asked = null; arrange(); }, step, dispatch, answer, fire: id => { const fn = timers.get(id); if (timers.delete(id)) fn(); },
    edit, resume: arrange, repaint, changed, follow, frame: () => { if (!owed) sent = false; return follow(); }, opened: () => { sent = false; }, left, arrived, replan: () => planAll({}), show,
    spare: () => { for (const c of clients.values()) if (c.efficiency) planClient(c, {}); },
    reset() { for (const c of clients.values()) stop(c); edit(); clients.clear(); for (const id of [...timers.keys()]) untimer(id); holds.clear(); answers.clear(); owed = sent = painted = false; seen = true; replacement = 0; cause = call; }});
})();
