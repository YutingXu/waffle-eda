"use strict";
// WaffleDFMLive: the manufacturing check in the editor: Tools › DFM check and its part of Check Design, as the page
// side of the DFM engine (WaffleChecks.engine). Loaded with checks.js; never headless.
globalThis.WaffleDFMLive = (() => {
  const G = globalThis, K = G.WaffleChecks, {fromDFM} = G.WaffleDFMFindings;
  // WaffleDFM, what it reads the mask openings from when the project has output job sets (dfm.js maskPolicies), and what
  // runs and shows it.
  async function load(project) {
    if (project.outputJobs?.length) await G.WaffleLazy.need("WaffleOutputJobs");
    const [D, jobs, checker, M] = await G.WaffleLazy.need(["WaffleDFM", "WaffleJobHost", "WaffleDRCView", "WaffleMessages"]);
    return {D, jobs, checker, M};
  }
  // One layer per board, of the board as it is now: an edit drops it.
  const adapters = new Map();
  // The check of one board, as a job (WaffleJobHost.task) that its design rule worker does, after the checks asked for
  // before it. Its value is the result, published; an edit ends it as a cancel does. limits(): as they are at its turn.
  function run({D, jobs, checker}, h, board, limits) {
    h.putMoveBack();
    const project = h.project();
    return jobs.task(async ({signal, show}) => {
      let version, against;
      const work = checker.boardCheck(board, "dfm", () => {
        version = K.docVersion(board, project); against = limits();
        return {limits: against, inputs: D.inputs(project, board), progress: show};
      });
      signal.addEventListener("abort", work.cancel);
      const {result} = await work.done;
      publish(project, board, against.preset || null, result, version);
      return result;
    });
  }
  function publish(project, board, preset, result, version) {
    let a = adapters.get(board.id);
    if (a?.preset !== preset) adapters.set(board.id, a = Object.assign(i => fromDFM(i, board.id, preset), {preset}));
    K.publish(board.id, "dfm", result.issues, a, {preset, ms: result.ms, version});
  }
  const words = p => "DFM check: " + p.label;

  // Its part of Check Design: a board with a fab preset, against that preset's limits. -> false when the user cancelled
  // it, which ends Check Design; {unavailable: true} when it could not run.
  async function check(ctx, board) {
    const h = WaffleFollowHost.host();
    if (!board.fabPreset?.id) return true;
    try {
      const parts = await load(h.project()), limits = ctx.isCurrent() && parts.D.limitsFor(h.project(), board);
      if (limits) {
        const job = run(parts, h, board, () => parts.D.limitsFor(h.project(), board) || limits);
        parts.M.follow(job, words);
        await job.done;
      }
    } catch (e) {
      if (e.cancelled) return !ctx.isCurrent();
      if (ctx.isCurrent()) { ctx.info?.(e.message); return {unavailable: true}; }
    }
    return true;
  }

  let asked = null;   // the last check of the command
  async function checkBoard(h) {
    const doc = h.doc(), project = h.project(), current = G.WaffleProjectSession.capture(h, {document: true});
    if (doc?.kind !== "pcb") { h.info("Open a board layout to check it for manufacturing."); return; }
    const parts = await load(project), {D, M} = parts, FP = await G.WaffleLazy.need("WaffleFabPresets");
    await FP.loadAll();
    if (!current()) return;
    let limits = D.limitsFor(project, doc, null);
    if (!limits) {
      const p = FP.nearest(doc, h.copperLayers?.()?.length || 2);
      if (p) { limits = FP.limits(p.id); h.info("No fab preset on this board: checking against " + p.name + " (Design › Apply fab profile… sets one)."); }
    }
    if (!limits) { h.info("No fab preset is available to check against."); return; }
    const show = o => M.show(h.messageContext?.() || {project}, {title: "DFM Check · " + (doc.name || "Board"), group: "DFM", rerun: () => h.act("dfm-check"), rerunLabel: "Check again", rerunTitle: "Run the DFM check again", focus: false, ...o});
    show({detail: true, status: "Checking…"});
    const job = asked = run(parts, h, doc, () => D.limitsFor(project, doc, null) || limits);
    M.follow(job, words);
    // (a newer request of the check speaks for itself, and another project has its own messages)
    const told = () => asked === job && h.project() === project;
    try {
      const result = await job.done;
      if (!told()) return;
      show({messages: D.messages(result, doc, h.units?.())});
      h.info("DFM: " + G.WaffleI18n.plural(result.counts.error, "error") + ", " + G.WaffleI18n.plural(result.counts.warning, "warning") + " (" + result.ms + " ms).");
    } catch (e) {
      if (!told()) return;
      const status = e.cancelled ? "Run the DFM check to check this revision." : "Could not run the DFM check. " + e.message;
      if (M.detail() === "DFM") show({detail: true, status});
      if (!e.cancelled) h.info(status);
    }
  }
  const attach = h => h.registerAction?.("dfm-check", () => checkBoard(h).catch(e => h.info(e.message)));

  K.engine({id: "dfm", domain: "layout", attach, check});
  return Object.freeze({run});
})();
