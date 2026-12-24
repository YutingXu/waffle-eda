"use strict";
// One live hierarchy per editor generation; restores worker results to live document references.
globalThis.WaffleLiveSchematic = (() => {
  const G = globalThis, states = new WeakMap(), bound = new WeakSet(); // bound: the hosts listened to
  const cancelled = () => Object.assign(Error("The schematic request was superseded."), {name: "AbortError"});
  const journal = () => G.WaffleUndoStore, epoch = () => journal()?.reconciledVersion?.(), settled = host => journal()?.settledVersion?.(host.project());
  const visible = () => G.WafflePower?.visible?.() !== false;
  // The result holds live objects. Copper that lands moves the revision and none of them; a refused edit that is taken
  // back moves only the revision too, and can replace them, which the journal's count shows
  // (null, and nothing is shown, while a change waits to be recorded).
  const sameDesign = (host, s) => host.revision?.() === s.revision ||
    s.settled != null && G.WaffleProjectSession.authoredRevision(host) === s.authored && settled(host) === s.settled;
  const matches = (host, s) => host.project() === s.project && sameDesign(host, s) && host.defs?.() === s.defs && epoch() === s.epoch;
  const current = (host, s) => !s.controller.signal.aborted && matches(host, s);

  function stateOf(host) {
    let state = states.get(host);
    if (state && current(host, state)) return state;
    state?.controller.abort();
    // Once per host: a switch drops the state (invalidate), and the next one reuses these listeners.
    if (!bound.has(host)) {
      bound.add(host);
      const invalidate = () => { const cur = states.get(host); if (cur && !matches(host, cur)) { cur.controller.abort(); states.delete(host); } };
      for (const name of ["change", "replace", "folder-owner", "document"]) host.on?.(name, invalidate);
    }
    state = {project: host.project(), revision: host.revision?.(), authored: G.WaffleProjectSession.authoredRevision(host), settled: settled(host), defs: host.defs?.(), epoch: epoch(), controller: new AbortController()};
    states.set(host, state);
    return state;
  }

  function waitFor(task, signal) {
    if (!signal) return task;
    if (signal.aborted) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      const abort = () => reject(cancelled());
      signal.addEventListener("abort", abort, {once: true});
      task.then(v => { signal.removeEventListener("abort", abort); resolve(v); }, e => { signal.removeEventListener("abort", abort); reject(e); });
    });
  }

  function restore(host, state, wire) {
    return new Promise((resolve, reject) => {
      const signal = state.controller.signal, idle = G.WaffleIdle, work = G.WaffleSchematicWire.restoreHierarchy(state.project, wire);
      let ticket, show;
      const finish = (cb, v) => { signal.removeEventListener("abort", abort); cb(v); };
      const schedule = () => { ticket = idle ? idle.idle(pump, {timeout: 120}) : setTimeout(pump, 0); };
      function abort() { if (ticket !== undefined) idle ? idle.cancel(ticket) : clearTimeout(ticket); show?.(); reject(cancelled()); }
      function pump(deadline) {
        ticket = undefined;
        if (signal.aborted || !matches(host, state)) { finish(reject, cancelled()); return; }
        if (!visible() && G.WafflePower?.onChange) { show = G.WafflePower.onChange(() => { if (visible()) { show(); show = null; schedule(); } }); return; }
        if (host.drag?.()?.before) { schedule(); return; }
        const end = performance.now() + Math.max(1, Math.min(4, deadline?.timeRemaining?.() ?? 4));
        try {
          let step;
          do { step = work.next(); if (step.done) { finish(resolve, step.value); return; } } while (performance.now() < end);
          schedule();
        } catch (error) { finish(reject, error); }
      }
      signal.addEventListener("abort", abort, {once: true});
      pump();
    });
  }

  function receive(host, state, wire) {
    state.job = wire.then(v => restore(host, state, v)).then(hierarchy => {
      if (!current(host, state)) throw cancelled();
      return state.result = {hierarchy};
    }).catch(e => { state.job = null; throw e; });
  }

  function request(host, {signal} = {}) {
    if (signal?.aborted) return Promise.reject(cancelled());
    const state = stateOf(host);
    if (!state.job) receive(host, state, G.WaffleDesignWorker.run(host, "schematic-live", {}, {signal: state.controller.signal, isCurrent: () => current(host, state)}).then(d => d.hierarchy));
    return waitFor(state.job, signal);
  }

  async function check(host, {signal, calculationSnapshot} = {}) {
    if (signal?.aborted) throw cancelled();
    const state = stateOf(host), args = {check: true, hierarchy: !state.job, calculationSnapshot}, isCurrent = () => current(host, state);
    let job;
    if (args.hierarchy) {
      receive(host, state, new Promise((resolve, reject) => {
        job = G.WaffleDesignWorker.run(host, "schematic-live", args, {signal: state.controller.signal, isCurrent, onProgress: d => resolve(d.hierarchy)});
        job.then(d => resolve(d.hierarchy), reject);
      }));
    } else job = G.WaffleDesignWorker.run(host, "schematic-live", args, {signal, isCurrent});
    const [base, data] = await waitFor(Promise.all([state.job, job]), signal);
    if (signal?.aborted || !isCurrent()) throw cancelled();
    return G.WaffleSchematicWire.restoreERC(state.project, data.result, base.hierarchy);
  }

  function peek(host) {
    const s = states.get(host);
    return s && current(host, s) && !host.drag?.()?.before ? s.result : null;
  }

  return {request, check, peek};
})();
