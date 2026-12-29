"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Constraint Manager (Design › Constraint manager…), after Allegro's Constraint Manager:
// one spreadsheet of every net, net class, differential pair and matched group with its
// constraints, the actual values and live pass/fail; a Physical sheet (width and via
// limits per class or layer), a Spacing sheet (class-to-class clearance matrix) and the
// DFA package spacing matrix (dfa.js).
//
// Constraints are the board's design rules (rules.js, version 2): a cell edit writes a rule
// scoped to that row (Net, Net class, Differential pair, Layer…), creating an override rule
// at the top priority when the row has none of its own. Each edit is one undo step.
//
// ECSet-style templates: a template is a net class (or differential pair class) whose
// rules are marked "ECSet template". Create one from a net or pair (its effective
// constraints are copied into class rules) and apply it to many nets or pairs (they join
// the class). Templates live in the rules file, so DRC, routers and MCP see them as rules.
//
// Performance: one pass over the board builds a per-net index; per-row metrics (length,
// delay, width range, vias, impedance, coupling) are computed only for rows that are
// painted, sorted or exported, and cached per board revision.
//
// API (pure, DOM-free):
//   WaffleConstraints.model(project, doc, defs, {revision}) -> M
//   M.rows(tab) -> [row];  M.metrics(tab, row) -> {cells, fails, status}
//   WaffleConstraints.COLUMNS[tab]; setCell(set, tab, row, key, value, M, unit) (mutates a rules set)
//   WaffleConstraints.templates(set) / createTemplate(set, name, from, M) / applyTemplate(set, name, members)
//   WaffleConstraints.csv(M, tab, {keys, rows}); headless(args, host) (MCP `constraints`)
// The Constraint manager tool is constraints-view.js (WaffleConstraintsView.open(ctx)).
globalThis.WaffleConstraints = (() => {
  const R = () => globalThis.WaffleRules || fail("Design rules are not loaded.");
  const fail = m => { throw Error(m); };
  const EPS = 1e-6, C0 = 0.299792458, DK = 4.2, MARK = "ECSet template";
  const clone = v => JSON.parse(JSON.stringify(v));
  const plain = o => o !== null && typeof o === "object" && !Array.isArray(o);
  const tokens = s => String(s ?? "").match(/\d+|\D+/g) || [];
  function natural(a, b) {
    const x = tokens(a), y = tokens(b);
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const p = x[i], q = y[i], pd = /^\d/.test(p), qd = /^\d/.test(q);
      if (pd && qd) { const d = Number(p) - Number(q); if (d) return d; }
      else if (p !== q) { const m = p.toLowerCase(), n = q.toLowerCase(); if (m !== n) return m < n ? -1 : 1; }
    }
    return x.length - y.length;
  }
  const r4 = v => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const copperIndex = l => l === "Top" ? 0 : l === "Bottom" ? 127 : (/^Inner (\d+)$/.exec(l || "") || [])[1] ? +/^Inner (\d+)$/.exec(l)[1] : null;

  // ------------------------------------------------------------------ columns
  // kind: text | len (mm) | num | ps | ohm | status. edit: [rule type, field] for an editable constraint.
  // actual: true for measured values. heavy: computed per visible row only.
  const col = (key, label, kind, extra = {}) => ({key, label, kind, ...extra});
  const eCol = (key, label, kind, type, field) => col(key, label, kind, {edit: [type, field]});
  const SCOPE_COLS = [col("name", "Scope", "text"), col("status", "Status", "status"), col("scopeKind", "Kind", "text")];
  const RULE_TABS = new Set(["mask", "plane", "manufacturing", "returnPath", "creepage"]);
  const isNumCol = c => c.kind === "len" || c.kind === "num" || c.kind === "ps" || c.kind === "ohm" || c.key === "widthActual"; // a range, in text
  const COLUMNS = {
    nets: [col("name", "Net", "text"), col("status", "Status", "status"), col("classes", "Net classes", "text"), col("pair", "Diff pair", "text"),
      col("widthMin", "Width min", "len", {edit: ["width", "min"]}), col("widthMax", "Width max", "len", {edit: ["width", "max"]}),
      col("widthActual", "Width actual", "text", {actual: true}),
      col("lengthMin", "Length min", "len", {edit: ["length", "min"]}), col("lengthMax", "Length max", "len", {edit: ["length", "max"]}),
      col("length", "Length", "len", {actual: true}), col("delayMin", "Delay min", "ps", {edit: ["delay", "min"]}), col("delayMax", "Delay max", "ps", {edit: ["delay", "max"]}),
      col("delay", "Delay", "ps", {actual: true}), col("vias", "Vias", "num", {actual: true}),
      col("clearance", "Clearance", "len", {edit: ["clearance", "gap"]}), col("profile", "Z profile", "text", {edit: ["width", "impedanceProfile"]}),
      col("zTarget", "Z target", "text"), col("z", "Z achieved", "ohm", {actual: true, heavy: true}), col("rules", "Rules", "text", {hidden: true})],
    classes: [col("name", "Net class", "text"), col("status", "Status", "status"), col("members", "Nets", "num"), col("failing", "Failing nets", "num", {actual: true}),
      col("template", "Template", "text"),
      col("widthMin", "Width min", "len", {edit: ["width", "min"]}), col("widthMax", "Width max", "len", {edit: ["width", "max"]}),
      col("lengthMin", "Length min", "len", {edit: ["length", "min"]}), col("lengthMax", "Length max", "len", {edit: ["length", "max"]}),
      col("tolerance", "Match tolerance", "len", {edit: ["matchedLengths", "tolerance"]}),
      col("clearance", "Clearance", "len", {edit: ["clearance", "gap"]}), col("profile", "Z profile", "text", {edit: ["width", "impedanceProfile"]}),
      col("longest", "Longest", "len", {actual: true}), col("spread", "Length spread", "len", {actual: true})],
    // Signals and tags (signals.js): constraints scoped InSignal('…') / HasTag('…'), measured over their nets.
    signals: [col("name", "Signal", "text"), col("status", "Status", "status"), col("kind", "Kind", "text"), col("members", "Nets", "num"), col("tags", "Tags", "text"),
      col("failing", "Failing nets", "num", {actual: true}),
      col("widthMin", "Width min", "len", {edit: ["width", "min"]}), col("widthMax", "Width max", "len", {edit: ["width", "max"]}),
      col("lengthMin", "Length min", "len", {edit: ["length", "min"]}), col("lengthMax", "Length max", "len", {edit: ["length", "max"]}),
      col("tolerance", "Match tolerance", "len", {edit: ["matchedLengths", "tolerance"]}),
      col("clearance", "Clearance", "len", {edit: ["clearance", "gap"]}), col("profile", "Z profile", "text", {edit: ["width", "impedanceProfile"]}),
      col("longest", "Longest", "len", {actual: true}), col("spread", "Length spread", "len", {actual: true}), col("list", "Member nets", "text", {hidden: true})],
    tags: [col("name", "Tag", "text"), col("status", "Status", "status"), col("roles", "Roles", "text"), col("members", "Nets", "num"),
      col("failing", "Failing nets", "num", {actual: true}),
      col("widthMin", "Width min", "len", {edit: ["width", "min"]}), col("widthMax", "Width max", "len", {edit: ["width", "max"]}),
      col("lengthMin", "Length min", "len", {edit: ["length", "min"]}), col("lengthMax", "Length max", "len", {edit: ["length", "max"]}),
      col("tolerance", "Match tolerance", "len", {edit: ["matchedLengths", "tolerance"]}),
      col("clearance", "Clearance", "len", {edit: ["clearance", "gap"]}), col("profile", "Z profile", "text", {edit: ["width", "impedanceProfile"]}),
      col("longest", "Longest", "len", {actual: true}), col("spread", "Length spread", "len", {actual: true}), col("list", "Member nets", "text", {hidden: true})],
    pairs: [col("name", "Diff pair", "text"), col("status", "Status", "status"), col("positive", "Positive", "text"), col("negative", "Negative", "text"), col("classes", "Pair classes", "text"),
      col("widthMin", "Width min", "len", {edit: ["diffPairsRouting", "widthMin"]}), col("widthMax", "Width max", "len", {edit: ["diffPairsRouting", "widthMax"]}),
      col("gapMin", "Gap min", "len", {edit: ["diffPairsRouting", "gapMin"]}), col("gapMax", "Gap max", "len", {edit: ["diffPairsRouting", "gapMax"]}),
      col("gapActual", "Gap actual", "len", {actual: true, heavy: true}),
      col("maxUncoupled", "Max uncoupled", "len", {edit: ["diffPairsRouting", "maxUncoupled"]}), col("uncoupled", "Uncoupled", "len", {actual: true, heavy: true}),
      col("skewMax", "Max skew", "len", {edit: ["matchedLengths", "pairTolerance"]}), col("skew", "Skew", "len", {actual: true}),
      col("lengthP", "Length +", "len", {actual: true}), col("lengthN", "Length −", "len", {actual: true}), col("delaySkew", "Delay skew", "ps", {actual: true}),
      col("vias", "Vias", "num", {actual: true}), col("profile", "Z profile", "text", {edit: ["diffPairsRouting", "impedanceProfile"]}),
      col("zTarget", "Zdiff target", "text"), col("z", "Zdiff achieved", "ohm", {actual: true, heavy: true})],
    groups: [col("name", "Group", "text"), col("status", "Status", "status"), col("kind", "Kind", "text"), col("members", "Members", "num"),
      col("tolerance", "Tolerance", "len", {edit: ["matchedLengths", "tolerance"]}), col("pairTolerance", "Pair tolerance", "len", {edit: ["matchedLengths", "pairTolerance"]}),
      col("target", "Target", "len", {actual: true}), col("longest", "Longest", "len", {actual: true}), col("shortest", "Shortest", "len", {actual: true}),
      col("spread", "Spread", "len", {actual: true}), col("delaySpread", "Delay spread", "ps", {actual: true}), col("delayTarget", "Delay target", "ps", {actual: true}), col("worstSkew", "Worst pair skew", "len", {actual: true}),
      col("failing", "Failing", "num", {actual: true}), col("list", "Member nets", "text", {hidden: true})],
    // hs: xSignals (xsignals.js) and automatic series-part paths (length-tuning.js seriesXSignal).
    xsignals: [col("name", "xSignal", "text"), col("status", "Status", "status"), col("source", "Kind", "text"), col("classes", "Classes", "text"),
      col("from", "From", "text"), col("to", "To", "text"), col("through", "Through", "text"), col("nets", "Nets", "text"),
      col("length", "Path length", "len", {actual: true, heavy: true}), col("series", "Series parts", "len", {actual: true, heavy: true}), col("delay", "Delay", "ps", {actual: true, heavy: true}),
      col("group", "Match group", "text", {heavy: true}), col("target", "Target", "len", {actual: true, heavy: true}), col("delta", "Δ target", "len", {actual: true, heavy: true}),
      col("topology", "Topology", "choice", {edit: ["routingTopology", "topology"]}), col("maxStub", "Max stub", "len", {edit: ["routingTopology", "maxStub"]})],
    physical: [...SCOPE_COLS,
      col("widthMin", "Width min", "len", {edit: ["width", "min"]}), col("widthPref", "Width preferred", "len", {edit: ["width", "preferred"]}), col("widthMax", "Width max", "len", {edit: ["width", "max"]}),
      col("profile", "Z profile", "text", {edit: ["width", "impedanceProfile"]}),
      col("viaMin", "Via dia min", "len", {edit: ["viaStyle", "diameterMin"]}), col("viaPref", "Via dia preferred", "len", {edit: ["viaStyle", "diameterPreferred"]}), col("viaMax", "Via dia max", "len", {edit: ["viaStyle", "diameterMax"]}),
      col("holeMin", "Via hole min", "len", {edit: ["viaStyle", "holeMin"]}), col("holePref", "Via hole preferred", "len", {edit: ["viaStyle", "holePreferred"]}), col("holeMax", "Via hole max", "len", {edit: ["viaStyle", "holeMax"]}),
      col("tracks", "Tracks", "num", {actual: true, heavy: true}), col("narrowest", "Narrowest", "len", {actual: true, heavy: true}), col("widest", "Widest", "len", {actual: true, heavy: true}),
      col("viaCount", "Vias", "num", {actual: true, heavy: true}), col("violations", "Violations", "num", {actual: true, heavy: true})],
    mask: [...SCOPE_COLS,
      eCol("solderMaskExp", "Solder mask exp", "len", "solderMask", "expansion"), eCol("tentTop", "Tent top", "bool", "solderMask", "tentTop"),
      eCol("tentBottom", "Tent bottom", "bool", "solderMask", "tentBottom"), eCol("pasteMaskExp", "Paste mask exp", "len", "pasteMask", "expansion"),
      eCol("maskSliver", "Min mask sliver", "len", "solderMaskSliver", "min")],
    plane: [...SCOPE_COLS,
      eCol("connectStyle", "Connect style", "choice", "polygonConnect", "style"), eCol("conductorWidth", "Spoke width", "len", "polygonConnect", "conductorWidth"),
      eCol("entries", "Conductors", "choice", "polygonConnect", "entries"), eCol("angle", "Angle", "choice", "polygonConnect", "angle"),
      eCol("airGap", "Air gap", "len", "polygonConnect", "airGap"), eCol("minEntries", "Min spokes", "num", "polygonConnect", "minEntries")],
    manufacturing: [...SCOPE_COLS,
      eCol("annularRing", "Annular ring", "len", "annularRing", "min"), eCol("holeMin", "Hole min", "len", "holeSize", "min"), eCol("holeMax", "Hole max", "len", "holeSize", "max"),
      eCol("holeToHole", "Hole to hole", "len", "holeToHole", "gap"), eCol("boardEdge", "Board outline", "len", "boardOutlineClearance", "gap"),
      eCol("silkToMask", "Silk to mask", "len", "silkToMask", "gap"), eCol("silkToSilk", "Silk to silk", "len", "silkToSilk", "gap"),
      eCol("maskSliver", "Mask sliver", "len", "solderMaskSliver", "min"), eCol("smtCorner", "SMD to corner", "len", "smtToCorner", "min"),
      eCol("smtPlane", "SMD to plane", "len", "smtToPlane", "max"), eCol("smtNeck", "SMD neck-down %", "num", "smtNeckDown", "minPercent"),
      eCol("acuteAngle", "Acute angle °", "num", "acuteAngle", "minAngle"), eCol("viasUnderSmd", "Vias under SMD", "bool", "viasUnderSmd", "allowed"),
      eCol("viaCountMax", "Max vias", "num", "viaCount", "max"), eCol("sameNetGap", "Same-net gap", "len", "sameNetClearance", "gap")],
    returnPath: [...SCOPE_COLS,
      eCol("voids", "Check voids", "bool", "returnPath", "voids"), eCol("splits", "Check splits", "bool", "returnPath", "splits"),
      eCol("layerChange", "Layer change stitch", "bool", "returnPath", "layerChange"), eCol("stitchDist", "Stitch via dist", "len", "returnPath", "distance"),
      eCol("capDist", "Stitch cap dist", "len", "returnPath", "capDistance"), eCol("minVoid", "Min void", "len", "returnPath", "minVoid"),
      eCol("returnViaDist", "Return via dist", "len", "returnPathVia", "distance")],
    creepage: [...SCOPE_COLS, col("voltage", "Voltage", "text", {actual: true}),
      eCol("standard", "Standard", "choice", "creepage", "standard"), eCol("pollution", "Pollution", "choice", "creepage", "pollution"),
      eCol("material", "Material group", "choice", "creepage", "material"), eCol("overvoltage", "Overvoltage cat", "choice", "creepage", "overvoltage"),
      eCol("mainsInsulation", "Mains insulation", "choice", "creepage", "mainsInsulation"), eCol("threshold", "Check from (V)", "num", "creepage", "threshold")]
  };
  const TABS = [
    ["nets", "Nets"], ["signals", "Signals"], ["classes", "Net classes"], ["tags", "Tags"],
    ["pairs", "Differential pairs"], ["groups", "Matched groups"], ["xsignals", "xSignals"],
    ["physical", "Physical"], ["spacing", "Spacing"],
    ["mask", "Mask"], ["plane", "Plane"], ["manufacturing", "Manufacturing"], ["returnPath", "Return path"], ["creepage", "Creepage"],
    ["dfa", "DFA"]
  ];

  // ------------------------------------------------------------------ board index
  // One pass: per net its tracks (layer, width, length), vias and items.
  function buildIndex(doc) {
    const nets = new Map(), all = {tracks: [], vias: []};
    const entry = n => { let e = nets.get(n); if (!e) nets.set(n, e = {tracks: [], vias: [], ids: [], pins: 0}); return e; };
    for (const i of doc.items || []) {
      if (i.kind === "track" && Array.isArray(i.points) && copperIndex(i.layer || "Top") != null) {
        let len = 0; for (let k = 1; k < i.points.length; k++) len += Math.hypot(i.points[k][0] - i.points[k - 1][0], i.points[k][1] - i.points[k - 1][1]);
        const t = {id: i.id, net: i.net || "", layer: i.layer || "Top", width: i.width, points: i.points, len};
        all.tracks.push(t);
        if (i.net) { const e = entry(i.net); e.tracks.push(t); e.ids.push(i.id); }
      } else if (i.kind === "via") {
        const v = {id: i.id, net: i.net || "", diameter: i.diameter, drill: i.drill, from: i.fromLayer, to: i.toLayer};
        all.vias.push(v);
        if (i.net) { const e = entry(i.net); e.vias.push(v); e.ids.push(i.id); }
      } else if (i.kind === "part") { for (const n of Object.values(i.pinNets || {})) if (n) entry(n).pins++; }
      else if (i.net && (i.kind === "pad" || i.kind === "polygon")) entry(i.net).ids.push(i.id);
    }
    return {nets, all};
  }

  // Schematic net index when managing constraints without a PCB layout.
  function buildSchematicIndex(project, defs) {
    const nets = new Map(), all = {tracks: [], vias: []};
    const entry = n => { let e = nets.get(n); if (!e) nets.set(n, e = {tracks: [], vias: [], ids: [], byDoc: new Map(), pins: 0}); return e; };
    const addItem = (net, docId, id) => {
      if (!net || !docId || !id) return;
      const byDoc = entry(net).byDoc;
      let s = byDoc.get(docId); if (!s) byDoc.set(docId, s = new Set());
      s.add(id);
    };
    const H = globalThis.WaffleHierarchy, A = globalThis.Waffle, SO = globalThis.WaffleSchObjects;
    let hier = null;
    try { hier = (H?.compileCached ?? H?.compile)?.(project, {defs, publish: false}) || null; } catch { hier = null; }
    if (hier) {
      for (const n of hier.nets || []) if (n.name) {
        const e = entry(n.name);
        for (const x of n.pins || []) { e.pins++; addItem(n.name, x.doc.id, x.part.id); }
        for (const {inst, net: local} of n.local || []) {
          for (const w of local.wires || []) addItem(n.name, inst.doc.id, w.id);
          for (const src of local.sources || []) if (src.item?.id) addItem(n.name, inst.doc.id, src.item.id);
        }
      }
    } else if (A?.sheetNets || A?.connectivity) {
      for (const s of (project?.documents || []).filter(d => d?.kind === "schematic")) {
        let g = null; try { g = (A.sheetNets ? A.sheetNets(project, s, defs) : A.connectivity(s, defs)) || null; } catch { g = null; }
        if (!g) continue;
        const masked = SO?.maskedIds?.(s, defs);
        for (const [k, net] of g.byPin || []) { entry(net).pins++; addItem(net, s.id, k.slice(0, k.indexOf("/"))); }
        for (const [wid, net] of g.byWire || []) addItem(net, s.id, wid);
        for (const i of s.items || []) if (!masked?.has(i.id) && A.isNetTag(i)) {const net = A.itemNet(s, i, () => g); if (net) addItem(net, s.id, i.id);}
      }
    }
    return {nets, all};
  }

  // ------------------------------------------------------------------ model
  function model(project, doc, defs, opts = {}) {
    const hasBoard = doc?.kind === "pcb";
    const boardDoc = hasBoard ? doc : null;
    if (!hasBoard && !project?.documents?.some(d => d?.kind === "schematic")) fail("Open a schematic or PCB layout to manage constraints.");
    const Rl = R(), set = clone(Rl.effective(boardDoc, project)), q = Rl.resolver(boardDoc, {project, rules: set});
    // What a value is held to, as the check has it.
    const {least, most} = Rl.kit.judgement(boardDoc);
    const S = globalThis.WaffleStackup, I = globalThis.WaffleImpedance;
    let idx = null, lengths = null, groups = null, rowsCache = new Map();
    const metrics = new Map();
    const M = {project, doc: boardDoc, hasBoard, schematicOnly: !hasBoard, defs, set, q, revision: opts.revision ?? 0};
    M.index = () => idx ||= hasBoard ? buildIndex(boardDoc) : buildSchematicIndex(project, defs);
    M.lengths = () => lengths ||= hasBoard ? Rl.netLengths(boardDoc, defs, {match: true, ...(opts.revision != null ? {revision: opts.revision} : null), ...(project ? {project} : null)}) : new Map(); // the length engine, as the delay column (matchLength); a revision keeps its buckets
    const classMap = new Map(), pairOf = new Map(), pairClasses = new Map();
    for (const [c, nets] of Object.entries(set.netClasses || {})) for (const n of nets) { if (!classMap.has(n)) classMap.set(n, []); classMap.get(n).push(c); }
    for (const p of set.diffPairs || []) { pairOf.set(p.positive, p); pairOf.set(p.negative, p); }
    for (const [c, ps] of Object.entries(set.diffPairClasses || {})) for (const p of ps) { if (!pairClasses.has(p)) pairClasses.set(p, []); pairClasses.get(p).push(c); }
    M.classesOf = n => classMap.get(n) || [];
    M.pairOf = n => pairOf.get(n) || null;
    M.templates = () => templates(set);
    // The width limits the check holds a net's tracks to on a layer.
    const heldWidth = (net, layer) => q.trackWidth({net, layer});
    // ---- delay (ps/mm) per layer and width; vias at the outer-layer Dk.
    const factors = new Map();
    function factor(layer, width) {
      const k = layer + "|" + Math.round((width || .15) * 1e4);
      if (factors.has(k)) return factors.get(k);
      let f = null;
      try { f = S?.delay?.(doc, layer, width, defs) || null; } catch { f = null; }
      if (!(f > 0)) f = I?.delayFallback({outer: layer === "Top" || layer === "Bottom", w: width, h: .2, er: DK}).delay || Math.sqrt(DK) / C0; // WaffleImpedance's one fallback
      factors.set(k, f);
      return f;
    }
    const viaFactor = Math.sqrt(DK) / C0;
    // ---- impedance of a track (or a coupled pair with gap) from the profile geometry, else the stack geometry.
    const zCache = new Map();
    function impedance(layer, w, gap, profile) {
      if (!hasBoard) return null;
      const k = layer + "|" + r4(w) + "|" + r4(gap ?? -1) + "|" + (profile || "");
      if (zCache.has(k)) return zCache.get(k);
      let z = null;
      try {
        let geom = null;
        if (profile) { const p = S?.profileValues?.(boardDoc, profile, layer, defs); if (p && !p.error) geom = p.geom; }
        if (!geom && S && I) { const st = S.get(boardDoc, defs), g = I.geometry(st.layers, layer); if (g && g.structure !== "none") geom = {...g}; }
        if (geom && I) { const r = I.solve({...geom, w, ...(gap != null ? {s: gap} : {})}); if (r?.ok) z = gap != null ? r.zdiff ?? null : r.z; }
      } catch { z = null; }
      zCache.set(k, z);
      return z;
    }
    M.impedance = impedance;
    // ---- per-net measurements
    function netActual(net) {
      if (!hasBoard) return {length: null, vias: null, tracks: 0, wmin: null, wmax: null, layers: new Map(), delay: null, layer: null, width: null};
      const e = M.index().nets.get(net), L = M.lengths().get(net);
      const out = {length: L?.length || 0, vias: e?.vias.length || 0, tracks: e?.tracks.length || 0, wmin: null, wmax: null, layers: new Map(), delay: 0, layer: null, width: null};
      if (!e) return out;
      let best = -1;
      for (const t of e.tracks) {
        if (Number.isFinite(t.width)) { out.wmin = out.wmin == null ? t.width : Math.min(out.wmin, t.width); out.wmax = out.wmax == null ? t.width : Math.max(out.wmax, t.width); }
        const l = out.layers.get(t.layer) || {len: 0, wmin: Infinity, wmax: -Infinity};
        l.len += t.len; l.wmin = Math.min(l.wmin, t.width); l.wmax = Math.max(l.wmax, t.width); out.layers.set(t.layer, l);
        out.delay += t.len * factor(t.layer, t.width);
        if (t.len > best) { best = t.len; out.layer = t.layer; out.width = t.width; }
      }
      out.delay += (L?.viaLength || 0) * viaFactor;
      if (globalThis.WaffleTiming) { try { out.delay = WaffleTiming.netDelay(boardDoc, defs, net, {revision: M.revision, ...(project ? {project} : null)}); } catch { /* keep the estimate */ } } // same delay as DRC
      return out;
    }
    const fmtRange = (a, b) => a == null ? "—" : Math.abs(a - b) < EPS ? String(r4(a)) : r4(a) + "–" + r4(b);
    const zText = c => c?.impedance ? c.impedance.target + " Ω ±" + c.impedance.tolerance + "%" : "";
    // ---- rows
    function netNames() {
      const names = new Set(M.index().nets.keys());
      for (const n of classMap.keys()) names.add(n);
      for (const n of pairOf.keys()) names.add(n);
      return [...names].sort(natural);
    }
    M.rows = tab => {
      if (rowsCache.has(tab)) return rowsCache.get(tab);
      let rows = [];
      if (tab === "nets") rows = netNames().map(n => ({key: n, name: n, classes: M.classesOf(n).join(", "), pair: M.pairOf(n)?.name || ""}));
      else if (tab === "classes") rows = Object.keys(set.netClasses || {}).sort(natural).map(c => ({key: c, name: c, nets: set.netClasses[c], members: set.netClasses[c].length, template: isTemplate(set, "netclass", c) ? "ECSet" : ""}));
      else if (tab === "pairs") rows = (set.diffPairs || []).slice().sort((a, b) => natural(a.name, b.name)).map(p => ({key: p.name, name: p.name, positive: p.positive, negative: p.negative, classes: (pairClasses.get(p.name) || []).join(", ")}));
      else if (tab === "signals" || tab === "tags") rows = signalRows(tab);
      else if (tab === "groups") rows = groupRows();
      else if (tab === "xsignals") rows = xsRows();
      else if (tab === "physical" || RULE_TABS.has(tab)) rows = scopeRows(tab);
      rowsCache.set(tab, rows);
      return rows;
    };
    function scopeRows(tab) {
      const out = [{key: "all", name: "All", scope: {kind: "all"}, scopeKind: "All"}];
      for (const c of Object.keys(set.netClasses || {}).sort(natural))
        out.push({key: "netclass:" + c, name: c, scope: {kind: "netclass", value: c}, scopeKind: "Net class"});
      if (tab === "physical") {
        const layers = new Set(["Top", "Bottom"]);
        for (const t of M.index().all.tracks) layers.add(t.layer);
        for (const l of [...layers].sort((a, b) => copperIndex(a) - copperIndex(b)))
          out.push({key: "layer:" + l, name: Rl.layerLabel(l), layer: l, scope: {kind: "layer", value: l}, scopeKind: "Layer"});
        return out;
      }
      if (tab === "returnPath" || tab === "mask") {
        for (const p of (set.diffPairs || []).slice().sort((a, b) => natural(a.name, b.name)))
          out.push({key: "diffpair:" + p.name, name: p.name, scope: {kind: "diffpair", value: p.name}, scopeKind: "Diff pair"});
      }
      for (const n of netNames())
        out.push({key: "net:" + n, name: n, scope: {kind: "net", value: n}, scopeKind: "Net"});
      return out;
    }
    function groupRows() {
      const L = globalThis.WaffleLength;
      if (hasBoard && L?.evaluate) {
        try { groups = L.evaluate(boardDoc, defs, {revision: M.revision, project}); } catch { groups = null; }
      }
      if (!groups) {
        const len = M.lengths();
        groups = Rl.matchedGroups(boardDoc, {rules: set, project, ...(hasBoard ? {} : {nets: netNames()})}).map(g => {
          const members = g.nets.map(n => ({name: n, nets: [n], length: hasBoard ? (len.get(n)?.length || 0) : null, delay: 0, unrouted: !hasBoard, status: hasBoard ? "pass" : "unrouted"}));
          const longest = hasBoard ? Math.max(0, ...members.map(m => m.length)) : null;
          if (hasBoard) for (const m of members) if (longest - m.length > most(g.tolerance, EPS) + EPS) m.status = "short";
          return {key: "rule:" + g.ruleId, kind: "matched", rule: true, name: g.ruleName, tolerance: g.tolerance, pairTolerance: g.pairTolerance, withinPair: g.withinPair,
            members, pairs: g.pairs, target: longest, longest, fails: hasBoard ? members.filter(m => m.status !== "pass").length : 0};
        });
      }
      const ruleIdOf = g => g.rule ? (set.list.find(r => "rule:" + (r.id) === g.key || "rule:" + r.name === g.key) || null) : null;
      return groups.map(g => ({key: g.key, name: g.name, kind: {matched: "Matched Lengths rule", pairs: "Pair class", class: "Net class", custom: "xSignal group"}[g.kind] || g.kind,
        group: g, rule: ruleIdOf(g), members: g.members.length, list: g.members.map(m => m.name).join(", ")}));
    }
    const sigModel = () => { try { return globalThis.WaffleSignals?.model?.(project, boardDoc) || null; } catch { return null; } };
    // Signals and tags of the signal model (signals.js): each with the nets it covers.
    function signalRows(tab) {
      const SM = sigModel();
      if (!SM) return [];
      const row = (name, nets, extra) => ({key: name, name, nets, members: nets.length, list: nets.join(", "), ...extra});
      if (tab === "signals") return [...SM.signals].sort((a, b) => natural(a.name, b.name)).map(x => {
        const nets = [...SM.netsOfSignal(x.name)].sort(natural);
        return row(x.name, nets, {kind: {single: "Single-ended", diff: "Differential", bus: "Bus"}[x.kind] || x.kind, tags: x.tags.join(", "), derived: !!x.derived});
      });
      const names = new Map();
      for (const t of SM.store.tags || []) names.set(t.name.toLowerCase(), t);
      for (const n of netNames()) for (const t of SM.tagNames(n)) if (!names.has(t.toLowerCase())) names.set(t.toLowerCase(), {name: t});
      return [...names.values()].sort((a, b) => natural(a.name, b.name)).map(t => {
        const roles = t.as ? ["net", "pair", "xsignal"].filter(k => t.as[k]).map(k => ({net: "net class", pair: "pair class", xsignal: "xSignal class"})[k]) : ["net class"];
        return row(t.name, [...SM.netsOfTag(t.name)].sort(natural), {roles: roles.join(", ")});
      });
    }
    // Stored xSignals, then nets that run through a series part (automatic xSignals).
    function xsRows() {
      const X = globalThis.WaffleXSignals, L = globalThis.WaffleLength, out = [], seen = new Set();
      const row = (x, source) => ({key: source + ":" + x.name, name: x.name, xs: x, source, classes: (x.classes || []).join(", "), from: x.from.ref + "." + x.from.pin, to: x.to.ref + "." + x.to.pin,
        through: (x.through || []).join(", ") || "—", netList: x.nets || [], nets: (x.nets || []).join(" → "), scope: {kind: "net", value: (x.nets || [])[0] || ""}});
      if (!hasBoard) {
        for (const x of sigModel()?.xSignals?.() || []) out.push(row(x, "xSignal"));
        return out.sort((a, b) => natural(a.name, b.name));
      }
      for (const x of X?.list?.(boardDoc, null, project) || []) { out.push(row(x, "xSignal")); for (const n of x.nets || []) seen.add(n); }
      if (L?.seriesXSignal) for (const n of netNames()) {
        if (seen.has(n)) continue;
        let a = null; try { a = L.seriesXSignal(boardDoc, n, {defs: M.defs, revision: M.revision, project}); } catch { a = null; }
        if (!a) continue;
        for (const m of a.nets) seen.add(m);
        out.push(row(a, "Series (auto)"));
      }
      return out.sort((a, b) => natural(a.name, b.name));
    }
    function xsMetrics(row) {
      const cells = {name: row.name, source: row.source, classes: row.classes, from: row.from, to: row.to, through: row.through, nets: row.nets}, fails = new Set(), net = row.netList[0];
      const topo = net ? q("routingTopology", {net}) : null;
      if (topo) { cells.topology = topo.topology; cells.maxStub = topo.maxStub ?? null; }
      const out = finish(cells, fails, false);
      out.heavy = () => {
        if (out.heavyDone || !hasBoard) return; out.heavyDone = true;
        const L = globalThis.WaffleLength; if (!L?.xSignalLength) return;
        let r = null; try { r = L.xSignalLength(boardDoc, defs, row.xs, {revision: M.revision, project}); } catch { r = null; }
        if (r && !r.unrouted) { cells.length = r.length; cells.series = r.series ?? 0; cells.delay = r.delay; }
        if (!groups) groupRows();
        for (const g of groups || []) {
          const m = g.members.find(x => x.kind === "xsignal" && row.netList.some(n => x.nets.includes(n)));
          if (!m) continue;
          cells.group = g.name; cells.target = m.lengthTarget ?? g.target; cells.delta = m.unrouted ? null : m.delta;
          if (m.status && m.status !== "pass" && m.status !== "unrouted") { fails.add("delta"); fails.add("length"); }
          out.status = fails.size ? "fail" : "pass";
          break;
        }
      };
      return out;
    }
    // ---- metrics (cells, fails, status) per row, cached per model (one model per revision)
    M.metrics = (tab, row) => {
      const k = tab + "\u0001" + row.key;
      let m = metrics.get(k);
      if (!m) { m = compute(tab, row); metrics.set(k, m); }
      return m;
    };
    M.cached = (tab, row) => metrics.get(tab + "\u0001" + row.key) || null;
    function finish(cells, fails, checked) { return {cells, fails, status: fails.size ? "fail" : checked ? "pass" : "none"}; }
    function compute(tab, row) {
      if (tab === "nets") return netMetrics(row.name);
      if (tab === "classes") return classMetrics(row);
      if (tab === "signals" || tab === "tags") return classMetrics(row, SCOPES[tab](row));
      if (tab === "pairs") return pairMetrics(row);
      if (tab === "groups") return groupMetrics(row);
      if (tab === "xsignals") return xsMetrics(row);
      if (tab === "physical") return physicalMetrics(row);
      if (RULE_TABS.has(tab)) return sheetRuleMetrics(tab, row);
      return finish({}, new Set(), false);
    }
    let creepageVoltages = undefined;
    function formatVoltage(v) {
      if (!v) return "—";
      if (v.ground) return "0 V (GND)";
      if (v.mains) return v.ac != null ? "Mains (" + r4(v.ac) + " VAC)" : "Mains";
      if (v.ac != null && v.dc != null) return r4(v.dc) + " VDC + " + r4(v.ac) + " VAC";
      if (v.ac != null) return r4(v.ac) + " VAC";
      if (v.dc != null) return r4(v.dc) + " V";
      return "—";
    }
    function sheetRuleMetrics(tab, row) {
      const cells = {name: row.name, scopeKind: row.scopeKind}, fails = new Set(), inherited = {};
      const sample = probeFor(set, row.scope, row);
      const ownByType = new Map(), effByType = new Map();
      for (const c of COLUMNS[tab]) {
        if (!c.edit) continue;
        const [type, field] = c.edit;
        if (!Rl.types[type]) { cells[c.key] = null; continue; }
        if (!ownByType.has(type)) ownByType.set(type, ruleFor(type, row.scope));
        const ownR = ownByType.get(type);
        if (!effByType.has(type)) {
          const T = Rl.types[type];
          effByType.set(type, ownR || q(type, T.two ? {...sample, net2: type === "sameNetClearance" ? (sample.net || "") : ""} : sample));
        }
        const src = effByType.get(type);
        cells[c.key] = src?.[field] ?? null;
        inherited[c.key] = !ownR;
      }
      if (tab === "creepage" && row.scope.kind === "net") {
        if (creepageVoltages === undefined) {
          try { creepageVoltages = globalThis.WaffleCreepage?.voltages?.(project, doc, defs) || null; } catch { creepageVoltages = null; }
        }
        cells.voltage = formatVoltage(creepageVoltages?.of?.(row.scope.value));
      } else if (tab === "creepage") {
        cells.voltage = "—";
      }
      cells.inherited = inherited;
      return finish(cells, fails, false);
    }
    function netMetrics(net) {
      const a = netActual(net), cells = {}, fails = new Set();
      let checked = false;
      const layer = a.layer || "Top";
      const w = q("width", {net, layer}), len = q("length", {net}), clr = q("clearance", {net, net2: "", layer});
      cells.widthMin = w?.min ?? null; cells.widthMax = w?.max ?? null; cells.profile = w?.impedanceProfile || ""; cells.zTarget = zText(w);
      cells.widthActual = fmtRange(a.wmin, a.wmax);
      // Width: every layer the net uses against its own effective rule there.
      for (const [l, v] of a.layers) {
        const c = heldWidth(net, l);
        if (!c) continue;
        checked = true;
        if (c.min != null && v.wmin + EPS < least(c.min, EPS) || c.max != null && v.wmax - EPS > most(c.max, EPS)) fails.add("widthActual");
      }
      cells.lengthMin = len?.min ?? null; cells.lengthMax = len?.max ?? null;
      cells.length = a.length; cells.delay = a.delay; cells.vias = a.vias;
      const dl = Rl.types.delay ? q("delay", {net}) : null; cells.delayMin = dl?.min ?? null; cells.delayMax = dl?.max ?? null;
      if (hasBoard && dl && a.length > EPS) { checked = true; if (dl.min != null && a.delay + EPS < dl.min || dl.max != null && a.delay - EPS > dl.max) fails.add("delay"); }
      if (hasBoard && len) { checked = true; if (a.length + EPS < least(len.min, EPS) || len.max != null && a.length - EPS > most(len.max, EPS)) fails.add("length"); }
      cells.clearance = clr?.gap ?? null;
      if (hasBoard && w?.impedance && a.width) {
        checked = true;
        const z = impedance(layer, a.width, null, w.impedanceProfile);
        cells.z = z;
        if (z != null && Math.abs(z - w.impedance.target) > w.impedance.target * w.impedance.tolerance / 100 + 1e-9) fails.add("z");
      } else cells.z = null;
      cells.rules = [w, len, clr].filter(Boolean).map(c => c.ruleName).join(", ");
      cells.name = net; cells.classes = M.classesOf(net).join(", "); cells.pair = M.pairOf(net)?.name || "";
      const out = finish(cells, fails, checked);
      out.heavy = () => { if (hasBoard && cells.z == null && a.width && !w?.impedance) cells.z = impedance(layer, a.width, null, null); };
      out.actual = a;
      return out;
    }
    function classMetrics(row, scope = {kind: "netclass", value: row.name}) {
      const c = row.name, cells = {name: c, members: row.members, template: row.template, kind: row.kind, tags: row.tags, roles: row.roles, list: row.list}, fails = new Set();
      const w = ruleFor("width", scope), len = ruleFor("length", scope), ml = ruleFor("matchedLengths", scope), clr = ruleFor("clearance", scope);
      const shown = (r, eff, k) => r ? r[k] : eff?.[k] ?? null;
      const any = row.nets[0] || "";
      const ew = q("width", {net: any}), el = q("length", {net: any}), ec = q("clearance", {net: any, net2: ""});
      cells.widthMin = shown(w, ew, "min"); cells.widthMax = shown(w, ew, "max"); cells.profile = (w || ew)?.impedanceProfile || "";
      cells.lengthMin = shown(len, el, "min"); cells.lengthMax = shown(len, el, "max"); cells.tolerance = ml?.tolerance ?? null; cells.clearance = shown(clr, ec, "gap");
      cells.inherited = {widthMin: !w, widthMax: !w, profile: !w, lengthMin: !len, lengthMax: !len, clearance: !clr};
      if (!hasBoard) return finish(cells, fails, false);
      let failing = 0, longest = 0, shortest = Infinity, checked = false;
      for (const n of row.nets) {
        const m = M.metrics("nets", {key: n, name: n});
        if (m.status === "fail") failing++;
        if (m.status !== "none") checked = true;
        const l = m.cells.length || 0; longest = Math.max(longest, l); shortest = Math.min(shortest, l);
      }
      cells.failing = failing; cells.longest = longest; cells.spread = row.nets.length ? longest - shortest : 0;
      if (failing) fails.add("failing");
      if (ml && row.nets.length && longest - shortest > most(ml.tolerance, EPS) + EPS) { fails.add("spread"); checked = true; }
      return finish(cells, fails, checked);
    }
    // Coupled gap (length-weighted mean of near-parallel segment gaps) and uncoupled length (sampled, as DRC).
    function coupling(P, N, gapMax) {
      let gapSum = 0, gapLen = 0, uncoupled = 0;
      const segs = ts => {
        const out = [];
        for (const t of ts) {
          const w = t.width || 0, r = w / 2, layer = t.layer;
          for (let k = 1; k < t.points.length; k++) {
            const a = t.points[k - 1], b = t.points[k];
            out.push({a, b, w, layer, box: [Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r]});
          }
        }
        return out;
      };
      const groupByLayer = list => {
        const m = new Map();
        for (let i = 0; i < list.length; i++) {
          const s = list[i]; let l = m.get(s.layer); if (!l) m.set(s.layer, l = []); l.push(s);
        }
        return m;
      };
      const p = segs(P), n = segs(N), pByLayer = groupByLayer(p), nByLayer = groupByLayer(n);
      const limit = most(gapMax ?? .3, EPS) + EPS;
      const proj = (q, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy; let t = l ? ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l : 0; t = Math.max(0, Math.min(1, t)); return Math.hypot(q[0] - a[0] - t * dx, q[1] - a[1] - t * dy); };
      for (const {own, mateLayers} of [{own: p, mateLayers: nByLayer}, {own: n, mateLayers: pByLayer}]) {
        let un = 0;
        const spatialByLayer = new Map();
        for (const s of own) {
          const len = Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]), steps = Math.max(1, Math.min(100, Math.ceil(len / .2)));
          const mates = mateLayers.get(s.layer);
          const reach = s.w / 2 + limit + EPS;
          let nearMates = mates, sp = null;
          if (mates && mates.length > 16 && Number.isFinite(reach) && globalThis.WaffleSpatial) {
            sp = spatialByLayer.get(s.layer);
            if (!sp) spatialByLayer.set(s.layer, sp = globalThis.WaffleSpatial.create(mates, o => o.box, 2));
            nearMates = sp.query([Math.min(s.a[0], s.b[0]) - reach, Math.min(s.a[1], s.b[1]) - reach, Math.max(s.a[0], s.b[0]) + reach, Math.max(s.a[1], s.b[1]) + reach]);
          }
          if (!nearMates?.length) { un += len; continue; }
          const perSample = sp && nearMates.length > 16 && steps > 4;
          for (let k = 0; k < steps; k++) {
            const qq = [s.a[0] + (s.b[0] - s.a[0]) * (k + .5) / steps, s.a[1] + (s.b[1] - s.a[1]) * (k + .5) / steps];
            const cands = perSample ? sp.query([qq[0] - reach, qq[1] - reach, qq[0] + reach, qq[1] + reach]) : nearMates;
            let g = Infinity; for (let j = 0; j < cands.length; j++) { const o = cands[j]; g = Math.min(g, proj(qq, o.a, o.b) - o.w / 2 - s.w / 2); }
            if (g <= limit) { gapSum += Math.max(0, g) * len / steps; gapLen += len / steps; } else un += len / steps;
          }
        }
        uncoupled = Math.max(uncoupled, un);
      }
      return {gap: gapLen > EPS ? gapSum / gapLen : null, uncoupled};
    }
    function pairMetrics(row) {
      const pos = netActual(row.positive), neg = netActual(row.negative), cells = {...row}, fails = new Set();
      const layer = pos.layer || neg.layer || "Top";
      const dp = q("diffPairsRouting", {pairName: row.name, layer});
      let checked = false;
      for (const k of ["widthMin", "widthMax", "gapMin", "gapMax", "maxUncoupled"]) cells[k] = dp?.[k] ?? null;
      cells.profile = dp?.impedanceProfile || ""; cells.zTarget = zText(dp);
      const grp = Rl.matchedGroups(boardDoc, {rules: set, project, nets: [row.positive, row.negative]}).find(g => g.withinPair && g.pairs.some(p => p.name === row.name));
      cells.skewMax = grp ? grp.pairTolerance : null;
      if (!hasBoard) return finish(cells, fails, false);
      cells.lengthP = pos.length; cells.lengthN = neg.length; cells.skew = Math.abs(pos.length - neg.length); cells.delaySkew = Math.abs(pos.delay - neg.delay);
      cells.vias = pos.vias + neg.vias;
      if (grp) { checked = true; if (cells.skew > most(grp.pairTolerance, EPS) + EPS) fails.add("skew"); }
      if (dp) {
        checked = true;
        const wmin = Math.min(pos.wmin ?? Infinity, neg.wmin ?? Infinity), wmax = Math.max(pos.wmax ?? -Infinity, neg.wmax ?? -Infinity);
        if (Number.isFinite(wmin) && wmin + EPS < least(dp.widthMin, EPS)) fails.add("widthMin");
        if (Number.isFinite(wmax) && dp.widthMax != null && wmax - EPS > most(dp.widthMax, EPS)) fails.add("widthMax");
      }
      const out = finish(cells, fails, checked);
      // Coupling and impedance: per painted row.
      out.heavy = () => {
        if (out.heavyDone) return; out.heavyDone = true;
        const e = M.index().nets;
        const c = coupling(e.get(row.positive)?.tracks || [], e.get(row.negative)?.tracks || [], dp?.gapMax);
        cells.gapActual = c.gap; cells.uncoupled = c.uncoupled;
        if (dp) {
          // The gap of a pair rule from Altium is a minimum only where no Clearance rule holds the space (see rules.js pairClearance).
          const need = dp.impedance || !Rl.altiumRules(boardDoc, project).has(dp.ruleId) ? dp.gapMin : q.pairClearance(row.name, layer);
          if (c.gap != null && need != null && c.gap + EPS < least(need, EPS)) fails.add("gapActual");
          if (dp.maxUncoupled != null && c.uncoupled - EPS > most(dp.maxUncoupled, EPS)) fails.add("uncoupled");
        }
        const w = pos.width || neg.width;
        cells.z = w && c.gap != null ? impedance(layer, w, c.gap, dp?.impedanceProfile) : null;
        if (dp?.impedance && cells.z != null && Math.abs(cells.z - dp.impedance.target) > dp.impedance.target * dp.impedance.tolerance / 100 + 1e-9) fails.add("z");
        out.status = fails.size ? "fail" : out.status;
      };
      return out;
    }
    function groupMetrics(row) {
      const g = row.group, cells = {name: row.name, kind: row.kind, members: row.members, list: row.list}, fails = new Set();
      cells.tolerance = row.rule?.tolerance ?? g.tolerance ?? null; cells.pairTolerance = row.rule ? (row.rule.withinPair ? row.rule.pairTolerance : null) : g.withinPair ? g.pairTolerance : null;
      if (!hasBoard) return finish(cells, fails, false);
      const routed = g.members.filter(m => !m.unrouted);
      cells.target = g.target; cells.longest = g.longest ?? Math.max(0, ...routed.map(m => m.length));
      cells.shortest = routed.length ? Math.min(...routed.map(m => m.length)) : 0; cells.spread = cells.longest - cells.shortest;
      const delays = routed.map(m => m.delay || 0); cells.delaySpread = delays.length ? Math.max(...delays) - Math.min(...delays) : 0;
      cells.delayTarget = g.basis === "delay" ? g.targetDelay : null; if (g.basis === "delay" && g.delaySpread != null) cells.delaySpread = g.delaySpread;
      cells.worstSkew = Math.max(0, ...g.members.map(m => Math.abs(m.skew || 0)));
      cells.failing = g.members.filter(m => m.status && m.status !== "pass").length;
      if (cells.failing) fails.add("failing");
      if (g.members.some(m => m.status === "short" || m.status === "long")) fails.add("spread");
      if (g.members.some(m => m.status === "skew")) fails.add("worstSkew");
      return finish(cells, fails, true);
    }
    function ruleFor(type, scope) {
      return set.list.filter(r => r.type === type && r.enabled && sameScope(r.scope, scope) && (!r.scope2 || globalThis.WaffleDesignQueryRecord.isAll(r.scope2))).sort((a, b) => a.priority - b.priority)[0] || null;
    }
    M.ruleFor = ruleFor;
    function physicalMetrics(row) {
      const cells = {name: row.name, scopeKind: row.scopeKind}, fails = new Set(), inherited = {};
      const w = ruleFor("width", row.scope), v = ruleFor("viaStyle", row.scope);
      const sample = probeFor(set, row.scope, row);
      const ew = w || q("width", sample), ev = v || q("viaStyle", {net: sample.net});
      const map = [["widthMin", ew, "min", w], ["widthPref", ew, "preferred", w], ["widthMax", ew, "max", w], ["profile", ew, "impedanceProfile", w],
        ["viaMin", ev, "diameterMin", v], ["viaPref", ev, "diameterPreferred", v], ["viaMax", ev, "diameterMax", v], ["holeMin", ev, "holeMin", v], ["holePref", ev, "holePreferred", v], ["holeMax", ev, "holeMax", v]];
      for (const [k, src, f, own] of map) { cells[k] = src?.[f] ?? (k === "profile" ? "" : null); inherited[k] = !own; }
      cells.inherited = inherited;
      const out = finish(cells, fails, hasBoard && !!(w || v));
      out.heavy = () => {
        if (out.heavyDone || !hasBoard) return; out.heavyDone = true;
        const all = M.index().all, members = row.scope.kind === "netclass" ? new Set(set.netClasses[row.scope.value] || []) : null;
        const inScope = t => row.scope.kind === "all" || (members ? members.has(t.net) : t.layer === row.layer);
        let n = 0, lo = Infinity, hi = -Infinity, bad = 0, vias = 0;
        const wc = new Map(), vc = new Map();
        for (const t of all.tracks) {
          if (!inScope(t)) continue;
          n++; lo = Math.min(lo, t.width); hi = Math.max(hi, t.width);
          const key = t.net + "\u0001" + t.layer;
          let c = wc.get(key); if (c === undefined) wc.set(key, c = heldWidth(t.net, t.layer));
          if (c && (c.min != null && t.width + EPS < least(c.min, EPS) || c.max != null && t.width - EPS > most(c.max, EPS))) bad++;
        }
        if (row.scope.kind !== "layer") for (const x of all.vias) {
          if (members && !members.has(x.net)) continue;
          vias++;
          let c = vc.get(x.net); if (c === undefined) vc.set(x.net, c = q("viaStyle", {net: x.net}));
          if (c && (c.holeMin != null && x.drill + EPS < least(c.holeMin, EPS) || c.holeMax != null && x.drill - EPS > most(c.holeMax, EPS) || c.diameterMin != null && x.diameter + EPS < least(c.diameterMin, EPS) || c.diameterMax != null && x.diameter - EPS > most(c.diameterMax, EPS))) bad++;
        }
        cells.tracks = n; cells.narrowest = n ? lo : null; cells.widest = n ? hi : null; cells.viaCount = row.scope.kind === "layer" ? null : vias; cells.violations = bad;
        if (bad) { fails.add("violations"); out.status = "fail"; } else if (out.status === "none" && n) out.status = "pass";
      };
      return out;
    }
    // ---- clearance matrix (Spacing): rule cells between class pairs + per-net / per-pair spacing rows.
    M.spacing = () => {
      const names = ["All", ...Object.keys(set.netClasses || {}).sort(natural)];
      const cell = (a, b) => {
        const sa = classScope(a), sb = classScope(b);
        const r = set.list.filter(x => x.type === "clearance" && x.enabled && samePairScope(x, sa, sb)).sort((x, y) => x.priority - y.priority)[0];
        if (r) return {gap: r.gap, rule: r.name, own: true};
        const na = a === "All" ? "" : set.netClasses[a]?.[0] || "", nb = b === "All" ? "" : set.netClasses[b]?.[0] || "";
        const e = q("clearance", {net: na, net2: nb});
        return {gap: e?.gap ?? null, rule: e?.ruleName || "", own: false};
      };
      const rows = [];
      for (const r of set.list.slice().sort((a, b) => a.priority - b.priority)) {
        if (r.type !== "clearance" && r.type !== "sameNetClearance") continue;
        const s1 = pickerScope(r.scope), s2 = pickerScope(r.scope2 || {kind: "all"});
        if (!s1 || !s2) continue;
        const isPairOrNet = s1.kind === "net" || s1.kind === "diffpair" || s2.kind === "net" || s2.kind === "diffpair" || r.type === "sameNetClearance";
        if (!isPairOrNet) continue;
        rows.push({
          id: r.id,
          name: r.name,
          type: r.type,
          enabled: r.enabled !== false,
          priority: r.priority,
          scope1: s1,
          scope2: s2,
          scope1Label: scopeDisplay(s1),
          scope2Label: scopeDisplay(s2),
          gap: r.gap
        });
      }
      return {names, cell, rows, nets: netNames(), pairs: (set.diffPairs || []).map(p => p.name).sort(natural)};
    };
    return M;
  }
  const scopeDisplay = s => !s || s.kind === "all" ? "All" : ({net: "Net: ", netclass: "Class: ", diffpair: "Pair: ", diffpairclass: "Pair class: ", layer: "Layer: "}[s.kind] || s.kind + ": ") + s.value;
  const classScope = n => n === "All" ? {kind: "all"} : {kind: "netclass", value: n};
  const pickerScope = scope => scope?.languageVersion !== undefined ? globalThis.WaffleDesignQueryRecord.toSelector(scope) : scope;
  function sameScope(a, b) {
    const left = pickerScope(a), right = pickerScope(b);
    return !!left && !!right && left.kind === right.kind && (left.kind === "all" || left.value === right.value);
  }
  function samePairScope(x, sa, sb) {
    const s2 = x.scope2 || {kind: "all"};
    return sameScope(x.scope, sa) && sameScope(s2, sb) || sameScope(x.scope, sb) && sameScope(s2, sa);
  }
  function probeFor(set, scope, row) {
    if (!scope || scope.kind === "all") return {net: "", layer: row?.layer || "Top"};
    if (scope.kind === "net") return {net: scope.value, layer: "Top"};
    if (scope.kind === "netclass") return {net: set.netClasses?.[scope.value]?.[0] || "", layer: "Top"};
    if (scope.kind === "diffpair") return {pairName: scope.value, layer: "Top"};
    if (scope.kind === "layer") return {net: "", layer: scope.value};
    if (scope.kind === "xsignal") return {net: row?.netList?.[0] || "", layer: "Top"};
    if (scope.kind === "signal" || scope.kind === "tag") return {net: row?.nets?.[0] || "", layer: "Top"};
    return {net: "", layer: "Top"};
  }
  function normRange(rg, maxR, maxC) {
    return {
      r0: Math.max(0, Math.min(rg.r0, rg.r1)),
      r1: Math.min(maxR - 1, Math.max(rg.r0, rg.r1)),
      c0: Math.max(0, Math.min(rg.c0, rg.c1)),
      c1: Math.min(maxC - 1, Math.max(rg.c0, rg.c1))
    };
  }
  function matchOption(f, text, label) {
    const k = String(text).toLowerCase().replace(/[^a-z0-9]/g, "");
    const opt = f.options.find(([key, lbl]) => String(key).toLowerCase().replace(/[^a-z0-9]/g, "") === k || String(lbl).toLowerCase().replace(/[^a-z0-9]/g, "") === k);
    if (!opt) fail(label + " must be one of " + f.options.map(o => o[1]).join(", ") + ".");
    return opt[0];
  }
  function isClearable(c) {
    if (!c?.edit) return false;
    const [type, field] = c.edit, f = R().types[type]?.fields.find(x => x.key === field);
    return !!(f && (f.optional || f.omitNull)) || (type === "matchedLengths" && field === "pairTolerance");
  }
  function isTemplate(set, kind, name) { return set.list.some(r => sameScope(r.scope, {kind, value: name}) && String(r.comment || "").startsWith(MARK)); }

  // ------------------------------------------------------------------ writing rules
  function uniqueName(set, base) {
    const taken = new Set(set.list.map(r => r.name.toLowerCase()));
    base = String(base).replace(/\s+/g, "_").slice(0, 120);
    if (!taken.has(base.toLowerCase())) return base;
    for (let n = 2; ; n++) if (!taken.has((base + "_" + n).toLowerCase())) return base + "_" + n;
  }
  function uniqueId(set, type) { const ids = new Set(set.list.map(r => r.id)); let n = 1; while (ids.has("cm-" + type + "-" + n)) n++; return "cm-" + type + "-" + n; }
  const scopeLabel = s => s.kind === "all" ? "All" : s.value;
  // The rule of `type` scoped exactly to `scope` (scope2 All or `scope2`), created at the top
  // priority from `base` (the effective rule for that scope) when missing.
  function ownRule(set, type, scope, scope2, base, comment) {
    const T = R().types[type];
    let r = set.list.filter(x => x.type === type && sameScope(x.scope, scope) && (!T.two || sameScope(x.scope2 || {kind: "all"}, scope2 || {kind: "all"}))).sort((a, b) => a.priority - b.priority)[0];
    if (r) return promote(set, r);
    const src = base?.ruleId ? set.list.find(x => x.id === base.ruleId) : null;
    r = {id: uniqueId(set, type), type, name: uniqueName(set, T.altium + "_" + scopeLabel(scope) + (T.two && scope2 && scope2.kind !== "all" ? "_" + scopeLabel(scope2) : "")),
      comment: comment || "Constraint manager override", enabled: true, priority: .5, scope: globalThis.WaffleDesignQueryRecord.fromSelector(scope)};
    if (T.two) r.scope2 = globalThis.WaffleDesignQueryRecord.fromSelector(scope2);
    for (const f of T.fields) { const v = src && src[f.key] !== undefined ? src[f.key] : f.def; if (!(f.omitNull && v == null)) r[f.key] = v == null ? (f.optional ? null : v) : clone(v); }
    set.list.push(r);
    return r;
  }
  // An edited rule must be the one that applies: enable it and lift it above every other rule of
  // its type that is as broad or broader (it is scoped exactly to the edited row). The status message says so.
  const promotedBy = new WeakMap();
  function promote(set, r) {
    const notes = [];
    if (r.enabled === false) { r.enabled = true; notes.push("enabled"); }
    // Only rules as broad or broader than this one (All < class < net): more specific rules keep winning where they apply.
    const rank = x => [x.scope, x.scope2].reduce((n, sc) => {
      const kind = pickerScope(sc)?.kind;
      return n + (!sc || kind === "all" ? 0 : kind?.endsWith("class") ? 1 : 2);
    }, 0);
    const others = set.list.filter(x => x !== r && x.type === r.type && rank(x) <= rank(r)).map(x => x.priority);
    if (others.length && r.priority >= Math.min(...others)) { r.priority = Math.min(...others) - .5; notes.push("moved to the top priority"); }
    if (notes.length) promotedBy.set(r, notes);
    return r;
  }
  const promoted = r => promotedBy.has(r) ? " (" + promotedBy.get(r).join(", ") + " so it applies)" : "";
  const SCOPES = {nets: row => ({kind: "net", value: row.name}), classes: row => ({kind: "netclass", value: row.name}), pairs: row => ({kind: "diffpair", value: row.name}),
    signals: row => ({kind: "signal", value: row.name}), tags: row => ({kind: "tag", value: row.name}),
    xsignals: row => row.source === "xSignal" ? {kind: "xsignal", value: row.name} : {kind: "net", value: row.netList[0]}};
  const scopeFor = (tab, row) => SCOPES[tab] ? SCOPES[tab](row) : row.scope;
  // Parse a typed value for a column: lengths in `unit` (blank clears an optional value), profiles, bools, numbers, choices.
  function parseValue(c, text, unit = "mm") {
    if (text == null) return null;
    if (typeof text === "boolean") return text;
    if (typeof text === "number") return text;
    const s = String(text).trim();
    if (c.key === "profile") return s || null;
    if (!s) return null;
    if (c.kind === "bool") {
      if (/^(true|yes|y|on|1)$/i.test(s)) return true;
      if (/^(false|no|n|off|0)$/i.test(s)) return false;
      fail("Enter Yes or No.");
    }
    if (c.kind === "num") {
      const n = Number(s.replace(/[%°]\s*$/, ""));
      if (!Number.isFinite(n)) fail("Enter a number.");
      return Math.round(n);
    }
    if (c.kind === "choice") {
      const [type, field] = c.edit || [];
      const f = type ? R().types[type]?.fields.find(x => x.key === field) : null;
      return f?.options ? matchOption(f, s, c.label || field) : s;
    }
    if (c.kind === "ps") { const t = /^(\d*\.?\d+)\s*(ps|ns)?$/i.exec(s); if (!t) fail("Enter a delay, e.g. 120 ps or 0.5 ns."); return +t[1] * (/ns/i.test(t[2] || "") ? 1000 : 1); }
    const v = R().units.parse(s, unit);
    if (!Number.isFinite(v)) fail("Enter a length, e.g. 0.2 or 8 mil.");
    return v;
  }
  // Write one cell into a (cloned, effective) rules set. Returns a description of the change.
  function setCell(set, tab, row, key, value, M, unit) {
    const c = (COLUMNS[tab] || []).find(x => x.key === key);
    if (!c?.edit) fail("The " + (c?.label || key) + " column is not editable.");
    const [type, field] = c.edit, T = R().types[type], f = T.fields.find(x => x.key === field);
    if (value == null && !isClearable(c)) fail(c.label + " needs a value.");
    if (c.kind === "choice" && value != null && f?.options) value = matchOption(f, value, c.label);
    let r;
    if (tab === "groups") {
      r = row.rule ? set.list.find(x => x.id === row.rule.id) : null;
      if (!r) fail("Group " + row.name + " is not a Matched Lengths rule. Add a Matched Lengths rule for it in the Rules editor.");
      if (field === "pairTolerance") r.withinPair = value != null;
      if (value != null) r[field] = value;
    } else if (type === "matchedLengths" && tab === "pairs") {
      r = ownRule(set, type, SCOPES.pairs(row), null, null);
      r.withinPair = value != null; if (value != null) { r.pairTolerance = value; r.tolerance = Math.max(r.tolerance ?? value, value); }
    } else {
      const scope = scopeFor(tab, row);
      const probe = probeFor(set, scope, row);
      const base = M?.q ? M.q(type, T.two ? {...probe, net2: type === "sameNetClearance" ? (probe.net || "") : ""} : probe) : null;
      const existing = set.list.find(x => x.type === type && sameScope(x.scope, scope) && (!T.two || sameScope(x.scope2 || {kind: "all"}, {kind: "all"})));
      if (value == null && !existing && base?.[field] == null) return c.label + " is already unset.";
      r = ownRule(set, type, scope, null, base);
      if ((field === "impedanceProfile" || f.omitNull) && value == null) delete r[field]; else r[field] = value;
    }
    const shownVal = value == null ? "none" : typeof value === "boolean" ? (value ? "Yes" : "No") : typeof value === "number" ? c.kind === "len" ? Waffle.units.format(value, unit) : r4(value) + (c.kind === "ps" ? " ps" : "") : value;
    return (r.name + " · " + f.label + " = " + shownVal) + promoted(r);
  }
  // Batch write multiple cells into `set` atomically (validates a clone before mutating `set`).
  function setCells(set, tab, edits, M, unit) {
    if (!Array.isArray(edits) || !edits.length) return {applied: [], count: 0};
    const work = clone(set), applied = [];
    for (const e of edits) applied.push(setCell(work, tab, e.row, e.key, e.value, M, unit));
    R().validate(R().normalize(clone(work)));
    set.list = work.list;
    return {applied, count: applied.length};
  }
  // Copy a rectangular cell range `{r0, c0, r1, c1}` into TSV text.
  function copyRange(M, tab, rows, cols, range, unit = "mm") {
    if (!range || !rows.length || !cols.length) return "";
    const {r0, r1, c0, c1} = normRange(range, rows.length, cols.length);
    const lines = [];
    for (let r = r0; r <= r1; r++) {
      const row = rows[r], m = M.metrics(tab, row);
      const vals = [];
      for (let c = c0; c <= c1; c++) {
        const colDef = cols[c], v = colDef.key === "status" ? m.status : m.cells[colDef.key] ?? row[colDef.key];
        if (v == null || v === "") vals.push("");
        else if (colDef.kind === "len" && typeof v === "number") vals.push(String(R().units.value(v, unit)));
        else if (colDef.kind === "bool") vals.push(v ? "Yes" : "No");
        else if (typeof v === "number") vals.push(String(r4(v)));
        else vals.push(String(v));
      }
      lines.push(vals.join("\t"));
    }
    return lines.join("\n");
  }
  // Parse TSV clipboard text and apply into `set` at `anchor` (or broadcast 1x1 across `selection`).
  // Atomic: parses and validates every target cell before mutating `set`.
  function pasteRange(set, M, tab, rows, cols, anchor, tsvText, unit = "mm", selection = null) {
    const raw = String(tsvText ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const trimmed = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
    if (!trimmed.length && raw === "") return {applied: [], count: 0, skipped: 0};
    const grid = trimmed.split("\n").map(line => line.split("\t"));
    const broadcast = grid.length === 1 && grid[0].length === 1 && selection && (selection.r0 !== selection.r1 || selection.c0 !== selection.c1);
    const rg = broadcast
      ? normRange(selection, rows.length, cols.length)
      : {r0: Math.max(0, anchor?.r ?? 0), r1: Math.min(rows.length - 1, Math.max(0, anchor?.r ?? 0) + grid.length - 1),
         c0: Math.max(0, anchor?.c ?? 0), c1: Math.min(cols.length - 1, Math.max(0, anchor?.c ?? 0) + Math.max(...grid.map(l => l.length)) - 1)};
    const edits = [];
    let skipped = 0;
    for (let r = rg.r0; r <= rg.r1; r++) {
      const line = broadcast ? grid[0] : grid[r - rg.r0];
      for (let c = rg.c0; c <= rg.c1; c++) {
        const dc = broadcast ? 0 : c - rg.c0;
        if (!broadcast && dc >= line.length) break;
        const colDef = cols[c];
        if (!colDef?.edit) { skipped++; continue; }
        edits.push({row: rows[r], key: colDef.key, value: parseValue(colDef, line[dc], unit)});
      }
    }
    if (!edits.length) fail("No editable cells in paste target.");
    return {...setCells(set, tab, edits, M, unit), skipped};
  }
  // Spacing: clearance between two scopes ("All" or a class name).
  function setSpacing(set, a, b, gap, unit) {
    if (gap == null) fail("Clearance needs a value.");
    return setSpacingRow(set, classScope(a), classScope(b), gap, {type: "clearance", unit});
  }
  // Per-net / per-pair / same-net spacing row writer.
  function setSpacingRow(set, scope1, scope2, gap, opts = {}) {
    if (gap == null || !Number.isFinite(gap) || gap < 0) fail("Clearance needs a non-negative length.");
    const type = opts.type === "sameNetClearance" ? "sameNetClearance" : "clearance";
    const s1 = scope1 || {kind: "all"}, s2 = scope2 || {kind: "all"};
    let r = opts.ruleId ? set.list.find(x => x.id === opts.ruleId) : null;
    if (!r) r = set.list.filter(x => x.type === type && samePairScope(x, s1, s2)).sort((x, y) => x.priority - y.priority)[0];
    if (!r) r = ownRule(set, type, s1, s2, null); else promote(set, r);
    r.gap = gap;
    return r.name + " · gap = " + Waffle.units.format(gap, opts.unit) + promoted(r);
  }
  function deleteSpacingRow(set, ruleId) {
    const idx = set.list.findIndex(x => x.id === ruleId);
    if (idx < 0) fail("Spacing rule not found.");
    const [removed] = set.list.splice(idx, 1);
    return "Removed " + removed.name;
  }
  // DFA: the first dfaSpacing rule (created from the default matrix when missing).
  function dfaRule(set, create) {
    let r = set.list.filter(x => x.type === "dfaSpacing").sort((a, b) => a.priority - b.priority)[0];
    if (!r && create) {
      const D = globalThis.WaffleDFA;
      if (!R().types.dfaSpacing) fail("This build has no DFA spacing rule.");
      r = D ? D.defaultRule({id: uniqueId(set, "dfaSpacing"), name: uniqueName(set, "DFASpacing")}) : null;
      if (!r) { r = {id: uniqueId(set, "dfaSpacing"), type: "dfaSpacing", name: uniqueName(set, "DFASpacing"), comment: "", enabled: true, priority: 1, scope: globalThis.WaffleDesignQueryRecord.selector("all")}; for (const f of R().types.dfaSpacing.fields) r[f.key] = clone(f.def); }
      set.list.push(r);
    }
    return r || null;
  }
  function setDfa(set, change, unit) {
    const r = dfaRule(set, true), D = globalThis.WaffleDFA;
    if (change.a && change.b) {
      if (D) D.setGap(r, change.a, change.b, change.gap ?? null);
      else { r.matrix = r.matrix.filter(e => !(e.a === change.a && e.b === change.b || e.a === change.b && e.b === change.a)); if (change.gap != null) r.matrix.push({a: change.a, b: change.b, gap: change.gap}); }
      return r.name + " · " + change.a + "–" + change.b + " = " + (change.gap == null ? "removed" : Waffle.units.format(change.gap, unit));
    }
    for (const k of ["defaultGap", "measure", "sides", "enabled"]) if (change[k] !== undefined) r[k] = change[k];
    return r.name + " updated";
  }

  // ------------------------------------------------------------------ templates (ECSets)
  function templates(set) {
    const out = [];
    for (const [kind, key, member] of [["netclass", "netClasses", "net"], ["diffpairclass", "diffPairClasses", "pair"]])
      for (const [name, members] of Object.entries(set[key] || {})) if (isTemplate(set, kind, name))
        out.push({name, kind: member, members: [...members], rules: set.list.filter(r => sameScope(r.scope, {kind, value: name})).map(r => r.name)});
    return out.sort((a, b) => natural(a.name, b.name));
  }
  // from: {net} or {pair}. Copies the effective constraints of that net or pair into class rules.
  function createTemplate(set, name, from, M) {
    if (typeof name !== "string" || !name.trim() || name.trim() !== name || name.length > 128) fail("Name the template (up to 128 characters).");
    if (set.netClasses?.[name] || set.diffPairClasses?.[name]) fail("A class is already named " + name + ".");
    const q = M?.q || R().resolver(M?.doc || null, {rules: set});
    const made = [];
    const add = (type, scope, eff, keys) => {
      if (!eff) return;
      const T = R().types[type], src = eff.ruleId ? set.list.find(x => x.id === eff.ruleId) : null;
      const r = {id: uniqueId(set, type), type, name: uniqueName(set, name + "_" + T.altium), comment: MARK + " " + name + ".", enabled: true, priority: .5, scope: globalThis.WaffleDesignQueryRecord.fromSelector(scope)};
      if (T.two) r.scope2 = globalThis.WaffleDesignQueryRecord.selector("all");
      for (const f of T.fields) { const v = src?.[f.key] !== undefined ? src[f.key] : eff[f.key] !== undefined && keys.includes(f.key) ? eff[f.key] : f.def; if (!(f.omitNull && v == null)) r[f.key] = v == null ? null : clone(v); }
      set.list.push(r); made.push(r.name);
    };
    if (from.net) {
      const net = from.net, scope = {kind: "netclass", value: name};
      (set.netClasses ||= {})[name] = [net];
      add("width", scope, q("width", {net}), ["min", "preferred", "max"]);
      add("length", scope, q("length", {net}), ["min", "max"]);
      add("clearance", scope, q("clearance", {net, net2: ""}), ["gap"]);
      add("viaStyle", scope, q("viaStyle", {net}), ["holeMin", "holeMax", "diameterMin", "diameterMax"]);
      if (!made.length) fail("Net " + net + " has no constraints to copy.");
    } else if (from.pair) {
      const p = (set.diffPairs || []).find(x => x.name === from.pair) || fail("No differential pair is named " + from.pair + ".");
      const scope = {kind: "diffpairclass", value: name};
      (set.diffPairClasses ||= {})[name] = [p.name];
      add("diffPairsRouting", scope, q("diffPairsRouting", {pairName: p.name}), ["widthMin", "widthPreferred", "widthMax", "gapMin", "gapPreferred", "gapMax", "maxUncoupled"]);
      const g = R().matchedGroups(null, {rules: set, nets: [p.positive, p.negative]}).find(x => x.pairs.some(y => y.name === p.name));
      if (g) add("matchedLengths", scope, {tolerance: g.tolerance, withinPair: g.withinPair, pairTolerance: g.pairTolerance}, ["tolerance", "withinPair", "pairTolerance"]);
      if (!made.length) fail("Pair " + p.name + " has no constraints to copy.");
    } else fail("Create a template from a net or a differential pair.");
    return {template: name, rules: made};
  }
  function applyTemplate(set, name, members) {
    const t = templates(set).find(x => x.name === name) || fail("No template is named " + name + ".");
    const key = t.kind === "pair" ? "diffPairClasses" : "netClasses", list = set[key][name], have = new Set(list);
    if (t.kind === "pair") { const pairs = new Set((set.diffPairs || []).map(p => p.name)); for (const m of members) if (!pairs.has(m)) fail("No differential pair is named " + m + "."); }
    let added = 0;
    for (const m of members) if (!have.has(m)) { list.push(m); have.add(m); added++; }
    return {template: name, kind: t.kind, added, members: list.length};
  }

  // ------------------------------------------------------------------ CSV
  function csvCell(v) {
    let s = v == null ? "" : typeof v === "number" ? String(r4(v)) : String(v);
    if (/^[=+\-@\t\r]/.test(s) && typeof v !== "number") s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function csv(M, tab, o = {}) {
    if (tab === "spacing") {
      const sp = M.spacing();
      const lines = [["", ...sp.names], ...sp.names.map(a => [a, ...sp.names.map(b => sp.cell(a, b).gap)])].map(r => r.map(csvCell).join(","));
      if (sp.rows.length) {
        lines.push("", ["Rule", "Kind", "Scope 1", "Scope 2", "Gap (mm)"].map(csvCell).join(","));
        for (const r of sp.rows) lines.push([r.name, r.type === "sameNetClearance" ? "Same-net" : "Different-net", r.scope1Label, r.scope2Label, r.gap].map(csvCell).join(","));
      }
      return lines.join("\r\n") + "\r\n";
    }
    const cols = (o.keys ? o.keys.map(k => COLUMNS[tab].find(c => c.key === k)).filter(Boolean) : COLUMNS[tab].filter(c => !c.hidden));
    const rows = o.rows || M.rows(tab), lines = [cols.map(c => csvCell(c.label + (c.kind === "len" ? " (mm)" : c.kind === "ps" ? " (ps)" : c.kind === "ohm" ? " (Ω)" : ""))).join(",")];
    for (const row of rows) {
      const m = M.metrics(tab, row); m.heavy?.();
      lines.push(cols.map(c => csvCell(c.key === "status" ? m.status : m.cells[c.key] ?? row[c.key])).join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }

  // ------------------------------------------------------------------ MCP (headless.js op "constraints")
  function headless(a, H) {
    const p = a.action === "list" ? H.project() : H.mutable(), defs = H.defsOf(p);
    const target = a.document_id != null
      ? H.documentFor(p, a.document_id, null) // by ID or name (mcp/headless.js)
      : (Waffle.boardSelection(p, {}).board || p.documents.find(d => d.kind === "schematic") || fail("Open a schematic or PCB layout to manage constraints."));
    if (target.kind !== "pcb" && target.kind !== "schematic") fail("Choose a schematic or PCB document ID.");
    const doc = target.kind === "pcb" ? target : null, docId = target.id;
    const tab = a.tab || "nets";
    if (a.action === "list") {
      const M = model(p, doc, defs);
      if (tab === "templates") return {document_id: docId, tab, ...H.page(templates(M.set), a)};
      if (tab === "spacing") { const sp = M.spacing(); return {document_id: docId, tab, units: "mm", classes: sp.names, matrix: sp.names.map(x => sp.names.map(y => r4(sp.cell(x, y).gap))), rows: sp.rows}; }
      if (tab === "dfa") {
        const D = globalThis.WaffleDFA, r = dfaRule(M.set, false);
        const types = doc && D ? [...D.boardTypes(doc, defs)].map(([type, count]) => ({type, count})) : [];
        const res = doc && r && D ? D.check(doc, defs, r, {limit: 500}) : {violations: []};
        return {document_id: docId, tab, units: "mm", rule: r ? {name: r.name, enabled: r.enabled, measure: r.measure, sides: r.sides, default_gap: r.defaultGap, matrix: r.matrix} : null,
          package_types: types, ...H.page(res.violations.map(v => ({refs: v.refs, types: v.types, actual: r4(v.actual), required: r4(v.required), at: v.at.map(r4)})), a)};
      }
      if (!COLUMNS[tab]) fail("Unknown tab " + tab + ". Use " + TABS.map(([k]) => k).join(", ") + " or templates.");
      const f = String(a.filter || "").toLowerCase();
      let rows = M.rows(tab).filter(r => !f || String(r.name).toLowerCase().includes(f));
      const cols = COLUMNS[tab];
      let items = rows.map(r => { const m = M.metrics(tab, r); m.heavy?.(); const o = /** @type {Record<string, any>} */ ({name: r.name, ...(r.key !== r.name ? {key: r.key} : {}), status: m.status}); for (const c of cols) if (c.key !== "name" && c.key !== "status") { const v = m.cells[c.key] ?? r[c.key]; if (v != null && v !== "") o[c.key] = typeof v === "number" ? r4(v) : v; } if (m.fails.size) o.failing = [...m.fails]; return o; });
      if (a.failing_only) items = items.filter(x => x.status === "fail");
      return {document_id: docId, tab, units: "mm", ...(M.schematicOnly ? {schematic_only: true} : {}), columns: cols.map(c => ({key: c.key, label: c.label, editable: !!c.edit, ...(c.edit ? {rule_type: c.edit[0], field: c.edit[1]} : {})})), ...H.page(items, a)};
    }
    const set = clone(R().effective(doc, p)), done = [];
    if (a.action === "set") {
      const M = model(p, doc, defs);
      for (const ch of a.changes || [a]) {
        const t = ch.tab || tab;
        if (t === "spacing") {
          if (ch.delete && ch.ruleId) done.push(deleteSpacingRow(set, ch.ruleId));
          else if (ch.scope1 || ch.type === "sameNetClearance") done.push(setSpacingRow(set, ch.scope1, ch.scope2, ch.value, {type: ch.type, ruleId: ch.ruleId}));
          else done.push(setSpacing(set, ch.name, ch.other || ch.key, ch.value));
        }
        else if (t === "dfa") done.push(setDfa(set, {a: ch.name, b: ch.other || ch.key, gap: ch.value, ...(ch.settings || {})}));
        else {
          const row = M.rows(t).find(r => r.name === ch.name || r.key === ch.name) || fail("No " + t + " row is named " + ch.name + ".");
          done.push(setCell(set, t, row, ch.key, typeof ch.value === "string" ? parseValue(COLUMNS[t].find(c => c.key === ch.key) || {}, ch.value) : ch.value, M));
        }
      }
    } else if (a.action === "apply_template") {
      if (!templates(set).some(t => t.name === a.template)) {
        if (!a.create_from) fail("No template is named " + a.template + ". Pass create_from {net} or {pair} to create it.");
        done.push("Created template " + a.template + ": " + createTemplate(set, a.template, a.create_from, model(p, doc, defs)).rules.join(", "));
      }
      if ((a.members || []).length) { const r = applyTemplate(set, a.template, a.members); done.push("Applied " + a.template + " to " + r.added + " " + r.kind + (r.added === 1 ? "" : "s")); }
    } else fail("Unknown constraints action " + a.action + ".");
    R().store(doc, p, set);
    H.touched();
    return {document_id: docId, action: a.action, applied: done};
  }

  return Object.freeze({COLUMNS, TABS, model, buildIndex, buildSchematicIndex, setCell, setCells, copyRange, pasteRange, setSpacing, setSpacingRow, deleteSpacingRow, setDfa, dfaRule, parseValue, templates, createTemplate, applyTemplate, csv, headless, MARK,
    // for the Constraint manager (constraints-view.js)
    clone, plain, natural, r4, isNumCol, normRange, isClearable, csvCell});
})();
