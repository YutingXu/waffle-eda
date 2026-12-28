"use strict";
// Component Clearance while a board is edited, on the page. The board's worker judges the bodies (drc-bodies.js); this asks it
// to once the board's other findings are current, publishes what it found, and reads the 3D models that it went without, in the
// background (part-models.js send). Loaded by the online check's first reply that says that a board has bodies to judge.
// Owns its own per-board WeakMap state and exposes narrow read/control hooks to drc-view.js (ready for WaffleFollow).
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
  let view = null, states = new WeakMap(), fitCache = new WeakMap();
  const scheduler = () => globalThis.WaffleChecks.scheduler;
  const stateFor = d => { let s = states.get(d); if (!s) states.set(d, s = {bodies: null, reading: null, stopRead: null}); return s; };
  // The parts of a board that are not fitted. A schematic says that too, and the board's stamp does not move with it.
  function unfitted(d, project = view.project()) {
    const fits = globalThis.WaffleVariants.includer(project);
    return d.items.filter(i => i.kind === "part" && !fits(i)).map(i => i.id).join();
  }
  function fitOf(d, project = view.project(), others = view.others(d)) {
    const hit = fitCache.get(d);
    if (hit && hit.project === project && hit.others === others) return hit.value;
    const value = unfitted(d, project);
    fitCache.set(d, {project, others, value});
    return value;
  }
  // Pure read token for a board's 3D body check (WaffleFollow reads() contract: comparable with ===, no side effects).
  function reads(d) {
    const wants = view?.wants?.(d);
    if (!wants) return "";
    return view.stamp(d) + "\0" + (wants.clears ? fitOf(d) : "") + "\0" + (view.models?.() || 0);
  }
  // Whether a board's bodies were judged as they are now (pure predicate).
  const judged = (d, s) => { const token = reads(d); return !!token && !!s?.bodies && s.bodies.token === token; };
  // Whether a batch run's part fitting still holds (only re-read fitting when another document changed).
  function sameFit(d, entry, project = view?.project(), others = view?.others(d)) {
    if (entry.refit) return false;
    if (entry.unfit == null || !project) return true;
    if (entry.others === others) return true;
    entry.others = others;
    return !(entry.refit = entry.unfit !== unfitted(d, project));
  }
  const due = d => !!view?.wants?.(d) && view.current(d) && !judged(d, states.get(d));
  const findings = d => states.get(d)?.bodies?.list || EMPTY;
  const seed = (d, list) => { stateFor(d).bodies = {token: null, list: list || EMPTY, failed: false, lacks: 0, partly: 0}; };
  const clear = d => { const s = states.get(d); if (s) { s.stopRead?.(); states.delete(d); } };
  const invalidate = d => { const s = states.get(d); if (s) { s.stopRead?.(); if (s.bodies) s.bodies.token = null; } };
  function reset(docs) {
    for (const d of docs || []) states.get(d)?.stopRead?.();
    states = new WeakMap(); fitCache = new WeakMap();
  }
  // Guarded plan(): only plans when attached and registered (safe under WaffleFollow, which throws on unknown IDs).
  function plan() {
    if (!view) return;
    const S = scheduler();
    if (S?.clients && !S.clients().includes("drc-bodies")) return;
    S?.plan?.("drc-bodies");
  }
  function attach(v) {
    if (view) return;
    view = v;
    scheduler().client({id: "drc-bodies", owner: "drc-bodies", key: d => "drc-bodies:" + d.id, phase: () => "idle", unrecorded: "sync",
      delay: () => WafflePower.efficient() ? 2000 : 100,
      enabled: view.enabled, docs: view.boards, reads, due: d => due(d) && view.idle(d),
      *start(d) {
        const s = stateFor(d), token = reads(d);
        let made;
        try { made = yield view.check(d, "bodies", {}, () => view.enabled() && view.current(d)); }
        catch (error) {
          if (error?.cancelled) return null;
          if (states.get(d) !== s || reads(d) !== token) return null;
          s.bodies = {token, list: s.bodies?.list || EMPTY, failed: true, lacks: 0, partly: 0};
          view.info(error.message);
          view.publish(d, false);
          throw error;
        }
        // An edit, or a check that the user asked for, came first: the bodies are due again after it.
        if (!made?.lacking || states.get(d) !== s || reads(d) !== token) return null;
        const {violations = EMPTY, unassessed = EMPTY, lacking = EMPTY, again} = made;
        s.bodies = {token, list: violations, failed: false, lacks: lacking.length,
          partly: new Set(unassessed.flatMap(u => u.ids || [u.text])).size};
        if (lacking.length) read(d, s, lacking);
        view.publish(d, !!again);
        return s.bodies;
      }});
  }
  // The models that a check went without. Edits do not stop the reading; another project, a model folder change, or a new worker, does.
  function read(d, s, lacking) {
    if (s.reading) return;
    const project = view.project(), stop = new AbortController(), again = () => { if (s.bodies) s.bodies.token = null; };
    s.stopRead = () => stop.abort();
    s.reading = view.learn(d, async (known, give) => {
      const [M, J] = await globalThis.WaffleLazy.need(["WafflePartModels", "WaffleSTEPJobs"]).then(() => [globalThis.WafflePartModels, globalThis.WaffleSTEPJobs]);
      await M.send(project, d, view.folder(), lacking, J, (row, buffers) => { if (stop.signal.aborted || view.project() !== project || !give([row], buffers)) stop.abort(); }, stop.signal);
    }).then(again, error => { if (error.name === "AbortError" || error.cancelled) again(); else { if (s.bodies) s.bodies.failed = true; view.info(error.message); } })
      .finally(() => {
        s.reading = s.stopRead = null;
        if (view.project() !== project || states.get(d) !== s) return;
        view.publish(d);
        plan();
      });
  }
  function note(boards) {
    const active = boards.filter(d => view?.wants?.(d)).map(d => [d, states.get(d)]), sum = field => active.reduce((n, [, s]) => n + (s?.bodies?.[field] || 0), 0);
    if (!active.length) return null;
    if (active.some(([, s]) => s?.reading)) { const count = sum("lacks"); return {text: count === 1 ? t("drc.bodies.reading.one", {count}) : t("drc.bodies.reading.many", {count}), busy: true}; }
    if (active.some(([, s]) => s?.bodies?.failed)) return {text: t("drc.bodies.failed"), busy: false};
    if (active.some(([d, s]) => !judged(d, s))) return {text: t("drc.bodies.checking"), busy: true};
    const count = sum("partly");
    return count ? {text: count === 1 ? t("drc.bodies.partly.one", {count}) : t("drc.bodies.partly.many", {count}), busy: false} : null;
  }
  return Object.freeze({attach, reads, due, findings, note, sameFit, seed, clear, invalidate, reset, plan});
})();
