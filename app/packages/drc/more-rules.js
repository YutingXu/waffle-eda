"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Additional manufacturing, mask, SMT, via-count, and testpoint DRC checks.
// Object-kind read lists live in WaffleRules.RULE_READS; shared testpoint helpers
// are reused by WaffleTestpointManager.
globalThis.WaffleMoreRules = (() => {
  const G = globalThis;
  const TYPES = Object.freeze(["solderMaskSliver", "smtToCorner", "smtToPlane", "smtNeckDown", "viaCount", "assemblyTestpoint", "fabricationTestpointUsage", "assemblyTestpointUsage", "acuteAngle", "viasUnderSmd"]);
  const kit = () => G.WaffleRules?.kit;
  const EPS = () => kit()?.EPS ?? 1e-5;
  const DEFAULT_SOLDER = () => G.WaffleMaskOpenings?.DEFAULTS?.maskExpansion ?? 0.1016;
  const pairKey = (a, b) => Math.min(a, b) * 67108864 + Math.max(a, b);
  const dist2d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const r4 = v => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const boxGapExceeds = (a, b, need) =>
    a[0] - b[2] >= need || b[0] - a[2] >= need || a[1] - b[3] >= need || b[1] - a[3] >= need;
  const growBox = (b, d) => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];
  const pointBox = (p, d) => [p[0] - d, p[1] - d, p[0] + d, p[1] + d];
  const EMPTY = Object.freeze([]);
  const affectedTypes = kinds => G.WaffleRules?.rulesReadingKinds ? G.WaffleRules.rulesReadingKinds(TYPES, kinds) : [...TYPES];

  // ------------------------------------------------------------------ Shared Testpoint Collection & Eligibility
  function padSides(item, parent) {
    if (item?.holeOnly === true) return [];
    const layer = WaffleLayers.padLayer(parent, item) ?? (item.layer || (item.drill > 0 ? "Multi" : parent?.layer || "Top"));
    return layer === "Multi" || item.drill > 0 ? ["Top", "Bottom"] : (layer === "Top" || layer === "Bottom" ? [layer] : []);
  }

  function viaSides(item) {
    const VS = G.WaffleViaStack, from = item.fromLayer || "Top", to = item.toLayer || "Bottom", sides = [];
    const hasCopper = s => !(VS?.padOn && VS.padOn(item, s)?.diameter <= 0);
    for (const s of ["Top", "Bottom"]) {
      if ((from === s || to === s || (!item.fromLayer && !item.toLayer)) && hasCopper(s)) sides.push(s);
    }
    return sides;
  }

  function tpSubject(cand, side) {
    const K = kit(), idx = K ? K.copperIndex(side) : (side === "Top" ? 0 : 127);
    if (cand.kind === "via") return {id: cand.itemId, item: cand.item, kind: "via", net: cand.net, layer: side, span: [idx, idx], at: cand.at, drill: cand.drill};
    const pad = cand.padItem || cand.item;
    return {
      id: cand.itemId, item: pad, parent: cand.parent, part: cand.parent, component: cand.parent?.ref || "",
      pin: cand.pin, kind: "pad", padKind: cand.drill > 0 ? "thru" : "smd", plated: pad?.plated !== false,
      net: cand.net, layer: side, span: [idx, idx], at: cand.at, drill: cand.drill
    };
  }

  function landSizeOnSide(cand, side) {
    if (cand.kind === "via") {
      const land = G.WaffleViaStack?.padOn?.(cand.item, side) ?? {diameter: cand.item.diameter, shape: cand.item.shape || "round"};
      return land.shape === "round" || !land.shape ? land.diameter : null;
    }
    const pad = cand.padItem || cand.item, eff = pad.padStack && G.WaffleResolvedLand?.effective ? G.WaffleResolvedLand.effective(pad, side) : pad;
    return eff?.w > 0 && eff?.h > 0 ? Math.min(eff.w, eff.h) : null;
  }

  const isOffGrid = (at, grid) => grid > EPS() && (Math.abs(at[0] - Math.round(at[0] / grid) * grid) > 1e-3 || Math.abs(at[1] - Math.round(at[1] / grid) * grid) > 1e-3);

  // judged: the board's compiled rules, to hold a point to them as the check does; without, to the limits as written.
  function sideEligible(cand, side, rule, {least, most} = {least: v => v, most: v => v}) {
    if (!cand.sides.includes(side) || (side === "Top" ? cand.tentTop : cand.tentBottom)) return false;
    if (!rule) return true;
    if (rule[side === "Top" ? "allowTop" : "allowBottom"] === false) return false;
    const size = landSizeOnSide(cand, side), eps = EPS();
    if (size != null && ((rule.minSize != null && size + eps < least(rule.minSize)) || (rule.maxSize != null && size - eps > most(rule.maxSize)))) return false;
    if ((rule.minHole != null && cand.drill + eps < least(rule.minHole)) || (rule.maxHole != null && cand.drill - eps > most(rule.maxHole))) return false;
    return !isOffGrid(cand.at, rule.grid);
  }

  function collectTestpoints(doc, defs) {
    const PCB = G.WafflePCBAppearance, A = G.Waffle, VS = G.WaffleViaStack;
    const byNet = new Map(), probes = [];
    const ensure = (net, id, at) => {
      let e = byNet.get(net);
      if (!e) byNet.set(net, e = {net, firstId: id, firstAt: at, fab: [], assy: [], candidates: []});
      return e;
    };
    const register = cand => {
      if (cand.fab || cand.assy) probes.push(cand);
      if (!cand.net) return;
      const e = ensure(cand.net, cand.itemId, cand.at);
      e.candidates.push(cand);
      if (cand.fab) e.fab.push(cand);
      if (cand.assy) e.assy.push(cand);
    };

    // (A side its board region has no copper on is no side of a hole: WaffleLayers.holeLayers.)
    const regions = WaffleLayers.regionsOf(doc), on = (hole, part) => { const here = WaffleLayers.holeLayers(hole, part, doc, regions); return side => !here || here.includes(side); };
    for (const item of doc.items || []) {
      if (item.kind === "via") {
        const at = [item.x, item.y], sides = viaSides(item).filter(on(item, null));
        register({
          kind: "via", itemId: item.id, item, padItem: null, parent: null, pin: null,
          label: "Via (" + r4(at[0]) + ", " + r4(at[1]) + ")", net: item.net || "", at, sides,
          diameter: VS?.padOn?.(item, sides[0] || "Top")?.diameter ?? item.diameter ?? 0, drill: item.drill || 0,
          fab: item.fabTestpoint || null, assy: item.assyTestpoint || null, isDedicatedTP: false,
          tentTop: !!item.tent?.top || !!VS?.covered?.(item, "Top"), tentBottom: !!item.tent?.bottom || !!VS?.covered?.(item, "Bottom")
        });
      } else if (item.kind === "pad") {
        register({
          kind: "pad", itemId: item.id, item, padItem: item, parent: null, pin: item.number || "1",
          label: "Pad " + (item.number || item.id), net: item.net || "", at: [item.x, item.y], sides: padSides(item, null).filter(on(item, null)),
          diameter: Math.min(item.w || 0, item.h || 0), drill: item.drill || 0,
          fab: item.fabTestpoint || null, assy: item.assyTestpoint || null, isDedicatedTP: false,
          tentTop: !!item.tent?.top, tentBottom: !!item.tent?.bottom
        });
      } else if (item.kind === "part") {
        const def = PCB?.readDefinition?.(defs, item.def, doc, item) ?? defs?.get?.(item.def);
        const fp = A?.resolveFootprint ? A.resolveFootprint(def, item) : def?.footprint;
        const isTP = /^TP\d*/i.test(item.ref || "") || /testpoint/i.test(fp?.name || def?.name || "");
        const padByNum = new Map((fp?.pads || []).map(p => [String(p.number), p])), seenPins = new Set();
        const addPartPad = (pin, p, net) => register({
          kind: "partPad", itemId: item.id, item, padItem: p, parent: item, pin: String(pin),
          label: (item.ref || item.id) + "." + pin, net: net || "",
          at: PCB?.padCenter ? PCB.padCenter(p, item) : (A?.world ? A.world([p.x || 0, p.y || 0], item) : [item.x + (p.x || 0), item.y + (p.y || 0)]),
          sides: padSides(p, item).filter(on(p, item)), diameter: Math.min(p.w || 0, p.h || 0), drill: p.drill || 0,
          fab: item.padFabTestpoints?.[pin] ?? p.fabTestpoint ?? null, assy: item.padAssyTestpoints?.[pin] ?? p.assyTestpoint ?? null,
          isDedicatedTP: isTP, tentTop: !!p.tent?.top, tentBottom: !!p.tent?.bottom
        });
        for (const [pin, net] of Object.entries(item.pinNets || {})) {
          seenPins.add(String(pin));
          const p = padByNum.get(String(pin));
          if (p) addPartPad(pin, p, net);
          else if (net) ensure(net, item.id, [item.x, item.y]);
        }
        for (const p of fp?.pads || []) {
          const pin = String(p.number);
          if (!seenPins.has(pin) && (item.padFabTestpoints?.[pin] || item.padAssyTestpoints?.[pin] || p.fabTestpoint || p.assyTestpoint)) addPartPad(pin, p, "");
        }
      } else if (item.kind === "track" && item.net && !byNet.has(item.net) && G.WafflePackedBoard.pointCount(item)) {
        ensure(item.net, item.id, item.points[0]);
      }
    }
    return {byNet, probes};
  }

  // ------------------------------------------------------------------ 1. Solder Mask Sliver
  function makeOpeningFeature(K, base, shape) {
    return K.openingFeature(base, shape, !!base.item && G.WaffleResolvedLand?.shape?.(base.item.shape, base.item.w, base.item.h) === "custom");
  }

  function checkSolderMaskSliver(doc, defs, ctx) {
    const K = kit(), R = ctx.R, geo = ctx.geo, eps = EPS(), defExp = DEFAULT_SOLDER(), regions = WaffleLayers.regionsOf(doc);
    const rules = R.byType.solderMaskSliver || [], reach = K && rules.length ? Math.max(0, ...rules.map(r => +r.min || 0)) : 0;
    if (!(reach > 0)) return 0;
    const L = G.WaffleResolvedLand, openings = [];

    for (const p of geo.pads || []) {
      // (Only a solder mask's: the webs of a coverlay are checked by Flex Build.)
      for (const [side] of K.maskSides(p, regions)) {
        const layer = side === 0 ? "Top" : "Bottom", top = side === 0;
        const mask = R.first("solderMask", {...p, layer, span: [side, side]});
        const ownTent = p.item.tent?.[top ? "top" : "bottom"], ruleTent = mask?.[top ? "tentTop" : "tentBottom"];
        if (typeof ownTent === "boolean" ? ownTent : (!Number.isFinite(p.item.maskExpansion) && ruleTent === true)) continue;
        const exp = Number.isFinite(p.item.maskExpansion) ? p.item.maskExpansion : (mask?.expansion ?? defExp);
        const placed = L?.place ? L.place(p.item, p.parent) : {at: p.at, angle: (p.item.angle || 0) + (p.parent?.angle || 0), mirror: false};
        const shape = p.maskOnly ? (p.radius + exp > 0 ? {core: [placed.at], radius: p.radius + exp} : null) : K.padCore(p.item, placed.at, placed.angle, exp, placed.mirror);
        const ap = shape && makeOpeningFeature(K, {...p, layer, span: [side, side]}, shape);
        if (ap) openings.push({...ap, side, isVia: false});
      }
    }

    // Via openings are the export's (WaffleMaskOpenings), with its default output settings.
    const M = G.WaffleMaskOpenings;
    if (rules.some(r => r.includeVias !== false)) {
      for (const v of geo.vias || []) {
        const sideOf = face => face === "Top" ? 0 : 127, find = (item, parent, layer) => R.first("solderMask", {...v, layer, span: [sideOf(layer), sideOf(layer)]});
        for (const {mask, land} of M.seedsIn(M.regionOf(regions, v.item, null), v.item, null, {find})) {
          const geom = M.aperture(mask, land, M.DEFAULTS, defExp), side = sideOf(mask.face);
          if (!(geom?.w > 0)) continue;
          const {core, r} = M.openingShape(geom, v.at);
          openings.push({...K.feature({...v, layer: mask.face, span: [side, side], pieces: undefined}, core, r), side, isVia: true});
        }
      }
    }

    if (openings.length < 2) return 0;
    const found = new Map();
    const record = (key, cand) => { const prev = found.get(key); if (!prev || cand.actual < prev.actual) found.set(key, cand); };
    const candidates = K.pairs(openings, reach, (a, b) => {
      if (a.side !== b.side || a.obj === b.obj) return;
      const r = R.either("solderMaskSliver", a, b);
      if (!r || !(r.min > 0) || ((a.isVia || b.isVia) && r.includeVias === false) || boxGapExceeds(a.box, b.box, r.min)) return;
      const least = R.least(r.min), g = K.pieceGap(a, b, least);
      const key = (a.side === 0 ? "T:" : "B:") + pairKey(a.obj, b.obj);
      const title = a.label + " ↔ " + b.label + " (" + (a.side === 0 ? "Top" : "Bottom") + " mask)";
      if (g.d <= eps) {
          if (r.flagBridged === true) record(key, {r, ...Waffle.about(a, b), title, what: "Solder mask bridge", actual: 0, required: r.min, limit: "min", at: g.at || a.at, otherAt: b.at, detail: ["Solder mask openings overlap (gang relief); minimum web is ", r.min, "."]});
      } else if (g.d + eps < least) {
        record(key, {r, ...Waffle.about(a, b), title, what: "Solder mask sliver", actual: g.d, required: r.min, limit: "min", at: g.at || a.at, otherAt: b.at});
      }
    });
    for (const {r, ...v} of found.values()) ctx.flag(r, v);
    return candidates;
  }

  // ------------------------------------------------------------------ Shared SMD & Track Helpers
  const pointDistToPad = (K, pt, pad, tol) => {
    const px = pt[0], py = pt[1], box = pad.box;
    if (Number.isFinite(tol) && (px + tol < box[0] || px - tol > box[2] || py + tol < box[1] || py - tol > box[3])) return Infinity;
    const core = !pad.pieces && !pad.regions && !pad.bore && pad.core;
    if (core) {
      const len = core.length, r = pad.radius || 0, r2 = r * r;
      if (len === 1) {
        const dx = px - core[0][0], dy = py - core[0][1], d2 = dx * dx + dy * dy;
        return d2 <= r2 ? 0 : Math.sqrt(d2) - r;
      }
      const seg2 = G.WaffleGeometry.pointSegmentDistanceSquared;
      if (len === 2) {
        const d2 = seg2(px, py, core[0][0], core[0][1], core[1][0], core[1][1]);
        return d2 <= r2 ? 0 : Math.sqrt(d2) - r;
      }
      if (len >= 3) {
        if (K.containsConvex(pt, core)) return 0;
        let best2 = Infinity;
        for (let i = 0, j = len - 1; i < len; j = i++) {
          const a = core[j], b = core[i], d2 = seg2(px, py, a[0], a[1], b[0], b[1]);
          if (d2 <= r2) return 0;
          if (d2 < best2) best2 = d2;
        }
        return Math.sqrt(best2) - r;
      }
    }
    return K.pieceGap(K.feature({}, [pt], 0), pad, Number.isFinite(tol) ? tol : Infinity).d;
  };

  const segDistToPad = (K, a, b, width, pad, tol) => {
    const f = K.feature({}, [a, b], (width || 0) / 2);
    return boxGapExceeds(f.box, pad.box, tol) ? Infinity : K.pieceGap(f, pad, tol).d;
  };

  function closestPointOnSeg(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    const t = Math.max(0, Math.min(1, l2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0));
    return [a[0] + t * dx, a[1] + t * dy];
  }
  const ptSegDist = (p, a, b) => dist2d(p, closestPointOnSeg(p, a, b));

  function buildTrackSegments(tracks, copperIndexFn) {
    const map = new Map();
    for (const t of tracks || []) {
      const pts = t.points, layerIdx = t.span ? t.span[0] : copperIndexFn(t.layer || "Top");
      if (!t.net || !Array.isArray(pts) || pts.length < 2 || layerIdx == null) continue;
      const key = t.net + "\u0001" + layerIdx, r = (t.width || 0) / 2;
      let list = map.get(key);
      if (!list) map.set(key, list = []);
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        list.push({idx: list.length, track: t, a, b, width: t.width || 0, box: [Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r]});
      }
    }
    return map;
  }

  function runDijkstra(nodes, distArr, viaAt) {
    const n = nodes.length, visited = new Uint8Array(n);
    const hNode = [], hDist = [];
    const less = (a, b) => hDist[a] < hDist[b] || (hDist[a] === hDist[b] && hNode[a] < hNode[b]);
    const push = (node, d) => {
      let i = hNode.length;
      hNode.push(node); hDist.push(d);
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!less(i, p)) break;
        const tn = hNode[p], td = hDist[p];
        hNode[p] = hNode[i]; hDist[p] = hDist[i];
        hNode[i] = tn; hDist[i] = td;
        i = p;
      }
    };
    const pop = () => {
      const top = hNode[0], last = hNode.length - 1;
      if (last === 0) { hNode.pop(); hDist.pop(); return top; }
      hNode[0] = hNode.pop(); hDist[0] = hDist.pop();
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < last && less(l, m)) m = l;
        if (r < last && less(r, m)) m = r;
        if (m === i) break;
        const tn = hNode[m], td = hDist[m];
        hNode[m] = hNode[i]; hDist[m] = hDist[i];
        hNode[i] = tn; hDist[i] = td;
        i = m;
      }
      return top;
    };
    for (let i = 0; i < n; i++) if (distArr[i] < Infinity) push(i, distArr[i]);
    while (hNode.length) {
      const u = pop();
      if (visited[u]) continue;
      visited[u] = 1;
      const bestD = distArr[u], adj = nodes[u].adj;
      for (let k = 0; k < adj.length; k++) {
        const [v, w] = adj[k], nd = bestD + w;
        if (nd < distArr[v]) { distArr[v] = nd; viaAt[v] = viaAt[u]; push(v, nd); }
      }
    }
  }

  function makeViaLookup(list) {
    const scanNearest = (arr, pt) => {
      let bestVia = list[0].item, bestD = Infinity;
      for (let i = 0; i < arr.length; i++) {
        const cd = dist2d(pt, arr[i].at);
        if (cd < bestD) { bestD = cd; bestVia = arr[i].item; }
      }
      return {via: bestVia, dist: bestD};
    };
    if (list.length <= 16) return {list, near: () => list, nearest: pt => scanNearest(list, pt)};
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < list.length; i++) {
      const b = list[i].box;
      if (b[0] < x0) x0 = b[0]; if (b[1] < y0) y0 = b[1];
      if (b[2] > x1) x1 = b[2]; if (b[3] > y1) y1 = b[3];
    }
    const spatial = G.WaffleSpatial.create(list, v => v.box, 4);
    const span = Math.max(1, x1 - x0, y1 - y0);
    return {
      list,
      near: box => spatial.query(box),
      nearest(pt, hint = 2) {
        const maxR = Math.max(span, Math.abs(pt[0] - x0), Math.abs(pt[0] - x1), Math.abs(pt[1] - y0), Math.abs(pt[1] - y1)) + 1;
        if (!Number.isFinite(maxR)) return scanNearest(list, pt);
        let rad = Math.max(1, Number.isFinite(hint) ? hint : 1);
        for (;;) {
          const hits = spatial.query(pointBox(pt, rad));
          if (hits.length) {
            const first = scanNearest(hits, pt);
            return first.dist <= rad ? first : scanNearest(spatial.query(pointBox(pt, first.dist + 1e-9)), pt);
          }
          if (!(rad < maxR)) break;
          rad = Math.min(maxR, rad * 4);
        }
        return scanNearest(list, pt);
      }
    };
  }

  function exitDistFromPadEdge(K, insidePt, outsidePt, pad) {
    const eps = EPS(), total = dist2d(insidePt, outsidePt);
    if (total <= eps || pointDistToPad(K, outsidePt, pad, eps * 2) <= eps * 2) return 0;
    let lo = 0, hi = 1;
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) * 0.5;
      if (pointDistToPad(K, [insidePt[0] + (outsidePt[0] - insidePt[0]) * mid, insidePt[1] + (outsidePt[1] - insidePt[1]) * mid], pad, eps * 2) <= eps * 2) lo = mid;
      else hi = mid;
    }
    return total * (1 - hi);
  }

  // ------------------------------------------------------------------ 2. SMT To Corner
  function checkSmtToCorner(ctx, shared) {
    const K = kit(), R = ctx.R, eps = EPS();
    if (!K || !(R.byType.smtToCorner || []).length) return 0;
    const smds = shared.smds(), flagged = new Set();
    const inPad = (pt, pad) => pointDistToPad(K, pt, pad, eps * 2) <= eps * 2;
    const onPadEdge = (pt, pad) => [[eps * 6, 0], [-eps * 6, 0], [0, eps * 6], [0, -eps * 6]].some(([dx, dy]) => !inPad([pt[0] + dx, pt[1] + dy], pad));
    let count = 0;

    function traceExit(pad, r, nlKey, s, inPt, outPt) {
      const segIdx = s.idx;
      let currDir = [outPt[0] - inPt[0], outPt[1] - inPt[1]];
      if (Math.hypot(currDir[0], currDir[1]) <= eps) return;
      count++;
      const qTol = Math.max(eps * 4, s.width * 0.05) + eps;

      let edgeBend = false;
      if (onPadEdge(inPt, pad)) {
        const cands = shared.segsNear(nlKey, pointBox(inPt, qTol));
        for (let k = 0; k < cands.length; k++) {
          const o = cands[k];
          if (o.idx === segIdx) continue;
          const tol = Math.max(eps * 4, (s.width + o.width) * 0.05);
          const atA = dist2d(o.a, inPt) <= tol, atB = dist2d(o.b, inPt) <= tol;
          if (!atA && !atB) continue;
          const other = atA ? o.b : o.a, inDir = [inPt[0] - other[0], inPt[1] - other[1]];
          if (Math.hypot(inDir[0], inDir[1]) > eps && G.WaffleLandContours.angleAt([0, 0], inDir, currDir) > 5) { edgeBend = true; break; }
        }
      }

      let hasBend = edgeBend, straightEnd = edgeBend ? inPt : outPt;
      let exitDist = edgeBend ? 0 : exitDistFromPadEdge(K, inPt, outPt, pad);
      if (!edgeBend) {
        let currPt = outPt;
        const visited = new Set([segIdx]);
        for (let guard = 0; guard < 16; guard++) {
          let collinear = null;
          const cands = shared.segsNear(nlKey, pointBox(currPt, qTol));
          for (let k = 0; k < cands.length; k++) {
            const o = cands[k], j = o.idx;
            if (visited.has(j)) continue;
            const tol = Math.max(eps * 4, (s.width + o.width) * 0.05);
            const atA = dist2d(o.a, currPt) <= tol, atB = dist2d(o.b, currPt) <= tol;
            if (!atA && !atB) continue;
            const far = atA ? o.b : o.a, oDir = [far[0] - currPt[0], far[1] - currPt[1]], oLen = Math.hypot(oDir[0], oDir[1]);
            if (oLen <= eps) { visited.add(j); continue; }
            if (G.WaffleLandContours.angleAt([0, 0], currDir, oDir) > 5) { hasBend = true; break; }
            if (!collinear) collinear = {j, far, oDir, oLen};
          }
          if (hasBend || !collinear) break;
          visited.add(collinear.j); exitDist += collinear.oLen; straightEnd = currPt = collinear.far; currDir = collinear.oDir;
        }
      }
      if (!hasBend) return;
      const fKey = pad.obj + ":" + s.track.id;
      if (flagged.has(fKey)) return;
      const low = r.min != null && exitDist + eps < R.least(r.min), high = !low && r.max != null && exitDist - eps > R.most(r.max);
      if (low || high) {
        flagged.add(fKey);
        ctx.flag(r, {...Waffle.about(s.track, pad), title: pad.label + " → corner on " + s.track.label, what: "SMD to corner", actual: exitDist, required: low ? r.min : r.max, limit: low ? "min" : "max", at: straightEnd, otherAt: pad.at});
      }
    }

    for (const pad of smds) {
      const r = pad.net && R.first("smtToCorner", pad);
      if (!r) continue;
      const nlKey = pad.net + "\u0001" + pad.span[0], nearSegs = shared.segsNear(nlKey, growBox(pad.box, eps * 5));
      for (let k = 0; k < nearSegs.length; k++) {
        const s = nearSegs[k];
        if (boxGapExceeds(s.box, pad.box, eps * 4)) continue;
        const aIn = inPad(s.a, pad), bIn = inPad(s.b, pad);
        if (aIn && bIn) continue;
        if (aIn !== bIn) traceExit(pad, r, nlKey, s, aIn ? s.a : s.b, aIn ? s.b : s.a);
        else if (segDistToPad(K, s.a, s.b, 0, pad, eps * 2) <= eps * 2) {
          const mid = closestPointOnSeg(pad.at, s.a, s.b);
          if (inPad(mid, pad)) { traceExit(pad, r, nlKey, s, mid, s.a); traceExit(pad, r, nlKey, s, mid, s.b); }
        }
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 3. SMT To Plane
  function checkSmtToPlane(doc, ctx, shared) {
    const K = kit(), R = ctx.R, eps = EPS(), VS = G.WaffleViaStack;
    if (!K || !(R.byType.smtToPlane || []).length) return 0;
    const smds = shared.smds();
    if (!smds.length) return 0;

    const fullDoc = ctx.scopeDoc || doc, viasByNet = new Map(), regions = WaffleLayers.regionsOf(fullDoc);
    for (const item of fullDoc.items || []) {
      const sp = item.kind === "via" && item.net ? K.layerSpan(item, null) : null;
      if (!sp) continue;
      let list = viasByNet.get(item.net);
      if (!list) viasByNet.set(item.net, list = []);
      list.push({item, at: [item.x, item.y], span: sp, here: WaffleLayers.holeLayers(item, null, fullDoc, regions)});
    }
    const fullSegsByNL = fullDoc === doc ? shared.segsByNL() : buildTrackSegments((fullDoc.items || []).filter(i => i.kind === "track"), K.copperIndex);
    const graphCache = new Map();

    // One cached multi-source binary-heap Dijkstra + spatial node/edge lookup per (net, layer).
    function routedGraph(net, layerIdx, viaInfo) {
      const key = net + "\u0001" + layerIdx;
      if (graphCache.has(key)) return graphCache.get(key);
      const segs = fullSegsByNL.get(key) || [];
      if (!segs.length) { graphCache.set(key, null); return null; }
      const nodes = [], nodeIdx = new Map(), edges = [];
      const getNode = p => {
        const k = Math.round(p[0] * 1000) + "," + Math.round(p[1] * 1000);
        let idx = nodeIdx.get(k);
        if (idx === undefined) { idx = nodes.length; nodeIdx.set(k, idx); nodes.push({p, adj: []}); }
        return idx;
      };
      for (const s of segs) {
        const u = getNode(s.a), v = getNode(s.b), len = dist2d(s.a, s.b);
        nodes[u].adj.push([v, len]); nodes[v].adj.push([u, len]); edges.push({u, v, s});
      }
      const distArr = new Float64Array(nodes.length).fill(Infinity), viaAt = new Array(nodes.length).fill(null);
      for (let i = 0; i < nodes.length; i++) {
        const p = nodes[i].p, nearVias = viaInfo.near(pointBox(p, eps * 5));
        for (let k = 0; k < nearVias.length; k++) {
          const {item: via, at, dia} = nearVias[k];
          if (dist2d(p, at) <= dia / 2 + eps * 4) { distArr[i] = 0; viaAt[i] = via; break; }
        }
      }
      for (const {u, v, s} of edges) {
        const nearVias = viaInfo.near(growBox(s.box, eps * 5));
        for (let k = 0; k < nearVias.length; k++) {
          const {item: via, at, dia} = nearVias[k];
          if (ptSegDist(at, s.a, s.b) <= dia / 2 + s.width / 2 + eps * 4) {
            for (const n of [u, v]) { const d = dist2d(nodes[n].p, at); if (d < distArr[n]) { distArr[n] = d; viaAt[n] = via; } }
          }
        }
      }
      runDijkstra(nodes, distArr, viaAt);
      const rNodes = [], rEdges = [];
      for (let i = 0; i < nodes.length; i++) if (Number.isFinite(distArr[i])) rNodes.push({i, p: nodes[i].p});
      for (let k = 0; k < edges.length; k++) {
        const e = edges[k];
        if (Number.isFinite(distArr[e.u]) || Number.isFinite(distArr[e.v])) rEdges.push(e);
      }
      const nodeSpatial = rNodes.length > 16 ? G.WaffleSpatial.create(rNodes, n => [n.p[0], n.p[1], n.p[0], n.p[1]], 2) : null;
      const edgeSpatial = rEdges.length > 16 ? G.WaffleSpatial.create(rEdges, e => e.s.box, 2) : null;
      const g = {distArr, viaAt, rNodes, rEdges, nodeSpatial, edgeSpatial};
      graphCache.set(key, g);
      return g;
    }

    // The vias of a net that reach a layer, each with its place and its land there: every pad of the net on it asks.
    const reaching = new Map();
    function viasOn(net, layerIdx, layerName) {
      const key = net + "\u0001" + layerIdx + "\u0001" + layerName;
      if (reaching.has(key)) return reaching.get(key);
      const list = [];
      for (const {item, at, span, here} of viasByNet.get(net) || []) {
        if (span[0] > layerIdx || layerIdx > span[1] || here?.includes(layerName) === false) continue;
        const dia = VS?.padOn?.(item, layerName)?.diameter ?? item.diameter ?? 0;
        if (dia > 0) list.push({item, at, dia, box: pointBox(at, dia / 2)});
      }
      const info = list.length ? makeViaLookup(list) : null;
      reaching.set(key, info);
      return info;
    }

    let count = 0;
    for (const pad of smds) {
      const r = pad.net && R.first("smtToPlane", pad);
      if (!r || !(r.max >= 0)) continue;
      const layerIdx = pad.span[0], layerName = pad.layer || (layerIdx === 0 ? "Top" : layerIdx === 127 ? "Bottom" : "Inner " + layerIdx);
      const viaInfo = viasOn(pad.net, layerIdx, layerName);
      if (!viaInfo) continue;
      count++;

      const padBox = growBox(pad.box, eps * 5);
      let directHit = false;
      const directCands = viaInfo.near(padBox);
      for (let i = 0; i < directCands.length; i++) {
        const {at, dia} = directCands[i];
        if (Math.max(0, pointDistToPad(K, at, pad, r.max + dia) - dia / 2) <= eps) { directHit = true; break; }
      }
      if (directHit) continue;

      let routedDist = Infinity, reachedVia = null;
      const g = routedGraph(pad.net, layerIdx, viaInfo);
      if (g) {
        const nList = g.nodeSpatial ? g.nodeSpatial.query(padBox) : g.rNodes;
        for (let k = 0; k < nList.length; k++) {
          const {i, p} = nList[k];
          if (g.distArr[i] < routedDist && pointDistToPad(K, p, pad, eps * 4) <= eps * 4) { routedDist = g.distArr[i]; reachedVia = g.viaAt[i]; }
        }
        const eList = g.edgeSpatial ? g.edgeSpatial.query(padBox) : g.rEdges;
        for (let k = 0; k < eList.length; k++) {
          const {u, v, s} = eList[k];
          if (boxGapExceeds(s.box, pad.box, eps * 4) || segDistToPad(K, s.a, s.b, 0, pad, eps * 2) > eps * 2) continue;
          const mid = closestPointOnSeg(pad.at, s.a, s.b);
          for (const [n, pt] of [[u, s.a], [v, s.b]]) { const d = g.distArr[n] + dist2d(pt, mid); if (d < routedDist) { routedDist = d; reachedVia = g.viaAt[n]; } }
        }
      }
      let actual = routedDist, targetVia = reachedVia;
      if (!Number.isFinite(actual)) {
        const nearest = viaInfo.nearest(pad.at, Math.max(1, r.max));
        actual = nearest.dist; targetVia = nearest.via;
      }
      if (actual - eps > R.most(r.max)) {
        ctx.flag(r, {...Waffle.about(pad, targetVia), net: pad.net, title: pad.label + " → plane via", what: "SMD to plane", actual, required: r.max, limit: "max", at: pad.at, otherAt: [targetVia.x, targetVia.y]});
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 4. SMT Neck-Down
  function padEntryWidth(pad, seg) {
    const w = pad.item.w || 0, h = pad.item.h || 0, dx = seg.b[0] - seg.a[0], dy = seg.b[1] - seg.a[1];
    if (Math.abs(w - h) <= EPS()) return w;
    if (Math.hypot(dx, dy) <= EPS()) return Math.min(w, h);
    const rad = ((G.WaffleResolvedLand?.place?.(pad.item, pad.parent)?.angle ?? ((pad.item.angle || 0) + (pad.parent?.angle || 0))) * Math.PI) / 180;
    const c = Math.cos(rad), s = Math.sin(rad);
    return Math.abs(dx * c + dy * s) >= Math.abs(-dx * s + dy * c) ? h : w;
  }

  function checkSmtNeckDown(ctx, shared) {
    const K = kit(), R = ctx.R, eps = EPS();
    if (!K || !(R.byType.smtNeckDown || []).length) return 0;
    const seen = new Set();
    let count = 0;
    for (const pad of shared.smds()) {
      const r = pad.net && R.first("smtNeckDown", pad);
      if (!r) continue;
      const nearSegs = shared.segsNear(pad.net + "\u0001" + pad.span[0], growBox(pad.box, eps * 5));
      for (let k = 0; k < nearSegs.length; k++) {
        const s = nearSegs[k];
        if (!(s.width > eps) || boxGapExceeds(s.box, pad.box, eps * 4)) continue;
        if (pointDistToPad(K, s.a, pad, eps * 2) <= eps * 2 && pointDistToPad(K, s.b, pad, eps * 2) <= eps * 2) continue;
        if (segDistToPad(K, s.a, s.b, 0, pad, eps * 2) > eps * 2) continue;
        const key = pad.obj + ":" + s.track.id;
        if (seen.has(key)) continue;
        seen.add(key);
        const padW = padEntryWidth(pad, s);
        if (!(padW > eps)) continue;
        count++;
        const pct = (s.width / padW) * 100, low = r.minPercent != null && pct + 1e-4 < r.minPercent, high = !low && r.maxPercent != null && pct - 1e-4 > r.maxPercent;
        if (low || high) {
          const req = low ? r.minPercent : r.maxPercent;
          ctx.flag(r, {...Waffle.about(s.track, pad), title: s.track.label + " entering " + pad.label, what: "SMD neck-down", actual: Math.round(pct * 100) / 100, required: req, limit: low ? "min" : "max", unit: "%", at: pad.at,
            detail: ["Track width ", s.width, " is " + pct.toFixed(1) + "% of pad width ", padW, " (" + (low ? "min " : "max ") + req + "%)."]});
        }
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 5. Via Count
  function checkViaCount(doc, ctx) {
    const R = ctx.R;
    if (!(R.byType.viaCount || []).length) return 0;
    const byNet = new Map();
    for (const item of (ctx.scopeDoc || doc).items || []) {
      if (item.kind !== "via" || !item.net) continue;
      let list = byNet.get(item.net);
      if (!list) byNet.set(item.net, list = []);
      list.push(item);
    }
    let count = 0;
    for (const [net, vias] of byNet) {
      count++;
      const r = R.first("viaCount", {kind: "net", name: net, net, span: [0, 127]});
      if (r && vias.length > r.max) {
        ctx.flag(r, {id: vias[0].id, net, title: "Net " + net + " (" + vias.length + (vias.length === 1 ? " via" : " vias"), what: "Via count", actual: vias.length, required: r.max, limit: "max", at: [vias[0].x, vias[0].y],
          detail: "Net " + net + " has " + vias.length + (vias.length === 1 ? " via" : " vias") + ", exceeding the maximum of " + r.max + "."});
      }
    }
    return count;
  }

  function assemblySpacingPairs(list, clearanceOf, leastFn, onHit) {
    if (list.length < 2) return;
    const eps = EPS();
    let reach = 0;
    for (let i = 0; i < list.length; i++) {
      const c = clearanceOf(list[i]);
      if (Number.isFinite(c) && c > reach) reach = c;
    }
    if (!(reach > eps)) return;
    const K = kit(), hits = [];
    const checkPair = (a, b, i, j) => {
      const ca = clearanceOf(a), cb = clearanceOf(b);
      const req = Math.max(Number.isFinite(ca) ? ca : 0, Number.isFinite(cb) ? cb : 0), d = dist2d(a.c.at, b.c.at);
      if (req > eps && d + eps < leastFn(req)) hits.push([i, j, a, b, req, d]);
    };
    if (K?.pairs && list.length > 16) {
      const pts = list.map(entry => ({...entry, box: [entry.c.at[0], entry.c.at[1], entry.c.at[0], entry.c.at[1]]}));
      K.pairs(pts, reach, checkPair);
      hits.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    } else {
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) checkPair(list[i], list[j], i, j);
    }
    for (let k = 0; k < hits.length; k++) onHit(hits[k][2], hits[k][3], hits[k][4], hits[k][5]);
  }

  // ------------------------------------------------------------------ 6. Assembly Testpoint Style & 7. Usage
  function checkAssemblyTestpoint(ctx, shared) {
    const R = ctx.R, eps = EPS();
    if (!(R.byType.assemblyTestpoint || []).length) return 0;
    const bySide = {Top: [], Bottom: []};
    let count = 0;
    for (const c of shared.testpoints().probes) {
      if (!c.assy) continue;
      for (const side of ["Top", "Bottom"]) {
        if (c.assy !== side && c.assy !== "Both") continue;
        count++;
        const r = R.first("assemblyTestpoint", tpSubject(c, side));
        if (!r) continue;
        bySide[side].push({c, r});
        const loc = {...Waffle.about(tpSubject(c, side)), title: c.label + " · " + side + " assembly testpoint", at: c.at};
        if (!c.sides.includes(side)) ctx.flag(r, {...loc, detail: "Object has no copper land on " + side + " side"});
        if (side === "Top" ? c.tentTop : c.tentBottom) ctx.flag(r, {...loc, detail: "Assembly testpoint is tented or covered on " + side + " side"});
        if (!r[side === "Top" ? "allowTop" : "allowBottom"]) ctx.flag(r, {...loc, detail: "Assembly testpoint side " + side + " is disallowed"});
        for (const [what, actual, min, max] of [["Land diameter", landSizeOnSide(c, side), r.minSize, r.maxSize], ["Drill", c.drill, r.minHole, r.maxHole]]) {
          if (!Number.isFinite(actual)) continue;
          if (min != null && actual + eps < R.least(min)) ctx.flag(r, {...loc, what, actual, required: min, limit: "min"});
          else if (max != null && actual - eps > R.most(max)) ctx.flag(r, {...loc, what, actual, required: max, limit: "max"});
        }
        if (isOffGrid(c.at, r.grid)) ctx.flag(r, {...loc, what: "Testpoint grid", detail: ["Assembly testpoint is off the ", r.grid, " probe grid"]});
      }
    }
    for (const side of ["Top", "Bottom"]) {
      assemblySpacingPairs(bySide[side], x => x.r.clearance || 0, req => R.least(req), (a, b, req, d) => {
        ctx.flag((a.r.clearance || 0) >= (b.r.clearance || 0) ? a.r : b.r, {
          ...Waffle.about(tpSubject(a.c, side), tpSubject(b.c, side)), title: a.c.label + " ↔ " + b.c.label + " (" + side + " probe spacing)",
          what: "Assembly testpoint spacing", actual: d, required: req, limit: "min", at: a.c.at, otherAt: b.c.at
        });
      });
    }
    return count;
  }

  function checkTestpointUsage(ctx, shared, type, prop, label) {
    const R = ctx.R;
    if (!(R.byType[type] || []).length) return 0;
    let count = 0;
    for (const [net, info] of shared.testpoints().byNet) {
      const r = R.first(type, {kind: "net", name: net, net, span: [0, 127]});
      if (!r?.required) continue;
      count++;
      let top = 0, bottom = 0, validTotal = 0;
      for (const c of info[prop]) {
        const tag = c[prop], onTop = (tag === "Top" || tag === "Both") && c.sides.includes("Top"), onBot = (tag === "Bottom" || tag === "Both") && c.sides.includes("Bottom");
        if (onTop) top++; if (onBot) bottom++;
        if ((onTop && r.allowTop !== false) || (onBot && r.allowBottom !== false)) validTotal++;
      }
      const need = r.minCount ?? 1;
      if (validTotal < need) {
        ctx.flag(r, {id: info.firstId, net, title: "Net " + net + " missing " + label + " testpoint", what: label + " testpoint usage", actual: validTotal, required: need, limit: "min", at: info.firstAt,
          detail: "Net " + net + " has " + validTotal + " valid " + label + " testpoint" + (validTotal === 1 ? "" : "s") + ", requires at least " + need + "."});
      } else if (r.singleSided && top > 0 && bottom > 0) {
        ctx.flag(r, {id: info.firstId, net, title: "Net " + net + " has " + label + " testpoints on both sides", what: label + " testpoint usage", at: info.firstAt,
          detail: "Single-sided testpoint rule requires all testpoints on one side."});
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 8. Acute Angle & 9. Vias Under SMD
  function checkAcuteAngle(ctx) {
    const K = kit(), R = ctx.R, LC = G.WaffleLandContours;
    const rules = R.byType.acuteAngle || [];
    if (!rules.length || !LC?.acuteAngles) return 0;
    const tracks = ctx.geo?.tracks || [];
    if (!tracks.length) return 0;
    const singleRule = rules.length === 1 && K?.allScope?.(rules[0].scope) ? rules[0] : null;
    if (singleRule && !(singleRule.minAngle > 1)) return tracks.length;
    let cache, ruleOf, pickRule;
    if (!singleRule) {
      cache = new Map();
      ruleOf = tr => {
        let r = cache.get(tr);
        if (r === undefined) {
          let got = R.first("acuteAngle", tr) || null;
          if (tr.kind === "arc" && tr.item?.kind === "track") {
            const asTrack = R.first("acuteAngle", {...tr, kind: "track"});
            if (asTrack && (!got || asTrack.priority < got.priority)) got = asTrack;
          }
          cache.set(tr, r = got);
        }
        return r;
      };
      pickRule = (a, b) => {
        const ra = ruleOf(a), rb = b ? ruleOf(b) : null;
        if (!ra || !rb) return ra || rb;
        if (rb.priority !== ra.priority) return rb.priority < ra.priority ? rb : ra;
        return rb.minAngle > ra.minAngle ? rb : ra;
      };
    }
    const hits = LC.acuteAngles(tracks, singleRule ? {limit: singleRule.minAngle} : {limitOf: (a, b) => pickRule(a, b)?.minAngle || 0});
    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      const r = singleRule || (h.kind === "corner" ? ruleOf(h.track) : pickRule(h.tracks[0], h.tracks[1]));
      if (!r) continue;
      let actual = Math.round(h.angle * 100) / 100;
      if (actual >= r.minAngle) actual = Math.floor(h.angle * 100) / 100;
      if (actual >= r.minAngle) actual = Math.round((r.minAngle - 0.01) * 100) / 100;
      const single = h.kind === "corner" || h.tracks[0].id === h.tracks[1].id;
      const tr = single ? (h.track || h.tracks[0]) : h.tracks[0].id <= h.tracks[1].id ? h.tracks[0] : h.tracks[1];
      const tb = single ? null : (tr === h.tracks[0] ? h.tracks[1] : h.tracks[0]);
      const payload = {
        id: tr.id,
        title: single ? (tr.label || ("Track (" + h.layer + ")" + (h.net ? " " + h.net : ""))) : (tr.label || "Track") + " ↔ " + (tb.label || "Track"),
        what: "Acute angle", actual, required: r.minAngle, limit: "min", unit: "°", at: h.at
      };
      if (tb) { payload.otherId = tb.id; payload.otherAt = h.at; }
      ctx.flag(r, payload);
    }
    return tracks.length;
  }

  function checkViasUnderSmd(ctx, shared) {
    const K = kit(), R = ctx.R, LC = G.WaffleLandContours;
    const rulesList = R.byType.viasUnderSmd || [];
    if (!K || !rulesList.length || rulesList.every(r => r.allowed) || !LC?.viasUnderSmd) return 0;
    const vias = ctx.geo?.vias || [], smds = shared.smds();
    if (!vias.length || !smds.length) return 0;
    const skipFilled = rulesList.every(r => r.allowed || r.allowFilled !== false);
    const activeVias = [];
    let vx0 = Infinity, vy0 = Infinity, vx1 = -Infinity, vy1 = -Infinity;
    for (let i = 0; i < vias.length; i++) {
      const v = vias[i], item = v.item;
      if (!item || item.kind !== "via" || !Number.isFinite(item.x) || !Number.isFinite(item.y)) continue;
      if (skipFilled && LC.isFilledVia(item)) continue;
      activeVias.push(v);
      const at = v.at, x = at ? at[0] : item.x, y = at ? at[1] : item.y;
      if (x < vx0) vx0 = x; if (x > vx1) vx1 = x;
      if (y < vy0) vy0 = y; if (y > vy1) vy1 = y;
    }
    if (!activeVias.length) return vias.length;

    const scanPads = (arr, vx, vy, s0, s1, fn, seen) => {
      for (let i = 0; i < arr.length; i++) {
        const p = arr[i], b = p.box;
        if (vx + 1e-9 < b[0] || vx - 1e-9 > b[2] || vy + 1e-9 < b[1] || vy - 1e-9 > b[3]) continue;
        const ps = p.span[0];
        if (ps < s0 || ps > s1) continue;
        if (seen) { if (seen.has(p)) continue; seen.add(p); }
        fn(p);
      }
    };
    let queryPads;
    if (activeVias.length <= 8 || activeVias.length * smds.length <= 512) {
      queryPads = (v, fn) => {
        const at = v.at, vx = at ? at[0] : v.item.x, vy = at ? at[1] : v.item.y;
        const sp = v.span, s0 = sp ? sp[0] : 0, s1 = sp ? sp[1] : 127;
        scanPads(smds, vx, vy, s0, s1, fn, null);
      };
    } else {
      const grid = new Map(), bigPads = [];
      const gx0 = vx0 - 1e-9, gy0 = vy0 - 1e-9, gx1 = vx1 + 1e-9, gy1 = vy1 + 1e-9;
      for (let i = 0; i < smds.length; i++) {
        const pad = smds[i], b = pad.box;
        if (b[2] < gx0 || b[0] > gx1 || b[3] < gy0 || b[1] > gy1) continue;
        const x0 = Math.floor(b[0] * 0.5), x1 = Math.floor(b[2] * 0.5);
        const y0 = Math.floor(b[1] * 0.5), y1 = Math.floor(b[3] * 0.5);
        if (x0 < -1048576 || x1 >= 1048576 || y0 < -1048576 || y1 >= 1048576 || (x1 - x0 + 1) * (y1 - y0 + 1) > 64) {
          bigPads.push(pad);
          continue;
        }
        for (let x = x0; x <= x1; x++) {
          const row = (x + 1048576) * 2097152 + 1048576;
          for (let y = y0; y <= y1; y++) {
            const k = row + y;
            let bucket = grid.get(k);
            if (!bucket) grid.set(k, [pad]);
            else bucket.push(pad);
          }
        }
      }
      queryPads = (v, fn) => {
        const at = v.at, vx = at ? at[0] : v.item.x, vy = at ? at[1] : v.item.y;
        const sp = v.span, s0 = sp ? sp[0] : 0, s1 = sp ? sp[1] : 127;
        scanPads(bigPads, vx, vy, s0, s1, fn, null);
        const x0 = Math.floor((vx - 1e-9) * 0.5), x1 = Math.floor((vx + 1e-9) * 0.5);
        const y0 = Math.floor((vy - 1e-9) * 0.5), y1 = Math.floor((vy + 1e-9) * 0.5);
        if (x1 < -1048576 || x0 >= 1048576 || y1 < -1048576 || y0 >= 1048576) return;
        const cx0 = x0 < -1048576 ? -1048576 : x0, cx1 = x1 > 1048575 ? 1048575 : x1;
        const cy0 = y0 < -1048576 ? -1048576 : y0, cy1 = y1 > 1048575 ? 1048575 : y1;
        const seen = cx0 !== cx1 || cy0 !== cy1 ? new Set() : null;
        for (let x = cx0; x <= cx1; x++) {
          const row = (x + 1048576) * 2097152 + 1048576;
          for (let y = cy0; y <= cy1; y++) {
            const bucket = grid.get(row + y);
            if (bucket) scanPads(bucket, vx, vy, s0, s1, fn, seen);
          }
        }
      };
    }

    const singleRule = rulesList.length === 1 && K.allScope?.(rulesList[0].scope) ? rulesList[0] : null;
    LC.viasUnderSmd(activeVias, queryPads, {contains: (pad, at) => pointDistToPad(K, at, pad, 1e-9) <= 1e-9}, ({via: viaSubj, pad, filled}) => {
      const v = viaSubj.item;
      let r = singleRule;
      if (!r) {
        const layer = pad.layer || (pad.span[0] === 0 ? "Top" : pad.span[0] === 127 ? "Bottom" : "Inner " + pad.span[0]);
        const padSubj = pad.layer === layer ? pad : {...pad, layer};
        const rv = R.first("viasUnderSmd", viaSubj), rp = R.first("viasUnderSmd", padSubj);
        r = rv && rp ? (rp.priority < rv.priority ? rp : rv) : (rp || rv);
      }
      if (!r || r.allowed || (filled && r.allowFilled)) return;
      const ipc = v.ipc4761 && v.ipc4761 !== "none" ? v.ipc4761 : "none";
      const padShort = pad.part ? (pad.part.ref || pad.id) + "-" + (pad.pin ?? "?") : "Pad " + (pad.pin || pad.id);
      const padName = pad.part ? "Pad " + padShort : padShort;
      ctx.flag(r, {
        id: v.id, otherId: pad.id,
        subject: {pad: String(pad.pin ?? "")},
        title: "Via" + (v.net ? " " + v.net : "") + " ↔ " + padName,
        what: "Via under SMD",
        detail: filled
          ? "Filled via under SMD pad " + padShort + " is disallowed by rule " + r.name + "."
          : "Unfilled via (IPC-4761 " + ipc + ") under SMD pad " + padShort + (r.allowFilled ? "; fill/cap (IPC-4761 V–VII) or move via outside pad." : " is disallowed."),
        at: viaSubj.at || [v.x, v.y], otherAt: pad.at
      });
    });
    return vias.length;
  }

  function drc(doc, defs, ctx) {
    const K = kit();
    let smdCache = null, segCache = null, tpCache = null;
    const segSpatial = new Map();
    const shared = {
      smds: () => smdCache ??= (ctx.geo?.pads || []).filter(p => p.ck === "smd" && !p.maskOnly && p.span[0] === p.span[1]),
      segsByNL: () => segCache ??= buildTrackSegments(ctx.geo?.tracks || [], K.copperIndex),
      segsNear(key, box) {
        const list = (segCache ??= buildTrackSegments(ctx.geo?.tracks || [], K.copperIndex)).get(key);
        if (!list?.length) return EMPTY;
        if (list.length <= 16) return list;
        let idx = segSpatial.get(key);
        if (!idx) segSpatial.set(key, idx = G.WaffleSpatial.create(list, s => s.box, 2));
        return idx.query(box);
      },
      testpoints: () => tpCache ??= collectTestpoints(ctx.scopeDoc || doc, defs)
    };
    let candidates = 0;
    if (ctx.active("solderMaskSliver")) candidates += checkSolderMaskSliver(doc, defs, ctx);
    if (ctx.active("smtToCorner")) candidates += checkSmtToCorner(ctx, shared);
    if (ctx.active("smtToPlane")) candidates += checkSmtToPlane(doc, ctx, shared);
    if (ctx.active("smtNeckDown")) candidates += checkSmtNeckDown(ctx, shared);
    if (ctx.active("viaCount")) candidates += checkViaCount(doc, ctx);
    if (ctx.active("assemblyTestpoint")) candidates += checkAssemblyTestpoint(ctx, shared);
    if (ctx.active("fabricationTestpointUsage")) candidates += checkTestpointUsage(ctx, shared, "fabricationTestpointUsage", "fab", "fabrication");
    if (ctx.active("assemblyTestpointUsage")) candidates += checkTestpointUsage(ctx, shared, "assemblyTestpointUsage", "assy", "assembly");
    if (ctx.active("acuteAngle")) candidates += checkAcuteAngle(ctx);
    if (ctx.active("viasUnderSmd")) candidates += checkViasUnderSmd(ctx, shared);
    return candidates;
  }

  return Object.freeze({affectedTypes, drc, collectTestpoints, tpSubject, sideEligible, landSizeOnSide, assemblySpacingPairs});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleMoreRules;
