"use strict";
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
//   WaffleConstraints.COLUMNS[tab]; setCell(set, tab, row, key, value, M) (mutates a rules set)
//   WaffleConstraints.templates(set) / createTemplate(set, name, from, M) / applyTemplate(set, name, members)
//   WaffleConstraints.csv(M, tab, {keys, rows}); headless(args, host) (MCP `constraints`)
//   WaffleConstraints.open(ctx)
globalThis.WaffleConstraints = (() => {
  const R = () => globalThis.WaffleRules || fail("Design rules (rules.js) are not loaded.");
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
  const isNumCol = c => c.kind === "len" || c.kind === "num" || c.kind === "ps" || c.kind === "ohm";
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
          if (hasBoard) for (const m of members) if (longest - m.length > g.tolerance + EPS) m.status = "short";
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
        const c = l === layer ? w : q("width", {net, layer: l});
        if (!c) continue;
        checked = true;
        if (c.min != null && v.wmin + EPS < c.min || c.max != null && v.wmax - EPS > c.max) fails.add("widthActual");
      }
      cells.lengthMin = len?.min ?? null; cells.lengthMax = len?.max ?? null;
      cells.length = a.length; cells.delay = a.delay; cells.vias = a.vias;
      const dl = Rl.types.delay ? q("delay", {net}) : null; cells.delayMin = dl?.min ?? null; cells.delayMax = dl?.max ?? null;
      if (hasBoard && dl && a.length > EPS) { checked = true; if (dl.min != null && a.delay + EPS < dl.min || dl.max != null && a.delay - EPS > dl.max) fails.add("delay"); }
      if (hasBoard && len) { checked = true; if (a.length + EPS < len.min || len.max != null && a.length - EPS > len.max) fails.add("length"); }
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
      if (ml && row.nets.length && longest - shortest > ml.tolerance + EPS) { fails.add("spread"); checked = true; }
      return finish(cells, fails, checked);
    }
    // Coupled gap (length-weighted mean of near-parallel segment gaps) and uncoupled length (sampled, as DRC).
    function coupling(P, N, gapMax) {
      let gapSum = 0, gapLen = 0, uncoupled = 0;
      const segs = ts => { const out = []; for (const t of ts) for (let k = 1; k < t.points.length; k++) out.push({a: t.points[k - 1], b: t.points[k], w: t.width || 0, layer: t.layer}); return out; };
      const p = segs(P), n = segs(N);
      const proj = (q, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy; let t = l ? ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l : 0; t = Math.max(0, Math.min(1, t)); return Math.hypot(q[0] - a[0] - t * dx, q[1] - a[1] - t * dy); };
      for (const [own, other] of [[p, n], [n, p]]) {
        let un = 0;
        for (const s of own) {
          const len = Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]), steps = Math.max(1, Math.min(100, Math.ceil(len / .2)));
          const mates = other.filter(o => o.layer === s.layer);
          for (let k = 0; k < steps; k++) {
            const qq = [s.a[0] + (s.b[0] - s.a[0]) * (k + .5) / steps, s.a[1] + (s.b[1] - s.a[1]) * (k + .5) / steps];
            let g = Infinity; for (const o of mates) g = Math.min(g, proj(qq, o.a, o.b) - o.w / 2 - s.w / 2);
            if (g <= (gapMax ?? .3) + EPS) { gapSum += Math.max(0, g) * len / steps; gapLen += len / steps; } else un += len / steps;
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
      if (grp) { checked = true; if (cells.skew > grp.pairTolerance + EPS) fails.add("skew"); }
      if (dp) {
        checked = true;
        const wmin = Math.min(pos.wmin ?? Infinity, neg.wmin ?? Infinity), wmax = Math.max(pos.wmax ?? -Infinity, neg.wmax ?? -Infinity);
        if (Number.isFinite(wmin) && wmin + EPS < dp.widthMin) fails.add("widthMin");
        if (Number.isFinite(wmax) && dp.widthMax != null && wmax - EPS > dp.widthMax) fails.add("widthMax");
      }
      const out = finish(cells, fails, checked);
      // Coupling and impedance: per painted row.
      out.heavy = () => {
        if (out.heavyDone) return; out.heavyDone = true;
        const e = M.index().nets;
        const c = coupling(e.get(row.positive)?.tracks || [], e.get(row.negative)?.tracks || [], dp?.gapMax);
        cells.gapActual = c.gap; cells.uncoupled = c.uncoupled;
        if (dp) {
          if (c.gap != null && c.gap + EPS < dp.gapMin) fails.add("gapActual");
          if (dp.maxUncoupled != null && c.uncoupled - EPS > dp.maxUncoupled) fails.add("uncoupled");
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
          let c = wc.get(key); if (c === undefined) wc.set(key, c = q("width", {net: t.net, layer: t.layer}));
          if (c && (c.min != null && t.width + EPS < c.min || c.max != null && t.width - EPS > c.max)) bad++;
        }
        if (row.scope.kind !== "layer") for (const x of all.vias) {
          if (members && !members.has(x.net)) continue;
          vias++;
          let c = vc.get(x.net); if (c === undefined) vc.set(x.net, c = q("viaStyle", {net: x.net}));
          if (c && (c.holeMin != null && x.drill + EPS < c.holeMin || c.holeMax != null && x.drill - EPS > c.holeMax || c.diameterMin != null && x.diameter + EPS < c.diameterMin || c.diameterMax != null && x.diameter - EPS > c.diameterMax)) bad++;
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
      comment: comment || "Constraint Manager override", enabled: true, priority: .5, scope: globalThis.WaffleDesignQueryRecord.fromSelector(scope)};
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
  function setCell(set, tab, row, key, value, M) {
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
    const unitSuffix = c.kind === "ps" ? " ps" : c.kind === "len" ? " mm" : "";
    const shownVal = value == null ? "none" : typeof value === "boolean" ? (value ? "Yes" : "No") : typeof value === "number" ? r4(value) + unitSuffix : value;
    return (r.name + " · " + f.label + " = " + shownVal) + promoted(r);
  }
  // Batch write multiple cells into `set` atomically (validates a clone before mutating `set`).
  function setCells(set, tab, edits, M) {
    if (!Array.isArray(edits) || !edits.length) return {applied: [], count: 0};
    const work = clone(set), applied = [];
    for (const e of edits) applied.push(setCell(work, tab, e.row, e.key, e.value, M));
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
    return {...setCells(set, tab, edits, M), skipped};
  }
  // Spacing: clearance between two scopes ("All" or a class name).
  function setSpacing(set, a, b, gap) {
    if (gap == null) fail("Clearance needs a value.");
    return setSpacingRow(set, classScope(a), classScope(b), gap, {type: "clearance"});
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
    return r.name + " · gap = " + r4(gap) + " mm" + promoted(r);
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
  function setDfa(set, change) {
    const r = dfaRule(set, true), D = globalThis.WaffleDFA;
    if (change.a && change.b) {
      if (D) D.setGap(r, change.a, change.b, change.gap ?? null);
      else { r.matrix = r.matrix.filter(e => !(e.a === change.a && e.b === change.b || e.a === change.b && e.b === change.a)); if (change.gap != null) r.matrix.push({a: change.a, b: change.b, gap: change.gap}); }
      return r.name + " · " + change.a + "–" + change.b + " = " + (change.gap == null ? "removed" : r4(change.gap) + " mm");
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
      : (p.documents.find(d => d.kind === "pcb") || p.documents.find(d => d.kind === "schematic") || fail("Open a schematic or PCB layout to manage constraints."));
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

  // ------------------------------------------------------------------ UI
  const STORE = "atrium-constraints-v1";
  const loadPrefs = () => { try { const v = JSON.parse(globalThis.localStorage?.getItem(STORE) || "null"); return plain(v) ? v : {}; } catch { return {}; } };
  const savePrefs = v => { try { globalThis.localStorage?.setItem(STORE, JSON.stringify(v)); } catch { /* private window */ } };
  let openDialog = null;
  function open(ctx) {
    const host = globalThis.WaffleNavHost;
    if (openDialog?.isConnected) { openDialog.reveal?.(); openDialog.querySelector(".cm-search")?.focus(); return openDialog; }
    const project = () => host?.project?.() || ctx.project;
    const board0 = ctx.doc?.kind === "pcb" ? ctx.doc : project().documents.find(d => d.kind === "pcb") || null;
    if (!board0 && !project().documents.some(d => d.kind === "schematic")) { ctx.info?.("Open a schematic or board layout first."); return null; }
    const boardId = board0?.id || null;
    const board = () => project().documents.find(d => d.kind === "pcb" && (!boardId || d.id === boardId)) || null;
    const defs = () => host?.defs?.() || ctx.defs, revision = () => host?.revision?.() ?? ctx.revision?.() ?? 0, unit = () => host?.units?.() || "mm";
    const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
    const button = (text, fn, cls, title) => { const b = el("button", text, cls); if (!b.classList.contains("ui-tab")) b.classList.add("ui-button"); if (cls === "primary") b.dataset.variant = "primary"; b.type = "button"; b.onclick = fn; if (title) b.title = title; return b; };
    const prefs = loadPrefs();
    const state = {tab: TABS.some(([k]) => k === prefs.tab) ? prefs.tab : "nets", query: "", failing: false, sel: new Set(), anchor: null, cell: null, cellAnchor: null, range: null, per: {}};
    const per = tab => state.per[tab] ||= {order: Array.isArray(prefs[tab]?.order) ? prefs[tab].order : COLUMNS[tab]?.map(c => c.key) || [],
      hidden: new Set(Array.isArray(prefs[tab]?.hidden) ? prefs[tab].hidden : (COLUMNS[tab] || []).filter(c => c.hidden).map(c => c.key)),
      widths: plain(prefs[tab]?.widths) ? prefs[tab].widths : {}, sort: plain(prefs[tab]?.sort) ? prefs[tab].sort : {key: "name", dir: 1}, filters: {}};
    const remember = () => { const out = {tab: state.tab}; for (const [k, v] of Object.entries(state.per)) out[k] = {order: v.order, hidden: [...v.hidden], widths: v.widths, sort: v.sort}; savePrefs(out); };
    let M = null, mRev = -1;
    const getModel = () => { const r = revision(); if (!M || mRev !== r || M.doc !== board()) { M = model(project(), board(), defs(), {revision: r}); mRev = r; } return M; };

    // A tool in the bottom dock (modeless, over the board): the dock tab is its title and closes it, the failing count is
    // the tab's badge, and the sheet's summary and messages are the footer's status. d is the tool's content.
    let kit = null; globalThis.WaffleLazy?.need?.("WaffleUIKit").then(k => { kit = k; }, () => {}); // silent: optional-cache (the DFA empty state falls back to a line)
    const d = el("div", null, "cm-tool"); d.dataset.grid = "";
    const summaryLine = WaffleUI.statusLine(""), summary = summaryLine.querySelector(".ui-status-text");
    const tabs = el("div", null, "cm-tabs ui-tabs"); tabs.dataset.strip = ""; tabs.setAttribute("role", "tablist");
    for (const [k, label] of TABS) { const b = button(label, () => switchTab(k), "cm-tab ui-tab"); b.setAttribute("role", "tab"); b.dataset.tab = k; tabs.append(b); }
    const tools = el("div", null, "ui-sheet-toolbar");
    const search = el("input", null, "cm-search ui-field"); search.type = "search"; search.placeholder = "Filter rows"; search.setAttribute("aria-label", "Filter rows");
    const failing = button("Failing only", () => { state.failing = !state.failing; failing.setAttribute("aria-pressed", String(state.failing)); repaint(); }, "cm-toggle", "Show only rows that fail a constraint");
    failing.setAttribute("aria-pressed", "false"); // a quiet toggle: the library's pressed face
    const colsBtn = button("Columns", () => toggleColumns(), null, "Show, hide and reorder columns");
    const tplBtn = button("Templates", () => toggleTemplates(), null, "ECSet-style templates: create from the selected net or pair, apply to the selected rows");
    const csvBtn = button("Export CSV…", () => exportCsv(), null, "Export this sheet as CSV");
    const runBtn = button("Check clearance", () => runClearance(), null, "Run the clearance check and count violations per class pair");
    for (const b of [failing, colsBtn, tplBtn, csvBtn, runBtn]) b.dataset.variant = "quiet";
    tools.setAttribute("role", "toolbar"); tools.setAttribute("aria-label", "Constraint manager");
    tools.append(WaffleUI.searchField(search, {cls: "cm-find", type: true}), failing, colsBtn, tplBtn, runBtn, el("span", null, "ui-toolbar-spacer"), csvBtn);
    const disposeQF = globalThis.WaffleLazy?.queryFilter?.(search, {domain: "nets", project, doc: board, onReady: () => repaint(), onAccept: () => { state.query = search.value; repaint(); }});
    const body = el("div", null, "ui-sheet-body ui-dialog-body"), wrap = el("div", null, "ui-sheet-wrap"); wrap.tabIndex = 0;
    const table = el("table", null, "ui-sheet-grid"), colgroup = el("colgroup"), thead = el("thead"), tbody = el("tbody");
    table.append(colgroup, thead, tbody); wrap.append(table);
    const side = el("div", null, "cm-side"); side.hidden = true;
    const matrix = el("div", null, "ui-sheet-wrap cm-matrix"); matrix.hidden = true;
    body.append(wrap, matrix, side);
    // The footer: the sheet's summary, then the last message (an export, an edit, an error).
    const status = WaffleUI.statusLine(""), statusText = status.querySelector(".ui-status-text");
    status.classList.add("cm-status"); status.setAttribute("aria-live", "polite");
    const foot = el("div", null, "ui-split-foot-start"); foot.append(summaryLine, status);
    d.append(tabs, tools, body);
    let handle = null, closed = false;
    const cleanup = () => { if (closed) return; closed = true; clearTimeout(ft); clearTimeout(bgTimer); disposeQF?.(); remember(); grid.dispose(); off.forEach(f => f?.()); if (openDialog === d) openDialog = null; };
    // Closing from code (a project switch, a deleted board, Escape) closes the tool, as the dock tab's × does.
    d.close = () => { if (handle) handle.close(); else { cleanup(); d.remove(); } };
    d.reveal = () => handle?.reveal?.();
    const say = (t, bad) => { statusText.textContent = status.title = t; if (bad) status.dataset.tone = "danger"; else delete status.dataset.tone; };

    // -------- writing
    // One declared edit per commit (including multi-cell edits and range paste).
    function commit(label, fn) {
      try {
        const doc = board(), set = clone(R().effective(doc, project()));
        const what = fn(set, getModel());
        R().validate(R().normalize(clone(set)));
        const touched = globalThis.WaffleProjectRules?.touched?.(project()) ?? [{fields: ["rules", "signals"]}];
        const ok = (ctx.edit || host?.edit)(() => { R().store(board(), project(), set); }, label || "Edit constraints", touched);
        if (ok === false) { say("This project is read-only.", true); return false; }
        say(Array.isArray(what) ? what.join("; ") : what || label);
        return true;
      } catch (e) { say(e.message, true); return false; }
    }

    // -------- grid
    const fmt = (c, v) => {
      if (v == null || v === "") return "";
      if (typeof v === "function") return "";
      if (c.kind === "bool") return v ? "Yes" : "No";
      if (c.kind === "choice") {
        const [type, field] = c.edit || [];
        const opt = type ? R().types[type]?.fields.find(x => x.key === field)?.options?.find(([k]) => k === v) : null;
        return opt ? opt[1] : String(v);
      }
      if (c.kind === "len") return typeof v === "number" ? String(R().units.value(v, unit())) : String(v);
      if (c.kind === "ps") return typeof v === "number" ? v.toFixed(1) : String(v);
      if (c.kind === "ohm") return typeof v === "number" ? v.toFixed(1) : String(v);
      if (c.kind === "num") return typeof v === "number" ? String(r4(v)) : String(v);
      return String(v);
    };
    const visibleCols = () => { const p = per(state.tab), all = COLUMNS[state.tab]; const order = [...p.order.filter(k => all.some(c => c.key === k)), ...all.map(c => c.key).filter(k => !p.order.includes(k))]; return order.map(k => all.find(c => c.key === k)).filter(c => !p.hidden.has(c.key)); };
    let cols = [], rows = [];
    const widthOf = c => per(state.tab).widths[c.key] || (c.key === "name" ? 160 : c.kind === "text" ? 120 : c.key === "status" ? 70 : Math.max(84, Math.round((c.label.length + unitLabel(c).length) * 6.4 + 22)));
    const cellUnit = c => c.kind === "len" || c.key === "widthActual" ? "\u00a0" + (unit() === "mil" ? "mil" : "mm") : c.kind === "ps" ? "\u00a0ps" : c.kind === "ohm" ? "\u00a0Ω" : "";
    const unitLabel = c => c.kind === "len" ? " (" + (unit() === "mil" ? "mil" : "mm") + ")" : c.kind === "ps" ? " (ps)" : c.kind === "ohm" ? " (Ω)" : "";
    function paintHead() {
      colgroup.replaceChildren(); let total = 0;
      for (const c of cols) { const g = el("col"); g.style.width = widthOf(c) + "px"; total += widthOf(c); colgroup.append(g); }
      table.style.width = total + "px";
      const p = per(state.tab), tr = el("tr"), fr = el("tr", null, "ui-sheet-filter-row");
      for (const c of cols) {
        const th = el("th"); th.scope = "col"; th.dataset.key = c.key; th.draggable = true;
        if (isNumCol(c)) th.classList.add("num");
        if (c.edit) th.classList.add("editable"); if (c.actual) th.classList.add("actual");
        th.setAttribute("aria-sort", p.sort.key === c.key ? (p.sort.dir < 0 ? "descending" : "ascending") : "none");
        // A header is a caption: the unit is in the cells; the tooltip names it, and a constraint column its family.
        const b = el("button", c.label, "ui-sheet-sort"); b.type = "button"; b.dataset.key = c.key; b.tabIndex = -1;
        b.title = (c.edit ? "Column family: constraints. " : "") + c.label + unitLabel(c) + ". " + (c.edit ? "Constraint (" + R().types[c.edit[0]].title + "). Double-click a cell to edit. " : c.actual ? "Actual value from the board. " : "") + "Click to sort · drag to move";
        if (p.sort.key === c.key) b.dataset.dir = p.sort.dir < 0 ? "▼" : "▲";
        const rs = el("span", null, "ui-sheet-resize"); rs.dataset.key = c.key;
        th.append(b, rs); tr.append(th);
        const fth = el("th"), input = el("input", null, "ui-sheet-filter ui-field"); input.dataset.key = c.key; input.value = p.filters[c.key] || ""; input.placeholder = c.key === "status" ? "Fail / pass" : "Filter";
        input.setAttribute("aria-label", "Filter " + c.label); fth.append(input); fr.append(fth);
      }
      thead.replaceChildren(tr, fr);
    }
    thead.onclick = e => {
      const b = e.target.closest(".ui-sheet-sort"); if (!b) return;
      const p = per(state.tab), k = b.dataset.key;
      p.sort = {key: k, dir: p.sort.key === k ? -p.sort.dir : 1}; clearCellSel(); remember(); repaint();
    };
    let ft = 0;
    thead.oninput = e => { const i = e.target.closest(".ui-sheet-filter"); if (!i) return; const p = per(state.tab); if (i.value.trim()) p.filters[i.dataset.key] = i.value; else delete p.filters[i.dataset.key]; clearCellSel(); clearTimeout(ft); ft = setTimeout(repaint, 120); };
    thead.onpointerdown = e => {
      const g = e.target.closest(".ui-sheet-resize"); if (!g) return;
      e.preventDefault(); e.stopPropagation();
      const c = cols.find(x => x.key === g.dataset.key), x0 = e.clientX, w0 = widthOf(c), colEl = colgroup.children[cols.indexOf(c)];
      globalThis.WafflePointerDrag.follow(g, e, {move: ev => { per(state.tab).widths[c.key] = Math.max(40, Math.min(600, Math.round(w0 + ev.clientX - x0))); colEl.style.width = widthOf(c) + "px"; table.style.width = cols.reduce((n, x) => n + widthOf(x), 0) + "px"; },
        end: remember});
    };
    let dragKey = null;
    const dropOf = e => e.target.closest?.("th[data-key], .cm-colitem[data-key]");
    function onDragStart(e) { if (e.target.closest?.(".ui-sheet-resize")) { e.preventDefault(); return; } const t = dropOf(e); if (!t) return; dragKey = t.dataset.key; e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", dragKey); } catch { /* old engines */ } }
    function onDragOver(e) {
      const t = dropOf(e); if (!dragKey || !t) return; e.preventDefault();
      const r = t.getBoundingClientRect(), vertical = t.classList.contains("cm-colitem"), before = vertical ? e.clientY < r.top + r.height / 2 : e.clientX < r.left + r.width / 2;
      for (const x of d.querySelectorAll(".drop-before,.drop-after")) x.classList.remove("drop-before", "drop-after");
      t.classList.add(before ? "drop-before" : "drop-after");
    }
    function onDrop(e) {
      const t = dropOf(e); if (!dragKey || !t) return; e.preventDefault();
      const p = per(state.tab), after = t.classList.contains("drop-after"), to = t.dataset.key;
      if (to !== dragKey) { const order = visibleOrder(); order.splice(order.indexOf(dragKey), 1); order.splice(order.indexOf(to) + (after ? 1 : 0), 0, dragKey); p.order = order; remember(); repaint(); if (!side.hidden && side.dataset.kind === "columns") paintColumns(); }
      dragKey = null;
    }
    const visibleOrder = () => { const p = per(state.tab), all = COLUMNS[state.tab].map(c => c.key); return [...p.order.filter(k => all.includes(k)), ...all.filter(k => !p.order.includes(k))]; };
    const onDragEnd = () => { dragKey = null; for (const x of d.querySelectorAll(".drop-before,.drop-after")) x.classList.remove("drop-before", "drop-after"); };
    for (const h of [thead, side]) { h.ondragstart = onDragStart; h.ondragover = onDragOver; h.ondrop = onDrop; h.ondragend = onDragEnd; }

    const value = (row, m, c) => c.key === "status" ? m.status : m.cells[c.key] ?? row[c.key];
    function sortedRows() {
      const Mo = getModel(), p = per(state.tab), rawQ = state.query.trim(), q = rawQ.toLowerCase();
      let list = Mo.rows(state.tab);
      if (rawQ) {
        const qf = globalThis.WaffleQueryFilter?.compile?.(rawQ, project(), board(), {defs: defs(), domain: "nets"});
        if (qf && (qf.mode === "query" || qf.mode === "error")) {
          list = list.filter(r => {
            const rowNets = Array.isArray(r.nets) ? r.nets
              : Array.isArray(r.netList) ? r.netList
              : r.group?.members ? r.group.members.flatMap(m => m.nets || [])
              : r.positive || r.negative ? [r.positive, r.negative].filter(Boolean)
              : [r.name];
            return rowNets.some(n => qf.matchesNet(n));
          });
        } else {
          list = list.filter(r => String(r.name).toLowerCase().includes(q) || String(r.classes || r.list || "").toLowerCase().includes(q));
        }
      }
      const filters = Object.entries(p.filters).map(([k, v]) => [COLUMNS[state.tab].find(c => c.key === k), v.trim().toLowerCase()]).filter(([c, v]) => c && v);
      // Sorting, filtering by a computed column or Failing only measure every row (cheap columns first; heavy ones on demand).
      const needs = state.failing || filters.some(([c]) => c.key !== "name") || p.sort.key !== "name";
      if (needs) {
        const sc = COLUMNS[state.tab].find(c => c.key === p.sort.key);
        list = list.map(r => { const m = Mo.metrics(state.tab, r); if (sc?.heavy || state.failing || filters.some(([c]) => c.heavy)) m.heavy?.(); return r; });
      }
      if (state.failing) list = list.filter(r => Mo.metrics(state.tab, r).status === "fail");
      for (const [c, v] of filters) list = list.filter(r => {
        const m = c.key === "name" ? null : Mo.metrics(state.tab, r), x = m ? value(r, m, c) : r.name;
        const s = typeof x === "number" ? fmt(c, x) : String(x ?? "");
        if (/^[<>]=?\s*[\d.]/.test(v) && typeof x === "number") { const n = parseFloat(v.replace(/^[<>]=?/, "")), y = c.kind === "len" ? R().units.value(x, unit()) : x; return v[0] === "<" ? (v[1] === "=" ? y <= n : y < n) : (v[1] === "=" ? y >= n : y > n); }
        return s.toLowerCase().includes(v);
      });
      const sc = COLUMNS[state.tab].find(c => c.key === p.sort.key) || COLUMNS[state.tab][0], dir = p.sort.dir || 1;
      const rank = {fail: 0, pass: 1, none: 2};
      const keyOf = r => { if (sc.key === "name") return r.name; const m = Mo.metrics(state.tab, r), v = value(r, m, sc); return sc.key === "status" ? rank[v] : v; };
      const decorated = list.map(r => [keyOf(r), r]);
      decorated.sort((a, b) => { const x = a[0], y = b[0]; if (x == null || x === "") return y == null || y === "" ? natural(a[1].name, b[1].name) : 1; if (y == null || y === "") return -1;
        const c = typeof x === "number" && typeof y === "number" ? x - y : natural(String(x), String(y)); return (c || natural(a[1].name, b[1].name)) * dir; });
      return decorated.map(x => x[1]);
    }
    const grid = WaffleWindowedTable(wrap, tbody, () => cols.length, paintRow, {rowHeight: 24});
    function inCellRange(rIdx, cIdx) {
      if (!state.range) return false;
      const {r0, r1, c0, c1} = normRange(state.range, rows.length, cols.length);
      return rIdx >= r0 && rIdx <= r1 && cIdx >= c0 && cIdx <= c1;
    }
    function paintRow(tr, row, i) {
      const Mo = getModel(), m = Mo.metrics(state.tab, row);
      m.heavy?.();
      tr.dataset.key = row.key; tr.className = (i % 2 ? "odd" : "") + (state.sel.has(row.key) ? " sel" : "");
      cols.forEach((c, cIdx) => {
        const v = value(row, m, c), td = el("td");
        td.dataset.c = c.key; td.dataset.cutTooltipHold = ""; // a hold shows a cut value (tooltip.js)
        if (c.key === "status") { const s = el("span", m.status === "fail" ? "Fail" : m.status === "pass" ? "Pass" : "—", "ui-badge cm-badge"); if (m.status === "fail" || m.status === "pass") s.dataset.tone = m.status === "fail" ? "danger" : "success"; td.append(s); }
        else { const t = fmt(c, v); td.textContent = /\d$/.test(t) ? t + cellUnit(c) : t; }
        if (isNumCol(c)) td.classList.add("num");
        if (c.edit) { td.classList.add("editable"); if (m.cells.inherited?.[c.key]) td.classList.add("inherited"); }
        if (m.fails.has(c.key)) td.classList.add("bad");
        if (c.actual && m.status === "pass" && !m.fails.has(c.key) && v != null && v !== "") td.classList.add("ok");
        if (inCellRange(i, cIdx)) td.classList.add("cell-sel");
        if (state.cell && state.cell.r === i && state.cell.c === cIdx) td.classList.add("cell-active");
        tr.append(td);
      });
    }
    // The matrix tabs (Spacing, DFA) have no rows to count: their summary names the tab and where the rules come from.
    const matrixTab = () => state.tab === "spacing" || state.tab === "dfa";
    function paintSummary() {
      const b = board(), name = TABS.find(([k]) => k === state.tab)[1];
      const scopeName = b ? b.name : (project().name || "Project") + " (Schematic)", source = project().rules ? "project rules" : "default rules";
      // The failing count is the tab's badge (none on a matrix sheet or without a board); the rest is the footer status.
      const show = (text, badge) => { summary.textContent = summaryLine.title = text; handle?.setBadge?.(badge); };
      if (matrixTab()) { show(scopeName + " · " + name + " · " + source, null); return; }
      const Mo = getModel(), all = Mo.rows(state.tab);
      let fails = 0, known = 0;
      for (const r of all) { const m = Mo.cached(state.tab, r); if (m) { known++; if (m.status === "fail") fails++; } }
      show(scopeName + " · " + name + ": " + all.length + " row" + (all.length === 1 ? "" : "s") + (rows.length !== all.length ? " (" + rows.length + " shown)" : "") +
        (b && known && known < all.length ? " · " + known + " checked" : !b ? " · schematic constraints (no PCB yet)" : "") + " · " + source,
        b && known ? WaffleUI.badge(fails + " failing", fails ? "danger" : "success") : null);
    }
    // Background: measure rows in chunks so the summary counts every failing row without blocking.
    let bgTimer = 0;
    function background() {
      clearTimeout(bgTimer);
      const tab = state.tab, Mo = getModel(), list = Mo.rows(tab);
      let i = 0;
      const step = () => {
        if (state.tab !== tab || Mo !== M || !d.isConnected) return;
        const end = Math.min(list.length, i + 300);
        for (; i < end; i++) Mo.metrics(tab, list[i]);
        paintSummary();
        if (i < list.length) bgTimer = setTimeout(step, 0);
      };
      bgTimer = setTimeout(step, 30);
    }
    function repaint() {
      runBtn.hidden = state.tab !== "spacing" || !board();
      if (matrixTab()) { wrap.hidden = true; matrix.hidden = false; paintMatrix(); paintSummary(); return; }
      wrap.hidden = false; matrix.hidden = true;
      cols = visibleCols(); paintHead();
      try { rows = sortedRows(); } catch (e) { rows = []; say(e.message, true); }
      grid.refresh(rows); paintSummary(); background();
    }
    const clearCellSel = () => { state.cell = state.cellAnchor = state.range = null; };
    function switchTab(k) {
      state.tab = k; state.sel.clear(); state.anchor = null; clearCellSel(); closeEditor();
      for (const b of tabs.children) {
        const selected = b.dataset.tab === k;
        if (selected) WaffleUI.labelBy(b, table);
        b.setAttribute("aria-selected", String(selected));
        b.tabIndex = selected ? 0 : -1;
      }
      failing.hidden = colsBtn.hidden = matrixTab(); tplBtn.hidden = k !== "nets" && k !== "pairs" && k !== "classes";
      if (!side.hidden && (side.dataset.kind === "columns" && matrixTab() || side.dataset.kind === "templates" && tplBtn.hidden)) side.hidden = true;
      if (!side.hidden) side.dataset.kind === "columns" ? paintColumns() : paintTemplates();
      wrap.scrollTop = 0; remember(); repaint();
    }
    search.oninput = () => { state.query = search.value; clearCellSel(); clearTimeout(ft); ft = setTimeout(repaint, 120); };

    // -------- selection and cross-probe
    function rowItems(row) {
      const Mo = getModel(), idx = Mo.index().nets, ids = [];
      let nets = [];
      if (state.tab === "nets") nets = [row.name];
      else if (state.tab === "pairs") nets = [row.positive, row.negative];
      else if (state.tab === "classes" || state.tab === "signals" || state.tab === "tags") nets = row.nets;
      else if (state.tab === "groups") nets = row.group.members.flatMap(m => m.nets || []);
      else if (state.tab === "xsignals") nets = row.netList;
      else if (row.scope) {
        if (row.scope.kind === "net") nets = [row.scope.value];
        else if (row.scope.kind === "netclass") nets = Mo.set.netClasses?.[row.scope.value] || [];
        else if (row.scope.kind === "diffpair") {
          const dp = (Mo.set.diffPairs || []).find(p => p.name === row.scope.value);
          if (dp) nets = [dp.positive, dp.negative];
        }
      }
      for (const n of nets) ids.push(...(idx.get(n)?.ids || []));
      return {ids, nets};
    }
    function crossProbe(row) {
      if (!host) return;
      const b = board(), curId = host.currentId?.(), {ids, nets} = rowItems(row);
      if (nets.length === 1 || state.tab === "pairs") host.setHighlight?.(nets[0] || "");
      let targetDoc = b?.id, picked = ids;
      if (!b) {
        const idx = getModel().index().nets; let fallback = null; picked = [];
        for (const n of nets) {
          const byDoc = idx.get(n)?.byDoc;
          if (byDoc?.has(curId)) picked.push(...byDoc.get(curId));
          else if (!fallback && byDoc?.size) fallback = byDoc.entries().next().value;
        }
        if (picked.length) targetDoc = curId;
        else if (fallback) [targetDoc, picked] = [fallback[0], [...fallback[1]]];
      }
      if (targetDoc && targetDoc !== curId) host.selectDocument?.(targetDoc);
      if (b || picked.length) host.select?.(picked.slice(0, 20000));
    }
    function setActiveCell(rIdx, cIdx, extend = false) {
      if (!rows.length || !cols.length) return;
      const r = Math.max(0, Math.min(rows.length - 1, rIdx));
      const c = Math.max(0, Math.min(cols.length - 1, cIdx));
      state.cell = {r, c};
      state.anchor = rows[r].key;
      if (extend && state.cellAnchor) {
        state.range = {r0: state.cellAnchor.r, c0: state.cellAnchor.c, r1: r, c1: c};
        const rLo = Math.min(state.cellAnchor.r, r), rHi = Math.max(state.cellAnchor.r, r);
        state.sel = new Set(rows.slice(rLo, rHi + 1).map(x => x.key));
      } else {
        state.cellAnchor = {r, c};
        state.range = {r0: r, c0: c, r1: r, c1: c};
        state.sel = new Set([rows[r].key]);
      }
      let x0 = 0; for (let k = 0; k < c; k++) x0 += widthOf(cols[k]);
      const cw = widthOf(cols[c]);
      if (x0 < wrap.scrollLeft) wrap.scrollLeft = x0;
      else if (x0 + cw > wrap.scrollLeft + wrap.clientWidth) wrap.scrollLeft = Math.max(0, x0 + cw - wrap.clientWidth);
      grid.scrollTo(r);
    }
    function nextEditableCell(r, c, step) {
      let nr = r, nc = c + step;
      while (nr >= 0 && nr < rows.length) {
        while (nc >= 0 && nc < cols.length) {
          if (cols[nc].edit) return {r: nr, c: nc};
          nc += step;
        }
        nr += step;
        nc = step > 0 ? 0 : cols.length - 1;
      }
      return null;
    }
    function selectedEditableTargets() {
      const out = [];
      if (state.range && rows.length && cols.length) {
        const {r0, r1, c0, c1} = normRange(state.range, rows.length, cols.length);
        for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (cols[c]?.edit) out.push({row: rows[r], col: cols[c], r, c});
      }
      return out;
    }
    let editor = null;
    const hasEditor = () => { if (editor && !editor.isConnected) editor = null; return !!editor; };
    function closeEditor() { if (editor) { editor.remove(); editor = null; } }
    wrap.onclick = e => {
      if (hasEditor() && (editor === e.target || editor.contains(e.target))) return;
      const tr = e.target.closest("tr[data-key]"); if (!tr) return;
      const td = e.target.closest("td[data-c]");
      const key = tr.dataset.key, i = rows.findIndex(r => r.key === key);
      const cIdx = td ? Math.max(0, cols.findIndex(x => x.key === td.dataset.c)) : 0;
      if (e.shiftKey && state.cellAnchor) {
        setActiveCell(i, cIdx, true);
      } else if (e.metaKey || e.ctrlKey) {
        state.sel.has(key) ? state.sel.delete(key) : state.sel.add(key);
        state.anchor = key;
        state.cell = {r: i, c: cIdx};
        state.cellAnchor = {r: i, c: cIdx};
        state.range = {r0: i, c0: cIdx, r1: i, c1: cIdx};
        grid.refresh();
      } else {
        setActiveCell(i, cIdx, false);
        crossProbe(rows[i]);
      }
      if (!side.hidden && side.dataset.kind === "templates") paintTemplates();
    };
    // -------- inline editing (single cell or multi-cell batch in ONE declared edit)
    function beginEdit(td, seedChar = null) {
      const key = td.parentElement.dataset.key, c = cols.find(x => x.key === td.dataset.c), row = rows.find(r => r.key === key);
      if (!c?.edit || !row) return;
      if (state.tab === "groups" && !row.rule) { say("Group " + row.name + " is not a Matched Lengths rule; its tolerance comes from the length tuning manager.", true); return; }
      closeEditor();
      const Mo = getModel(), m = Mo.metrics(state.tab, row), v = m.cells[c.key];
      const [type, field] = c.edit, f = R().types[type]?.fields.find(x => x.key === field);
      const multiTargets = selectedEditableTargets().filter(t => c.kind === "choice" ? t.col.key === c.key : t.col.kind === c.kind);
      const useMulti = multiTargets.length > 1 && multiTargets.some(t => t.row.key === row.key && t.col.key === c.key);
      let input;
      const isSelect = (c.kind === "choice" || c.kind === "bool") && seedChar == null;
      if (isSelect) {
        input = el("select", null, "ui-field"); input.dataset.gridEditing = "";
        const addOpt = (lbl, val) => { const o = el("option", lbl); o.value = val; input.append(o); };
        if (c.kind === "choice") {
          for (const [k, lbl] of f?.options || []) addOpt(lbl, String(k));
          input.value = v != null ? String(v) : (f?.def != null ? String(f.def) : "");
        } else {
          if (f?.optional) addOpt("—", "");
          addOpt("Yes", "true"); addOpt("No", "false");
          input.value = v == null ? (f?.optional ? "" : "false") : (v ? "true" : "false");
        }
      } else {
        input = el("input", null, "ui-field"); input.dataset.gridEditing = "";
        input.value = seedChar != null ? seedChar : (c.kind === "len" && typeof v === "number" ? String(R().units.value(v, unit())) : v ?? "");
        input.placeholder = c.key === "profile" ? "Profile name (blank: none)" : unit();
      }
      input.setAttribute("aria-label", c.label + " for " + (useMulti ? multiTargets.length + " selected cells" : row.name));
      td.replaceChildren(input); editor = input; input.focus();
      if (input.select && seedChar == null) input.select();
      let done = false;
      // leaving: the project is being left and the manager closes with it (input.leave): a value that does not
      // read is dropped, as on blur, with no error on a closing card.
      const finish = (ok, move = null, leaving = false) => {
        if (done) return; done = true;
        if (ok) {
          let val;
          try { val = parseValue(c, input.value, unit()); } catch (e) { closeEditor(); if (!leaving) { say(e.message, true); grid.refresh(); wrap.focus(); } return; }
          if (useMulti) {
            commit("Edit " + multiTargets.length + " cells", (set, M2) => {
              const res = setCells(set, state.tab, multiTargets.map(t => ({row: t.row, key: t.col.key, value: val})), M2);
              return "Updated " + res.count + " cells";
            });
          } else {
            commit("", (set, M2) => setCell(set, state.tab, row, c.key, val, M2));
          }
        }
        editor = null;
        if (move && state.cell) {
          if (move === "next" || move === "prev") {
            const nxt = nextEditableCell(state.cell.r, state.cell.c, move === "next" ? 1 : -1);
            if (nxt) setActiveCell(nxt.r, nxt.c, false); else grid.refresh();
          } else setActiveCell(state.cell.r + move[0], state.cell.c + move[1], false);
        } else grid.refresh();
        wrap.focus();
      };
      if (isSelect) input.onchange = () => finish(true);
      input.onkeydown = e => {
        if (e.key === "Enter") { e.preventDefault(); finish(true, [1, 0]); }
        else if (e.key === "Tab") { e.preventDefault(); finish(true, e.shiftKey ? "prev" : "next"); }
        else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
      };
      input.leave = () => finish(!isSelect, null, true); // (a select's choice is committed as it changes)
      input.onblur = () => {
        if (isSelect) {
          const P = globalThis.WaffleSelectPopup;
          const box = P?.isOpen?.() && P.field?.() === input ? P.element?.() : null;
          if (box) {
            // Popup dismissal via click-outside/scroll/resize removes `box` without firing `focusout`
            // and means the user did not change the option -> cancel without creating a spurious rule.
            let mo = null;
            const checkClosed = () => setTimeout(() => {
              if (done) { mo?.disconnect(); return; }
              const ae = input.ownerDocument.activeElement;
              if (ae === input || (box.isConnected && box.contains(ae))) return;
              mo?.disconnect();
              finish(false);
            }, 0);
            box.addEventListener("focusout", checkClosed, {once: true});
            if (box.parentNode && globalThis.MutationObserver) {
              mo = new MutationObserver(() => { if (!box.isConnected) checkClosed(); });
              mo.observe(box.parentNode, {childList: true});
            }
            return;
          }
          // Unchanged blur on <select> (onchange already handles option changes) -> cancel cleanly.
          finish(false);
          return;
        }
        finish(true);
      };
    }
    wrap.ondblclick = e => {
      if (hasEditor() && (editor === e.target || editor.contains(e.target))) return;
      const td = e.target.closest("td.editable"); if (td) beginEdit(td);
    };
    function cellNodeAt(rIdx, cIdx) {
      const row = rows[rIdx], col = cols[cIdx];
      if (!row || !col) return null;
      const tr = tbody.querySelector('tr[data-key="' + CSS.escape(row.key) + '"]');
      return tr?.querySelector('td[data-c="' + CSS.escape(col.key) + '"]') || null;
    }
    function doCopy() {
      const rg = state.range || (state.cell ? {r0: state.cell.r, c0: state.cell.c, r1: state.cell.r, c1: state.cell.c} : null);
      if (!rg || !rows.length || !cols.length) return "";
      const {r0, r1, c0, c1} = normRange(rg, rows.length, cols.length);
      if (r0 > r1 || c0 > c1) return "";
      const text = copyRange(getModel(), state.tab, rows, cols, {r0, c0, r1, c1}, unit());
      const rCount = r1 - r0 + 1, cCount = c1 - c0 + 1;
      say("Copied " + rCount + "×" + cCount + " cell" + (rCount * cCount === 1 ? "" : "s") + ".");
      return text;
    }
    function doPaste(text) {
      if (!rows.length || !cols.length || !text) return;
      const rg = state.range ? normRange(state.range, rows.length, cols.length) : null;
      const validRg = rg && rg.r0 <= rg.r1 && rg.c0 <= rg.c1 ? rg : null;
      const anchor = validRg ? {r: validRg.r0, c: validRg.c0} : (state.cell && state.cell.r < rows.length && state.cell.c < cols.length ? state.cell : {r: 0, c: Math.max(0, cols.findIndex(c => c.edit))});
      commit("Paste constraints", (set, M2) => {
        const res = pasteRange(set, M2, state.tab, rows, cols, anchor, text, unit(), validRg);
        return "Pasted " + res.count + " cell" + (res.count === 1 ? "" : "s") + (res.skipped ? " (" + res.skipped + " read-only skipped)" : "") + ".";
      });
      grid.refresh();
    }
    wrap.addEventListener("copy", e => {
      if (hasEditor()) return;
      const text = doCopy();
      if (text && e.clipboardData) { e.preventDefault(); e.clipboardData.setData("text/plain", text); }
    });
    wrap.addEventListener("paste", e => {
      if (hasEditor()) return;
      const text = e.clipboardData?.getData("text/plain");
      if (text != null) { e.preventDefault(); doPaste(text); }
    });
    wrap.onkeydown = e => {
      if (e.target !== wrap || !rows.length || !cols.length) return;
      const cur = state.cell || {r: Math.max(0, rows.findIndex(r => r.key === state.anchor)), c: 0};
      const mod = e.metaKey || e.ctrlKey;
      const nav = {ArrowDown: [cur.r + 1, cur.c, true], ArrowUp: [cur.r - 1, cur.c, true], ArrowRight: [cur.r, cur.c + 1, false], ArrowLeft: [cur.r, cur.c - 1, false],
        Home: [mod ? 0 : cur.r, 0, false], End: [mod ? rows.length - 1 : cur.r, cols.length - 1, false]}[e.key];
      if (nav) {
        e.preventDefault();
        setActiveCell(nav[0], nav[1], e.shiftKey);
        if (nav[2] && !e.shiftKey) crossProbe(rows[state.cell.r]);
      } else if (e.key === "Tab") {
        e.preventDefault();
        const nxt = nextEditableCell(cur.r, cur.c, e.shiftKey ? -1 : 1);
        if (nxt) setActiveCell(nxt.r, nxt.c, false);
      } else if (e.key === "F2" || e.key === "Enter") {
        const ec = cols[cur.c]?.edit ? cur.c : cols.findIndex(c => c.edit);
        if (ec >= 0) {
          if (ec !== cur.c) setActiveCell(cur.r, ec, false);
          else grid.scrollTo(cur.r);
          const td = cellNodeAt(cur.r, ec);
          if (td) { e.preventDefault(); beginEdit(td); }
        }
      } else if (e.key === "Delete" || e.key === "Backspace") {
        const targets = selectedEditableTargets();
        if (!targets.length) return;
        e.preventDefault();
        const clearable = targets.filter(t => isClearable(t.col));
        if (!clearable.length) { say(targets.length === 1 ? targets[0].col.label + " needs a value." : "Selected constraints are required and cannot be cleared.", true); return; }
        const skipped = targets.length - clearable.length;
        commit("Clear " + clearable.length + " cells", (set, M2) => {
          const res = setCells(set, state.tab, clearable.map(t => ({row: t.row, key: t.col.key, value: null})), M2);
          return "Cleared " + res.count + " cell" + (res.count === 1 ? "" : "s") + (skipped ? " (" + skipped + " required kept)" : "") + ".";
        });
        grid.refresh();
      } else if (!mod && !e.altKey && e.key.length === 1 && cols[cur.c]?.edit) {
        grid.scrollTo(cur.r);
        const td = cellNodeAt(cur.r, cur.c);
        const isDropdown = cols[cur.c].kind === "bool" || cols[cur.c].kind === "choice";
        if (td) { e.preventDefault(); beginEdit(td, e.key === " " && isDropdown ? null : e.key); }
      }
    };

    // -------- columns panel
    function toggleColumns() { if (!side.hidden && side.dataset.kind === "columns") { side.hidden = true; return; } side.dataset.kind = "columns"; side.hidden = false; paintColumns(); }
    function paintColumns() {
      const p = per(state.tab), list = el("div", null, "cm-collist"); list.setAttribute("role", "list");
      for (const k of visibleOrder()) {
        const c = COLUMNS[state.tab].find(x => x.key === k), item = el("label", null, "cm-colitem"); item.dataset.key = k; item.draggable = true; item.setAttribute("role", "listitem");
        const box = el("input"); box.type = "checkbox"; box.checked = !p.hidden.has(k); box.disabled = k === "name";
        box.onchange = () => { box.checked ? p.hidden.delete(k) : p.hidden.add(k); clearCellSel(); remember(); repaint(); };
        item.append(box, el("span", c.label + (c.edit ? " ✎" : "")));
        list.append(item);
      }
      side.replaceChildren(el("h3", "Columns"), el("p", "Drag to reorder. ✎ marks constraints you can edit.", "cm-hint"), list,
        button("Reset columns", () => { delete state.per[state.tab]; delete prefs[state.tab]; remember(); repaint(); paintColumns(); }));
    }
    // -------- templates panel (ECSets)
    function toggleTemplates() { if (!side.hidden && side.dataset.kind === "templates") { side.hidden = true; return; } side.dataset.kind = "templates"; side.hidden = false; paintTemplates(); }
    function paintTemplates() {
      const Mo = getModel(), list = templates(Mo.set), kind = state.tab === "pairs" ? "pair" : "net";
      const picked = rows.filter(r => state.sel.has(r.key));
      const memberNames = state.tab === "classes" ? picked.flatMap(r => r.nets) : picked.map(r => r.name);
      const box = el("div", null, "cm-tpl");
      box.append(el("h3", "Templates (ECSets)"), el("p", "A template is a net class or pair class whose rules carry its constraints. Nets or pairs that join it follow them.", "cm-hint"));
      const name = el("input"); name.placeholder = "New template name"; name.setAttribute("aria-label", "New template name");
      const one = picked.length === 1 && state.tab !== "classes" ? picked[0] : null;
      const make = button("Create from " + (one ? one.name : "selected " + kind), () => {
        if (!one) { say("Select one " + kind + " row to copy its constraints.", true); return; }
        if (commit("", set => { const r = createTemplate(set, name.value.trim(), kind === "pair" ? {pair: one.name} : {net: one.name}, getModel()); return "Template " + r.template + " created: " + r.rules.join(", "); })) paintTemplates();
      });
      make.disabled = !one;
      box.append(el("label", "From the selected row", "cm-hint"), name, make);
      const ul = el("div", null, "cm-tpl-list");
      for (const t of list.filter(t => t.kind === kind)) {
        const item = el("div", null, "cm-tpl-item");
        const ap = button("Apply to " + memberNames.length + " selected", () => {
          if (!memberNames.length) { say("Select the " + kind + " rows to apply " + t.name + " to.", true); return; }
          if (commit("", set => { const r = applyTemplate(set, t.name, memberNames); return "Applied " + t.name + " to " + r.added + " more " + kind + (r.added === 1 ? "" : "s") + " (" + r.members + " in all)."; })) paintTemplates();
        });
        ap.disabled = !memberNames.length;
        item.append(el("strong", t.name), el("span", t.members.length + " " + kind + (t.members.length === 1 ? "" : "s") + " · " + t.rules.length + " rules", "cm-hint"), ap);
        item.title = t.rules.join(", ");
        ul.append(item);
      }
      if (!ul.children.length) ul.append(el("p", "No " + kind + " templates yet.", "cm-hint"));
      box.append(ul);
      side.replaceChildren(box);
    }
    // -------- spacing and DFA matrices
    let clearanceHits = null;
    function runClearance() {
      try {
        const doc = board(), out = R().drc(doc, defs(), R().effective(doc, project()), {types: ["clearance"], limit: 5000});
        const Mo = getModel(), cls = Object.entries(Mo.set.netClasses || {}), byNet = new Map();
        for (const [c, ns] of cls) for (const n of ns) { if (!byNet.has(n)) byNet.set(n, []); byNet.get(n).push(c); }
        const netOf = new Map(); for (const i of doc.items) if (i.net) netOf.set(i.id, i.net);
        clearanceHits = new Map();
        for (const v of out.violations) {
          const a = byNet.get(netOf.get(v.id)) || ["All"], b = byNet.get(netOf.get(v.otherId)) || ["All"];
          for (const x of a) for (const y of b) { const k = [x, y].sort().join("\u0001"); clearanceHits.set(k, (clearanceHits.get(k) || 0) + 1); }
        }
        say(out.total + " clearance violation" + (out.total === 1 ? "" : "s") + " (" + out.stats.ms + " ms)." , out.total > 0);
        paintMatrix();
      } catch (e) { say(e.message, true); }
    }
    function matrixInput(valueMm, placeholder, onSet, label, source) {
      const i = el("input", null, source ? "ui-field ui-field-number" : "ui-field");
      if (source) i.dataset.valueSource = source;
      const orig = valueMm == null ? "" : String(R().units.value(valueMm, unit()));
      i.value = orig; i.placeholder = placeholder ?? ""; i.setAttribute("aria-label", label);
      i.onchange = () => {
        let v;
        try { v = parseValue({key: "x"}, i.value, unit()); } catch (e) { say(e.message, true); i.value = orig; return; }
        if (onSet(v) === false) i.value = orig;
      };
      i.onkeydown = e => { if (e.key === "Enter") i.blur(); };
      return i;
    }
    function paintMatrix() {
      const Mo = getModel();
      if (state.tab === "spacing") {
        const sp = Mo.spacing(), t = el("table", null, "cm-mtx");
        t.setAttribute("aria-label", "Class-to-class clearance");
        const hr = el("tr"); hr.append(el("th", "Clearance (" + unit() + ")"));
        for (const n of sp.names) hr.append(el("th", n));
        t.append(hr);
        sp.names.forEach((a, i) => {
          const tr = el("tr"); tr.append(el("th", a));
          sp.names.forEach((b, j) => {
            const td = el("td");
            if (j < i) { td.className = "mirror"; td.textContent = ""; tr.append(td); return; }
            const c = sp.cell(a, b), hits = clearanceHits?.get([a, b].sort().join("\u0001")) || 0;
            const inp = matrixInput(c.own ? c.gap : null, c.gap != null ? String(R().units.value(c.gap, unit())) : "", v => commit("", set => setSpacing(set, a, b, v)), "Clearance " + a + " to " + b, c.own ? "authored" : "inherited");
            td.title = c.own ? "Rule " + c.rule : "Inherited from " + (c.rule || "defaults") + ". Type a value to add a class-to-class rule.";
            td.append(inp);
            if (clearanceHits) { const b2 = el("span", hits ? String(hits) : "✓", "cm-hits " + (hits ? "fail" : "pass")); b2.title = hits ? hits + " violations" : "No violations"; td.append(b2); }
            tr.append(td);
          });
          t.append(tr);
        });
        // Per-net, per-pair, and same-net spacing rows beneath the class-to-class matrix.
        const secHead = el("div", null, "ui-section-head cm-spacing-sec");
        secHead.append(el("h3", "Per-Net & Per-Pair Spacing Rules", "ui-section-title"));
        const addBar = el("div", null, "cm-spacing-add");
        const scopeOpts = () => {
          const out = [["all:", "All"]];
          for (const n of sp.nets) out.push(["net:" + n, "Net: " + n]);
          for (const p of sp.pairs) out.push(["diffpair:" + p, "Pair: " + p]);
          for (const c of sp.names.filter(x => x !== "All")) out.push(["netclass:" + c, "Class: " + c]);
          return out;
        };
        const parseOpt = val => { const i = val.indexOf(":"); const k = val.slice(0, i), v = val.slice(i + 1); return k === "all" ? {kind: "all"} : {kind: k, value: v}; };
        const addOpts = (sel, opts) => { for (const [val, lbl] of opts) { const o = el("option", lbl); o.value = val; sel.append(o); } };
        const selType = el("select", null, "ui-field"); selType.setAttribute("aria-label", "Spacing rule type");
        addOpts(selType, [["clearance", "Different-net clearance"], ["sameNetClearance", "Same-net clearance"]]);
        const opts = scopeOpts();
        const selA = el("select", null, "ui-field"); selA.setAttribute("aria-label", "First scope"); addOpts(selA, opts);
        if (opts.length > 1) selA.value = opts[1][0];
        const selB = el("select", null, "ui-field"); selB.setAttribute("aria-label", "Second scope"); addOpts(selB, opts);
        selType.onchange = () => { if (selType.value === "sameNetClearance") selB.value = selA.value; };
        selA.onchange = () => { if (selType.value === "sameNetClearance") selB.value = selA.value; };
        const gapInp = el("input", null, "ui-field ui-field-number"); gapInp.placeholder = unit(); gapInp.value = String(R().units.value(0.2, unit())); gapInp.setAttribute("aria-label", "Clearance gap");
        const addBtn = button("Add spacing rule", () => {
          let v; try { v = parseValue({key: "gap", kind: "len"}, gapInp.value, unit()); } catch (e) { say(e.message, true); return; }
          if (commit("Add spacing rule", set => setSpacingRow(set, parseOpt(selA.value), parseOpt(selB.value), v, {type: selType.value}))) paintMatrix();
        });
        addBar.append(selType, selA, selB, gapInp, addBtn);

        const rt = el("table", null, "cm-dfa-list"), rh = el("tr");
        WaffleUI.labelBy(secHead.firstElementChild, rt);
        for (const h of ["Rule", "Kind", "Scope 1", "Scope 2", "Gap (" + unit() + ")", ""]) rh.append(el("th", h));
        rt.append(rh);
        for (const row of sp.rows) {
          const tr = el("tr");
          tr.append(
            el("td", row.name),
            el("td", row.type === "sameNetClearance" ? "Same-net" : "Different-net"),
            el("td", row.scope1Label),
            el("td", row.scope2Label)
          );
          const tdGap = el("td");
          tdGap.append(matrixInput(row.gap, "", v => {
            const ok = commit("Edit spacing row", set => setSpacingRow(set, row.scope1, row.scope2, v, {type: row.type, ruleId: row.id}));
            if (ok) paintMatrix();
            return ok;
          }, "Gap for " + row.name, "authored"));
          const tdDel = el("td");
          const delBtn = button("Remove", () => {
            if (commit("Remove spacing row", set => deleteSpacingRow(set, row.id))) paintMatrix();
          });
          delBtn.dataset.variant = "quiet"; delBtn.dataset.size = "sm";
          tdDel.append(delBtn);
          tr.append(tdGap, tdDel);
          rt.append(tr);
        }
        if (!sp.rows.length) {
          const tr = el("tr"), td = el("td", "No per-net, per-pair, or same-net spacing rules yet.");
          td.colSpan = 6; tr.append(td); rt.append(tr);
        }
        matrix.replaceChildren(
          el("p", "Class-to-class clearance. Blank cells inherit (grey). The lower triangle mirrors the upper one. Check clearance counts violations per pair.", "cm-hint"),
          t, secHead, addBar, rt
        );
        return;
      }
      // DFA
      const D = globalThis.WaffleDFA, r = dfaRule(Mo.set, false);
      const head2 = el("div", null, "cm-dfa-head");
      if (!D) { matrix.replaceChildren(el("p", "The DFA module (dfa.js) is not loaded.", "cm-hint")); return; }
      if (!r) {
        // No rule yet: the library's empty state; Add DFA rule is secondary (a live-editing tool has no primary).
        const add = button("Add DFA rule", () => { if (commit("", set => { dfaRule(set, true); return "DFA spacing rule added with the starter matrix."; })) repaint(); });
        const text = "Add one with the starter package matrix (0402–0402 0.2\u00a0mm, BGA–any 1.0\u00a0mm …).";
        matrix.replaceChildren(kit ? kit.empty({title: "No DFA spacing rule", text, actions: [add]}) : el("p", "No DFA spacing rule. " + text, "cm-hint")); return;
      }
      const en = el("input"); en.type = "checkbox"; en.checked = r.enabled; en.onchange = () => commit("", set => setDfa(set, {enabled: en.checked}));
      const mSel = el("select"); for (const [k, v] of [["body", "Body to body"], ["courtyard", "Courtyard to courtyard"]]) mSel.add(new Option(v, k)); mSel.value = r.measure;
      mSel.onchange = () => commit("", set => setDfa(set, {measure: mSel.value}));
      const sSel = el("select"); for (const [k, v] of [["same", "Same side (through-hole: both)"], ["both", "Both sides"]]) sSel.add(new Option(v, k)); sSel.value = r.sides;
      sSel.onchange = () => commit("", set => setDfa(set, {sides: sSel.value}));
      const dg = matrixInput(r.defaultGap, "", v => { if (v == null) return say("Default gap needs a value.", true); commit("", set => setDfa(set, {defaultGap: v})); }, "Default gap");
      const lab = (t, c) => { const l = el("label", null, "cm-field"); l.append(el("span", t), c); return l; };
      head2.append(lab("Enabled", en), lab("Measure", mSel), lab("Sides", sSel), lab("Default gap (" + unit() + ")", dg));
      const doc = board();
      const counts = doc ? D.boardTypes(doc, defs()) : new Map();
      const showAll = !doc || state.dfaAll === true;
      const types = ["any", ...D.TYPES.map(([k]) => k).filter(k => showAll || counts.has(k) || r.matrix.some(e => e.a === k || e.b === k))];
      if (doc) {
        const allBtn = button(showAll ? "Board package types" : "All package types", () => { state.dfaAll = !showAll; paintMatrix(); });
        head2.append(allBtn);
      }
      const t = el("table", null, "cm-mtx");
      t.setAttribute("aria-label", "Package-pair gaps");
      const hr = el("tr"); hr.append(el("th", "Gap (" + unit() + ")"));
      for (const k of types) { const th = el("th", D.label(k)); th.title = counts.get(k) ? counts.get(k) + " on this board" : ""; hr.append(th); }
      t.append(hr);
      types.forEach((a, i) => {
        const tr = el("tr"), th = el("th", D.label(a) + (counts.get(a) ? " · " + counts.get(a) : "")); tr.append(th);
        types.forEach((b, j) => {
          const td = el("td");
          if (j < i) { td.className = "mirror"; tr.append(td); return; }
          const e = r.matrix.find(x => x.a === a && x.b === b || x.a === b && x.b === a);
          const eff = a === "any" || b === "any" ? (e?.gap ?? null) : D.gapFor(r, a, b);
          td.append(matrixInput(e ? e.gap : null, eff != null ? String(R().units.value(eff, unit())) : "", v => commit("", set => setDfa(set, {a, b, gap: v})), "DFA gap " + a + " to " + b, e ? "authored" : "inherited"));
          tr.append(td);
        });
        t.append(tr);
      });
      if (!doc) {
        matrix.replaceChildren(head2, el("p", "Package-pair gaps. Add a PCB layout to run live DFA spacing checks against placed packages.", "cm-hint"), t);
        return;
      }
      const res = D.check(doc, defs(), r, {limit: 1000});
      const vt = el("table", null, "cm-dfa-list"), vh = el("tr");
      vt.setAttribute("aria-label", "DFA violations");
      for (const h of ["Components", "Packages", "Gap", "Required"]) vh.append(el("th", h));
      vt.append(vh);
      for (const v of res.violations.slice(0, 300)) {
        const tr = el("tr"); tr.tabIndex = 0;
        tr.append(el("td", v.refs.join(" ↔ ")), el("td", v.types.map(D.label).join(" ↔ ")), el("td", String(R().units.value(v.actual, unit())), "num bad"), el("td", String(R().units.value(v.required, unit())), "num"));
        tr.onclick = () => { if (host) { if (host.currentId?.() !== doc.id) host.selectDocument?.(doc.id); host.select?.([v.id, v.otherId], v.id); host.centerOn?.(v.at); } };
        vt.append(tr);
      }
      const note = el("p", res.violations.length ? res.violations.length + " DFA violation" + (res.violations.length === 1 ? "" : "s") + " among " + res.parts + " components (" + res.ms + " ms). Click one to show it." : "No DFA violations among " + res.parts + " components.", "cm-hint" + (res.violations.length ? " bad" : ""));
      matrix.replaceChildren(head2, el("p", "Package-pair gaps. Blank cells use the type–any entries, then the default gap (grey shows the effective value). Live while placing and dragging (Tools › Live DFA spacing check).", "cm-hint"), t, note, vt);
    }
    // -------- CSV
    async function exportCsv() {
      try {
        const Mo = getModel(), text = state.tab === "dfa" ? "" : csv(Mo, state.tab, {keys: cols.map(c => c.key), rows});
        const name = (board()?.name || project().name || "Project").replace(/[\\/:*?"<>|]/g, "-") + "-constraints-" + state.tab + ".csv";
        const out = state.tab !== "dfa" ? text : [["a", "b", "gap (mm)"], ...(dfaRule(Mo.set, false)?.matrix || []).map(e => [e.a, e.b, e.gap])].map(l => l.map(csvCell).join(",")).join("\r\n") + "\r\n";
        await (host?.exportFile || ctx.exportFile)(name, out);
        say("Exported " + name);
      } catch (e) { say(e.message, true); }
    }
    d.addEventListener("keydown", e => { if (e.key === "Escape" && !hasEditor()) { e.preventDefault(); d.close(); } });
    // -------- live updates: edits, undo, other tools
    // The manager belongs to the project it was opened on: it closes when another project is shown (leaving the
    // project first commits a cell being edited, as its blur would), or when its board is deleted.
    let rt = 0;
    const gone = () => boardId && !project().documents.some(x => x.id === boardId);
    const off = [host?.on?.("change", () => { if (gone()) { d.close(); return; } clearTimeout(rt); rt = setTimeout(() => { if (d.isConnected && !hasEditor()) { if (!side.hidden) side.dataset.kind === "templates" ? paintTemplates() : null; repaint(); } }, 150); }),
      host?.on?.("document", () => { if (gone()) d.close(); }),
      host?.on?.("replace", detail => { if (!detail?.sameProject) d.close(); }),
      globalThis.WaffleLeaveProject?.register?.("constraint-manager", {order: "input", ask(t) { if (!t.sameProject && !t.inactive && hasEditor()) editor.leave?.(); return true; }})];
    document.body.append(d);
    openDialog = d;
    switchTab(state.tab);
    // Hosted by the tool surface in the bottom dock where there is one; without it (a headless page) the content stands alone.
    const shell = globalThis.WaffleShell;
    if (shell?.openTool) shell.openTool({id: "constraints", title: "Constraint manager", scope: "any", defaultHost: "bottom", preferredDockArea: "bottom",
      defaultSize: {w: 1000, h: 380}, minSize: {w: 420, h: 200}, rememberPosition: true, tearable: false, className: "cm-dialog",
      build(ctx) { handle = ctx; return {content: d, footer: foot}; }, onClose: cleanup}).then(h => {
        if (!h) { cleanup(); return; }
        const tool = handle; handle = {setBadge: n => tool.setBadge(n), close: () => h.close(), reveal: () => h.reveal()};
        paintSummary(); search.focus();
      }, e => { cleanup(); ctx.info?.(e.message); });
    else { document.body.append(d, foot); search.focus(); }
    return d;
  }

  // Design › Constraint manager… (editor action "constraints", loaded on first use by WaffleLazy).
  if (globalThis.WaffleNavCommon?.ready && typeof document !== "undefined")
    WaffleNavCommon.ready(h => h.registerAction("constraints", () => open({project: h.project(), doc: h.doc(), defs: h.defs(), info: h.info, edit: h.edit, exportFile: h.exportFile})));

  return Object.freeze({COLUMNS, TABS, model, buildIndex, buildSchematicIndex, setCell, setCells, copyRange, pasteRange, setSpacing, setSpacingRow, deleteSpacingRow, setDfa, dfaRule, parseValue, templates, createTemplate, applyTemplate, csv, headless, open, MARK});
})();
