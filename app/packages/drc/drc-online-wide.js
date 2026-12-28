"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
// Non-local / wide-scope rule updaters for Online DRC (drc-online.js).
// Pure headless module (runs in browser, DRC worker, Node and JavaScriptCore; no page/DOM code).
// Keeps local spatial incremental DRC focused on local neighborhoods while delegating rules whose
// findings span beyond a single edit's spatial reach: returnPathVia, accumulated parallelSegment,
// smtToCorner, diffPairsRouting (pair-wide), flexRouting (stack), and flexBuild (coverlay).
globalThis.WaffleDRCOnlineWide = (() => {
  const R = () => globalThis.WaffleRules;
  const EMPTY = Object.freeze([]), FALSE = () => false;
  const NO_WIDE = Object.freeze({fresh: EMPTY, touches: FALSE, ran: false});

  const PAIRS = "diffPairsRouting";
  const RPV = "returnPathVia", PARALLEL = "parallelSegment", SMT_CORNER = "smtToCorner";

  // Pure 4-coordinate box helpers (no page/nav-common dependency so workers stay headless-clean).
  const unionBox = (a, b) => !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  const growBox = (b, d) => b && [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
  const overlapsBox = (a, b) => !!a && !!b && a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
  const meetsAny = (box, boxes) => !!box && boxes.some(b => overlapsBox(box, b));
  function regionBoxes(boxes, growBy = 0) {
    const list = boxes.filter(Boolean);
    const src = list.length > 16 ? [list.reduce(unionBox, null)] : list;
    return growBy ? src.map(b => growBox(b, growBy)) : src;
  }

  // ---- Return Path Via, Accumulated Parallel Segment, SMD To Corner --------------------------
  const rpvReachOf = compiled => compiled.byType[RPV]?.length
    ? Math.max(...compiled.byType[RPV].map(r => Math.max(r.distance || 1, 0) + 5)) + .5 : 0;
  const rpvGrowForRules = (rawRules, candidateTypes, hasChangedVia) =>
    hasChangedVia && candidateTypes.includes(RPV)
      ? Math.max(0, ...(rawRules?.list || []).filter(r => r.type === RPV && r.enabled !== false).map(r => Math.max(r.distance || 1, 0) + 5.5)) : 0;
  const rpvRefKey = (doc, defs, compiled) => {
    const rs = compiled.byType[RPV], F = globalThis.WaffleViaFence;
    if (!rs?.length || !F) return "";
    const isAll = s => !s || R().kit?.allScope?.(s) === true;
    const nets = F.boardNets(doc, defs);
    return nets ? rs.map(r => r.id + ":" + nets.filter(n => isAll(r.scope2) ? F.isGround(n) : r.m2({kind: "net", name: n, net: n})).join(",")).join("|") : "";
  };
  const isParallelTrack = item => item?.kind === "track" && !!item.net && !item.keepout && !item.fill;
  const hasAccumParallel = compiled => !!compiled.byType[PARALLEL]?.some(r => r.accumulate);
  const isSmtItem = item => item?.kind === "track" || item?.kind === "pad" || item?.kind === "part";
  function smtNetsOf(item, doc, defs) {
    if (!item) return EMPTY;
    if (item.kind === "track" || item.kind === "pad") return item.net ? [item.net] : EMPTY;
    if (item.kind !== "part") return EMPTY;
    const pinNets = item.pinNets;
    const own = pinNets ? Object.values(pinNets).filter(Boolean) : [];
    const pads = globalThis.Waffle?.placedFootprint?.(defs, item, doc)?.pads || EMPTY;
    for (const p of pads) if (p.net && !(pinNets && Object.hasOwn(pinNets, p.number))) own.push(p.net);
    return own;
  }

  function runSub(ctx, sub, type, scopeDoc = ctx.doc) {
    return R().drc(WaffleCopper.part(ctx.doc, sub), ctx.defs, ctx.rules, {
      compiled: ctx.compiled, scopeDoc, project: ctx.project, types: [type], checkMode: "online", limit: ctx.limit
    }).violations;
  }

  function runRpv(slot, ctx) {
    const r = rpvReachOf(ctx.compiled), ids = new Set(slot.keys());
    const sigVias = r ? ctx.near(regionBoxes([...slot.values()].flat(), r), ids).filter(it => it.kind === "via") : [];
    const sigBoxes = sigVias.map(v => (ids.add(v.id), ctx.box(v))).filter(Boolean);
    const fresh = sigVias.length
      ? runSub(ctx, ctx.near(regionBoxes(sigBoxes, r), ids).filter(it => it.kind === "via" || it.kind === "track"), RPV, ctx.scopeDoc)
          .filter(v => ids.has(v.id))
      : EMPTY;
    return {fresh, touches: v => v.type === RPV && ids.has(v.id)};
  }

  function runAccumParallel(slot, ctx) {
    const ownIds = new Set(), ownBoxes = [], nets = slot.nets, netIdx = ctx.getNetIndex?.() ?? null;
    const put = item => {
      const cur = item && ctx.live(item);
      if (!isParallelTrack(cur) || ownIds.has(cur.id) || !nets.has(cur.net)) return;
      ownIds.add(cur.id);
      const b = ctx.box(cur);
      if (b) ownBoxes.push(b);
    };
    if (netIdx?.itemsByNet) for (const n of nets) for (const it of netIdx.itemsByNet.get(n) || EMPTY) put(it);
    else for (const it of ctx.doc.items) put(it);
    if (ctx.added?.length) ctx.added.forEach(put);
    const gap = Math.max(0, ...(ctx.compiled.byType[PARALLEL] || EMPTY).map(r => r.gap || 0)) + .25;
    const fresh = ownIds.size
      ? runSub(ctx, ctx.near(regionBoxes(ownBoxes, gap), ownIds).filter(isParallelTrack), PARALLEL, ctx.scopeDoc)
          .filter(v => nets.has(ctx.netOf(v.id)) || nets.has(ctx.netOf(v.otherId)))
      : EMPTY;
    const touches = v => v.type === PARALLEL && (slot.ids.has(v.id) || slot.ids.has(v.otherId) || nets.has(ctx.netOf(v.id)) || nets.has(ctx.netOf(v.otherId)));
    return {fresh, touches};
  }

  function runSmtCorner(slot, ctx) {
    const chainIds = new Set(), padIds = new Set(), {ids: partIds, nets, seeds} = slot;
    const expand = (start, takePads, seen) => {
      for (let hop = 0, frontier = start, visited = new Set(seen); hop < 18 && frontier.length; hop++) {
        const next = [];
        for (const it of ctx.near(regionBoxes(frontier, .05), new Set())) {
          if (!it || visited.has(it.id) || (it.kind === "track"
            ? !it.net || !nets.has(it.net)
            : !takePads || !(it.kind === "pad" ? !!it.net && nets.has(it.net) : smtNetsOf(it, ctx.doc, ctx.defs).some(n => nets.has(n))))) continue;
          visited.add(it.id);
          chainIds.add(it.id);
          if (it.kind !== "track") padIds.add(it.id);
          const b = ctx.box(it);
          if (b) next.push(b);
        }
        frontier = next;
      }
    };
    for (const id of partIds) {
      const it = ctx.liveById(id);
      if (isSmtItem(it)) { chainIds.add(id); if (it.kind !== "track") padIds.add(id); }
    }
    expand(seeds, true, partIds);
    const touches = v => v.type === SMT_CORNER && (partIds.has(v.id) || partIds.has(v.otherId) || (padIds.has(v.otherId) && nets.has(ctx.netOf(v.id))));
    let fresh = EMPTY;
    if (padIds.size) {
      expand([...padIds].map(id => { const it = ctx.liveById(id); return it && ctx.box(it); }).filter(Boolean), false, padIds);
      fresh = runSub(ctx, ctx.pickIds(chainIds).filter(isSmtItem), SMT_CORNER, ctx.doc).filter(touches);
    }
    return {fresh, touches};
  }

  // Declarative registry of non-local incremental rule handlers.
  const HANDLERS = Object.freeze([
    Object.freeze({
      key: "rpv", type: RPV, deferOnCopper: true,
      isActive: (types, compiled) => types.includes(RPV) && !!compiled.byType[RPV]?.length,
      excludesLocal: () => true,
      empty: prev => new Map(prev || EMPTY),
      hasDue: slot => slot.size > 0,
      collect(slot, id, bs, sides) {
        if (sides.some(it => it?.kind === "via" || it?.kind === "track")) slot.set(id, [...slot.get(id) ?? EMPTY, ...bs]);
      },
      mergeOwed(slot, owed) {
        for (const [id, bs] of owed) slot.set(id, [...slot.get(id) ?? EMPTY, ...bs]);
      },
      run: runRpv
    }),
    Object.freeze({
      key: "par", type: PARALLEL, deferOnCopper: false,
      isActive: (types, compiled) => types.includes(PARALLEL) && hasAccumParallel(compiled),
      excludesLocal: hasAccumParallel,
      empty: prev => ({nets: new Set(prev?.nets || EMPTY), ids: new Set(prev?.ids || EMPTY)}),
      hasDue: slot => slot.nets.size > 0,
      collect(slot, id, _bs, sides) {
        if (!sides.some(it => it?.kind === "track" && it.net)) return;
        slot.ids.add(id);
        for (const it of sides) if (it?.kind === "track" && it.net) slot.nets.add(it.net);
      },
      run: runAccumParallel
    }),
    Object.freeze({
      key: "smt", type: SMT_CORNER, deferOnCopper: false,
      isActive: (types, compiled) => types.includes(SMT_CORNER) && !!compiled.byType[SMT_CORNER]?.length,
      excludesLocal: () => true,
      empty: prev => ({ids: new Set(prev?.ids || EMPTY), nets: new Set(prev?.nets || EMPTY), seeds: [...(prev?.seeds || EMPTY)]}),
      hasDue: slot => slot.ids.size > 0,
      collect(slot, id, bs, sides, doc, defs) {
        if (!sides.some(isSmtItem)) return;
        slot.ids.add(id);
        slot.seeds.push(...bs);
        for (const it of sides) for (const n of smtNetsOf(it, doc, defs)) slot.nets.add(n);
      },
      run: runSmtCorner
    })
  ]);
  const BY_TYPE = new Map(HANDLERS.map(h => [h.type, h]));

  function activeHandlers(types, compiled) {
    let out = null;
    for (const h of HANDLERS) if (h.isActive(types, compiled)) (out ??= []).push(h);
    return out || EMPTY;
  }
  const isWideLocalExcluded = (type, compiled) => !!BY_TYPE.get(type)?.excludesLocal(compiled);

  function collectDue(doc, defs, entries, active, prev) {
    if (!active.length) return null;
    const out = {};
    for (const h of active) out[h.key] = h.empty(prev?.[h.key]);
    for (const [id, bs, sides] of entries) {
      for (const h of active) h.collect(out[h.key], id, bs, sides, doc, defs);
    }
    return active.some(h => h.hasDue(out[h.key])) ? out : null;
  }

  function carryDue(due, left, later) {
    if (!due) return null;
    if (left) return due;
    if (!later) return null;
    let kept = null;
    for (const h of HANDLERS) if (h.deferOnCopper && due[h.key] && h.hasDue(due[h.key])) (kept ??= {})[h.key] = due[h.key];
    return kept;
  }

  function runChecks(ctx) {
    const active = ctx.active;
    if (!active?.length) return NO_WIDE;
    const {due, capped, later = false, owed = null} = ctx;
    let fresh = null, touchFns = null, ran = false;
    for (const h of active) {
      if (capped?.has(h.type) || (later && h.deferOnCopper)) continue;
      let slot = due?.[h.key] ?? null;
      if (!later && h.mergeOwed && owed?.size) {
        slot ??= h.empty(null);
        h.mergeOwed(slot, owed);
      }
      if (!slot || !h.hasDue(slot)) continue;
      ran = true;
      const res = h.run(slot, ctx);
      if (res.fresh.length) fresh = fresh ? fresh.concat(res.fresh) : res.fresh;
      (touchFns ??= []).push(res.touches);
    }
    if (!ran) return NO_WIDE;
    const touches = !touchFns ? FALSE : touchFns.length === 1 ? touchFns[0] : v => touchFns.some(fn => fn(v));
    return {fresh: fresh || EMPTY, touches, ran: true};
  }

  // ---- Differential Pairs Routing (pair-wide) ------------------------------------------------
  const pairWideFinding = v => v.type === PAIRS && !v.check;
  const pairOfItem = (compiled, item) => item?.kind === "track" ? compiled.pairOfNet?.get?.(item.net)?.name : undefined;
  const pairsKey = compiled => [...compiled.pairs.values()].map(p => p.name + "\u0001" + p.positive + "\u0001" + p.negative).join("\u0002");
  const pairOfFinding = (v, compiled, overlayMap, pairOfId, netById) =>
    pairOfItem(compiled, overlayMap?.get(v.id)) ?? pairOfItem(compiled, overlayMap?.get(v.otherId)) ??
    pairOfId?.get(v.id) ?? pairOfId?.get(v.otherId) ?? compiled?.pairOfNet?.get?.(netById?.get(v.id) ?? netById?.get(v.otherId))?.name;
  const runPairWide = ({doc, scopeDoc = doc, defs, rules, compiled, project, items, limit = Infinity}) =>
    items.length && compiled.pairs?.size
      ? R().drc(WaffleCopper.part(doc, items), defs, rules, {compiled, scopeDoc, project, types: [PAIRS], checkMode: "online", limit}).violations.filter(pairWideFinding)
      : EMPTY;
  function pairTracks(doc, compiled) {
    const P = {key: pairsKey(compiled), tracks: new Map(), of: new Map()};
    if (compiled.pairs.size) for (const item of doc.items) {
      const n = pairOfItem(compiled, item);
      if (n != null) { P.of.set(item.id, n); (P.tracks.get(n) || P.tracks.set(n, new Set()).get(n)).add(item.id); }
    }
    return P;
  }
  function pairTracksOf(doc, compiled, touchedPairs, overlayMap, hiddenSet, opts, netIdx, orderPick, liveItem) {
    const P = opts.pairTracks, byPair = P?.key === pairsKey(compiled) ? P.tracks : null;
    if (byPair && opts.order) {
      const wanted = new Set();
      for (const pn of touchedPairs) for (const id of byPair.get(pn) || EMPTY) wanted.add(id);
      for (const [id, item] of overlayMap) if (touchedPairs.has(pairOfItem(compiled, item))) wanted.add(id);
      return orderPick(opts.order, wanted, overlayMap, hiddenSet).filter(it => touchedPairs.has(pairOfItem(compiled, it)));
    }
    const seen = new Set(), out = [];
    const push = (item, pn) => {
      if (!item || seen.has(item.id)) return;
      const cur = liveItem(item, overlayMap, hiddenSet);
      if (cur && (pn ? pairOfItem(compiled, cur) === pn : touchedPairs.has(pairOfItem(compiled, cur)))) { seen.add(cur.id); out.push(cur); }
    };
    if (netIdx?.itemsByNet) {
      for (const pn of touchedPairs) {
        const p = compiled.pairs.get(pn);
        if (p) for (const net of [p.positive, p.negative]) for (const item of netIdx.itemsByNet.get(net) || EMPTY) push(item, pn);
      }
    } else for (const item of doc.items) push(item);
    for (const [id, item] of overlayMap) if (!seen.has(id) && touchedPairs.has(pairOfItem(compiled, item))) { seen.add(id); out.push(item); }
    return out;
  }
  function updatePairWide({doc, defs, rules, compiled, project, violations, pairsState, dirty, summaryIds, order, limit = Infinity}) {
    const key = pairsKey(compiled);
    let P = pairsState, due = new Set();
    if (P?.key !== key) { P = pairTracks(doc, compiled); due = new Set(compiled.pairs.keys()); }
    else for (const ids of [dirty, summaryIds]) for (const id of ids) {
      const was = P.of.get(id), is = pairOfItem(compiled, order.get(id));
      if (was != null) { due.add(was); P.tracks.get(was).delete(id); P.of.delete(id); }
      if (is != null) { due.add(is); P.of.set(id, is); (P.tracks.get(is) || P.tracks.set(is, new Set()).get(is)).add(id); }
    }
    if (!due.size) return {violations, pairs: P};
    const ids = new Set();
    for (const n of due) for (const id of P.tracks.get(n) || EMPTY) ids.add(id);
    const fresh = ids.size ? runPairWide({doc, defs, rules, compiled, project, items: order.pick(ids), limit}) : EMPTY;
    const next = violations.filter(v => {
      const pn = pairWideFinding(v) ? pairOfFinding(v, compiled, null, P.of) : true;
      return pn === true || (pn != null && !due.has(pn));
    }).concat(fresh);
    return {violations: next, pairs: P};
  }

  // ---- Flex Stacked Traces (stack) & Coverlay Openings (coverlay) ----------------------------
  const stackFinding = v => v.type === "flexRouting" && v.check === "stack";
  const isStroke = item => item?.kind === "track" || item?.kind === "graphic" && !item.fill;
  const ofNets = (v, nets) => v.subject.nets.some(n => nets.has(n));
  function flexBoxes(doc, defs, compiled) {
    if (doc.stackup == null || !compiled.byType.flexRouting?.some(r => r.staggerLayers)) return null;
    const boxes = (R().flexModel?.(doc, defs)?.regions || EMPTY).filter(g => g.flex).map(g => g.box);
    return boxes.length ? boxes : null;
  }
  function collectStackNets(regions, flexNear, sidesOf, stackNets) {
    for (const [id, bs] of regions) if (bs.some(b => meetsAny(b, flexNear)))
      for (const it of sidesOf(id)) if (isStroke(it)) stackNets.add(it.net || "");
  }
  function stacksOf({doc, defs, rules, compiled, project, flex, nets, netIdx, added = EMPTY, live, box, near, limit = Infinity}) {
    const ids = new Set(), boxes = [];
    const put = item => {
      const cur = item && live(item);
      if (!isStroke(cur) || ids.has(cur.id) || !nets.has(cur.net || "")) return;
      const b = box(cur);
      if (meetsAny(b, flex)) { ids.add(cur.id); boxes.push(b); }
    };
    for (const n of nets) for (const it of (n ? netIdx.itemsByNet.get(n) : netIdx.unassigned) || EMPTY) put(it);
    if (added.length) added.forEach(put);
    return ids.size
      ? R().drc(WaffleCopper.part(doc, near(boxes, ids).filter(isStroke)), defs, rules, {compiled, scopeDoc: doc, project, types: ["flexRouting"], checkMode: "online", limit, stackNets: nets}).violations.filter(stackFinding)
      : EMPTY;
  }
  function updateStackWide({doc, defs, rules, compiled, project, violations, nets, netIdx, live, box, near, limit = Infinity}) {
    const flex = flexBoxes(doc, defs, compiled);
    if (!flex || !nets.size) return violations;
    return violations.filter(v => !stackFinding(v) || !ofNets(v, nets))
      .concat(stacksOf({doc, defs, rules, compiled, project, flex, nets, netIdx, live, box, near, limit}));
  }

  const coverlayFinding = v => v.type === "flexBuild" && v.check === "coverlay";
  const opensCoverlay = item => !!item && (item.kind === "via" || item.kind === "pad" || item.kind === "part" || item.layer === "Top mask" || item.layer === "Bottom mask" || Number.isFinite(item.maskExpansion));
  function coverlayBoxes(doc, defs, compiled) {
    if (doc.stackup == null || !compiled.byType.flexBuild?.length) return EMPTY;
    return (R().flexModel?.(doc, defs)?.regions || EMPTY).filter(g => g.coverlay.Top || g.coverlay.Bottom).map(g => g.box);
  }
  const isCoverlayDue = (doc, defs, compiled, regions, sidesOf) => {
    const covered = coverlayBoxes(doc, defs, compiled);
    return covered.length > 0 && [...regions].some(([id, bs]) => bs.some(b => meetsAny(b, covered)) && sidesOf(id).some(opensCoverlay));
  };
  const coverlayLeft = ({doc, defs, rules, compiled, project, limit = Infinity}) =>
    R().drc(WaffleCopper.part(doc, doc.items.filter(opensCoverlay)), defs, rules, {compiled, scopeDoc: doc, project, types: ["flexBuild"], checkMode: "online", limit, coverlayLeft: true}).violations;

  // ---- Compact SoA Snapshot Journal (snapshots) ---------------------------------------------
  function signature(i) { return JSON.stringify(i) ?? ""; }
  const freeLarge = b => b && b.byteLength >= 65536 && globalThis.Waffle?.freeBuffer?.(b);
  const hasOwn = Object.hasOwn || ((o, k) => Object.prototype.hasOwnProperty.call(o, k));
  const sameNum = (a, b) => a === b ? (a !== 0 || 1 / a === 1 / b) : (a !== a && b !== b);
  const isStrOrNull = v => typeof v === "string" || v === null;
  function keyCount(o) { let n = 0; for (const _ in o) n++; return n; }
  const MASK_TRACK_3 = 3 | 4 | 8 | 16 | 32 | (3 << 8);
  const MASK_TRACK_2 = 3 | 4 | 8 | 16 | 32 | (2 << 8);
  const MASK_VIA_ALL = 255;
  const MASK_PART_STD = 3 | 4 | 8 | 16 | 32 | 64 | 256 | 512;
  const MASK_PAD_STD = 3 | 4 | 8 | 16 | 32 | 64 | 128 | 1024 | 2048;

  function writeSnapSlot(T, s, item, pos) {
    T.id[s] = item.id; T.item[s] = item; T.pos[s] = pos;
    const fallback = () => { T.kind[s] = 0; T.mask[s] = 0; T.props[s] = 0; T.s0[s] = null; T.s1[s] = null; T.extra[s] = signature(item); };
    if (Object.getPrototypeOf(item) !== Object.prototype || typeof item.id !== "string") { fallback(); return; }
    const kind = item.kind, o = s * 7, num = T.num;
    if (kind === "via") {
      const total = keyCount(item);
      if (total > 8) { fallback(); return; }
      let m = 3, c = 2, s0 = null, s1 = null;
      if (hasOwn(item, "layer")) { const v = item.layer; if (!isStrOrNull(v)) { fallback(); return; } m |= 4; c++; s0 = v; }
      if (hasOwn(item, "net")) { const v = item.net; if (!isStrOrNull(v)) { fallback(); return; } m |= 8; c++; s1 = v; }
      if (hasOwn(item, "x")) { const v = item.x; if (typeof v !== "number") { fallback(); return; } m |= 16; c++; num[o] = v; }
      if (hasOwn(item, "y")) { const v = item.y; if (typeof v !== "number") { fallback(); return; } m |= 32; c++; num[o + 1] = v; }
      if (hasOwn(item, "diameter")) { const v = item.diameter; if (typeof v !== "number") { fallback(); return; } m |= 64; c++; num[o + 2] = v; }
      if (hasOwn(item, "drill")) { const v = item.drill; if (typeof v !== "number") { fallback(); return; } m |= 128; c++; num[o + 3] = v; }
      if (c !== total) { fallback(); return; }
      T.kind[s] = 1; T.mask[s] = m; T.props[s] = total; T.s0[s] = s0; T.s1[s] = s1; T.extra[s] = null;
      return;
    }
    if (kind === "track") {
      const total = keyCount(item);
      if (total > 6) { fallback(); return; }
      let m = 3, c = 2, s0 = null, s1 = null, extra = null;
      if (hasOwn(item, "layer")) { const v = item.layer; if (!isStrOrNull(v)) { fallback(); return; } m |= 4; c++; s0 = v; }
      if (hasOwn(item, "net")) { const v = item.net; if (!isStrOrNull(v)) { fallback(); return; } m |= 8; c++; s1 = v; }
      if (hasOwn(item, "width")) { const v = item.width; if (typeof v !== "number") { fallback(); return; } m |= 16; c++; num[o] = v; }
      if (hasOwn(item, "points")) {
        const pts = item.points;
        if (!Array.isArray(pts) || !pts.length || pts.length > 16) { fallback(); return; }
        const plen = pts.length;
        for (let i = 0; i < plen; i++) {
          const pt = pts[i];
          if (!Array.isArray(pt) || pt.length !== 2 || typeof pt[0] !== "number" || typeof pt[1] !== "number") { fallback(); return; }
          if (i < 3) { num[o + 1 + i * 2] = pt[0]; num[o + 2 + i * 2] = pt[1]; }
          else { if (!extra) extra = new Array((plen - 3) * 2); extra[(i - 3) * 2] = pt[0]; extra[(i - 3) * 2 + 1] = pt[1]; }
        }
        m |= 32 | (plen << 8); c++;
      }
      if (c !== total) { fallback(); return; }
      T.kind[s] = 2; T.mask[s] = m; T.props[s] = total; T.s0[s] = s0; T.s1[s] = s1; T.extra[s] = extra;
      return;
    }
    if (kind === "part") {
      const total = keyCount(item);
      if (total > 10) { fallback(); return; }
      let m = 3, c = 2, s0 = null, s1 = null, layer = null, value = null, pinNets = null;
      if (hasOwn(item, "def")) { const v = item.def; if (!isStrOrNull(v)) { fallback(); return; } m |= 4; c++; s0 = v; }
      if (hasOwn(item, "ref")) { const v = item.ref; if (!isStrOrNull(v)) { fallback(); return; } m |= 8; c++; s1 = v; }
      if (hasOwn(item, "x")) { const v = item.x; if (typeof v !== "number") { fallback(); return; } m |= 16; c++; num[o] = v; }
      if (hasOwn(item, "y")) { const v = item.y; if (typeof v !== "number") { fallback(); return; } m |= 32; c++; num[o + 1] = v; }
      if (hasOwn(item, "angle")) { const v = item.angle; if (typeof v !== "number") { fallback(); return; } m |= 64; c++; num[o + 2] = v; }
      if (hasOwn(item, "layer")) { const v = item.layer; if (!isStrOrNull(v)) { fallback(); return; } m |= 128; c++; layer = v; }
      if (hasOwn(item, "value")) { const v = item.value; if (!isStrOrNull(v)) { fallback(); return; } m |= 256; c++; value = v; }
      if (hasOwn(item, "pinNets")) {
        const pn = item.pinNets;
        if (pn === null) { m |= 512; c++; pinNets = null; }
        else {
          if (typeof pn !== "object" || Array.isArray(pn) || Object.getPrototypeOf(pn) !== Object.prototype) { fallback(); return; }
          const flat = [];
          for (const p in pn) { const nv = pn[p]; if (!isStrOrNull(nv)) { fallback(); return; } flat.push(p, nv); }
          m |= 512; c++; pinNets = flat;
        }
      }
      if (c !== total) { fallback(); return; }
      T.kind[s] = 3; T.mask[s] = m; T.props[s] = total; T.s0[s] = s0; T.s1[s] = s1;
      T.extra[s] = (m & (128 | 256 | 512)) ? [layer, value, pinNets] : null;
      return;
    }
    if (kind === "pad") {
      const total = keyCount(item);
      if (total > 13) { fallback(); return; }
      let m = 3, c = 2, s0 = null, s1 = null, shape = null, pnum = null;
      if (hasOwn(item, "layer")) { const v = item.layer; if (!isStrOrNull(v)) { fallback(); return; } m |= 4; c++; s0 = v; }
      if (hasOwn(item, "net")) { const v = item.net; if (!isStrOrNull(v)) { fallback(); return; } m |= 8; c++; s1 = v; }
      if (hasOwn(item, "x")) { const v = item.x; if (typeof v !== "number") { fallback(); return; } m |= 16; c++; num[o] = v; }
      if (hasOwn(item, "y")) { const v = item.y; if (typeof v !== "number") { fallback(); return; } m |= 32; c++; num[o + 1] = v; }
      if (hasOwn(item, "w")) { const v = item.w; if (typeof v !== "number") { fallback(); return; } m |= 64; c++; num[o + 2] = v; }
      if (hasOwn(item, "h")) { const v = item.h; if (typeof v !== "number") { fallback(); return; } m |= 128; c++; num[o + 3] = v; }
      if (hasOwn(item, "diameter")) { const v = item.diameter; if (typeof v !== "number") { fallback(); return; } m |= 256; c++; num[o + 4] = v; }
      if (hasOwn(item, "drill")) { const v = item.drill; if (typeof v !== "number") { fallback(); return; } m |= 512; c++; num[o + 5] = v; }
      if (hasOwn(item, "angle")) { const v = item.angle; if (typeof v !== "number") { fallback(); return; } m |= 1024; c++; num[o + 6] = v; }
      if (hasOwn(item, "shape")) { const v = item.shape; if (!isStrOrNull(v)) { fallback(); return; } m |= 2048; c++; shape = v; }
      if (hasOwn(item, "number")) { const v = item.number; if (!isStrOrNull(v) && typeof v !== "number") { fallback(); return; } m |= 4096; c++; pnum = v; }
      if (c !== total) { fallback(); return; }
      T.kind[s] = 4; T.mask[s] = m; T.props[s] = total; T.s0[s] = s0; T.s1[s] = s1;
      T.extra[s] = (m & (2048 | 4096)) ? [shape, pnum] : null;
      return;
    }
    fallback();
  }

  function matchSnapSlot(T, s, item) {
    const k = T.kind[s];
    if (k === 0) return signature(item) === T.extra[s];
    if (keyCount(item) !== T.props[s] || Object.getPrototypeOf(item) !== Object.prototype) return false;
    const m = T.mask[s], o = s * 7, num = T.num;
    if (k === 1) {
      if (item.kind !== "via") return false;
      if ((m & 4) && item.layer !== T.s0[s]) return false;
      if ((m & 8) && item.net !== T.s1[s]) return false;
      if ((m & 16) && (typeof item.x !== "number" || !sameNum(item.x, num[o]))) return false;
      if ((m & 32) && (typeof item.y !== "number" || !sameNum(item.y, num[o + 1]))) return false;
      if ((m & 64) && (typeof item.diameter !== "number" || !sameNum(item.diameter, num[o + 2]))) return false;
      if ((m & 128) && (typeof item.drill !== "number" || !sameNum(item.drill, num[o + 3]))) return false;
      return true;
    }
    if (k === 2) {
      if (item.kind !== "track") return false;
      if ((m & 4) && item.layer !== T.s0[s]) return false;
      if ((m & 8) && item.net !== T.s1[s]) return false;
      if ((m & 16) && (typeof item.width !== "number" || !sameNum(item.width, num[o]))) return false;
      if (m & 32) {
        const pts = item.points, plen = m >> 8;
        if (!Array.isArray(pts) || pts.length !== plen) return false;
        const inline = plen < 3 ? plen : 3;
        for (let i = 0; i < inline; i++) {
          const pt = pts[i];
          if (!Array.isArray(pt) || pt.length !== 2 || typeof pt[0] !== "number" || typeof pt[1] !== "number" || !sameNum(pt[0], num[o + 1 + i * 2]) || !sameNum(pt[1], num[o + 2 + i * 2])) return false;
        }
        if (plen > 3) {
          const ex = T.extra[s];
          for (let i = 3; i < plen; i++) {
            const pt = pts[i];
            if (!Array.isArray(pt) || pt.length !== 2 || typeof pt[0] !== "number" || typeof pt[1] !== "number" || !sameNum(pt[0], ex[(i - 3) * 2]) || !sameNum(pt[1], ex[(i - 3) * 2 + 1])) return false;
          }
        }
      }
      return true;
    }
    if (k === 3) {
      if (item.kind !== "part") return false;
      if ((m & 4) && item.def !== T.s0[s]) return false;
      if ((m & 8) && item.ref !== T.s1[s]) return false;
      if ((m & 16) && (typeof item.x !== "number" || !sameNum(item.x, num[o]))) return false;
      if ((m & 32) && (typeof item.y !== "number" || !sameNum(item.y, num[o + 1]))) return false;
      if ((m & 64) && (typeof item.angle !== "number" || !sameNum(item.angle, num[o + 2]))) return false;
      const ex = T.extra[s];
      if ((m & 128) && item.layer !== ex[0]) return false;
      if ((m & 256) && item.value !== ex[1]) return false;
      if (m & 512) {
        const pn = item.pinNets, sv = ex[2];
        if (sv === null) { if (pn !== null) return false; }
        else {
          if (!pn || typeof pn !== "object" || Array.isArray(pn) || Object.getPrototypeOf(pn) !== Object.prototype) return false;
          if (keyCount(pn) * 2 !== sv.length) return false;
          for (let i = 0; i < sv.length; i += 2) if (pn[sv[i]] !== sv[i + 1]) return false;
        }
      }
      return true;
    }
    if (k === 4) {
      if (item.kind !== "pad") return false;
      if ((m & 4) && item.layer !== T.s0[s]) return false;
      if ((m & 8) && item.net !== T.s1[s]) return false;
      if ((m & 16) && (typeof item.x !== "number" || !sameNum(item.x, num[o]))) return false;
      if ((m & 32) && (typeof item.y !== "number" || !sameNum(item.y, num[o + 1]))) return false;
      if ((m & 64) && (typeof item.w !== "number" || !sameNum(item.w, num[o + 2]))) return false;
      if ((m & 128) && (typeof item.h !== "number" || !sameNum(item.h, num[o + 3]))) return false;
      if ((m & 256) && (typeof item.diameter !== "number" || !sameNum(item.diameter, num[o + 4]))) return false;
      if ((m & 512) && (typeof item.drill !== "number" || !sameNum(item.drill, num[o + 5]))) return false;
      if ((m & 1024) && (typeof item.angle !== "number" || !sameNum(item.angle, num[o + 6]))) return false;
      const ex = T.extra[s];
      if ((m & 2048) && item.shape !== ex[0]) return false;
      if ((m & 4096) && !Object.is(item.number, ex[1])) return false;
      return true;
    }
    return false;
  }

  function fastMatchSnapSlot(T, s, item) {
    const k = T.kind[s];
    if (k === 0) return signature(item) === T.extra[s];
    let props = 0; for (const _ in item) props++;
    if (props !== T.props[s]) return false;
    const m = T.mask[s], o = s * 7, num = T.num;
    if (k === 2 && m === MASK_TRACK_3) {
      if (item.kind !== "track" || item.layer !== T.s0[s] || item.net !== T.s1[s]) return false;
      const pts = item.points;
      if (!Array.isArray(pts) || pts.length !== 3) return false;
      const p0 = pts[0], p1 = pts[1], p2 = pts[2];
      if (!Array.isArray(p0) || !Array.isArray(p1) || !Array.isArray(p2) || p0.length !== 2 || p1.length !== 2 || p2.length !== 2) return false;
      const w = item.width, a0 = p0[0], a1 = p0[1], b0 = p1[0], b1 = p1[1], c0 = p2[0], c1 = p2[1];
      if (w !== num[o] || a0 !== num[o + 1] || a1 !== num[o + 2] || b0 !== num[o + 3] || b1 !== num[o + 4] || c0 !== num[o + 5] || c1 !== num[o + 6]) return matchSnapSlot(T, s, item);
      if ((w === 0 && 1 / w !== 1 / num[o]) || (a0 === 0 && 1 / a0 !== 1 / num[o + 1]) || (a1 === 0 && 1 / a1 !== 1 / num[o + 2]) ||
          (b0 === 0 && 1 / b0 !== 1 / num[o + 3]) || (b1 === 0 && 1 / b1 !== 1 / num[o + 4]) || (c0 === 0 && 1 / c0 !== 1 / num[o + 5]) || (c1 === 0 && 1 / c1 !== 1 / num[o + 6])) return false;
      return Object.getPrototypeOf(item) === Object.prototype;
    }
    if (k === 2 && m === MASK_TRACK_2) {
      if (item.kind !== "track" || item.layer !== T.s0[s] || item.net !== T.s1[s]) return false;
      const pts = item.points;
      if (!Array.isArray(pts) || pts.length !== 2) return false;
      const p0 = pts[0], p1 = pts[1];
      if (!Array.isArray(p0) || !Array.isArray(p1) || p0.length !== 2 || p1.length !== 2) return false;
      const w = item.width, a0 = p0[0], a1 = p0[1], b0 = p1[0], b1 = p1[1];
      if (w !== num[o] || a0 !== num[o + 1] || a1 !== num[o + 2] || b0 !== num[o + 3] || b1 !== num[o + 4]) return matchSnapSlot(T, s, item);
      if ((w === 0 && 1 / w !== 1 / num[o]) || (a0 === 0 && 1 / a0 !== 1 / num[o + 1]) || (a1 === 0 && 1 / a1 !== 1 / num[o + 2]) ||
          (b0 === 0 && 1 / b0 !== 1 / num[o + 3]) || (b1 === 0 && 1 / b1 !== 1 / num[o + 4])) return false;
      return Object.getPrototypeOf(item) === Object.prototype;
    }
    if (k === 1 && m === MASK_VIA_ALL) {
      if (item.kind !== "via" || item.layer !== T.s0[s] || item.net !== T.s1[s]) return false;
      const x = item.x, y = item.y, d = item.diameter, dr = item.drill;
      if (x !== num[o] || y !== num[o + 1] || d !== num[o + 2] || dr !== num[o + 3]) return matchSnapSlot(T, s, item);
      if ((x === 0 && 1 / x !== 1 / num[o]) || (y === 0 && 1 / y !== 1 / num[o + 1]) || (d === 0 && 1 / d !== 1 / num[o + 2]) || (dr === 0 && 1 / dr !== 1 / num[o + 3])) return false;
      return Object.getPrototypeOf(item) === Object.prototype;
    }
    if (k === 3 && m === MASK_PART_STD) {
      if (item.kind !== "part" || item.def !== T.s0[s] || item.ref !== T.s1[s]) return false;
      const x = item.x, y = item.y, ang = item.angle, ex = T.extra[s];
      if (item.value !== ex[1] || x !== num[o] || y !== num[o + 1] || ang !== num[o + 2]) return matchSnapSlot(T, s, item);
      if ((x === 0 && 1 / x !== 1 / num[o]) || (y === 0 && 1 / y !== 1 / num[o + 1]) || (ang === 0 && 1 / ang !== 1 / num[o + 2])) return false;
      const pn = item.pinNets, sv = ex[2];
      if (sv === null) { if (pn !== null) return false; }
      else {
        if (!pn || typeof pn !== "object" || Array.isArray(pn)) return false;
        let pc = 0; for (const _ in pn) pc++;
        if (pc * 2 !== sv.length) return false;
        for (let i = 0; i < sv.length; i += 2) if (pn[sv[i]] !== sv[i + 1]) return false;
        if (Object.getPrototypeOf(pn) !== Object.prototype) return false;
      }
      return Object.getPrototypeOf(item) === Object.prototype;
    }
    if (k === 4 && m === MASK_PAD_STD) {
      if (item.kind !== "pad" || item.layer !== T.s0[s] || item.net !== T.s1[s]) return false;
      const ex = T.extra[s];
      if (item.shape !== ex[0]) return false;
      const x = item.x, y = item.y, w = item.w, h = item.h, ang = item.angle;
      if (x !== num[o] || y !== num[o + 1] || w !== num[o + 2] || h !== num[o + 3] || ang !== num[o + 6]) return matchSnapSlot(T, s, item);
      if ((x === 0 && 1 / x !== 1 / num[o]) || (y === 0 && 1 / y !== 1 / num[o + 1]) || (w === 0 && 1 / w !== 1 / num[o + 2]) || (h === 0 && 1 / h !== 1 / num[o + 3]) || (ang === 0 && 1 / ang !== 1 / num[o + 6])) return false;
      return Object.getPrototypeOf(item) === Object.prototype;
    }
    return matchSnapSlot(T, s, item);
  }

  function snapSlotToRecorded(T, s) {
    const k = T.kind[s];
    if (k === 0) return T.extra[s];
    const m = T.mask[s], o = s * 7, num = T.num, out = {id: T.id[s]};
    if (k === 1) {
      out.kind = "via";
      if (m & 4) out.layer = T.s0[s];
      if (m & 8) out.net = T.s1[s];
      if (m & 16) out.x = num[o];
      if (m & 32) out.y = num[o + 1];
      if (m & 64) out.diameter = num[o + 2];
      if (m & 128) out.drill = num[o + 3];
      return out;
    }
    if (k === 2) {
      out.kind = "track";
      if (m & 4) out.layer = T.s0[s];
      if (m & 8) out.net = T.s1[s];
      if (m & 16) out.width = num[o];
      if (m & 32) {
        const plen = m >> 8, pts = new Array(plen), ex = T.extra[s];
        for (let i = 0; i < plen; i++) pts[i] = i < 3 ? [num[o + 1 + i * 2], num[o + 2 + i * 2]] : [ex[(i - 3) * 2], ex[(i - 3) * 2 + 1]];
        out.points = pts;
      }
      return out;
    }
    if (k === 3) {
      out.kind = "part";
      if (m & 4) out.def = T.s0[s];
      if (m & 8) out.ref = T.s1[s];
      if (m & 16) out.x = num[o];
      if (m & 32) out.y = num[o + 1];
      if (m & 64) out.angle = num[o + 2];
      const ex = T.extra[s];
      if (m & 128) out.layer = ex[0];
      if (m & 256) out.value = ex[1];
      if (m & 512) {
        const sv = ex[2];
        if (sv === null) out.pinNets = null;
        else { const pn = {}; for (let i = 0; i < sv.length; i += 2) pn[sv[i]] = sv[i + 1]; out.pinNets = pn; }
      }
      return out;
    }
    out.kind = "pad";
    if (m & 4) out.layer = T.s0[s];
    if (m & 8) out.net = T.s1[s];
    if (m & 16) out.x = num[o];
    if (m & 32) out.y = num[o + 1];
    if (m & 64) out.w = num[o + 2];
    if (m & 128) out.h = num[o + 3];
    if (m & 256) out.diameter = num[o + 4];
    if (m & 512) out.drill = num[o + 5];
    if (m & 1024) out.angle = num[o + 6];
    const ex = T.extra[s];
    if (m & 2048) out.shape = ex[0];
    if (m & 4096) out.number = ex[1];
    return out;
  }

  function ensureSnapCap(T, need) {
    if (need <= T.cap) return;
    let next = T.cap; while (next < need) next <<= 1;
    const nk = new Uint8Array(next); nk.set(T.kind);
    const nm = new Uint16Array(next); nm.set(T.mask);
    const np = new Uint8Array(next); np.set(T.props);
    const npos = new Int32Array(next); npos.set(T.pos);
    const nn = new Float64Array(next * 7); nn.set(T.num);
    freeLarge(T.kind.buffer); freeLarge(T.mask.buffer); freeLarge(T.props.buffer); freeLarge(T.pos.buffer); freeLarge(T.num.buffer);
    T.kind = nk; T.mask = nm; T.props = np; T.pos = npos; T.num = nn; T.cap = next;
  }

  let snapshotClock = 0;
  function snapshots() {
    let nSlots = 0, liveCount = 0;
    const T = {
      cap: 64, id: [], item: [], s0: [], s1: [], extra: [],
      kind: new Uint8Array(64), mask: new Uint16Array(64), props: new Uint8Array(64),
      pos: new Int32Array(64), num: new Float64Array(64 * 7)
    };
    const freeSlots = [], steps = [], KEEP = 64;
    let idToSlot = null, board = null, seq = 0, floor = 0, outer = 0, outside;
    const covers = (doc, at) => doc === board && at != null && at >= floor && at <= seq;
    const ensureMap = () => {
      if (idToSlot) return idToSlot;
      idToSlot = new Map();
      for (let s = 0; s < nSlots; s++) if (T.id[s] !== null) idToSlot.set(T.id[s], s);
      return idToSlot;
    };
    const allocSlot = () => { if (freeSlots.length) return freeSlots.pop(); const s = nSlots++; ensureSnapCap(T, nSlots); return s; };
    const deleteSlot = (id, s) => {
      idToSlot?.delete(id);
      T.id[s] = null; T.item[s] = null; T.s0[s] = null; T.s1[s] = null; T.extra[s] = null;
      freeSlots.push(s); liveCount--;
    };
    const findSlot = (id, hintSlot) => hintSlot !== undefined && hintSlot >= 0 && hintSlot < nSlots && T.id[hintSlot] === id
      ? hintSlot : (idToSlot ? idToSlot.get(id) : ensureMap().get(id));
    return {
      record(doc, ids, items, key) {
        if (doc !== board) {
          board = doc; idToSlot = null; freeSlots.length = 0; steps.length = 0; floor = seq = ++snapshotClock; outside = key;
          const list = doc.items, n = list.length;
          nSlots = 0; liveCount = 0; ensureSnapCap(T, n);
          T.id.length = n; T.item.length = n; T.s0.length = n; T.s1.length = n; T.extra.length = n;
          for (let i = 0; i < n; i++) { writeSnapSlot(T, i, list[i], i); nSlots = i + 1; liveCount++; }
          return;
        }
        if (key !== outside) { outside = key; outer++; }
        const was = new Map();
        const look = (id, item, pos) => {
          const map = ensureMap(), s = map.get(id);
          if (item && s !== undefined && fastMatchSnapSlot(T, s, item)) { T.item[s] = item; if (pos >= 0) T.pos[s] = pos; return; }
          if (!item && s === undefined) return;
          was.set(id, s !== undefined ? {item: T.item[s], rec: snapSlotToRecorded(T, s), slot: s} : undefined);
          if (item) {
            if (s !== undefined) writeSnapSlot(T, s, item, pos >= 0 ? pos : T.pos[s]);
            else { const ns = allocSlot(); writeSnapSlot(T, ns, item, pos); map.set(id, ns); liveCount++; }
          } else deleteSlot(id, s);
        };
        let ordered = !!ids;
        if (ids) for (const id of ids) look(id, items?.get(id), -1);
        else {
          const list = doc.items, n = list.length;
          let fast = n === nSlots && n === liveCount;
          if (fast) {
            for (let i = 0; i < n; i++) {
              const item = list[i];
              if (item.id !== T.id[i]) { fast = false; break; }
              if (fastMatchSnapSlot(T, i, item)) { T.item[i] = item; continue; }
              was.set(item.id, {item: T.item[i], rec: snapSlotToRecorded(T, i), slot: i});
              writeSnapSlot(T, i, item, i);
            }
          }
          if (fast) ordered = true;
          else {
            const map = ensureMap(), prevSize = liveCount, visited = new Set();
            let matched = 0, lastPos = -1, inOrder = true, duplicates = false;
            for (let i = 0; i < n; i++) {
              const item = list[i], id = item.id, s = map.get(id);
              if (visited.has(id)) duplicates = true; else visited.add(id);
              if (s !== undefined) {
                matched++;
                if (T.pos[s] <= lastPos) inOrder = false;
                lastPos = T.pos[s];
                if (fastMatchSnapSlot(T, s, item)) { T.item[s] = item; T.pos[s] = i; continue; }
                if (!was.has(id)) was.set(id, {item: T.item[s], rec: snapSlotToRecorded(T, s), slot: s});
                writeSnapSlot(T, s, item, i);
              } else {
                if (matched < prevSize) inOrder = false;
                if (!was.has(id)) was.set(id, undefined);
                const ns = allocSlot();
                writeSnapSlot(T, ns, item, i); map.set(id, ns); liveCount++;
              }
            }
            if (matched < prevSize || duplicates) {
              const live = new Map();
              for (let i = 0; i < n; i++) live.set(list[i].id, list[i]);
              if (live.size !== n) inOrder = false;
              for (const [id, s] of [...map]) if (!live.has(id)) {
                if (!was.has(id)) was.set(id, {item: T.item[s], rec: snapSlotToRecorded(T, s), slot: s});
                deleteSlot(id, s);
              }
            }
            ordered = inOrder && !duplicates;
          }
        }
        if (!was.size && ordered) return;
        steps.push({seq: seq = ++snapshotClock, was, named: ordered});
        if (steps.length > KEEP) floor = steps.shift().seq;
      },
      recordedChanges(doc, at, limit = 2000) {
        if (!covers(doc, at)) return {seq: doc === board ? seq : null, ids: null, items: null};
        const ids = new Set(), items = new Map(), hints = new Map();
        for (const step of steps) if (step.seq > at) for (const [id, old] of step.was) { ids.add(id); if (old?.slot !== undefined) hints.set(id, old.slot); }
        if (ids.size > limit) return {seq, ids: null, items: null};
        for (const id of ids) { const s = findSlot(id, hints.get(id)); if (s !== undefined) items.set(id, T.item[s]); }
        return {seq, ids, items};
      },
      recordedSides(doc, at, limit = 2000) {
        if (!covers(doc, at)) return {seq: doc === board ? seq : null, sides: null};
        const first = new Map();
        for (const step of steps) if (step.seq > at) for (const [id, old] of step.was) if (!first.has(id)) first.set(id, old);
        if (first.size > limit) return {seq, sides: null};
        const sides = [];
        for (const [id, old] of first) {
          const s = findSlot(id, old?.slot), cur = s !== undefined ? T.item[s] : null;
          if (old || cur) sides.push({item: cur ?? old.item, was: old ? old.rec : undefined, now: undefined, present: !!cur});
        }
        return {seq, sides};
      },
      orderedItemChanges(doc, at, hasOld) {
        if (!covers(doc, at)) return null;
        const added = new Set();
        for (const step of steps) if (step.seq > at) {
          if (!step.named) return null;
          for (const [id, old] of step.was) if (!old && findSlot(id) !== undefined) { if (hasOld(id)) return null; added.add(id); }
        }
        const append = [], list = doc.items;
        for (let k = list.length - added.size; k < list.length; k++) { if (!list[k] || !added.delete(list[k].id)) return null; append.push(list[k]); }
        return {append};
      },
      release() {
        idToSlot?.clear(); idToSlot = null; freeSlots.length = 0; steps.length = 0; board = null;
        T.id.length = 0; T.item.length = 0; T.s0.length = 0; T.s1.length = 0; T.extra.length = 0;
        nSlots = 0; liveCount = 0;
        freeLarge(T.kind.buffer); freeLarge(T.mask.buffer); freeLarge(T.props.buffer); freeLarge(T.pos.buffer); freeLarge(T.num.buffer);
        T.kind = new Uint8Array(0); T.mask = new Uint16Array(0); T.props = new Uint8Array(0); T.pos = new Int32Array(0); T.num = new Float64Array(0);
      },
      documentVersions: doc => doc === board ? {seq, floor, outer, pours: 0, project: 0, parameters: 0, library: 0, others: ""} : null
    };
  }

  // ---- Compact Typed-Array Box Store (WaffleGeometry.boxGrid) -------------------------------
  function createBoxStore(initialCap = 64) {
    const safeCell = globalThis.WaffleGeometry?.safeCell || (c => c === c && Math.abs(c) <= Number.MAX_SAFE_INTEGER);
    const slotOf = new Map(), idOf = [], free = [], EVERY = [];
    let cap = Math.max(16, initialCap), coords = new Float64Array(cap * 4), count = 0;
    let grid = null, pitch = 2;
    function growCoords(need) {
      if (need <= cap) return;
      let next = cap; while (next < need) next <<= 1;
      const buf = new Float64Array(next * 4);
      buf.set(coords);
      freeLarge(coords.buffer);
      coords = buf; cap = next;
    }
    const validSlot = s => { const x0 = coords[s * 4]; return x0 === x0; };
    const isGridBox = (x0, y0, x1, y1) => {
      const ax = Math.floor(x0 / pitch), ay = Math.floor(y0 / pitch), bx = Math.floor(x1 / pitch), by = Math.floor(y1 / pitch);
      return safeCell(ax) && safeCell(ay) && safeCell(bx) && safeCell(by) && ax <= bx && ay <= by && (bx - ax + 1) * (by - ay + 1) <= 64;
    };
    function insertSlot(s) {
      const o = s * 4, x0 = coords[o];
      if (!(x0 === x0)) return;
      const y0 = coords[o + 1], x1 = coords[o + 2], y1 = coords[o + 3];
      if (isGridBox(x0, y0, x1, y1)) grid.insert(s, x0, y0, x1, y1);
      else EVERY.push(s);
    }
    function removeSlot(s) {
      const o = s * 4, x0 = coords[o];
      if (!(x0 === x0)) return;
      const y0 = coords[o + 1], x1 = coords[o + 2], y1 = coords[o + 3];
      if (isGridBox(x0, y0, x1, y1)) grid.remove(s, x0, y0, x1, y1);
      else { const i = EVERY.indexOf(s); if (i >= 0) { EVERY[i] = EVERY[EVERY.length - 1]; EVERY.pop(); } }
    }
    function buildGrid() {
      const sample = [], stride = Math.max(1, Math.floor(count / 1024));
      for (let s = 0; s < count; s += stride) if (idOf[s] !== null && validSlot(s)) {
        const o = s * 4, span = Math.max(coords[o + 2] - coords[o], coords[o + 3] - coords[o + 1]);
        if (Number.isFinite(span)) sample.push(span);
      }
      sample.sort((a, b) => a - b);
      const q75 = sample[Math.floor(sample.length * .75)];
      pitch = Number.isFinite(q75) ? Math.max(q75, 2) : 2;
      EVERY.length = 0;
      grid = globalThis.WaffleGeometry?.boxGrid?.(pitch) || null;
      if (!grid) return;
      for (let s = 0; s < count; s++) if (idOf[s] !== null) insertSlot(s);
    }
    function query(q) {
      if (!q || !q.every(Number.isFinite)) return [];
      if (!grid) buildGrid();
      const q0 = q[0], q1 = q[1], q2 = q[2], q3 = q[3], out = [];
      const hit = s => {
        const id = idOf[s];
        if (id === null) return;
        const o = s * 4;
        if (coords[o] <= q2 && coords[o + 2] >= q0 && coords[o + 1] <= q3 && coords[o + 3] >= q1) out.push(id);
      };
      if (grid) {
        grid.query(q0, q1, q2, q3, hit);
        for (let i = 0; i < EVERY.length; i++) hit(EVERY[i]);
      } else {
        for (let s = 0; s < count; s++) hit(s);
      }
      return out;
    }
    const spatialHandle = {query, insert() {}, remove() {}};
    const store = {
      get size() { return slotOf.size; },
      has(id) { return slotOf.has(id); },
      get(id) {
        const s = slotOf.get(id);
        if (s === undefined) return undefined;
        const o = s * 4, x0 = coords[o];
        return x0 === x0 ? [x0, coords[o + 1], coords[o + 2], coords[o + 3]] : null;
      },
      set(id, box) {
        let s = slotOf.get(id);
        if (s !== undefined) {
          if (grid) removeSlot(s);
        } else {
          s = free.length ? free.pop() : count++;
          growCoords(count);
          slotOf.set(id, s);
          idOf[s] = id;
        }
        const o = s * 4;
        if (box && box.every(Number.isFinite)) { coords[o] = box[0]; coords[o + 1] = box[1]; coords[o + 2] = box[2]; coords[o + 3] = box[3]; }
        else { coords[o] = NaN; coords[o + 1] = NaN; coords[o + 2] = NaN; coords[o + 3] = NaN; }
        if (grid) insertSlot(s);
        return store;
      },
      delete(id) {
        const s = slotOf.get(id);
        if (s === undefined) return false;
        if (grid) removeSlot(s);
        slotOf.delete(id);
        idOf[s] = null;
        coords[s * 4] = NaN;
        free.push(s);
        return true;
      },
      keys() { return slotOf.keys(); },
      *[Symbol.iterator]() { for (const [id, s] of slotOf) { const o = s * 4, x0 = coords[o]; yield [id, x0 === x0 ? [x0, coords[o + 1], coords[o + 2], coords[o + 3]] : null]; } },
      spatial() { if (!grid) buildGrid(); return spatialHandle; },
      release() {
        slotOf.clear(); idOf.length = 0; free.length = 0; EVERY.length = 0; count = 0; grid = null;
        freeLarge(coords.buffer);
        coords = new Float64Array(0);
      }
    };
    return store;
  }

  // ---- Exact Isolated-Leaf EMST Updater for Huge-Net Un-Routed Findings ---------------------
  function hasTieDef(defs) {
    if (!defs?.values) return false;
    for (const d of defs.values()) {
      if (d?.netTie === true || d?.footprint?.netTie === true) return true;
      if (Array.isArray(d?.footprints) && d.footprints.some(f => f?.netTie === true)) return true;
    }
    return false;
  }
  function hasFootprintPadNet(defs) {
    if (!defs?.values) return false;
    for (const d of defs.values()) {
      if (d?.footprint?.pads?.some(p => p?.net)) return true;
      if (Array.isArray(d?.footprints) && d.footprints.some(f => f?.pads?.some(p => p?.net))) return true;
    }
    return false;
  }
  function buildUnroutedTrees(trees, huge, netWide) {
    const needBuild = new Map();
    for (const net of huge) {
      const cur = trees.get(net);
      if (!cur || cur.list !== netWide) needBuild.set(net, {prefix: "Net " + net + " between ", vMap: new Map(), vAt: [], edges: [], adj: [], lo: -1, hi: -1, bad: false});
    }
    if (!needBuild.size) return;
    for (let idx = 0; idx < netWide.length; idx++) {
      const v = netWide[idx];
      if (v.type !== "unrouted") continue;
      const acc = needBuild.get(v.net);
      if (!acc || acc.bad) continue;
      if (acc.lo === -1) acc.lo = idx;
      else if (idx !== acc.hi + 1) { acc.bad = true; continue; }
      acc.hi = idx;
      const title = v.title || "", pLen = acc.prefix.length;
      if (!title.startsWith(acc.prefix) || !v.at || !v.otherAt) { acc.bad = true; continue; }
      const sep = title.indexOf(" and ", pLen);
      if (sep < 0) { acc.bad = true; continue; }
      const getV = (id, label, at) => {
        const k = id + "\u0000" + label;
        let vi = acc.vMap.get(k);
        if (vi === undefined) { vi = acc.vMap.size; acc.vMap.set(k, vi); acc.vAt.push(at); acc.adj.push([]); }
        return vi;
      };
      const a = getV(v.id, title.slice(pLen, sep), v.at), b = getV(v.otherId, title.slice(sep + 5), v.otherAt), ei = acc.edges.length;
      acc.edges.push({a, b, dist: v.actual, idx, viol: v});
      acc.adj[a].push(ei); acc.adj[b].push(ei);
    }
    for (const [net, acc] of needBuild) {
      if (acc.bad || !acc.edges.length) { trees.delete(net); continue; }
      const V = acc.vMap.size, {adj, edges, lo, hi} = acc;
      let root = 0;
      for (let i = 0; i < V; i++) if (adj[i].length > 1) { root = i; break; }
      const parent = new Int32Array(V).fill(-1), parentDist = new Float64Array(V), depth = new Int32Array(V), queue = new Int32Array(V);
      let qh = 0, qt = 0, maxDist = 0;
      queue[qt++] = root; parent[root] = root;
      while (qh < qt) {
        const u = queue[qh++], list = adj[u];
        for (let k = 0; k < list.length; k++) {
          const e = edges[list[k]], w = e.a === u ? e.b : e.a;
          if (e.dist > maxDist) maxDist = e.dist;
          if (parent[w] !== -1) continue;
          parent[w] = u; parentDist[w] = e.dist; depth[w] = depth[u] + 1;
          queue[qt++] = w;
        }
      }
      if (qt !== V) { trees.delete(net); continue; }
      trees.set(net, {list: netWide, root, lo, hi, vMap: acc.vMap, vAt: acc.vAt, edges, adj, parent, parentDist, depth, maxDist});
    }
  }
  function maxPathEdge(tree, u, v) {
    const {parent, parentDist, depth} = tree;
    let a = u, b = v, best = 0;
    while (depth[a] > depth[b]) { if (parentDist[a] > best) best = parentDist[a]; a = parent[a]; }
    while (depth[b] > depth[a]) { if (parentDist[b] > best) best = parentDist[b]; b = parent[b]; }
    while (a !== b) {
      if (parentDist[a] > best) best = parentDist[a];
      if (parentDist[b] > best) best = parentDist[b];
      a = parent[a]; b = parent[b];
    }
    return best;
  }
  function tryLeafNet({doc, defs, rules, state, movedId, oldIslands, newIslands, netWide, spatial, net, project, limit, WC}) {
    const findSole = islands => {
      let found = null;
      for (const isl of islands) for (const e of isl) {
        if (e.id === movedId && e.net === net) {
          if (found || isl.length !== 1 || e.anchors.length !== 1) return null;
          found = e;
        }
      }
      return found;
    };
    const eo = findSole(oldIslands), en = findSole(newIslands);
    if (!eo || !en || eo.label !== en.label) return null;
    const tree = state.unroutedTrees.get(net);
    if (!tree || tree.list !== netWide) return null;
    const u = tree.vMap.get(movedId + "\u0000" + en.label);
    if (u === undefined || u === tree.root || tree.adj[u].length !== 1) return null;
    const e0Idx = tree.adj[u][0], e0 = tree.edges[e0Idx], w0 = e0.a === u ? e0.b : e0.a;
    const p1 = en.anchors[0].at, p1x = p1[0], p1y = p1[1];
    let lMax = tree.maxDist;
    if (e0.dist >= lMax - 1e-12) {
      lMax = 0;
      for (let i = 0; i < tree.edges.length; i++) if (i !== e0Idx && tree.edges[i].dist > lMax) lMax = tree.edges[i].dist;
    }
    const dw0 = Math.hypot(p1x - tree.vAt[w0][0], p1y - tree.vAt[w0][1]);
    const netItems = state.netIndex.itemsByNet.get(net), boxes = state.boxes;
    const needR = Math.max(lMax, dw0), searchR = needR + 4;
    const qx0 = p1x - searchR, qy0 = p1y - searchR, qx1 = p1x + searchR, qy1 = p1y + searchR;
    const candItems = [];
    for (const nid of spatial.query([qx0, qy0, qx1, qy1])) {
      if (nid === movedId) continue;
      const it = state.order.get(nid);
      if (it && netItems.has(it)) candItems.push(it);
    }
    if (!candItems.length) return null;
    const candIslands = WC.islands(WaffleCopper.part(doc, candItems), defs, {pours: false});
    const cands = [];
    for (const isl of candIslands) {
      let netEnts = 0, sole = null;
      for (const e of isl) if (e.net === net) { netEnts++; sole = e; }
      if (!netEnts) continue;
      if (isl.length !== 1 || netEnts !== 1 || !sole.anchors.length) return null;
      const v = tree.vMap.get(sole.id + "\u0000" + sole.label);
      if (v === undefined || v === u) return null;
      let d = Infinity;
      for (let k = 0; k < sole.anchors.length; k++) {
        const q = sole.anchors[k].at, dk = Math.hypot(p1x - q[0], p1y - q[1]);
        if (dk < d) d = dk;
      }
      if (d <= needR + 1e-6) {
        const cb = boxes.get(sole.id);
        if (!cb || cb[0] <= qx0 + 0.05 || cb[1] <= qy0 + 0.05 || cb[2] >= qx1 - 0.05 || cb[3] >= qy1 - 0.05) return null;
      }
      cands.push({v, e: sole, d});
    }
    if (!cands.length) return null;
    cands.sort((a, b) => a.d - b.d);
    const q0 = cands[0];
    if (q0.d > needR + 1e-6) return null;
    if (cands.length > 1 && Math.abs(cands[1].d - q0.d) < 1e-9) return null;
    for (let k = 1; k < cands.length; k++) {
      const q = cands[k];
      if (q.d > lMax + 1e-7) break;
      if (q.d <= maxPathEdge(tree, q0.v, q.v) + 1e-9) return null;
    }
    const aw = WC.kit.airwireEdges([[en], [q0.e]], net)[0];
    if (!aw) return null;
    const fresh = R().unroutedFindings(doc, defs, rules, {airwires: [aw]}, {compiled: state.compiled, project, limit});
    return fresh.length === 1 ? {tree, e0, u, q0, viol: fresh[0], p1} : null;
  }
  function tryLeafUnrouted({doc, defs, rules, state, S, dirty, regions, expanded, netWide, hint, spatial, runDrc, limit}) {
    const WC = globalThis.WaffleConnectivity;
    if (limit !== Infinity || dirty.size !== 1 || S.objects?.size !== 1 || state.pending?.length || state.pendingNets?.size || !WC?.kit?.airwireEdges || !WC?.islands) return null;
    if (WaffleCopper.regions(doc).length || globalThis.WaffleBoardShape?.holes?.(doc)?.length || hasFootprintPadNet(defs) || (hasTieDef(defs) && globalThis.WaffleNetTies?.drcTies?.(doc, defs))) return null;
    const [movedId] = dirty, o = S.objects?.get?.(movedId);
    if (!o?.was || !o?.now) return null;
    const wasItem = o.was.item, nowItem = o.now.item;
    if (!wasItem || !nowItem || wasItem.kind !== nowItem.kind || wasItem.def !== nowItem.def) return null;
    const wasNets = o.was.nets, nowNets = o.now.nets;
    if (wasNets.length !== nowNets.length || wasNets.some((n, i) => n !== nowNets[i])) return null;
    const netIdx = state.netIndex, boxes = state.boxes;
    if (!netIdx?.itemsByNet || !boxes || netIdx.unassigned?.size || !spatial) return null;
    const huge = [], fallbackNets = new Set();
    for (const n of expanded) if ((netIdx.itemsByNet.get(n)?.size || 0) >= 256) huge.push(n); else fallbackNets.add(n);
    const regBoxes = regions.get(movedId) || [];
    if (!huge.length || !regBoxes.length) return null;
    const nearIds = new Set();
    for (const b of regBoxes) for (const nid of spatial.query(growBox(b, 0.05))) if (nid !== movedId) nearIds.add(nid);
    const nearItems = state.order.pick(nearIds);
    const oldIslands = WC.islands(WaffleCopper.part(doc, [wasItem, ...nearItems]), defs, {pours: false});
    const newIslands = WC.islands(WaffleCopper.part(doc, [nowItem, ...nearItems]), defs, {pours: false});
    state.unroutedTrees ??= new Map();
    buildUnroutedTrees(state.unroutedTrees, huge, netWide);
    const replacements = [];
    for (const net of huge) {
      const rep = tryLeafNet({doc, defs, rules, state, movedId, oldIslands, newIslands, netWide, spatial, net, project: hint?.project, limit, WC});
      if (rep) replacements.push(rep);
      else fallbackNets.add(net);
    }
    if (!replacements.length) return null;
    const replaceAt = new Map();
    for (const rep of replacements) {
      const {tree, e0, u, q0, viol, p1} = rep;
      replaceAt.set(e0.idx, rep);
      const oldW = e0.a === u ? e0.b : e0.a;
      if (oldW !== q0.v) {
        const list = tree.adj[oldW], at = list.indexOf(tree.adj[u][0]);
        if (at >= 0) list.splice(at, 1);
        tree.adj[q0.v].push(tree.adj[u][0]);
        e0.a = u; e0.b = q0.v;
        tree.parent[u] = q0.v; tree.depth[u] = tree.depth[q0.v] + 1;
      }
      e0.dist = viol.actual; e0.viol = viol;
      tree.parentDist[u] = viol.actual;
      tree.vAt[u] = p1;
      if (viol.actual > tree.maxDist) tree.maxDist = viol.actual;
    }
    const cmpViol = (a, b) => a.actual - b.actual || WC.kit.cmp(a.id + "\0" + a.otherId + "\0" + a.title, b.id + "\0" + b.otherId + "\0" + b.title);
    const reinsertSorted = (list, tree, e0) => {
      const {lo, hi, edges} = tree, viol = e0.viol;
      let pos = e0.idx;
      while (pos > lo && cmpViol(viol, list[pos - 1]) < 0) { list[pos] = list[pos - 1]; pos--; }
      while (pos < hi && cmpViol(viol, list[pos + 1]) > 0) { list[pos] = list[pos + 1]; pos++; }
      list[pos] = viol;
      if (pos !== e0.idx) {
        const a = Math.min(pos, e0.idx), b = Math.max(pos, e0.idx);
        const byV = new Map();
        for (let i = 0; i < edges.length; i++) if (edges[i].idx >= a && edges[i].idx <= b) byV.set(edges[i].viol, edges[i]);
        for (let i = a; i <= b; i++) { const e = byV.get(list[i]); if (e) e.idx = i; }
      }
    };
    if (!fallbackNets.size) {
      const nextList = netWide.slice();
      for (const [idx, rep] of replaceAt) { nextList[idx] = rep.viol; reinsertSorted(nextList, rep.tree, rep.e0); rep.tree.list = nextList; }
      return nextList;
    }
    const nwDoc = R().netSubDocument ? R().netSubDocument(doc, defs, fallbackNets, {keepUnassigned: true, netIndex: netIdx}) : {...doc};
    const nw = runDrc(nwDoc, defs, rules, state.compiled, hint?.project, ["unrouted"], {
      scopeDoc: doc, netFilter: fallbackNets, expandNets: false, netIndex: netIdx, scopes: false
    });
    const kept = [], repTrees = new Set(replacements.map(r => r.tree)), edgeByViol = new Map();
    for (const tree of repTrees) { tree.lo = -1; tree.hi = -1; for (let i = 0; i < tree.edges.length; i++) edgeByViol.set(tree.edges[i].viol, tree.edges[i]); }
    for (let i = 0; i < netWide.length; i++) {
      const rep = replaceAt.get(i);
      if (rep) { const p = kept.length; rep.e0.idx = p; if (rep.tree.lo === -1) rep.tree.lo = p; rep.tree.hi = p; kept.push(rep.viol); continue; }
      const v = netWide[i];
      if (v.type === "unrouted" && v.net && fallbackNets.has(v.net)) continue;
      const edge = edgeByViol.get(v);
      if (edge) {
        const p = kept.length;
        edge.idx = p;
        for (const tree of repTrees) if (tree.edges[0]?.viol.net === v.net) { if (tree.lo === -1) tree.lo = p; tree.hi = p; break; }
      }
      kept.push(v);
    }
    for (const rep of replacements) reinsertSorted(kept, rep.tree, rep.e0);
    const nextList = kept.concat(nw.violations);
    for (const net of fallbackNets) state.unroutedTrees?.delete(net);
    for (const tree of repTrees) tree.list = nextList;
    return nextList;
  }

  return {
    HANDLERS, PAIRS, RPV, PARALLEL, SMT_CORNER,
    activeHandlers, isWideLocalExcluded, collectDue, carryDue, runChecks,
    rpvReachOf, rpvGrowForRules, rpvRefKey, hasAccumParallel,
    pairWideFinding, pairOfItem, pairsKey, pairOfFinding, pairTracks, pairTracksOf, runPairWide, updatePairWide,
    stackFinding, isStroke, meetsAny, flexBoxes, collectStackNets, stacksOf, ofNets, updateStackWide,
    coverlayFinding, opensCoverlay, coverlayBoxes, isCoverlayDue, coverlayLeft,
    signature, snapshots, createBoxStore, tryLeafUnrouted
  };
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleDRCOnlineWide;
