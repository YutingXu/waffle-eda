"use strict";
// Page-only background pour-clearance verification for the Fabrication Outputs dialog (fab-outputs.js).
// Routes poured copper checks through the board worker (drc-worker.js operation "pours") instead of
// running WaffleDRCPours.verify synchronously on the editor thread.
(() => {
  const G = globalThis;
  if (typeof window === "undefined" || !window.document) return;
  async function checkPours(project, doc, model, still, signal) {
    const regions = model.copper?.regions;
    if (model.pours !== "current" || !regions?.length) return [];
    const stored = model.copper?.state === "current" && !model.copper?.adjusted;
    const D = G.WaffleDRCView;
    if (stored && D?.boardCheck && D.attachedProject?.() === project && project.documents.includes(doc)) {
      if (signal?.aborted || !still()) return null;
      const work = D.boardCheck(doc, "pours", () => ({}));
      const abort = () => work.cancel();
      signal?.addEventListener("abort", abort, {once: true});
      try {
        const {result} = await work.done;
        return !signal?.aborted && still() ? (result?.violations || []) : null;
      } finally { signal?.removeEventListener("abort", abort); }
    }
    if (!G.WaffleLivePourClient) await G.WaffleLazy.need("WaffleLivePourClient");
    if (signal?.aborted || !still()) return null;
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    // If analyse() filled stale pours on a copy, cleared via-stack lands, or applied a variant, check those exact regions.
    const checkDoc = stored ? doc : {...doc, pcbDrawing: {...doc.pcbDrawing, pours: regions}};
    const checkProject = checkDoc === doc ? project : {...project, documents: project.documents.map(d => d === doc ? checkDoc : d)};
    const session = {};
    const abort = () => session.worker?.close();
    signal?.addEventListener("abort", abort, {once: true});
    try {
      const checked = await G.WaffleLivePourClient.check(checkDoc, defs, checkProject, () => !signal?.aborted && still(), {operation: "pours"}, session);
      return !signal?.aborted && still() ? (checked?.result?.violations || []) : null;
    } finally {
      signal?.removeEventListener("abort", abort);
      session.worker?.close();
    }
  }
  WaffleFabOutputs.setPourChecker(checkPours);
})();
