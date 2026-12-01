"use strict";
// One live hierarchy per editor generation. The worker sees journal-backed copies;
// consumers on this side receive the original live documents and object references.
globalThis.WaffleLiveSchematic = (() => {
  const G = globalThis, states = new WeakMap();
  const cancelled = () => Object.assign(Error("The schematic request was superseded."), {name:"AbortError"});
  const epoch = () => G.WaffleUndoStore?.reconciledVersion?.();
  const visible = () => G.WafflePower?.visible?.() !== false;
  function matches(host, state) {
    return host.project() === state.project && host.revision?.() === state.revision &&
      host.defs?.() === state.defs && epoch() === state.epoch;
  }
  function stateOf(host) {
    let state = states.get(host);
    if (state && !state.controller.signal.aborted && matches(host, state)) return state;
    state?.controller.abort();
    if (!state) {
      // A superseded state is dropped as well as cancelled: it holds the project it was built for,
      // its definitions and the restored hierarchy, which would otherwise outlive a closed project.
      const invalidate = () => {
        const current = states.get(host);
        if (current && !matches(host, current)) { current.controller.abort(); states.delete(host); }
      };
      for (const name of ["change", "replace", "folder-owner", "document"]) host.on?.(name, invalidate);
    }
    state = {project:host.project(), revision:host.revision?.(), defs:host.defs?.(), epoch:epoch(), controller:new AbortController()};
    states.set(host, state);
    return state;
  }
  function waitFor(task, signal) {
    if (!signal) return task;
    if (signal.aborted) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      const abort = () => reject(cancelled());
      signal.addEventListener("abort", abort, {once:true});
      task.then(value => {signal.removeEventListener("abort", abort); resolve(value);},
        error => {signal.removeEventListener("abort", abort); reject(error);});
    });
  }
  function restore(host, state, wire) {
    return new Promise((resolve, reject) => {
      const signal = state.controller.signal, idle = G.WaffleIdle;
      const work = G.WaffleSchematicWire.restoreHierarchy(state.project, wire);
      let ticket, show;
      function abort() {
        if (ticket !== undefined) idle ? idle.cancel(ticket) : clearTimeout(ticket);
        show?.();
        reject(cancelled());
      }
      function finish(callback, value) {
        signal.removeEventListener("abort", abort);
        callback(value);
      }
      function schedule() {
        ticket = idle ? idle.idle(pump, {timeout:120}) : setTimeout(pump, 0);
      }
      function pump(deadline) {
        ticket = undefined;
        if (signal.aborted || !matches(host, state)) {finish(reject, cancelled()); return;}
        if (!visible() && G.WafflePower?.onChange) {
          show = G.WafflePower.onChange(() => {if (visible()) {show(); show = null; schedule();}});
          return;
        }
        if (host.drag?.()?.before) {schedule(); return;}
        const end = performance.now() + Math.max(1, Math.min(4, deadline?.timeRemaining?.() ?? 4));
        try {
          let step;
          do {
            step = work.next();
            if (step.done) {finish(resolve, step.value); return;}
          } while (performance.now() < end);
          schedule();
        } catch (error) {finish(reject, error);}
      }
      signal.addEventListener("abort", abort, {once:true});
      pump();
    });
  }
  const current = (host, state) => !state.controller.signal.aborted && matches(host, state);
  function receive(host, state, wire) {
    state.job = wire.then(value => restore(host, state, value)).then(hierarchy => {
      if (!current(host, state)) throw cancelled();
      return state.result = {hierarchy};
    }).catch(error => {state.job = null; throw error;});
  }
  function request(host, {signal} = {}) {
    if (signal?.aborted) return Promise.reject(cancelled());
    const state = stateOf(host);
    if (!state.job) receive(host, state, G.WaffleDesignWorker.run(host, "schematic-live", {},
      {signal:state.controller.signal, isCurrent:() => current(host, state)}).then(data => data.hierarchy));
    return waitFor(state.job, signal);
  }
  async function check(host, {signal, calculationSnapshot} = {}) {
    if (signal?.aborted) throw cancelled();
    const state = stateOf(host);
    const args = {check:true, hierarchy:!state.job, calculationSnapshot}, isCurrent = () => current(host, state);
    let job;
    if (args.hierarchy) {
      // Give navigation the hierarchy as soon as the same worker pass has it.
      // A consumer stopping its wait must not discard that shared generation.
      const wire = new Promise((resolve, reject) => {
        job = G.WaffleDesignWorker.run(host, "schematic-live", args,
          {signal:state.controller.signal, isCurrent, onProgress:data => resolve(data.hierarchy)});
        job.then(data => resolve(data.hierarchy), reject);
      });
      receive(host, state, wire);
    } else job = G.WaffleDesignWorker.run(host, "schematic-live", args, {signal, isCurrent});
    const [base, data] = await waitFor(Promise.all([state.job, job]), signal);
    if (signal?.aborted || !isCurrent()) throw cancelled();
    return G.WaffleSchematicWire.restoreERC(state.project, data.result, base.hierarchy);
  }
  function peek(host) {
    const state = states.get(host);
    return state && matches(host, state) && !state.controller.signal.aborted && !host.drag?.()?.before ? state.result : null;
  }
  return {request, check, peek};
})();
