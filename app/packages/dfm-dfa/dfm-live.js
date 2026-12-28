"use strict";
// WaffleDFMLive: the manufacturing check in the editor: Tools › DFM check and its part of Check Design, as the page
// side of the DFM engine (WaffleChecks.engine). Loaded with checks.js; never headless.
globalThis.WaffleDFMLive = (() => {
  const G = globalThis, K = G.WaffleChecks, {fromDFM} = G.WaffleDFMFindings;
  // WaffleDFM, and what it reads the mask openings from when the project has output job sets (dfm.js maskPolicies).
  async function load(project) {
    if (project.outputJobs?.length) await G.WaffleLazy.need("WaffleOutputJobs");
    return G.WaffleLazy.need("WaffleDFM");
  }
  // One layer per board, of the board as it is now: an edit drops it.
  const adapters = new Map();
  function run(D, h, board, limits, cache) {
    h.putMoveBack();
    const preset = limits.preset || null, result = D.run(board, h.defs(), limits, {project: h.project(), cache});
    let a = adapters.get(board.id);
    if (a?.preset !== preset) adapters.set(board.id, a = Object.assign(i => fromDFM(i, board.id, preset), {preset}));
    K.publish(board.id, "dfm", result.issues, a, {preset, ms: result.ms, version: K.docVersion(board, h.project())});
    return result;
  }

  // Its part of Check Design: a board with a fab preset, against that preset's limits.
  async function check(ctx, board) {
    const h = WaffleFollowHost.host();
    if (!board.fabPreset?.id) return;
    try {
      const D = await load(h.project()), limits = ctx.isCurrent() && D.limitsFor(h.project(), board);
      if (limits) run(D, h, board, limits);
    } catch (e) { if (ctx.isCurrent()) ctx.info?.(e.message); }
  }

  async function checkBoard(h) {
    const doc = h.doc(), project = h.project(), current = G.WaffleProjectSession.capture(h, {document: true});
    if (doc?.kind !== "pcb") { h.info("Open a board layout to check it for manufacturing."); return; }
    const D = await load(project), [FP, M] = await G.WaffleLazy.need(["WaffleFabPresets", "WaffleMessages"]);
    await FP.loadAll();
    if (!current()) return;
    let limits = D.limitsFor(project, doc, null);
    if (!limits) {
      const p = FP.nearest(doc, h.copperLayers?.()?.length || 2);
      if (p) { limits = FP.limits(p.id); h.info("No fab preset on this board: checking against " + p.name + " (Design › Apply fab profile… sets one)."); }
    }
    if (!limits) { h.info("No fab preset is available to check against."); return; }
    const result = run(D, h, doc, limits, D.cacheFor(doc));
    M.show(h.messageContext?.() || {project}, {title: "DFM Check · " + (doc.name || "Board"), group: "DFM", messages: D.messages(result, doc, h.units?.()), rerun: () => h.act("dfm-check"), rerunLabel: "Check again", rerunTitle: "Run the DFM check again", focus: false});
    h.info("DFM: " + G.WaffleI18n.plural(result.counts.error, "error") + ", " + G.WaffleI18n.plural(result.counts.warning, "warning") + " (" + result.ms + " ms).");
  }
  const attach = h => h.registerAction?.("dfm-check", () => checkBoard(h).catch(e => h.info(e.message)));

  K.engine({id: "dfm", domain: "layout", attach, check});
  return Object.freeze({run});
})();
