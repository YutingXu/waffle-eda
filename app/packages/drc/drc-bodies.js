"use strict";
// Component Clearance of a board kept through its edits (the online check in the board's worker, drc-worker.js). The rule is
// judged by collision-3d.js, as in a full check: a session keeps its ledger there, and names the parts that an edit makes due:
//   - the parts edited, and those that a rule's scope takes in or leaves out since;
//   - the parts whose STEP file has come in since (part-models.js). The worker does not read one while an edit may wait for
//     it: such a part is told as not measured yet, and its file is asked of the page (WafflePartModels.lacking);
//   - the parts that are fitted now and were not, or the reverse. A schematic says that too;
//   - every part, after a change outside the board's objects: rules, library, stack-up, variant, enclosure.
// On a board that bends, a drilled hole that moves makes every part due, and in an enclosure the board itself.
//   WaffleDRCBodies.session() -> {steps(doc, defs, rules, {project, journal, version, key, enclosure, order}) -> an iterator}
//   version: the journal's versions of the board. key: what stands for all outside its objects. order: its objects (boardOrder).
//   It returns {violations, unassessed, later: how many parts wait for their file, unfit: the ids of the parts that are not
//   fitted}, or null without a rule to check.
globalThis.WaffleDRCBodies = (() => {
  const G = globalThis, TYPE = "componentClearance", ONLINE = {checkMode: "online"}, CHUNK = 24;
  const R = () => G.WaffleRules, M = () => G.WafflePartModels;
  /** Whether online DRC checks this board's bodies against each other. */
  const checks = (doc, rules) => R().checkSelected(doc, TYPE, ONLINE) && !!rules?.list?.some(r => r.type === TYPE && r.enabled !== false);
  // A model's shape: learnt from its file, or read before by a full check; else it is asked for.
  function modelMesh(asset, text) {
    const slot = text ? {stepText: text} : asset, known = M()?.shape(slot) || text && G.WaffleSTEPImport.cached(text);
    if (known) return known;
    M()?.shape(slot, true);
    return G.WafflePartBody.LATER;
  }
  function session() {
    let kept = null;   // {ledger, cursor, key, learnt, others, include, unfit: the parts that are not fitted}
    const waiting = ledger => new Set(ledger.states?.flatMap(S => [...S.gaps.values()].filter(g => g.reason === G.WafflePartBody.LATER).map(g => g.id)));
    // What the edits since the last run make due. summary: of those edits.
    function follow(doc, defs, summary, given, enc) {
      const {ledger} = kept, {due, states} = ledger, drilled = side => side?.kind === "part" && !!G.Waffle.placedFootprint(defs, side.item, doc)?.pads?.some(p => p.drill > 0);
      const scope = summary.scope([TYPE], given);
      if (scope.all || !states) return false;
      for (const [id, {was, now}] of summary.objects) {
        if (was?.kind === "part" || now?.kind === "part") due.add(id);
        if (!(states.length > 1 || enc) || !(drilled(was) || drilled(now) || [was, now].some(s => s?.kind === "pad"))) continue;
        if (states.length > 1) return false;
        due.add(doc.id);
      }
      for (const id of summary.touched([TYPE], given)) if (states[0].bodies.has(id) || states[0].gaps.has(id)) due.add(id);
      return true;
    }
    // Which parts are fitted is read again when another document changed, or a part in more than its place.
    const PLACE = new Set(["x", "y", "angle", "layer", "locked"]), rest = item => JSON.stringify(G.WafflePackedBoard.plain(item), (k, v) => PLACE.has(k) ? undefined : v);
    function fitted(doc, defs, project, summary, others) {
      const {ledger, include} = kept, moved = summary && kept.others === others && [...summary.objects.values()].every(({was, now}) => (was || now).kind !== "part" && now?.kind !== "part" || was && now && rest(was.item) === rest(now.item));
      kept.others = others;
      if (include && moved) return;
      const before = kept.unfit, fits = kept.include = G.WaffleVariants?.includer(project, undefined, defs) || (() => true);
      kept.unfit = new Set(doc.items.filter(i => i.kind === "part" && !fits(i)).map(i => i.id));
      if (before) for (const [a, b] of [[before, kept.unfit], [kept.unfit, before]]) for (const id of a) if (!b.has(id)) ledger.due.add(id);
    }
    function* steps(doc, defs, rules, {project, journal, version, key, enclosure, order}) {
      const C3 = G.WaffleCollision3D, E = G.WaffleEditSummary, env = {store: journal, defs, project}, given = {rules};
      if (!checks(doc, rules)) { drop(); return null; }
      const {enc} = C3.resolveEnclosure(doc, {enclosure}), at = [key, enc ? [enc.key, enc.digest, enc.gap, enc.triangles, enc.offset, enc.rz].join() : ""].join("|");
      const summary = kept?.key === at && kept.cursor ? E.of(doc, kept.cursor, env) : null, learnt = M()?.learnt(), links = M()?.linkChanges?.();
      if (!summary || kept.links !== links || !follow(doc, defs, summary, given, enc)) kept = {ledger: C3.ledger(), key: at, learnt, links};
      const {ledger} = kept;
      if (kept.learnt !== learnt) for (const {gaps} of ledger.states || []) for (const id of gaps.keys()) ledger.due.add(id);
      kept.learnt = learnt;
      fitted(doc, defs, project, summary, version?.others);
      kept.cursor = summary?.cursor ?? E.cursor(doc, env);
      const here = summary ?? (kept.cursor && E.of(doc, kept.cursor, env));
      if (!summary) here?.scope([TYPE], given); // the table of the rules' scopes makes its first step
      const compiled = here?.compiled(given) ?? R().compiled(doc, {rules, defs, project, ...(journal && {store: journal})});
      yield* C3.settle(ledger, doc, defs, {rules: compiled.byType[TYPE], least: compiled.least, project, enc, modelMesh, size: CHUNK, include: kept.include, order});
      // The rule engine words the findings, as it does those of a full check.
      const {violations, unassessed} = R().drc(doc, defs, rules, {compiled, project, enclosure, types: [TYPE], ...ONLINE, scopes: false, bodies: ledger,
        geo: R().kit.extract(G.WaffleCopper.part(doc, []), defs)});
      return {violations, unassessed, later: waiting(ledger).size, unfit: [...kept.unfit]};
    }
    /** Lets go of all it keeps. */
    function drop() { if (kept) { kept = null; G.WaffleCollision3D?.letGo(0); } }
    return {steps, drop, due: () => kept ? kept.ledger.due.size : 0};
  }
  /** The ids of the parts of a board that are not fitted. */
  const unfit = (doc, defs, project) => {
    const fits = G.WaffleVariants?.includer(project, undefined, defs);
    return fits ? doc.items.filter(i => i.kind === "part" && !fits(i)).map(i => i.id) : [];
  };
  return Object.freeze({session, checks, unfit});
})();
