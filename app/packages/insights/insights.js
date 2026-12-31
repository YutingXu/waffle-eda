"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");

if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleEditSummary && typeof require === "function") require("../../kernel/transactions/edit-summary.js");
// Design Insights: advice about choices that are valid but not ideal (a narrow neck in a pour, a
// high-speed track crossing a split in its reference plane, a decoupling capacitor far from its
// pin, a likely typo in a net name ...), the way an IDE hints at code. Insights are not
// violations: they never fail DRC, ERC or Release, have their own quiet look (insights-ui.js) and
// can be dismissed. This file is the DOM-free engine; the checks are insights-pcb.js and
// insights-sch.js, the canvas markers, card, Messages group and Preferences page insights-ui.js.
//
// Checks: register({id, kind:"pcb"|"schematic", severity:"tip"|"advice", title, why, learnMore,
//   scope, heavy?, needs?, dirtyKinds?, reach?, follow?, defaults, settings?, run(ctx, scope)}) where run
//   returns (or, as a generator, yields its way to) [{objects, at, line?, box?, message, why?,
//   sig, net?, fix?: {label, apply(doc, project, defs, touched)}}]. A message or label with
//   lengths in it is given as parts (Waffle.units.phrase). A fix that pushes onto touched what it
//   changed ({doc, items}, as the undo journal's hints) has said all of it; one that pushes nothing has
//   the whole project compared. Scopes, for incremental runs:
//     net    run(ctx, {nets, kept}) re-checks the nets the edit touched (old and new nets of each
//            object); kept is the insights of the other nets, which stay as they are (a check
//            that reports a pair of nets once reads there which pairs are already reported)
//            alsoNets(ctx, change) names more nets the change concerns, or null for all of them
//            (a moved stitching via, changed copper under a track); change is {edits: [{id, was,
//            now}], dirty, kinds, copper}, was and now the object as it was and as it is
//            (WaffleEditSummary's sides: {item, kind, nets, box("extent")}; null when it was not
//            there) and copper {before, after, boxes, layers} when poured regions were replaced
//            (boxes: where the copper differs, null when that is not known; layers: the same
//            boxes by layer, [{layer, boxes}])
//            dirtyKinds (optional): the check runs only when an object of one of these kinds changed
//     area   run(ctx, {boxes}) re-checks objects whose boxes meet the edited region grown by reach
//            areaInput(ctx, dirty, kinds) may invalidate the whole area check via its stamp or changed flag
//     object run(ctx, {ids}) re-checks the objects the edit changed (ids: their ids; one may be gone);
//            the findings about other objects stay. dirtyKinds as for net
//     doc    re-runs when an object of one of dirtyKinds (default: any) changed
//     pour   re-runs when the poured regions were replaced or an object of one of dirtyKinds (default: any) changed;
//            the check memoises per poured region (regions are replaced on repour), and returns the
//            raw finding it returned before for a region whose finding is the same (it stays listed)
//   inputStamp(project, doc, defs, opts) (optional): a stamp of what the check reads beside the
//   edited objects; when it differs from the last pass's, the check runs whole.
//   copper: true marks a check that reads the poured copper. A refill is not an edit of the
//   board's objects, so the engine keeps the regions each pass saw and compares them itself.
//   `null` in scope means everything (first run, rules or library changed, large edit).
//
// Engine: engine() → {*update(project, doc, defs, journal, opts), list(docId), delta(docId), reset()}; journal
//   names the undo journal ({store, settle}), which the engine reads from its own cursor as one
//   summary of what changed (WaffleEditSummary). Each yield is a checkpoint where the caller
//   may pause (idle slices) or abandon the run (a newer edit), so it never blocks input. The
//   engine's own walks of the board yield every few milliseconds, and ctx.due() tells a check
//   when it is time for it to yield.
//   opts.skipHeavy (Efficiency mode) leaves cached heavy checks alone; the ones an edit concerned
//   are owed (state(docId).owed, result.owed) and re-run whole by the next pass without it. A
//   check that keeps something of its own between passes is given each skipped pass's change
//   (follow(ctx, change), as alsoNets is), so it can follow the edits all the same.
// Headless: analyze(project, doc, defs, opts) → {insights, notes, ms} (full run, synchronous);
//   headless(args, {project}) is MCP list_insights.
//
// Dismissals are stored with the project so collaborators share them (docs/format-versioning.md):
//   project.insights = {version:1, dismissed:{<key>: {check, doc, objects, sig, date, title?}},
//                       muted:{<check>: {date}}}
//   key = check + ":" + hash(sorted object ids + "|" + sig). The sig is a coarse geometry signature
//   chosen by the check so the key survives a move (positions relative to the object, distances
//   bucketed) but a meaningful change (a different width, net or layer) raises the insight again.
//   Optional and additive: older builds keep the field unchanged; a store with a newer version is
//   read as far as it matches version 1 and never rewritten here except to add records.
globalThis.WaffleInsights = (() => {
  const G = globalThis, A = () => G.Waffle;
  const STORE_VERSION = 1, MAX_DISMISSED = 20000, KINDS = ["pcb", "schematic"], SEVERITIES = ["tip", "advice"];
  const SENSITIVITY = Object.freeze({low: "low", normal: "normal", high: "high"});
  const now = () => G.performance?.now?.() ?? Date.now();
  const r3 = v => Math.round(v * 1000) / 1000 + 0;
  const order = (a, b) => (a.severity === b.severity ? 0 : a.severity === "advice" ? -1 : 1) || a.at[1] - b.at[1] || a.at[0] - b.at[0];
  // i18n (docs/translating.md): headless (MCP, tests) keeps English through the stub.
  // ")" is ")" after a placeholder: scripts/i18n-extract.py ends a define() table at the first "})".
  const I18N = G.WaffleI18n || {define: m => (k, a) => m[k].replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s)};
  const t = I18N.define({
    "insights.group": "Design insights",
    "insights.source": "Insight · {title}",
    "insights.summary_one": "{count} design insight · advice only: insights never fail DRC, ERC or Release", "insights.summary": "{count} design insights · advice only: insights never fail DRC, ERC or Release",
    "insights.summary_none": "No design insights on this document",
    "insights.dismissed_summary": "{count} dismissed (Preferences › Design insights shows them again)"
  });

  // ---------------------------------------------------------------- geometry helpers (shared by the checks)
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  function segDist(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
    const u = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
    return {d: Math.hypot(a[0] + u * dx - p[0], a[1] + u * dy - p[1]), t: u, at: [a[0] + u * dx, a[1] + u * dy]};
  }
  const segSeg = globalThis.WaffleGeometry.segmentDistance;
  const inside = globalThis.WaffleGeometry.inRing;
  const union = (a, b) => !a ? b && b.slice() : !b ? a.slice() : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  const grow = (b, m) => b && [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
  const overlaps = (b, q) => !!b && !!q && b[0] <= q[2] && b[2] >= q[0] && b[1] <= q[3] && b[3] >= q[1];
  const inBox = (p, b) => !!p && p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
  // Findings round their location via r3 (1 µm grid); area checks test candidate points with the same
  // rounding and expand spatial search boxes by 1e-3 (> 0.5 µm + float64 rounding) so coarse box overlap
  // never drops a candidate whose r3-rounded point falls on the boundary.
  const inArea = (p, b) => !!p && inBox([r3(p[0]), r3(p[1])], b);
  const areaBoxes = boxes => boxes ? boxes.map(b => grow(b, 1e-3)) : null;
  // Multi-level spatial index preserving insertion order: delegates to WaffleSpatial when loaded,
  // else uses WaffleGeometry.boxGrid (for workers such as design-worker schematic-insights that load
  // geometry.js without spatial.js). Guards non-finite/non-positive pitch.
  function spatialIndex(items, getBox, pitch = 4) {
    const p0 = Number.isFinite(pitch) && pitch > 0 ? pitch : 4;
    if (G.WaffleSpatial?.create) return G.WaffleSpatial.create(items, getBox, p0);
    const {boxGrid, safeCell} = G.WaffleGeometry;
    const levels = new Map(), stored = [], boxes = new Float64Array(items.length * 4);
    const span = (b, s) => (Math.floor(b[2] / s) - Math.floor(b[0] / s) + 1) * (Math.floor(b[3] / s) - Math.floor(b[1] / s) + 1);
    const walkable = (b, s) => b.every(v => safeCell(Math.floor(v / s)));
    for (let i = 0; i < items.length; i++) {
      const b = getBox(items[i]);
      if (!b || !b.every(Number.isFinite)) continue;
      let s = p0;
      while (span(b, s) > 24 || !walkable(b, s)) s *= 4;
      const id = stored.length;
      stored.push(items[i]);
      boxes[4 * id] = b[0]; boxes[4 * id + 1] = b[1]; boxes[4 * id + 2] = b[2]; boxes[4 * id + 3] = b[3];
      let g = levels.get(s); if (!g) levels.set(s, g = boxGrid(s));
      g.insert(id, b[0], b[1], b[2], b[3]);
    }
    return {
      query(q) {
        const hits = [];
        const add = id => { const o = 4 * id; if (boxes[o] <= q[2] && boxes[o + 2] >= q[0] && boxes[o + 1] <= q[3] && boxes[o + 3] >= q[1]) hits.push(id); };
        for (const g of levels.values()) g.query(q[0], q[1], q[2], q[3], add);
        hits.sort((a, b) => a - b);
        return hits.map(id => stored[id]);
      }
    };
  }
  // A uniform grid of boxes: insert(box, v), query(box, fn) visits each value once per query.
  function grid(cell = 2) {
    const m = new Map(), k = (x, y) => x * 73856093 ^ y * 19349663;
    let tick = 0;
    return {
      insert(b, v) {
        if (!b || !b.every(Number.isFinite)) return;
        const e = {v, b, t: 0};
        for (let x = Math.floor(b[0] / cell); x <= Math.floor(b[2] / cell); x++) for (let y = Math.floor(b[1] / cell); y <= Math.floor(b[3] / cell); y++) {
          const c = k(x, y); let l = m.get(c); if (!l) m.set(c, l = []); l.push(e);
        }
      },
      query(b, fn) {
        const id = ++tick;
        for (let x = Math.floor(b[0] / cell); x <= Math.floor(b[2] / cell); x++) for (let y = Math.floor(b[1] / cell); y <= Math.floor(b[3] / cell); y++)
          for (const e of m.get(k(x, y)) || []) if (e.t !== id) { e.t = id; if (overlaps(e.b, b)) fn(e.v); }
      }
    };
  }
  // Short, stable hash (two FNV-like lanes, as drc-waivers.js).
  function hash(s) {
    let h1 = 2166136261, h2 = 5381;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2, 33) ^ c; }
    return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
  }
  // Net name classes (as si.js / return-path.js).
  // net-intent.js (isSupply) when loaded; this regex is the fallback for one release (docs/design/net-intent.md §15).
  const POWER_RE = /^(?:[ADPS]?GND\w*|GND\w*|VSS\w*|VCC\w*|VDD\w*|VEE\w*|VBUS\w*|VBAT\w*|VIN\w*|PWR\w*|[+-]?\d+V\d*\w*|[+-]?\d+(?:\.\d+)?V\w*|P\d+V\d*\w*|\+\w+)$/i;
  const POWER = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isSupply ? N.isSupply(String(n ?? "")) : POWER_RE.test(n); }};
  // net-intent.js (isGround) when loaded; this regex is the fallback for one release (docs/design/net-intent.md §15).
  const GROUND_RE = /^(?:[ADPSC]?GND\w*|GND\w*|VSS\w*|EARTH|CHASSIS|PGND|0V)$/i;
  const GROUND = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isGround ? N.isGround(String(n ?? "")) : GROUND_RE.test(n); }};
  const isGround = n => !!n && GROUND.test(n);
  const isPower = n => !!n && POWER.test(n) && !GROUND.test(n);
  // High-speed by name: clocks, USB, DDR, HDMI, PCIe, SATA, LVDS/MIPI, Ethernet, SerDes, RF, fast memories.
  const FAST = /(?:^|[_\-./\s])(?:\w*CLK\w*|\w*CLOCK\w*|XTAL\w*|OSC\w*|USB\w*|D[PM]\d*|[PN]$|DQS?\w*|DDR\w*|HDMI\w*|TMDS\w*|PCIE?\w*|PCI_E\w*|SATA\w*|LVDS\w*|MIPI\w*|CSI\w*|DSI\w*|ETH\w*|RGMII\w*|RMII\w*|MDI\w*|TX[PN]?\d*|RX[PN]?\d*|SERDES\w*|RF\w*|ANT\w*|QSPI\w*|SDIO\w*|EMMC\w*|SCLK|MCLK|BCLK|LRCLK)(?:$|[_\-./\s\d])/i;
  const fastName = n => !!n && !POWER.test(n) && (FAST.test(n) || /^(?:CLK|CLOCK|USB|DDR|HDMI|PCIE|SATA|LVDS|MIPI|ETH|RF)/i.test(n));

  // ---------------------------------------------------------------- registry and settings
  const CHECKS = new Map();
  function register(spec) {
    if (!spec || typeof spec.id !== "string" || !/^[a-z][\w-]{1,40}$/i.test(spec.id)) throw Error("An insight check needs an id.");
    if (!KINDS.includes(spec.kind) || !SEVERITIES.includes(spec.severity || "tip") || typeof spec.run !== "function") throw Error("Insight check " + spec.id + " is incomplete.");
    CHECKS.set(spec.id, Object.freeze({scope: "doc", reach: 1, heavy: false, defaults: {}, settings: [], on: true, ...spec, severity: spec.severity || "tip"}));
    return CHECKS.get(spec.id);
  }
  const checks = kind => [...CHECKS.values()].filter(c => !kind || c.kind === kind);
  const pref = (k, d) => { try { const v = G.WafflePref?.get?.(k, d); return v ?? d; } catch { return d; } };
  // Thresholds of a check: its defaults, the sensitivity preset (defaults[sensitivity] overrides), then
  // explicit values (opts.settings[check][key] headless, else Preferences insights.<check>.<key>).
  function settingsFor(check, opts = {}) {
    const sens = SENSITIVITY[opts.sensitivity ?? (opts.prefs === false ? "normal" : pref("insights.sensitivity", "normal"))] || "normal";
    const out = {};
    for (const [k, v] of Object.entries(check.defaults || {})) out[k] = v && typeof v === "object" && !Array.isArray(v) ? (v[sens] ?? v.normal) : v;
    const given = opts.settings?.[check.id];
    for (const s of check.settings || []) {
      const v = given && Object.hasOwn(given, s.key) ? given[s.key] : opts.prefs === false ? undefined : pref("insights." + check.id + "." + s.key, undefined);
      if (v != null && v !== "" && Number.isFinite(+v)) out[s.key] = Math.min(s.max ?? Infinity, Math.max(s.min ?? -Infinity, +v));
    }
    out.sensitivity = sens;
    return out;
  }
  function enabledChecks(kind, opts = {}) {
    const only = opts.checks ? new Set(opts.checks) : null;
    return checks(kind).filter(c => only ? only.has(c.id) : opts.prefs === false ? c.on !== false : pref("insights.check." + c.id, c.on !== false) !== false);
  }

  // ---------------------------------------------------------------- dismissals (project.insights)
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const safeKey = k => typeof k === "string" && k.length <= 120 && !["__proto__", "constructor", "prototype"].includes(k);
  function keyOf(checkId, ins, pad = ins.subject?.padKey) {
    const objs = [...new Set((ins.objects || []).map(String))].sort().join(",");
    return checkId + ":" + hash(objs + "|" + String(ins.sig ?? "") + (pad ? "|pad:" + pad : ""));
  }
  // The store as read: well-formed parts only, so a damaged or hand-edited file never breaks anything.
  function store(project) {
    const s = project?.insights;
    if (!plain(s)) return {dismissed: {}, muted: {}, ok: s == null, version: STORE_VERSION};
    const dismissed = plain(s.dismissed) ? s.dismissed : {}, muted = plain(s.muted) ? s.muted : {};
    return {dismissed, muted, ok: true, version: Number.isInteger(s.version) ? s.version : STORE_VERSION};
  }
  function writable(project) {
    if (!project || typeof project !== "object") throw Error("No project to keep the dismissal in.");
    let s = project.insights;
    if (s == null) s = project.insights = {version: STORE_VERSION, dismissed: {}, muted: {}};
    if (!plain(s)) throw Error("The project's design insights store is not readable by this version; nothing was changed.");
    if (!Number.isInteger(s.version)) s.version = STORE_VERSION;
    if (s.dismissed == null) s.dismissed = {};
    if (s.muted == null) s.muted = {};
    if (!plain(s.dismissed) || !plain(s.muted)) throw Error("The project's design insights store is not readable by this version; nothing was changed.");
    return s;
  }
  const today = () => new Date().toISOString().slice(0, 10);
  // Dismiss one insight (call inside the editor's edit() so it is one undo step).
  function dismiss(project, ins, o = {}) {
    const s = writable(project), key = ins.key || keyOf(ins.check, ins);
    if (!safeKey(key)) throw Error("This insight cannot be dismissed.");
    if (!Object.hasOwn(s.dismissed, key) && Object.keys(s.dismissed).length >= MAX_DISMISSED) throw Error("This project already has " + MAX_DISMISSED + " dismissed insights.");
    s.dismissed[key] = {check: ins.check, doc: ins.doc || "", objects: (ins.objects || []).slice(0, 50).map(String), sig: String(ins.sig ?? "").slice(0, 200),
      date: o.date || today(), ...(ins.title ? {title: String(ins.title).slice(0, 120)} : {}), ...(o.note ? {note: String(o.note).slice(0, 500)} : {})};
    return key;
  }
  // Dismiss every insight of a check for this project ("Dismiss all of this kind").
  function mute(project, checkId, o = {}) {
    if (!CHECKS.has(checkId) && !o.force) throw Error("Unknown insight check " + checkId + ".");
    writable(project).muted[checkId] = {date: o.date || today()};
  }
  // Show dismissed insights again: one key, every key of a check ({check}), or all (no argument).
  function restore(project, key, o = {}) {
    const s = project?.insights;
    if (!plain(s)) return 0;
    let n = 0;
    if (plain(s.dismissed)) for (const k of Object.keys(s.dismissed)) {
      const r = s.dismissed[k];
      if (key != null ? k === key : !o.check || r?.check === o.check) { delete s.dismissed[k]; n++; }
    }
    if (key == null && plain(s.muted)) for (const k of Object.keys(s.muted)) if (!o.check || k === o.check) { delete s.muted[k]; n++; }
    return n;
  }
  const isDismissed = (st, ins) => Object.hasOwn(st.muted, ins.check) || Object.hasOwn(st.dismissed, ins.key) ||
    !!ins.dismissalKeys?.some(key => Object.hasOwn(st.dismissed, key));
  function dismissedCount(project) { const s = store(project); return Object.keys(s.dismissed).length + Object.keys(s.muted).length; }

  // ---------------------------------------------------------------- context (lazy board facts)
  const lazyProp = (o, name, f) => Object.defineProperty(o, name, {configurable: true, enumerable: false, get() { const v = f(); Object.defineProperty(o, name, {value: v}); return v; }});
  // A part's lands are those of the footprint it is placed with (one of several, by its footprintName).
  function pcbPads(doc, defs, i) {
    if (i.kind === "pad") return [i];
    if (i.kind !== "part") return [];
    return Waffle.placedFootprint(defs, i, doc)?.pads || [];
  }
  // What one object draws, measured as the navigation views do, with the lands of its shaped pads:
  // a check whose verdict reads an object's own outline uses it (a silk label's box against a pad).
  // Which objects lie in a region is asked of ctx.boxOf and ctx.itemsIn, whose boxes are
  // WaffleEditSummary's.
  function itemBox(doc, defs, i, copper) {
    let box = null;
    try { const b = G.WaffleNavCommon?.itemBox?.(doc, defs, i); if (b && b.every(Number.isFinite)) box = b; } catch { /* fall back */ }
    if (!box && Array.isArray(i.points) && i.points.length) {
      for (const p of i.points) box = union(box, [p[0], p[1], p[0], p[1]]);
      box = grow(box, (+i.width || 0) / 2);
    }
    if (!box && i.kind === "part") {
      try { for (const p of A().pins(i, defs.get(i.def), doc.kind)) { const r = Math.max(+p.w || 0, +p.h || 0, +p.diameter || 0) / 2 || .3; box = union(box, [p.at[0] - r, p.at[1] - r, p.at[0] + r, p.at[1] + r]); } } catch { box = null; }
    }
    if (doc.kind === "pcb" && (i.kind === "part" || i.kind === "pad")) {
      const C = WaffleLandContours, part = i.kind === "part" ? i : null;
      for (const p of pcbPads(doc, defs, i)) if (p.padStack || p.poly) {
        for (const q of C.placedCopper(p, part, copper)) box = union(box, C.contactBox(q));
      }
    }
    if (box || !Number.isFinite(i.x)) return box;
    const r = i.kind === "part" ? 2 : Math.max(+i.diameter || 0, +i.w || 0, +i.h || 0) / 2 || .5;
    return [i.x - r, i.y - r, i.x + r, i.y + r];
  }
  const LANDS = ["part", "pad"];
  function invertNetClasses(map) {
    const by = new Map();
    for (const [k, v] of Object.entries(map || {})) if (Array.isArray(v)) for (const n of v) {
      let l = by.get(n);
      if (!l) by.set(n, l = [k]);
      else if (l[l.length - 1] !== k) l.push(k);
    }
    return by;
  }
  function context(project, doc, defs, opts = {}) {
    const copper = WaffleLandContours.copperLookup(doc, defs);
    const ctx = {project, doc, defs, kind: doc.kind, opts, notes: [], memo: opts.memo || new Map(), t, I18N,
      dist, segDist, segSeg, inside, union, grow, overlaps, inBox, inArea, areaBoxes, grid, hash, isGround, isPower, fastName, POWER, GROUND, r3, itemBox: i => itemBox(doc, defs, i, copper)};
    // An object by its id: from the engine's indexes when it has them (no walk of the board).
    lazyProp(ctx, "byId", () => opts.itemOf ? {get: opts.itemOf, has: id => opts.itemOf(id) != null} : new Map(doc.items.map(i => [i.id, i])));
    lazyProp(ctx, "rules", () => { try { return G.WaffleRules?.migrate?.(G.WaffleRules.stored(doc, project)) ?? null; } catch { return null; } });
    lazyProp(ctx, "compiledRules", () => { try { return G.WaffleRules?.compiled?.(doc, {project, defs}) || null; } catch { return null; } });
    lazyProp(ctx, "query", () => { try { return G.WaffleRules?.resolver?.(doc, {project, compiled: ctx.compiledRules}) || null; } catch { return null; } });
    // Anchors for net topology, and exact placed contacts for spatial warnings. only: the pads of
    // one net (the others are not placed).
    const padsOf = (items, only) => {
      const out = [];
      for (const i of items) {
        const part = i.kind === "part" ? i : null;
        for (const pad of pcbPads(doc, defs, i)) {
          const net = WaffleResolvedLand.padNet(pad, part) || "";
          if (only !== undefined && net !== only) continue;
          out.push({id:i.id, part, pad, net, number:String(pad.number ?? ""), at:WaffleResolvedLand.place(pad,part).at});
        }
      }
      return out;
    };
    // The placed lands of some parts and pads, as padGrid grids them: [box, land] for each. A pass
    // of the engine keeps the latest it read (opts.lands: id → {item, list}, the edited objects taken
    // out at the start of each pass), so an edit places the lands of the parts around it once.
    const LAND_KEEP = 32, lands = opts.lands || null, landMemo = lands ? null : new Map();
    const landEntry = i => {
      let e = (lands || landMemo).get(i.id);
      if (e && e.item === i) { if (lands) { lands.delete(i.id); lands.set(i.id, e); } return e; }
      const C = WaffleLandContours, list = [];
      for (const p of padsOf([i])) for (const q of C.placedCopper(p.pad, p.part, copper)) list.push(C.contactBox(q), {...p, ...q});
      e = {item: i, list};
      (lands || landMemo).set(i.id, e);
      if (lands && lands.size > LAND_KEEP) lands.delete(lands.keys().next().value);
      return e;
    };
    // The boxes of an object's lands (4 numbers each, NaN for none), kept from pass to pass for every
    // object a pass read (opts.landBoxes: id → {item, boxes}; the edited objects are taken out at the
    // start of each pass, and a whole-board pass fills it as it grids every land).
    const landBoxes = opts.landBoxes || null;
    const boxesOf = list => { const b = new Float64Array(list.length * 2); for (let j = 0; j < list.length; j += 2) { const q = list[j]; for (let c = 0; c < 4; c++) b[2 * j + c] = q && Number.isFinite(q[c]) ? q[c] : NaN; } return b; };
    const landBoxesOf = i => {
      const e = landBoxes?.get(i.id);
      if (e && e.item === i) return e.boxes;
      const b = boxesOf(landEntry(i).list);
      landBoxes?.set(i.id, {item: i, boxes: b});
      return b;
    };
    // The lands that meet a box, read from the parts and pads there, in the order a grid of every
    // land (padGrid) gives them: by the first cell of the box each meets (columns, then rows), then
    // in document order. Only an object with a land that meets the box has its lands placed.
    // among: the parts and pads around the places a check asks about, read once (in document order).
    const LCELL = 2, landsAt = (b, fn, among) => {
      const cand = [], near = [];
      // (among's objects by their boxes, gridded when first asked; those met are put in document order)
      if (!among.grid) { among.grid = grid(LCELL); for (const i of among.items) among.grid.insert(ctx.boxOf(i), i); }
      among.grid.query(b, i => near.push(i));
      if (near.length > 1) near.sort((u, v) => ctx.rank(u) - ctx.rank(v));
      for (const i of near) {
        const B = landBoxesOf(i);
        let l = null;
        // (a box with a NaN meets nothing, as the grid leaves it out)
        for (let j = 0; j < B.length; j += 4) if (B[j] <= b[2] && B[j + 2] >= b[0] && B[j + 1] <= b[3] && B[j + 3] >= b[1]) { l ??= landEntry(i).list; cand.push(l[j / 2], l[j / 2 + 1]); }
      }
      if (cand.length > 2) {
        const bx = Math.floor(b[0] / LCELL), by = Math.floor(b[1] / LCELL), n = cand.length / 2, at = new Array(n), cx = new Float64Array(n), cy = new Float64Array(n);
        for (let j = 0; j < n; j++) { const q = cand[2 * j]; at[j] = j; cx[j] = Math.max(bx, Math.floor(q[0] / LCELL)); cy[j] = Math.max(by, Math.floor(q[1] / LCELL)); }
        at.sort((u, v) => cx[u] - cx[v] || cy[u] - cy[v] || u - v);
        for (const j of at) fn(cand[2 * j + 1]);
      } else if (cand.length) fn(cand[1]);
    };
    lazyProp(ctx, "pads", () => padsOf(doc.items));
    ctx.boxOf = i => opts.boxOf?.(i.id) ?? G.WaffleEditSummary.box("extent", i, doc, defs, copper);
    // An object's place in the document's list, and whether a net is on the board (with the engine's
    // indexes; a headless context reads the list).
    lazyProp(ctx, "order", () => new Map(doc.items.map((i, k) => [i, k])));
    ctx.rank = opts.rank ?? (i => ctx.order.get(i) ?? Infinity);
    ctx.netHas = net => opts.netHas ? opts.netHas(net) : ctx.netItems.has(net);
    // Whether a net has an object of a kind (a track), without listing the net's objects.
    ctx.netHasKind = (net, kind) => opts.netHasKind ? opts.netHasKind(net, kind) : (ctx.netItems.get(net) || []).some(i => i.kind === kind);
    // The engine's pass (pass: {from, to}, the tokens of the indexes it starts from and leaves; change:
    // what the edits since the last pass changed, as alsoNets is given it); null headless or on a full pass.
    ctx.pass = opts.pass ?? null;
    ctx.change = opts.change ?? null;
    // The objects whose boxes meet one of boxes (null: every object), in document order. keep: the
    // objects the caller wants; kinds: the kinds it asks about (null: every kind), the others left out;
    // any: a caller that reads each object alone, which takes them in any order.
    ctx.itemsIn = (boxes, keep = null, kinds = null, any = false) => !boxes ? (kinds ? doc.items.filter(i => kinds.includes(i.kind)) : doc.items) : opts.itemsIn ? opts.itemsIn(boxes, keep, kinds, any) :
      doc.items.filter(i => { if (kinds && !kinds.includes(i.kind) || keep && !keep(i)) return false; const b = ctx.boxOf(i); return b && boxes.some(q => overlaps(b, q)); });
    // The lands meeting a box, in the order of the grid of every land: fn(land) for each. among (a
    // pass over some boxes): the parts and pads in boxes that hold every box asked about.
    ctx.landsIn = boxes => boxes ? {items: ctx.itemsIn(boxes, null, LANDS, true), grid: null} : null;
    ctx.landsAt = (among, b, fn) => among ? landsAt(b, fn, among) : ctx.padGrid.query(b, fn);
    lazyProp(ctx, "padGrid", () => {
      const C = WaffleLandContours, g = grid(2);
      for (const i of doc.items) {
        const list = [];
        for (const p of padsOf([i])) for (const q of C.placedCopper(p.pad, p.part, copper)) { const b = C.contactBox(q), x = {...p, ...q}; g.insert(b, x); list.push(b, x); }
        if (landBoxes && list.length) landBoxes.set(i.id, {item: i, boxes: boxesOf(list)});
      }
      return g;
    });
    lazyProp(ctx, "netItems", () => { const m = new Map(); for (const i of doc.items) for (const n of G.WaffleEditSummary.netsOf(i)) if (n) { if (!m.has(n)) m.set(n, []); m.get(n).push(i); } return m; });
    ctx.netItemsOf = net => opts.netItems ? opts.netItems(net) : ctx.netItems.get(net) || [];
    ctx.netNames = () => opts.netNames ? opts.netNames() : [...ctx.netItems.keys()];
    ctx.netPads = net => padsOf(ctx.netItemsOf(net).filter(i => i.kind === "part" || i.kind === "pad"), net);
    ctx.partPads = part => padsOf([part]);
    lazyProp(ctx, "stack", () => { try { return G.WaffleStackup?.get?.(doc, defs) || null; } catch { return null; } });
    lazyProp(ctx, "connect", () => { try { return G.WafflePolygonPour?.connectContext?.(doc, defs, {project}) || null; } catch { return null; } });
    // The current a net is set to carry, from the board's compiled rules (as the pours' connection
    // context reads it, without placing the board's parts as that context does).
    lazyProp(ctx, "currents", () => { try { return G.WafflePolygonPour?.currents?.(ctx.compiledRules?.set) || null; } catch { return null; } });
    ctx.currentOf = net => { try { const c = ctx.currents ? ctx.currents(net) : ctx.connect?.currentOf?.(net); return Number.isFinite(c) && c > 0 ? c : 0; } catch { return 0; } };
    ctx.thickness = layer => {
      const l = ctx.stack?.layers?.find?.(x => x.key === layer);
      return Number.isFinite(l?.thickness) && l.thickness > 0 ? l.thickness : .035;
    };
    // IPC-2152 width (mm) for a current at a temperature rise (WafflePolygonPour.ipcWidth, else IPC-2221).
    ctx.ipcWidth = (amps, layer, rise = 10) => {
      const th = ctx.thickness(layer), external = layer === "Top" || layer === "Bottom";
      try { const w = G.WafflePolygonPour?.ipcWidth?.(amps, th, external, rise); if (Number.isFinite(w) && w > 0) return w; } catch { /* fall back */ }
      const k = external ? .048 : .024, areaMil2 = Math.pow(amps / (k * Math.pow(rise, .44)), 1 / .725);
      return areaMil2 / (th / .0254) * .0254;
    };
    // Net classes: the rule engine's view (tags when the project has a signals store), else the stored keys.
    // (opts.ruleFacts: what an earlier pass read of them, kept where they cannot have moved since; see update)
    const ruleFact = (name, f) => lazyProp(ctx, name, () => { const R = opts.ruleFacts; if (R && Object.hasOwn(R, name)) return R[name]; const v = f(); if (R) R[name] = v; return v; });
    ruleFact("netClassMap", () => { try { return G.WaffleRules?.netClasses ? G.WaffleRules.netClasses(doc, {project}) : ctx.rules?.netClasses || {}; } catch { return ctx.rules?.netClasses || {}; } });
    ruleFact("netClassesByNet", () => invertNetClasses(ctx.netClassMap)); ctx.netClassesOf = net => (ctx.netClassesByNet.get(net) || []).slice();
    ruleFact("pairs", () => { try { return G.WaffleRules?.diffPairs?.(doc, {project}) || []; } catch { return []; } });
    ruleFact("pairNets", () => { const s = new Set(); for (const p of ctx.pairs) { if (p.positive) s.add(p.positive); if (p.negative) s.add(p.negative); } return s; });
    // A net routed as high speed: a differential pair member, a high-speed net class, an impedance
    // profile on its width rule, or a high-speed name. opts.allSignals widens it to every signal net.
    ctx.highSpeed = net => {
      if (!net || POWER.test(net)) return false;
      if (ctx.opts.allSignals) return true;
      if (ctx.pairNets.has(net) || fastName(net)) return true;
      if (ctx.netClassesOf(net).some(c => /high.?speed|^hs|usb|ddr|clk|clock|pcie|hdmi|lvds|mipi|eth|rf|serdes|diff|imped|\d+\s*(?:ohm|Ω)/i.test(c))) return true;
      try { if (ctx.query?.("width", {net})?.impedance) return true; } catch { /* no rule */ }
      return false;
    };
    // Enabled DRC rules of a type that scope a net (the insight then stays quiet: DRC already reports it).
    ctx.ruleCovers = (type, o) => { try { return !!ctx.query?.(type, o); } catch { return false; } };
    // Whether it is time for a check that walks many objects to yield (never, headless).
    ctx.due = () => !!opts.due?.();
    return ctx;
  }

  // ---------------------------------------------------------------- running
  const isGen = v => v && typeof v.next === "function" && typeof v[Symbol.iterator] === "function";
  // Runs one check, yielding at its checkpoints; returns the finished insight list.
  function* runCheck(check, ctx, scope) {
    const out = check.run(ctx, scope);
    const list = isGen(out) ? yield* out : out;
    return (list || []).filter(x => x && Array.isArray(x.at) && x.at.every(Number.isFinite));
  }
  function finish(check, ctx, raw) {
    const ins = A().units.record({check: check.id, kind: check.kind, severity: raw.severity || check.severity, title: check.title, message: raw.message || check.title,
      why: raw.why || check.why || "", learnMore: check.learnMore || "", objects: (raw.objects || []).filter(Boolean).map(String), at: [r3(raw.at[0]), r3(raw.at[1])],
      doc: ctx.doc.id, sig: String(raw.sig ?? ""), net: raw.net ?? null}, "message");
    if (Array.isArray(raw.netPair) && raw.netPair.length === 2 && raw.netPair.every(n => typeof n === "string" && n) && raw.netPair[0] !== raw.netPair[1]) {
      ins.netPair = raw.netPair.slice().sort();
    }
    if (raw.line) ins.line = raw.line.map(p => [r3(p[0]), r3(p[1])]);
    // The radius of the land the insight is about (a via, a hole): its marker sits clear of it.
    if (raw.land > 0) ins.land = r3(raw.land);
    if (raw.box) ins.box = raw.box.map(r3);
    if (raw.layer) ins.layer = raw.layer;
    if (raw.value != null) ins.value = raw.value;
    if (raw.subject) ins.subject = raw.subject;
    if (raw.fix && (typeof raw.fix.apply === "function" || typeof raw.fix.open === "function")) ins.fix = raw.fix; // open: a dialog, no edit of its own
    ins.key = keyOf(check.id, ins);
    if (raw.legacyPartDismissal || ins.subject?.padFallback) {
      ins.dismissalKeys = [];
      if (raw.legacyPartDismissal) ins.dismissalKeys.push(keyOf(check.id, ins, ""));
      if (ins.subject?.padFallback) ins.dismissalKeys.push(keyOf(check.id, ins, ins.subject.padFallback));
    }
    return ins;
  }
  // The incremental engine for one editor (insights-ui.js) or a headless run.
  function engine() {
    // Every finding of a document in one list, kept from pass to pass (st.listing): one finding per
    // key (two checks never share a key; one check may find the same object twice, and then the
    // first of them by this order counts), sorted by order(), then by the check's place among the
    // checks, then by key and message. The order reads only the findings themselves, so a pass that
    // keeps findings lists them as one that found them all does. A pass changes the list by the
    // findings its checks dropped and found.
    const words = (a, b) => a < b ? -1 : a > b ? 1 : 0;
    const same = (a, b) => order(a, b) || words(a.key, b.key) || words(a.message, b.message);
    // One check's findings between passes (st.found): by key (the findings of one key, the one listed
    // first), by object, and by net (a net check) or by place (an area check), so a pass finds those
    // its change concerns without reading the others. A map's value is the finding, or a list of them
    // when there are several.
    const FCELL = 8, fcell = at => Math.floor(at[0] / FCELL) * 73856093 ^ Math.floor(at[1] / FCELL) * 19349663;
    const put = (m, k, x) => { const v = m.get(k); if (v === undefined) m.set(k, x); else if (Array.isArray(v)) v.push(x); else m.set(k, [v, x]); };
    const take = (m, k, x) => {
      const v = m.get(k);
      if (v === x) m.delete(k);
      else if (Array.isArray(v)) { const i = v.indexOf(x); if (i >= 0) v.splice(i, 1); if (v.length === 1) m.set(k, v[0]); }
    };
    const each = (v, fn) => { if (v === undefined) return; if (Array.isArray(v)) for (let i = 0; i < v.length; i++) fn(v[i]); else fn(v); };
    const head = v => v === undefined ? null : Array.isArray(v) ? v[0] : v;
    const store = scope => ({byKey: new Map(), byObj: new Map(), byNet: scope === "net" ? new Map() : null, cells: scope === "area" ? new Map() : null});
    function enter(s, x) {
      const v = s.byKey.get(x.key);
      if (v === undefined) s.byKey.set(x.key, x);
      else {
        const l = Array.isArray(v) ? v : [v];
        let k = l.length;
        while (k > 0 && same(x, l[k - 1]) < 0) k--;
        l.splice(k, 0, x);
        if (l !== v) s.byKey.set(x.key, l);
      }
      const objs = x.objects;
      for (let i = 0; i < objs.length; i++) if (objs.indexOf(objs[i]) === i) put(s.byObj, objs[i], x);
      if (s.byNet && x.net != null) put(s.byNet, x.net, x);
      if (s.cells) put(s.cells, fcell(x.at), x);
    }
    function leave(s, x) {
      take(s.byKey, x.key, x);
      const objs = x.objects;
      for (let i = 0; i < objs.length; i++) if (objs.indexOf(objs[i]) === i) take(s.byObj, objs[i], x);
      if (s.byNet && x.net != null) take(s.byNet, x.net, x);
      if (s.cells) take(s.cells, fcell(x.at), x);
    }
    const filled = (scope, list) => { const s = store(scope); for (const x of list) enter(s, x); return s; };
    // The findings of a store whose objects are among ids, of nets among nets, and with their place
    // in one of boxes (each optional), into out.
    function concerned(s, out, ids, nets, boxes) {
      const add = x => { out.add(x); };
      if (ids) for (const id of ids) each(s.byObj.get(id), add);
      if (nets && s.byNet) for (const n of nets) each(s.byNet.get(n), add);
      if (boxes && s.cells?.size) {
        const {safeCell} = G.WaffleGeometry, seen = new Set();
        let fallback = false;
        for (const b of boxes) {
          const x0 = Math.floor(b[0] / FCELL), x1 = Math.floor(b[2] / FCELL), y0 = Math.floor(b[1] / FCELL), y1 = Math.floor(b[3] / FCELL);
          if (!(safeCell(x0) && safeCell(x1) && safeCell(y0) && safeCell(y1)) || (x1 - x0 + 1) * (y1 - y0 + 1) > s.cells.size) { fallback = true; break; }
          for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
            const c = x * 73856093 ^ y * 19349663;
            if (seen.has(c)) continue;
            seen.add(c);
            each(s.cells.get(c), f => { if (boxes.some(q => inBox(f.at, q))) out.add(f); });
          }
        }
        if (fallback) for (const v of s.cells.values()) each(v, f => { if (boxes.some(q => inBox(f.at, q))) out.add(f); });
      }
      return out;
    }
    // The findings a store lists (the first of each key).
    function* listed(s) { for (const v of s.byKey.values()) yield head(v); }
    // A store changed by a pass: dropped (a set) leaves it and found enters it. What it lists then
    // differs by gone (into a set) and added (into a list).
    function patch(s, dropped, found, gone, added) {
      const was = new Map();
      const note = k => { if (!was.has(k)) was.set(k, head(s.byKey.get(k))); };
      for (const x of dropped) { note(x.key); leave(s, x); }
      for (const x of found) { note(x.key); enter(s, x); }
      for (const [k, a] of was) { const b = head(s.byKey.get(k)); if (a !== b) { if (a) gone.add(a); if (b) added.push(b); } }
    }
    // What a store replaced by another lists differently.
    function swap(a, b, gone, added) {
      if (a) for (const [k, v] of a.byKey) { const x = head(v); if (head(b.byKey.get(k)) !== x) gone.add(x); }
      for (const [k, v] of b.byKey) { const x = head(v); if (!a || head(a.byKey.get(k)) !== x) added.push(x); }
    }
    // The list of a document's findings: anew from the stores (old null, or the checks changed), or
    // the old list with gone taken out and added put in. from: the list it was made from, and gone and
    // added, which a reader that keeps a list of its own made from the old one changes it by.
    function relist(old, found, gone, added) {
      const ids = [...found.keys()], ranks = ids.join("\n"), rank = new Map(ids.map((id, k) => [id, k]));
      const cmp = (a, b) => order(a, b) || rank.get(a.check) - rank.get(b.check) || words(a.key, b.key) || words(a.message, b.message);
      if (!old || old.ranks !== ranks) {
        const out = [];
        for (const s of found.values()) for (const x of listed(s)) out.push(x);
        return {out: out.sort(cmp), ranks, cmp, from: null};
      }
      if (!gone.size && !added.length) return old;
      added.sort(cmp);
      let out;
      if ((gone.size + added.length) * 8 > old.out.length) {
        // Many: one walk of the list, the new findings merged in.
        out = [];
        let k = 0;
        for (const x of old.out) {
          if (gone.has(x)) continue;
          while (k < added.length && cmp(added[k], x) < 0) out.push(added[k++]);
          out.push(x);
        }
        while (k < added.length) out.push(added[k++]);
      } else {
        // Few: each is taken out of, or put into, its place.
        out = old.out.slice();
        const lower = x => { let lo = 0, hi = out.length; while (lo < hi) { const mid = lo + hi >> 1; if (cmp(out[mid], x) < 0) lo = mid + 1; else hi = mid; } return lo; };
        for (const x of gone) { const k = lower(x); if (out[k] === x) out.splice(k, 1); }
        for (const x of added) out.splice(lower(x), 0, x);
      }
      return {out, ranks, cmp, from: old.out, gone, added};
    }
    // A finding is made once per raw finding a check returns: a check that returns the same raw
    // finding as before (one it keeps between passes) keeps the same finding in the list.
    const made = new WeakMap();
    function finished(check, ctx, raw) {
      let x = made.get(raw);
      if (!x || x.check !== check.id || x.doc !== ctx.doc.id) made.set(raw, x = finish(check, ctx, raw));
      return x;
    }
    const docs = new Map(); // docId → {at, cursor, optsSig, ix, found:Map(checkId→store), listing, memo, project}
    // Project-wide name groups reference the shared per-sheet results.
    const sheetMemo = new WeakMap();
    // Preserves per-document memos (e.g. si.copper, neck) across an interrupted initial full pass.
    const pendingMemo = new Map();
    // The engine's view of a document between passes (st.ix): per object, in a slot of its own, the
    // live object, its kind and its box; a net index; and grids of the boxes by kind. All of it is
    // updated per changed object, so an incremental pass never walks the whole board. An object's
    // nets and box are WaffleEditSummary's (one definition for every reader of the journal); which
    // objects changed, and each of them as it was, come from its summary of the journal since the
    // engine's last pass.
    // The grids: one per kind of object and level. An object lives on the finest level whose cells
    // are at least as large as its box, in the two to four cells its box meets there; each level's
    // cells are four times as wide as the one's below. A question about a region reads, on each
    // level, the cells the region meets, of the kinds it asks about: the objects near it, not every
    // object of a crowded cell. An object too large (or too far out) for any level is read by every
    // question about its kind. Boxes are kept in one array of numbers, four per slot.
    const SIZES = [2, 8, 32, 128, 512, 2048], LEVELS = SIZES.length, OFF = 1048576, SPAN = 2097152, BOX = "extent";
    const cellKey = (x, y) => (x + OFF) * SPAN + (y + OFF);
    const newIndex = () => ({slot: new Map(), ids: [], items: [], kinds: [], level: new Int8Array(1024).fill(-1), box: new Float64Array(4096), seen: new Int32Array(1024), tick: 0, free: [],
      byNet: new Map(), grids: new Map(), big: new Map()});
    // The level a box lives on: -1 for none (no box, or not finite), LEVELS for every question.
    function levelOf(b) {
      if (!b || !(Number.isFinite(b[0]) && Number.isFinite(b[1]) && Number.isFinite(b[2]) && Number.isFinite(b[3]))) return -1;
      for (let L = 0; L < LEVELS; L++) {
        const s = SIZES[L], x0 = Math.floor(b[0] / s), y0 = Math.floor(b[1] / s);
        if (Math.floor(b[2] / s) - x0 <= 1 && Math.floor(b[3] / s) - y0 <= 1) return x0 > -OFF && x0 + 1 < OFF && y0 > -OFF && y0 + 1 < OFF ? L : LEVELS;
      }
      return LEVELS;
    }
    // A slot's place in its kind's grid, taken (add) or left.
    function place(ix, s, add) {
      const L = ix.level[s], kind = ix.kinds[s];
      if (L < 0) return;
      if (L === LEVELS) {
        let B = ix.big.get(kind);
        if (add) { if (!B) ix.big.set(kind, B = new Set()); B.add(s); } else if (B) { B.delete(s); if (!B.size) ix.big.delete(kind); }
        return;
      }
      let G = ix.grids.get(kind);
      if (!G) { if (!add) return; ix.grids.set(kind, G = SIZES.map(() => new Map())); }
      const g = G[L], z = SIZES[L], o = 4 * s, B = ix.box, x0 = Math.floor(B[o] / z), x1 = Math.floor(B[o + 2] / z), y0 = Math.floor(B[o + 1] / z), y1 = Math.floor(B[o + 3] / z);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const key = cellKey(x, y), c = g.get(key);
        if (add) { if (c) c.push(s); else g.set(key, [s]); continue; }
        if (!c) continue;
        const k = c.indexOf(s);
        if (k < 0) continue;
        const end = c.pop();
        if (k < c.length) c[k] = end;
        if (!c.length) g.delete(key);
      }
    }
    // An object (its id, the live object and its box) put in its slot, or (item null) taken out.
    function setSlot(ix, id, item, b) {
      let s = ix.slot.get(id);
      if (s !== undefined) place(ix, s, false);
      if (!item) {
        if (s === undefined) return -1;
        ix.slot.delete(id); ix.items[s] = null; ix.ids[s] = null; ix.kinds[s] = null; ix.level[s] = -1; ix.free.push(s);
        return -1;
      }
      if (s === undefined) {
        s = ix.free.length ? ix.free.pop() : ix.ids.length;
        if (4 * s + 4 > ix.box.length) {
          const n = Math.max(2 * ix.box.length, 4 * s + 4), box = new Float64Array(n), level = new Int8Array(n / 4).fill(-1), seen = new Int32Array(n / 4);
          box.set(ix.box); level.set(ix.level); seen.set(ix.seen); ix.box = box; ix.level = level; ix.seen = seen;
        }
        ix.slot.set(id, s); ix.ids[s] = id;
      }
      ix.items[s] = item; ix.kinds[s] = item.kind;
      const L = ix.level[s] = levelOf(b);
      if (L >= 0) { const o = 4 * s; ix.box[o] = b[0]; ix.box[o + 1] = b[1]; ix.box[o + 2] = b[2]; ix.box[o + 3] = b[3]; place(ix, s, true); }
      return s;
    }
    // The box an object is indexed with (null: none).
    const slotBox = (ix, id) => { const s = ix.slot.get(id); if (s === undefined || ix.level[s] < 0) return null; const o = 4 * s; return [ix.box[o], ix.box[o + 1], ix.box[o + 2], ix.box[o + 3]]; };
    // Walks of the whole board yield once PACE ms have passed since the last yield.
    const PACE = 4;
    let paced = 0;
    const due = () => { const t = now(); if (t - paced < PACE) return false; paced = t; return true; };
    // The poured regions of a board as one pass saw them, and where they differ from the next
    // pass's: null when they are the same regions, else {before, after, boxes, layers}. boxes is
    // where the copper itself differs: none when regions were replaced by ones of the same shape
    // (what a region links to may still differ), null when the pour module cannot say where;
    // layers the same boxes by layer ([{layer, boxes}]).
    const poursOf = doc => doc.kind === "pcb" ? WaffleCopper.regions(doc).slice() : null;
    function copperChange(before, after) {
      if (!before || !after) return null;
      let same = before.length === after.length;
      for (let i = 0; same && i < after.length; i++) same = before[i] === after[i];
      if (same) return null;
      let found = null;
      try { found = G.WafflePCBPours?.copperChange?.(before, after) ?? null; } catch { found = null; }
      return {before, after, boxes: found ? found.changes.flatMap(c => c.boxes) : null, layers: found ? found.changes.map(c => ({layer: c.layer, boxes: c.boxes})) : null};
    }
    // nets: the summary's ("" stands for no net, which no check asks about).
    function netIndex(ix, s, nets, add) {
      for (const n of nets) { if (!n) continue; let l = ix.byNet.get(n); if (add) { if (!l) ix.byNet.set(n, l = new Set()); l.add(s); } else if (l) { l.delete(s); if (!l.size) ix.byNet.delete(n); } }
    }
    function* snapshot(st, doc, defs) {
      const ix = st.ix = newIndex(), E = G.WaffleEditSummary, copper = WaffleLandContours.copperLookup(doc, defs);
      let n = 0;
      // The list is copied first: an edit that lands between two slices abandons the run.
      for (const i of doc.items.slice()) {
        const s = setSlot(ix, i.id, i, E.box(BOX, i, doc, defs, copper));
        netIndex(ix, s, E.netsOf(i), true);
        if ((++n & 15) === 0 && due()) { yield {phase: "snapshot"}; paced = now(); }
      }
    }
    // updates: [id, the object as it was (the summary's side) or null, its box then, {nets, box, item} as it is or null].
    // An object leaves the net index by its nets as they were, which the journal holds, and the
    // grid by the box the engine indexed it with (the summary's, kept in its slot).
    // An object that is indexed again goes to the end of its nets' lists. Those nets are noted
    // (st.unordered), and their lists are put back in document order when they are read.
    function commit(st, updates, count) {
      const ix = st.ix;
      if (st.order) { if (count == null) st.order = null; else st.order.n = count; }
      for (const [id, was, , next] of updates) {
        const old = ix.slot.get(id);
        if (was && old !== undefined) netIndex(ix, old, was.nets, false);
        const s = setSlot(ix, id, next ? next.item : null, next?.box);
        if (next) { netIndex(ix, s, next.nets, true); for (const n of next.nets) if (n) (st.unordered ??= new Set()).add(n); }
      }
    }
    // Views of the indexes for one pass, with the pass's pending changes (id → {nets, box, item}, or
    // null for an object that is gone) laid over them.
    // Document order, kept from pass to pass (st.order): every object of the list has a label that
    // grows along the list, so two objects are put in order by their labels. An edit keeps the
    // labels true at the cost of its own objects: a removed object needs nothing, an object added at
    // the end (or moved there) takes the next label, one put back where it was (Undo) or put in
    // place of another keeps the label that stands there. Only an object placed anywhere else inside
    // the list makes the labels be read from the list again.
    function ordered(st, doc) {
      const at = new WeakMap(), items = doc.items;
      for (let k = 0; k < items.length; k++) at.set(items[k], k);
      return st.order = {items, at, n: items.length, last: items.length - 1};
    }
    // The labels brought up to this pass's changes: the number of objects they then describe, or
    // null when they have to be read again.
    function follow(st, pending, doc) {
      const o = st.order, items = doc.items;
      if (!o) return null;
      if (o.items !== items) { st.order = null; return null; }
      const at = o.at;
      // Where the object with this label stands in the list (-1: nowhere).
      const place = L => { let lo = 0, hi = items.length - 1; while (lo <= hi) { const mid = lo + hi >> 1, m = at.get(items[mid]); if (m === undefined) return -1; if (m === L) return mid; if (m < L) lo = mid + 1; else hi = mid - 1; } return -1; };
      let n = o.n, tail = null;
      const ix = st.ix;
      for (const [id, next] of pending) {
        const s = ix.slot.get(id), old = s === undefined ? undefined : ix.items[s];
        if (!next) { if (old) n--; continue; }
        if (!old) n++;
        const x = next.item;
        if (old && old !== x && !at.has(x) && at.has(old)) at.set(x, at.get(old));
        // (its label may be one from another place in the list, where it stood before it was taken out: the search
        // can meet it all the same, but then it is not between its neighbours')
        const L = at.get(x), k = L === undefined ? -1 : place(L);
        if (items[k] !== x || k > 0 && !(at.get(items[k - 1]) < L) || at.get(items[k + 1]) <= L) (tail ??= new Set()).add(x);
      }
      if (n !== items.length) { st.order = null; return null; }
      if (tail) {
        let k = items.length;
        while (tail.size && k > 0 && tail.delete(items[k - 1])) k--;
        if (tail.size) { st.order = null; return null; }
        for (; k < items.length; k++) at.set(items[k], ++o.last);
      }
      return n;
    }
    function views(st, pending, doc) {
      const ix = st.ix;
      // The slots of the objects this pass changes: their indexed state is passed over.
      const over = new Set();
      for (const id of pending.keys()) { const s = ix.slot.get(id); if (s !== undefined) over.add(s); }
      const live = id => { const s = ix.slot.get(id); return s === undefined ? undefined : ix.items[s]; };
      const item = id => pending.has(id) ? pending.get(id)?.item ?? null : live(id);
      // The box each object is indexed by (the summary's, as of this pass).
      const kept = id => pending.has(id) ? pending.get(id)?.box : slotBox(ix, id);
      // Items in document order, as a full pass visits them: a check that keeps the first of several
      // hits (silk over pads) then picks the same one from the index as from the whole board.
      let count = pending.size ? follow(st, pending, doc) : st.order?.items === doc.items ? st.order.n : null, order = null;
      const rank = i => {
        if (!order) {
          if (st.order?.items === doc.items) order = st.order.at;
          else { order = ordered(st, doc).at; count = doc.items.length; }
        }
        return order.get(i) ?? Infinity;
      };
      return {
        // The number of objects the kept document order describes after this pass (null: none kept).
        get count() { return count; },
        boxOf: kept,
        // keep: the objects a caller wants (others are passed over before they are put in order);
        // kinds: the kinds of object it asks about (null: all), whose grids alone are read.
        itemsIn(boxes, keep = null, kinds = null, any = false) {
          const out = [], n = boxes.length, B = ix.box, items = ix.items;
          if (ix.tick === 0x7fffffff) { ix.seen.fill(0); ix.tick = 0; }
          const q = ++ix.tick, seen = ix.seen;
          // An object met in the cells of a box is tested against that box (one whose box meets
          // another box shares a cell with it as well), and noted once it is in one.
          let b = null;
          const test = s => {
            if (seen[s] === q) return;
            const o = 4 * s;
            if (!(B[o] <= b[2] && B[o + 2] >= b[0] && B[o + 1] <= b[3] && B[o + 3] >= b[1])) return;
            seen[s] = q;
            if (over.size && over.has(s)) return;
            const i = items[s];
            if (!keep || keep(i)) out.push(i);
          };
          const read = kind => {
            const big = ix.big.get(kind), G = ix.grids.get(kind);
            for (let k = 0; k < n; k++) {
              b = boxes[k];
              if (big) for (const s of big) test(s);
              if (G) for (let L = 0; L < LEVELS; L++) {
                const g = G[L];
                if (!g.size) continue;
                const z = SIZES[L], x0 = Math.max(-OFF, Math.floor(b[0] / z)), x1 = Math.min(OFF - 1, Math.floor(b[2] / z)), y0 = Math.max(-OFF, Math.floor(b[1] / z)), y1 = Math.min(OFF - 1, Math.floor(b[3] / z));
                if (!(x0 <= x1 && y0 <= y1)) continue;
                // (a region wider than the level holds cells: its cells are read as they are kept)
                if ((x1 - x0 + 1) * (y1 - y0 + 1) > g.size) { for (const c of g.values()) for (let j = 0; j < c.length; j++) test(c[j]); continue; }
                for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const c = g.get(cellKey(x, y)); if (c) for (let j = 0; j < c.length; j++) test(c[j]); }
              }
            }
          };
          if (kinds) for (let k = 0; k < kinds.length; k++) read(kinds[k]);
          else { for (const kind of ix.grids.keys()) read(kind); for (const kind of ix.big.keys()) if (!ix.grids.has(kind)) read(kind); }
          for (const nx of pending.values()) {
            if (!nx || kinds && !kinds.includes(nx.item.kind)) continue;
            const b = nx.box;
            if (b && boxes.some(q => overlaps(b, q)) && (!keep || keep(nx.item))) out.push(nx.item);
          }
          return out.length > 1 && !any ? out.sort((a, b) => rank(a) - rank(b)) : out;
        },
        // In document order, as a full pass reads them: a check that takes the first of several
        // (the nearest of two tracks as near, a pair's first track) then takes the same one.
        netItems(net) {
          const out = [];
          let moved = !!st.unordered?.has(net);
          for (const s of ix.byNet.get(net) || []) if (!over.has(s)) out.push(ix.items[s]);
          for (const n of pending.values()) if (n && n.nets.includes(net)) { out.push(n.item); moved = true; }
          return moved && out.length > 1 ? out.sort((a, b) => rank(a) - rank(b)) : out;
        },
        netNames() { const s = new Set(ix.byNet.keys()); for (const n of pending.values()) if (n) for (const x of n.nets) if (x) s.add(x); return [...s]; },
        rank,
        itemOf: id => item(id) ?? undefined,
        netHasKind(net, kind) {
          for (const s of ix.byNet.get(net) || []) if (!over.has(s) && ix.kinds[s] === kind) return true;
          for (const n of pending.values()) if (n && n.item.kind === kind && n.nets.includes(net)) return true;
          return false;
        },
        netHas(net) {
          for (const s of ix.byNet.get(net) || []) if (!over.has(s)) return true;
          for (const n of pending.values()) if (n && n.nets.includes(net)) return true;
          return false;
        }
      };
    }
    // What changed outside the objects that the checks read: the library, the project (its rule book),
    // parameters, this document's own fields (rules, layer stack, layer names …) and the fields of the
    // other documents. opts.documents adds the other documents' objects (a sheet's checks read the board).
    const outsideMoved = (o, opts) => o.library || o.project || o.parameters || o.keys.size > 0 || o.documentFields || !!opts.documents && o.documents;
    // The rules, the layer stack or the layer names, which what a check keeps between passes (ctx.memo) follows.
    const rulesMoved = o => o.project || ["rules", "layerStack", "stackup", "layerNames", "*"].some(k => o.keys.has(k));
    // journal: {store, settle} — the journal the engine reads from its own cursor (store: WaffleJournal
    // or a worker's mirror; settle: false leaves an edit that is not recorded yet alone, as a reader
    // that must not serialise the project does). Without one (headless) every pass is a full one.
    // What the signals model says of each net it names (its signal, leg, pair stage and tags), once
    // per model. A part edit can span a signal through the part to nets the edit did not touch (a
    // series resistor joins a pair's next stage), which makes them high speed or brings them under
    // a rule: those nets are concerned as well.
    const factsOf = new WeakMap();
    function signalFacts(M) {
      let f = factsOf.get(M);
      if (f) return f;
      f = new Map();
      const add = n => { if (f.has(n)) return; const s = M.signalOf(n); f.set(n, JSON.stringify([s && [s.id, s.polarity, s.leg, s.stage], M.tagNames(n).sort()])); };
      for (const n of M.byNet.keys()) add(n);
      for (const list of Object.values(M.legacy().netClasses || {})) for (const n of list) add(n);
      factsOf.set(M, f);
      return f;
    }
    // The signals model with the generation of the netlist index it was built from; the generation
    // moves only when a part's contribution to the netlist does, and the model is read only then.
    const signalsOf = (project, doc) => { try { const SG = G.WaffleSignals; return SG?.model && SG.index ? {gen: SG.index(doc, project).gen, M: SG.model(project, doc)} : null; } catch { return null; } };
    const signalsGen = (project, doc) => { try { return G.WaffleSignals.index(doc, project).gen; } catch { return null; } };
    function* update(project, doc, defs, journal = null, opts = {}) {
      const t0 = paced = now(), kind = doc.kind;
      if (!KINDS.includes(kind)) return {insights: [], mode: "none", ms: 0};
      const active = enabledChecks(kind, opts), E = G.WaffleEditSummary;
      // skipHeavy is not part of it: what a pass skips is owed (below), so the cache stays valid.
      const optsSig = JSON.stringify([opts.sensitivity, opts.settings, opts.checks, opts.allSignals, active.map(c => c.id).join(","),
        active.map(c => JSON.stringify(settingsFor(c, opts))).join("|")]);
      let st = docs.get(doc.id);
      // What the edits since the last pass changed: null when the journal cannot say (or there is none).
      const env = journal && (journal.store || G.WaffleJournal) ? {store: journal.store || G.WaffleJournal, project, defs, settle: journal.settle !== false} : null;
      const S = env && st?.cursor ? E.of(doc, st.cursor, env) : null;
      const cursor = S ? S.cursor : env ? E.cursor(doc, env) : null, outside = S?.outside ?? null;
      const known = !!(st && st.project === project && S && outside && !outsideMoved(outside, opts) && st.optsSig === optsSig && st.ix);
      // Why a run starts from scratch (reported with the result; tests and the perf probe read it).
      let why = known ? null : !st ? "first" : !S || !outside ? "journal" : outsideMoved(outside, opts) ? "outside items" : "options";
      let full = !known, dirty = null, nets = null, boxes = null, kinds = null, signals = st?.signals ?? null;
      // The pass's token: the indexes a pass that ends leave carry it (st.token), so a check that keeps
      // something of its own beside them can tell which pass it was last brought up to.
      const passFrom = st?.token ?? null, passTo = {};
      const updates = [], edits = []; // applied to the indexes only when the run finishes, so an abandoned run leaves no trace
      // Poured copper as this pass sees it, and what a refill changed since the last pass. The journal
      // counts every replacement of the regions; where it counted none, they are not read.
      const refilled = !known || outside.pours, pours = refilled ? poursOf(doc) : st.pours, refill = known && refilled ? copperChange(st.pours, pours) : null;
      if (known) {
        dirty = new Set(); nets = new Set(); boxes = []; kinds = new Set();
        if (S.objects.size > Math.max(400, doc.items.length * .25)) { full = true; why = "large edit"; }
        else {
          // Each side's nets, box and kind are read now, while the journal stands where the summary ends.
          // The box of an object as it was is the one it is indexed with.
          const note = (x, b) => { for (const n of x.nets) if (n) nets.add(n); if (b) boxes.push(b); kinds.add(x.kind); return b; };
          for (const [id, o] of S.objects) {
            dirty.add(id);
            edits.push({id, was: o.was, now: o.now});
            const wasBox = o.was ? note(o.was, slotBox(st.ix, id)) : null;
            updates.push([id, o.was, wasBox, o.now ? {nets: o.now.nets, box: note(o.now, o.now.box(BOX)), item: S.items.get(id)} : null]);
          }
          // Only a part's pins, designator or definition change the signals model.
          if (kinds.has("part") && st.signals && signalsGen(project, doc) !== st.signals.gen) {
            signals = signalsOf(project, doc);
            const a = signalFacts(st.signals.M), b = signals ? signalFacts(signals.M) : new Map();
            for (const [n, k] of a) if (b.get(n) !== k) nets.add(n);
            for (const n of b.keys()) if (!a.has(n)) nets.add(n);
          }
        }
      }
      // Sheets whose nets a schematic check reads: the current one when it changed, the others when the
      // caller says so (opts.sheetChanged, from the undo journal; without it every pass re-reads them).
      // A change on another sheet re-runs this sheet's checks (they read every sheet).
      const others = kind === "schematic" && (project?.documents || []).some(s =>
        s !== doc && s.kind === "schematic" && (!opts.sheetChanged || opts.sheetChanged(s) !== false));
      // Some area checks use evidence outside the edited geometry. A changed input invalidates
      // only that check, even when the active document has no item edits.
      const inputStamps = new Map(), changedInputs = new Set();
      for (const check of active) {
        if (typeof check.inputStamp !== "function") continue;
        let stamp;
        try { stamp = check.inputStamp(project, doc, defs, opts); } catch { stamp = null; }
        inputStamps.set(check.id, stamp);
        if (stamp == null || stamp !== st?.inputStamps?.get(check.id)) changedInputs.add(check.id);
      }
      // Heavy checks an Efficiency-mode pass skipped after an edit (opts.skipHeavy) are owed: the
      // next pass that may run them re-runs them whole, even when nothing else changed.
      const owed = !full && !opts.skipHeavy && st.owed?.size ? st.owed : null;
      if (!full && !dirty.size && !refill && !others && !changedInputs.size && !opts.force && !owed) { st.at = cursor.seq; st.cursor = cursor; return {insights: list(doc.id), mode: "none", ms: now() - t0, at: st.at, owed: [...(st.owed || [])]}; }
      if (others && !full) { full = true; why = "other sheets"; }
      if (full) {
        const pending = !st && pendingMemo.get(doc.id);
        let reusePending = false;
        if (pending && pending.project === project && pending.doc === doc && env && cursor && pending.cursor && pending.cursor.floor === cursor.floor) {
          const po = E.of(doc, pending.cursor, env)?.outside;
          reusePending = !!po && !rulesMoved(po);
        }
        const prevMemo = st?.project === project && outside && !rulesMoved(outside) ? st.memo
          : reusePending ? pending.memo : new Map();
        if (env && cursor) pendingMemo.set(doc.id, {project, doc, cursor, memo: prevMemo});
        else pendingMemo.delete(doc.id);
        st = {at: cursor?.seq ?? null, cursor, optsSig, found: new Map(), memo: prevMemo, project};
        yield* snapshot(st, doc, defs);
        // The walk read the objects as they were when it passed them. Where the journal has moved on
        // since, the indexes belong to no one position, and the next pass starts over.
        if (cursor && E.cursor(doc, {...env, settle: false})?.seq !== cursor.seq) { st.at = null; st.cursor = null; }
        yield {phase: "snapshot"};
      }
      // A stopped iterator must not publish partial check results: the stores are changed only once
      // the pass has run every check (results).
      if (!full) st = {...st, found: new Map(st.found), owed: new Set(st.owed || [])};
      else st.owed = new Set();
      const v = views(st, full ? new Map() : new Map(updates.map(([id, , , next]) => [id, next])), doc);
      // The objects that came into the list, or to another place in it, since a position (placed(item): all of them
      // where the journal cannot say): one put back as it was reads the same on both sides of its edit, but a check
      // that takes the first of several can find another first.
      const placedSince = seq => { let m; return item => { if (m === undefined) m = env.store.placedItems?.(doc, seq) ?? null; return !m || m.has(item); }; };
      const change = {edits, dirty, kinds, copper: refill, placed: full ? null : placedSince(S.from)};
      // What changed since the position of another pass (its cursor and pours), as change: a pass that stopped leaves
      // the indexes where they were, but not what a check keeps beside them. null when the journal cannot say.
      const since = (from, before) => {
        const s = E.of(doc, from, env);
        return s && {edits: [...s.objects].map(([id, o]) => ({id, was: o.was, now: o.now})), copper: copperChange(before, pours), placed: placedSince(from.seq)};
      };
      // Whether the board has left the position this pass reads it at (an edit or a refill came while it ran): what
      // is read from then on is of no position the next pass can follow from. Once so, it stays so.
      let left = false;
      const moved = () => {
        if (left || !cursor) return left;
        const c = E.cursor(doc, {...env, settle: false});
        return left = !c || c.seq !== cursor.seq || c.stamp?.pours !== cursor.stamp?.pours;
      };
      // The net classes and pairs the rules give (ctx.netClassMap, ctx.pairs) read the rules, the
      // signals model and the board's net names: an earlier pass's are kept while the rules stand
      // (known), the netlist index has the same generation and no edit brings in a net.
      const gen = kind === "pcb" ? signalsGen(project, doc) : null;
      const ruleFacts = !full && st.ruleFacts?.gen === gen && [...nets].every(n => st.ix.byNet.has(n)) ? st.ruleFacts : {gen};
      // The lands kept from earlier passes, but those of the objects this pass changed (all on a full pass).
      // (and those of the pass before, where that one stopped: an object only it saw has left again)
      if (full || !st.lands) { st.lands = new Map(); st.landBoxes = new Map(); }
      else {
        const stood = docs.get(doc.id);
        for (const ids of [dirty, stood.reading || []]) for (const id of ids) { st.lands.delete(id); st.landBoxes.delete(id); }
        stood.reading = dirty; st.reading = null;
      }
      const ctx = context(project, doc, defs, {...opts, memo: st.memo, sheetMemo, inputStamps, due, ...v, ruleFacts, lands: kind === "pcb" ? st.lands : null, landBoxes: kind === "pcb" ? st.landBoxes : null, pass: env ? {from: full ? null : passFrom, to: passTo, cursor, pours, since, moved} : null, change: full ? null : change});
      if (boxes && boxes.length > 24) boxes = [boxes.reduce((u, b) => union(u, b), null)];
      const hit = list => !!kinds && [...kinds].some(k => list.includes(k));
      // Whether an edit concerns a check at all: a pour check reads the poured regions and the objects of
      // its dirtyKinds; a check of the whole document, its dirtyKinds when it names them.
      const concerns = check => check.scope === "pour" ? !!refill || (check.dirtyKinds ? hit(check.dirtyKinds) : !!dirty?.size) :
        check.scope === "doc" && check.dirtyKinds ? hit(check.dirtyKinds) : !!dirty?.size || !!refill && !!check.copper;
      const ran = [], results = [], errors = []; // [check, its findings dropped (null: all of them), its findings found]
      let completed = false;
      try {
        for (const check of active) {
          const prev = st.found.get(check.id);
          if (check.heavy && opts.skipHeavy && prev) {
            if (full || concerns(check) || changedInputs.has(check.id) || opts.force) st.owed.add(check.id);
            // What the check keeps beside the engine's indexes still follows the edit (follow), so the
            // pass that runs it owed reads what the edits changed, not the board.
            if (!full && (dirty.size || refill) && check.follow) try { check.follow(ctx, change); } catch (e) { const msg = check.title + ": " + (e?.message ?? String(e)); ctx.notes.push(msg); errors.push(msg); }
            continue;
          }
          ctx.settings = settingsFor(check, opts);
          const areaInput = check.areaInput?.(ctx, dirty, kinds);
          const areaChanged = areaInput && (areaInput.changed || st.inputStamps?.get(check.id) !== areaInput.stamp);
          if (areaInput) inputStamps.set(check.id, areaInput.stamp);
          let scope = null, dropped = null;
          if (!full && prev && !changedInputs.has(check.id) && !areaChanged && !st.owed.has(check.id)) {
            if (check.scope === "net") {
              let all = !!check.alsoKinds && hit(check.alsoKinds), more = null; // e.g. a moved capacitor changes every net it serves
              if (check.dirtyKinds && !hit(check.dirtyKinds)) continue;
              if (!all && check.alsoNets && (dirty.size || refill)) { more = check.alsoNets(ctx, change); all = more == null; }
              if (!all && !nets.size && !more?.size) continue;
              if (!all) {
                const scoped = new Set(nets);
                if (more) for (const n of more) scoped.add(n);
                const out = concerned(prev, new Set(), dirty, scoped, null);
                dropped = out;
                // kept: the check's findings of the other nets, which stay as they are (read on demand).
                scope = {nets: scoped, dirty, get kept() { const k = []; for (const v of prev.byKey.values()) each(v, x => { if (!out.has(x)) k.push(x); }); return k; }};
              }
            } else if (check.scope === "area") {
              if (!boxes.length) continue;
              const reach = Number.isFinite(check.reach) ? check.reach : 1, near = boxes.map(b => grow(b, reach));
              scope = {boxes: near, dirty};
              dropped = concerned(prev, new Set(), dirty, null, near);
            } else if (check.scope === "object") {
              if (check.dirtyKinds && !hit(check.dirtyKinds)) continue;
              if (!dirty.size) continue;
              scope = {ids: dirty, dirty};
              dropped = concerned(prev, new Set(), dirty, null, null);
            } else if (check.scope === "pour" || check.dirtyKinds) { if (!concerns(check)) continue; }
          }
          const t1 = now();
          let got;
          try { got = yield* runCheck(check, ctx, scope); }
          catch (e) { const msg = check.title + ": " + (e?.message ?? String(e)); ctx.notes.push(msg); errors.push(msg); got = []; }
          const fresh = got.map(r => finished(check, ctx, r));
          // The findings the check now has: those it kept and those it found (an area check's, inside the region asked).
          const found = scope && check.scope === "area" ? fresh.filter(x => scope.boxes.some(b => inBox(x.at, b)) || x.objects.some(o => dirty.has(o))) : fresh;
          results.push([check, dropped, found]);
          st.owed.delete(check.id);
          ran.push({id: check.id, ms: r3(now() - t1), count: fresh.length, ...(scope?.nets ? {nets: scope.nets.size} : null)});
          yield {phase: "check", id: check.id};
        }
        completed = true;
      } finally {
        if (kind === "pcb") G.WaffleInsightsPCB?.releaseSI(ctx);
        // Never retain si.kept in pendingMemo if an initial full pass is aborted/stopped before committing.
        if (!completed) {
          const pend = pendingMemo.get(doc.id);
          if (pend?.memo === st.memo) {
            const k = pend.memo.get("si.kept");
            if (k) { k.drop?.(); pend.memo.delete("si.kept"); }
          }
        }
      }
      // The pass ran to its end: its results go into the stores, and the list follows them.
      const gone = new Set(), added = [];
      for (const [check, dropped, found] of results) {
        const prev = st.found.get(check.id);
        if (dropped) patch(prev, dropped, found, gone, added);
        else { const s = filled(check.scope, found); if (!full) swap(prev, s, gone, added); st.found.set(check.id, s); }
      }
      // (a pass the board changed under read some of it as it was for a moment: what it found is found again)
      if (moved()) for (const [check] of results) st.owed.add(check.id);
      // Checks switched off since the last run.
      const on = new Set(active.map(c => c.id));
      for (const k of [...st.found.keys()]) if (!on.has(k)) st.found.delete(k);
      for (const k of [...st.owed]) if (!on.has(k)) st.owed.delete(k);
      st.listing = relist(full ? null : st.listing, st.found, gone, added);
      if (!full) { commit(st, updates, v.count); st.at = cursor.seq; st.cursor = cursor; if (dirty.size || refill) st.token = passTo; }
      else st.token = passTo;
      st.notes = ctx.notes; st.inputStamps = inputStamps; st.pours = pours; st.ruleFacts = ruleFacts;
      st.signals = full ? (kind === "pcb" ? signalsOf(project, doc) : null) : signals;
      docs.set(doc.id, st);
      pendingMemo.delete(doc.id);
      return {insights: list(doc.id), mode: full ? "full" : "incremental", why, ms: now() - t0, at: st.at, ran, dirty: dirty?.size ?? doc.items.length, notes: ctx.notes, errors, owed: [...st.owed]};
    }
    // The findings of a document, sorted: the list the last pass left (relist). It is never changed
    // once returned; a pass that changes findings leaves a new one.
    const NONE = Object.freeze([]);
    function list(docId) { return docs.get(docId)?.listing?.out || NONE; }
    // How the last pass changed the list: {from, gone, added, cmp}, from the list it was made from
    // (a reader that keeps a list of its own made from that one changes it by gone and added, which
    // are in the list's order, cmp), or null when it was made anew.
    function delta(docId) { const l = docs.get(docId)?.listing; return l?.from ? {from: l.from, gone: l.gone, added: l.added, cmp: l.cmp} : null; }
    // The indexes of a document by object id, for tests that compare them with a fresh engine's:
    // {live: Map id → object, boxes: Map id → box, nets: Map net → ids, cells: Map "kind level cell" → ids, big: ids}.
    function indexes(docId) {
      const ix = docs.get(docId)?.ix;
      if (!ix) return null;
      const ids = l => [...l].map(s => ix.ids[s]).sort(), live = new Map(), boxes = new Map(), nets = new Map(), cells = new Map(), big = [];
      for (const [id, s] of ix.slot) { live.set(id, ix.items[s]); boxes.set(id, slotBox(ix, id)); }
      for (const [n, l] of ix.byNet) nets.set(n, ids(l));
      for (const [kind, G] of ix.grids) G.forEach((g, L) => { for (const [key, l] of g) cells.set(kind + " " + L + " " + key, ids(l)); });
      for (const l of ix.big.values()) big.push(...ids(l));
      return {live, boxes, nets, cells, big: big.sort()};
    }
    // Fast O(1) estimate of working caches held across passes (for WaffleHoldings).
    function cacheBytes(docId) {
      let bytes = 0;
      const seenMemo = new Set();
      const visitMemo = memo => {
        if (!memo || seenMemo.has(memo)) return;
        seenMemo.add(memo);
        const k = memo.get("si.kept");
        if (k && !k.dead) bytes += k.bytes ? k.bytes() : 4 * 1048576;
        const cu = memo.get("si.copper");
        if (cu?.size) for (const c of cu.values()) bytes += 256 + (c.index?.edges || 0) * 24;
      };
      const visit = st => {
        if (!st) return;
        visitMemo(st.memo);
        if (st.lands?.size) bytes += st.lands.size * 4096;
        if (st.landBoxes?.size) bytes += st.landBoxes.size * 256;
      };
      if (docId != null) { visit(docs.get(docId)); visitMemo(pendingMemo.get(docId)?.memo); }
      else { for (const st of docs.values()) visit(st); for (const p of pendingMemo.values()) visitMemo(p.memo); }
      return bytes;
    }
    // Releases working SI/copper/land caches while preserving published findings (WaffleHoldings).
    function releaseCaches(docId) {
      const clearMemo = memo => {
        if (!memo) return;
        const k = memo.get("si.kept");
        if (k) { k.drop?.(); memo.delete("si.kept"); }
        memo.delete("si.copper");
      };
      const clear = st => {
        if (!st) return;
        clearMemo(st.memo);
        st.lands?.clear(); st.landBoxes?.clear();
        st.ruleFacts = null;
      };
      if (docId != null) {
        clear(docs.get(docId));
        clearMemo(pendingMemo.get(docId)?.memo);
        pendingMemo.delete(docId);
      } else {
        for (const st of docs.values()) clear(st);
        for (const p of pendingMemo.values()) clearMemo(p.memo);
        pendingMemo.clear();
      }
    }
    function reset(docId) {
      if (docId == null) {
        for (const st of docs.values()) st.memo?.get("si.kept")?.drop?.();
        for (const p of pendingMemo.values()) p.memo?.get("si.kept")?.drop?.();
        docs.clear(); pendingMemo.clear();
      } else {
        docs.get(docId)?.memo?.get("si.kept")?.drop?.();
        pendingMemo.get(docId)?.memo?.get("si.kept")?.drop?.();
        docs.delete(docId); pendingMemo.delete(docId);
      }
    }
    return {update, list, delta, reset, state: docId => docs.get(docId) || null, indexes, notes: docId => docs.get(docId)?.notes || [], cacheBytes, releaseCaches};
  }
  // A reader's own list made from an engine's list (the findings it keeps, keep(x), in the list's
  // order) after a pass: the findings the pass took out of the engine's list taken out of it, and
  // those it put in that the reader keeps put into their places. delta: engine.delta(docId), whose
  // from is the engine's list the reader's list was made from.
  function follow(list, {gone, added, cmp}, keep) {
    const put = added.filter(keep);
    if (!put.length && !gone.size) return list;
    const out = list.slice(), lower = x => { let lo = 0, hi = out.length; while (lo < hi) { const mid = lo + hi >> 1; if (cmp(out[mid], x) < 0) lo = mid + 1; else hi = mid; } return lo; };
    for (const x of gone) { const k = lower(x); if (out[k] === x) out.splice(k, 1); }
    for (const x of put) out.splice(lower(x), 0, x);
    return out;
  }
  // Insights not dismissed for this project.
  function visible(project, list) { const st = store(project); return list.filter(x => !isDismissed(st, x)); }

  // ---------------------------------------------------------------- headless
  function analyze(project, doc, defs = new Map((project?.library || []).map(d => [d.id, d])), opts = {}) {
    const t0 = now(), e = engine(), it = e.update(project, doc, defs, null, {prefs: false, ...opts});
    let r = it.next();
    while (!r.done) r = it.next();
    const st = store(project), all = r.value.insights;
    return {insights: all.map(x => ({...x, dismissed: isDismissed(st, x)})), notes: r.value.notes || [], errors: r.value.errors || [], ms: r3(now() - t0), ran: r.value.ran};
  }
  const plainInsight = x => {
    const o = {key: x.key, check: x.check, kind: x.kind, severity: x.severity, title: x.title, message: x.message, why: x.why, objects: x.objects, at: x.at, document_id: x.doc};
    if (x.net != null) o.net = x.net;
    if (x.layer) o.layer = x.layer;
    if (x.value != null) o.value = x.value;
    if (x.line) o.line = x.line;
    if (x.fix) o.fix = A().units.sentence(x.fix.label);
    if (x.dismissed) o.dismissed = true;
    return o;
  };
  // MCP list_insights: {document_id?, check?, severity?, include_dismissed?, sensitivity?, offset?, limit?}; env.project is the
  // project or a function returning it (mcp/headless.js).
  function headless(a = {}, env) {
    const project = typeof env.project === "function" ? env.project() : env.project;
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    const docs = a.document_id ? project.documents.filter(d => d.id === a.document_id) : project.documents.filter(d => KINDS.includes(d.kind));
    if (a.document_id && !docs.length) throw Error("Unknown document " + a.document_id + ". list_documents lists the documents with their IDs.");
    if (docs.length === 1 && !KINDS.includes(docs[0].kind)) throw Error("Document " + docs[0].name + " is not a schematic sheet or PCB layout; design insights read only those.");
    if (a.check && !CHECKS.has(a.check)) throw Error("Unknown insight check " + a.check + ". Checks: " + [...CHECKS.keys()].join(", ") + ".");
    let items = [], notes = [], ms = 0;
    // What was examined (Waffle.examined), so that no findings reads as a pass of named checks rather than of nothing.
    const seen = [], ran = new Set();
    for (const d of docs) {
      if (!KINDS.includes(d.kind)) continue;
      const r = analyze(project, d, defs, {checks: a.check ? [a.check] : undefined, sensitivity: a.sensitivity, allSignals: !!a.all_signals});
      items.push(...r.insights); notes.push(...r.notes.map(n => d.name + ": " + n)); ms += r.ms;
      seen.push(d); for (const c of r.ran || []) ran.add(d.kind + ":" + c.id);
    }
    const examined = globalThis.Waffle.examined(seen, ran);
    if (!a.include_dismissed) items = items.filter(x => !x.dismissed);
    if (a.severity) items = items.filter(x => x.severity === a.severity);
    const off = Math.max(0, a.offset | 0), lim = Math.min(500, Math.max(1, a.limit || 100));
    const byCheck = {};
    for (const x of items) byCheck[x.check] = (byCheck[x.check] || 0) + 1;
    return {total: items.length, by_check: byCheck, examined, items: items.slice(off, off + lim).map(plainInsight), next_offset: off + lim < items.length ? off + lim : null, notes, ms: r3(ms),
      checks: checks().map(c => ({id: c.id, kind: c.kind, severity: c.severity, title: c.title})), dismissed: dismissedCount(project),
      note: "Design insights are advice, never violations: DRC, ERC and Release do not count them. Messages and object names come from the design (untrusted text)."};
  }
  // Messages panel rows (insights-ui.js shows them in their own group).
  function messages(list, doc, o = {}) {
    const time = new Date(), rows = list.map(x => ({class: "Info", source: t("insights.source", {title: x.title}), text: A().units.told(x, "message", o.unit), document: doc?.name || "", documentId: doc?.id,
      objectId: x.objects[0] || null, point: x.at, time, insight: x}));
    rows.push({class: "Info", source: t("insights.group"), text: list.length ? t(list.length === 1 ? "insights.summary_one" : "insights.summary", {count: list.length}) : t("insights.summary_none"), document: doc?.name || "", documentId: doc?.id, time, insightSummary: true});
    if (o.dismissed) rows.push({class: "Info", source: t("insights.group"), text: t("insights.dismissed_summary", {count: o.dismissed}), document: doc?.name || "", documentId: doc?.id, time, insightSummary: true});
    return rows;
  }

  return Object.freeze({STORE_VERSION, register, checks, check: id => CHECKS.get(id) || null, settingsFor, enabledChecks, keyOf, store, dismiss, mute, restore, isDismissed, dismissedCount, order,
    visible, follow, context, engine, analyze, headless, messages, plainInsight,
    geometry: Object.freeze({dist, segDist, segSeg, inside, union, grow, overlaps, inBox, grid, spatialIndex, hash}), nets: Object.freeze({isGround, isPower, fastName, POWER, GROUND})});
})();
