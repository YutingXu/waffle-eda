"use strict";
// A suggested change of the Agent view, from its preview on the canvas to its receipt (WaffleAgentChange): the ghosts that
// follow the ticks, the problems that the ticked steps would bring, Review, Apply as one Undo step, and out of date once the
// design has moved on. agent-view.js draws the change; `page` is the conversation it belongs to (ai-ui.js), which owns the
// turns and renders them.
globalThis.WaffleAgentChange = (() => {
  const G = globalThis, U = G.WaffleIntelUI, Overlay = G.WaffleAgentOverlay, View = G.WaffleAgentView, Steps = G.WaffleAgentSteps;
  const CHANGED = "The design changed. Look at the suggestion again.";
  const host = () => G.WaffleNavHost;

  /** The problems that the ticked changes bring to the design as it is now, found by the draft's worker while the user reads,
   *  for one suggestion after another, the newest first.
   *  turn.problems: {introduced, resolved, complete}, {why} where it could not look, {nothing} where nothing is ticked, or
   *  null until it is checked. */
  function problemsOf({turns, isOpen, keepEnd}) {
    const lines = new WeakMap(); // where the drawn card of a turn shows them
    const notice = why => ({why}); // the card says it
    let looking = null, soon = 0; // looking: {turn, stop}
    function tell(turn, problems) { turn.problems = problems; Overlay.tellPreview(turn.result?.proposal, View.news(problems)); keepEnd(() => lines.get(turn)?.(problems), View.resting() ? false : undefined); } // no row slides away under the pointer
    function stop() { looking?.stop.abort(); looking = null; }
    /** What is known without a look: with no tick there is nothing to look for. */
    const unlooked = turn => turn.enabledOps?.size === 0 ? {nothing: true} : null;
    async function check(turn) {
      stop();
      const run = looking = {turn, stop: new AbortController()}, project = host()?.project(), waits = project && turn.proposal === "pending" && turn.result?.proposal;
      const {proposal, select} = waits ? Steps.picked(turn, project) : {}, ops = select ? select.map(n => proposal.ops[n]) : proposal?.ops;
      let found = {nothing: true};
      if (ops?.length) {
        tell(turn, null);
        try { const answer = await (await G.WaffleLazy.need("WaffleAgentDraft")).check(ops, {signal: run.stop.signal}); found = answer.refused ? notice(answer.reason) : answer; }
        catch (error) { found = notice(error.message); }
      }
      if (run !== looking) return;
      looking = null;
      tell(turn, found);
      next();
    }
    function next() {
      soon ||= setTimeout(() => {
        soon = 0;
        const turn = !looking && isOpen() && turns.findLast(t => t.proposal === "pending" && !t.problems && t.result?.proposal);
        if (turn) void check(turn);
      }, 400);
    }
    /** What was found holds no longer: for turn, whose ticks changed, or for every suggestion, after an edit. */
    function checkSoon(turn) {
      const old = turn ? [turn] : turns.filter(t => t.problems || t === looking?.turn);
      if (old.includes(looking?.turn)) stop();
      for (const t of old) tell(t, unlooked(t));
      clearTimeout(soon); soon = 0; next(); // once the ticks or the design stand still
    }
    return {check, checkSoon, draw: (turn, line) => { lines.set(turn, line); line(turn.problems); if (!turn.problems) next(); }};
  }

  /** What applying a turn's change needs, or null where the design moved on meanwhile. */
  async function prepare(turn) {
    const h = host();
    h.putMoveBack?.();
    const owner = G.WaffleProjectSession.capture(h, {document: true, revision: true});
    const AI = G.WaffleAI ?? await G.WaffleLazy.need("WaffleAI"), project = h.project();
    const ctx = {project, folderProject: h.folderProject?.(), currentProject: h.project, defs: h.defs(), edit: h.edit, live: true};
    if (owner() && ctx.folderProject) await AI.prepareFolderProposal(ctx, turn.result.proposal);
    if (!owner()) return null;
    let sealing = [];
    try { sealing = G.WaffleProposal.releasesAdded(project, turn.result.proposal) ?? []; } catch { /* silent: probe */ }
    return {h, owner, AI, project, sealing, ctx};
  }

  /** Applies what was chosen as one Undo step, and says how many changes that were. */
  async function commit({h, AI, ctx}, turn, {proposal, select}) {
    let appliedRev = null, count;
    const offRev = h.onEdit(() => { appliedRev ??= U.authored(h); });
    try {
      const raw = AI.apply(ctx, proposal, select);
      if (typeof raw?.then !== "function") appliedRev = U.authored(h);
      count = await raw;
    } finally { offRev(); }
    if (count) {
      const {introduced, resolved, complete} = turn.problems || {}; // solved: only where all was checked, for the record of the thread
      Object.assign(turn, {proposal: "applied", problems: null, applied: count, brought: introduced?.total || 0, solved: complete ? resolved || 0 : null, appliedRevision: appliedRev ?? U.authored(h)});
    }
    return count;
  }

  /** Where the names of an answer lead: what its suggestion brings ({ops}) is shown on the preview, until it stands in the design. */
  function leadsOf(page, {focus}) {
    return turn => {
      const drafted = target => target?.ops && turn.proposal === "pending";
      let lit = false;
      return {
        point(target, went) {
          if (drafted(target)) { lit = true; focus(turn, target.ops, went); return; }
          if (lit) { lit = false; focus(turn, null); }
          page.point(target, went);
        },
        async go(target) {
          if (!drafted(target)) { page.go(target); return; }
          const {proposal} = turn.result, part = {ops: target.ops.map(n => proposal.ops[n])};
          if (turn.ghostHidden) { turn.ghostHidden = false; page.render(); }
          if (!Overlay.shows(part)) await host().selectDocument(part.ops[0].document);
          Overlay.stay();
          focus(turn, target.ops, true);
        }
      };
    };
  }

  /** @param {{turns:any[], isOpen:() => boolean, render:() => any, save:() => void, settled:() => void, locked:() => string|null, focusIn:(selector:string) => void,
   *   keepEnd:(grow:() => void, follow?:boolean) => void, mine:() => boolean, follows:() => boolean, point:(target:any, went?:boolean) => void, go:(target:any) => any, askAgain:(turn:any) => void, drawer:() => Element|null|undefined, covered:() => boolean, showView:() => any}} page */
  function create(page) {
    const {turns, render, focusIn} = page, {check, checkSoon, draw} = problemsOf(page);

    /** What else a card tells of the design: why nothing may be applied, and what the active variant keeps. stood: as it is drawn. */
    const standing = () => [page.locked(), G.WaffleVariants?.signature(host()?.project?.())].join("\0");
    let stood = null;

    /** The canvas shows the newest change that waits, while the conversation is open. focused: the operations that stand
     *  out; told: View.describe() of it, where the caller has it. */
    function preview(focusedTurn = null, focused = null, told = null) {
      stood = standing();
      const active = page.isOpen() && (focusedTurn || turns.findLast(t => t.proposal === "pending" && !t.ghostHidden && t.result?.proposal));
      if (!active || active.proposal !== "pending" || active.ghostHidden || !active.result?.proposal) {
        Overlay.clearProposalPreview();
        return;
      }
      const about = told ?? View.describe(active.result.proposal, host()?.project?.(), active.enabledOps);
      Overlay.setProposalPreview(active.result.proposal, active.enabledOps, {
        focused, tone: "accent", tags: about.tags,
        bar: page.locked() ? null : {
          summary: about.title, news: View.news(active.problems), count: about.chosen, all: about.count,
          onReview: () => review(active),
          onApply: () => apply(active),
          onDismiss: () => { if (page.drawer()) page.showView(); else active.ghostHidden = true; render(); focusIn(".agent-change-preview"); }
        }
      });
    }

    /** A new suggestion, first held against the design of now. unasked(): whether it is applied by itself, unless it brings
     *  problems, cannot be checked or holds steps that only the user may apply. That is asked again once the check has ended: the user may have changed the mode. */
    async function arrived(turn, unasked) {
      const moved = refit([turn]); // then what is left is for the user to see first
      if (turn.proposal !== "pending") return;
      if (page.follows() || document.activeElement?.closest('[data-tool-surface="agent"]')) Overlay.goToProposal(true); // one who works on the canvas meanwhile keeps the view
      if (moved || !unasked()) { void check(turn); return; }
      if (Steps.undecided(turn)) { turn.waits = true; render(); void check(turn); return; }
      turn.applying = true; render(); // what is asked next waits for it
      do await check(turn); while (turn.proposal === "pending" && !turn.problems && unasked()); // again where an edit came between
      turn.applying = false;
      if (View.clean(turn.problems) && unasked()) { await apply(turn); return; }
      turn.waits = turn.proposal === "pending" && unasked(); // the card says why
      page.save(); render();
    }

    // What waits is held against the design as it is now (WaffleAgentSteps): once a run of edits is over, and before it is applied.
    let refitting = 0;
    function refitLater() { clearTimeout(refitting); refitting = setTimeout(() => { refit(); checkSoon(); }, 120); }
    function refit(of = turns) {
      const h = host();
      if (!h) return false;
      const changed = of.filter(turn => Steps.refresh(turn, h.project(), U.authored(h))).length > 0 || standing() !== stood;
      if (changed) { preview(); render(); }
      return changed;
    }

    // On a phone the view covers the board, so the board is shown by folding the side bar that holds the view.
    async function togglePreview(turn) {
      const h = host(), covered = page.covered(), away = !Overlay.shows(turn.result.proposal);
      turn.ghostHidden = !covered && !away && !turn.ghostHidden;
      if (covered) { preview(); h?.act?.(page.drawer().id === "navigator" ? "toggle-left" : "toggle-right"); }
      else { render(); focusIn(".agent-change-preview"); }
      if (turn.ghostHidden) return;
      if (away) await h.selectDocument(turn.result.proposal.ops.find(op => op.target === "item").document);
      Overlay.goToProposal(true);
    }

    // A refusal leaves the suggestion as it is, with the reason: other ticks may apply. Only one whose source is gone is out of date.
    function report(turn, error) {
      if (error.code === "stale_source") Object.assign(turn, {proposal: "stale", proposalError: error.message}); else turn.refused = error.message;
      preview();
      host()?.info?.(error.message);
    }

    async function apply(turn) {
      const h = host();
      if (!h || turn.proposal !== "pending" || turn.applying) return;
      const lockMsg = page.locked();
      if (lockMsg) { h.info?.(lockMsg); return; }
      const held = page.mine();
      Object.assign(turn, {applying: true, refused: null});
      render();
      try {
        const prep = await prepare(turn);
        // Where the design changed, or a step fell away since it was ticked, what is left is for the user to see first.
        turn.applying = false;
        if (refit([turn]) || !prep) { h.info?.(CHANGED); return; }
        if (prep.sealing.length) { await review(turn); return; }
        turn.applying = true;
        const chosen = Steps.picked(turn, prep.project);
        prep.AI.inspect(chosen.proposal, prep.project, {select: chosen.select});
        if (!await commit(prep, turn, chosen)) throw Error("The edit was blocked. Check edit locks and released revisions.");
        preview();
      } catch (error) {
        report(turn, error);
      } finally {
        turn.applying = false;
        page.save();
        render();
        if (held) focusIn(turn.proposal === "pending" ? ".agent-apply" : ".agent-change .ui-notice-actions button");
        page.settled();
      }
    }

    /** The ticked changes in the shared review, which applies those and leaves the ticks as they are. */
    async function review(turn) {
      const h = host();
      if (!h || turn.applying) return;
      const lockMsg = page.locked();
      if (lockMsg) { h.info?.(lockMsg); return; }
      let prep;
      try { prep = await prepare(turn); } catch (error) { report(turn, error); render(); return; }
      const warning = prep?.sealing.length ? (await G.WaffleLazy.need("WaffleRevisionsUI")).sealWarning(prep.sealing) : undefined;
      refit([turn]);
      if (!prep?.owner()) { h.info?.(CHANGED); return; }
      if (turn.proposal !== "pending" || !turn.enabledOps.size) return;
      const chosen = Steps.picked(turn, prep.project), {proposal, select, steps, sorted} = chosen, all = proposal.ops.length;
      const outcome = await U.review({title: "Review suggested change" + (Steps.rows(proposal).length > 1 ? "s" : ""), warning,
        source: "From " + turn.providerLabel + (steps ? "" : " · " + h.doc().name),
        rows: () => sorted(prep.AI.inspect(proposal, prep.project, {select})), steps, applyLabel: steps && "Apply " + (steps.length === 1 ? "change" : steps.length + " changes"),
        note: turn.problems?.introduced?.total ? View.newProblems(turn.problems) : !steps && select ? "Chosen: " + select.length + " of " + View.plural(all, "suggested change") + ". The others are left out."
          : all > 1 && Steps.whole(proposal) ? "Connected wires move with the component, so the changes apply together." : undefined,
        apply: async () => {
          if (!prep.owner() || page.locked()) throw Object.assign(Error("The design changed during review."), {code: "stale_source"});
          return commit(prep, turn, chosen);
        }});
      if (outcome.status === "applied") preview(); else if (outcome.status === "cancelled") refit([turn]);
      page.save();
      render();
      focusIn(turn.proposal === "pending" ? ".agent-change-foot > button" : ".agent-change .ui-notice-actions button");
    }

    // What the drawn change can do.
    const acts = {
      locked: page.locked, apply, review, preview: togglePreview, covered: turn => !!page.drawer() || !Overlay.shows(turn.result.proposal), again: page.askAgain, point: page.point, go: page.go,
      focus: (turn, ops, went) => {
        const {proposal} = turn.result;
        if (turn.proposal === "pending" && !Overlay.focusProposal(proposal, ops, went)) { preview(turn, ops); Overlay.focusProposal(proposal, ops, went); }
      },
      ticked: (turn, ...about) => { preview(turn, ...about); checkSoon(turn); },
      problems: draw,
      undone: (turn, pressed) => { turn.proposal = "undone"; page.save(); render(); if (pressed) focusIn(".agent-change summary"); }
    };
    return {preview, refit, refitLater, standing, arrived, acts, leads: leadsOf(page, acts)};
  }

  return Object.freeze({create});
})();
