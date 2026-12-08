"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Same-Net Clearance (rules.js type `sameNetClearance`): minimum edge-to-edge gap
// between non-touching copper features of the SAME named net on overlapping copper
// layers.
//
// Connected same-net copper (gap <= EPS, e.g. a track entering its pad or two
// tracks meeting at a junction) is intentionally joined and is never flagged.
// Outgoing segments that bend away from a pad/via right after a touching stub
// are also skipped at the shared junction vertex; only genuine near-misses
// (EPS < gap < required) are reported.
//
// Incremental engine (create()): keeps a spatial place index of copper features.
// On an edit, it re-extracts ONLY the changed objects and queries ONLY their
// spatial same-net neighbours within `reach` — never walking an entire net.
//
//   WaffleSameNetClearance.READS                  -> frozen object-kind list
//   WaffleSameNetClearance.drc(doc, defs, ctx)    -> called by WaffleRules.drc
//   WaffleSameNetClearance.check(doc, defs, rules, opts)
//   WaffleSameNetClearance.create()               -> incremental checker
globalThis.WaffleSameNetClearance = (() => {
  const G = globalThis;
  const EPS = 1e-5;
  const READS = Object.freeze(["track", "arc", "via", "pad", "part", "graphic"]);
  const READ_SET = new Set(READS);

  const kit = () => G.WaffleRules?.kit;
  const now = () => G.performance?.now?.() ?? Date.now();

  const pairIdKey = (a, b) => a < b ? a + "\u0001" + b : b + "\u0001" + a;
  const boxGapExceeds = (a, b, need) =>
    a[0] - b[2] >= need || b[0] - a[2] >= need || a[1] - b[3] >= need || b[1] - a[3] >= need;

  // Tag per-item feature sequence numbers so consecutive segments of the same
  // polyline track can be identified without walking the document.
  function tagFeatures(copper) {
    const counts = new Map();
    const out = [];
    for (let i = 0; i < copper.length; i++) {
      const f = copper[i];
      if (!f.net) continue;
      const key = f.id + "\u0001" + (f.padIndex ?? "");
      const seg = counts.get(key) || 0;
      counts.set(key, seg + 1);
      f._snSeg = seg;
      out.push(f);
    }
    return out;
  }

  function ruleFor(compiled, a, b) {
    return compiled.pair("sameNetClearance", a, b);
  }

  function needFor(K, r, a, b) {
    if (!r) return 0;
    const v = K.clearanceGap(r, a.ck, b.ck);
    return Number.isFinite(v) && v > 0 ? v : 0;
  }

  function sameFootprintPadPair(a, b) {
    return a.id === b.id && a.kind === "pad" && b.kind === "pad" &&
      a.padIndex != null && b.padIndex != null && a.padIndex !== b.padIndex;
  }

  function sameTrackConsecutive(a, b, itemMap) {
    if (a.id !== b.id || a.kind !== "track" || b.kind !== "track") return false;
    const diff = Math.abs((a._snSeg ?? 0) - (b._snSeg ?? 0));
    if (diff <= 1) return true;
    const item = itemMap?.get(a.id);
    if (item?.closed && Array.isArray(item.points)) {
      const n = item.points.length;
      if (diff === n - 1) return true;
    }
    return false;
  }

  // True when `seg` is a track segment whose closest point to `target` is one of
  // its endpoints, and another local same-net feature `bridge` connects that
  // endpoint to `target` (e.g., a short dogleg exiting a pad or via).
  function isOutgoingContinuation(K, seg, target, g, localNeighbors) {
    if (seg.kind !== "track" || !Array.isArray(seg.core) || seg.core.length !== 2 || !g.at) return false;
    const [p0, p1] = seg.core;
    const r = seg.radius || 0;
    // Check whether the closest point on `seg` is effectively at endpoint p0 or p1.
    const d0 = Math.hypot(g.at[0] - p0[0], g.at[1] - p0[1]);
    const d1 = Math.hypot(g.at[0] - p1[0], g.at[1] - p1[1]);
    const endTol = r + 1e-3;
    const endPt = d0 <= endTol && d0 <= d1 ? p0 : d1 <= endTol ? p1 : null;
    if (!endPt) return false;
    // Check if any local same-net neighbour touches both `endPt` (with seg's layer)
    // and `target` (gap <= EPS).
    for (let i = 0; i < localNeighbors.length; i++) {
      const c = localNeighbors[i];
      if (c === seg || c === target || c.net !== seg.net) continue;
      if (c.span[1] < seg.span[0] || seg.span[1] < c.span[0]) continue;
      if (c.span[1] < target.span[0] || target.span[1] < c.span[0]) continue;
      // Quick box check around endPt
      const er = r + EPS * 4;
      if (endPt[0] + er < c.box[0] || endPt[0] - er > c.box[2] || endPt[1] + er < c.box[1] || endPt[1] - er > c.box[3]) continue;
      if (boxGapExceeds(c.box, target.box, EPS * 4)) continue;
      const gEnd = K.pieceGap(K.feature({}, [endPt], r), c, EPS * 2);
      if (gEnd.d > EPS * 2) continue;
      const gTarget = K.pieceGap(c, target, EPS * 2);
      if (gTarget.d <= EPS * 2) return true;
    }
    return false;
  }

  function evaluatePair(K, compiled, a, b, itemMap, localNeighbors) {
    if (a === b || !a.net || a.net !== b.net) return null;
    if (a.span[1] < b.span[0] || b.span[1] < a.span[0]) return null;
    const r = ruleFor(compiled, a, b);
    if (!r) return null;
    if (a.id === b.id) {
      if (a.kind === "track" && b.kind === "track") {
        if (r.checkSameTrack === false) return null;
        if (sameTrackConsecutive(a, b, itemMap)) return null;
      } else if (sameFootprintPadPair(a, b)) {
        if (r.ignoreFootprintPadPairs !== false) return null;
      } else {
        return null;
      }
    }
    const need = needFor(K, r, a, b);
    if (!(need > 0)) return null;
    if (boxGapExceeds(a.box, b.box, need)) return null;
    const g = K.pieceGap(a, b, need);
    // Physically connected / touching copper on the same net is allowed.
    if (g.d <= EPS || g.d + EPS >= need) return null;
    if (localNeighbors && (isOutgoingContinuation(K, a, b, g, localNeighbors) || isOutgoingContinuation(K, b, a, g, localNeighbors))) {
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

  function reachOf(K, rules) {
    let reach = 0;
    for (const r of rules || []) {
      const m = K.clearanceMax(r);
      if (Number.isFinite(m) && m > reach) reach = m;
    }
    return reach;
  }

  // Build a spatial index over tagged features for local neighbour lookup.
  function makeSpatial(features) {
    const S = G.WaffleSpatial;
    const byKey = new Map();
    for (let i = 0; i < features.length; i++) byKey.set(i, features[i]);
    if (S?.create) {
      const idx = S.create([...byKey.keys()], k => byKey.get(k).box, 2);
      return {
        query(box) {
          const ids = idx.query(box);
          const out = [];
          for (let i = 0; i < ids.length; i++) {
            const f = byKey.get(ids[i]);
            if (f) out.push(f);
          }
          return out;
        }
      };
    }
    return {
      query(box) {
        return features.filter(f => !(f.box[2] < box[0] || f.box[0] > box[2] || f.box[3] < box[1] || f.box[1] > box[3]));
      }
    };
  }

  // Full DRC hook called from WaffleRules.drc().
  function drc(doc, defs, ctx) {
    const K = kit();
    const rules = ctx.rules || [];
    if (!K || !rules.length) return 0;
    const reach = reachOf(K, rules);
    if (!(reach > 0)) return 0;
    const F = tagFeatures(ctx.geo?.copper || []);
    if (F.length < 2) return 0;
    const itemMap = new Map((doc.items || []).map(i => [i.id, i]));
    const space = makeSpatial(F);
    const found = new Map();
    const best = (key, v) => {
      const prev = found.get(key);
      if (!prev || v.actual < prev.actual) found.set(key, v);
    };
    const candidates = ctx.pairs(F, reach, (a, b) => {
      if (a.net !== b.net || a.span[1] < b.span[0] || b.span[1] < a.span[0]) return;
      // Gather local spatial neighbours around the pair overlap region only when needed.
      const r = ruleFor(ctx.R, a, b);
      if (!r) return;
      const need = needFor(K, r, a, b);
      if (!(need > 0) || boxGapExceeds(a.box, b.box, need)) return;
      const ubox = [
        Math.min(a.box[0], b.box[0]) - need,
        Math.min(a.box[1], b.box[1]) - need,
        Math.max(a.box[2], b.box[2]) + need,
        Math.max(a.box[3], b.box[3]) + need
      ];
      const local = space.query(ubox);
      const v = evaluatePair(K, ctx.R, a, b, itemMap, local);
      if (!v) return;
      const key = pairIdKey(a.id + ":" + (a.padIndex ?? ""), b.id + ":" + (b.padIndex ?? ""));
      best(key, v);
    });
    for (const {r, ...v} of found.values()) ctx.flag(r, v);
    return candidates;
  }

  // Standalone full check helper.
  function check(doc, defs, rules, opts = {}) {
    const Rl = G.WaffleRules;
    if (!Rl) throw Error("Design rules (rules.js) are not loaded.");
    const effective = rules ?? Rl.effective(doc, opts.project);
    return Rl.drc(doc, defs, effective, {...opts, types: ["sameNetClearance"]});
  }

  // ------------------------------------------------------------------ incremental engine
  // Keeps a spatial place index of copper features per item id and a violation
  // map keyed by item-pair. On an edit, it re-extracts ONLY the changed items
  // and queries ONLY their spatial same-net neighbours within `reach`, never
  // iterating the whole net.
  function create() {
    let state = null;

    function build(doc, defs, rules, opts = {}) {
      const t0 = now();
      const K = kit(), Rl = G.WaffleRules;
      if (!K || !Rl) return {violations: [], mode: "full", checkedItems: 0, checkedNeighbors: 0, ms: 0};
      const compiled = opts.compiled ?? Rl.compiled(doc, {rules, defs, project: opts.project});
      const activeRules = compiled.byType.sameNetClearance || [];
      const reach = reachOf(K, activeRules);
      const itemMap = new Map();
      const byItem = new Map();
      const features = new Map(); // fid -> feature
      let nextFid = 1;
      const spatial = G.WaffleSpatial?.create ? G.WaffleSpatial.create([], fid => features.get(fid)?.box, 2) : null;
      const addFeature = f => {
        const fid = nextFid++;
        f._snFid = fid;
        features.set(fid, f);
        if (spatial) spatial.insert(fid, 0);
        let list = byItem.get(f.id);
        if (!list) byItem.set(f.id, list = []);
        list.push(f);
      };
      const geo = K.extract(doc, defs, {nettedCopperOnly: true, padSlots: true});
      const tagged = tagFeatures(geo.copper);
      for (const item of doc.items || []) itemMap.set(item.id, item);
      for (const f of tagged) addFeature(f);

      const queryBox = box => {
        if (spatial) {
          const fids = spatial.query(box);
          const out = [];
          for (let i = 0; i < fids.length; i++) {
            const f = features.get(fids[i]);
            if (f) out.push(f);
          }
          return out;
        }
        const out = [];
        for (const f of features.values()) {
          if (!(f.box[2] < box[0] || f.box[0] > box[2] || f.box[3] < box[1] || f.box[1] > box[3])) out.push(f);
        }
        return out;
      };

      const violations = new Map(); // pairKey -> violation
      let checkedNeighbors = 0;
      if (reach > 0 && activeRules.length) {
        K.pairs(tagged, reach, (a, b) => {
          if (a.net !== b.net || a.span[1] < b.span[0] || b.span[1] < a.span[0]) return;
          checkedNeighbors++;
          const ubox = [
            Math.min(a.box[0], b.box[0]) - reach,
            Math.min(a.box[1], b.box[1]) - reach,
            Math.max(a.box[2], b.box[2]) + reach,
            Math.max(a.box[3], b.box[3]) + reach
          ];
          const v = evaluatePair(K, compiled, a, b, itemMap, queryBox(ubox));
          if (!v) return;
          const pk = pairIdKey(a.id + ":" + (a.padIndex ?? ""), b.id + ":" + (b.padIndex ?? ""));
          const prev = violations.get(pk);
          if (!prev || v.actual < prev.actual) {
            const {r, ...rest} = v;
            violations.set(pk, {type: "sameNetClearance", ruleId: r.id, ruleName: r.name, source: r.label || r.name, ...rest});
          }
        });
      }
      state = {
        doc,
        defs,
        rulesSig: JSON.stringify(rules),
        compiled,
        reach,
        itemMap,
        byItem,
        features,
        spatial,
        nextFid,
        queryBox,
        violations
      };
      return {
        violations: [...violations.values()],
        mode: "full",
        checkedItems: byItem.size,
        checkedNeighbors,
        ms: now() - t0
      };
    }

    // Incremental update from a change summary:
    // `changes` may be `{ids: Set|Array, items?: Map}` or an Array/Set of item ids.
    function update(doc, defs, rules, changes, opts = {}) {
      const t0 = now();
      const K = kit(), Rl = G.WaffleRules;
      const rulesSig = JSON.stringify(rules);
      if (!state || state.doc !== doc || state.defs !== defs || state.rulesSig !== rulesSig || !changes) {
        return build(doc, defs, rules, opts);
      }
      const rawIds = changes instanceof Set || Array.isArray(changes) ? changes : changes.ids;
      if (!rawIds) return build(doc, defs, rules, opts);
      const changedIds = rawIds instanceof Set ? rawIds : new Set(rawIds);
      if (!changedIds.size) {
        return {violations: [...state.violations.values()], mode: "none", checkedItems: 0, checkedNeighbors: 0, ms: now() - t0};
      }

      const {itemMap, byItem, features, spatial, queryBox, violations, compiled, reach} = state;
      const activeRules = compiled.byType.sameNetClearance || [];

      // Look up live items for changed ids only (never iterating the whole board if changes.items is provided).
      const liveItems = changes.items instanceof Map ? changes.items : null;
      const needScan = !liveItems;
      const docById = needScan ? new Map((doc.items || []).map(i => [i.id, i])) : null;

      // Filter to copper-relevant changed items (old or new).
      const relevantIds = new Set();
      const toExtract = [];
      for (const id of changedIds) {
        const had = byItem.has(id);
        const item = liveItems ? liveItems.get(id) : docById.get(id);
        if (item) itemMap.set(id, item);
        else itemMap.delete(id);
        const isCopperKind = !!item && READ_SET.has(item.kind);
        if (had || isCopperKind) {
          relevantIds.add(id);
          if (isCopperKind) toExtract.push(item);
        }
      }
      if (!relevantIds.size) {
        return {violations: [...violations.values()], mode: "none", checkedItems: 0, checkedNeighbors: 0, ms: now() - t0};
      }

      // 1. Remove old features for changed items from the spatial index,
      // keeping their old boxes so any neighbour that relied on them as a
      // local junction bridge is re-checked too (still strictly local).
      const oldAreas = [];
      for (const id of relevantIds) {
        const oldList = byItem.get(id);
        if (oldList) {
          for (let i = 0; i < oldList.length; i++) {
            const f = oldList[i];
            oldAreas.push({box: f.box, net: f.net});
            const fid = f._snFid;
            if (spatial) spatial.remove(fid);
            features.delete(fid);
          }
          byItem.delete(id);
        }
      }
      // 2. Drop stale violations involving any changed item id.
      for (const [pk, v] of violations) {
        if (relevantIds.has(v.id) || relevantIds.has(v.otherId)) violations.delete(pk);
      }

      // 3. Re-extract features ONLY for the changed items and insert into the place index.
      const freshFeatures = [];
      if (toExtract.length) {
        const subDoc = {...doc, items: toExtract};
        const subGeo = K.extract(subDoc, defs, {nettedCopperOnly: true, padSlots: true});
        const tagged = tagFeatures(subGeo.copper);
        for (let i = 0; i < tagged.length; i++) {
          const f = tagged[i];
          const fid = state.nextFid++;
          f._snFid = fid;
          features.set(fid, f);
          if (spatial) spatial.insert(fid, 0);
          let list = byItem.get(f.id);
          if (!list) byItem.set(f.id, list = []);
          list.push(f);
          freshFeatures.push(f);
        }
      }

      // Include immediate same-net neighbours from old boxes (if any item moved/deleted)
      // so deleting or adding a connecting stub updates adjacent pairs accurately.
      const seeds = [...freshFeatures];
      const seedFids = new Set(freshFeatures.map(f => f._snFid));
      if (reach > 0 && oldAreas.length) {
        for (let i = 0; i < oldAreas.length; i++) {
          const oa = oldAreas[i];
          const nearOld = queryBox([oa.box[0] - EPS * 4, oa.box[1] - EPS * 4, oa.box[2] + EPS * 4, oa.box[3] + EPS * 4]);
          for (let j = 0; j < nearOld.length; j++) {
            const nf = nearOld[j];
            if (nf.net === oa.net && !seedFids.has(nf._snFid)) {
              seedFids.add(nf._snFid);
              seeds.push(nf);
            }
          }
        }
        // Drop any cached violation between two seed neighbours before re-evaluating them.
        const seedItemIds = new Set(seeds.map(f => f.id));
        for (const [pk, v] of violations) {
          if (seedItemIds.has(v.id) && seedItemIds.has(v.otherId)) violations.delete(pk);
        }
      }

      // 4. For each seed feature, query ONLY its spatial same-net neighbours within `reach`.
      let checkedNeighbors = 0;
      if (reach > 0 && activeRules.length && seeds.length) {
        const seenPairs = new Set();
        const bestNew = new Map();
        for (let i = 0; i < seeds.length; i++) {
          const a = seeds[i];
          const qbox = [a.box[0] - reach, a.box[1] - reach, a.box[2] + reach, a.box[3] + reach];
          const nearby = queryBox(qbox);
          for (let j = 0; j < nearby.length; j++) {
            const b = nearby[j];
            if (b === a || b.net !== a.net) continue;
            if (a.span[1] < b.span[0] || b.span[1] < a.span[0]) continue;
            const fpKey = a._snFid < b._snFid ? a._snFid + ":" + b._snFid : b._snFid + ":" + a._snFid;
            if (seenPairs.has(fpKey)) continue;
            seenPairs.add(fpKey);
            checkedNeighbors++;
            const v = evaluatePair(K, compiled, a, b, itemMap, nearby);
            if (!v) continue;
            const pk = pairIdKey(a.id + ":" + (a.padIndex ?? ""), b.id + ":" + (b.padIndex ?? ""));
            const prev = bestNew.get(pk);
            if (!prev || v.actual < prev.actual) bestNew.set(pk, v);
          }
        }
        for (const [pk, {r, ...rest}] of bestNew) {
          violations.set(pk, {type: "sameNetClearance", ruleId: r.id, ruleName: r.name, source: r.label || r.name, ...rest});
        }
      }

      return {
        violations: [...violations.values()],
        mode: "incremental",
        checkedItems: relevantIds.size,
        checkedNeighbors,
        ms: now() - t0
      };
    }

    function reset() { state = null; }
    function violations() { return state ? [...state.violations.values()] : []; }
    return Object.freeze({update, reset, violations});
  }

  return Object.freeze({READS, drc, check, create});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSameNetClearance;
