"use strict";
// Component Clearance while a board is edited, on the page. The board's worker judges the bodies (drc-bodies.js); this asks it
// to once the board's other findings are current, publishes what it found, and reads the 3D models that it went without, in the
// background (part-models.js send). Loaded by the online check's first reply that says that a board has bodies to judge.
//   state.wantsBodies  {clears: whether bodies are judged against each other, lacks: whether files are missing} or null
//   state.bodies       {at: the board's stamp when judged, list: the findings, partly: how many parts are not checked in full,
//                       lacks: how many models are being read, failed, others: the version of the other documents when judged,
//                       unfit: the parts that were not fitted, refit: whether others are now}
//   WaffleDRCBodiesLive.attach(view)   view: what drc-view.js gives of itself (bodiesView there)
//   WaffleDRCBodiesLive.due(d)         whether this board's bodies are still to be judged
//   WaffleDRCBodiesLive.note(boards) -> {text, busy} of what these boards' findings leave out, or null
globalThis.WaffleDRCBodiesLive = (() => {
  const t = globalThis.WaffleI18n.define({
    "drc.bodies.checking": "Checking 3D bodies…",
    "drc.bodies.reading.one": "Reading 1 3D model…",
    "drc.bodies.reading.many": "Reading {count} 3D models…",
    "drc.bodies.partly.one": "1 part not fully checked in 3D: run DRC for details",
    "drc.bodies.partly.many": "{count} parts not fully checked in 3D: run DRC for details",
    "drc.bodies.failed": "3D bodies could not be checked"
  });
  const EMPTY = Object.freeze([]);
  let view = null;
  const scheduler = () => globalThis.WaffleChecks.scheduler;
  // The parts of a board that are not fitted. A schematic says that too, and the board's stamp does not move with it.
  function unfitted(d, project = view.project()) {
    const fits = globalThis.WaffleVariants.includer(project);
    return d.items.filter(i => i.kind === "part" && !fits(i)).map(i => i.id).join();
  }
  // Whether a board's bodies were judged as they are now.
  function judged(d, s) {
    const b = s.bodies, others = view.others(d);
    if (b?.at !== view.stamp(d)) return false;
    if (s.wantsBodies.clears && b.others !== others) { b.others = others; b.refit = b.unfit !== unfitted(d); }
    return !b.refit;
  }
  // Whether a batch run's part fitting and linked KiCad models still hold (only re-read fitting when another document changed).
  function sameFit(d, entry, project = view?.project(), others = view?.others(d)) {
    const models = globalThis.WafflePartModels?.changes?.() || 0;
    if (entry.models == null) entry.models = models;
    else if (entry.models !== models) return false;
    if (entry.refit) return false;
    if (entry.unfit == null || !project) return true;
    if (entry.others === others) return true;
    entry.others = others;
    return !(entry.refit = entry.unfit !== unfitted(d, project));
  }
  const due = d => { const s = view?.state(d); return !!s?.wantsBodies && view.current(d) && !judged(d, s); };
  function attach(v) {
    if (view) return;
    view = v;
    scheduler().client({id: "drc-bodies", key: d => "drc-bodies:" + d.id, phase: () => "idle", unrecorded: "sync",
      delay: () => WafflePower.efficient() ? 2000 : 100,
      enabled: view.enabled, docs: view.boards, due: d => due(d) && view.idle(d),
      *start(d) {
        const s = view.state(d), at = view.stamp(d), others = view.others(d);
        const made = yield view.check(d, "bodies", {}, () => view.enabled() && view.current(d)).catch(error => ({error})); // silent: cancelled. Any other error is told below.
        // An edit, or a check that the user asked for, came first: the bodies are due again after it.
        if (made.error?.cancelled || !made.error && !made.lacking || view.state(d) !== s || view.stamp(d) !== at) return null;
        const {violations = EMPTY, unassessed = EMPTY, lacking = EMPTY, unfit = EMPTY, again, error} = made;
        s.bodies = {at, others, unfit: unfit.join(), list: error ? s.bodies?.list || EMPTY : violations, failed: !!error, lacks: lacking.length,
          partly: new Set(unassessed.flatMap(u => u.ids || [u.text])).size};
        if (error) view.info(error.message);
        if (lacking.length) read(d, s, lacking);
        view.publish(d, !!again);
        return s.bodies;
      }});
    globalThis.addEventListener?.("atrium-kicad-models-change", () => {
      const project = view.project?.();
      for (const d of view.boards()) {
        const s = view.state(d);
        if (!s?.wantsBodies) continue;
        if (s.bodies) s.bodies.at = null;
        view.learn(d, (_known, give) => { give([{key: "${", drop: true}]); }).then(() => {
          if (view.project?.() !== project || view.state(d) !== s) return;
          if (s.bodies) s.bodies.at = null;
          view.publish(d);
          scheduler().plan("drc-bodies");
        }, error => { if (!error?.cancelled) view.info(error.message); });
      }
    });
  }
  // The models that a check went without. Edits do not stop the reading; another project, or a new worker, does.
  function read(d, s, lacking) {
    if (s.reading) return;
    const project = view.project(), stop = new AbortController(), again = () => { if (s.bodies) s.bodies.at = null; };
    s.reading = view.learn(d, async (known, give) => {
      const [M, J] = await globalThis.WaffleLazy.need(["WafflePartModels", "WaffleSTEPJobs"]).then(() => [globalThis.WafflePartModels, globalThis.WaffleSTEPJobs]);
      await M.send(project, d, view.folder(), lacking, J, (row, buffers) => { if (view.project() !== project || !give([row], buffers)) stop.abort(); }, stop.signal);
    }).then(again, error => { if (error.name === "AbortError") again(); else { if (s.bodies) s.bodies.failed = true; view.info(error.message); } })
      .finally(() => {
        s.reading = null;
        if (view.project() !== project || view.state(d) !== s) return;
        view.publish(d);
        scheduler().plan("drc-bodies");
      });
  }
  function note(boards) {
    const states = boards.map(d => [d, view?.state(d)]).filter(([, s]) => s?.wantsBodies), sum = field => states.reduce((n, [, s]) => n + (s.bodies?.[field] || 0), 0);
    if (!states.length) return null;
    if (states.some(([, s]) => s.reading)) { const count = sum("lacks"); return {text: count === 1 ? t("drc.bodies.reading.one", {count}) : t("drc.bodies.reading.many", {count}), busy: true}; }
    if (states.some(([, s]) => s.bodies?.failed)) return {text: t("drc.bodies.failed"), busy: false};
    if (states.some(([d, s]) => !judged(d, s))) return {text: t("drc.bodies.checking"), busy: true};
    const count = sum("partly");
    return count ? {text: count === 1 ? t("drc.bodies.partly.one", {count}) : t("drc.bodies.partly.many", {count}), busy: false} : null;
  }
  return Object.freeze({attach, due, note, sameFit});
})();
