"use strict";
// WaffleDFMFindings: the manufacturing check as a findings engine (kernel/findings/findings.js): the checks it
// reports, and a DFM issue as a finding. Its keys are saved with waivers, so every host makes them here.
//   fromDFM(issue, document or id, preset) → finding
if (!globalThis.WaffleFindings && typeof require === "function") require("../../kernel/findings/findings.js");
globalThis.WaffleDFMFindings = (() => {
  const G = globalThis, F = G.WaffleFindings, isFab = id => id.startsWith("layout.fab");
  // ">" names the design rule that asks the same question (into).
  const CHECKS = "acid>acuteAngle sliver maskSliver maskWeb maskTrace ring>annularRing silkPad>silkToMask drillCopper drillEdge holeToHole>holeToHole minHole slot thermal panel text".split(" ").map(s => {
    const [id, to] = s.split(">");
    return {id: "layout.fab." + id, ...(to && {into: "layout." + to})};
  });
  // DFM issues {check, level, title, text, fix, id, otherId?, at}.
  function fromDFM(i, doc, preset) {
    if (!i || !i.check) return null;
    const d = typeof doc === "string" ? doc : doc?.id ?? null, check = "layout.fab." + i.check, q = F.point(i.at), idStr = F.pairIds(i.id, i.otherId);
    const ids = [...new Set([i.id, i.otherId].filter(id => typeof id === "string" && id))].sort();
    const subject = i.subject, pad = i.check === "ring" ? subject?.padKey : null, sig = pad ?? (i.within ? "in:" + i.within : "");
    const keys = pad ? F.padKeys(check, "", idStr, subject) : i.within ? [F.keyRaw(check, "", idStr)] : null;
    return F.make({key: F.keyRaw(check, "", idStr, sig), keys, check, source: "dfm", origin: {kind: "fab", preset: preset || null}, severity: i.level === "error" ? "error" : "warning",
      domain: "layout", doc: d, objects: ids.map(id => ({doc: d, id})), at: q ? [{doc: d, point: q}] : [], subject, text: i.said ? [i.title + ": ", i.said.text] : i.title + ": " + i.text,
      measure: i.actual != null && i.required != null ? {actual: i.actual, required: i.required, limit: i.limit || "min", unit: i.unit || "mm"} : null}, i);
  }

  F.provide({id: "dfm", label: "DFM", order: 20, reads: ["pcb"], checks: CHECKS, finding: (i, d, result) => fromDFM(i, d, result.preset),
    title: rest => G.WaffleDFM?.CHECKS?.find(c => "fab." + c.id === rest)?.title,
    merge(out, v, others, {title}) {
      const fab = v.source === "dfm";
      out.bound = fab ? "fab" : "rule";
      out.fab = true;
      if (!others.length) return "";
      const by = fab ? "the fab's limit" + (v.origin?.preset ? " (" + v.origin.preset + ")" : "") : "rule " + (v.ruleName || title(v.check));
      return " · stricter of the rule and the fab's limit: " + by + " applied";
    },
    // A board with no fab preset is checked only when asked, against the plain one nearest its layers.
    run({project, defs, request}, d) {
      if (!d.fabPreset?.id && !request.fab && !request.checks?.some(c => isFab(c) || F.mergesOf(F.mergedId(c))?.some(isFab))) return null;
      const D = G.WaffleDFM, FP = G.WaffleFabPresets, preset = d.fabPreset?.id || FP?.nearest?.(d, 2)?.id;
      const lim = D && preset && (D.limitsFor?.(project, d) || FP?.limits?.(preset));
      if (!lim) return null;
      const r = D.run(d, defs, lim, {project}), diagnostics = [
        ...(r.skippedTraces || []).map(message => ({code: "dfm-incomplete", engine: "dfm", document_id: d.id, message: d.name + ": " + message})),
        ...(r.errors || []).map(message => ({code: "engine-failed", engine: "dfm", document_id: d.id, message: d.name + ": DFM: " + message}))
      ];
      return {raw: r.issues, preset, notes: (r.notes || []).map(n => d.name + ": " + n), diagnostics};
    }});
  return Object.freeze({fromDFM});
})();
