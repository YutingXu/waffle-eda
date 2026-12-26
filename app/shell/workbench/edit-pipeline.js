"use strict";
// Orders follow-up work after an edit frame. Each consumer reads the undo journal
// from its own last applied cursor, so replacing work never discards model changes.
globalThis.WaffleEditPipeline = (() => {
  const phases = Object.freeze({connectivity: 0, airwires: 1, pours: 2, rules: 3, idle: 4});

  // beforeFrame runs a prepared worker's dispatch. A timer loses to a frame that is already due and
  // then waits for that frame's whole paint, so by default the dispatch follows the edit's own task
  // as a microtask: the worker computes while the frame paints.
  function create(idle, visible, nextTask, now = () => performance.now(), beforeFrame = nextTask || (callback => queueMicrotask(callback))) {
    nextTask ||= callback => setTimeout(callback, 0);
    const pending = new Map(), newest = new Map(), holds = new Map();
    let turn = null, waitingIdle = null, painted = false, running = false;

    function cancelIdle() {
      if (!waitingIdle) return;
      idle.cancel(waitingIdle.id);
      waitingIdle = null;
    }
    function firstHeld() {
      let before = Infinity;
      for (const rank of holds.values()) before = Math.min(before, rank);
      return before;
    }
    function next() {
      let first;
      const before = firstHeld();
      for (const job of pending.values()) if (job.phase < before && (!first || job.phase < first.phase)) first = job;
      return first;
    }
    function deliver(job, deadline) {
      pending.delete(job.key);
      if (job.span) return job.span.run(() => job.callback(job.current, deadline));
      return job.callback(job.current, deadline);
    }
    function run(job, deadline) {
      if (!job || !visible()) return;
      running = true;
      const trace = globalThis.__waffleFrameTrace, start = now(), end = start + 6;
      const slice = {timeRemaining: () => Math.max(0, end - now())};
      try {
        deliver(job, job.short && job.phase === phases.airwires ? slice : deadline);
        // Run short adjacent phases in one task if there is time. If airwires
        // yield and enqueue another slice, the next task still runs it before tiles.
        while (painted && visible() && job.phase < phases.pours && slice.timeRemaining() >= 2) {
          const following = next();
          if (!following?.short || following.phase <= job.phase || following.phase > phases.pours) break;
          job = following;
          deliver(job, slice);
        }
      } finally { trace?.editTask(start, now()); running = false; resume(); }
    }
    function resume() {
      if (running || turn || waitingIdle || !visible() || !next()) return;
      const ticket = {};
      turn = ticket;
      const deliver = () => {
        if (turn !== ticket) return;
        turn = null;
        if (!visible()) return;
        painted = true;
        const job = next();
        if (job?.phase === phases.idle) {
          waitingIdle = ticket;
          ticket.id = idle.idle(deadline => {
            if (waitingIdle !== ticket) return;
            waitingIdle = null;
            run(next(), deadline);
          }, {timeout: 1500});
        } else run(job);
      };
      // Wait for pixels once. Later phases yield to input without reserving another frame.
      if (painted) nextTask(deliver); else idle.afterFrame(deliver);
    }
    function stage(phase, key, callback, {short = false, dispatchWorker = false} = {}) {
      const rank = phases[phase];
      if (typeof rank !== "number") throw new RangeError("Unknown edit phase: " + phase);
      const token = {};
      const current = () => newest.get(key) === token;
      pending.get(key)?.span?.end("cancelled");
      const span = globalThis.WaffleDiagnostics?.performance?.queue("editor", "request", phase);
      const job = {key, phase: rank, callback, current, short, span};
      newest.set(key, token);
      pending.set(key, job);
      if (rank < phases.idle) cancelIdle();
      // A warm worker may start independently of the first paint and connectivity. The frame waits
      // only for the dispatch itself (under a millisecond: the changed objects' diff and one post).
      // A save, hidden view or newer edit takes priority.
      if (dispatchWorker && visible() && rank < firstHeld()) beforeFrame(() => {
        if (pending.get(key) === job && visible() && rank < firstHeld()) run(job);
      });
      resume();
      return {current, cancel() {
        if (!current()) return;
        newest.delete(key);
        pending.get(key)?.span?.end("cancelled");
        pending.delete(key);
        if (!pending.size) cancelIdle();
      }};
    }
    function suspend() {
      turn = null;
      painted = false;
      cancelIdle();
    }
    function supersede() {
      suspend();
      if (globalThis.WaffleDiagnostics?.performance) {
        for (const job of pending.values()) job.span?.end("cancelled");
      }
      pending.clear();
      newest.clear();
    }
    function holdFrom(phase, maxMs = 0) {
      const rank = phases[phase];
      if (typeof rank !== "number") throw new RangeError("Unknown edit phase: " + phase);
      const token = {};
      holds.set(token, rank);
      cancelIdle();
      let timer = 0;
      function release() {
        if (holds.delete(token)) { clearTimeout(timer); resume(); }
      }
      if (maxMs > 0) timer = setTimeout(release, maxMs);
      return release;
    }
    return {stage, supersede, suspend, resume, holdFrom, holdIdle: maxMs => holdFrom("idle", maxMs)};
  }
  return Object.freeze({create});
})();
