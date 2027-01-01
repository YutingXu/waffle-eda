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

  // ---- Compact Typed-Array Box Store (WaffleGeometry.boxGrid) -------------------------------
  const freeLarge = b => b && b.byteLength >= 65536 && globalThis.Waffle?.freeBuffer?.(b);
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

  return {
    HANDLERS, PAIRS, RPV, PARALLEL, SMT_CORNER,
    activeHandlers, isWideLocalExcluded, collectDue, carryDue, runChecks,
    rpvReachOf, rpvGrowForRules, rpvRefKey, hasAccumParallel,
    pairWideFinding, pairOfItem, pairsKey, pairOfFinding, pairTracks, pairTracksOf, runPairWide, updatePairWide,
    stackFinding, isStroke, meetsAny, flexBoxes, collectStackNets, stacksOf, ofNets, updateStackWide,
    coverlayFinding, opensCoverlay, coverlayBoxes, isCoverlayDue, coverlayLeft, createBoxStore
  };
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleDRCOnlineWide;
