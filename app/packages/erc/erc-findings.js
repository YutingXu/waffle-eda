"use strict";
// WaffleERCFindings: the electrical rules check as a findings engine (kernel/findings/findings.js): the checks it
// reports, and an ERC message as a finding. Its keys are saved with waivers, so every host makes them here.
//   fromERC(message, {live, compiled, real}) → finding, null for Info rows (summary, notices)
//     live: found while editing, so a hint until compiled (a Set of keys) has it, or real asks for its own severity
//   keyOf(message) → the finding's key, or null    named(titles): check names from a worker, while erc.js is not loaded
if (!globalThis.WaffleFindings && typeof require === "function") require("../../kernel/findings/findings.js");
globalThis.WaffleERCFindings = (() => {
  const G = globalThis, F = G.WaffleFindings;
  const IDS = ("duplicateDesignators unannotated missingFootprint obsoletePart floatingInputs unconnectedPins singlePinNets multipleNames netTies duplicateNets floatingLabels " +
    "floatingPower danglingWires noDriver duplicateGate missingPowerGate unplacedGate mismatchedPartParams duplicatePinNumbers offGrid boardMismatch missingSheet hierarchyLoop " +
    "unmatchedEntries unconnectedSheetEntry busWidth busSlice pinMatrix hierarchy calculationAssertion").split(" ");
  // Rule types (project-rules.js): erc<Check> per check, ercPinMatrix for the matrix; "hierarchy" has none.
  const ruleType = id => id === "pinMatrix" ? "ercPinMatrix" : id === "hierarchy" ? null : "erc" + id.charAt(0).toUpperCase() + id.slice(1);
  const CHECKS = IDS.map(id => ({id: "schematic." + id, ruleTypes: ruleType(id) ? [ruleType(id)] : [], domains: id === "boardMismatch" ? ["schematic", "layout"] : ["schematic"], tiers: F.TIERS, module: "WaffleERC", incremental: "project"}));
  const SEVERITY = {Fatal: "fatal", Error: "error", Warning: "warning"};
  const checkOf = m => m && SEVERITY[m.class] && m.check ? "schematic." + (m.check === "matrix" ? "pinMatrix" : m.check) : null;
  // The identity of an ERC finding: its object and what erc.js says it is about (pin number, wire end,
  // gate, the net names a user gave); the text (designators, auto net names) only when there is no sig.
  const keyFor = (check, m) => F.keyRaw(check, m.ruleId || "", typeof m.objectId === "string" ? m.objectId : "", m.sig ?? m.text);
  const keyOf = m => { const check = checkOf(m); return check && keyFor(check, m); };
  function fromERC(m, o = {}) {
    const check = checkOf(m);
    if (!check) return null;
    const d = m.documentId ?? null, q = F.point(m.point), key = keyFor(check, m);
    const real = m.severity || SEVERITY[m.class], severity = o.live && !(o.compiled?.has?.(key)) && !o.real ? "hint" : real;
    return F.make({key, check, source: "erc", severity, domain: "schematic", doc: d,
      objects: m.objectId ? [{doc: d, id: m.objectId}] : [], at: q ? [{doc: d, point: q}] : [], text: m.text,
      ruleId: m.ruleId, ruleName: m.ruleName, origin: m.origin, detail: m.detail,
      ...(severity !== real ? {hint: real} : {})}, m);
  }
  let names = null;

  F.provide({id: "erc", order: 0, reads: ["schematic"], per: "project", checks: CHECKS, finding: m => fromERC(m),
    title: rest => G.WaffleERC?.CHECKS?.find(c => c.id === rest)?.name || names?.[rest] || (rest === "pinMatrix" ? "Connection matrix" : ""),
    run({project, request}, sheets) {
      const E = G.WaffleERC, ids = new Set(sheets.map(d => d.id));
      return E && sheets.length && F.mayTake(request.checks, "schematic.") ? {raw: E.run(project).messages.filter(m => !m.documentId || ids.has(m.documentId))} : null;
    }});
  return Object.freeze({fromERC, keyOf, named(titles) { names = titles; }});
})();
