"use strict";
// WaffleFollowHost: runs what WaffleFollow (kernel/jobs/follow.js) decides. The frame, idle time, timers, the window and
// waiting for an answer are here and nowhere else in the work that follows an edit.
//   attach(host)   hear the editor's edits, drags and documents, and whether its window shows. Once for one host.
globalThis.WaffleFollowHost = (() => {
  const G = globalThis, F = WaffleFollow, now = () => performance.now();
  const recording = () => WaffleDiagnostics.performance, timers = new Map();
  let host = null, project = null, listening = [], idleId = null, ticket = null, post = null;

  function timed(fn, ...a) {
    const trace = G.__waffleFrameTrace, start = trace && now();
    try { fn(...a); } finally { trace?.editTask(start, now()); }
  }
  // One turn at a time. What was asked before does nothing once something else is asked.
  function next(when) {
    if (idleId !== null) { WaffleIdle.cancel(idleId); idleId = null; }
    if (!when) { ticket = null; return; }
    const mine = ticket = {}, go = deadline => { if (ticket === mine) { ticket = idleId = null; timed(F.step, deadline); } };
    if (when === "idle") idleId = WaffleIdle.idle(go, {timeout: 1500});
    else if (when === "paint") WaffleIdle.afterFrame(() => go());
    else setTimeout(go, 0);
  }
  // A task of its own right after this one: a message comes sooner than a timer. (A port that listens keeps Node running.)
  function soon() {
    if (!post && typeof MessageChannel === "function") { post = new MessageChannel(); post.port1.onmessage = follow; post.port1.unref?.(); }
    if (post) post.port2.postMessage(0); else setTimeout(follow, 0);
  }
  function follow() { left(); F.follow(); }
  /** Whether the host shows another project than before. */
  function left() {
    const is = host.project?.();
    if (is === project) return false;
    project = is; F.left();
    return true;
  }

  F.drive({
    next, follow: soon,
    // A timer would lose to a frame that is due and then wait for its whole paint: a request leaves before it.
    dispatch: job => queueMicrotask(() => timed(F.dispatch, job)),
    timer(id, ms) { timers.set(id, setTimeout(() => { timers.delete(id); F.fire(id); }, ms)); },
    untimer(id) { clearTimeout(timers.get(id)); timers.delete(id); },
    wait(id, value) { Promise.allSettled([value]).then(([r]) => F.answer(id, r.status === "rejected" ? {error: r.reason} : {value: r.value})); },
    dragging: () => !!host?.drag?.()?.before,
    sparing: () => WafflePower.efficient(),
    unrecorded: () => !!G.WaffleJournal?.unrecorded(), record: () => G.WaffleJournal?.sync(),
    span: (owner, operation, id) => recording()?.queue(owner, operation, id), carry: fn => recording()?.carry(fn) ?? fn,
    report: (id, error) => G.console?.warn?.("Follow", id, error)
  });

  function attach(h) {
    if (h === host) return;
    for (const off of listening) off?.();
    host = h; project = h.project?.();
    const on = (...a) => h.on?.(...a);
    let efficient = WafflePower.efficient();
    F.show(WafflePower.visible());
    listening = [
      on("change", detail => F.changed(detail?.source === "pours")),
      on("change", () => {
        left();
        if (!F.frame()) return;
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => F.opened()); else F.opened();
      }, {frame: true}),
      on("document", () => { if (!left()) { F.arrived(); F.replan(); } }),
      on("replace", left),
      on("panes", () => F.replan()),
      on("reread", () => F.replan()), // a file of the project was read, or a module: what followed the design as it was is due again
      on("move-end", () => F.resume()),
      WafflePower.onChange(s => {
        F.show(s.visible);
        if (s.efficient !== efficient) { efficient = s.efficient; F.spare(); }
      })
    ];
  }
  return Object.freeze({attach, host: () => host});
})();
