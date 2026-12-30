"use strict";
// The agent's draft: a private copy of the open design for one question, in the page's design worker (design-session.js),
// where the MCP server's dispatcher works on it (mcp/agent-draft-tools.js). The truth is here: the steps that lead from the
// open design to it. The worker is a cache of them, so a stop, a lost worker or an edit of the user costs a new copy, on
// which the steps are applied again under their own guard.
//   open({progress}) -> {run(tool, args), steps(), stop(), close()}   calls run one after another
//     run       a read answers what it found, a changing tool {step, notes?, problems?}, and a refusal is the answer
//               {refused: true, reason}. Only a fault of the program is an error. progress({tool, phase, done, total})
//     steps     [{id, title, tool, needs: [step IDs], ops: [WaffleProposal operations]}]: their operations, in order,
//               lead from the open design to the draft
//     stop      ends the call that runs and those that wait. The draft stays as it was before them
globalThis.WaffleAgentDraft = (() => {
  const G = globalThis, T = G.WaffleAgentTools, WORK = "agent.draft", CHANGED = "The design changed while the draft was sent. Try again.", STOPPED = "Stopped. The draft is as it was before this call.";
  G.WaffleJobs.work({id: WORK, owner: "agent", compute: () => { throw Error("The draft runs in the background."); }});
  G.WaffleJobs.kind({id: WORK, owner: "agent", name: "agent's draft", record: "workers", worker: G.WaffleDesignCopy.worker, run: function* (input) { return yield {work: WORK, input}; }});
  const refused = reason => ({refused: true, reason});
  function open({progress} = {}) {
    const copy = G.WaffleDesignSession.open(CHANGED, {follow: true});
    let steps = [], stamp = 1, serial = 0, last = Promise.resolve(), stopping = new AbortController(), closed = false;
    async function call(tool, args, signal) {
      let given = false, shaped = false;
      for (;;) {
        given = await copy.ready(signal, {shapes: shaped}) || given;   // a new copy needs the steps
        signal.throwIfAborted();
        const job = copy.run(WORK, {stamp, next: stamp + 1, serial, tool, args, engine: T.request(tool, args, "draft"), shaped, ...(given && {steps})});
        signal.addEventListener("abort", job.cancel, {once: true});
        job.subscribe(({detail}) => { if (detail) progress?.({tool, ...detail}); });
        let value;
        try { ({value} = await job.done); } finally { signal.removeEventListener("abort", job.cancel); }
        if (value.missing && !given) { given = true; continue; }
        if (value.shapes && !shaped) { shaped = true; continue; }
        if (value.refused) return value;
        if (!value.answer) throw Error("The draft gave no answer to " + tool + ".");
        if (value.steps) { steps = value.steps; stamp++; }
        if (value.answer.step && !value.answer.undone) serial++;
        return value.answer;
      }
    }
    return Object.freeze({
      run(tool, args = {}) {
        const {signal} = stopping, before = last;
        return last = (async () => {
          await Promise.allSettled([before]);
          if (closed) return refused("The question is over, and its draft is closed.");
          const wrong = T.check(tool, args, "write");   // (the bridge judges the mode)
          if (wrong) return wrong;
          try { signal.throwIfAborted(); return await call(tool, args, signal); }
          catch (error) {
            if (signal.aborted) return refused(STOPPED);
            if (error.message === CHANGED) return refused(CHANGED);
            throw error;
          }
        })();
      },
      steps: () => steps,
      stop() { stopping.abort(); stopping = new AbortController(); },
      close() { closed = true; stopping.abort(); copy.close(); }
    });
  }
  return Object.freeze({open});
})();
