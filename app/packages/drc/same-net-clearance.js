"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Same-Net Clearance (rules.js type `sameNetClearance`): minimum edge-to-edge gap
// between non-touching copper features of the SAME named net on overlapping copper
// layers. Connected same-net copper (gap <= EPS) and outgoing segments moving away
// from a bridged pad/via/arc are excluded; genuine near-misses (EPS < gap < need)
// are reported. Incremental engine (create()) updates only changed items and their
// spatial same-net neighbours within `reach`.
globalThis.WaffleSameNetClearance = (() => {
  const G = globalThis;
  const DEFAULT_READS = Object.freeze(["track", "arc", "via", "pad", "part", "graphic"]);
  const kit = () => G.WaffleRules?.kit;
  const now = () => G.performance?.now?.() ?? Date.now();
  const isTrackLike = k => k === "track" || k === "arc";
  const spansOverlap = (a, b) => a.span[1] >= b.span[0] && b.span[1] >= a.span[0];
  const grow = (b, d) => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
  const boxGapExceeds = (a, b, need) =>
    a[0] - b[2] >= need || b[0] - a[2] >= need || a[1] - b[3] >= need || b[1] - a[3] >= need;
  const featureKey = f => f.id + "\u0002" + (f._snSub ?? "") + "\u0002" + (f._snSeg ?? 0);
  const pairKey = (a, b) => {
    const ka = a.id + "\u0002" + (a._snSub ?? ""), kb = b.id + "\u0002" + (b._snSub ?? "");
    return ka < kb ? ka + "\u0001" + kb : kb + "\u0001" + ka;
  };
  const reachOf = (K, rules) => Math.max(0, ...(rules || []).map(K.clearanceMax).filter(Number.isFinite));

  function tagFeatures(copper) {
    const byObj = new Map(), subByItem = new Map(), out = [];
    for (const f of copper) {
      if (!f.net) continue;
      let list = byObj.get(f.obj);
      if (!list) byObj.set(f.obj, list = []);
      list.push(f);
      out.push(f);
    }
    for (const list of byObj.values()) {
      const first = list[0];
      const sub = first.padIndex != null ? "p" + first.padIndex : "s" + (subByItem.set(first.id, (subByItem.get(first.id) || 0) + 1), subByItem.get(first.id) - 1);
      for (let i = 0; i < list.length; i++) { list[i]._snSeg = i; list[i]._snCount = list.length; list[i]._snSub = sub; }
    }
    return out;
  }

  function createIndex(initial = []) {
    const spatial = G.WaffleSpatial.create([], f => f.box, 2);
    const byItem = new Map();
    let nextFid = 1;
    function add(f) {
      f._snFid = nextFid++;
      spatial.insert(f, 0);
      let list = byItem.get(f.id);
      if (!list) byItem.set(f.id, list = []);
      list.push(f);
      return f;
    }
    function removeItem(id) {
      const old = byItem.get(id);
      if (!old) return null;
      for (const f of old) spatial.remove(f);
      byItem.delete(id);
      return old;
    }
    for (const f of initial) add(f);
    return {add, removeItem, query: box => spatial.query(box), byItem};
  }

  // True when `seg` moves strictly AWAY from `target` (both immediately and at reach)
  // and a bounded strictly-monotonic chain of same-net copper bridges its near end to `target`.
  function isOutgoingContinuation(K, seg, target, g, need, queryLocal) {
    if (!isTrackLike(seg.kind) || !Array.isArray(seg.core) || seg.core.length !== 2) return false;
    const EPS = K.EPS, [p0, p1] = seg.core, r = seg.radius || 0;
    const f0 = K.feature({}, [p0], r), f1 = K.feature({}, [p1], r);
    const d0 = K.pieceGap(f0, target, g.d + EPS * 4).d, d1 = K.pieceGap(f1, target, g.d + EPS * 4).d;
    const [endPt, otherPt, endFeat] = d0 <= g.d + EPS * 2 && d0 <= d1 ? [p0, p1, f0] : d1 <= g.d + EPS * 2 ? [p1, p0, f1] : [];
    if (!endPt) return false;

    const dx = otherPt[0] - endPt[0], dy = otherPt[1] - endPt[1], len = Math.hypot(dx, dy);
    if (len <= EPS) return false;
    const sFar = Math.min(len, Math.max(need, r, 0.05));
    const sNear = Math.min(sFar, Math.max(EPS * 100, Math.min(r, need) * 0.25, 0.02));
    const movesAway = step => K.pieceGap(K.feature({}, [[endPt[0] + dx * (step / len), endPt[1] + dy * (step / len)]], r), target, g.d + step + EPS).d > g.d + Math.max(EPS * 2, step * 0.25);
    if (!movesAway(sNear) || (sFar > sNear + EPS && !movesAway(sFar))) return false;

    const visited = new Set([seg]);
    const queue = [{pt: endPt, feat: endFeat, dist: g.d, rad: r, hops: 0}];
    for (let q = 0; q < queue.length; q++) {
      const cur = queue[q];
      for (const c of queryLocal(grow([cur.pt[0], cur.pt[1], cur.pt[0], cur.pt[1]], cur.rad + EPS * 4))) {
        if (c === target || visited.has(c) || c.net !== seg.net || !spansOverlap(c, seg) || !spansOverlap(c, target)) continue;
        if (K.pieceGap(cur.feat, c, EPS * 2).d > EPS * 2) continue;
        if (!boxGapExceeds(c.box, target.box, EPS * 4) && K.pieceGap(c, target, EPS * 2).d <= EPS * 2) return true;
        visited.add(c);
        if (cur.hops + 1 >= 16 || !isTrackLike(c.kind) || !Array.isArray(c.core) || c.core.length !== 2) continue;
        const cr = c.radius || 0;
        for (const nextPt of c.core) {
          if (Math.hypot(nextPt[0] - cur.pt[0], nextPt[1] - cur.pt[1]) <= EPS) continue;
          const nf = K.feature({}, [nextPt], cr), nd = K.pieceGap(nf, target, cur.dist).d;
          if (nd < cur.dist - EPS) queue.push({pt: nextPt, feat: nf, dist: nd, rad: cr, hops: cur.hops + 1});
        }
      }
    }
    return false;
  }

  function evaluatePair(K, compiled, rawA, rawB, queryLocal) {
    if (rawA === rawB || !rawA.net || rawA.net !== rawB.net || !spansOverlap(rawA, rawB)) return null;
    const [a, b] = featureKey(rawA) <= featureKey(rawB) ? [rawA, rawB] : [rawB, rawA];
    const r = compiled.pair("sameNetClearance", a, b);
    if (!r) return null;
    if (a.id === b.id) {
      if (isTrackLike(a.kind) && isTrackLike(b.kind) && a._snSub === b._snSub) {
        if (r.checkSameTrack === false) return null;
        const diff = Math.abs((a._snSeg ?? 0) - (b._snSeg ?? 0));
        if (diff <= 1 || (a.item?.closed && diff === (a._snCount ?? 0) - 1)) return null;
      } else if (a.kind === "pad" && b.kind === "pad" && a._snSub !== b._snSub) {
        if (r.ignoreFootprintPadPairs !== false) return null;
      } else return null;
    }
    const need = K.clearanceGap(r, a.ck, b.ck);
    if (!(need > 0) || boxGapExceeds(a.box, b.box, need)) return null;
    const g = K.pieceGap(a, b, need), EPS = K.EPS;
    if (g.d <= EPS || g.d + EPS >= need) return null;
    if (queryLocal && (isOutgoingContinuation(K, a, b, g, need, queryLocal) || isOutgoingContinuation(K, b, a, g, need, queryLocal))) return null;
    return {
      r, id: a.id, otherId: b.id, title: a.label + " ↔ " + b.label + " (same net)", what: "Same-net clearance",
      actual: g.d, required: need, limit: "min", at: g.at || a.at, otherAt: g.at || b.at,
      ...(r.objects ? {kinds: [a.ck, b.ck]} : null)
    };
  }

  function formatViolation(compiled, {r, ...rest}) {
    return {
      type: "sameNetClearance", ruleId: r.id, ruleName: r.name, source: r.label || r.name,
      ...(compiled.set?.ruleSets ? {ruleSet: G.WaffleRules?.ruleSetOf?.(r)} : null),
      ...rest
    };
  }

  function drc(doc, defs, ctx) {
    const K = kit(), rules = ctx.R?.byType?.sameNetClearance || [];
    const reach = K && rules.length ? reachOf(K, rules) : 0;
    if (!(reach > 0)) return 0;
    const F = tagFeatures(ctx.geo?.copper || []);
    if (F.length < 2) return 0;
    let index = null;
    const queryLocal = box => (index ??= createIndex(F)).query(box);
    const found = new Map();
    const candidates = K.pairs(F, reach, (a, b) => {
      if (a.net !== b.net || !spansOverlap(a, b)) return;
      const v = evaluatePair(K, ctx.R, a, b, queryLocal);
      if (!v) return;
      const pk = pairKey(a, b), prev = found.get(pk);
      if (!prev || v.actual < prev.actual) found.set(pk, v);
    });
    for (const {r, ...v} of found.values()) ctx.flag(r, v);
    return candidates;
  }

  function check(doc, defs, rules, opts = {}) {
    const Rl = G.WaffleRules;
    if (!Rl) throw Error("Design rules (rules.js) are not loaded.");
    return Rl.drc(doc, defs, rules ?? Rl.effective(doc, opts.project), {...opts, types: ["sameNetClearance"]});
  }

  // ------------------------------------------------------------------ incremental engine
  function create() {
    let state = null;

    function makeStore(compiled) {
      const byPair = new Map(), bestByPair = new Map(), fidRefs = new Map();
      const fpOf = (a, b) => a._snFid < b._snFid ? a._snFid + ":" + b._snFid : b._snFid + ":" + a._snFid;

      function recomputeBest(pk) {
        const m = byPair.get(pk);
        if (!m?.size) { byPair.delete(pk); bestByPair.delete(pk); return; }
        let best = null;
        for (const e of m.values()) if (!best || e.v.actual < best.actual) best = e.v;
        bestByPair.set(pk, formatViolation(compiled, best));
      }

      function dropEntry(pk, fk, skipFid) {
        const m = byPair.get(pk), old = m?.get(fk);
        if (!old) return false;
        m.delete(fk);
        const ref = pk + "\u0003" + fk;
        if (old.fidA !== skipFid) fidRefs.get(old.fidA)?.delete(ref);
        if (old.fidB !== skipFid) fidRefs.get(old.fidB)?.delete(ref);
        return true;
      }

      function setPair(a, b, v) {
        const pk = pairKey(a, b), fk = fpOf(a, b), ref = pk + "\u0003" + fk;
        if (!v) { if (dropEntry(pk, fk, -1)) recomputeBest(pk); return; }
        let m = byPair.get(pk);
        if (!m) byPair.set(pk, m = new Map());
        m.set(fk, {v, fidA: a._snFid, fidB: b._snFid});
        for (const fid of [a._snFid, b._snFid]) {
          let s = fidRefs.get(fid);
          if (!s) fidRefs.set(fid, s = new Set());
          s.add(ref);
        }
        recomputeBest(pk);
      }

      function removeFeature(fid) {
        const refs = fidRefs.get(fid);
        if (!refs) return;
        const dirty = new Set();
        for (const ref of refs) {
          const cut = ref.indexOf("\u0003"), pk = ref.slice(0, cut);
          if (dropEntry(pk, ref.slice(cut + 1), fid)) dirty.add(pk);
        }
        fidRefs.delete(fid);
        for (const pk of dirty) recomputeBest(pk);
      }

      return {setPair, removeFeature, fpOf, values: () => [...bestByPair.values()]};
    }

    const isCopperItem = (K, item) => {
      if (!item) return false;
      const reads = G.WaffleRules?.RULE_READS?.sameNetClearance || DEFAULT_READS;
      return reads.includes(item.kind) && (item.kind !== "graphic" || K.copperIndex(item.layer) != null || item.layer === "Multi");
    };

    function build(doc, defs, rules, opts = {}) {
      const t0 = now(), K = kit(), Rl = G.WaffleRules;
      if (!K || !Rl) return {violations: [], mode: "full", checkedItems: 0, checkedNeighbors: 0, ms: 0};
      const effRules = rules ?? Rl.effective(doc, opts.project);
      const compiled = opts.compiled ?? Rl.compiled(doc, {rules: effRules, defs, project: opts.project});
      const reach = reachOf(K, compiled.byType.sameNetClearance);
      const tagged = tagFeatures(K.extract(doc, defs, {nettedCopperOnly: true, padSlots: true}).copper);
      const index = createIndex(tagged), store = makeStore(compiled);
      let checkedNeighbors = 0;
      if (reach > 0 && tagged.length >= 2) {
        K.pairs(tagged, reach, (a, b) => {
          if (a.net !== b.net || !spansOverlap(a, b)) return;
          checkedNeighbors++;
          const v = evaluatePair(K, compiled, a, b, index.query);
          if (v) store.setPair(a, b, v);
        });
      }
      state = {doc, defs, project: opts.project, rulesSig: JSON.stringify(effRules), roomsSig: JSON.stringify(doc.rooms || null), compiled, reach, index, store};
      return {violations: store.values(), mode: "full", checkedItems: index.byItem.size, checkedNeighbors, ms: now() - t0};
    }

    function update(doc, defs, rules, changes, opts = {}) {
      const t0 = now(), K = kit(), Rl = G.WaffleRules;
      const effRules = rules ?? Rl?.effective?.(doc, opts.project);
      if (!state || state.doc !== doc || state.defs !== defs || state.rulesSig !== JSON.stringify(effRules) ||
          state.roomsSig !== JSON.stringify(doc.rooms || null) || !changes ||
          (opts.compiled && state.compiled !== opts.compiled) || (!opts.compiled && state.project !== opts.project)) {
        return build(doc, defs, rules, opts);
      }
      const rawIds = changes instanceof Set || Array.isArray(changes) ? changes : changes.ids;
      if (!rawIds) return build(doc, defs, rules, opts);
      const changedIds = rawIds instanceof Set ? rawIds : new Set(rawIds);
      if (!changedIds.size) return {violations: state.store.values(), mode: "none", checkedItems: 0, checkedNeighbors: 0, ms: now() - t0};

      const {index, store, compiled, reach} = state;
      const liveItems = changes.items instanceof Map ? changes.items
        : new Map((doc.items || []).filter(i => changedIds.has(i.id)).map(i => [i.id, i]));

      const relevantIds = new Set(), toExtract = [];
      for (const id of changedIds) {
        const item = liveItems.get(id), copper = isCopperItem(K, item);
        if (index.byItem.has(id) || copper) { relevantIds.add(id); if (copper) toExtract.push(item); }
      }
      if (!relevantIds.size) return {violations: store.values(), mode: "none", checkedItems: 0, checkedNeighbors: 0, ms: now() - t0};

      const bridgeAreas = [], freshFeatures = [];
      for (const id of relevantIds) {
        for (const old of index.removeItem(id) || []) {
          bridgeAreas.push({box: old.box, net: old.net});
          store.removeFeature(old._snFid);
        }
      }
      if (toExtract.length) {
        for (const f of tagFeatures(K.extract(doc, defs, {items: toExtract, nettedCopperOnly: true, padSlots: true}).copper)) {
          index.add(f);
          freshFeatures.push(f);
          bridgeAreas.push({box: f.box, net: f.net});
        }
      }

      let checkedNeighbors = 0;
      if (reach > 0) {
        const seenPairs = new Set();
        const checkPair = (a, b) => {
          if (a === b || a.net !== b.net || !spansOverlap(a, b) || boxGapExceeds(a.box, b.box, reach)) return;
          const fk = store.fpOf(a, b);
          if (seenPairs.has(fk)) return;
          seenPairs.add(fk);
          checkedNeighbors++;
          store.setPair(a, b, evaluatePair(K, compiled, a, b, index.query));
        };
        for (const a of freshFeatures) for (const b of index.query(grow(a.box, reach))) checkPair(a, b);
        for (const ba of bridgeAreas) {
          const nearby = index.query(grow(ba.box, reach)).filter(f => f.net === ba.net);
          for (let p = 0; p < nearby.length; p++) for (let q = p + 1; q < nearby.length; q++) checkPair(nearby[p], nearby[q]);
        }
      }
      return {violations: store.values(), mode: "incremental", checkedItems: relevantIds.size, checkedNeighbors, ms: now() - t0};
    }

    return Object.freeze({update, reset() { state = null; }, violations: () => state ? state.store.values() : []});
  }

  return Object.freeze({drc, check, create});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSameNetClearance;
