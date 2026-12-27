"use strict";
// The work that follows an edit, by hand: a driver for WaffleFollow that waits for nothing. The suite says when a frame is
// painted, when the page is idle and when time has passed, and sees what was asked for.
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
  F.drive({next(when) { h.asked = when; if (when === "paint") h.paints++; }, dispatch: job => h.dispatched.push(job), follow() { h.posted = true; },
    timer: (id, ms) => h.timers.set(id, now + ms), untimer: id => h.timers.delete(id), wait(id, value) { h.waits.push({id, value}); },
    dragging: () => h.drag, report: (id, error) => h.failed.push([id, error.message]), ...over});
  h.done = () => { F.reset(); Object.defineProperty(globalThis, "performance", {configurable: true, writable: true, value: clock}); };
  return h;
}
module.exports = {follow};
