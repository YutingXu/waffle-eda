"use strict";
// WaffleInsightsFindings: Design Insights as a findings engine (kernel/findings/findings.js): the checks they
// report, always as hints, and an insight as a finding.
//   fromInsight(insight) → finding
if (!globalThis.WaffleFindings && typeof require === "function") require("../../kernel/findings/findings.js");
globalThis.WaffleInsightsFindings = (() => {
  const G = globalThis, F = G.WaffleFindings;
  // ">" names the rule or ERC check that asks the same question (into).
  const HINTS = {layout: "neck returnPlane acuteAngle>acuteAngle stub widthCurrent thermalCurrent viaInPad>viasUnderSmd decap diffPair crosstalk silk>silkToMask ringMin>annularRing edgeCopper>boardOutlineClearance",
    schematic: "netTypo decoupling i2cPullup wireNearPin singlePin>singlePinNets floatingInput>floatingInputs"};
  const checkOf = x => (x.kind === "pcb" ? "layout" : "schematic") + ".hint." + (x.check || x.id);
  const CHECKS = Object.entries(HINTS).flatMap(([domain, list]) => list.split(" ").map(s => {
    const [id, to] = s.split(">");
    return {id: domain + ".hint." + id, ...(to && {into: domain + "." + to})};
  }));
  // Design Insights {check, kind, severity: tip|advice, message, objects, at, doc, sig, key, net?}.
  function fromInsight(x) {
    if (!x || !x.check) return null;
    const check = checkOf(x), d = x.doc ?? null, q = F.point(x.at), h = String(x.key || "").slice(String(x.key || "").indexOf(":") + 1) || F.hash((x.objects || []).join(",") + "|" + (x.sig ?? ""));
    return F.make({key: check + ":" + h, check, source: "insights", severity: "hint", hint: x.severity, domain: x.kind === "pcb" ? "layout" : "schematic", doc: d,
      objects: (x.objects || []).map(id => ({doc: d, id})), at: q ? [{doc: d, point: q}] : [], text: x.said?.message ?? x.message, subject: x.net ? {...x.subject, net: x.net} : x.subject}, x);
  }

  F.provide({id: "insights", label: "insights", order: 40, reads: ["schematic", "pcb"], finding: fromInsight,
    // (with the checks other modules add to Design Insights: placeholder-parts.js ...)
    grows: /\.hint\./, checks: () => [...CHECKS, ...(G.WaffleInsights?.checks?.() || []).map(c => ({id: checkOf(c)}))
      .filter(c => !CHECKS.some(h => h.id === c.id))],
    title: rest => G.WaffleInsights?.check?.(rest.slice(5))?.title || rest.slice(5),
    run({project, defs, request}, d) {
      const I = G.WaffleInsights;
      if (!I || request.hints === false) return null;
      const r = I.analyze(project, d, defs);
      return {raw: r.insights, notes: (r.notes || []).map(n => d.name + ": " + n),
        diagnostics: (r.errors || []).map(message => ({code: "engine-failed", engine: "insights", document_id: d.id, message: d.name + ": insights: " + message}))};
    },
    // A dismissed hint is kept with the insights (project.insights), not as a waiver.
    waive(project, v, {note, date}) {
      const I = G.WaffleInsights;
      if (!I) throw Error("Design insights are not loaded.");
      return I.dismiss(project, v.raw, {note, date: date.slice(0, 10)});
    }});
  return Object.freeze({fromInsight});
})();
