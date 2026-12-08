"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Same-Net Clearance (rules.js type `sameNetClearance`): minimum edge-to-edge gap
// between non-touching copper features of the SAME named net on overlapping copper
// layers. Connected same-net copper (gap <= EPS) and outgoing segments moving away
// from a bridged pad/via are excluded; genuine near-misses (EPS < gap < required)
// are reported.
//
// Incremental engine (create()): keeps a WaffleSpatial place index of copper
// features and a per-feature violation index. An edit re-extracts ONLY the changed
// items and queries ONLY their spatial same-net neighbours within `reach`, never
// walking a whole net.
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

  // Tag per-object segment index, total segment count, and deterministic sub-slot
  // so multi-pad parts and multi-shape footprints never collide between full & incremental runs.
  function tagFeatures(copper) {
    const byObj = new Map(), subByItem = new Map(), out = [];
    for (let i = 0; i < copper.length; i++) {
      const f = copper[i];
      if (!f.net) continue;
      let list = byObj.get(f.obj);
      if (!list) byObj.set(f.obj, list = []);
      list.push(f);
      out.push(f);
    }
    for (const list of byObj.values()) {
      const first = list[0];
      let sub;
      if (first.padIndex != null) sub = "p" + first.padIndex;
      else {
        const n = subByItem.get(first.id) || 0;
        subByItem.set(first.id, n + 1);
        sub = "s" + n;
      }
      for (let i = 0; i < list.length; i++) {
        list[i]._snSeg = i;
        list[i]._snCount = list.length;
        list[i]._snSub = sub;
      }
    }
    return out;
  }

  // Unified spatial index over copper feature objects (indexes feature references directly).
  function createIndex(initial = []) {
    const S = G.WaffleSpatial;
    const spatial = S?.create ? S.create([], f => f.box, 2) : null;
    const byItem = new Map();
    const all = spatial ? null : new Set();
    let nextFid = 1;

    function add(f) {
      f._snFid = nextFid++;
      if (spatial) spatial.insert(f, 0);
      else all.add(f);
      let list = byItem.get(f.id);
      if (!list) byItem.set(f.id, list = []);
      list.push(f);
      return f;
    }

    function removeItem(id) {
      const old = byItem.get(id);
      if (!old) return null;
      for (let i = 0; i < old.length; i++) {
        if (spatial) spatial.remove(old[i]);
        else all.delete(old[i]);
      }
      byItem.delete(id);
      return old;
    }

    function query(box) {
      if (spatial) return spatial.query(box);
      const out = [];
      for (const f of all) {
        if (!(f.box[2] < box[0] || f.box[0] > box[2] || f.box[3] < box[1] || f.box[1] > box[3])) out.push(f);
      }
      return out;
    }

    for (let i = 0; i < initial.length; i++) add(initial[i]);
    return {add, removeItem, query, byItem};
  }

  // True when `seg` is a track/arc segment whose closest point to `target` is one of
  // its endpoints, it moves strictly AWAY from `target` (both immediately and at reach),
  // and a bounded strictly-monotonic chain of local same-net features bridges that
  // endpoint to `target` (handles pad/via doglegs, tessellated arcs, and straight chains
  // while still flagging parallel U-turns, shallow hairpins, and >180° C-loops).
  function isOutgoingContinuation(K, seg, target, g, need, queryLocal) {
    if (!isTrackLike(seg.kind) || !Array.isArray(seg.core) || seg.core.length !== 2) return false;
    const EPS = K.EPS, [p0, p1] = seg.core, r = seg.radius || 0;
    const f0 = K.feature({}, [p0], r), f1 = K.feature({}, [p1], r);
    const d0 = K.pieceGap(f0, target, g.d + EPS * 4).d;
    const d1 = K.pieceGap(f1, target, g.d + EPS * 4).d;
    let endPt = null, otherPt = null, endFeat = null;
    if (d0 <= g.d + EPS * 2 && d0 <= d1) { endPt = p0; otherPt = p1; endFeat = f0; }
    else if (d1 <= g.d + EPS * 2) { endPt = p1; otherPt = p0; endFeat = f1; }
    if (!endPt) return false;

    // Must move away from `target` both right at `endPt` (prevents overshooting a short
    // flat pad edge) and at full step (rejects parallel U-turns and shallow hairpins).
    const dx = otherPt[0] - endPt[0], dy = otherPt[1] - endPt[1], len = Math.hypot(dx, dy);
    if (len <= EPS) return false;
    const sFar = Math.min(len, Math.max(need, r, 0.05));
    const sNear = Math.min(sFar, Math.max(EPS * 100, Math.min(r, need) * 0.25, 0.02));
    const movesAway = step => {
      const probe = [endPt[0] + dx * (step / len), endPt[1] + dy * (step / len)];
      return K.pieceGap(K.feature({}, [probe], r), target, g.d + step + EPS).d > g.d + Math.max(EPS * 2, step * 0.25);
    };
    if (!movesAway(sNear) || (sFar > sNear + EPS && !movesAway(sFar))) return false;

    const MAX_HOPS = 16;
    const visited = new Set([seg]);
    const queue = [{pt: endPt, feat: endFeat, dist: g.d, rad: r, hops: 0}];
    for (let q = 0; q < queue.length; q++) {
      const cur = queue[q];
      const local = queryLocal(grow([cur.pt[0], cur.pt[1], cur.pt[0], cur.pt[1]], cur.rad + EPS * 4));
      for (let i = 0; i < local.length; i++) {
        const c = local[i];
        if (c === target || visited.has(c) || c.net !== seg.net) continue;
        if (!spansOverlap(c, seg) || !spansOverlap(c, target)) continue;
        if (K.pieceGap(cur.feat, c, EPS * 2).d > EPS * 2) continue;
        if (!boxGapExceeds(c.box, target.box, EPS * 4) && K.pieceGap(c, target, EPS * 2).d <= EPS * 2) return true;
        visited.add(c);
        if (cur.hops + 1 >= MAX_HOPS || !isTrackLike(c.kind) || !Array.isArray(c.core) || c.core.length !== 2) continue;
        const cr = c.radius || 0;
        for (const nextPt of c.core) {
          if (Math.hypot(nextPt[0] - cur.pt[0], nextPt[1] - cur.pt[1]) <= EPS) continue;
          const nf = K.feature({}, [nextPt], cr);
          const nd = K.pieceGap(nf, target, cur.dist).d;
          if (nd < cur.dist - EPS) queue.push({pt: nextPt, feat: nf, dist: nd, rad: cr, hops: cur.hops + 1});
        }
      }
    }
    return false;
  }

  function evaluatePair(K, compiled, rawA, rawB, queryLocal) {
    if (rawA === rawB || !rawA.net || rawA.net !== rawB.net) return null;
    if (!spansOverlap(rawA, rawB)) return null;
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
      } else {
        return null;
      }
    }
    const need = K.clearanceGap(r, a.ck, b.ck);
    if (!Number.isFinite(need) || !(need > 0)) return null;
    if (boxGapExceeds(a.box, b.box, need)) return null;
    const g = K.pieceGap(a, b, need);
    const EPS = K.EPS;
    if (g.d <= EPS || g.d + EPS >= need) return null;
    if (queryLocal && (isOutgoingContinuation(K, a, b, g, need, queryLocal) || isOutgoingContinuation(K, b, a, g, need, queryLocal))) {
      return null;
    }
    return {
      r,
      id: a.id,
      otherId: b.id,
      title: a.label + " ↔ " + b.label + " (same net)",
      what: "Same-net clearance",
      actual: g.d,
      required: need,
      limit: "min",
      at: g.at || a.at,
      otherAt: g.at || b.at,
      ...(r.objects ? {kinds: [a.ck, b.ck]} : null)
    };
  }

  function formatViolation(compiled, v) {
    const {r, ...rest} = v;
    const set = compiled.set;
    return {
      type: "sameNetClearance",
      ruleId: r.id,
      ruleName: r.name,
      source: r.label || r.name,
      ...(set?.ruleSets ? {ruleSet: G.WaffleRules?.ruleSetOf?.(r)} : null),
      ...rest
    };
  }

  // Full DRC hook called from WaffleRules.drc().
  function drc(doc, defs, ctx) {
    const K = kit();
    const rules = ctx.R?.byType?.sameNetClearance || [];
    if (!K || !rules.length) return 0;
    const reach = reachOf(K, rules);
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
      const pk = pairKey(a, b);
      const prev = found.get(pk);
      if (!prev || v.actual < prev.actual) found.set(pk, v);
    });
    for (const {r, ...v} of found.values()) ctx.flag(r, v);
    return candidates;
  }

  // Standalone full check helper.
  function check(doc, defs, rules, opts = {}) {
    const Rl = G.WaffleRules;
    if (!Rl) throw Error("Design rules (rules.js) are not loaded.");
    return Rl.drc(doc, defs, rules ?? Rl.effective(doc, opts.project), {...opts, types: ["sameNetClearance"]});
  }

  // ------------------------------------------------------------------ incremental engine
  // Maintains a spatial place index and per-feature-pair violation index so an edit
  // checks ONLY changed items and their immediate spatial same-net neighbours.
  function create() {
    let state = null;

    function makeStore(compiled) {
      const byPair = new Map();     // pk -> Map<fpKey, {v, fidA, fidB}>
      const bestByPair = new Map(); // pk -> formatted violation
      const fidRefs = new Map();    // fid -> Set<pk + "\u0003" + fpKey>

      const fpOf = (a, b) => a._snFid < b._snFid ? a._snFid + ":" + b._snFid : b._snFid + ":" + a._snFid;

      function recomputeBest(pk) {
        const m = byPair.get(pk);
        if (!m || !m.size) { byPair.delete(pk); bestByPair.delete(pk); return; }
        let best = null;
        for (const e of m.values()) if (!best || e.v.actual < best.actual) best = e.v;
        bestByPair.set(pk, formatViolation(compiled, best));
      }

      function setPair(a, b, v) {
        const pk = pairKey(a, b), fk = fpOf(a, b), ref = pk + "\u0003" + fk;
        let m = byPair.get(pk);
        if (!v) {
          if (!m || !m.has(fk)) return;
          const old = m.get(fk);
          m.delete(fk);
          fidRefs.get(old.fidA)?.delete(ref);
          fidRefs.get(old.fidB)?.delete(ref);
          recomputeBest(pk);
          return;
        }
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
        const dirtyPks = new Set();
        for (const ref of refs) {
          const cut = ref.indexOf("\u0003");
          const pk = ref.slice(0, cut), fk = ref.slice(cut + 1);
          const m = byPair.get(pk);
          if (m && m.has(fk)) {
            const old = m.get(fk);
            m.delete(fk);
            const otherFid = old.fidA === fid ? old.fidB : old.fidA;
            fidRefs.get(otherFid)?.delete(ref);
            dirtyPks.add(pk);
          }
        }
        fidRefs.delete(fid);
        for (const pk of dirtyPks) recomputeBest(pk);
      }

      return {setPair, removeFeature, fpOf, values: () => [...bestByPair.values()]};
    }

    function isCopperItem(K, item) {
      if (!item) return false;
      const reads = G.WaffleRules?.RULE_READS?.sameNetClearance || DEFAULT_READS;
      if (!reads.includes(item.kind)) return false;
      if (item.kind === "graphic") return K.copperIndex(item.layer) != null || item.layer === "Multi";
      return true;
    }

    function build(doc, defs, rules, opts = {}) {
      const t0 = now();
      const K = kit(), Rl = G.WaffleRules;
      if (!K || !Rl) return {violations: [], mode: "full", checkedItems: 0, checkedNeighbors: 0, ms: 0};
      const effRules = rules ?? Rl.effective(doc, opts.project);
      const compiled = opts.compiled ?? Rl.compiled(doc, {rules: effRules, defs, project: opts.project});
      const reach = reachOf(K, compiled.byType.sameNetClearance);
      const geo = K.extract(doc, defs, {nettedCopperOnly: true, padSlots: true});
      const tagged = tagFeatures(geo.copper);
      const index = createIndex(tagged);
      const store = makeStore(compiled);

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
      const t0 = now();
      const K = kit(), Rl = G.WaffleRules;
      const effRules = rules ?? Rl?.effective?.(doc, opts.project);
      const rulesSig = JSON.stringify(effRules);
      const roomsSig = JSON.stringify(doc.rooms || null);
      if (!state || state.doc !== doc || state.defs !== defs || state.rulesSig !== rulesSig || state.roomsSig !== roomsSig || !changes ||
          (opts.compiled && state.compiled !== opts.compiled) || (!opts.compiled && state.project !== opts.project)) {
        return build(doc, defs, rules, opts);
      }
      const rawIds = changes instanceof Set || Array.isArray(changes) ? changes : changes.ids;
      if (!rawIds) return build(doc, defs, rules, opts);
      const changedIds = rawIds instanceof Set ? rawIds : new Set(rawIds);
      if (!changedIds.size) {
        return {violations: state.store.values(), mode: "none", checkedItems: 0, checkedNeighbors: 0, ms: now() - t0};
      }

      const {index, store, compiled, reach} = state;
      let liveItems;
      if (changes.items instanceof Map) {
        liveItems = changes.items;
      } else {
        liveItems = new Map();
        for (const i of doc.items || []) if (changedIds.has(i.id)) liveItems.set(i.id, i);
      }

      const relevantIds = new Set(), toExtract = [];
      for (const id of changedIds) {
        const item = liveItems.get(id);
        const copper = isCopperItem(K, item);
        if (index.byItem.has(id) || copper) {
          relevantIds.add(id);
          if (copper) toExtract.push(item);
        }
      }
      if (!relevantIds.size) {
        return {violations: store.values(), mode: "none", checkedItems: 0, checkedNeighbors: 0, ms: now() - t0};
      }

      // 1. Remove old features for changed items (O(k) violation cleanup via reverse index)
      //    and remember old boxes to re-evaluate any bridge-dependent local pairs.
      const bridgeAreas = [];
      for (const id of relevantIds) {
        const oldList = index.removeItem(id);
        if (!oldList) continue;
        for (let i = 0; i < oldList.length; i++) {
          bridgeAreas.push({box: oldList[i].box, net: oldList[i].net});
          store.removeFeature(oldList[i]._snFid);
        }
      }

      // 2. Re-extract ONLY changed items (passing full `doc` + `options.items` so stacked pads keep layer info).
      const freshFeatures = [];
      if (toExtract.length) {
        const subGeo = K.extract(doc, defs, {items: toExtract, nettedCopperOnly: true, padSlots: true});
        const tagged = tagFeatures(subGeo.copper);
        for (let i = 0; i < tagged.length; i++) {
          const f = index.add(tagged[i]);
          freshFeatures.push(f);
          bridgeAreas.push({box: f.box, net: f.net});
        }
      }

      // 3. Query ONLY spatial same-net neighbours of fresh features within `reach`,
      //    plus local pairs around any inserted/removed bridge area.
      let checkedNeighbors = 0;
      if (reach > 0) {
        const seenPairs = new Set();
        const checkPair = (a, b) => {
          if (a === b || a.net !== b.net || !spansOverlap(a, b)) return;
          if (boxGapExceeds(a.box, b.box, reach)) return;
          const fk = store.fpOf(a, b);
          if (seenPairs.has(fk)) return;
          seenPairs.add(fk);
          checkedNeighbors++;
          store.setPair(a, b, evaluatePair(K, compiled, a, b, index.query));
        };

        for (let i = 0; i < freshFeatures.length; i++) {
          const a = freshFeatures[i];
          const nearby = index.query(grow(a.box, reach));
          for (let j = 0; j < nearby.length; j++) checkPair(a, nearby[j]);
        }

        // Re-evaluate pairs within `reach` of any inserted or removed bridge box.
        for (let i = 0; i < bridgeAreas.length; i++) {
          const ba = bridgeAreas[i];
          const nearby = index.query(grow(ba.box, reach)).filter(f => f.net === ba.net);
          for (let p = 0; p < nearby.length; p++) {
            for (let q = p + 1; q < nearby.length; q++) checkPair(nearby[p], nearby[q]);
          }
        }
      }

      return {violations: store.values(), mode: "incremental", checkedItems: relevantIds.size, checkedNeighbors, ms: now() - t0};
    }

    return Object.freeze({update, reset() { state = null; }, violations() { return state ? state.store.values() : []; }});
  }

  return Object.freeze({
    get READS() { return G.WaffleRules?.RULE_READS?.sameNetClearance || DEFAULT_READS; },
    drc, check, create
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSameNetClearance;
