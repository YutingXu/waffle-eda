"use strict";
// The agent's draft: a private copy of the open design for one question, in the page's design worker (design-session.js),
// where the MCP server's dispatcher works on it (mcp/agent-draft-tools.js). The truth is here: the steps that lead from the
// open design to it. The worker is a cache of them, so a stop, a lost worker or an edit of the user costs a new copy, on
// which the steps are applied again under their own guard.
//   open({steps, serial, waits}) -> {run(tool, args, hear), steps(), changed(), project(), stop(), close()}   calls run one after another
//     given     what it goes on from: the steps of a suggestion that still waits (WaffleAgentSteps.goOn) and the number of its
//               last one. Once waits() is false the design has them, or the user put them back, and they leave the draft
//     run       a read answers what it found, a changing tool {step, notes?, problems?}, and a refusal is the answer
//               {refused: true, reason}. Only a fault of the program is an error. hear({phase, done, total}): how far a long one is
//     steps     [{id, title, tool, needs: [step IDs], ops: [WaffleProposal operations]}]: their operations, in order,
//               lead from the open design to the draft
//     changed   whether the steps are other ones than those that it started from
//     project   the draft as a design, for what the page itself runs on it: the open one where there is no step. To read only
//     stop      ends the call that runs and those that wait. The draft stays as it was before them
//   check(ops, {signal}) -> {introduced: {total, items: [finding]}, resolved, complete}   the problems that these operations bring to the
//               open design as it is now, counted as the app's own list counts them, or a refusal. A finding: {type, title, document_id, at, objects: [{id, name}]}
//   rest()      ends the worker. It stays for a while after its last use, for the next question or choice of steps
globalThis.WaffleAgentDraft = (() => {
  const G = globalThis, T = G.WaffleAgentTools, WORK = "agent.draft", CHANGED = "The design changed while the draft was sent.", KEEP = 60000; // ms
  const LOST = new Set(["worker-lost", "worker-silent", "worker-not-started"]);   // job-host.js
  G.WaffleJobs.work({id: WORK, owner: "agent", compute: () => { throw Error("The draft runs in the background."); }});
  G.WaffleJobs.kind({id: WORK, owner: "agent", name: "agent's draft", record: "workers", worker: G.WaffleDesignCopy.worker, run: function* (input) { return yield {work: WORK, input}; }});
  // One worker with one copy of the design, for whoever asks: one call after another.
  let copy = null, last = Promise.resolve(), waiting = 0, idle = 0, stamps = 0;
  function rest() { clearTimeout(idle); copy?.close(); copy = null; }
  /** work(ask) in its turn, where ask(input, {progress}) is one call of the worker. What signal ends is refused. */
  function queue(signal, work) {
    const before = last;
    clearTimeout(idle); waiting++;
    const job = (async () => {
      await before;
      try { signal.throwIfAborted(); return await work((input, hear) => ask(input, signal, hear)); }
      catch (error) {
        if (signal.aborted) return T.refused("stopped");
        if (error.message === CHANGED) return T.refused("changed");
        if (LOST.has(error.code)) { console.error(error); return T.refused("lost"); }
        throw error;
      } finally { if (!--waiting) { idle = setTimeout(rest, KEEP); idle.unref?.(); } }
    })();
    last = Promise.allSettled([job]);   // (whoever asked hears of its error)
    return job;
  }
  async function ask({steps, ...input}, signal, hear) {
    copy ??= G.WaffleDesignSession.open(CHANGED, {follow: true});
    let given = !steps.length, shaped = false;
    for (;;) {
      given = await copy.ready(signal, {shapes: shaped}) || given;   // a new copy needs the steps
      signal.throwIfAborted();
      const job = copy.run(WORK, {...input, shaped, ...(given && {steps})});
      signal.addEventListener("abort", job.cancel, {once: true});
      if (hear) job.subscribe(({detail}) => { if (detail) hear(detail); });
      let value;
      try { ({value} = await job.done); } finally { signal.removeEventListener("abort", job.cancel); }
      if (value.missing && !given) { given = true; continue; }
      if (value.shapes && !shaped) { shaped = true; continue; }
      if (value.refused) return T.refused(value);
      if (!value.answer) throw Error("The draft gave no answer to " + input.tool + ".");
      return value;
    }
  }
  function open({steps: from = [], serial = 0, waits = () => true} = {}) {
    let steps = from, stamp = ++stamps, stopping = new AbortController(), closed = false;
    const started = new Set(from.map(s => s.id));
    function now() {
      if (!waits() && steps.some(s => started.has(s.id))) { steps = steps.filter(s => !started.has(s.id)); stamp = ++stamps; }
      return steps;
    }
    async function run(tool, args = {}, hear = null) {
      const wrong = T.check(tool, args, "write");   // (the bridge judges the mode)
      if (wrong) return wrong;
      if (closed) return T.refused("stopped");
      const {signal} = stopping, next = ++stamps;
      return queue(signal, async ask => {
        const sent = now(), value = await ask({stamp, next, serial, tool, args, engine: T.request(tool, args, "draft"), hints: hints(), steps: sent}, hear);
        if (value.refused) return value;
        if (value.steps) { steps = value.steps; stamp = next; }
        if (value.answer.step && !value.answer.undone) serial++;
        return value.answer;
      });
    }
    function project() {
      const open = G.WaffleNavHost.project(), P = G.WaffleProposal, steps = now();
      if (!steps.length) return open;
      const made = G.Waffle.clone(open);
      for (const {ops} of steps) P.apply(made, P.guarded(made, WORK, G.WaffleAgentSteps.placed(ops, made)));
      return made;
    }
    const changed = () => now().map(s => s.id).join() !== (waits() ? [...started].join() : "");
    return Object.freeze({run, steps: now, changed, project, stop() { stopping.abort(); stopping = new AbortController(); }, close() { closed = true; stopping.abort(); }});
  }
  const hints = () => G.WafflePref.get("insights.enabled", true) !== false;
  const check = async (ops, {signal = new AbortController().signal} = {}) => {
    const value = await queue(signal, ask => ask({stamp: ++stamps, tool: "check_changes", ops, hints: hints(), steps: []}));
    return value.answer || value;
  };
  return Object.freeze({open, check, rest});
})();
