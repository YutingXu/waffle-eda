"use strict";
// A suggested change of the Agent view, from its preview on the canvas to its receipt (WaffleAgentChange): the ghosts that
// follow the ticks, Review, Apply as one Undo step, and out of date once the design has moved on. agent-view.js draws the
// change; `page` is the conversation it belongs to (ai-ui.js), which owns the turns and renders them.
globalThis.WaffleAgentChange = (() => {
  const G = globalThis, U = G.WaffleIntelUI, Overlay = G.WaffleAgentOverlay, View = G.WaffleAgentView, Steps = G.WaffleAgentSteps;
  const CHANGED = "The design changed. Look at the suggestion again.";
  const host = () => G.WaffleNavHost;

  /** @param {{turns:any[], isOpen:() => boolean, render:() => any, save:() => void, settled:() => void, locked:() => string|null, focusIn:(selector:string) => void,
   *   mine:() => boolean, point:(target:any) => void, askAgain:(turn:any) => void, drawer:() => Element|null|undefined, covered:() => boolean, showView:() => any}} page */
  function create(page) {
    const {turns, render, focusIn} = page;

    /** The canvas shows the newest change that waits, while the conversation is open. focused: the operations that stand
     *  out; told: View.describe() of it, where the caller has it. */
    function preview(focusedTurn = null, focused = null, told = null) {
      const active = page.isOpen() && (focusedTurn || turns.findLast(t => t.proposal === "pending" && !t.ghostHidden && t.result?.proposal));
      if (!active || active.proposal !== "pending" || active.ghostHidden || !active.result?.proposal) {
        Overlay.clearProposalPreview();
        return;
      }
      const about = told ?? View.describe(active.result.proposal, host()?.project?.(), active.enabledOps);
      Overlay.setProposalPreview(active.result.proposal, active.enabledOps, {
        focused, tone: "accent", tags: about.tags,
        bar: {
          summary: about.title, count: about.chosen, all: about.count,
          onReview: () => review(active),
          onApply: () => apply(active),
          onDismiss: () => { if (page.drawer()) page.showView(); else active.ghostHidden = true; render(); focusIn(".agent-change-preview"); }
        }
      });
    }

    // What waits is held against the design as it is now (WaffleAgentSteps): once a run of edits is over, and before it is applied.
    let refitting = 0;
    function refitLater() { clearTimeout(refitting); refitting = setTimeout(() => refit(), 120); }
    function refit(of = turns) {
      const h = host();
      if (!h) return false;
      const changed = of.filter(turn => Steps.refresh(turn, h.project(), U.authored(h))).length > 0;
      if (changed) { preview(); render(); }
      return changed;
    }

    // On a phone the view covers the board, so the board is shown by folding the side bar that holds the view.
    function togglePreview(turn) {
      if (page.covered()) { turn.ghostHidden = false; preview(); host()?.act?.(page.drawer().id === "navigator" ? "toggle-left" : "toggle-right"); return; }
      turn.ghostHidden = !turn.ghostHidden;
      render();
      focusIn(".agent-change-preview");
    }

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

    async function commit({h, AI, ctx}, turn, {proposal, select}) {
      let appliedRev = null, count;
      const offRev = h.onEdit(() => { appliedRev ??= U.authored(h); });
      try {
        const raw = AI.apply(ctx, proposal, select);
        if (typeof raw?.then !== "function") appliedRev = U.authored(h);
        count = await raw;
      } finally { offRev(); }
      if (count) Object.assign(turn, {proposal: "applied", applied: count, appliedRevision: appliedRev ?? U.authored(h)});
      return count;
    }

    // A refusal leaves the suggestion as it is, with the reason: other ticks may apply. Only one whose source is gone is out of date.
    function refuse(turn, error) {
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
        refuse(turn, error);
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
      try { prep = await prepare(turn); } catch (error) { refuse(turn, error); render(); return; }
      const warning = prep?.sealing.length ? (await G.WaffleLazy.need("WaffleRevisionsUI")).sealWarning(prep.sealing) : undefined;
      refit([turn]);
      if (!prep?.owner()) { h.info?.(CHANGED); return; }
      if (turn.proposal !== "pending" || !turn.enabledOps.size) return;
      const chosen = Steps.picked(turn, prep.project), {proposal, select, steps, sorted} = chosen, all = proposal.ops.length;
      const outcome = await U.review({title: "Review suggested change", warning,
        source: "From " + turn.providerLabel + " · revision " + turn.result.proposalRevision + " · " + h.doc().name,
        rows: () => sorted(prep.AI.inspect(proposal, prep.project, {select})), steps, applyLabel: steps && "Apply " + (steps.length === 1 ? "change" : steps.length + " changes"),
        note: !steps && select ? select.length + " of " + all + " suggested changes are chosen. The others are left out."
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
      apply, review, preview: togglePreview, covered: () => !!page.drawer(), again: page.askAgain, point: page.point,
      focus: (turn, ops) => { if (turn.proposal === "pending" && !Overlay.focusProposal(turn.result.proposal, ops)) preview(turn, ops); },
      ticked: preview,
      undone: (turn, pressed) => { turn.proposal = "undone"; page.save(); render(); if (pressed) focusIn(".agent-change summary"); }
    };
    return {preview, refit, refitLater, apply, acts};
  }

  return Object.freeze({create});
})();
