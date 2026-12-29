"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WaffleRouter && typeof require === "function") require("./router.js");
// Routing proposals: a planner around the autorouter (autorouter.js) and fanout (fanout.js).
//
// run(doc, defs, {project, nets, classes, strategy, layers, timeLimitMs, fanout, critical})
// edits `doc` in place (callers pass a working copy) and returns a report:
//   1. Scope: the unrouted connections of the given nets and/or net classes (default all).
//   2. Priority groups, routed in order so earlier groups get the clean board:
//      power (supply and ground nets, or a "Power" net class), differential pairs (rules
//      diffPairs), critical (constraints `critical`, net classes or names such as CLK,
//      USB, DDR, RF, high-speed), then the rest.
//   3. Fanout first for BGAs, and for QFN/QFP parts on boards with inner layers (or when
//      fanout: true), for the components that have unrouted connections in scope.
//   4. One autorouter pass per group (its share of half the time limit), then a completion
//      pass over whatever is still open. If connections stay open, every net in scope is also
//      routed together (negotiated rip-up and reroute) on the fanned-out board, and the result
//      with fewer open connections is kept (report.method "priority" or "joint"; joint: false
//      keeps priority order only).
//   5. Same-net vias closer than the hole-to-hole rule are merged into one.
//   6. Unrouted connections with a reason (the router's, else "not reached in the time limit").
// Every result is a reviewable proposal: the MCP tool turns the working copy into an
// .waffle-ai file, the editor and the AI Assistant show it in the review dialog.
globalThis.WaffleRoutePlanner = (() => {
  const now = () => globalThis.performance?.now?.() ?? Date.now();
  const fail = m => { throw Error(m); };
  const round = (v, d = 3) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d + 0 : v);
  const natural = typeof Intl !== "undefined" ? new Intl.Collator("en", {numeric: true}).compare : (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const CRITICAL = /(?:^|[_\-./ ])(?:CLK|CLOCK|XTAL|OSC|MCLK|SCLK|USB|DDR|PCIE|SATA|HDMI|LVDS|MIPI|ETH|RF|ANT|RESET|RST)(?:\d|[_\-./ PN+]|$)|^(?:D[PN]|USB_?D[PN])$/i;
  const CRITICAL_CLASS = /critical|clock|clk|fast|high.?speed|\bhs\b|rf|usb|ddr|impedance/i;
  const POWER_CLASS = /power|pwr|supply|gnd|ground/i;
  const GROUPS = [["power", "Power and ground"], ["diffpair", "Differential pairs"], ["critical", "Critical"], ["other", "Other signals"]];
  const LIMITS = {timeMs: 30000, maxTimeMs: 600000};

  const ruleSet = (doc, project) => globalThis.WaffleRules?.stored?.(doc, project) ?? null;
  function classes(doc, project) {
    // The rule engine's views (signals.js when the project has a signals store), else the stored keys.
    const R = globalThis.WaffleRules;
    if (R?.netClasses && R?.diffPairs) try { return {netClasses: R.netClasses(doc, {project}) || {}, diffPairs: R.diffPairs(doc, {project}) || []}; } catch { /* stored keys */ }
    const set = ruleSet(doc, project) || {};
    return {netClasses: set.netClasses || {}, diffPairs: Array.isArray(set.diffPairs) ? set.diffPairs : []};
  }
  function isPowerNet(n) {
    const P = globalThis.WaffleAutoplace;
    if (P) return P.isPower(n) || P.isGround(n);
    return !!globalThis.WaffleAutorouter?.POWER?.test?.(n);
  }
  /** Group nets into priority groups. Returns {power, diffpair, critical, other, classOf}. */
  function classify(nets, doc, project, o = {}) {
    const {netClasses, diffPairs} = classes(doc, project);
    const classOf = new Map();
    for (const [c, members] of Object.entries(netClasses)) for (const n of members || []) if (!classOf.has(n)) classOf.set(n, c);
    const pairNets = new Set(diffPairs.flatMap(p => [p.positive, p.negative]).filter(Boolean));
    const critical = new Set(o.critical || []);
    const out = {power: [], diffpair: [], critical: [], other: [], classOf};
    for (const n of [...nets].sort(natural)) {
      const c = classOf.get(n) || "";
      if (isPowerNet(n) || POWER_CLASS.test(c)) out.power.push(n);
      else if (pairNets.has(n)) out.diffpair.push(n);
      else if (critical.has(n) || CRITICAL_CLASS.test(c) || CRITICAL.test(n)) out.critical.push(n);
      else out.other.push(n);
    }
    return out;
  }
  function fanoutCandidates(doc, defs, airwires, layers, force) {
    const F = globalThis.WaffleFanout;
    if (!F || force === false) return [];
    const want = new Set();
    for (const a of airwires) { want.add(a.fromId); want.add(a.toId); }
    const out = [];
    for (const i of doc.items) {
      if (i.kind !== "part") continue;
      const def = globalThis.WafflePCBAppearance.readDefinition(defs, i.def, doc, i);
      if (!def?.footprint) continue;
      const pads = F.partPads(i, def), c = F.classify(pads);
      const linked = want.has(i.id) || pads.some(p => want.has(i.id + "/" + p.number));
      if (!linked && !airwires.some(a => (a.fromLabel || "").startsWith((i.ref || "\u0000") + ".") || (a.toLabel || "").startsWith((i.ref || "\u0000") + "."))) continue;
      if (c.kind === "bga" || (force === true && (c.kind === "qfp" || c.kind === "other")) || (layers > 2 && c.kind === "qfp" && c.pitch <= 0.65 + 1e-6)) out.push({id: i.id, kind: c.kind});
    }
    return out;
  }
  function scopeAirwires(doc, defs, nets, project) {
    const C = globalThis.WaffleConnectivity || fail("Connectivity is unavailable in this build.");
    const all = C.inspect(doc, defs, undefined, project ? {project} : undefined).airwires;
    return nets ? all.filter(a => nets.has(a.net)) : all;
  }

  // Two new vias of one net closer than the hole-to-hole rule (the router can drop a second
  // via next to the first): keep the earlier one and move the other's track vertices onto it
  // when every relocated segment stays clear.
  function mergeVias(doc, keepIds, project, defs) {
    let gap = 0.254;
    try { const r = globalThis.WaffleRules?.query?.(doc, "holeToHole", {project}); if (Number.isFinite(r?.gap)) gap = r.gap; } catch { /* default */ }
    const vias = [], viaBuckets = new Map(), trackGrids = new Map(), gone = new Set();
    const CELL = 0.1;
    const cellKey = (cx, cy) => cx + "," + cy;
    const indexTrackPt = (netGrid, entry, x, y) => {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const k = cellKey(Math.floor(x / CELL), Math.floor(y / CELL));
      let list = netGrid.get(k);
      if (!list) netGrid.set(k, list = []);
      list.push(entry);
    };
    const bucketKey = v => v.net + "\0" + (v.fromLayer ? v.fromLayer + "\0" + (v.toLayer || "") : "");
    let trackOrd = 0;
    for (const i of doc.items) {
      if (keepIds.has(i.id) || !i.net) continue;
      if (i.kind === "via" && Number.isFinite(i.x) && Number.isFinite(i.y)) {
        const idx = vias.length, entry = {v: i, idx}, bk = bucketKey(i);
        vias.push(entry);
        let b = viaBuckets.get(bk);
        if (!b) viaBuckets.set(bk, b = {list: [], spatial: null});
        b.list.push(entry);
      } else if (i.kind === "track" && Array.isArray(i.points) && i.points.length >= 2) {
        const entry = {t: i, ord: trackOrd++};
        let grid = trackGrids.get(i.net);
        if (!grid) trackGrids.set(i.net, grid = new Map());
        for (const p of i.points) indexTrackPt(grid, entry, p[0], p[1]);
      }
    }
    if (vias.length < 2) return 0;
    const spatialPitch = Math.max(1, gap * 2);
    if (globalThis.WaffleSpatial?.create) {
      for (const b of viaBuckets.values()) {
        if (b.list.length > 16) b.spatial = globalThis.WaffleSpatial.create(b.list, e => {
          const r = Math.max(0, +e.v.drill || 0) / 2;
          return [e.v.x - r, e.v.y - r, e.v.x + r, e.v.y + r];
        }, spatialPitch);
      }
    }
    const R = globalThis.WaffleRouter, C = R?.core, G = globalThis.WaffleGeometry;
    let W = null, rules = null;
    if (R && C) {
      try { rules = C.rulesFor(doc, {}, project, defs); W = C.buildWorld(doc, defs, !!rules.holes); } catch { W = null; rules = null; }
    }
    const degenerate = pts => !pts || pts.length < 2 || (pts.length === 2 && Math.hypot(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]) < 1e-6);
    const tracksNear = (net, x, y) => {
      const grid = trackGrids.get(net);
      if (!grid) return [];
      const cx0 = Math.floor((x - 1e-5) / CELL), cx1 = Math.floor((x + 1e-5) / CELL);
      const cy0 = Math.floor((y - 1e-5) / CELL), cy1 = Math.floor((y + 1e-5) / CELL);
      const seen = new Set(), out = [];
      for (let cx = cx0; cx <= cx1; cx++) for (let cy = cy0; cy <= cy1; cy++) {
        const list = grid.get(cellKey(cx, cy));
        if (!list) continue;
        for (const e of list) if (!seen.has(e)) { seen.add(e); out.push(e); }
      }
      if (out.length > 1) out.sort((u, v) => u.ord - v.ord);
      return out;
    };
    let merged = 0;
    for (let i = 0; i < vias.length; i++) {
      const a = vias[i].v; if (gone.has(a.id)) continue;
      const bucket = viaBuckets.get(bucketKey(a));
      // Each via b is indexed by its drill radius r_b, so expanding by r_a + gap captures every pair within gap.
      const reach = Math.max(0, (+a.drill || 0) / 2) + Math.max(0, gap) + 1e-6;
      const cands = bucket.spatial
        ? bucket.spatial.query([a.x - reach, a.y - reach, a.x + reach, a.y + reach])
        : bucket.list;
      for (const entry of cands) {
        if (entry.idx <= i) continue;
        const b = entry.v;
        if (gone.has(b.id) || (b.fromLayer || a.fromLayer) && (b.fromLayer !== a.fromLayer || b.toLayer !== a.toLayer)) continue;
        if (Math.hypot(a.x - b.x, a.y - b.y) - (+a.drill || 0) / 2 - (+b.drill || 0) / 2 >= gap - 1e-6) continue;
        const edits = [];
        let legal = true;
        for (const te of tracksNear(a.net, b.x, b.y)) {
          const t = te.t;
          if (!Array.isArray(t.points) || t.points.length < 2) continue;
          let hit = false;
          const moved = t.points.map(p => {
            if (Math.hypot(p[0] - b.x, p[1] - b.y) < 1e-6) { hit = true; return [a.x, a.y]; }
            return [p[0], p[1]];
          });
          if (!hit) continue;
          const simp = G?.simplifyPolyline ? G.simplifyPolyline(moved) : (C?.simplify ? C.simplify(moved) : moved);
          const pts = degenerate(simp) ? null : simp;
          if (pts) {
            if (!W || !rules) { legal = false; break; }
            const res = R.check(W, rules, {net: t.net, layer: t.layer, width: t.width, points: pts, selfOwner: W.ownerById.get(t.id)});
            if (!res.ok || !pts.every(p => C.insideOutline(W, p[0], p[1]))) { legal = false; break; }
          }
          edits.push({te, t, pts, fallback: simp});
        }
        if (!legal) continue;
        const netGrid = trackGrids.get(a.net);
        for (const e of edits) {
          e.t.points = e.pts || e.fallback;
          if (e.pts && netGrid) indexTrackPt(netGrid, e.te, a.x, a.y);
        }
        if (W) {
          try {
            const remove = [b.id, ...edits.filter(e => !e.pts).map(e => e.t.id)];
            const modify = edits.filter(e => e.pts).map(e => ({id: e.t.id, points: e.pts}));
            R.updateWorld(W, {remove, modify, add: []}, defs);
          } catch { /* world refresh optional */ }
        }
        gone.add(b.id); merged++;
      }
    }
    if (gone.size) doc.items = doc.items.filter(i => !gone.has(i.id) && !(i.kind === "track" && !keepIds.has(i.id) && degenerate(i.points)));
    return merged;
  }

  /**
   * Route a board in priority order (in place). o: {project, nets, classes, strategy, layers,
   * timeLimitMs, fanout (true | false | undefined = auto), critical: [net], completion}.
   */
  function run(doc, defs, o = {}) {
    const t0 = now(), AR = globalThis.WaffleAutorouter || fail("The autorouter is unavailable in this build.");
    if (!doc || doc.kind !== "pcb") fail("Choose a PCB layout to route.");
    const {netClasses} = classes(doc, o.project);
    let nets = null;
    if (o.nets || o.classes) {
      nets = new Set(o.nets || []);
      for (const c of o.classes || []) {
        if (!Object.hasOwn(netClasses, c)) fail("The board has no net class " + c + ". Classes: " + (Object.keys(netClasses).join(", ") || "none") + ".");
        for (const n of netClasses[c] || []) nets.add(n);
      }
    }
    const layers = AR.boardLayers(doc, defs);
    const strategy = AR.STRATEGIES.find(s => s.id === (o.strategy || (layers.length > 2 ? "multi" : "default2"))) || fail("Unknown strategy " + o.strategy + ". Strategies: " + AR.STRATEGIES.map(s => s.id).join(", ") + ".");
    const limit = Math.min(LIMITS.maxTimeMs, Math.max(500, o.timeLimitMs ?? LIMITS.timeMs));
    const before = scopeAirwires(doc, defs, nets, o.project);
    const report = {strategy: strategy.id, layers: o.layers || layers, groups: [], fanout: null, connections: before.length, routed: 0, unrouted: [], tracks: 0, vias: 0, ms: 0, notes: []};
    if (nets) for (const n of nets) if (!before.some(a => a.net === n) && !doc.items.some(i => i.net === n || (i.kind === "part" && Object.values(i.pinNets || {}).includes(n)))) report.notes.push("A requested net is not on this board.");
    if (!before.length) { report.ms = Math.round(now() - t0); report.notes.push("Nothing to route: every connection in scope is already routed."); return report; }
    const startIds = new Set(doc.items.map(i => i.id));
    // Fanout.
    const fan = fanoutCandidates(doc, defs, before, layers.length, o.fanout);
    if (fan.length && globalThis.WaffleFanout) {
      const plan = WaffleFanout.plan(doc, defs, {project: o.project, components: fan.map(f => f.id)});
      AR.apply(doc, plan);
      report.fanout = {components: fan.length, kinds: [...new Set(fan.map(f => f.kind))], tracks: plan.add.filter(i => i.kind === "track").length, vias: plan.add.filter(i => i.kind === "via").length};
    }
    // Priority groups. With joint fallback allowed, they get half the time: the other half
    // routes every net in scope together on the fanned-out board when priority order leaves
    // connections open, and the result with fewer open connections wins.
    const joint = o.joint !== false, fanned = joint ? JSON.stringify(doc.items) : null;
    const seqLimit = joint ? limit * 0.5 : limit;
    const g = classify(new Set(before.map(a => a.net)), doc, o.project, o);
    const weights = {power: 0.2, diffpair: 0.2, critical: 0.2, other: 0.4};
    const active = GROUPS.map(([id]) => id).filter(id => g[id].length);
    const lastReason = new Map();
    const router = {...strategy.router};
    for (const [id, label] of GROUPS) {
      const list = g[id];
      if (!list.length) continue;
      const open = scopeAirwires(doc, defs, new Set(list), o.project);
      const row = {group: id, label, nets: list.length, connections: open.length, routed: 0, failed: 0, ms: 0};
      report.groups.push(row);
      if (!open.length) continue;
      const left = seqLimit - (now() - t0);
      if (left < 200) { row.skipped = "time limit"; continue; }
      // This group's share of what is left; the completion pass keeps 15 %.
      const rest = active.slice(active.indexOf(id)).reduce((s, k) => s + weights[k], 0) + 0.15;
      const ms = Math.max(200, left * weights[id] / rest);
      const t1 = now();
      const plan = AR.routeBoard(doc, defs, {project: o.project, scope: {nets: new Set(list)}, layers: o.layers, fanout: false, onProgress: o.onProgress, router: {...router, timeLimit: ms}});
      AR.apply(doc, plan);
      const r = plan.report || {};
      row.routed = r.routed || 0; row.failed = (r.failures || []).length; row.ms = Math.round(now() - t1);
      for (const f of r.failures || []) lastReason.set(f.net + "|" + (f.fromLabel || "") + "|" + (f.toLabel || ""), f.reason);
      for (const n of r.notes || []) if (!report.notes.includes(n)) report.notes.push(n);
    }
    // Completion: everything still open, all nets together.
    let open = scopeAirwires(doc, defs, nets, o.project);
    if (open.length && o.completion !== false && seqLimit - (now() - t0) > 300) {
      const t1 = now(), names = new Set(open.map(a => a.net));
      const plan = AR.routeBoard(doc, defs, {project: o.project, scope: {nets: names}, layers: o.layers, fanout: false, onProgress: o.onProgress, router: {...router, timeLimit: Math.max(300, seqLimit - (now() - t0))}});
      AR.apply(doc, plan);
      const r = plan.report || {};
      for (const f of r.failures || []) lastReason.set(f.net + "|" + (f.fromLabel || "") + "|" + (f.toLabel || ""), f.reason);
      report.groups.push({group: "completion", label: "Completion (all open connections)", nets: names.size, connections: open.length, routed: r.routed || 0, failed: (r.failures || []).length, ms: Math.round(now() - t1)});
      open = scopeAirwires(doc, defs, nets, o.project);
    }
    report.method = "priority";
    if (open.length && joint && limit - (now() - t0) > 500) {
      const t1 = now(), alt = {...doc, items: JSON.parse(fanned)}, names = new Set(before.map(a => a.net));
      const plan = AR.routeBoard(alt, defs, {project: o.project, scope: {nets: names}, layers: o.layers, fanout: false, onProgress: o.onProgress, router: {...router, timeLimit: Math.max(500, limit - (now() - t0))}});
      AR.apply(alt, plan);
      const left = scopeAirwires(alt, defs, nets, o.project), r = plan.report || {};
      report.groups.push({group: "joint", label: "All nets together (negotiated)", nets: names.size, connections: before.length, routed: r.routed || 0, failed: (r.failures || []).length, ms: Math.round(now() - t1)});
      if (left.length < open.length) {
        doc.items = alt.items; open = left; report.method = "joint";
        lastReason.clear();
        for (const f of r.failures || []) lastReason.set(f.net + "|" + (f.fromLabel || "") + "|" + (f.toLabel || ""), f.reason);
        report.notes.push("Routing every net together left fewer connections open than priority order, so that result is proposed.");
      }
    }
    report.merged_vias = mergeVias(doc, startIds, o.project, defs);
    const added = doc.items.filter(i => !startIds.has(i.id));
    report.tracks = added.filter(i => i.kind === "track").length;
    report.vias = added.filter(i => i.kind === "via").length;
    report.length = round(added.filter(i => i.kind === "track").reduce((s, t) => s + t.points.slice(1).reduce((l, p, k) => l + Math.hypot(p[0] - t.points[k][0], p[1] - t.points[k][1]), 0), 0), 2);
    report.routed = Math.max(0, before.length - open.length);
    report.unrouted = open.map(a => ({net: a.net, from: a.fromLabel || "", to: a.toLabel || "", at: [round(a.from[0]), round(a.from[1])], to_at: [round(a.to[0]), round(a.to[1])],
      reason: lastReason.get(a.net + "|" + (a.fromLabel || "") + "|" + (a.toLabel || "")) || lastReason.get([...lastReason.keys()].find(k => k.startsWith(a.net + "|")) || "") || "not reached within the time limit"}));
    report.classes = Object.fromEntries(GROUPS.map(([id]) => [id, g[id].length]));
    report.ms = Math.round(now() - t0);
    return report;
  }

  // MCP / AI result: net names and pad labels are design text, under untrusted_design_text.
  function summary(r) {
    return {strategy: r.strategy, method: r.method || "priority", connections: r.connections, routed: r.routed, unrouted_count: r.unrouted.length, tracks: r.tracks, vias: r.vias, length_mm: r.length ?? 0,
      groups: r.groups.map(g => ({group: g.group, nets: g.nets, connections: g.connections, routed: g.routed, failed: g.failed, ms: g.ms, ...(g.skipped ? {skipped: g.skipped} : {})})),
      fanout: r.fanout, merged_vias: r.merged_vias || 0, classes: r.classes || null, ms: r.ms, notes: r.notes,
      unrouted: r.unrouted.slice(0, 200).map((u, n) => ({index: n, at: u.at, to_at: u.to_at, reason: u.reason})),
      untrusted_design_text: {layers: r.layers, unrouted: r.unrouted.slice(0, 200).map((u, n) => ({index: n, net: u.net, from: u.from, to: u.to}))}};
  }
  const KEYS = {time_limit_ms: "timeLimitMs"};
  /** MCP op: a = {document_id, nets, classes, strategy, layers, time_limit_ms, fanout, critical, mode}. */
  function headless(a, h) {
    const planOnly = a.mode === "plan", p = planOnly ? JSON.parse(JSON.stringify(h.project())) : h.mutable(), doc = h.board(p, a.document_id), defs = h.defsOf(p);
    const o = {project: p};
    for (const [k, v] of Object.entries(a)) if (!["document_id", "mode"].includes(k)) o[KEYS[k] || k] = v;
    const r = run(doc, defs, o);
    if (!planOnly && (r.tracks || r.vias || r.fanout)) h.touched();
    return {document_id: doc.id, mode: planOnly ? "plan" : a.mode || "proposal", ...summary(r)};
  }
  return Object.freeze({GROUPS, classify, run, summary, headless, fanoutCandidates, mergeVias});
})();
