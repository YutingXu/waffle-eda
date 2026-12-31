"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleLayers && typeof require === "function") require("../../kernel/model/layers.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
if (!globalThis.WaffleVariants && typeof require === "function") require("../editor-tools/variants.js");
// EMC Geometric Screening Engine (app/packages/emc/emc.js)
// DOM-free headless analyzer performing 8 quantitative geometric EMC checks directly on PCB copper:
//   1. plane_split_crossing  — signal/switching traces crossing reference-plane voids, cutouts, or splits
//   2. switching_loop_area   — high-di/dt switching loop enclosed area (mm²) and estimated inductance (nH)
//   3. return_via_stitching  — distance from layer-transition vias to nearest ground/return stitching via
//   4. decoupling_proximity  — IC supply pin distance to nearest decoupling capacitor & cap GND via
//   5. board_edge_setback    — switching/clock trace clearance from board outline / cutouts (3H / edge setback)
//   6. parallel_crosstalk    — long parallel runs between aggressor switching/clock nets & sensitive victim nets
//   7. isolation_barrier     — primary-to-secondary isolation gap violations (reuses WaffleCreepage when loaded)
//   8. stubs_and_islands     — antenna/dangling trace stubs & unreferenced floating copper islands
//
// Findings include exact coordinates (x, y), layer, itemIds, measured vs limit, severity, and recommendation.
globalThis.WaffleEMC = (() => {
  const DEFAULTS = Object.freeze({
    minSplitCrossingMm: 0.5,
    maxLoopAreaMm2: 25.0,
    maxLoopInductanceNH: 15.0,
    maxStitchViaDistMm: 3.0,
    maxDecapDistMm: 5.0,
    maxCapViaDistMm: 2.5,
    edgeSetbackMm: 1.5,
    minParallelLenMm: 5.0,
    maxCouplingGapMm: 1.0,
    minIsolationMm: 4.0,
    minIsoDomainMm: 2.5,
    maxStubLenMm: 2.0,
    minIslandAreaMm2: 4.0
  });
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const r2 = v => fin(v) ? Math.round(v * 100) / 100 + 0 : v;
  const r3 = v => fin(v) ? Math.round(v * 1000) / 1000 + 0 : v;
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  const GROUND_RE = /^(?:[adpsc]?gnd\w*|vss\w*|0v|earth\w*|chassis\w*|ret\w*)$/i;
  const SUPPLY_RE = /^(?:vdd\w*|vcc\w*|vee\w*|vbat\w*|vbus\w*|vin\w*|vsys|vout\w*|avdd\w*|dvdd\w*|pvin\w*|\+?\d+v\d*\w*|\d+v\d+|p\d+v\d*\w*)$/i;
  const SWITCH_RE = /^(?:sw\w*|phase\w*|ph\d*|lx\w*|bst\w*|boot\w*|gate\w*|drv\w*|pwm\w*|hs_?\w*|ls_?\w*|clk\w*|clock\w*|sck|sclk|mclk|pvin\w*)$/i;
  const VICTIM_RE = /^(?:fb\w*|vsense\w*|sense\w*|comp\w*|ain\w*|adc\w*|vref\w*|ref\w*|analog\w*|sda|scl|i2c\w*|uart\w*|rx\w*|tx\w*|mic\w*|aud\w*|diff\w*)$/i;
  const PRIMARY_RE = /^(?:ac_?l\w*|ac_?n\w*|line\w*|neutral\w*|mains\w*|hv_?\w*|pri_?\w*|vin_?pri\w*|gnd_?pri\w*|pgnd_?pri\w*|vbus_?hv\w*)$/i;
  const ISO_SEC_RE = /^(?:sec_?\w*|iso_?\w*|gnd_?iso\w*|gnd_?sec\w*|selv\w*|vout_?iso\w*)$/i;

  const isGround = n => {
    if (!n) return false;
    const NI = globalThis.WaffleNetIntent;
    return NI?.isGround ? NI.isGround(String(n)) : GROUND_RE.test(String(n));
  };
  const isSupply = n => {
    if (!n) return false;
    const NI = globalThis.WaffleNetIntent;
    return NI?.isRail ? NI.isRail(String(n)) : SUPPLY_RE.test(String(n));
  };
  const isSwitching = (n, extra) => !!n && (extra?.has(n) || SWITCH_RE.test(String(n)));
  const isVictim = (n, extra) => !!n && (extra?.has(n) || VICTIM_RE.test(String(n)));

  // ------------------------------------------------------------------ geometry & spatial helpers
  const G = () => globalThis.WaffleGeometry;
  const SP = () => globalThis.WaffleSpatial;
  const pos = (v, fb) => { const n = +v; return fin(n) && n > 0 ? n : fb; };
  const pointSegDist = (p, a, b) => G().pointSegmentDistance(p, a, b);
  const inPoly = (pt, ring) => Array.isArray(ring) && ring.length >= 3 ? G().inRing(pt, ring) : false;
  const segSegDist = (a0, a1, b0, b1) => G().segmentDistance(a0, a1, b0, b1);
  const spatialOf = (list, boxOf, pitch, minLen = 8) => list.length > minLen ? SP().create(list, boxOf, pitch) : list;
  const querySpatial = (entry, box) => !entry ? [] : Array.isArray(entry) ? entry : entry.query(box);
  const ulpPad = (mag, r = 0) => r + Math.max(1e-9, (mag + Math.abs(r)) * 1e-12);
  const expandBox = (b, r) => {
    const p = ulpPad(Math.max(Math.abs(b[0]), Math.abs(b[1]), Math.abs(b[2]), Math.abs(b[3])), r);
    return [b[0] - p, b[1] - p, b[2] + p, b[3] + p];
  };
  function ringBox(pts) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) {
      if (p[0] < x0) x0 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[0] > x1) x1 = p[0];
      if (p[1] > y1) y1 = p[1];
    }
    return [x0, y0, x1, y1];
  }
  function regionBox(poly) {
    const rings = poly.rings?.length ? poly.rings : [poly.points];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const r of rings) for (const p of r) {
      if (p[0] < x0) x0 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[0] > x1) x1 = p[0];
      if (p[1] > y1) y1 = p[1];
    }
    return [x0, y0, x1, y1];
  }
  const segBox = (a, b, pad = 0) => [
    Math.min(a[0], b[0]) - pad, Math.min(a[1], b[1]) - pad,
    Math.max(a[0], b[0]) + pad, Math.max(a[1], b[1]) + pad
  ];
  const ptInBox = (pt, box) => pt[0] >= box[0] && pt[0] <= box[2] && pt[1] >= box[1] && pt[1] <= box[3];
  function pointIndex(items, getX, getY, pitch = 4) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, valid = 0;
    for (const it of items) {
      const x = getX(it), y = getY(it);
      if (!fin(x) || !fin(y)) continue;
      valid++;
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
    return {
      items, getX, getY,
      box: valid ? [x0, y0, x1, y1] : null,
      spatial: valid > 8 ? SP().create(items, it => { const x = getX(it), y = getY(it); return fin(x) && fin(y) ? [x, y, x, y] : null; }, pitch) : null
    };
  }
  function linearNearest(idx, x, y) {
    let best = Infinity, bestItem = null;
    for (const it of idx.items) {
      const d = Math.hypot(x - idx.getX(it), y - idx.getY(it));
      if (d < best) { best = d; bestItem = it; }
    }
    return {d: best, item: bestItem};
  }
  // Exact Euclidean nearest neighbor in a pointIndex; finishes in one O(1) query when a neighbor lies within initRadius.
  function nearestPoint(idx, x, y, initRadius) {
    if (!idx.items.length || !fin(x) || !fin(y) || !idx.box || !idx.box.every(fin)) return {d: Infinity, item: null};
    if (!idx.spatial) return linearNearest(idx, x, y);
    const [gx0, gy0, gx1, gy1] = idx.box;
    const dxBox = x < gx0 ? gx0 - x : x > gx1 ? x - gx1 : 0;
    const dyBox = y < gy0 ? gy0 - y : y > gy1 ? y - gy1 : 0;
    const mag = Math.max(Math.abs(x), Math.abs(y));
    let r = Math.max(initRadius > 0 ? initRadius : 1, Math.hypot(dxBox, dyBox), 1e-6);
    while (fin(r)) {
      const q = ulpPad(mag, r);
      if (!fin(x - q) || !fin(x + q) || !fin(y - q) || !fin(y + q)) return linearNearest(idx, x, y);
      const coversAll = x - q <= gx0 && x + q >= gx1 && y - q <= gy0 && y + q >= gy1;
      const hits = idx.spatial.query([x - q, y - q, x + q, y + q]);
      if (hits.length) {
        let best = Infinity, bestItem = null;
        for (const it of hits) {
          const d = Math.hypot(x - idx.getX(it), y - idx.getY(it));
          if (d < best) { best = d; bestItem = it; }
        }
        if (best <= r || coversAll || !fin(best)) return {d: best, item: bestItem};
        // A corner hit at distance best > r bounds the exact Euclidean disk; one final query at radius best is exact.
        const pad = ulpPad(mag, best);
        if (!fin(x - pad) || !fin(x + pad) || !fin(y - pad) || !fin(y + pad)) return linearNearest(idx, x, y);
        const exactHits = idx.spatial.query([x - pad, y - pad, x + pad, y + pad]);
        best = Infinity; bestItem = null;
        for (const it of exactHits) {
          const d = Math.hypot(x - idx.getX(it), y - idx.getY(it));
          if (d < best) { best = d; bestItem = it; }
        }
        return {d: best, item: bestItem};
      }
      if (coversAll) return {d: Infinity, item: null};
      r *= 2;
    }
    return linearNearest(idx, x, y);
  }
  function inRegion(pt, poly) {
    if (poly.box && !ptInBox(pt, poly.box)) return false;
    if (Array.isArray(poly.rings) && poly.rings.length) {
      let inside = false;
      for (const r of poly.rings) if (inPoly(pt, r)) inside = !inside;
      return inside;
    }
    return inPoly(pt, poly.points);
  }
  function polyArea(pts) {
    if (!Array.isArray(pts) || pts.length < 3) return 0;
    let s = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) s += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
    return Math.abs(s) * 0.5;
  }
  function regionArea(rings) {
    let total = 0;
    for (let k = 0; k < rings.length; k++) {
      let s = 0;
      const pts = rings[k];
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) s += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
      total += k === 0 ? Math.abs(s) * 0.5 : -Math.abs(s) * 0.5;
    }
    return Math.max(0, total);
  }
  function flatToRing(arr) {
    const pts = [];
    for (let i = 0; i + 1 < arr.length; i += 2) pts.push([arr[i], arr[i + 1]]);
    return pts;
  }
  function polyCentroid(pts) {
    let sx = 0, sy = 0;
    for (const p of pts) { sx += p[0]; sy += p[1]; }
    return pts.length ? [sx / pts.length, sy / pts.length] : [0, 0];
  }
  const convexHull = points => G().convexHull(points);
  function polySegDist(ring, a, b) {
    if (inPoly(a, ring) || inPoly(b, ring)) return 0;
    let best = Infinity;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const d = segSegDist(a, b, ring[j], ring[i]);
      if (d < best) best = d;
    }
    return best;
  }
  function regionSegDist(poly, a, b) {
    if (inRegion(a, poly) || inRegion(b, poly)) return 0;
    const rings = poly.rings?.length ? poly.rings : [poly.points];
    let best = Infinity;
    for (const r of rings) best = Math.min(best, polySegDist(r, a, b));
    return best;
  }
  function viaLayerSpan(bd, v) {
    if (v.layerList) return v.layerList;
    const keys = bd.cuLayerKeys || bd.cuLayers.map(l => l.key);
    const a = keys.indexOf(v.fromLayer), b = keys.indexOf(v.toLayer);
    if (a < 0 || b < 0) return keys;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    return keys.slice(lo, hi + 1);
  }

  // ------------------------------------------------------------------ board model preparation
  function isUnplatedPad(p, parent, layer) {
    if (p.holeOnly || p.plated === false || layer === "Mechanical") return true;
    if (globalThis.WaffleResolvedLand?.padPlated) return !WaffleResolvedLand.padPlated(p, parent, layer);
    const d = +p.drill || 0, minDim = Math.min(+(p.w || p.diameter || 0), +(p.h || p.diameter || 0));
    const net = parent?.pinNets?.[String(p.number)] ?? p.net ?? "";
    return d > 0 && d >= minDim - 1e-6 && p.plated !== true && !p.number && !net;
  }
  function collectPouredPolygons(doc, polygons) {
    const C = globalThis.WaffleCopper, P = globalThis.WafflePCBPours;
    const evaluated = C?.evaluated ? C.evaluated(doc) : new Set();
    const stored = C?.regions ? C.regions(doc) : [];
    const pouredIds = new Set();
    let decodedPours = false;
    if (stored.length && P?.contours) {
      decodedPours = true;
      for (const r of stored) {
        try {
          const rings = P.contours(r).map(flatToRing).filter(pts => pts.length >= 3);
          if (!rings.length) continue;
          if (r.polygon != null) pouredIds.add(r.polygon);
          const poly = {id: r.polygon || r.id || null, net: r.net || "", layer: r.layer || "Top",
            points: rings[0], rings, area: regionArea(rings), poured: true};
          poly.box = regionBox(poly);
          polygons.push(poly);
        } catch { /* silent: probe */ }
      }
    }
    return {evaluated, pouredIds, decodedPours};
  }
  // leftOut: the ids of the parts that are not fitted. Their lands and holes are there, but no current runs through them.
  function prepareBoard(doc, defs, project) {
    const S = globalThis.WaffleStackup;
    let rawLayers = null;
    if (S?.get) { try { rawLayers = S.get(doc, defs).layers; } catch { /* silent: probe */ rawLayers = null; } }
    const cuLayers = [];
    let z = 0;
    if (rawLayers?.length) {
      for (const l of rawLayers) {
        const t = +l.thickness || (l.type === "Signal" || l.type === "Plane" ? 0.035 : 0.2);
        if ((l.type === "Signal" || l.type === "Plane") && l.key) cuLayers.push({key: l.key, type: l.type, t, zMid: z + t * 0.5});
        z += t;
      }
    }
    if (!cuLayers.length) cuLayers.push({key: "Top", type: "Signal", t: 0.035, zMid: 0.0175}, {key: "Bottom", type: "Signal", t: 0.035, zMid: 1.5825});

    const outline = Array.isArray(doc.outline) && doc.outline.length >= 3 ? doc.outline : null;
    let boardCutouts = [];
    if (globalThis.WaffleBoardShape?.holes) {
      try { boardCutouts = globalThis.WaffleBoardShape.holes(doc) || []; } catch { boardCutouts = []; } // silent: probe
    }

    const tracks = [], vias = [], polygons = [], cutouts = [], parts = [], pads = [];
    const cuLayerKeys = cuLayers.map(l => l.key);
    const cuLayerIdx = new Map(cuLayerKeys.map((k, idx) => [k, idx]));
    const {evaluated, pouredIds, decodedPours} = collectPouredPolygons(doc, polygons);
    const padLayerOf = (parent, p) => globalThis.WaffleLayers?.padLayer
      ? WaffleLayers.padLayer(parent, p) : (p.layer || (p.drill > 0 ? "Multi" : parent?.layer || "Top"));

    for (const it of doc.items || []) {
      if (it.shelved) continue;
      if (it.kind === "track" && Array.isArray(it.points)) {
        if (it.fill && it.closed !== false && it.points.length >= 3 && !it.keepout && !it.cutout) {
          polygons.push({id: it.id, net: it.net || "", layer: it.layer || "Top", points: it.points, area: polyArea(it.points), box: ringBox(it.points), poured: true});
        } else if (it.points.length >= 2) {
          for (let k = 1; k < it.points.length; k++) {
            const a = it.points[k - 1], b = it.points[k];
            if (!Array.isArray(a) || !Array.isArray(b) || !fin(a[0]) || !fin(a[1]) || !fin(b[0]) || !fin(b[1])) continue;
            const len = dist(a, b);
            if (fin(len) && len > 1e-4) tracks.push({id: it.id, net: it.net || "", layer: it.layer || "Top", width: pos(it.width, 0.25), a, b, len});
          }
        }
      } else if (it.kind === "via" && fin(it.x) && fin(it.y)) {
        const fromLayer = it.fromLayer || cuLayers[0].key, toLayer = it.toLayer || cuLayers[cuLayers.length - 1].key;
        const ia = cuLayerIdx.get(fromLayer), ib = cuLayerIdx.get(toLayer);
        const layerList = ia != null && ib != null ? cuLayerKeys.slice(Math.min(ia, ib), Math.max(ia, ib) + 1) : cuLayerKeys;
        vias.push({id: it.id, net: it.net || "", x: it.x, y: it.y, diameter: pos(it.diameter, 0.6), drill: pos(it.drill, 0.3),
          fromLayer, toLayer, layerList});
      } else if ((it.kind === "polygon" || it.kind === "pour" || it.kind === "region" || (it.kind === "graphic" && it.fill && it.closed !== false)) &&
                 Array.isArray(it.points) && it.points.length >= 3) {
        if (it.cutout) cutouts.push({id: it.id, layer: it.layer || "Multi", points: it.points, box: ringBox(it.points)});
        else if (!it.keepout) {
          if (it.kind === "polygon") {
            if (it.poured === false || it.unpoured === true || it.pourState === "unpoured") continue;
            if (decodedPours && (evaluated.has(it.id) || pouredIds.has(it.id))) continue;
          }
          polygons.push({id: it.id, net: it.net || "", layer: it.layer || "Top", points: it.points, area: polyArea(it.points), box: ringBox(it.points), poured: it.kind !== "polygon" || it.fill === true});
        }
      } else if (it.kind === "pad" && fin(it.x) && fin(it.y)) {
        const layer = padLayerOf(null, it);
        if (isUnplatedPad(it, null, layer)) continue;
        pads.push({partId: it.id, ref: it.ref || it.id || "PAD", pin: String(it.number ?? "1"), net: it.net || "", x: +it.x, y: +it.y, layer,
          w: pos(it.w, pos(it.diameter, 0.8)), h: pos(it.h, pos(it.diameter, 0.8)), drill: pos(it.drill, 0), free: true});
      } else if (it.kind === "part") {
        parts.push(it);
        const fp = globalThis.Waffle?.placedFootprint ? Waffle.placedFootprint(defs, it, doc) : null;
        if (fp?.pads?.length) {
          for (const p of fp.pads) {
            const layer = padLayerOf(it, p);
            if (isUnplatedPad(p, it, layer)) continue;
            const net = it.pinNets?.[String(p.number)] ?? p.net ?? "";
            const at = globalThis.Waffle?.world ? Waffle.world([+p.x || 0, +p.y || 0], it) : [(+it.x || 0) + (+p.x || 0), (+it.y || 0) + (+p.y || 0)];
            if (!fin(at[0]) || !fin(at[1])) continue;
            pads.push({partId: it.id, ref: it.ref || it.id, pin: String(p.number), net, x: at[0], y: at[1], layer,
              w: pos(p.w, pos(p.diameter, 0.8)), h: pos(p.h, pos(p.diameter, 0.8)), drill: pos(p.drill, 0)});
          }
        }
      }
    }
    return {leftOut: new Set(globalThis.WaffleVariants.leftOut(project, doc, defs)), cuLayers, cuLayerKeys, outline, outlineBox: outline ? ringBox(outline) : null, boardCutouts, tracks, vias, polygons, cutouts, parts, pads};
  }

  // Reference copper on each layer: explicit polygons/pours on ground/power nets OR solid Plane layers.
  function buildReferenceMap(bd) {
    const polysByLayer = new Map(), cutsByLayer = new Map(), multiCuts = [];
    for (const p of bd.polygons) {
      if (!isGround(p.net) && !isSupply(p.net)) continue;
      let list = polysByLayer.get(p.layer);
      if (!list) polysByLayer.set(p.layer, list = []);
      list.push(p);
    }
    for (const c of bd.cutouts) {
      if (c.layer === "Multi") { multiCuts.push(c); continue; }
      let list = cutsByLayer.get(c.layer);
      if (!list) cutsByLayer.set(c.layer, list = []);
      list.push(c);
    }
    const byLayer = new Map();
    for (const l of bd.cuLayers) {
      const polys = polysByLayer.get(l.key) || [];
      const layerCuts = cutsByLayer.get(l.key);
      const cuts = layerCuts ? (multiCuts.length ? [...layerCuts, ...multiCuts] : layerCuts) : multiCuts;
      const solidPlane = l.type === "Plane" && !polys.length && !!bd.outline;
      if (polys.length || solidPlane) {
        const polySpatial = spatialOf(polys, p => p.box, 8, 4);
        const cutSpatial = spatialOf(cuts, c => c.box, 8, 4);
        byLayer.set(l.key, {layer: l, polys, cuts, polySpatial, cutSpatial, solidPlane});
      }
    }
    const adjCache = new Map();
    for (const l of bd.cuLayers) {
      let best = null, bestDz = Infinity;
      for (const [k, info] of byLayer) {
        if (k === l.key) continue;
        const dz = Math.abs(info.layer.zMid - l.zMid);
        if (dz < bestDz) { bestDz = dz; best = info; }
      }
      if (best) adjCache.set(l.key, {ref: best, dz: bestDz});
    }
    const adjacentRef = layerKey => adjCache.get(layerKey) || null;
    const refNetFrom = (refInfo, cuts, polys, pt) => {
      for (const c of cuts) if (ptInBox(pt, c.box) && inPoly(pt, c.points)) return null;
      if (refInfo.solidPlane) return ptInBox(pt, bd.outlineBox) && inPoly(pt, bd.outline) ? "__PLANE__" : null;
      for (const p of polys) if (inRegion(pt, p)) return p.net || "__POLY__";
      return null;
    };
    const refNetAt = (refInfo, pt) => {
      const box = [pt[0], pt[1], pt[0], pt[1]];
      return refNetFrom(refInfo, querySpatial(refInfo.cutSpatial, box), querySpatial(refInfo.polySpatial, box), pt);
    };
    return {byLayer, adjacentRef, refNetAt, refNetFrom};
  }

  // ------------------------------------------------------------------ 1. Reference-plane split crossing
  function checkPlaneSplitCrossing(bd, refMap, cfg, emit) {
    for (const seg of bd.tracks) {
      if (!seg.net || isGround(seg.net)) continue;
      const adj = refMap.adjacentRef(seg.layer);
      if (!adj) continue;
      const box = segBox(seg.a, seg.b);
      const localCuts = querySpatial(adj.ref.cutSpatial, box);
      const localPolys = querySpatial(adj.ref.polySpatial, box);
      if (!adj.ref.solidPlane && !localPolys.length && !localCuts.length) continue;
      const nSamples = Math.max(8, Math.min(200, Math.ceil(seg.len / 0.25)));
      const step = seg.len / nSamples;
      let voidRun = 0, maxVoid = 0, voidMid = null;
      let seenNets = new Set(), splitAt = null, prevNet = null;
      for (let s = 0; s <= nSamples; s++) {
        const u = s / nSamples;
        const pt = [seg.a[0] + (seg.b[0] - seg.a[0]) * u, seg.a[1] + (seg.b[1] - seg.a[1]) * u];
        const rn = refMap.refNetFrom(adj.ref, localCuts, localPolys, pt);
        if (!rn) {
          if (s > 0) voidRun += step;
          if (voidRun > maxVoid) { maxVoid = voidRun; voidMid = pt; }
        } else {
          if (prevNet && prevNet !== rn && !splitAt) splitAt = pt;
          seenNets.add(rn);
          prevNet = rn;
          voidRun = 0;
        }
      }
      if (seenNets.size > 1 || (maxVoid >= cfg.minSplitCrossingMm && (seenNets.size >= 1 || localCuts.some(c => polySegDist(c.points, seg.a, seg.b) === 0)))) {
        const isSplit = seenNets.size > 1;
        const at = splitAt || voidMid || [(seg.a[0] + seg.b[0]) * 0.5, (seg.a[1] + seg.b[1]) * 0.5];
        emit({
          check: "plane_split_crossing",
          severity: isSwitching(seg.net) || isSplit ? "error" : "warning",
          title: isSplit ? "Trace crosses reference-plane split" : "Trace crosses reference-plane void/cutout",
          message: seg.net + " on " + seg.layer + " crosses a " + (isSplit ? "split between " + [...seenNets].join(" / ") : r2(maxVoid) + " mm void") + " on adjacent reference layer " + adj.ref.layer.key + ".",
          recommendation: "Reroute " + seg.net + " over continuous reference copper on " + adj.ref.layer.key + " or bridge the plane split with a stitching capacitor.",
          layer: seg.layer, net: seg.net, at: [r3(at[0]), r3(at[1])], itemIds: seg.id ? [seg.id] : [],
          measured: r2(Math.max(maxVoid, isSplit ? cfg.minSplitCrossingMm : 0)), limit: cfg.minSplitCrossingMm, unit: "mm"
        });
      }
    }
  }

  // ------------------------------------------------------------------ 2. High-di/dt switching loop area
  function checkSwitchingLoopArea(bd, refMap, cfg, opts, emit) {
    const extraSw = new Set(opts.switchingNets || []);
    const byNet = new Map();
    for (const seg of bd.tracks) {
      if (!isSwitching(seg.net, extraSw)) continue;
      if (!byNet.has(seg.net)) byNet.set(seg.net, []);
      byNet.get(seg.net).push(seg);
    }
    if (!byNet.size) return;
    const gndTracks = bd.tracks.filter(t => isGround(t.net));
    const gndTrackIndex = gndTracks.length > 16 ? SP().create(gndTracks, t => segBox(t.a, t.b), 4) : null;
    const partIdsByNet = new Map(), gndPadsByPart = new Map();
    for (const p of bd.pads) {
      if (!p.partId || bd.leftOut.has(p.partId)) continue;
      if (p.net) {
        if (!partIdsByNet.has(p.net)) partIdsByNet.set(p.net, new Set());
        partIdsByNet.get(p.net).add(p.partId);
      }
      if (isGround(p.net)) {
        if (!gndPadsByPart.has(p.partId)) gndPadsByPart.set(p.partId, []);
        gndPadsByPart.get(p.partId).push(p);
      }
    }
    for (const [net, segs] of byNet) {
      const totalLen = segs.reduce((s, t) => s + t.len, 0);
      if (!(totalLen > 0.5)) continue;
      // Check if all switching segments sit directly over continuous adjacent reference plane copper.
      let coveredCount = 0, dzSum = 0;
      for (const seg of segs) {
        const adj = refMap.adjacentRef(seg.layer);
        if (!adj) continue;
        const mid = [(seg.a[0] + seg.b[0]) * 0.5, (seg.a[1] + seg.b[1]) * 0.5];
        if (refMap.refNetAt(adj.ref, mid)) { coveredCount++; dzSum += adj.dz; }
      }
      let areaMm2 = 0, estLNH = 0;
      const pts = [];
      for (const seg of segs) pts.push(seg.a, seg.b);
      if (coveredCount === segs.length && segs.length > 0) {
        // Tight return directly underneath on solid reference plane: vertical loop area = len * dz.
        const avgDz = dzSum / segs.length;
        const avgW = segs.reduce((s, t) => s + t.width, 0) / segs.length;
        areaMm2 = totalLen * avgDz;
        // Microstrip loop inductance estimate: L ≈ (mu0 * h / (w + h)) * len (H) -> nH.
        estLNH = (400 * Math.PI * avgDz / Math.max(0.2, avgW + avgDz)) * totalLen * 1e-3;
      } else {
        // Planar loop: include only ground return tracks in the switching loop neighborhood (touching a switching
        // component or within bounded proximity of the switching net's bounding box — never unrelated board-wide GND).
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const p of pts) { if (p[0] < x0) x0 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[0] > x1) x1 = p[0]; if (p[1] > y1) y1 = p[1]; }
        const swPartIds = partIdsByNet.get(net);
        const swGndPads = [];
        if (swPartIds) for (const pid of swPartIds) for (const gp of gndPadsByPart.get(pid) || []) swGndPads.push(gp);
        const reach = Math.max(12, Math.hypot(x1 - x0, y1 - y0) * 1.25);
        const loopPts = pts.slice();
        let candGnd = gndTracks;
        if (gndTrackIndex) {
          const seen = new Set(gndTrackIndex.query(expandBox([x0, y0, x1, y1], reach)));
          for (const gp of swGndPads) {
            const q = ulpPad(Math.max(Math.abs(gp.x), Math.abs(gp.y)), Math.max(1.5, Math.max(gp.w, gp.h)));
            for (const gt of gndTrackIndex.query([gp.x - q, gp.y - q, gp.x + q, gp.y + q])) seen.add(gt);
          }
          candGnd = seen;
        }
        for (const gt of candGnd) {
          const mx = (gt.a[0] + gt.b[0]) * 0.5, my = (gt.a[1] + gt.b[1]) * 0.5;
          const nearBox = mx >= x0 - reach && mx <= x1 + reach && my >= y0 - reach && my <= y1 + reach;
          const onSwPart = !nearBox && swGndPads.some(gp => pointSegDist([gp.x, gp.y], gt.a, gt.b) <= Math.max(1.5, Math.max(gp.w, gp.h)));
          if (nearBox || onSwPart) loopPts.push(gt.a, gt.b);
        }
        const hull = convexHull(loopPts);
        areaMm2 = polyArea(hull);
        const perim = hull.reduce((s, p, i) => s + dist(p, hull[(i + 1) % hull.length]), 0);
        const avgW = segs.reduce((s, t) => s + t.width, 0) / segs.length;
        // Grover planar loop inductance approximation: L ≈ (mu0 / (2*pi)) * P * ln(4*A / (P * w)).
        estLNH = perim > 0 && areaMm2 > 0
          ? Math.max(0.5, 0.2 * perim * Math.max(1, Math.log(Math.max(2, 4 * areaMm2 / (perim * Math.max(0.1, avgW))))))
          : 0.8 * totalLen;
      }
      if (areaMm2 > cfg.maxLoopAreaMm2 || estLNH > cfg.maxLoopInductanceNH) {
        const c = polyCentroid(pts);
        emit({
          check: "switching_loop_area",
          severity: areaMm2 > cfg.maxLoopAreaMm2 * 2 || estLNH > cfg.maxLoopInductanceNH * 2 ? "error" : "warning",
          title: "Large high-di/dt switching loop area",
          message: "Switching net " + net + " has an estimated loop area of " + r2(areaMm2) + " mm² (L ≈ " + r2(estLNH) + " nH; limits " + cfg.maxLoopAreaMm2 + " mm² / " + cfg.maxLoopInductanceNH + " nH).",
          recommendation: "Minimize switching loop area by placing input/bootstrap capacitors and switches tightly together over an unbroken ground plane.",
          layer: segs[0].layer, net, at: [r3(c[0]), r3(c[1])], itemIds: segs.map(s => s.id).filter(Boolean),
          measured: r2(areaMm2), limit: cfg.maxLoopAreaMm2, unit: "mm²", estimatedInductanceNH: r2(estLNH)
        });
      }
    }
  }

  // ------------------------------------------------------------------ 3. Return-path via stitching
  function checkReturnViaStitching(bd, cfg, emit) {
    const gndVias = bd.vias.filter(v => isGround(v.net));
    const sigVias = bd.vias.filter(v => v.net && !isGround(v.net) && v.fromLayer !== v.toLayer);
    const gndIdx = pointIndex(gndVias, v => v.x, v => v.y, Math.max(2, cfg.maxStitchViaDistMm));
    for (const v of sigVias) {
      const {d: best} = nearestPoint(gndIdx, v.x, v.y, cfg.maxStitchViaDistMm);
      if (best > cfg.maxStitchViaDistMm) {
        const missing = !Number.isFinite(best);
        emit({
          check: "return_via_stitching",
          severity: isSwitching(v.net) || missing ? "error" : "warning",
          title: missing ? "Layer-transition via has no return stitching via" : "Return-path stitching via too far",
          message: "Via on " + v.net + " (" + v.fromLayer + "→" + v.toLayer + ") is " + (missing ? "without any ground stitching via" : r2(best) + " mm from nearest ground via") + " (limit " + cfg.maxStitchViaDistMm + " mm).",
          recommendation: "Place a ground stitching via within " + cfg.maxStitchViaDistMm + " mm of this layer-transition via to provide a low-inductance return path.",
          layer: v.fromLayer, net: v.net, at: [r3(v.x), r3(v.y)], itemIds: v.id ? [v.id] : [],
          measured: missing ? null : r2(best), limit: cfg.maxStitchViaDistMm, unit: "mm"
        });
      }
    }
  }

  // ------------------------------------------------------------------ 4. Decoupling capacitor proximity
  function checkDecouplingProximity(bd, refMap, cfg, emit) {
    const icRe = /^(?:U|IC|REG|VR|LDO|PMIC|BUCK|BOOST|MCU|CPU|FPGA|DSP|ADC|DAC)\d+/i;
    const nonIcRe = /^(?:MH|H|J|P|CN|CON|TP|FID|USB|ANT|SW|K|F|FB|L|R|C|D|LED|Y|X|BT|BZ|M)\d*/i;
    const capRe = /^C\d/i;
    const padsByPart = new Map();
    for (const p of bd.pads) {
      if (p.free || bd.leftOut.has(p.partId)) continue;
      if (!padsByPart.has(p.partId)) padsByPart.set(p.partId, []);
      padsByPart.get(p.partId).push(p);
    }
    const isActiveIc = p => {
      if (p.free || bd.leftOut.has(p.partId) || nonIcRe.test(p.ref)) return false;
      if (icRe.test(p.ref)) return true;
      return /^Q\d+/i.test(p.ref) && (padsByPart.get(p.partId)?.length || 0) >= 3;
    };
    // Find decoupling caps: C* parts bridging a supply rail and ground, indexed by rail net.
    const decapsByNet = new Map();
    for (const [partId, ps] of padsByPart) {
      const ref = ps[0]?.ref || "";
      if (!capRe.test(ref)) continue;
      const pwrPad = ps.find(p => isSupply(p.net));
      const gndPad = ps.find(p => isGround(p.net));
      if (pwrPad && gndPad) {
        if (!decapsByNet.has(pwrPad.net)) decapsByNet.set(pwrPad.net, []);
        decapsByNet.get(pwrPad.net).push({partId, ref, net: pwrPad.net, pwrPad, gndPad});
      }
    }
    const decapIdxByNet = new Map();
    for (const [net, list] of decapsByNet) decapIdxByNet.set(net, pointIndex(list, c => c.pwrPad.x, c => c.pwrPad.y, Math.max(2, cfg.maxDecapDistMm)));
    const gndTies = [...bd.vias.filter(v => isGround(v.net)), ...bd.pads.filter(p => isGround(p.net) && p.drill > 0)];
    const gndTieIdx = pointIndex(gndTies, t => t.x, t => t.y, Math.max(2, cfg.maxCapViaDistMm));
    const gndPolysByLayer = new Map();
    for (const pg of bd.polygons) {
      if (!isGround(pg.net)) continue;
      if (!gndPolysByLayer.has(pg.layer)) gndPolysByLayer.set(pg.layer, []);
      gndPolysByLayer.get(pg.layer).push(pg);
    }
    const gndPolyIdx = new Map();
    for (const [layer, list] of gndPolysByLayer) gndPolyIdx.set(layer, spatialOf(list, pg => pg.box, 8, 4));
    const hasSeparateGndPlane = [...refMap.byLayer.values()].some(r => r.polys.some(p => isGround(p.net)) || r.solidPlane);

    for (const p of bd.pads) {
      if (!isSupply(p.net) || !isActiveIc(p)) continue;
      const idx = decapIdxByNet.get(p.net);
      const {d: best, item: bestCap} = idx ? nearestPoint(idx, p.x, p.y, cfg.maxDecapDistMm) : {d: Infinity, item: null};
      if (best > cfg.maxDecapDistMm) {
        const missing = !bestCap;
        emit({
          check: "decoupling_proximity",
          severity: "warning",
          title: missing ? "IC power pin has no decoupling capacitor on rail" : "Decoupling capacitor too far from IC power pin",
          message: p.ref + " pin " + p.pin + " (" + p.net + ") is " + (missing ? "missing a decoupling capacitor on " + p.net : r2(best) + " mm from nearest decoupling cap " + bestCap.ref) + " (limit " + cfg.maxDecapDistMm + " mm).",
          recommendation: "Place a low-ESL decoupling capacitor within " + cfg.maxDecapDistMm + " mm of " + p.ref + " pin " + p.pin + " with direct short vias to ground.",
          layer: p.layer, net: p.net, at: [r3(p.x), r3(p.y)], itemIds: [p.partId, ...(bestCap ? [bestCap.partId] : [])],
          measured: missing ? null : r2(best), limit: cfg.maxDecapDistMm, unit: "mm"
        });
      } else if (bestCap && hasSeparateGndPlane && bestCap.gndPad.layer !== "Multi") {
        // Check if cap's SMD GND pad has a close via to the ground plane on another layer.
        const pt = [bestCap.gndPad.x, bestCap.gndPad.y];
        const sameLayerGndPoly = querySpatial(gndPolyIdx.get(bestCap.gndPad.layer), [pt[0], pt[1], pt[0], pt[1]]).some(pg => inRegion(pt, pg));
        if (!sameLayerGndPoly) {
          const {d: viaD} = nearestPoint(gndTieIdx, bestCap.gndPad.x, bestCap.gndPad.y, cfg.maxCapViaDistMm);
          if (viaD > cfg.maxCapViaDistMm) {
            emit({
              check: "decoupling_proximity",
              severity: "warning",
              title: "Decoupling capacitor ground pad lacks close via",
              message: "Decoupling capacitor " + bestCap.ref + " GND pad is " + (Number.isFinite(viaD) ? r2(viaD) + " mm from" : "missing") + " a ground via (limit " + cfg.maxCapViaDistMm + " mm), increasing ESL.",
              recommendation: "Add a ground via within " + cfg.maxCapViaDistMm + " mm of " + bestCap.ref + "'s ground pad.",
              layer: bestCap.gndPad.layer, net: bestCap.gndPad.net, at: [r3(bestCap.gndPad.x), r3(bestCap.gndPad.y)], itemIds: [bestCap.partId],
              measured: Number.isFinite(viaD) ? r2(viaD) : null, limit: cfg.maxCapViaDistMm, unit: "mm"
            });
          }
        }
      }
    }
  }

  // ------------------------------------------------------------------ 5. Board-edge copper setback
  function checkBoardEdgeSetback(bd, cfg, opts, emit) {
    if (!bd.outline || bd.outline.length < 3) return;
    const rings = [bd.outline, ...bd.boardCutouts];
    const extraSw = new Set(opts.switchingNets || []);
    const edges = [];
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        edges.push({a: ring[j], b: ring[i], box: segBox(ring[j], ring[i])});
      }
    }
    const edgeSpatial = spatialOf(edges, e => e.box, Math.max(2, cfg.edgeSetbackMm), 16);
    for (const seg of bd.tracks) {
      if (!isSwitching(seg.net, extraSw)) continue;
      const cand = querySpatial(edgeSpatial, expandBox(segBox(seg.a, seg.b), cfg.edgeSetbackMm + seg.width * 0.5));
      if (!cand.length) continue;
      let best = Infinity, at = [(seg.a[0] + seg.b[0]) * 0.5, (seg.a[1] + seg.b[1]) * 0.5];
      for (const e of cand) {
        const d = segSegDist(seg.a, seg.b, e.a, e.b) - seg.width * 0.5;
        if (d < best) {
          best = d;
          at = pointSegDist(seg.a, e.a, e.b) <= pointSegDist(seg.b, e.a, e.b) ? seg.a : seg.b;
        }
      }
      const d = Math.max(0, best);
      if (d < cfg.edgeSetbackMm) {
        emit({
          check: "board_edge_setback",
          severity: d < cfg.edgeSetbackMm * 0.5 ? "error" : "warning",
          title: "Switching/clock trace too close to board edge",
          message: seg.net + " on " + seg.layer + " runs " + r2(d) + " mm from board edge/cutout (minimum setback " + cfg.edgeSetbackMm + " mm).",
          recommendation: "Pull " + seg.net + " at least " + cfg.edgeSetbackMm + " mm inward from the board edge (or surround with a stitched ground guard ring) to reduce edge radiation.",
          layer: seg.layer, net: seg.net, at: [r3(at[0]), r3(at[1])], itemIds: seg.id ? [seg.id] : [],
          measured: r2(d), limit: cfg.edgeSetbackMm, unit: "mm"
        });
      }
    }
  }

  // ------------------------------------------------------------------ 6. Parallel trace crosstalk
  function checkParallelCrosstalk(bd, cfg, opts, emit) {
    const extraSw = new Set(opts.switchingNets || []), extraVic = new Set(opts.victimNets || []);
    const agg = bd.tracks.filter(t => isSwitching(t.net, extraSw));
    const vic = bd.tracks.filter(t => t.net && !isGround(t.net) && !isSwitching(t.net, extraSw) && (isVictim(t.net, extraVic) || !isSupply(t.net)));
    if (!agg.length || !vic.length) return;
    const vicByLayer = new Map();
    for (const v of vic) {
      if (!vicByLayer.has(v.layer)) vicByLayer.set(v.layer, []);
      vicByLayer.get(v.layer).push(v);
    }
    const vicIdx = new Map();
    for (const [layer, list] of vicByLayer) {
      vicIdx.set(layer, spatialOf(list, v => segBox(v.a, v.b, v.width * 0.5), Math.max(2, cfg.maxCouplingGapMm * 2)));
    }
    const flaggedPairs = new Set();
    for (const a of agg) {
      const cand = querySpatial(vicIdx.get(a.layer), expandBox(segBox(a.a, a.b), a.width * 0.5 + cfg.maxCouplingGapMm));
      if (!cand.length) continue;
      const ux = (a.b[0] - a.a[0]) / a.len, uy = (a.b[1] - a.a[1]) / a.len;
      for (const v of cand) {
        if (a.net === v.net) continue;
        const vx = (v.b[0] - v.a[0]) / v.len, vy = (v.b[1] - v.a[1]) / v.len;
        if (Math.abs(ux * vx + uy * vy) < 0.96) continue;
        const p0 = (v.a[0] - a.a[0]) * ux + (v.a[1] - a.a[1]) * uy;
        const p1 = (v.b[0] - a.a[0]) * ux + (v.b[1] - a.a[1]) * uy;
        const lo = Math.max(0, Math.min(p0, p1)), hi = Math.min(a.len, Math.max(p0, p1));
        const overlap = hi - lo;
        if (overlap < cfg.minParallelLenMm) continue;
        const midU = 0.5 * (lo + hi);
        const aLo = [a.a[0] + ux * lo, a.a[1] + uy * lo];
        const aMid = [a.a[0] + ux * midU, a.a[1] + uy * midU];
        const aHi = [a.a[0] + ux * hi, a.a[1] + uy * hi];
        const perp = Math.min(pointSegDist(aLo, v.a, v.b), pointSegDist(aMid, v.a, v.b), pointSegDist(aHi, v.a, v.b));
        const gap = Math.max(0, perp - 0.5 * (a.width + v.width));
        if (gap > cfg.maxCouplingGapMm) continue;
        const pairKey = a.net + "|" + v.net + "|" + a.layer;
        if (flaggedPairs.has(pairKey)) continue;
        flaggedPairs.add(pairKey);
        const at = aMid;
        emit({
          check: "parallel_crosstalk",
          severity: gap < cfg.maxCouplingGapMm * 0.4 ? "error" : "warning",
          title: "Long parallel run between aggressor and sensitive trace",
          message: a.net + " runs parallel to " + v.net + " for " + r2(overlap) + " mm at " + r2(gap) + " mm gap on " + a.layer + " (limits: ≤ " + cfg.minParallelLenMm + " mm or ≥ " + cfg.maxCouplingGapMm + " mm gap).",
          recommendation: "Increase separation between " + a.net + " and " + v.net + " to ≥ 3H, route orthogonally on adjacent layers, or insert a grounded guard trace.",
          layer: a.layer, net: v.net, aggressorNet: a.net, at: [r3(at[0]), r3(at[1])], itemIds: [a.id, v.id].filter(Boolean),
          measured: r2(gap), limit: cfg.maxCouplingGapMm, unit: "mm", parallelLengthMm: r2(overlap)
        });
      }
    }
  }

  // ------------------------------------------------------------------ 7. Isolation barrier (creepage / clearance)
  function primDist(u, v) {
    if (u.kind === "seg" && v.kind === "seg") return Math.max(0, segSegDist(u.a, u.b, v.a, v.b) - u.r - v.r);
    if (u.kind === "pt" && v.kind === "pt") return Math.max(0, dist(u.p, v.p) - u.r - v.r);
    if (u.kind === "seg" && v.kind === "pt") return Math.max(0, pointSegDist(v.p, u.a, u.b) - u.r - v.r);
    if (u.kind === "pt" && v.kind === "seg") return Math.max(0, pointSegDist(u.p, v.a, v.b) - u.r - v.r);
    if (u.kind === "poly" && v.kind === "seg") return Math.max(0, regionSegDist(u.poly, v.a, v.b) - v.r);
    if (u.kind === "seg" && v.kind === "poly") return Math.max(0, regionSegDist(v.poly, u.a, u.b) - u.r);
    if (u.kind === "poly" && v.kind === "pt") {
      if (inRegion(v.p, u.poly)) return 0;
      const rings = u.poly.rings?.length ? u.poly.rings : [u.points];
      let d = Infinity;
      for (const r of rings) for (let i = 0, j = r.length - 1; i < r.length; j = i++) d = Math.min(d, pointSegDist(v.p, r[j], r[i]));
      return Math.max(0, d - v.r);
    }
    if (u.kind === "pt" && v.kind === "poly") return primDist(v, u);
    const rV = v.poly.rings?.length ? v.poly.rings : [v.points];
    for (const r of rV) if (r.length && inRegion(r[0], u.poly)) return 0;
    const rU = u.poly.rings?.length ? u.poly.rings : [u.points];
    let d = Infinity;
    for (const r of rU) for (let i = 0, j = r.length - 1; i < r.length; j = i++) d = Math.min(d, regionSegDist(v.poly, r[j], r[i]));
    return Math.max(0, d);
  }
  function checkIsolationBarrier(bd, cfg, opts, emit) {
    const priSet = new Set(opts.primaryNets || []), secSet = new Set(opts.secondaryNets || []);
    const allNets = new Set([...bd.tracks.map(t => t.net), ...bd.vias.map(v => v.net), ...bd.polygons.map(p => p.net), ...bd.pads.map(p => p.net)].filter(Boolean));
    const isPri = n => priSet.has(n) || PRIMARY_RE.test(String(n));
    const isIsoSec = n => secSet.has(n) || ISO_SEC_RE.test(String(n));
    const hasPri = [...allNets].some(isPri), hasIsoSec = [...allNets].some(isIsoSec);
    if (!hasPri && !hasIsoSec) return;

    // Determine domain A (primary/mains or main domain) vs domain B (secondary/isolated).
    const domainOf = n => {
      if (!n) return 0;
      if (hasPri) return isPri(n) ? 1 : 2;
      return isIsoSec(n) ? 2 : 1;
    };
    const explicitIso = fin(opts.minIsolationMm) || fin(opts.thresholds?.minIsolationMm);
    let reqMm = hasPri ? cfg.minIsolationMm : cfg.minIsoDomainMm;
    if (hasPri && !explicitIso && globalThis.WaffleCreepage?.required) {
      const cr = globalThis.WaffleCreepage.required({standard: "iec62368", pollution: 2, material: "IIIb", overvoltage: "II"},
        {rms: 250, peak: 354, mains: true, insulation: "reinforced", surface: "outer"});
      if (fin(cr?.clearance)) reqMm = Math.max(reqMm, cr.clearance);
      if (fin(cr?.creepage)) reqMm = Math.max(reqMm, cr.creepage);
    }

    // Build per-layer geometric primitives tagged with domain 1 or 2 (tracks, vias, polygons, pads).
    const byLayer = new Map();
    const pushPrim = (layer, prim) => {
      if (!byLayer.has(layer)) byLayer.set(layer, []);
      byLayer.get(layer).push(prim);
    };
    for (const t of bd.tracks) {
      const dom = domainOf(t.net);
      if (dom) {
        const r = t.width * 0.5;
        pushPrim(t.layer, {kind: "seg", dom, net: t.net, id: t.id, a: t.a, b: t.b, r, box: segBox(t.a, t.b, r)});
      }
    }
    for (const v of bd.vias) {
      const dom = domainOf(v.net);
      if (!dom) continue;
      const r = v.diameter * 0.5, box = [v.x - r, v.y - r, v.x + r, v.y + r];
      for (const l of viaLayerSpan(bd, v)) pushPrim(l, {kind: "pt", dom, net: v.net, id: v.id, p: [v.x, v.y], r, box});
    }
    for (const p of bd.polygons) {
      const dom = domainOf(p.net);
      if (dom) pushPrim(p.layer, {kind: "poly", dom, net: p.net, id: p.id, poly: p, points: p.points, box: p.box});
    }
    for (const pad of bd.pads) {
      const dom = domainOf(pad.net);
      if (!dom) continue;
      const ls = pad.layer === "Multi" ? bd.cuLayerKeys : [pad.layer];
      const r = Math.max(pad.w, pad.h) * 0.5, box = [pad.x - r, pad.y - r, pad.x + r, pad.y + r];
      for (const l of ls) pushPrim(l, {kind: "pt", dom, net: pad.net, id: pad.partId, p: [pad.x, pad.y], r, box});
    }

    const centerOf = u => u.kind === "seg" ? [(u.a[0] + u.b[0]) * 0.5, (u.a[1] + u.b[1]) * 0.5] : u.kind === "pt" ? u.p : polyCentroid(u.points);

    for (const [layer, prims] of byLayer) {
      const dom1 = prims.filter(p => p.dom === 1), dom2 = prims.filter(p => p.dom === 2);
      if (!dom1.length || !dom2.length) continue;
      const dom2Spatial = spatialOf(dom2, p => p.box, Math.max(2, reqMm));
      let worst = Infinity, worstPair = null;
      for (const u of dom1) {
        if (worst === 0) break;
        const limit = Math.min(reqMm, worst);
        const cand = querySpatial(dom2Spatial, expandBox(u.box, limit));
        for (const v of cand) {
          const d = primDist(u, v);
          if (d < worst) { worst = d; worstPair = [u, v]; if (worst === 0) break; }
        }
      }
      if (worst < reqMm && worstPair) {
        const c1 = centerOf(worstPair[0]), c2 = centerOf(worstPair[1]);
        const at = [(c1[0] + c2[0]) * 0.5, (c1[1] + c2[1]) * 0.5];
        emit({
          check: "isolation_barrier",
          severity: "error",
          title: "Primary-to-secondary isolation gap violation",
          message: worstPair[0].net + " and " + worstPair[1].net + " are " + r2(worst) + " mm apart on " + layer + " across the isolation barrier (minimum " + r2(reqMm) + " mm).",
          recommendation: "Widen the isolation corridor on " + layer + " to at least " + r2(reqMm) + " mm (or add a milled creepage slot) between primary and secondary domains.",
          layer, net: worstPair[0].net, otherNet: worstPair[1].net, at: [r3(at[0]), r3(at[1])],
          itemIds: [worstPair[0].id, worstPair[1].id].filter(Boolean),
          measured: r2(worst), limit: r2(reqMm), unit: "mm"
        });
      }
    }
  }

  // ------------------------------------------------------------------ 8. Dangling stubs & floating copper islands
  function buildStubIndexes(bd) {
    const viaLists = new Map(), padLists = new Map(), polyLists = new Map();
    const push = (map, k, item) => { let list = map.get(k); if (!list) map.set(k, list = []); list.push(item); };
    for (const v of bd.vias) {
      const r = Math.max(0.4, v.diameter * 0.6);
      const rec = {v, r, box: [v.x - r, v.y - r, v.x + r, v.y + r]};
      for (const l of viaLayerSpan(bd, v)) push(viaLists, l, rec);
    }
    // A plated-through pad meets copper on every layer, also on one that the layer stack does not list.
    const used = new Set([...bd.tracks, ...bd.polygons].map(c => c.layer));
    for (const p of bd.pads) {
      const r = Math.max(0.4, Math.max(p.w, p.h) * 0.7);
      const rec = {p, r, box: [p.x - r, p.y - r, p.x + r, p.y + r]};
      const ls = p.layer === "Multi" ? used : [p.layer];
      for (const l of ls) push(padLists, l, rec);
    }
    for (const pg of bd.polygons) push(polyLists, pg.layer, pg);
    const wrap = (map, boxOf, pitch) => {
      const out = new Map();
      for (const [l, list] of map) out.set(l, spatialOf(list, boxOf, pitch));
      return out;
    };
    return {
      vias: wrap(viaLists, r => r.box, 2),
      pads: wrap(padLists, r => r.box, 2),
      polys: wrap(polyLists, pg => pg.box, 8)
    };
  }
  function checkStubsAndIslands(bd, cfg, emit) {
    const idx = buildStubIndexes(bd);

    // 8a. Dangling trace stubs: degree-1 unanchored track endpoints.
    const byKey = new Map();
    for (const seg of bd.tracks) {
      const k = seg.layer + "|" + seg.net;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(seg);
    }
    const snap = 0.08;
    for (const [key, segs] of byKey) {
      const sep = key.indexOf("|"), layer = key.slice(0, sep), net = key.slice(sep + 1);
      const nodes = [], adj = [], cells = new Map();
      const cellKey = (cx, cy) => cx >= -16777216 && cx < 16777216 && cy >= -16777216 && cy < 16777216
        ? (cx + 16777216) * 33554432 + (cy + 16777216) : cx + "," + cy;
      const nodeFor = p => {
        const cx = Math.floor(p[0] / snap), cy = Math.floor(p[1] / snap);
        let best = Infinity;
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
          const bucket = cells.get(cellKey(cx + dx, cy + dy));
          if (!bucket) continue;
          for (const i of bucket) if (i < best && dist(nodes[i], p) <= snap) best = i;
        }
        if (best < Infinity) return best;
        const id = nodes.length;
        nodes.push(p); adj.push([]);
        const ck = cellKey(cx, cy);
        let bucket = cells.get(ck);
        if (!bucket) cells.set(ck, bucket = []);
        bucket.push(id);
        return id;
      };
      for (const s of segs) {
        const u = nodeFor(s.a), v = nodeFor(s.b);
        if (u !== v) { adj[u].push({to: v, seg: s}); adj[v].push({to: u, seg: s}); }
      }
      let segSpatial = undefined;
      const isAnchored = (pt, incidentSeg) => {
        const eps = ulpPad(Math.max(Math.abs(pt[0]), Math.abs(pt[1])));
        const ptBox = [pt[0] - eps, pt[1] - eps, pt[0] + eps, pt[1] + eps];
        for (const {v, r} of querySpatial(idx.vias.get(layer), ptBox)) {
          if ((!net || v.net === net) && Math.hypot(v.x - pt[0], v.y - pt[1]) <= r) return true;
        }
        for (const {p, r} of querySpatial(idx.pads.get(layer), ptBox)) {
          if ((!net || p.net === net) && Math.hypot(p.x - pt[0], p.y - pt[1]) <= r) return true;
        }
        for (const pg of querySpatial(idx.polys.get(layer), ptBox)) {
          if ((!net || pg.net === net) && inRegion(pt, pg)) return true;
        }
        // T-junction landing on the interior of another same-net track segment on this layer.
        if (segSpatial === undefined) {
          segSpatial = spatialOf(segs, s => segBox(s.a, s.b, Math.max(snap, s.width * 0.5)), 2);
        }
        for (const other of querySpatial(segSpatial, ptBox)) {
          if (other === incidentSeg) continue;
          if (pointSegDist(pt, other.a, other.b) <= Math.max(snap, other.width * 0.5)) return true;
        }
        return false;
      };
      for (let i = 0; i < nodes.length; i++) {
        if (adj[i].length !== 1 || isAnchored(nodes[i], adj[i][0].seg)) continue;
        let cur = i, prev = -1, len = 0;
        const ids = [];
        while (true) {
          const nextEdge = adj[cur].find(e => e.to !== prev);
          if (!nextEdge) break;
          len += nextEdge.seg.len;
          if (nextEdge.seg.id) ids.push(nextEdge.seg.id);
          prev = cur; cur = nextEdge.to;
          if (adj[cur].length !== 2 || isAnchored(nodes[cur], nextEdge.seg)) break;
        }
        if (len > cfg.maxStubLenMm) {
          emit({
            check: "stubs_and_islands",
            severity: "warning",
            title: "Dangling antenna trace stub",
            message: (net || "(unnetted)") + " on " + layer + " has a " + r2(len) + " mm dangling stub (limit " + cfg.maxStubLenMm + " mm).",
            recommendation: "Trim the dangling trace stub back to its junction to prevent quarter-wave antenna radiation and reflections.",
            layer, net, at: [r3(nodes[i][0]), r3(nodes[i][1])], itemIds: [...new Set(ids)],
            measured: r2(len), limit: cfg.maxStubLenMm, unit: "mm", kind: "stub"
          });
        }
      }
    }

    // 8b. Unreferenced floating copper islands (respecting blind/buried via spans and free pads).
    for (const poly of bd.polygons) {
      if (poly.area < cfg.minIslandAreaMm2) continue;
      let tied = false;
      if (poly.net) {
        for (const {v} of querySpatial(idx.vias.get(poly.layer), poly.box)) {
          if (v.net === poly.net && inRegion([v.x, v.y], poly)) { tied = true; break; }
        }
        if (!tied) for (const {p} of querySpatial(idx.pads.get(poly.layer), poly.box)) {
          if (p.net === poly.net && inRegion([p.x, p.y], poly)) { tied = true; break; }
        }
      }
      if (!tied) {
        const c = polyCentroid(poly.points);
        emit({
          check: "stubs_and_islands",
          severity: !poly.net ? "error" : "warning",
          title: "Unreferenced floating copper island",
          message: "Copper island (" + r2(poly.area) + " mm²) on " + poly.layer + (poly.net ? " (net " + poly.net + ")" : " (no net)") + " has no via or pad tie to a reference plane.",
          recommendation: "Remove dead/floating copper islands or stitch them to the reference ground plane with multiple vias.",
          layer: poly.layer, net: poly.net || "", at: [r3(c[0]), r3(c[1])], itemIds: poly.id ? [poly.id] : [],
          measured: r2(poly.area), limit: cfg.minIslandAreaMm2, unit: "mm²", kind: "island"
        });
      }
    }
  }

  // ------------------------------------------------------------------ main screening entry point
  const CHECKS = Object.freeze([
    "plane_split_crossing", "switching_loop_area", "return_via_stitching", "decoupling_proximity",
    "board_edge_setback", "parallel_crosstalk", "isolation_barrier", "stubs_and_islands"
  ]);

  function screen(doc, defs, opts = {}) {
    if (doc?.kind !== "pcb") throw Error("EMC geometric screening requires a PCB document.");
    const cfg = {...DEFAULTS};
    if (opts.thresholds && typeof opts.thresholds === "object") {
      for (const k of Object.keys(DEFAULTS)) if (fin(opts.thresholds[k])) cfg[k] = opts.thresholds[k];
    }
    for (const k of Object.keys(DEFAULTS)) if (fin(opts[k])) cfg[k] = opts[k];
    const enabled = new Set(Array.isArray(opts.checks) && opts.checks.length ? opts.checks : CHECKS);
    const bd = prepareBoard(doc, defs, opts.project);
    const refMap = buildReferenceMap(bd);
    const findings = [];
    const emit = f => { findings.push({id: "emc-" + (findings.length + 1), ...f}); };

    if (enabled.has("plane_split_crossing")) checkPlaneSplitCrossing(bd, refMap, cfg, emit);
    if (enabled.has("switching_loop_area")) checkSwitchingLoopArea(bd, refMap, cfg, opts, emit);
    if (enabled.has("return_via_stitching")) checkReturnViaStitching(bd, cfg, emit);
    if (enabled.has("decoupling_proximity")) checkDecouplingProximity(bd, refMap, cfg, emit);
    if (enabled.has("board_edge_setback")) checkBoardEdgeSetback(bd, cfg, opts, emit);
    if (enabled.has("parallel_crosstalk")) checkParallelCrosstalk(bd, cfg, opts, emit);
    if (enabled.has("isolation_barrier")) checkIsolationBarrier(bd, cfg, opts, emit);
    if (enabled.has("stubs_and_islands")) checkStubsAndIslands(bd, cfg, emit);

    const byCheck = Object.fromEntries(CHECKS.map(c => [c, 0]));
    let errors = 0, warnings = 0, info = 0;
    for (const f of findings) {
      byCheck[f.check] = (byCheck[f.check] || 0) + 1;
      if (f.severity === "error") errors++;
      else if (f.severity === "warning") warnings++;
      else info++;
    }
    const score = Math.max(0, 100 - errors * 15 - warnings * 5);
    return {
      document_id: doc.id,
      summary: {total: findings.length, errors, warnings, info, passed: findings.length === 0, score, byCheck},
      findings,
      thresholds: cfg,
      checks: [...enabled]
    };
  }

  // MCP emc_screen (read-only).
  function headless(a, host) {
    const p = host.project(), doc = host.board(p, a.document_id), defs = host.defsOf(p);
    const res = screen(doc, defs, {
      project: p,
      checks: Array.isArray(a.checks) ? a.checks : undefined,
      switchingNets: Array.isArray(a.switching_nets) ? a.switching_nets : undefined,
      victimNets: Array.isArray(a.victim_nets) ? a.victim_nets : undefined,
      primaryNets: Array.isArray(a.primary_nets) ? a.primary_nets : undefined,
      secondaryNets: Array.isArray(a.secondary_nets) ? a.secondary_nets : undefined,
      ...(a.thresholds && typeof a.thresholds === "object" ? {thresholds: a.thresholds} : {})
    });
    const maxF = a.max_findings ?? 200;
    return {...res, findings: res.findings.slice(0, maxF), truncated: res.findings.length > maxF};
  }

  return Object.freeze({CHECKS, DEFAULTS, screen, headless});
})();
