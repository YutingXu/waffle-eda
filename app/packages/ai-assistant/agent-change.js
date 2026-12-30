"use strict";
// A suggested change of the Agent view, from its preview on the canvas to its receipt (WaffleAgentChange): the ghosts that
// follow the ticks, Review, Apply as one Undo step, and out of date once the design has moved on. agent-view.js draws the
// change; `page` is the conversation it belongs to (ai-ui.js), which owns the turns and renders them.
globalThis.WaffleAgentChange = (() => {
  const G = globalThis, U = G.WaffleIntelUI, Overlay = G.WaffleAgentOverlay, View = G.WaffleAgentView;
  const host = () => G.WaffleNavHost;

  /** @param {{turns:any[], isOpen:() => boolean, render:() => any, save:() => void, settled:() => void, locked:() => string|null, focusIn:(selector:string) => void,
   *   mine:() => boolean, point:(target:any) => void, askAgain:(turn:any) => void, drawer:() => Element|null|undefined, covered:() => boolean, showView:() => any}} page */
  function create(page) {
    const {turns, render, focusIn} = page;

    /** The canvas shows the newest change that waits, while the conversation is open. */
    function preview(focusedTurn = null, focusedIndex = null) {
      const active = page.isOpen() && (focusedTurn || turns.findLast(t => t.proposal === "pending" && !t.ghostHidden && t.result?.proposal));
      if (!active || active.proposal !== "pending" || active.ghostHidden || !active.result?.proposal) {
        Overlay.clearProposalPreview();
        return;
      }
      const about = View.describe(active.result.proposal, host()?.project?.(), active.enabledOps);
      Overlay.setProposalPreview(active.result.proposal, active.enabledOps, {
        focusedIndex, tone: "accent", tags: about.tags,
        bar: {
          summary: about.title,
          onReview: () => review(active),
          onApply: () => apply(active),
          onDismiss: () => { if (page.drawer()) page.showView(); else active.ghostHidden = true; render(); focusIn(".agent-change-preview"); }
        }
      });
    }

    function outdate(turn, why) {
      turn.proposal = "stale";
      if (why) turn.proposalError = why;
      preview();
    }

    function invalidateStale() {
      const h = host();
      if (!h) return;
      const rev = U.authored(h);
      const old = turns.filter(t => t.proposal === "pending" && t.proposalBaseRevision != null && t.proposalBaseRevision !== rev);
      for (const turn of old) outdate(turn, "The design changed after this suggestion.");
      if (old.length) render();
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
      // The ticked changes, in the order of the proposal, or undefined for every one of them.
      const all = turn.result.proposal.ops.length, chosen = [...(turn.enabledOps || Array(all).keys())].sort((a, b) => a - b);
      return {h, owner, AI, project, sealing, ctx, chosen, select: chosen.length === all ? undefined : chosen};
    }

    async function commit({h, AI, ctx, select}, turn) {
      let appliedRev = null, count;
      const offRev = h.onEdit(() => { appliedRev ??= U.authored(h); });
      try {
        const raw = AI.apply(ctx, turn.result.proposal, select);
        if (typeof raw?.then !== "function") appliedRev = U.authored(h);
        count = await raw;
      } finally { offRev(); }
      if (count) Object.assign(turn, {proposal: "applied", proposalError: null, applied: count, appliedRevision: appliedRev ?? U.authored(h)});
      return count;
    }

    async function apply(turn) {
      const h = host();
      if (!h || turn.proposal !== "pending" || turn.applying) return;
      const lockMsg = page.locked();
      if (lockMsg) { h.info?.(lockMsg); return; }
      const held = page.mine();
      turn.applying = true;
      render();
      try {
        const prep = await prepare(turn);
        if (!prep) { outdate(turn); return; }
        if (prep.sealing.length) { turn.applying = false; await review(turn); return; }
        prep.AI.inspect(turn.result.proposal, prep.project);
        if (!await commit(prep, turn)) throw Error("The edit was blocked. Check edit locks and released revisions.");
        preview();
      } catch (error) {
        outdate(turn, error.message);
        h.info?.(error.message);
      } finally {
        turn.applying = false;
        page.save();
        render();
        if (held && turn.proposal !== "pending") focusIn(".agent-change .ui-notice-actions button");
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
      try { prep = await prepare(turn); } catch (error) { outdate(turn, error.message); h.info?.(error.message); render(); return; }
      if (!prep) { outdate(turn); render(); return; }
      const warning = prep.sealing.length ? (await G.WaffleLazy.need("WaffleRevisionsUI")).sealWarning(prep.sealing) : undefined;
      if (!prep.owner()) { outdate(turn); render(); return; }
      const {proposal} = turn.result, rows = () => { const all = prep.AI.inspect(proposal, prep.project); return prep.select ? prep.chosen.map(i => all[i]) : all; };
      const outcome = await U.review({title: "Review suggested change", warning,
        source: "From " + turn.providerLabel + " · revision " + turn.result.proposalRevision + " · " + h.doc().name,
        rows,
        note: prep.select ? prep.chosen.length + " of " + View.plural(proposal.ops.length, "suggested change") + " are chosen. The others are left out."
          : proposal.ops.length > 1 && View.isWhole(proposal) ? "Connected wires move with the component, so the changes apply together." : undefined,
        apply: async () => {
          if (!prep.owner() || page.locked()) throw Object.assign(Error("The design changed during review."), {code: "stale_source"});
          return commit(prep, turn);
        }});
      if (outcome.status === "applied") preview();
      else if (outcome.status === "cancelled") {
        try { rows(); } catch (error) { outdate(turn, error.message); /* silent: probe, the change says why it is out of date */ }
      }
      page.save();
      render();
      focusIn(turn.proposal === "pending" ? ".agent-change-foot > button" : ".agent-change .ui-notice-actions button");
    }

    // What the drawn change can do.
    const acts = {
      apply, review, preview: togglePreview, covered: () => !!page.drawer(), again: page.askAgain, point: page.point,
      focus: (turn, index) => { if (turn.proposal === "pending") preview(turn, index); },
      undone: (turn, pressed) => { turn.proposal = "undone"; page.save(); render(); if (pressed) focusIn(".agent-change summary"); }
    };
    return {preview, invalidateStale, apply, acts};
  }

  return Object.freeze({create});
})();
