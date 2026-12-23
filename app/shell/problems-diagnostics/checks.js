"use strict";
// WaffleChecks: one check registry, one violation shape, one live store and one scheduler for every
// design check in both editors (docs/design/unified-rules-and-checks.md §2). Lazy (app/lazy.js): the
// online DRC view and Design Insights load it as a dependency; nothing here is eager.
//
// Registry (§2.1). Every check has a stable, namespaced id that is never renamed:
//   layout.<rule type>       a DRC rule type (rules.js TYPES), plus layout.netAntennae, layout.courtyard (off by default)
//   layout.fab.<id>          a DFM check against the board's fab limits (dfm.js; origin fab)
//   schematic.<id>           an ERC check (erc.js CHECKS), schematic.pinMatrix the connection matrix
//   layout.hint.<id>         a Design Insight on a board (insights-pcb.js), always the hint tier
//   schematic.hint.<id>      a Design Insight on a sheet (insights-sch.js)
// Entries are metadata only ({id, source, ruleTypes, domains, tiers, module, incremental, cost});
// the check code stays in its module and loads on the first run that needs it.
//
// One violation (§2.2), made by the adapters from each engine's own shape (the original is kept as
// the non-enumerable `raw`, so markers, the inspector, fixes and the old MCP tools read what they
// always read):
//   {key, check, source, ruleId?, ruleName?, ruleSet?, origin?, severity: fatal|error|warning|hint,
//    domain: schematic|layout, doc, objects: [{doc, id, role?}], at: [{doc, point}], subject?,
//    measure?: {actual, required, limit: min|max, unit}, text, hint?, waiver?: {id, state}}
//   key = check + ":" + hash(rule name | sorted object ids | meaning signature). The signature never
//   holds positions, so a waiver or a dismissal keyed by it survives a move (§2.5).
//
// Store: engines publish what they found per document (or "project") and source; the Problems view,
// F8, the status bar and MCP `check` read one list. Conversion to the shape above is lazy and cached
// per published list, so an online DRC pass costs nothing extra here.
//   publish(scope, source, raw, adapt, meta, change?)   violations(filter) summary(filter) on(fn) clear(scope?)
//
// Scheduler (§2.3): one for every live check, replacing the online-DRC and Design Insights runners.
// An edit commit (the editor's "change"), a document or pane change, visibility and Efficiency mode
// re-plan it; nothing runs while the documents are unchanged (each client reads the undo journal
// from its own cursor, WaffleUndoStore.changed(doc, since)). Work runs in the edit pipeline's phases
// (host.stageEdit): layout rules first, right after the edit's first frame (first markers within
// about 30 ms), then hints and live ERC at idle. Each client's task is an iterator: every next() is a
// checkpoint where a slice ends (8 ms in idle time, 6 ms when forced) and where a newer edit abandons
// it (the finished parts stay with the client).
//   scheduler.attach(host)   scheduler.client({id, key(doc), phase(doc), delay(), enabled(), docs(),
//     due(doc), start(doc, slice) -> iterator, unrecorded: "idle"|"sync", heavy?, owes?(doc), manual?})
//     heavy: in Efficiency mode a pass with o.heavy follows 8 s after a plan, when due(doc, {heavy})
//     (owes(doc): heavy work an Efficiency-mode pass skipped); with nothing owed no timer stays armed.
//     manual: only queue(id, doc) runs it (an edit neither re-plans nor abandons it); a task that
//     yields scheduler.WAIT ends its slice early (polygon-pour.js: a pour solve without a worker).
//     An iterator that yields a promise resumes when its background result is ready.
//     dispatch(phase): start in a microtask after the edit, ahead of its frame (a request to a worker);
//     yields(doc): not this time, the task keeps its place in the edit pipeline's phase.
//   scheduler.plan(id?, o)   scheduler.cancel(id?)   scheduler.stats()
//
// Live ERC (§2.3 step 5): the schematic checks re-run after the edit frame through
// the design worker (headless hosts slice WaffleERC.steps). Each sheet's connectivity graph is
// cached by its journal version. Until
// Compile reports a finding it shows at the hint tier (quiet violet, no red while wiring); a finding
// the last Compile reported keeps its configured severity. Preferences › Design checks › Live
// schematic severities ("checks.liveSeverity": hint | real) shows real severities at once.
globalThis.WaffleChecks = (() => {
  const G = globalThis, now = () => G.performance?.now?.() ?? Date.now();
  const WaffleI18n = G.WaffleI18n || {define: m => (k, a) => m[k].replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s)};
  // ")" is ")" after a placeholder (scripts/i18n-extract.py ends a define() table at the first "})").
  const t = WaffleI18n.define({
    "checks.status.one": "1 problem",
    "checks.status.many": "{count} problems",
    "checks.status.open": "{summary}. Open Problems.",
    "checks.pref.title": "Design checks",
    "checks.pref.live": "Live checking",
    "checks.pref.live_severity": "Live schematic severities",
    "checks.pref.live_hint": "Hints until compile",
    "checks.pref.live_real": "Real severities while editing",
    "checks.pref.live_help": "Show hints until compile confirms a finding.",
    "checks.pref.live_erc": "Check the schematic while editing",
    "checks.pref.layout": "Layout checks",
    "checks.pref.courtyard": "Report footprints without a courtyard",
    "checks.pref.courtyard_help": "Off by default: Altium does not check this, and many imported footprints have no courtyard."
  });
  const pref = (k, d) => { try { const v = G.WafflePref?.get?.(k, d); return v ?? d; } catch { return d; } };
  const efficient = () => { try { return !!G.WafflePower?.efficient?.(); } catch { return false; } };

  // ---------------------------------------------------------------- registry
  const REG = new Map(), DOMAINS = ["schematic", "layout"], TIERS = ["fatal", "error", "warning", "hint"];
  const ID = /^(?:schematic|layout|cross)\.[A-Za-z][\w.-]{0,60}$/;
  function register(spec) {
    if (!spec || !ID.test(spec.id || "")) throw Error("A check needs a namespaced id (schematic.*, layout.* or cross.*).");
    const e = Object.freeze({ruleTypes: [], domains: [spec.id.split(".")[0]], tiers: ["error", "warning"], incremental: "doc", cost: "cheap", ...spec,
      ruleTypes: Object.freeze([...(spec.ruleTypes || [])]), tiers: Object.freeze([...(spec.tiers || ["error", "warning"])])});
    REG.set(e.id, e);
    return e;
  }
  // DRC rule types (rules.js TYPES); the net-wide ones are checked incrementally per net (via S.nets)
  // and by batch DRC, and listed in Problems rather than as online canvas markers (drc-view.js NET_WIDE).
  const NET_KEYED = new Set(["length", "matchedLengths", "delay", "matchedDelays", "relativeDelay", "unrouted", "viaCount", "fabricationTestpointUsage", "assemblyTestpointUsage"]);
  const NET_WIDE = new Set([...NET_KEYED, "modifiedPolygon", "componentClearance", "smtToPlane"]);
  const DRC_TYPES = ("clearance sameNetClearance zClearance creepage short currentCapacity unrouted modifiedPolygon componentHeight width routingTopology routingPriority routingLayers routingCorners viaStyle " +
    "fanoutControl diffPairsRouting solderMask pasteMask solderMaskSliver supplyNets fabricationTestpoint fabricationTestpointUsage assemblyTestpoint assemblyTestpointUsage polygonConnect annularRing holeSize holeToHole viaCount layerPairs hdiVias boardOutlineClearance " +
    "silkToMask silkToSilk smtToCorner smtToPlane smtNeckDown acuteAngle viasUnderSmd length matchedLengths returnPathVia delay matchedDelays relativeDelay parallelSegment returnPath viaStub dfaSpacing " +
    "componentClearance flexLayers flexVias bendKeepout bendCrossing bendRadius flexCopper stiffener flexRouting flexBuild").split(" ");
  for (const type of DRC_TYPES) {
    register({id: "layout." + type, source: "drc", ruleTypes: [type], domains: ["layout"], tiers: ["error", "warning"], module: "WaffleRules", incremental: NET_WIDE.has(type) ? "net" : "area", cost: "cheap"});
  }
  register({id: "layout.netAntennae", source: "drc", domains: ["layout"], tiers: ["warning"], module: "WaffleDRCFixes", incremental: "area"});
  register({id: "layout.courtyard", source: "drc", domains: ["layout"], tiers: ["warning"], module: "WaffleDRCFixes", incremental: "area"});
  register({id: "layout.obsoletePart", source: "drc", domains: ["layout"], tiers: ["warning"], module: "WaffleDRCFixes", incremental: "area"});
  // Poured copper against the Clearance rules (drc-pours.js): after a refill, in idle slices, and before outputs.
  register({id: "layout.pourClearance", title: "Pour Clearance", source: "drc", ruleTypes: ["clearance"], domains: ["layout"], tiers: ["error"], module: "WaffleDRCPours", incremental: "pour", cost: "heavy"});
  const DFM_IDS = "acid sliver maskSliver maskWeb maskTrace ring silkPad drillCopper drillEdge holeToHole minHole slot thermal panel text".split(" ");
  for (const id of DFM_IDS) register({id: "layout.fab." + id, source: "dfm", domains: ["layout"], tiers: ["error", "warning"], module: "WaffleDFM", incremental: "doc", cost: "heavy", origin: "fab"});
  const ERC_IDS = ("duplicateDesignators unannotated missingFootprint obsoletePart floatingInputs unconnectedPins singlePinNets multipleNames netTies duplicateNets floatingLabels " +
    "floatingPower danglingWires noDriver duplicateGate missingPowerGate unplacedGate mismatchedPartParams duplicatePinNumbers offGrid boardMismatch missingSheet hierarchyLoop " +
    "unmatchedEntries unconnectedSheetEntry busWidth busSlice pinMatrix hierarchy calculationAssertion").split(" ");
  // Rule types (project-rules.js): erc<Check> per check, ercPinMatrix for the matrix; "hierarchy" has none.
  const ercRuleType = id => id === "pinMatrix" ? "ercPinMatrix" : id === "hierarchy" ? null : "erc" + id.charAt(0).toUpperCase() + id.slice(1);
  for (const id of ERC_IDS) register({id: "schematic." + id, source: "erc", ruleTypes: ercRuleType(id) ? [ercRuleType(id)] : [], domains: id === "boardMismatch" ? ["schematic", "layout"] : ["schematic"], tiers: ["fatal", "error", "warning", "hint"], module: "WaffleERC", incremental: "project"});
  const HINTS = {layout: "neck:pour:heavy returnPlane:net:heavy acuteAngle:area stub:net widthCurrent:net thermalCurrent:net viaInPad:area decap:net diffPair:net:heavy crosstalk:net:heavy silk:area ringMin:area edgeCopper:area",
    schematic: "netTypo:doc decoupling:doc i2cPullup:doc wireNearPin:doc singlePin:doc floatingInput:doc"};
  for (const [domain, list] of Object.entries(HINTS)) for (const s of list.split(" ")) {
    const [id, inc, heavy] = s.split(":");
    register({id: domain + ".hint." + id, source: "insights", domains: [domain], tiers: ["hint"], module: "WaffleInsights", incremental: inc, cost: heavy ? "heavy" : "cheap"});
  }
  // Insight checks other modules register (placeholder-parts.js ...) join the registry when first seen.
  function syncInsights() {
    for (const c of G.WaffleInsights?.checks?.() || []) {
      const id = (c.kind === "pcb" ? "layout" : "schematic") + ".hint." + c.id;
      if (!REG.has(id) && ID.test(id)) register({id, source: "insights", domains: [c.kind === "pcb" ? "layout" : "schematic"], tiers: ["hint"], module: "WaffleInsights", incremental: c.scope || "doc", cost: c.heavy ? "heavy" : "cheap"});
    }
  }
  const lookup = id => REG.get(id) || (/\.hint\./.test(id) ? (syncInsights(), REG.get(id)) : undefined) || null;
  const ERC_CHECK = m => m === "matrix" ? "pinMatrix" : m;
  const checkId = {drc: v => "layout." + v.type, erc: m => "schematic." + ERC_CHECK(m.check), dfm: i => "layout.fab." + i.check,
    insights: x => (x.kind === "pcb" ? "layout" : "schematic") + ".hint." + x.check};
  // Display title of a check: the engine's own when it is loaded.
  function title(id) {
    const e = lookup(id), rest = id.slice(id.indexOf(".") + 1);
    if (!e) return id;
    if (e.title) return e.title;
    try {
      if (e.source === "drc") return G.WaffleRules?.types?.[e.ruleTypes[0]]?.title || G.WaffleDRCFixes?.EXTRA?.[rest]?.title || rest;
      if (e.source === "erc") return G.WaffleERC?.CHECKS?.find(c => c.id === rest)?.name ||
        live.result?.titles?.[rest] || (rest === "pinMatrix" ? "Connection matrix" : rest);
      if (e.source === "dfm") return G.WaffleDFM?.CHECKS?.find(c => "fab." + c.id === rest)?.title || rest;
      if (e.source === "insights") return G.WaffleInsights?.check?.(rest.slice(5))?.title || rest.slice(5);
    } catch { /* fall back */ }
    return rest;
  }

  // ---------------------------------------------------------------- violations
  // Short, stable hash (two FNV-like lanes, as drc-waivers.js and insights.js).
  function hash(s) {
    let h1 = 2166136261, h2 = 5381;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2, 33) ^ c; }
    return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
  }
  const keyRaw = (check, rule, idStr, sig = "") => check + ":" + hash(String(rule ?? "") + "|" + idStr + "|" + String(sig ?? ""));
  const pairIds = (a, b) => {
    const sa = typeof a === "string" ? a : "", sb = typeof b === "string" ? b : "";
    return !sa ? sb : !sb || sa === sb ? sa : sa < sb ? sa + "," + sb : sb + "," + sa;
  };
  const idsJoin = list => {
    if (!list || !list.length) return "";
    if (list.length === 1) return typeof list[0] === "string" ? list[0] : "";
    if (list.length === 2) return pairIds(list[0], list[1]);
    return [...new Set(list.filter(x => typeof x === "string" && x))].sort().join(",");
  };
  // The identity of a violation: check, rule name, the objects and a meaning signature (no positions).
  const keyOf = (check, rule, ids, sig = "") => keyRaw(check, rule, idsJoin(ids), sig);
  const r3 = v => Math.round(v * 1000) / 1000 + 0;
  const pt = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? [r3(p[0]), r3(p[1])] : null;
  const OPT_FIELDS = ["ruleId", "ruleName", "ruleSet", "origin", "subject", "measure", "hint", "detail", "waiver"];
  function make(fields, raw) {
    const v = {key: fields.key, check: fields.check, source: fields.source, severity: fields.severity, domain: fields.domain, doc: fields.doc ?? null,
      objects: fields.objects || [], at: fields.at || [], text: String(fields.text ?? "")};
    for (let i = 0; i < OPT_FIELDS.length; i++) { const k = OPT_FIELDS[i], val = fields[k]; if (val != null && val !== "") v[k] = val; }
    // Other keys the same finding had (a waiver made under one of them still finds it).
    if (fields.keys?.length) Object.defineProperty(v, "keys", {value: fields.keys, enumerable: false});
    Object.defineProperty(v, "raw", {value: raw, enumerable: false});
    return v;
  }
  // DRC {type, ruleId, ruleName, id, otherId, actual, required, limit, at, otherAt, title, warning?, waived?}.
  const ANNULAR_RING = "layout.annularRing";
  function padAliases(check, rule, idStr, subject) {
    return subject.padFallback ? [keyRaw(check, rule, idStr, subject.padFallback), keyRaw(check, rule, idStr)] : [keyRaw(check, rule, idStr)];
  }
  // A DRC finding's Problems row. A board holds one for every finding, and most are only counted (check,
  // severity, document: plain fields), so its derived fields (key, objects, points, text, subject, measure, the
  // other keys) are read from the finding when first asked, through accessors the rows share, and are the row's
  // own fields from then on, in their place among the others (a sort or a filter reads a row's fields many
  // times; the rows never read hold their finding alone). A row has the fields make() gives, in the same
  // order, with the same values; one written to becomes a plain field too.
  const NET_TITLE = /^Net (.+?)(?: between | against | relative to | \(\d+ vias\)| missing | has |$)/;
  // Net-wide checks (length, delay, unrouted) report on a representative track: their identity is the net.
  const drcNet = x => x.net || (NET_KEYED.has(x.type) ? NET_TITLE.exec(x.title || "")?.[1] : null);
  const drcSubject = (x, net = drcNet(x)) => net ? {...x.subject, net} : x.subject;
  const drcPoints = x => { const q0 = pt(x.at), q1 = pt(x.otherAt); return [q0, q1]; };
  function drcKeys(x) {
    const check = checkId.drc(x), idStr = pairIds(x.id, x.otherId), net = drcNet(x), subject = drcSubject(x, net), pad = check === ANNULAR_RING ? subject?.padKey : null;
    // A short is one pair of nets in contact (or the nets an object of no net joins): its nets are part of
    // its identity, since one object pair can short several pairs (a part's pads under one copper area).
    const shortNets = x.type === "short" && Array.isArray(subject?.nets) ? subject.nets : null;
    const primitive = subject?.legendPrimitive, clearance = subject?.clearanceKey, [q0, q1] = drcPoints(x);
    const acuteLoc = x.type === "acuteAngle" ? q0 : null;
    const vipLoc = x.type === "viasUnderSmd" ? (x.otherAt ? q1 : q0) : null;
    const sig = pad ?? (primitive ? "legend:" + primitive : clearance ? "3d:" + clearance : shortNets ? "nets:" + shortNets.join(",") :
      x.xSignal ? "xsignal:" + x.xSignal : acuteLoc ? "acute:" + acuteLoc[0] + "," + acuteLoc[1] :
      x.type === "viasUnderSmd" ? "vip:" + (x.id || "") + "|" + (subject?.pad ?? "") + "|" + (vipLoc ? vipLoc[0] + "," + vipLoc[1] : "") : "");
    const rule = x.ruleName || "";
    const key = NET_KEYED.has(x.type) && net ? keyRaw(check, rule, "", "net:" + net) : keyRaw(check, rule, idStr, sig);
    // Legacy component-wide ring waivers retain their original scope. New waivers use the pad key.
    // A waiver of an island's one short (before shorts were reported per pair of nets) still waives each
    // short of that island: the key that short had, from the ids of its island's least contact.
    const keys = pad ? padAliases(check, rule, idStr, subject) : shortNets ? [subject.island ? keyOf(check, rule, subject.island) : keyRaw(check, rule, idStr)] : null;
    return {key, keys};
  }
  const DRC_FIELDS = {
    key: v => drcKeys(v.raw).key,
    objects: v => { const x = v.raw, d = v.doc, out = [];
      if (x.id) out.push({doc: d, id: x.id, role: "a"});
      if (x.otherId && x.otherId !== x.id) out.push({doc: d, id: x.otherId, role: "b"});
      return out; },
    at: v => { const [q0, q1] = drcPoints(v.raw), d = v.doc, out = [];
      if (q0) out.push({doc: d, point: q0});
      if (q1 && (!q0 || q0[0] !== q1[0] || q0[1] !== q1[1])) out.push({doc: d, point: q1});
      return out; },
    text: v => { const x = v.raw; return (x.ruleName || x.typeTitle || title(checkId.drc(x))) + ": " + (x.title || ""); },
    subject: v => drcSubject(v.raw),
    measure: v => { const x = v.raw; return x.delay ? {actual: x.delay.actual, required: x.delay.required, limit: x.delay.limit, unit: "ps"} :
      {actual: x.actual, required: x.required ?? null, limit: x.limit || "min", unit: x.unit || "mm"}; },
    keys: v => drcKeys(v.raw).keys
  };
  const DRC_ACCESSORS = Object.fromEntries(Object.entries(DRC_FIELDS).map(([k, read]) => {
    const own = (row, value) => (Object.defineProperty(row, k, {value, writable: true, enumerable: k !== "keys", configurable: true}), value);
    return [k, {enumerable: k !== "keys", configurable: true, get() { return own(this, read(this)); }, set(value) { own(this, value); }}];
  }));
  const present = val => val != null && val !== "";
  const drcSeverity = x => x.type === "unrouted" || x.warning ? "warning" : "error";
  function fromDRC(x, doc) {
    if (!x || !x.type) return null;
    const d = typeof doc === "string" ? doc : doc?.id ?? null, check = checkId.drc(x), A = DRC_ACCESSORS;
    // (as make(): key, check, source, severity, domain, doc, objects, at, text, then the optional fields present)
    const v = {};
    Object.defineProperty(v, "key", A.key);
    v.check = check; v.source = "drc"; v.severity = drcSeverity(x); v.domain = "layout"; v.doc = d;
    Object.defineProperties(v, {objects: A.objects, at: A.at, text: A.text});
    if (present(x.ruleId)) v.ruleId = x.ruleId;
    if (present(x.ruleName)) v.ruleName = x.ruleName;
    if (present(x.ruleSet)) v.ruleSet = x.ruleSet;
    if (present(drcNet(x) ? true : x.subject)) Object.defineProperty(v, "subject", A.subject);
    if (x.delay || x.actual != null) Object.defineProperty(v, "measure", A.measure);
    if (present(x.detail)) v.detail = x.detail;
    if (x.waived) v.waiver = {id: x.waived.id, state: "holds"};
    // Other keys the same finding had (a waiver made under one of them still finds it).
    if (check === ANNULAR_RING ? !!drcSubject(x)?.padKey : x.type === "short" && Array.isArray(drcSubject(x)?.nets)) Object.defineProperty(v, "keys", A.keys);
    Object.defineProperty(v, "raw", {value: x, enumerable: false});
    return v;
  }
  // The severity of a finding that merges with no other engine's (MERGES), so a report counts it without its row; null
  // for the others. An adapter that has it as its tally (publish) also names the one document of its findings (doc).
  const drcTally = x => x?.type && !MERGES[checkId.drc(x)] ? drcSeverity(x) : null;
  // ERC Messages rows {class, check, text, documentId, objectId, point}; Info rows (summary, notices) are not violations.
  const ERC_SEV = {Fatal: "fatal", Error: "error", Warning: "warning"};
  // The identity of an ERC finding: its object and what erc.js says it is about (pin number, wire end,
  // gate, the net names a user gave); the text (designators, auto net names) only when there is no sig.
  const ercKey = (m, check = checkId.erc(m)) => keyRaw(check, m.ruleId || "", typeof m.objectId === "string" ? m.objectId : "", m.sig ?? m.text);
  function fromERC(m, o = {}) {
    if (!m || !ERC_SEV[m.class] || !m.check) return null;
    const check = checkId.erc(m), d = m.documentId ?? null, q = pt(m.point), key = ercKey(m, check);
    const real = m.severity || ERC_SEV[m.class], severity = o.live && !(o.compiled?.has?.(key)) && !o.real ? "hint" : real;
    return make({key, check, source: "erc", severity, domain: "schematic", doc: d,
      objects: m.objectId ? [{doc: d, id: m.objectId}] : [], at: q ? [{doc: d, point: q}] : [], text: m.text,
      ruleId: m.ruleId, ruleName: m.ruleName, origin: m.origin, detail: m.detail,
      ...(severity !== real ? {hint: real} : {})}, m);
  }
  // Design Insights {check, kind, severity: tip|advice, message, objects, at, doc, sig, key, net?}.
  function fromInsight(x) {
    if (!x || !x.check) return null;
    const check = checkId.insights(x), d = x.doc ?? null, q = pt(x.at), h = String(x.key || "").slice(String(x.key || "").indexOf(":") + 1) || hash((x.objects || []).join(",") + "|" + (x.sig ?? ""));
    return make({key: check + ":" + h, check, source: "insights", severity: "hint", hint: x.severity, domain: x.kind === "pcb" ? "layout" : "schematic", doc: d,
      objects: (x.objects || []).map(id => ({doc: d, id})), at: q ? [{doc: d, point: q}] : [], text: x.message, subject: x.net ? {...x.subject, net: x.net} : x.subject}, x);
  }
  // DFM issues {check, level, title, text, fix, id, otherId?, at}.
  function fromDFM(i, doc, preset) {
    if (!i || !i.check) return null;
    const d = typeof doc === "string" ? doc : doc?.id ?? null, check = checkId.dfm(i), q = pt(i.at), idStr = pairIds(i.id, i.otherId);
    const idA = typeof i.id === "string" ? i.id : "", idB = typeof i.otherId === "string" ? i.otherId : "";
    const objects = !idA ? (idB ? [{doc: d, id: idB}] : []) : !idB || idA === idB ? [{doc: d, id: idA}] : idA < idB ? [{doc: d, id: idA}, {doc: d, id: idB}] : [{doc: d, id: idB}, {doc: d, id: idA}];
    const subject = i.subject, pad = i.check === "ring" ? subject?.padKey : null;
    const keys = pad ? padAliases(check, "", idStr, subject) : null;
    return make({key: keyRaw(check, "", idStr, pad), keys, check, source: "dfm", origin: {kind: "fab", preset: preset || null}, severity: i.level === "error" ? "error" : "warning",
      domain: "layout", doc: d, objects, at: q ? [{doc: d, point: q}] : [], subject, text: i.title + ": " + i.text,
      measure: i.actual != null && i.required != null ? {actual: i.actual, required: i.required, limit: i.limit || "min", unit: i.unit || "mm"} : null}, i);
  }
  const adapters = Object.freeze({drc: fromDRC, erc: fromERC, insights: fromInsight, dfm: fromDFM});

  // ---------------------------------------------------------------- one check per physical question (§0.2)
  // The same question answered by DRC, DFM and an insight is one check: per object the strictest
  // finding is kept (error over warning over hint; between a rule and the fab's limit, the larger
  // requirement), its message says which limit applied, and a hint is dropped where a rule or the fab
  // already reports the object. The merged checks' old ids stay valid as aliases (filters, MCP).
  const MERGES = {
    [ANNULAR_RING]: ["layout.fab.ring", "layout.hint.ringMin"],
    "layout.holeToHole": ["layout.fab.holeToHole"],
    "layout.silkToMask": ["layout.fab.silkPad", "layout.hint.silk"],
    "layout.boardOutlineClearance": ["layout.hint.edgeCopper"],
    "layout.acuteAngle": ["layout.fab.acid", "layout.hint.acuteAngle"],
    "layout.viasUnderSmd": ["layout.hint.viaInPad"],
    "schematic.floatingInputs": ["schematic.hint.floatingInput"],
    "schematic.singlePinNets": ["schematic.hint.singlePin"]
  };
  const MERGED_INTO = new Map(Object.entries(MERGES).flatMap(([to, from]) => from.map(f => [f, to])));
  const mergedId = id => MERGED_INTO.get(id) || id;
  const TIER_RANK = {fatal: 0, error: 1, warning: 2, hint: 3};
  const ACUTE_ANGLE = "layout.acuteAngle", VIAS_UNDER_SMD = "layout.viasUnderSmd";
  const GROUP_SHADOW = new Set([ANNULAR_RING, ACUTE_ANGLE, VIAS_UNDER_SMD]);
  const EMPTY = Object.freeze([]);
  function mergeGroup(v, check) {
    const objs = v.objects, n = objs.length;
    let ids;
    if (n === 0) ids = v.key;
    else if (n === 1) ids = objs[0].id;
    else if (n === 2) { const a = objs[0].id, b = objs[1].id; ids = a <= b ? a + "," + b : b + "," + a; }
    else { const arr = new Array(n); for (let i = 0; i < n; i++) arr[i] = objs[i].id; ids = arr.sort().join(","); }
    const doc = v.doc ?? "", sub = v.subject;
    // Ring producers use (land - drill)/2 in mm. Equal lands give equal values without rounding.
    // Stacked lands with different measured rings, and separate footprint drills, keep their own rows.
    if (check === ANNULAR_RING) return check + "\u0001" + doc + "\u0001" + ids + "\u0001" + (sub?.padIndex ?? "") + "\u0001" + (sub?.ring ?? "");
    if (check === VIAS_UNDER_SMD) return check + "\u0001" + doc + "\u0001" + ids + "\u0001" + (sub?.pad ?? "");
    if (sub?.legendPrimitive) return check + "\u0001" + doc + "\u0001" + ids + "\u0001L:" + sub.legendPrimitive;
    if (sub?.clearanceKey) return check + "\u0001" + doc + "\u0001" + ids + "\u0001C:" + sub.clearanceKey;
    let at = "";
    if (v.domain === "schematic" || check === ACUTE_ANGLE) {
      const p = v.at[0]?.point;
      if (p) at = Math.round(p[0] * 100) + "," + Math.round(p[1] * 100);
    }
    return check + "\u0001" + doc + "\u0001" + ids + "\u0001" + at;
  }
  // violations → the merged list (others pass through unchanged, in order).
  // A publication keeps the violation objects its check did not replace, so each one's group is worked out once.
  const mergeGroups = new WeakMap();
  function groupKeyOf(v, check) {
    let k = mergeGroups.get(v);
    if (k === undefined) mergeGroups.set(v, k = mergeGroup(v, check));
    return k;
  }
  function merge(list) {
    const groups = new Map(), out = [];
    let hasMulti = false;
    for (let i = 0; i < list.length; i++) {
      const v = list[i], m = mergedId(v.check);
      if (!MERGES[m]) { out.push(v); continue; }
      const k = groupKeyOf(v, m), slot = groups.get(k);
      if (slot === undefined) {
        groups.set(k, out.length);
        out.push(v);
      } else {
        const cur = out[slot];
        if (Array.isArray(cur)) cur.push(v);
        else { out[slot] = [cur, v]; hasMulti = true; }
      }
    }
    if (!hasMulti) {
      for (let i = 0; i < out.length; i++) {
        const v = out[i];
        if (MERGED_INTO.has(v.check)) out[i] = mergedView(v, [v]);
      }
      return out;
    }
    const res = [];
    for (let i = 0; i < out.length; i++) {
      const x = out[i];
      if (!Array.isArray(x)) {
        res.push(MERGED_INTO.has(x.check) ? mergedView(x, [x]) : x);
      } else {
        const p = pick(x);
        if (Array.isArray(p)) { for (let j = 0; j < p.length; j++) res.push(p[j]); }
        else res.push(p);
      }
    }
    return res;
  }
  const cmpPick = (a, b) => TIER_RANK[a.severity] - TIER_RANK[b.severity] ||
    ((b.measure?.required ?? -Infinity) - (a.measure?.required ?? -Infinity)) * (a.measure?.limit === "max" ? -1 : 1);
  // Findings of different engines about the same objects merge; two of one engine (two acid traps on one
  // track) are separate findings and stay apart.
  function pick(g) {
    if (new Set(g.map(v => v.source)).size < g.length) return g.map(v => mergedView(v, [v]));
    let best = g[0];
    for (const v of g) if (cmpPick(v, best) < 0) best = v;
    return mergedView(best, g);
  }
  // The kept finding under the merged check id; which limit bound it, and the others it stands for. The same
  // object while its findings are the same ones (each report merges again; its readers keep their rows).
  const mergedViews = new WeakMap();
  function mergedView(v, g) {
    const m = mergedId(v.check), single = g.length === 1;
    const others = single ? EMPTY : g.filter(x => x !== v && x.severity !== "hint");
    if (m === v.check && !others.length) return v;
    const held = mergedViews.get(v);
    if (held && held.g.length === g.length && held.g.every((x, k) => x === g[k])) return held.out;
    const out = {...v};
    Object.defineProperty(out, "raw", {value: v.raw, enumerable: false});
    let keys;
    if (single) {
      keys = v.keys?.length ? v.keys.filter(k => k !== v.key) : [];
    } else {
      const ks = new Set();
      for (let i = 0; i < g.length; i++) {
        const x = g[i];
        if (x.key !== v.key) ks.add(x.key);
        if (x.keys) for (let j = 0; j < x.keys.length; j++) if (x.keys[j] !== v.key) ks.add(x.keys[j]);
      }
      keys = [...ks];
    }
    // The merged finding answers to every member's key, so a waiver holds whichever engine is stricter.
    Object.defineProperty(out, "keys", {value: keys, enumerable: false});
    Object.defineProperty(out, "member", {value: v, enumerable: false});
    Object.defineProperty(out, "members", {value: g, enumerable: false});
    out.check = m;
    if (v.check !== m) out.alias = v.check;
    if (others.length || v.source === "dfm") {
      const fab = v.origin?.kind === "fab", by = fab ? "the fab's limit" + (v.origin.preset ? " (" + v.origin.preset + ")" : "") : "rule " + (v.ruleName || title(v.check));
      out.text = v.text + (others.length ? " · stricter of the rule and the fab's limit: " + by + " applied" : "");
      out.bound = fab ? "fab" : "rule";
      if (fab || others.some(x => x.origin?.kind === "fab")) out.fab = true;
      if (others.length) out.merged = others.map(x => x.check);
    }
    mergedViews.set(v, {g, out});
    return out;
  }

  // ---------------------------------------------------------------- the live store
  const layers = new Map(), listeners = new Set();
  let revision = 0, notifying = false, shadow = {read: false, set: null, version: 0};
  const performanceComponent = source => {
    switch (source) {
      case "drc": case "drc-waived": case "drc-net": case "pour-drc": case "drc-certs": return "drc";
      case "erc": case "cross": return "erc";
      case "dfm": return "dfm";
      case "insights": return "insights";
      case "pour-solve": return "pours";
      default: return null;
    }
  };
  function notify() {
    if (notifying) return;
    notifying = true;
    const fire = () => { notifying = false; for (const f of [...listeners]) try { f(revision); } catch (e) { G.console?.error?.(e); } };
    if (typeof queueMicrotask === "function") queueMicrotask(fire); else Promise.resolve().then(fire);
  }
  // raw: the engine's own list; adapt(raw item) → violation (lazy, cached until the next publish).
  // change: what the list changed from the one this layer last published ({from, gone, added}: from, that
  // list; gone, the items it took out (others are passed over); added, those it put in, the items it had
  // among them passed over too). A report then counts what the publication changed (regroup), not the
  // whole list.
  function publish(scope, source, raw, adapt, meta = {}, change = null) {
    const k = scope + "|" + source, old = layers.get(k), list = Array.isArray(raw) ? raw : [];
    if (old && old.raw === list && old.adapt === adapt && JSON.stringify(old.meta) === JSON.stringify(meta)) return false;
    const component = performanceComponent(source);
    const span = component && G.WaffleDiagnostics?.performance?.begin(component, "publish");
    if (!old) keysAdded++;
    const next = {scope, source, raw: list, adapt, meta, list: null, at: Date.now()};
    // (A chain of changes not yet counted is cut after a few: a report then reads the list whole.)
    if (change && old && old.raw === change.from && old.adapt === adapt && (old.depth || 0) < 8)
      Object.assign(next, {prev: old, gone: change.gone || [], added: change.added || [], depth: (old.depth || 0) + 1});
    layers.set(k, next);
    if (source !== "insights") shadow.read = false;
    revision++; notify();
    span?.end("completed");
    return true;
  }
  // After an edit: layers of documents that are gone, and DFM results of a board that changed since its
  // DFM run (DFM is not re-run live; Check Design or Tools › DFM check run it again).
  // (Nothing to look at while the document list is the one last looked at (by the journal), no layer came under a new
  // key, and no layer is a DFM run's: a layer published again under its key is of the same document.)
  let prunedAt = null, keysAdded = 0;
  function pruneLayers() {
    const p = scheduler.host?.()?.project?.();
    if (!p) return;
    const docs = p.documents || [], U = G.WaffleUndoStore;
    // (The journal's count of changes outside the objects moves with any change of the document list.)
    const outer = U?.outer && U.root?.() === p && !U.unrecorded?.() ? U.outer() : NaN;
    if (prunedAt && prunedAt.docs === docs && prunedAt.outer === outer && prunedAt.keys === keysAdded && !prunedAt.dfm) return;
    const ids = new Set(docs.map(d => d.id));
    let n = 0;
    for (const [k, l] of [...layers]) {
      if (l.scope !== "project" && !ids.has(l.scope)) { layers.delete(k); n++; continue; }
      if (l.source === "dfm" && l.meta?.version != null) { const d = p.documents.find(x => x.id === l.scope); if (docVersion(d, p) !== l.meta.version) { layers.delete(k); n++; } }
    }
    if (n) { shadow.read = false; revision++; notify(); }
    let dfm = false;
    for (const l of layers.values()) if (l.source === "dfm" && l.meta?.version != null) { dfm = true; break; }
    prunedAt = {docs, outer, keys: keysAdded, dfm};
  }
  function docVersion(d, p) { const v = d && G.WaffleUndoStore?.documentVersions?.(d, p); return v ? v.floor + "/" + v.items + "/" + v.outer : null; }
  function clear(scope, source) {
    let n = 0;
    for (const [k, l] of [...layers]) if ((scope == null || l.scope === scope) && (source == null || l.source === source)) { layers.delete(k); n++; }
    if (n) { shadow.read = false; revision++; notify(); }
    return n;
  }
  function listOf(l) {
    if (!l.list) { const out = [], raws = []; for (const x of l.raw) { let v = null; try { v = l.adapt(x); } catch { v = null; } if (v) { out.push(v); raws.push(x); } } l.list = out; l.raws = raws; }
    return l.list;
  }
  const SEV_RANK = {fatal: 0, error: 1, warning: 2, hint: 3};
  // filter: {doc?, docs?, scope?, scopes? (a Set), source?, sources?, domain?, severity? (one or a list), check?, checks?}
  function match(v, f) {
    if (f.domain && v.domain !== f.domain) return false;
    if (f.severity && ![].concat(f.severity).includes(v.severity)) return false;
    if (f.check && v.check !== f.check && v.alias !== f.check && mergedId(f.check) !== v.check) return false;
    if (f.checks && !f.checks.some(c => v.check === c || v.alias === c || mergedId(c) === v.check || v.check.startsWith(c + "."))) return false;
    if (f.doc && v.doc !== f.doc && !v.objects.some(o => o.doc === f.doc)) return false;
    if (f.docs && !f.docs.includes(v.doc)) return false;
    return true;
  }
  // f.merge: one finding per object for the questions DRC, DFM and the insights share (Problems, MCP check).
  // Waived board violations (the "drc-waived" layer) are left out unless f.waived or f.source asks for them.
  function violations(f = {}) {
    let out = [];
    const pre = f.merge ? {...f, check: undefined, checks: undefined} : f;
    for (const l of layers.values()) {
      if (f.scope != null && l.scope !== f.scope) continue;
      if (f.scopes && !f.scopes.has(l.scope)) continue;
      if (l.source === "drc-waived" && !f.waived && f.source !== "drc-waived") continue;
      if (f.source && l.source !== f.source) continue;
      if (f.sources && !f.sources.includes(l.source)) continue;
      for (const v of listOf(l)) if (match(v, pre)) out.push(v);
    }
    if (f.merge) out = merge(out).filter(v => match(v, f));
    return out;
  }
  // A hint that a stricter finding of the same question already reports (insights-ui leaves its marker out).
  // What shadows a hint is read from every layer but the insights' own, and read again only after
  // one of those layers was published or cleared (shadow.read). shadowVersion() changes when what
  // was read differs from before: a reader of hints (insights-ui.js) keeps its list until then, so
  // neither the insights' own publication nor a check that reports the same findings again costs it.
  function shadows() {
    if (shadow.read) return shadow.set;
    const set = new Set();
    for (const l of layers.values()) {
      // (Waived board violations shadow nothing, as violations() leaves them out.)
      if (l.source === "insights" || l.source === "drc-waived") continue;
      for (const x of merging(l)) {
        const check = mergedId(x.check);
        if (x.source === "insights" || !MERGES[check]) continue;
        if (GROUP_SHADOW.has(check)) set.add(groupKeyOf(x, check));
        else for (const o of x.objects) set.add(check + "|" + o.id);
      }
    }
    const old = shadow.set;
    let same = !!old && old.size === set.size;
    if (same) for (const k of set) if (!old.has(k)) { same = false; break; }
    if (same) shadow.read = true; else shadow = {read: true, set, version: shadow.version + 1};
    return shadow.set;
  }
  function shadowed(v) {
    const m = MERGED_INTO.get(v?.check);
    if (!m) return false;
    const set = shadows();
    return GROUP_SHADOW.has(m) ? set.has(groupKeyOf(v, m)) : v.objects.some(o => set.has(m + "|" + o.id));
  }
  function summary(f = {}) {
    const c = {fatal: 0, error: 0, warning: 0, hint: 0, total: 0, revision};
    for (const v of violations(f)) { c[v.severity]++; c.total++; }
    return c;
  }
  const meta = (scope, source) => layers.get(scope + "|" + source)?.meta || null;
  const sources = () => [...layers.values()].map(l => ({scope: l.scope, source: l.source, count: l.raw.length, meta: l.meta, at: l.at}));
  function on(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  // The status and Messages share the same report. Merge only documents whose published
  // inputs changed, including where a project-wide check overlaps a document's checks.
  let projected = {revision:-1, docs:new Map()}, lastProblems;
  function severityCounts(list, stale = []) {
    return {total:list.length + stale.length, bad:list.some(v => v.severity === "fatal" || v.severity === "error")};
  }
  // A layer's findings by document (their doc), read from its whole list: [violations, their raw items].
  // (A layer of one document's findings, as a board's are, gives its own lists.)
  function byDocument(layer) {
    if (!layer.byDocument) {
      const list = listOf(layer), raws = layer.raws, by = layer.byDocument = new Map();
      let one = 0;
      while (one < list.length && list[one].doc === list[0].doc) one++;
      if (one === list.length) { if (list.length) by.set(list[0].doc, [list, raws]); return by; }
      for (let k = 0; k < list.length; k++) {
        const v = list[k];
        let row = by.get(v.doc);
        if (!row) by.set(v.doc, row = [[], []]);
        row[0].push(v); row[1].push(raws[k]);
      }
    }
    return layer.byDocument;
  }
  function adapted(layer, x) { try { return layer.adapt(x) || null; } catch { return null; } }
  // The findings of a layer that can merge with other engines' (all of them, where their rows must say).
  const merging = l => l.list || !l.adapt.tally ? listOf(l) : l.raw.filter(x => !l.adapt.tally(x)).map(x => adapted(l, x)).filter(Boolean);
  // The documents a layer has findings of, or had (a document it has none of now counts none): those of the
  // layer before it and of what came, for a layer published as a change of the one before.
  function docsOf(layer) {
    if (layer.docs) return layer.docs;
    if (layer.adapt.tally) return layer.docs = new Set(layer.raw.length ? [layer.adapt.doc] : []);
    if (layer.prev && !layer.byDocument) {
      const docs = new Set(docsOf(layer.prev));
      for (const x of layer.added) { const v = adapted(layer, x); if (v) docs.add(v.doc); }
      return layer.docs = docs;
    }
    return layer.docs = new Set(byDocument(layer).keys());
  }
  function findingsByDocument() {
    if (projected.revision === revision) return projected.docs;
    const inputs = new Map();
    for (const layer of layers.values()) {
      if (layer.source === "drc-waived") continue;
      for (const doc of docsOf(layer)) {
        if (!inputs.has(doc)) inputs.set(doc, []);
        inputs.get(doc).push(layer);
      }
    }
    const docs = new Map();
    for (const [doc, held] of inputs) {
      const previous = projected.docs.get(doc);
      if (previous?.held.length === held.length && held.every((layer, i) => layer === previous.held[i])) docs.set(doc, previous);
      else docs.set(doc, regroup(previous, doc, held));
    }
    // Every layer is counted now: what came before it is let go.
    for (const layer of layers.values()) if (layer.prev) { layer.prev = layer.gone = layer.added = null; layer.depth = 0; }
    projected = {revision, docs};
    return docs;
  }
  // A document's report, kept from one publication to the next: its count and whether any finding is an error
  // follow the layers that came, went or changed, at the cost of what changed. The report holds what it
  // counted of each layer (counted: the layer, and its findings of the document by raw item); a layer
  // published as a change of the one counted under its key, or of a chain of changes from it (publish),
  // takes away what went and adds what came; any other is read whole. A finding that merges with others
  // (MERGES) is counted under its group key: once, or once per member when one engine reports it twice
  // (pick). A layer whose adapter tallies (drcTally) is read whole, but holds and compares only the findings that
  // merge: the others are two numbers. The merged list itself is made when it is read, as merge() makes it.
  const badRank = v => v.severity === "fatal" || v.severity === "error";
  const layerKey = l => l.scope + "|" + l.source;
  function regroup(previous, doc, held) {
    const e = previous?.keys ? previous : {keys: new Map(), plain: 0, plainBad: 0, keyed: 0, keyedBad: 0, counted: new Map()};
    const touched = new Set();
    const one = (v, sign) => {
      const m = mergedId(v.check);
      if (!MERGES[m]) { e.plain += sign; if (badRank(v)) e.plainBad += sign; return; }
      const k = groupKeyOf(v, m);
      let g = e.keys.get(k);
      if (!g) e.keys.set(k, g = {members: new Set(), count: 0, bad: false});
      if (sign > 0) g.members.add(v); else g.members.delete(v);
      touched.add(k);
    };
    const drop = key => { const c = e.counted.get(key); if (!c) return; for (const v of c.found.values()) one(v, -1); e.plain -= c.plain; e.plainBad -= c.plainBad; e.counted.delete(key); };
    const keys = new Set();
    for (const layer of held) {
      const key = layerKey(layer), c = e.counted.get(key);
      keys.add(key);
      if (c?.layer === layer) continue;
      if (layer.adapt.tally) {
        const was = c || {found: new Map(), plain: 0, plainBad: 0}, is = {layer, found: new Map(), plain: 0, plainBad: 0};
        for (const x of layer.raw) {
          const severity = layer.adapt.tally(x), v = severity ? null : was.found.get(x) || adapted(layer, x);
          if (severity) { is.plain++; if (badRank({severity})) is.plainBad++; }
          else if (v) { is.found.set(x, v); if (!was.found.delete(x)) one(v, 1); }
        }
        for (const v of was.found.values()) one(v, -1);
        e.plain += is.plain - was.plain; e.plainBad += is.plainBad - was.plainBad; e.counted.set(key, is);
        continue;
      }
      // The changes from the layer counted to this one, oldest first.
      const steps = [];
      for (let l = layer; c && l && l !== c.layer; l = l.prev) steps.push(l.prev ? l : null);
      if (c && steps.length && !steps.includes(null) && steps.at(-1).prev === c.layer) {
        for (let k = steps.length - 1; k >= 0; k--) {
          const l = steps[k];
          for (const x of l.gone) { const v = c.found.get(x); if (v) { one(v, -1); c.found.delete(x); } }
          for (const x of l.added) if (!c.found.has(x)) { const v = adapted(l, x); if (v && v.doc === doc) { c.found.set(x, v); one(v, 1); } }
        }
        c.layer = layer;
        continue;
      }
      drop(key);
      const row = byDocument(layer).get(doc), found = new Map();
      if (row) for (let k = 0; k < row[0].length; k++) if (!found.has(row[1][k])) { found.set(row[1][k], row[0][k]); one(row[0][k], 1); }
      e.counted.set(key, {layer, found, plain: 0, plainBad: 0});
    }
    for (const key of [...e.counted.keys()]) if (!keys.has(key)) drop(key);
    for (const k of touched) {
      const g = e.keys.get(k);
      e.keyed -= g.count; if (g.bad) e.keyedBad--;
      if (!g.members.size) { e.keys.delete(k); continue; }
      const sources = new Set();
      let twice = false, bad = false;
      for (const v of g.members) { if (sources.has(v.source)) twice = true; sources.add(v.source); bad ||= badRank(v); }
      g.count = twice ? g.members.size : 1; g.bad = bad;
      e.keyed += g.count; if (bad) e.keyedBad++;
    }
    return report(held, doc, e.keys, e.counted, e.plain, e.plainBad, e.keyed, e.keyedBad);
  }
  // The report object is made outside regroup: a getter made there would share regroup's closure scope,
  // which holds the previous report (e), so every report would keep all the ones before it alive.
  function report(held, doc, keys, counted, plain, plainBad, keyed, keyedBad) {
    let findings = null;
    return {held, keys, counted, plain, plainBad, keyed, keyedBad,
      get findings() { return findings ??= merge(held.flatMap(layer => byDocument(layer).get(doc)?.[0] || [])); },
      total: plain + keyed, bad: plainBad > 0 || keyedBad > 0};
  }
  function coveredBy(doc, rule) {
    const check = rule.check || "";
    if (check.startsWith("cross.")) return layers.has("project|cross");
    if (check.startsWith("schematic.")) return layers.has("project|erc");
    if (check.startsWith("layout.fab.")) return layers.has(doc + "|dfm");
    if (lookup(check)?.incremental === "net") return !!meta(doc, "drc-net")?.batch;
    const drc = meta(doc, "drc");
    return !!drc && !drc.pending;
  }
  // What the waivers and dismissals are read from: the journal's count of changes outside the
  // objects where it holds this project and nothing is unrecorded (an edit of objects leaves it), else their text.
  function waiverStamp(project, d, muted) {
    const U = G.WaffleUndoStore;
    if (U?.outer && U.root?.() === project && !U.unrecorded?.()) return "o" + U.outer();
    return JSON.stringify([project?.waivers, d, muted, (project?.documents || []).map(doc => doc.drcWaivers).filter(list => list?.length)]);
  }
  function problemReport(project) {
    const W = G.WaffleWaivers, d = project?.insights?.dismissed, muted = project?.insights?.muted;
    const stamp = W ? waiverStamp(project, d, muted) : "";
    if (lastProblems?.revision === revision && lastProblems.project === project && lastProblems.stamp === stamp) return lastProblems;
    const scopes = [...findingsByDocument().values()];
    let active, waived;
    const report = {revision, project, stamp,
      get active() {return active ??= scopes.flatMap(entry => entry.findings);},
      get waived() {return waived ??= violations({source:"drc-waived"});},
      stale:[], total:0, bad:false};
    if (W && project && (project.waivers?.list?.length || Object.keys(d || {}).length || Object.keys(muted || {}).length || (project.documents || []).some(doc => doc.drcWaivers?.length))) {
      const findings = report.active, priorWaived = report.waived;
      const m = W.match(project, findings.concat(priorWaived), {complete:coveredBy});
      const hidden = new Set(m.waived.map(match => match.violation));
      active = findings.filter(v => !hidden.has(v));
      waived = priorWaived.concat(findings.filter(v => hidden.has(v)));
      report.stale = m.stale;
      Object.assign(report, severityCounts(active, report.stale));
    } else for (const scope of scopes) {report.total += scope.total; report.bad ||= scope.bad;}
    lastProblems = report;
    return report;
  }

  // ---------------------------------------------------------------- the scheduler
  const scheduler = (() => {
    const clients = new Map();
    // edits: the number of edits seen (each task and timer notes it when it is made).
    let host = null, project = null, attached = false, edits = 0;
    const visible = () => { try { return G.WafflePower?.visible?.() !== false; } catch { return true; } };
    const U = () => G.WaffleUndoStore;
    const stats = {runs: 0, slices: 0, abandoned: 0, last: {}};
    // A task that yields WAIT ends its slice at once (it is waiting for something, e.g. the end of a
    // drag); the rest runs in the next idle slice.
    const WAIT = Object.freeze({wait: true});
    // A slice: an idle deadline gives its remaining time (at most 8 ms); a forced slice (the idle
    // timeout fired, or a phase before idle) takes 6 ms. The first piece of work always runs.
    function sliceOf(deadline, phase) {
      const t0 = now();
      const cap = !deadline || deadline.didTimeout || phase !== "idle" ? (phase === "rules" ? 8 : 6) : Math.min(8, Math.max(2, (deadline.timeRemaining?.() ?? 8) - 1));
      return {t0, cap, timeRemaining: () => Math.max(0, cap - (now() - t0)), expired: () => now() - t0 >= cap};
    }
    const workChanged = c => { if (c.id === "insights") notify(); };
    function removeTask(c, key, task = c.tasks.get(key)) {
      if (!task || c.tasks.get(key) !== task) return;
      c.tasks.delete(key);
      workChanged(c);
      return task;
    }
    function cancelTask(c, key) {
      const k = removeTask(c, key);
      if (!k) return;
      k.cancel?.();
      if (k.it && !k.done) { stats.abandoned++; try { k.it.return?.(); } catch { /* finished */ } }
      k.span?.end("cancelled");
    }
    function cancel(id) {
      for (const c of id ? [clients.get(id)].filter(Boolean) : clients.values()) {
        if (c.timer) { clearTimeout(c.timer.id); workChanged(c); }
        clearTimeout(c.heavyTimer); c.timer = null; c.heavyTimer = 0; c.gen++;
        for (const key of [...c.tasks.keys()]) cancelTask(c, key);
        c.deferred.clear();
      }
    }
    // Plan a client's work after an edit: drop what is in flight (a newer edit abandons it), then queue
    // each document that is due after the client's debounce.
    // o.since (an edit's number, edits): a client given work since that edit (a forced pass asked for after it,
    // before the frame that plans it) keeps that work and is not planned again.
    function plan(id, o = {}) {
      if (!host) return;
      for (const c of id ? [clients.get(id)].filter(Boolean) : [...clients.values()]) {
        if (c.manual) continue; // queued by its owner (queue()), never re-planned or dropped by an edit
        if (o.since != null && (c.timer?.edit >= o.since || [...c.tasks.values()].some(t => t.edit >= o.since))) continue;
        if (o.navigation && c.keepOnNavigation?.()) continue;
        cancel(c.id);
        if (c.enabled && !c.enabled()) continue;
        if (!visible()) { c.waiting = true; continue; }
        let docs;
        try { docs = (c.docs?.() || []).filter(d => c.due(d, o)); } catch (e) { G.console?.warn?.("Checks", c.id, e); continue; }
        if (!docs.length) continue;
        const gen = c.gen, wait = o.now ? 0 : Math.max(0, +c.delay?.(o) || 0);
        const fire = () => {
          if (c.gen !== gen) return;
          c.timer = null; workChanged(c);
          for (const d of docs) if (!wait || c.due(d, o)) queue(c, d, c.phase?.(d) || "idle", o);
        };
        if (wait) { c.timer = {id:setTimeout(fire, wait), docs, edit:edits}; workChanged(c); } else fire();
        // Efficiency mode: the heavy pass after a quiet while, for a document still being checked or
        // one the client owes heavy work (c.owes); the timer goes once no document owes any (run()).
        if (c.heavy && efficient()) c.heavyTimer = setTimeout(() => {
          c.heavyTimer = 0;
          if (c.gen !== gen) return;
          const heavy = {...o, heavy: true, now: true, restart: true};
          for (const d of docs) if (c.tasks.has(c.key(d)) || c.due(d, heavy)) queue(c, d, "idle", heavy);
        }, c.heavyDelay || 8000);
      }
    }
    // Queue (or continue) one document's task in an edit-pipeline phase, or at idle without a pipeline.
    // o.restart replaces a task in flight once: its later slices (and a deferred resume) continue it.
    function queue(c, d, phase, o = {}) {
      const key = c.key(d), prev = c.tasks.get(key), more = o.restart ? {...o, restart: false} : o;
      if (prev?.awaiting && !o.restart) return;
      const task = prev && prev.it && !prev.done && !o.restart ? prev : {d, it: null, done: false, o: more, edit: edits};
      if (prev && prev !== task) cancelTask(c, key);
      prev?.cancel?.();
      const token = task.token = (task.token || 0) + 1;
      c.tasks.set(key, task);
      if (task !== prev) {
        const component = performanceComponent(c.id);
        if (component) task.span = G.WaffleDiagnostics?.performance?.queue(component, component === "pours" ? "compute" : "check");
        workChanged(c);
      }
      const run = deadline => {
        if (c.tasks.get(key) !== task || task.token !== token) return; // superseded
        task.cancel = null;
        if (!visible()) { c.deferred.set(key, {task, phase}); return; }
        if (!task.it) {
          const store = U();
          if (store?.unrecorded?.()) {
            const unrecorded = typeof c.unrecorded === "function" ? c.unrecorded(d) : c.unrecorded;
            if (unrecorded === "sync" && phase === "idle") { store.sync?.(); queue(c, d, "idle", more); return; }
            if (phase !== "idle") { queue(c, d, "idle", more); return; }
          }
        }
        const s = task.slice = sliceOf(deadline, phase);
        stats.slices++;
        if (!task.it) {
          // The task reads the current slice through this view (each slice is a new deadline).
          const view = {timeRemaining: () => task.slice.timeRemaining(), expired: () => task.slice.expired(), get phase() { return phase; }};
          task.span?.start();
          try { task.it = c.start(d, view, task.o); } catch (e) {
            task.span?.end("failed"); G.console?.warn?.("Checks", c.id, e); removeTask(c, key, task); return;
          }
          stats.runs++;
          if (!task.it) { task.span?.end("completed"); removeTask(c, key, task); return; }
        }
        try {
          for (;;) {
            const input = task.input;
            task.input = null;
            const r = input?.failed ? task.it.throw(input.error) : task.it.next(input?.value);
            if (r.done) {
              task.done = true; removeTask(c, key, task);
              stats.last[c.id] = {ms: r3(now() - s.t0), doc: d.id, phase};
              if (r.value != null) task.span?.ready();
              c.done?.(d, r.value);
              task.span?.end("completed");
              if (c.heavyTimer && c.owes && !c.tasks.size && !c.timer && !(c.docs?.() || []).some(x => c.owes(x))) { clearTimeout(c.heavyTimer); c.heavyTimer = 0; }
              return;
            }
            if (r.value?.then) {
              task.awaiting = true;
              const settle = input => {
                if (c.tasks.get(key) !== task || task.token !== token) return;
                task.awaiting = false;
                task.input = input;
                run();
              };
              Promise.resolve(r.value).then(value => settle({value}), error => settle({failed:true, error}));
              return;
            }
            if (r.value === WAIT || s.expired()) break;
          }
        } catch (e) {
          task.done = true; task.span?.end("failed"); removeTask(c, key, task); G.console?.warn?.("Checks", c.id, e); return;
        }
        queue(c, d, "idle", more); // the rest in the next idle slice (the same task)
      };
      const stage = () => {
        const ticket = host.stageEdit(phase, key, (current, dl) => { if (current()) run(dl); });
        task.cancel = () => ticket?.cancel?.();
      };
      if (c.dispatch?.(phase)) {
        // Every listener of the edit has staged its work by now: a client that gives way runs in its phase.
        queueMicrotask(() => {
          if (host.stageEdit && c.tasks.get(key) === task && task.token === token && c.yields?.(d)) stage();
          else run();
        });
      } else if (host.stageEdit) {
        stage();
      } else if (G.WaffleIdle) {
        const id = G.WaffleIdle.idle(run, {timeout: phase === "idle" ? 3000 : 1000});
        task.cancel = () => G.WaffleIdle.cancel(id);
      } else {
        const id = setTimeout(() => run({timeRemaining: () => 8, didTimeout: false}), 0);
        task.cancel = () => clearTimeout(id);
      }
    }
    // A covered window: deferred slices wait, and an edit made meanwhile is planned once it shows again.
    function resume() {
      if (!visible()) return;
      for (const c of clients.values()) {
        const waiting = [...c.deferred.values()]; c.deferred.clear();
        for (const {task, phase} of waiting) if (c.tasks.get(c.key(task.d)) === task) queue(c, task.d, phase, task.o);
        if (c.waiting) { c.waiting = false; if (!waiting.length) plan(c.id); }
      }
    }
    function client(spec) {
      if (!spec?.id || typeof spec.start !== "function" || typeof spec.due !== "function" || typeof spec.key !== "function") throw Error("A check client needs id, key, due and start.");
      const old = clients.get(spec.id);
      if (old) cancel(old.id);
      const c = {unrecorded: "idle", ...spec, tasks: new Map(), deferred: new Map(), timer: null, heavyTimer: 0, gen: 0, waiting: false};
      clients.set(c.id, c);
      return c;
    }
    function attach(h) {
      if (attached && host === h) return;
      host = h; attached = true; project = h.project?.();
      let replacementPlan = 0;
      const planCurrent = (navigation = false) => {
        clearTimeout(replacementPlan); replacementPlan = 0;
        if (host === h) plan(null, {navigation});
      };
      const notifyDocument = () => { for (const c of clients.values()) try { c.onDocument?.(); } catch (e) { G.console?.warn?.("Checks", c.id, e); } };
      const bindProject = () => {
        const p = host.project?.();
        if (p === project) return false;
        project = p;
        cancel();
        clear();
        lastProblems = null; projected = {revision:-1, docs:new Map()};
        Object.assign(live, {project:null, versions:null, result:null, compiled:new Set(), compiledAt:null, compiledResult:null, cache:null, ms:0});
        return true;
      };
      // The work after an edit is planned in a task of its own, right after the edit's: the edit's task does not
      // wait for it, and a check request leaves at once, so its findings usually reach the frame that shows the
      // edit (painted with it, not in a frame of their own). The edits made after it and before the next frame
      // are planned once, in that frame: one check request carries them all, and at most one leaves between two
      // frames.
      let owed = false, sent = false, post = null;
      // (In a task of its own, a failure is reported as a listener's is, not thrown.)
      const planEdits = () => {
        if (!owed) return;
        owed = false; sent = true;
        try { if (bindProject()) notifyDocument(); pruneLayers(); clearTimeout(replacementPlan); replacementPlan = 0; if (host === h) plan(null, {since: edits}); }
        catch (e) { G.console?.error?.(e); }
      };
      h.on?.("change", () => {
        edits++;
        if (owed) return;
        owed = true;
        if (sent) return;
        // (A port that waits for a message keeps Node running: it lets go of it there.)
        if (!post && typeof MessageChannel === "function") { post = new MessageChannel(); post.port1.onmessage = planEdits; post.port1.unref?.(); }
        if (post) post.port2.postMessage(0); else setTimeout(planEdits, 0);
      });
      // A frame that plans edits sends the request of its interval: the next edit waits for the frame after it.
      h.on?.("change", () => {
        if (!owed) { sent = false; return; }
        planEdits();
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => { sent = false; }); else sent = false;
      }, {frame: true});
      h.on?.("document", () => { const replaced = bindProject(); notifyDocument(); planCurrent(!replaced && !replacementPlan); });
      h.on?.("replace", () => {
        if (!bindProject()) return;
        G.WaffleProblemMarks?.release();
        notifyDocument();
        // Clients also reset their own replacement state before new work is queued.
        clearTimeout(replacementPlan);
        replacementPlan = setTimeout(planCurrent, 0);
      });
      h.on?.("panes", () => planCurrent(!replacementPlan));
      let wasVisible = visible(), wasEfficient = efficient();
      G.WafflePower?.onChange?.(s => {
        if (s?.visible !== undefined && s.visible !== wasVisible) { wasVisible = s.visible; if (wasVisible) resume(); }
        if (!!s?.efficient !== wasEfficient) { wasEfficient = !!s?.efficient; for (const c of clients.values()) if (c.efficiency) plan(c.id); }
      });
    }
    function pending(id, d) {
      if (!d) return false;
      const c = clients.get(id), task = c?.tasks.get(c.key(d));
      // The delayed heavier pass in Efficiency mode is optional after the ordinary pass.
      return c?.enabled?.() !== false && !!(c?.timer?.docs.includes(d) || task?.d === d && !task.o.heavy);
    }
    return Object.freeze({WAIT, attach, client, plan, queue: (id, d, phase, o) => { const c = clients.get(id); if (c && host) queue(c, d, phase || "idle", o); }, cancel, resume, pending,
      host: () => host, clients: () => [...clients.keys()], running: id => [...(id ? [clients.get(id)] : clients.values())].some(c => c && [...c.tasks.values()].some(k => k.it && !k.done)),
      // armed: clients with a debounce or Efficiency-mode heavy timer still to fire (perf probes wait for none).
      stats: () => ({...stats, last: {...stats.last}, armed: [...clients.values()].filter(c => c.timer || c.heavyTimer).map(c => c.id)}), reset() { cancel(); clients.clear(); host = project = null; attached = false; }});
  })();

  // ---------------------------------------------------------------- live ERC (schematic checks while editing)
  const live = {project: null, versions: null, result: null, compiled: new Set(), compiledAt: null, ms: 0};
  const liveSeverity = () => pref("checks.liveSeverity", "hint") === "real";
  const liveOn = () => pref("checks.liveErc", true) !== false;
  const hasEditor = (h = scheduler.host()) => typeof document !== "undefined" && !!h && G.WaffleNavHost === h;
  // What live ERC reads: every sheet (items and other fields), the boards' parts (Components missing
  // from schematic or board), the library and the project settings (project.erc).
  function versionsOf(p) {
    const store = U(), out = [], editor = hasEditor();
    const docs = p?.documents || [];
    const versions = store?.projectDocumentVersions?.(p, editor);
    if (!versions && (editor || store?.projectDocumentVersions)) return null;
    let boardScopes;
    for (const [index, d] of docs.entries()) {
      if (d.kind !== "schematic" && d.kind !== "pcb") continue;
      const v = versions?.[index] ?? store?.documentVersions?.(d, p);
      if (!v) return null;
      // Scoped ERC rules can read class membership on the board. Ordinary checks read its components.
      if (d.kind === "pcb") boardScopes ??= editor ? G.WaffleDesignQueryRecord?.ercUsesBoardScopes(p) ?? !!p.rules :
        !!G.WaffleERC?.usesBoardScopes?.(p);
      const stamp = d.kind === "pcb" && !boardScopes
        ? "p" + (editor ? v.assembly : partsVersion(d))
        : v.items + "/" + v.outer;
      out.push(d.id + ":" + stamp);
    }
    const v0 = versions?.[0] ?? (docs[0] && store?.documentVersions?.(docs[0], p));
    const gen = G.WaffleCalculations?.generationOf(p, scheduler.host()?.revision?.()) || 0;
    return v0 ? out.join(",") + "|" + v0.floor + "|" + v0.library + "|" + v0.project + "|" + gen : null;
  }
  const U = () => G.WaffleUndoStore;
  // A board's components as ERC reads them, kept per board and re-read only when the journal shows a
  // component changed (or the journal has a gap).
  const partsState = new WeakMap();
  function partsVersion(d) {
    const store = U();
    let st = partsState.get(d);
    if (st && st.seq != null) {
      const ch = store?.recordedChanges?.(d, st.seq, 4096);
      if (ch?.ids && ch.seq != null) {
        let touched = false;
        for (const id of ch.ids) { if (st.ids.has(id) || ch.items.get(id)?.kind === "part") { touched = true; break; } }
        st.seq = ch.seq;
        if (!touched) return st.sig;
      }
    }
    const parts = d.items.filter(i => i.kind === "part");
    const sig = hash(parts.map(i => i.id + "|" + i.ref + "|" + (i.link || "") + "|" + i.def).join(","));
    partsState.set(d, {seq: store?.recordedChanges?.(d, null)?.seq ?? null, ids: new Set(parts.map(i => i.id)), sig});
    return sig;
  }
  const ercAdapt = m => fromERC(m, {live: true, compiled: live.compiled, real: liveSeverity()});
  function publishERC(p, result, o = {}) {
    if (o.compiled) {
      live.compiled = new Set(result.messages.map(m => ERC_SEV[m.class] && m.check ? ercKey(m) : null).filter(Boolean));
      live.compiledResult = result;
      live.compiledAt = Date.now();
    }
    live.result = result;
    // A new adapter per publish so a change of the compiled set or the preference re-derives the severities.
    const adapt = m => ercAdapt(m);
    publish("project", "erc", result.messages, adapt, {summary: result.summary, counts: result.counts, compiled: live.compiledAt, ms: live.ms});
  }
  function ercClient(h) {
    let loading = null, planned = null;
    const editor = () => hasEditor(h);
    const foreground = () => editor() ? G.WaffleHierarchy?.foregroundSchematic?.(h) : G.WaffleHierarchy?.canRefreshAfterFrame?.(h);
    const ready = p => {
      const L=G.WaffleLazy;
      const needed = editor() ? (!G.WaffleLiveSchematic ? "WaffleLiveSchematic" : null) :
        !G.WaffleProjectRules && L?.modules?.().includes("WaffleRules") ? "WaffleRules" :
        !G.WaffleERC?.steps ? "WaffleERC" :
        !G.WaffleDesignQuery && L?.needsRuleQuery?.(p.rules,"schematic") ? "WaffleDesignQuery" : null;
      if (!needed) return true;
      if (L?.need && L.modules?.().includes(needed) && !loading)
        loading=L.need(needed).then(()=>{loading=null;scheduler.plan("erc",{now:true});},()=>{loading=null;});
      return false;
    };
    scheduler.client({id: "erc", key: () => "erc:live", efficiency: true,
      phase: () => foreground() ? "rules" : "idle",
      dispatch: phase => editor() && phase === "rules" && !U()?.unrecorded?.(),
      delay: () => efficient() ? 1500 : 0,
      enabled: () => liveOn(),
      docs: () => { const p = h.project?.(); return p?.documents?.some(d => d.kind === "schematic") ? [p] : []; },
      keepOnNavigation() {
        const p = h.project?.();
        return planned?.project === p && planned.versions != null && planned.versions === versionsOf(p) &&
          (scheduler.pending("erc", p) || live.project === p && live.versions === planned.versions);
      },
      due(p) {
        // An unused blank project has no findings to publish. Once a pass has run,
        // keep checking through the last deletion so old diagnostics are cleared.
        if (live.project !== p && !G.WaffleERC?.steps && !p.erc && !p.rules && !p.ruleSets &&
            !p.documents.some(d => (d.kind === "schematic" || d.kind === "pcb") && d.items?.length)) return false;
        if (!ready(p)) return false;
        const v = versionsOf(p);
        planned = {project:p, versions:v};
        return live.project !== p || v == null || v !== live.versions;
      },
      *start(p, slice) {
        if (slice.phase === "rules" && !foreground()) yield scheduler.WAIT;
        while (h.drag?.()?.before) yield scheduler.WAIT;
        const E = G.WaffleERC, t0 = now(), store = U(), worker = editor();
        if (!worker && store?.unrecorded?.()) store.sync?.(p);
        const versions = versionsOf(p); // what this pass reads
        const journal = store?.outer?.(), revision = h.revision?.();
        const retry = () => { queueMicrotask(() => {if (h.project?.() === p) scheduler.plan("erc");}); };
        planned = {project:p, versions};
        if (live.project !== p) { live.project = p; live.compiled = new Set(); live.compiledAt = null; live.cache = new WeakMap(); }
        const calculationSnapshot = G.WaffleCalculations?.knownSnapshot(p, revision);
        let result;
        if (worker) {
          const controller = new AbortController();
          try { result = yield G.WaffleLiveSchematic.check(h, {calculationSnapshot, signal:controller.signal}); }
          catch (error) {
            if (error?.name !== "AbortError") throw error;
            return retry();
          } finally { controller.abort(); }
        } else {
          const v0 = p.documents[0] && store?.documentVersions?.(p.documents[0], p);
          const it = E.steps(p, {cache: live.cache, stamp: v0 ? v0.floor + "/" + v0.library + "/" + v0.project : null,
            calculationSnapshot, publishHierarchy:false});
          for (;;) {
            while (h.drag?.()?.before) yield scheduler.WAIT;
            if (h.project?.() !== p) return;
            if (journal !== store?.outer?.() || revision !== h.revision?.()) return retry();
            const step = it.next();
            if (step.done) {result = step.value; break;}
            yield;
          }
        }
        while (h.drag?.()?.before) yield scheduler.WAIT;
        if (h.project?.() !== p) return;
        const current = versionsOf(p);
        // The edit journal can settle while the worker runs. A certified input
        // must still match, and a newer calculation snapshot needs a new pass.
        if (revision !== h.revision?.() || versions != null && versions !== current ||
            (calculationSnapshot?.generation ?? 0) !== (G.WaffleCalculations?.generationOf(p, revision) || 0)) return retry();
        if (!worker && result.hierarchy) G.WaffleHierarchy?.publish?.(p, result.hierarchy);
        planned = {project:p, versions:current};
        live.ms = r3(now() - t0);
        live.versions = current;
        publishERC(p, result);
        return result;
      }});
    h.on?.("folder-owner", () => scheduler.plan("erc"));
    // Leaving a project releases what the live check kept for it. A blank project plans no pass of
    // its own, so nothing else would replace the plan and the pass state of the project just closed.
    h.on?.("replace", () => {
      const p = h.project?.();
      if (planned && planned.project !== p) planned = null;
      if (live.project && live.project !== p) {
        live.project = null; live.versions = null; live.result = null; live.compiledResult = null;
        live.compiled = new Set(); live.compiledAt = null; live.cache = new WeakMap();
      }
    });
  }

  // Compile (C C) reports through here too: the same checks, at their configured severity.
  function compiled(p, result) { if (!p || !result) return; live.project = p; live.versions = versionsOf(p); live.cache ||= new WeakMap(); publishERC(p, result, {compiled: true}); }

  // ---------------------------------------------------------------- going to a problem (both editors)
  const need = names => { const L = G.WaffleLazy; const miss = [].concat(names).filter(n => !G[n] && L?.modules?.().includes(n)); return miss.length && L?.need ? L.need(miss) : Promise.resolve(); };
  // The problems F8 / Shift+F8 step through on a document: a board's online DRC markers, a sheet's ERC problems.
  function navigable(docId, h = scheduler.host()) {
    const d = h?.docById?.(docId) || (h?.doc?.()?.id === docId ? h.doc() : null);
    if (d?.kind === "pcb") return (G.WaffleDRCView?.violations?.(docId) || []).filter(v => v.type !== "unrouted" && (v.at || v.otherAt));
    const rows = G.WaffleSchMarkers?.list?.(docId) || [];
    return rows.slice().sort((a, b) => SEV_RANK[a.severity === "hint" ? "warning" : a.severity] - SEV_RANK[b.severity === "hint" ? "warning" : b.severity] ||
      (a.at[0]?.point?.[1] ?? 0) - (b.at[0]?.point?.[1] ?? 0) || (a.at[0]?.point?.[0] ?? 0) - (b.at[0]?.point?.[0] ?? 0));
  }
  // The Violation inspector for a problem (drc-inspector.js; DRC problems with their own violation object).
  function inspect(h, v, o = {}) {
    const x = v?.source === "drc" && v.raw ? v.raw : v;
    const current = G.WaffleProjectSession.capture(h, {document:true, revision:true});
    return need("WaffleDRCInspector").then(() => current() && G.WaffleDRCInspector?.open?.(h, x, o), e => { if (current()) h.info?.(e.message); });
  }
  // Go to a problem: its document, the camera on it, its objects selected (not for DRC: the marker is
  // pinned instead), and the inspector; an insight opens its own card.
  function focus(h, v) {
    if (!h || !v) return;
    if (v.origin?.kind === "calculation" && G.WaffleCalculationChecks) {
      return G.WaffleCalculationChecks.focus(h, {documentId: v.doc, blockId: v.origin.object, assertionId: v.origin.assertion,
        instanceId: v.detail?.instanceId, span: v.detail?.span}).catch(e => h.info?.(e.message));
    }
    if (v.doc && h.currentId?.() !== v.doc && h.docById?.(v.doc)) h.selectDocument?.(v.doc);
    if (v.source === "drc" && v.raw) {
      const current = G.WaffleProjectSession.capture(h, {document:true, revision:true});
      need(["WaffleDRCMarkers"]).then(() => current() && G.WaffleDRCMarkers?.zoom?.(h, v.raw), () => {});
      G.WaffleDRCView?.focus?.(v.raw);
      inspect(h, v);
      return;
    }
    const p = v.at.find(a => a.doc === v.doc)?.point || v.at[0]?.point;
    if (p) { const m = h.doc?.()?.kind === "pcb" ? 2 : 8; h.zoomTo?.([p[0] - m, p[1] - m, p[0] + m, p[1] + m]); }
    if (v.source === "insights" && v.raw && G.WaffleInsightsUI?.open) { G.WaffleInsightsUI.open(v.raw); return; }
    const ids = v.objects.filter(o => o.doc === v.doc || o.doc == null).map(o => o.id);
    if (ids.length) h.select?.(ids, ids[0]);
    G.WaffleSchMarkers?.focus?.(v);
    inspect(h, v);
  }

  // ---------------------------------------------------------------- Check Design (Tools)
  // Every check: batch DRC on each board (online results seeded from it), Compile (ERC at the configured
  // severity) and DFM on boards with a fab preset, then Problems. Compile (C C) and Design Rule Check
  // (T D R) are the same run filtered to one domain.
  async function checkDesign(h, o = {}) {
    const p = h.project(), domains = o.domains || ["schematic", "layout"], t0 = now();
    // The batch itself visits several boards. Only follow those selections,
    // and never restore a tab over a user's own navigation or a new project.
    const valid = G.WaffleProjectSession.capture(h, {revision: true}), start = h.doc();
    let target = start;
    const current = () => valid() && h.doc() === target;
    const report = e => { if (current()) h.info?.(e.message); };
    const ctx = {...(h.messageContext?.() || {}), info: h.info};
    if (domains.includes("schematic") && p.documents.some(d => d.kind === "schematic")) {
      await need(["WaffleERCUI", "WaffleMessages"]);
      if (!current()) return;
      try { await G.WaffleERCUI.compile({...ctx, isCurrent: current}); } catch (e) { report(e); }
      if (!current()) return;
    }
    if (domains.includes("layout")) {
      await need(["WaffleDRCView", "WaffleDRC", "WaffleMessages"]);
      if (!current()) return;
      for (const b of p.documents.filter(d => d.kind === "pcb")) {
        if (target !== b) {
          target = b;
          await h.selectDocument(b.id);
          if (!current()) return;
        }
        try { await G.WaffleDRCView.run({}); } catch (e) { report(e); }
        if (!current()) return;
        if (b.fabPreset?.id) {
          try {
            await need(["WaffleDFM"]);
            if (!current()) return;
            const D = G.WaffleDFM, lim = D.limitsFor?.(p, b);
            if (lim) publishDFM(b, D.run(b, h.defs(), lim, {project: p}), b.fabPreset.id);
          } catch (e) { report(e); }
          if (!current()) return;
        }
      }
      if (start && target !== start) {
        target = start;
        await h.selectDocument(start.id);
        if (!current()) return;
      }
    }
    const s = summary(domains.length === 1 ? {domain: domains[0]} : {});
    const text = s.fatal + s.error + " error" + (s.fatal + s.error === 1 ? "" : "s") + " · " + s.warning + " warning" + (s.warning === 1 ? "" : "s") + " · " + s.hint + " hint" + (s.hint === 1 ? "" : "s");
    h.info?.("Check design: " + text + " · " + Math.round(now() - t0) + " ms");
    G.WaffleMessages?.open?.(ctx, {view: "problems", domain: domains.length === 1 ? domains[0] : null, fab: false});
    return s;
  }
  // DFM results join Problems (origin fab), one layer per board.
  const dfmAdapters = new Map();
  function publishDFM(doc, result, preset) {
    let a = dfmAdapters.get(doc.id);
    if (!a || a.preset !== preset) { a = i => fromDFM(i, doc.id, preset); a.preset = preset; dfmAdapters.set(doc.id, a); }
    publish(doc.id, "dfm", result?.issues || [], a, {preset, ms: result?.ms, version: docVersion(doc, scheduler.host?.()?.project?.())});
  }

  // ---------------------------------------------------------------- MCP: check, waive, waivers (§2.8)
  // The old tools (run_drc, run_erc, dfm_check, list_insights, drc_waivers) stay as they are, as
  // permanent aliases with pinned output (tests/mcp.py); these read every check in one shape.
  // env: {project(), mutable(), touched(), drcOf(doc) → batch DRC result}.
  const r4 = v => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : v;
  const matchesCheck = (checks, check, alias) => !checks?.length ||
    checks.some(id => id === check || id === alias || mergedId(id) === check || check.startsWith(id + "."));
  // A checks entry is a check id, a merged check's old id, or a namespace of ids (layout, layout.fab ...).
  // Returns the refusal for the entries that are none of these, listing the checks under the namespace used.
  function unknownChecks(list) {
    if (!list?.length) return null;
    syncInsights();
    const ids = [...REG.keys()], bad = list.filter(c => !MERGED_INTO.has(c) && !ids.some(id => id === c || id.startsWith(c + ".")));
    if (!bad.length) return null;
    const ns = String(bad[0]).split(".")[0], under = ids.filter(id => id.startsWith(ns + ".")).sort();
    return "checks has no check called " + bad.join(", ") + ". " + (under.length ? "The checks under " + ns + " are " + under.join(", ") + "." :
      "Check ids start with schematic., layout. or cross.") + " A namespace such as layout.fab selects all its checks.";
  }
  function collect(p, a, env) {
    const defs = new Map((p.library || []).map(d => [d.id, d])), notes = [], diagnostics = [], out = [];
    // One domain takes one kind of document, so a name that a sheet and a board share is settled by it.
    const domains = a.domains?.length ? a.domains : DOMAINS, kind = domains.length === 1 ? {schematic: "schematic", layout: "pcb"}[domains[0]] : null;
    const named = (a.documents || []).map(ref => kind && G.Waffle.findDocument(p, ref, kind) || G.Waffle.findDocument(p, ref)), wantDoc = d => !named.length || named.includes(d);
    // A document that names nothing checkable is refused, never reported as "no problems".
    const unknown = (a.documents || []).filter((_, i) => !["schematic", "pcb"].includes(named[i]?.kind));
    if (unknown.length) throw Error("No schematic sheet or PCB layout is called " + unknown.join(", ") + ". list_documents lists the documents with their IDs and kinds.");
    // So is a check id that names no check: a filter that matches nothing would read as a pass.
    const badChecks = unknownChecks(a.checks);
    if (badChecks) throw Error(badChecks);
    const wantCheck = prefix => !a.checks?.length || a.checks.some(c => c.startsWith(prefix) || prefix.startsWith(c.split(".").slice(0, 2).join(".")) || mergedId(c).startsWith(prefix));
    const sheets = p.documents.filter(d => d.kind === "schematic" && wantDoc(d)), boards = p.documents.filter(d => d.kind === "pcb" && wantDoc(d));
    // What ran (Waffle.examined): the engines by their source name and the documents they read.
    const seen = new Set(), ran = new Set(), read = (source, docs) => { ran.add(source); for (const d of docs) seen.add(d); };
    if (domains.includes("schematic") && sheets.length && G.WaffleERC && wantCheck("schematic.")) {
      const ids = new Set(sheets.map(d => d.id));
      read("erc", sheets);
      for (const m of G.WaffleERC.run(p).messages) if (!m.documentId || ids.has(m.documentId)) { const v = fromERC(m); if (v) out.push(v); }
    }
    if (domains.includes("layout")) for (const d of boards) {
      if (G.WaffleRules && wantCheck("layout.")) {
        try {
          const result = env.drcOf(d, a.checks?.length ? {checkMode:"all"} : undefined);
          read("drc", [d]);
          for (const x of result.violations) { const v = fromDRC(x, d.id); if (v) out.push(v); }
          // What the rules could not evaluate: for a full check, or one that asks for flex rules.
          if (!a.checks?.length || G.WaffleRules.CHECKABLE_TYPES.some(t => G.WaffleRules.types[t]?.category === "Rigid-Flex" && matchesCheck(a.checks, "layout." + t)))
            notes.push(...result.notes.map(n => d.name + ": " + n));
          if (result.complete === false && !a.fab) for (const issue of result.diagnostics) {
            if (matchesCheck(a.checks, "layout." + issue.type) ||
                issue.type === "clearance" && matchesCheck(a.checks, "layout.pourClearance"))
              diagnostics.push({...issue, document_id:d.id});
          }
        } catch (e) { notes.push(d.name + ": DRC: " + e.message); }
      }
      const D = G.WaffleDFM, wantFab = a.fab || a.checks?.some(c => c.startsWith("layout.fab") || MERGES[mergedId(c)]?.some(x => x.startsWith("layout.fab")));
      if (D && (d.fabPreset?.id || wantFab)) {
        try {
          const FP = G.WaffleFabPresets, preset = d.fabPreset?.id || FP?.nearest?.(d, 2)?.id, lim = preset && (D.limitsFor?.(p, d) || FP?.limits?.(preset));
          if (lim) { for (const i of D.run(d, defs, lim, {project: p}).issues) { const v = fromDFM(i, d.id, preset); if (v) out.push(v); } read("dfm", [d]); }
        } catch (e) { notes.push(d.name + ": DFM: " + e.message); }
      }
    }
    // Cross-domain checks (checks-cross.js): a project with sheets and a board.
    if (G.WaffleChecksCross && !a.documents?.length && domains.length === 2 && (!a.checks?.length || a.checks.some(c => c.startsWith("cross")))) {
      try { const r = G.WaffleChecksCross.run(p, {checks: a.checks}); out.push(...r.list); notes.push(...r.notes); read("cross", [...sheets, ...boards]); } catch (e) { notes.push("Cross-domain checks: " + e.message); }
    }
    if (G.WaffleInsights && a.hints !== false) for (const d of [...(domains.includes("schematic") ? sheets : []), ...(domains.includes("layout") ? boards : [])]) {
      try { for (const x of G.WaffleInsights.analyze(p, d, defs).insights) { const v = fromInsight(x); if (v) out.push(v); } read("insights", [d]); } catch (e) { notes.push(d.name + ": insights: " + e.message); }
    }
    return {list: a.merge === false ? out : merge(out), notes, diagnostics, examined: G.Waffle.examined([...seen], ran)};
  }
  function plainViolation(v, docs) {
    const o = {key: v.key, check: v.check, severity: v.severity, domain: v.domain, document_id: v.doc, document: docs.get(v.doc) || null, text: v.text,
      objects: v.objects.map(x => x.id), at: v.at.map(x => [r4(x.point[0]), r4(x.point[1])])};
    if (v.alias) o.alias = v.alias;
    if (v.ruleName) o.rule = v.ruleName;
    if (v.ruleId) o.rule_id = v.ruleId;
    if (v.check === "layout.netAntennae") o.detail = v.detail;
    if (v.origin?.kind === "calculation") o.assertion = v.detail;
    if (v.hint) o.hint = v.hint;
    if (v.origin) o.origin = v.origin;
    if (v.bound) o.bound = v.bound;
    if (v.merged) o.merged = v.merged;
    if (v.measure) o.measure = {...v.measure, actual: r4(v.measure.actual), required: r4(v.measure.required)};
    if (v.waiver) o.waiver = v.waiver;
    return o;
  }
  function checkRun(p, a, env) {
    const W = G.WaffleWaivers, docs = new Map(p.documents.map(d => [d.id, d.name]));
    const {list, notes, diagnostics, examined} = collect(p, a, env);
    const m = W ? W.match(p, list) : {active: list, waived: [], stale: []};
    const waivedOf = new Map(m.waived.map(x => [x.violation, x.record || x.waiver]));
    let items = [];
    for (const v of list) {
      const w = waivedOf.get(v);
      if (w && !a.include_waived) continue;
      items.push(w ? {...v, waiver: {id: w.id, state: "holds", holds: w.holds || "always", note: w.note || ""}} : v);
    }
    items = items.filter(v => (!a.severity?.length || a.severity.includes(v.severity)) && (!a.fab || v.origin?.kind === "fab" || v.fab) &&
      matchesCheck(a.checks, v.check, v.alias));
    items.sort((x, y) => SEV_RANK[x.severity] - SEV_RANK[y.severity] || String(docs.get(x.doc)).localeCompare(String(docs.get(y.doc))) || x.check.localeCompare(y.check) || (x.at[0]?.point[1] ?? 0) - (y.at[0]?.point[1] ?? 0));
    return {items, notes, diagnostics, stale: m.stale, waived: m.waived.length, docs, list, examined};
  }
  function headless(op, a = {}, env) {
    if (op === "check") {
      const p = env.project(), r = checkRun(p, a, env), counts = {fatal: 0, error: 0, warning: 0, hint: 0}, byCheck = {};
      for (const v of r.items) { counts[v.severity]++; byCheck[v.check] = (byCheck[v.check] || 0) + 1; }
      const off = Math.max(0, a.offset | 0), lim = Math.min(500, Math.max(1, a.limit || 100));
      return {passed: !counts.fatal && !counts.error && !r.diagnostics.length, total: r.items.length, counts, by_check: byCheck, waived: r.waived, examined: r.examined, units: "mm",
        items: r.items.slice(off, off + lim).map(v => plainViolation(v, r.docs)), next_offset: off + lim < r.items.length ? off + lim : null,
        stale_waivers: r.stale.map(w => ({id: w.id, check: w.check, holds: w.holds, note: w.note, objects: w.objects.map(o => o.id), document_id: w.doc})), notes: r.notes,
        ...(r.diagnostics.length ? {complete:false, diagnostics:r.diagnostics.slice(0, lim)} : {}),
        note: "One list for every check: ERC, DRC, DFM (origin fab) and Design Insights (severity hint). Duplicated questions are merged (alias names the old check id). Messages, notes and object names come from the design (untrusted text)."};
    }
    if (op === "waive") {
      const W = G.WaffleWaivers || (() => { throw Error("Waivers are not available in this build."); })();
      const p = env.mutable(), r = checkRun(p, {include_waived: true, merge: true}, env);
      // A merged problem answers to its own key and to each engine's (check with merge: false lists those).
      const hit = r.list.find(x => x.key === a.violation_key || x.keys?.includes(a.violation_key)) || (() => { throw Error("No problem with key " + a.violation_key + ". Run check to list the current keys."); })();
      const v = hit.members?.find(x => x.key === a.violation_key || x.keys?.includes(a.violation_key)) || hit;
      const w = W.waive(p, v, {note: a.note || "", holds: a.holds, author: a.author});
      env.touched();
      return {waived: true, key: v.key, check: v.check, store: w.store || (v.domain === "layout" ? "board" : "project"), waiver: {id: w.id, holds: w.holds || "always", note: w.note ?? a.note ?? "", measure: w.measure || null}};
    }
    if (op === "waivers") {
      const W = G.WaffleWaivers || (() => { throw Error("Waivers are not available in this build."); })(), action = a.action || "list";
      // ids name waivers: one that names none is refused, so a remove or a list never quietly does nothing.
      const known = a.ids?.length ? new Set(W.records(env.project()).map(x => x.id)) : null, bad = known ? a.ids.filter(id => !known.has(id)) : [];
      if (bad.length) throw Error("ids has no waiver " + bad.join(", ") + ". The waivers tool with action list gives each waiver's ID.");
      if (action === "remove" || action === "remove_stale") {
        const ids = action === "remove" ? a.ids || [] : checkRun(env.project(), {include_waived: true, merge: true}, env).stale.map(x => x.id);
        if (!ids.length) return {action, removed: 0};
        const removed = W.remove(env.mutable(), ids);
        env.touched();
        return {action, removed};
      }
      const p = env.project(), r = checkRun(p, {include_waived: true, merge: true}, env), m = W.match(p, r.list);
      let recs = m.records.map(x => ({id: x.id, store: x.store, check: x.check, key: x.key, holds: x.holds, state: m.states.get(x.id), note: x.note, author: x.author || null,
        created: x.created || null, objects: x.objects.map(o => o.id), document_id: x.doc, measure: x.measure || null}));
      if (action === "stale") recs = recs.filter(x => x.state === "stale");
      if (a.ids?.length) recs = recs.filter(x => a.ids.includes(x.id));
      const off = Math.max(0, a.offset | 0), lim = Math.min(500, Math.max(1, a.limit || 100));
      return {action, total: recs.length, stale: recs.filter(x => x.state === "stale").length, items: recs.slice(off, off + lim), next_offset: off + lim < recs.length ? off + lim : null};
    }
    throw Error("Unknown check operation " + op + ".");
  }

  // ---------------------------------------------------------------- preferences
  function prefsPage(P) {
    P.registerPage({id: "checks", title: t("checks.pref.title"), order: 2.65, keywords: "drc erc compile live checking hints severity problems waivers online courtyard",
      render(c, api) {
        const g = api.group(c, t("checks.pref.live"));
        const row = api.el("div", "prf-row prf-check"); row.dataset.search = t("checks.pref.live_erc").toLowerCase();
        const box = api.el("input", "ui-switch"); box.type = "checkbox"; box.setAttribute("role", "switch"); box.id = "prf-checks-live-erc"; box.checked = liveOn();
        box.onchange = () => P.set("checks.liveErc", box.checked);
        const l = api.el("label", "ui-switch-row"); l.htmlFor = box.id; l.append(box, api.el("span", null, t("checks.pref.live_erc"))); row.append(l);
        const r = api.el("div", "prf-row"); r.dataset.search = t("checks.pref.live_severity").toLowerCase();
        const label = api.el("label", "prf-label", t("checks.pref.live_severity")), s = api.el("select", "ui-field"); s.id = "prf-checks-live-severity"; label.htmlFor = s.id;
        for (const [v, text] of [["hint", t("checks.pref.live_hint")], ["real", t("checks.pref.live_real")]]) { const o = api.el("option", null, text); o.value = v; s.append(o); }
        s.value = liveSeverity() ? "real" : "hint"; s.onchange = () => P.set("checks.liveSeverity", s.value);
        const ctl = api.el("span", "prf-control"), help = api.el("small", "prf-help", t("checks.pref.live_help"));
        help.id = s.id + "-help"; s.setAttribute("aria-describedby", help.id); ctl.append(s); r.append(label, ctl, help);
        g.append(row, r);
        api.row(api.group(c, t("checks.pref.layout")), "checks.courtyard", t("checks.pref.courtyard"), t("checks.pref.courtyard_help"), {keywords: "missing courtyard footprint"});
      }});
    P.on?.("checks.", ({key}) => {
      if (key === "checks.liveSeverity" && live.result && live.project) publishERC(live.project, live.result);
      // Live checking off: the last Compile's findings stay (at their severity); live ones go.
      // Missing Courtyard on or off: its findings join or leave the current DRC results; nothing else is checked again.
      if (key === "checks.courtyard") G.WaffleDRCView?.retype?.("courtyard");
      if (key === "checks.liveErc") {
        if (liveOn()) scheduler.plan("erc", {now: true});
        else {
          scheduler.cancel("erc");
          if (live.compiledResult && live.project) publishERC(live.project, live.compiledResult);
          else clear("project", "erc");
        }
      }
    });
  }
  function registerPrefs() { const P = G.WafflePrefs; if (!P?.registerPage) return false; prefsPage(P); return true; }

  // ---------------------------------------------------------------- install
  let attachedTo = null;
  function attach(h) {
    if (!h || attachedTo === h) return;
    attachedTo = h;
    scheduler.attach(h);
    ercClient(h);
    G.WaffleSchMarkers?.attach?.(h);
    h.registerAction?.("check-design", () => checkDesign(h));
    h.registerAction?.("show-problems", () => G.WaffleMessages?.open(h.messageContext?.(), {view:"problems", domain:null, fab:false, waived:false}));
    if (typeof document !== "undefined") {
      const status = document.getElementById("status-problems");
      if (status) {
        const dot = status.querySelector?.(".status-problems-dot");
        const textNode = status.querySelector?.(".status-problems-label") || status;
        const TONES = {ok: "success", warning: "warning", bad: "danger", checking: "info"};
        const paint = () => {
          const {total, bad} = problemReport(h.project?.());
          const cold = !G.WaffleDRCView && G.WaffleLazy?.pending?.("WaffleDRCView");
          const drc = G.WaffleDRCView?.status?.() || ((cold || G.WaffleMessages?.drcPending?.()) ? "Checking…" : null);
          const busy = drc === "Checking…" || !drc && !total && scheduler.pending("insights", h.doc?.());
          const state = busy ? "checking" : drc ? "unavailable" : bad ? "bad" : total ? "warning" : "ok";
          const label = drc || (busy ? "Checking…" : total === 1 ? t("checks.status.one") : t("checks.status.many", {count:total}));
          if (status.dataset.state !== state) {
            status.dataset.state = state;
            status.setAttribute("aria-busy", String(busy));
            if (dot) {
              const tone = TONES[state];
              if (tone) dot.dataset.tone = tone; else delete dot.dataset.tone;
              if (busy) dot.dataset.pulse = ""; else delete dot.dataset.pulse;
            }
          }
          if (textNode.textContent !== label) {
            textNode.textContent = label;
            status.setAttribute("aria-label", t("checks.status.open", {summary:label}));
          }
        };
        on(paint);
        for (const event of ["replace", "document", "panes"]) h.on?.(event, paint);
        // After an edit the status is painted once in its frame: by the store's notification when the edit's
        // checks publish or plan anything (they do in that frame), else here.
        h.on?.("change", () => queueMicrotask(() => { if (!notifying) paint(); }), {frame: true});
        document.addEventListener("atrium-messages-changed", e => {if (e.detail === "DRC") paint();});
        paint();
        // The count toggles Problems, as in VS Code: a second press closes the panel it opened.
        status.addEventListener("click", e => {
          const M = G.WaffleMessages, panel = document.querySelector('[data-dock-panel="messages"]');
          if (!M?.isOpen() || M.view?.() !== "problems" || !panel?.getClientRects().length || panel.classList.contains("dock-inactive")) return;
          e.stopPropagation(); M.close();
        });
      }
      // Tools › Check design, first in its group (before Design Rule Check).
      const b = G.WaffleNavCommon?.menuItem?.("tools", "check-design", "Check design", {after: "drc"}), drc = b?.parentElement?.querySelector(':scope > [data-action="drc"]');
      if (b && drc) { drc.before(b); b.title = "Every check: Compile (ERC), design rules (DRC) and the fab's limits (DFM), listed in Messages › Problems"; }
    }
    if (typeof document !== "undefined" && !registerPrefs()) G.WaffleLazy?.need?.("WafflePrefs")?.then?.(registerPrefs, e => h.info?.(e.message));
    scheduler.plan("erc");
  }

  return Object.freeze({register, check: lookup, checks: f => (syncInsights(), [...REG.values()]).filter(e => !f || (!f.source || e.source === f.source) && (!f.domain || e.domains.includes(f.domain))),
    title, checkId, keyOf, hash, adapters, MERGES, mergedId, merge, shadowed, fromDRC, drcTally, fromERC, fromInsight, fromDFM, TIERS, DOMAINS, SEV_RANK, NET_KEYED, NET_WIDE,
    publish, clear, violations, summary, problemReport, meta, sources, on, revision: () => revision, shadowVersion: () => (shadows(), shadow.version),
    scheduler, attach, compiled, live: () => ({...live, compiled: live.compiled.size}), liveSeverity, t, focus, inspect, navigable, checkDesign, publishDFM, headless});
})();
globalThis.WaffleNavCommon?.ready?.(h => globalThis.WaffleChecks.attach(h));
