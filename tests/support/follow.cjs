"use strict";
// The work that follows an edit, by hand. follow(): a driver for WaffleFollow that waits for nothing. The suite says when
// a frame is painted, when the page is idle and when time has passed, and sees what was asked for.
require("../../app/kernel/jobs/follow.js");
const F = globalThis.WaffleFollow;

function follow(over = {}) {
  let now = 0, serial = 0;
  const h = {asked: null, paints: 0, dispatched: [], timers: new Map(), waits: [], failed: [], drag: false, posted: false, deadline: {timeRemaining: () => 8, didTimeout: false},
    spend(ms) { now += ms; },
    // The turn that was asked for, or nothing when none was.
    turn(when) { if (!h.asked || when && h.asked !== when) return false; const was = h.asked; h.asked = null; F.step(was === "idle" ? h.deadline : undefined); return true; },
    // Everything that may run, in order; "idle" takes the idle turns too.
    settle(idle = false) { for (let n = 0; h.asked && (idle || h.asked !== "idle"); n++) { if (n > 1e4) throw Error("The work never ends."); h.turn(); } },
    // The microtasks: work that goes ahead of the frame.
    ahead() { for (const job of h.dispatched.splice(0)) F.dispatch(job); },
    pass(ms) { now += ms; for (const [id, at] of [...h.timers]) if (at <= now && h.timers.delete(id)) F.fire(id); },
    say(result, k = 0) { const [{id}] = h.waits.splice(k, 1); F.answer(id, result); }};
  const clock = globalThis.performance;
  Object.defineProperty(globalThis, "performance", {configurable: true, writable: true, value: {now: () => now}});
  F.reset();
  F.drive(h.driver = {next(when) { h.asked = when; if (when === "paint") h.paints++; }, dispatch: job => h.dispatched.push(job), follow() { h.posted = true; },
    timer: (id, ms) => h.timers.set(id, now + ms), untimer: id => h.timers.delete(id), wait(id, value) { h.waits.push({id, value}); },
    dragging: () => h.drag, report: (id, error) => h.failed.push([id, error.message]), ...over});
  h.done = () => { F.reset(); Object.defineProperty(globalThis, "performance", {configurable: true, writable: true, value: clock}); };
  return h;
}

// A page for a suite with a host of its own (attach it: globalThis.WaffleFollowHost.attach(host)): the real driver, but the
// suite gives the turns. Requests, timers and answers come as in the page, through the suite's own setTimeout if it has one.
//   turn(deadline) -> whether one was asked for      settle(deadline)   all of them, an edit that waits to be planned first
//   jobs   what is staged, by key: has, get, size, keys(), values(), clear(), which ends it all; get(key) -> {key, rank, run(deadline)}, which gives turns
//          until that one had its own
//   next()   the one that runs next      page({runs: true})   the turns come by themselves
function page({runs = false} = {}) {
  const p = {asked: null, deadline: {timeRemaining: () => 100, didTimeout: false},
    turn(deadline = p.deadline) { const was = p.asked; if (!was) return false; p.asked = null; F.step(was === "idle" ? deadline : undefined); return true; },
    settle(deadline) { F.follow(); for (let n = 0; p.turn(deadline); n++) if (n > 1e4) throw Error("The work never ends."); }};
  const waiting = () => F.stats().waiting, RANKS = ["base", "view", "derive", "check", "idle"], first = list => RANKS.map(rank => list.find(job => job.rank === rank)).find(Boolean);
  const job = ({key, rank}) => ({key, rank, run(deadline) {
    for (let n = 0; n < 1e4; n++) {
      const next = first(waiting()), its = next?.key === key && (p.asked !== "paint" || next.rank !== "idle");
      if (!p.turn(deadline)) throw Error("Nothing runs before " + String(key) + ".");
      if (its) return;
    }
  }});
  p.jobs = {clear() { F.clients().forEach(F.cancel); F.edit(); }, keys: () => waiting().map(j => j.key), get size() { return waiting().length; }, has: key => waiting().some(j => j.key === key), values: () => waiting().map(job).values(), get(key) { const j = waiting().find(j => j.key === key); return j && job(j); }};
  p.next = () => { const j = first(waiting()); return j && job(j); };
  globalThis.WaffleIdle ??= {idle: fn => setTimeout(() => fn(p.deadline), 0), cancel: id => clearTimeout(id), afterFrame: fn => setTimeout(fn, 0)};
  globalThis.WafflePower ??= {visible: () => true, efficient: () => false, onChange: () => () => {}};
  if (!globalThis.WaffleDiagnostics) require("../../app/shell/problems-diagnostics/diagnostics.js");
  if (!globalThis.WaffleKernelHost?.get?.("idle")) globalThis.WaffleKernelHost?.provide?.("idle", globalThis.WaffleIdle);
  if (!globalThis.WaffleKernelHost?.get?.("power")) globalThis.WaffleKernelHost?.provide?.("power", globalThis.WafflePower);
  globalThis.WaffleFollow = {...F, drive: driver => F.drive({...driver, next: when => { p.asked = when; if (runs && when) setTimeout(() => p.turn(), 0); }})};
  require("../../app/shell/workbench/follow-host.js");
  globalThis.WaffleFollow = F;
  // By themselves, what the driver hears with a frame also comes after the change, as in the editor, not inside it.
  const {attach} = globalThis.WaffleFollowHost;
  if (runs) globalThis.WaffleFollowHost = {...globalThis.WaffleFollowHost, attach: host => attach(Object.create(host, {
    on: {value: (type, fn, o) => host.on?.(type, o?.frame ? detail => setTimeout(() => fn(detail), 0) : fn, o)}}))};
  return p;
}
// For a browser suite: page.addInitScript(watch). __work.runs: the clients whose work started, by id; __work.stages: what was
// staged, "rank key".
const watch = () => {
  const log = globalThis.__work = {runs: [], stages: []};
  let held;
  Object.defineProperty(globalThis, "WaffleFollow", {configurable: true, get: () => held, set(real) {
    held = {...real, client: spec => real.client({...spec, start(...a) { log.runs.push(spec.id); return spec.start.apply(this, a); }}),
      stage(rank, key, ...rest) { log.stages.push(rank + " " + (typeof key === "string" ? key : "canvas")); return real.stage(rank, key, ...rest); }};
  }});
};
// The events of a host of the suite's own: on(name, fn), and get(name), which tells all that listen (undefined when none does).
function listeners() {
  const all = new Map();
  return {on(name, fn) { all.set(name, [...all.get(name) || [], fn]); return () => all.set(name, all.get(name).filter(f => f !== fn)); },
    get(name) { const list = all.get(name); return list?.length ? detail => { for (const fn of list) fn(detail); } : undefined; }};
}
module.exports = {follow, page, watch, listeners};
