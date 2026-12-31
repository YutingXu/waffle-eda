"use strict";
// WaffleDRCFindings: the design rule check as a findings engine (kernel/findings/findings.js): the checks it
// reports, and a DRC violation as a finding. Its keys are saved with waivers, so every host makes them here.
//   fromDRC(violation, document or id) → finding    tally(violation) → severity, or null when it can merge
if (!globalThis.WaffleFindings && typeof require === "function") require("../../kernel/findings/findings.js");
globalThis.WaffleDRCFindings = (() => {
  const G = globalThis, F = G.WaffleFindings, checkOf = x => "layout." + x.type;
  // DRC rule types (rules.js TYPES); the net-wide ones are checked incrementally per net (via S.nets)
  // and by batch DRC, and listed in Problems rather than as online canvas markers (drc-view.js NET_WIDE).
  const NET_KEYED = new Set(["length", "matchedLengths", "delay", "matchedDelays", "relativeDelay", "unrouted", "viaCount", "fabricationTestpointUsage", "assemblyTestpointUsage"]);
  const NET_WIDE = new Set([...NET_KEYED, "modifiedPolygon", "componentClearance", "smtToPlane"]);
  const DRC_TYPES = ("clearance sameNetClearance zClearance creepage short currentCapacity unrouted modifiedPolygon componentHeight width routingTopology routingPriority routingLayers routingCorners viaStyle " +
    "fanoutControl diffPairsRouting solderMask pasteMask solderMaskSliver supplyNets fabricationTestpoint fabricationTestpointUsage assemblyTestpoint assemblyTestpointUsage polygonConnect annularRing holeSize holeToHole viaCount layerPairs hdiVias boardOutlineClearance " +
    "silkToMask silkToSilk smtToCorner smtToPlane smtNeckDown acuteAngle viasUnderSmd length matchedLengths returnPathVia delay matchedDelays relativeDelay parallelSegment returnPath viaStub dfaSpacing " +
    "componentClearance flexLayers flexVias bendKeepout bendCrossing bendRadius flexCopper stiffener flexRouting flexBuild").split(" ");
  // Several of these can be about one object: a ring per pad, a via per pad, a corner per place.
  // (Ring producers use (land - drill)/2 in mm. Equal lands give equal values without rounding. Stacked lands with
  // different measured rings, and separate footprint drills, keep their own rows.)
  const SPOTS = {annularRing: v => (v.subject?.padIndex ?? "") + "\u0001" + (v.subject?.ring ?? ""), viasUnderSmd: v => v.subject?.pad ?? "", acuteAngle: F.placeOf};
  // One text can break these at several of its strokes, which are separate findings; a hint about the text says no more.
  const legend = {spot: v => v.subject?.legendPrimitive ?? "", hides: "object"}, LEGEND = {silkToMask: legend, boardOutlineClearance: legend};
  const CHECKS = [
    ...DRC_TYPES.map(type => ({id: "layout." + type, ...(NET_WIDE.has(type) && {netWide: true}), ...(SPOTS[type] ? {spot: SPOTS[type]} : LEGEND[type])})),
    ...["netAntennae", "courtyard", "obsoletePart", "componentArea"].map(id => ({id: "layout." + id})),
    // The Clearance findings of the poured copper check (drc-pours.js), which runs after a refill, in idle slices, and
    // before outputs. Its shorts, keep-out and board edge findings are under their own types above.
    {id: "layout.pourClearance", title: "Pour Clearance"}];

  // DRC {type, ruleId, ruleName, id, otherId, actual, required, limit, at, otherAt, title, warning?, waived?}.
  // The flex rules (rigid-flex.js, flex-drc.js) add {check, place, also, measured, was}: the question asked, which of the answers
  // on these objects this is, the ids of further objects it depends on, the value behind a finding told in words, and
  // the spot earlier versions marked.
  const ANNULAR_RING = "layout.annularRing";
  // A DRC finding's Problems row. A board holds one for every finding, and most are only counted (check,
  // severity, document: plain fields), so its derived fields (key, objects, points, text, subject, measure, the
  // other keys) are read from the finding when first asked, through accessors the rows share, and are the row's
  // own fields from then on, in their place among the others (a sort or a filter reads a row's fields many
  // times; the rows never read hold their finding alone). A row has the fields WaffleFindings.make() gives, in the same
  // order, with the same values; one written to becomes a plain field too.
  const NET_TITLE = /^Net (.+?)(?: between | against | relative to | \(\d+ vias?\)| missing | has |$)/;
  // Net-wide checks (length, delay, unrouted) report on a representative track: their identity is the net.
  const drcNet = x => x.net || (NET_KEYED.has(x.type) ? NET_TITLE.exec(x.title || "")?.[1] : null);
  const drcSubject = (x, net = drcNet(x)) => net ? {...x.subject, net} : x.subject;
  const drcPoints = x => { const q0 = F.point(x.at), q1 = F.point(x.otherAt); return [q0, q1]; };
  function drcKeys(x) {
    const check = checkOf(x), idStr = F.pairIds(x.id, x.otherId), net = drcNet(x), subject = drcSubject(x, net), pad = check === ANNULAR_RING ? subject?.padKey : null;
    // A short is one pair of nets in contact (or the nets an object of no net joins): its nets are part of
    // its identity, since one object pair can short several pairs (a part's pads under one copper area).
    const shortNets = x.type === "short" && Array.isArray(subject?.nets) ? subject.nets : null;
    const primitive = subject?.legendPrimitive, clearance = subject?.clearanceKey, [q0, q1] = drcPoints(x);
    const flex = x.check ? ["flex", x.check, x.place || "", ...(x.also || [])].join(":") : null;
    const acuteLoc = x.type === "acuteAngle" ? q0 : null;
    const vipLoc = x.type === "viasUnderSmd" ? (x.otherAt ? q1 : q0) : null;
    const sig = pad ?? flex ?? (primitive ? "legend:" + primitive : clearance ? "3d:" + clearance : shortNets ? "nets:" + shortNets.join(",") :
      x.xSignal ? "xsignal:" + x.xSignal : acuteLoc ? "acute:" + acuteLoc[0] + "," + acuteLoc[1] :
      x.type === "viasUnderSmd" ? "vip:" + (x.id || "") + "|" + (subject?.pad ?? "") + "|" + (vipLoc ? vipLoc[0] + "," + vipLoc[1] : "") : x.within ? "in:" + x.within : "");
    // (within: which pads or shapes of its footprints it is about, Waffle.about.)
    const rule = x.ruleName || "";
    const key = NET_KEYED.has(x.type) && net ? F.keyRaw(check, rule, "", "net:" + net) : F.keyRaw(check, rule, idStr, x.copper ? sig + "|" + x.copper : sig);
    // Copper without a polygon has no id: what names it (x.copper, drc-pours.js) is in the key, and was not before (when
    // two regions, x.regions, had no finding). Before that no key said which pads it was about.
    // Legacy component-wide waivers retain their original scope. New waivers use the pad key.
    // A waiver of an island's one short (before shorts were reported per pair of nets) still waives each
    // short of that island: the key that short had, from the ids of its island's least contact.
    const keys = pad ? F.padKeys(check, rule, idStr, subject) : shortNets ? [subject.island ? F.keyOf(check, rule, subject.island) : F.keyRaw(check, rule, idStr)] :
      x.copper && !x.regions ? [...new Set([sig, ""])].map(was => F.keyRaw(check, rule, idStr, was)) : x.within ? [F.keyRaw(check, rule, idStr)] : null;
    // Earlier versions kept no check or place of a flex finding, so several on one object shared this key.
    const shared = flex ? F.keyRaw(check, rule, idStr) : null;
    return {key, keys, shared};
  }
  const titled = x => (x.ruleName || x.typeTitle || F.title(checkOf(x))) + ": ";
  const DRC_FIELDS = {
    key: v => drcKeys(v.raw).key,
    objects: v => { const x = v.raw, d = v.doc, out = [];
      if (x.id) out.push({doc: d, id: x.id, role: "a"});
      if (x.otherId && x.otherId !== x.id) out.push({doc: d, id: x.otherId, role: "b"});
      for (const id of x.also || []) if (id && !out.some(o => o.id === id)) out.push({doc: d, id, role: "b"});
      return out; },
    at: v => { const [q0, q1] = drcPoints(v.raw), d = v.doc, out = [];
      if (q0) out.push({doc: d, point: q0});
      if (q1 && (!q0 || q0[0] !== q1[0] || q0[1] !== q1[1])) out.push({doc: d, point: q1});
      return out; },
    text: v => titled(v.raw) + (v.raw.title || ""),
    subject: v => drcSubject(v.raw),
    measure: v => { const x = v.raw.measured ?? v.raw; return x.delay ? {actual: x.delay.actual, required: x.delay.required, limit: x.delay.limit, unit: "ps"} :
      {actual: x.actual, required: x.required ?? null, limit: x.limit || "min", unit: x.unit || "mm"}; },
    keys: v => drcKeys(v.raw).keys,
    shared: v => { const x = v.raw; return {key: drcKeys(x).shared, title: x.title, at: F.point(x.was ?? x.at)}; }
  };
  const DRC_ACCESSORS = Object.fromEntries(Object.entries(DRC_FIELDS).map(([k, read]) => {
    const shown = k !== "keys" && k !== "shared";
    const own = (row, value) => (Object.defineProperty(row, k, {value, writable: true, enumerable: shown, configurable: true}), value);
    return [k, {enumerable: shown, configurable: true, get() { return own(this, read(this)); }, set(value) { own(this, value); }}];
  }));
  const present = val => val != null && val !== "";
  const drcSeverity = x => x.type === "unrouted" || x.warning ? "warning" : "error";
  function fromDRC(x, doc) {
    if (!x || !x.type) return null;
    const d = typeof doc === "string" ? doc : doc?.id ?? null, check = checkOf(x), A = DRC_ACCESSORS;
    // (as WaffleFindings.make(): key, check, source, severity, domain, doc, objects, at, text, then the optional fields present)
    const v = {};
    Object.defineProperty(v, "key", A.key);
    v.check = check; v.source = "drc"; v.severity = drcSeverity(x); v.domain = "layout"; v.doc = d;
    Object.defineProperties(v, {objects: A.objects, at: A.at, text: A.text});
    if (present(x.ruleId)) v.ruleId = x.ruleId;
    if (present(x.ruleName)) v.ruleName = x.ruleName;
    if (present(x.ruleSet)) v.ruleSet = x.ruleSet;
    if (present(drcNet(x) ? true : x.subject)) Object.defineProperty(v, "subject", A.subject);
    if (x.delay || x.measured || x.actual != null) Object.defineProperty(v, "measure", A.measure);
    if (present(x.detail)) v.detail = x.detail;
    if (x.waived) v.waiver = {id: x.waived.id, state: "holds"};
    // Other keys the same finding had (a waiver made under one of them still finds it).
    if (check === ANNULAR_RING ? !!drcSubject(x)?.padKey : x.type === "short" && Array.isArray(drcSubject(x)?.nets) || x.within || x.copper && !x.regions) Object.defineProperty(v, "keys", A.keys);
    if (x.check) Object.defineProperty(v, "shared", A.shared);
    if (x.said?.title) Object.defineProperty(v, "said", {value: [titled(x), x.said.title], enumerable: false});
    Object.defineProperty(v, "raw", {value: x, enumerable: false});
    return v;
  }
  // The severity of a finding that merges with no other engine's, so a report counts it without its row; null for
  // the others. An adapter that has it as its tally (WaffleChecks.publish) also names the one document of its findings (doc).
  const tally = x => x?.type && !F.mergesOf(checkOf(x)) ? drcSeverity(x) : null;

  F.provide({id: "drc", label: "DRC", order: 10, reads: ["pcb"], checks: CHECKS, finding: fromDRC,
    title: rest => G.WaffleRules?.types?.[rest]?.title || G.WaffleRules?.BUILTIN_CHECKS.find(c => c.type === rest)?.title || G.WaffleDRCFixes?.EXTRA?.[rest]?.title,
    // env.drcOf(board, options): the host's batch check of a board.
    run({env, request}, d) {
      if (!G.WaffleRules || !F.mayTake(request.checks, "layout.")) return null;
      const result = env.drcOf(d, request.checks?.length ? {checkMode: "all"} : undefined), taken = type => F.takes(request.checks, "layout." + type);
      return {raw: result.violations, notes: G.WaffleRules.flexAsked(taken) ? result.flexNotes.map(n => d.name + ": " + n) : [], diagnostics: request.fab ? [] :
        [...(result.complete === false && result.diagnostics || []), ...(result.unassessed || []).map(({text, said, ...x}) => ({...x, code: "unassessed", message: text, _said: said?.text}))]
          .filter(x => taken(x.type) || x.type === "clearance" && taken("pourClearance")).map(({_said, ...x}) => {
            const row = {...x, document_id: d.id};
            if (_said) Object.defineProperty(row, "said", {value: {message: _said}, enumerable: false});
            return row;
          })};
    }});
  return Object.freeze({fromDRC, tally});
})();
