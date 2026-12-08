"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Additional manufacturing, mask, SMT, via-count, and testpoint DRC checks.
// Every rule type declares the exact object kinds it reads (`READS`), so an
// incremental edit only executes rules whose read kinds overlap the edited
// objects (or their local neighbours).
//
// Rule types checked here:
//   solderMaskSliver          Minimum solder mask web between adjacent mask openings
//   smtToCorner               Minimum (and optional max) straight exit from SMD pad to first bend
//   smtToPlane                Maximum routed/direct distance from SMD pad to a via on its net
//   smtNeckDown               Track width entering an SMD pad as % of pad width (min/max %)
//   viaCount                  Maximum number of vias per net in scope
//   assemblyTestpoint         Assembly testpoint style (side, diameter, drill, grid, clearance)
//   fabricationTestpointUsage Require fabrication testpoints per net in scope
//   assemblyTestpointUsage    Require assembly testpoints per net in scope
globalThis.WaffleMoreRules = (() => {
  const G = globalThis;
  const EPS = 1e-5;
  const DEFAULT_SOLDER = 0.1016;

  // Explicit per-rule object-kind read sets so incremental DRC runs only what
  // an edit can affect.
  const READS = Object.freeze({
    solderMaskSliver: Object.freeze(["pad", "via", "part"]),
    smtToCorner: Object.freeze(["track", "part", "pad"]),
    smtToPlane: Object.freeze(["track", "via", "part", "pad"]),
    smtNeckDown: Object.freeze(["track", "part", "pad"]),
    viaCount: Object.freeze(["via"]),
    assemblyTestpoint: Object.freeze(["via", "pad", "part"]),
    fabricationTestpointUsage: Object.freeze(["via", "pad", "part"]),
    assemblyTestpointUsage: Object.freeze(["via", "pad", "part"])
  });

  const kit = () => G.WaffleRules?.kit;
  const pairKey = (a, b) => Math.min(a, b) * 67108864 + Math.max(a, b);
  const dist2d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const boxGapExceeds = (a, b, need) =>
    a[0] - b[2] >= need || b[0] - a[2] >= need || a[1] - b[3] >= need || b[1] - a[3] >= need;

  function affectedTypes(kinds) {
    if (!kinds) return Object.keys(READS);
    const set = kinds instanceof Set ? kinds : new Set(kinds);
    return Object.keys(READS).filter(t => READS[t].some(k => set.has(k)));
  }

  // ------------------------------------------------------------------ 1. Solder Mask Sliver
  function checkSolderMaskSliver(doc, defs, ctx) {
    const K = kit(), R = ctx.R, geo = ctx.geo;
    const rules = R.byType.solderMaskSliver || [];
    if (!K || !rules.length) return 0;
    const reach = Math.max(0, ...rules.map(r => +r.min || 0));
    if (!(reach > 0)) return 0;
    const includeVias = rules.some(r => r.includeVias !== false);
    const openings = [];

    for (const p of geo.pads || []) {
      const sides = [p.span[0] === 0 ? 0 : null, p.span[1] === 127 ? 127 : null].filter(x => x != null);
      for (const side of sides) {
        const layer = side === 0 ? "Top" : "Bottom";
        const top = side === 0;
        const mask = R.first("solderMask", {...p, layer, span: [side, side]});
        const tent = p.item.tent?.[top ? "top" : "bottom"] ?? (Number.isFinite(p.item.maskExpansion) ? false : mask?.[top ? "tentTop" : "tentBottom"]);
        if (tent) continue;
        const expansion = Number.isFinite(p.item.maskExpansion) ? p.item.maskExpansion : (mask?.expansion ?? DEFAULT_SOLDER);
        const turn = (p.item.angle || 0) + (p.parent?.angle || 0);
        const shape = p.maskOnly ? (expansion > 0 ? {core: [p.at], radius: expansion} : null) : K.padCore(p.item, p.at, turn, expansion);
        if (!shape) continue;
        const ap = K.feature({...p, layer, span: [side, side]}, shape.core, shape.radius);
        openings.push({...ap, side, maskExpansion: expansion, isVia: false});
      }
    }

    if (includeVias) {
      const VS = G.WaffleViaStack;
      for (const v of geo.vias || []) {
        const i = v.item;
        const sides = [v.span[0] === 0 ? 0 : null, v.span[1] === 127 ? 127 : null].filter(x => x != null);
        for (const side of sides) {
          const layer = side === 0 ? "Top" : "Bottom";
          const top = side === 0;
          const mask = R.first("solderMask", {...v, layer, span: [side, side]});
          const explicitTent = i.tent?.[top ? "top" : "bottom"];
          const ruleTent = mask?.[top ? "tentTop" : "tentBottom"];
          // Vias are untented if explicitly untented (`tent: false`), given an explicit maskExpansion,
          // or when ruleTent is explicitly false (standard PCB default tents vias unless opened).
          const tent = explicitTent !== undefined ? explicitTent : (Number.isFinite(i.maskExpansion) ? false : (ruleTent !== undefined ? ruleTent : true));
          if (tent) continue;
          const landDia = VS?.padOn?.(i, layer)?.diameter ?? i.diameter;
          if (!(landDia > 0)) continue;
          const expansion = Number.isFinite(i.maskExpansion) ? i.maskExpansion : (mask?.expansion ?? DEFAULT_SOLDER);
          const radius = landDia / 2 + expansion;
          if (!(radius > 0)) continue;
          const ap = K.feature({...v, layer, span: [side, side]}, [v.at], radius);
          openings.push({...ap, side, maskExpansion: expansion, isVia: true});
        }
      }
    }

    if (openings.length < 2) return 0;
    const found = new Map();
    const best = (key, v) => {
      const prev = found.get(key);
      if (!prev || v.actual < prev.actual) found.set(key, v);
    };

    const candidates = K.pairs(openings, reach, (a, b) => {
      if (a.side !== b.side || a.obj === b.obj) return;
      const r = R.either("solderMaskSliver", a, b);
      if (!r || !(r.min > 0)) return;
      if ((a.isVia || b.isVia) && r.includeVias === false) return;
      if (boxGapExceeds(a.box, b.box, r.min)) return;
      const g = K.pieceGap(a, b, r.min);
      if (g.d <= EPS) {
        if (r.flagBridged === true) {
          best(pairKey(a.obj, b.obj), {
            r, id: a.id, otherId: b.id,
            title: a.label + " ↔ " + b.label + " (" + (a.side === 0 ? "Top" : "Bottom") + " mask)",
            what: "Solder mask bridge", actual: 0, required: r.min, limit: "min",
            at: g.at || a.at, otherAt: b.at,
            detail: "Solder mask openings overlap (gang relief); minimum web is " + r.min + " mm."
          });
        }
        return;
      }
      if (g.d + EPS >= r.min) return;
      best(pairKey(a.obj, b.obj), {
        r, id: a.id, otherId: b.id,
        title: a.label + " ↔ " + b.label + " (" + (a.side === 0 ? "Top" : "Bottom") + " mask)",
        what: "Solder mask sliver", actual: g.d, required: r.min, limit: "min",
        at: g.at || a.at, otherAt: b.at
      });
    });

    for (const {r, ...v} of found.values()) ctx.flag(r, v);
    return candidates;
  }

  // ------------------------------------------------------------------ SMD helper: tracks touching SMD pads
  function smdPadsOf(geo) {
    return (geo.pads || []).filter(p => p.ck === "smd" && !p.maskOnly && p.span[0] === p.span[1]);
  }

  function pointDistToPad(K, pt, pad, tol) {
    if (pt[0] + tol < pad.box[0] || pt[0] - tol > pad.box[2] || pt[1] + tol < pad.box[1] || pt[1] - tol > pad.box[3]) return Infinity;
    return K.pieceGap(K.feature({}, [pt], 0), pad, tol).d;
  }

  function segDistToPad(K, a, b, width, pad, tol) {
    const r = (width || 0) / 2;
    const f = K.feature({}, [a, b], r);
    if (boxGapExceeds(f.box, pad.box, tol)) return Infinity;
    return K.pieceGap(f, pad, tol).d;
  }

  // Build spatial index of track segments by layer+net for local SMD queries.
  function trackSegmentsByNetLayer(geo) {
    const map = new Map(); // net|layerIdx -> [{track, points, a, b, segIdx, width, box}]
    for (const t of geo.tracks || []) {
      if (!t.net || !Array.isArray(t.points) || t.points.length < 2) continue;
      const key = t.net + "\u0001" + t.span[0];
      let list = map.get(key);
      if (!list) map.set(key, list = []);
      const r = (t.width || 0) / 2;
      for (let i = 1; i < t.points.length; i++) {
        const a = t.points[i - 1], b = t.points[i];
        list.push({
          track: t, a, b, segIdx: i - 1, segCount: t.points.length - 1, width: t.width || 0,
          box: [Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r]
        });
      }
    }
    return map;
  }

  // Distance from the pad boundary to an external point `pt` along a straight ray
  // starting inside the pad (`insidePt` -> `pt`), via binary search on `pieceGap`.
  function exitDistFromPadEdge(K, insidePt, outsidePt, pad) {
    const total = dist2d(insidePt, outsidePt);
    if (total <= EPS) return 0;
    if (pointDistToPad(K, outsidePt, pad, EPS * 2) <= EPS * 2) return 0;
    let lo = 0, hi = 1;
    for (let iter = 0; iter < 18; iter++) {
      const mid = (lo + hi) * 0.5;
      const q = [insidePt[0] + (outsidePt[0] - insidePt[0]) * mid, insidePt[1] + (outsidePt[1] - insidePt[1]) * mid];
      if (pointDistToPad(K, q, pad, EPS * 2) <= EPS * 2) lo = mid;
      else hi = mid;
    }
    return total * (1 - hi);
  }

  function angleBetween(u, v) {
    const lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]);
    if (lu <= EPS || lv <= EPS) return 0;
    const dot = Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (lu * lv)));
    return Math.acos(dot) * (180 / Math.PI);
  }

  // ------------------------------------------------------------------ 2. SMT To Corner
  function checkSmtToCorner(doc, defs, ctx) {
    const K = kit(), R = ctx.R, geo = ctx.geo;
    const rules = R.byType.smtToCorner || [];
    if (!K || !rules.length) return 0;
    const smds = smdPadsOf(geo);
    if (!smds.length || !(geo.tracks || []).length) return 0;
    const segsByNL = trackSegmentsByNetLayer(geo);
    const flagged = new Set();
    let count = 0;

    for (const pad of smds) {
      if (!pad.net) continue;
      const r = R.first("smtToCorner", pad);
      if (!r) continue;
      const segs = segsByNL.get(pad.net + "\u0001" + pad.span[0]);
      if (!segs || !segs.length) continue;

      // Find segments starting/ending inside the pad and check their first bend.
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (boxGapExceeds(s.box, pad.box, EPS * 4)) continue;
        const aIn = pointDistToPad(K, s.a, pad, EPS * 2) <= EPS * 2;
        const bIn = pointDistToPad(K, s.b, pad, EPS * 2) <= EPS * 2;
        if (aIn === bIn) continue; // either completely inside or doesn't exit cleanly from an endpoint
        count++;
        const inPt = aIn ? s.a : s.b;
        const outPt = aIn ? s.b : s.a;
        const dir = [outPt[0] - inPt[0], outPt[1] - inPt[1]];

        // Look for a bend at `outPt`: either the next segment on the same polyline track
        // or another track segment on the same net/layer meeting `outPt` at an angle > 5 deg.
        let hasBend = false;
        let straightEnd = outPt;
        let currDir = dir;
        let currPt = outPt;
        const visited = new Set([i]);
        let guard = 0;
        while (guard++ < 16) {
          let continued = null;
          for (let j = 0; j < segs.length; j++) {
            if (visited.has(j)) continue;
            const o = segs[j];
            const atA = dist2d(o.a, currPt) <= Math.max(EPS * 4, (s.width + o.width) * 0.05);
            const atB = dist2d(o.b, currPt) <= Math.max(EPS * 4, (s.width + o.width) * 0.05);
            if (!atA && !atB) continue;
            const far = atA ? o.b : o.a;
            const oDir = [far[0] - currPt[0], far[1] - currPt[1]];
            const ang = angleBetween(currDir, oDir);
            if (ang > 5) {
              hasBend = true;
              break;
            }
            // Collinear continuation
            visited.add(j);
            continued = {far, oDir};
            break;
          }
          if (hasBend || !continued) break;
          straightEnd = continued.far;
          currPt = continued.far;
          currDir = continued.oDir;
        }
        if (!hasBend) continue;

        const exitDist = exitDistFromPadEdge(K, inPt, straightEnd, pad);
        const fKey = pad.id + ":" + (pad.padIndex ?? "") + ":" + s.track.id;
        if (flagged.has(fKey)) continue;
        if (r.min != null && exitDist + EPS < r.min) {
          flagged.add(fKey);
          ctx.flag(r, {
            id: s.track.id, otherId: pad.id,
            title: pad.label + " → corner on " + s.track.label,
            what: "SMD to corner", actual: exitDist, required: r.min, limit: "min",
            at: straightEnd, otherAt: pad.at
          });
        } else if (r.max != null && exitDist - EPS > r.max) {
          flagged.add(fKey);
          ctx.flag(r, {
            id: s.track.id, otherId: pad.id,
            title: pad.label + " → corner on " + s.track.label,
            what: "SMD to corner", actual: exitDist, required: r.max, limit: "max",
            at: straightEnd, otherAt: pad.at
          });
        }
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 3. SMT To Plane
  function checkSmtToPlane(doc, defs, ctx) {
    const K = kit(), R = ctx.R, geo = ctx.geo;
    const rules = R.byType.smtToPlane || [];
    if (!K || !rules.length) return 0;
    const smds = smdPadsOf(geo);
    if (!smds.length) return 0;

    // Group vias by net from the full board if scopeDoc is supplied (incremental safety).
    const fullDoc = ctx.scopeDoc || doc;
    const viasByNet = new Map();
    for (const item of fullDoc.items || []) {
      if (item.kind !== "via" || !item.net) continue;
      let list = viasByNet.get(item.net);
      if (!list) viasByNet.set(item.net, list = []);
      list.push(item);
    }
    const segsByNL = trackSegmentsByNetLayer(geo);
    let count = 0;

    for (const pad of smds) {
      if (!pad.net) continue;
      const r = R.first("smtToPlane", pad);
      if (!r || !(r.max >= 0)) continue;
      const netVias = viasByNet.get(pad.net);
      if (!netVias || !netVias.length) continue;
      count++;

      // Check if any via is directly on or touching the pad (distance = 0).
      let bestDirect = Infinity;
      let bestVia = null;
      for (const v of netVias) {
        const d = Math.max(0, pointDistToPad(K, [v.x, v.y], pad, r.max + 50) - (v.diameter || 0) / 2);
        if (d < bestDirect) { bestDirect = d; bestVia = v; }
      }
      if (bestDirect <= EPS) continue;

      // Measure routed distance along connected tracks on the pad's layer from pad to a via,
      // falling back to direct pad-to-via distance if tracks aren't fully routed on that layer.
      const segs = segsByNL.get(pad.net + "\u0001" + pad.span[0]) || [];
      let routedDist = Infinity;
      let reachedVia = null;
      if (segs.length) {
        // Simple Dijkstra over segment endpoints starting at endpoints touching the pad.
        const nodes = [];
        const nodeKey = p => Math.round(p[0] * 1000) + "," + Math.round(p[1] * 1000);
        const nodeIdx = new Map();
        const getNode = p => {
          const k = nodeKey(p);
          let idx = nodeIdx.get(k);
          if (idx === undefined) { idx = nodes.length; nodeIdx.set(k, idx); nodes.push({p, adj: []}); }
          return idx;
        };
        for (const s of segs) {
          const u = getNode(s.a), v = getNode(s.b), len = dist2d(s.a, s.b);
          nodes[u].adj.push([v, len]);
          nodes[v].adj.push([u, len]);
        }
        const distArr = new Float64Array(nodes.length).fill(Infinity);
        const visited = new Uint8Array(nodes.length);
        for (let i = 0; i < nodes.length; i++) {
          if (pointDistToPad(K, nodes[i].p, pad, EPS * 4) <= EPS * 4) distArr[i] = 0;
        }
        for (let step = 0; step < nodes.length; step++) {
          let u = -1, bestD = Infinity;
          for (let i = 0; i < nodes.length; i++) {
            if (!visited[i] && distArr[i] < bestD) { bestD = distArr[i]; u = i; }
          }
          if (u < 0) break;
          visited[u] = 1;
          for (const via of netVias) {
            const vr = (via.diameter || 0) / 2 + EPS * 4;
            if (dist2d(nodes[u].p, [via.x, via.y]) <= vr) {
              if (bestD < routedDist) { routedDist = bestD; reachedVia = via; }
            }
          }
          for (const [v, w] of nodes[u].adj) {
            if (bestD + w < distArr[v]) distArr[v] = bestD + w;
          }
        }
      }
      const actual = Number.isFinite(routedDist) ? routedDist : dist2d(pad.at, [bestVia.x, bestVia.y]);
      const targetVia = reachedVia || bestVia;
      if (actual - EPS > r.max) {
        ctx.flag(r, {
          id: pad.id, otherId: targetVia.id,
          title: pad.label + " → plane via",
          what: "SMD to plane", actual, required: r.max, limit: "max",
          at: pad.at, otherAt: [targetVia.x, targetVia.y]
        });
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 4. SMT Neck-Down
  function checkSmtNeckDown(doc, defs, ctx) {
    const K = kit(), R = ctx.R, geo = ctx.geo;
    const rules = R.byType.smtNeckDown || [];
    if (!K || !rules.length) return 0;
    const smds = smdPadsOf(geo);
    if (!smds.length || !(geo.tracks || []).length) return 0;
    const segsByNL = trackSegmentsByNetLayer(geo);
    const seen = new Set();
    let count = 0;

    for (const pad of smds) {
      if (!pad.net) continue;
      const r = R.first("smtNeckDown", pad);
      if (!r) continue;
      const padW = Math.min(pad.item.w || 0, pad.item.h || 0);
      if (!(padW > EPS)) continue;
      const segs = segsByNL.get(pad.net + "\u0001" + pad.span[0]);
      if (!segs || !segs.length) continue;

      for (const s of segs) {
        if (boxGapExceeds(s.box, pad.box, EPS * 4)) continue;
        if (segDistToPad(K, s.a, s.b, s.width, pad, EPS * 2) > EPS * 2) continue;
        const key = pad.id + ":" + (pad.padIndex ?? "") + ":" + s.track.id;
        if (seen.has(key)) continue;
        seen.add(key);
        count++;
        const pct = (s.width / padW) * 100;
        if (r.minPercent != null && pct + 1e-4 < r.minPercent) {
          ctx.flag(r, {
            id: s.track.id, otherId: pad.id,
            title: s.track.label + " entering " + pad.label,
            what: "SMD neck-down",
            actual: Math.round(pct * 100) / 100,
            required: r.minPercent,
            limit: "min",
            unit: "%",
            at: pad.at,
            detail: "Track width " + s.width.toFixed(4) + " mm is " + pct.toFixed(1) + "% of pad width " + padW.toFixed(4) + " mm (min " + r.minPercent + "%)."
          });
        } else if (r.maxPercent != null && pct - 1e-4 > r.maxPercent) {
          ctx.flag(r, {
            id: s.track.id, otherId: pad.id,
            title: s.track.label + " entering " + pad.label,
            what: "SMD neck-down",
            actual: Math.round(pct * 100) / 100,
            required: r.maxPercent,
            limit: "max",
            unit: "%",
            at: pad.at,
            detail: "Track width " + s.width.toFixed(4) + " mm is " + pct.toFixed(1) + "% of pad width " + padW.toFixed(4) + " mm (max " + r.maxPercent + "%)."
          });
        }
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 5. Via Count
  function checkViaCount(doc, defs, ctx) {
    const R = ctx.R;
    const rules = R.byType.viaCount || [];
    if (!rules.length) return 0;
    // If checking an incremental sub-document, inspect only the nets touched by
    // vias in `doc`, but count vias across `scopeDoc` so sub-board checks never undercount.
    const fullDoc = ctx.scopeDoc || doc;
    const touchedNets = ctx.scopeDoc && ctx.scopeDoc !== doc
      ? new Set((doc.items || []).filter(i => i.kind === "via" && i.net).map(i => i.net))
      : null;
    const byNet = new Map();
    for (const item of fullDoc.items || []) {
      if (item.kind !== "via" || !item.net) continue;
      if (touchedNets && !touchedNets.has(item.net)) continue;
      let list = byNet.get(item.net);
      if (!list) byNet.set(item.net, list = []);
      list.push(item);
    }
    let count = 0;
    for (const [net, vias] of byNet) {
      count++;
      const r = R.first("viaCount", {net, kind: "net", span: [0, 127]});
      if (!r) continue;
      if (vias.length > r.max) {
        const first = vias[0];
        ctx.flag(r, {
          id: first.id,
          title: "Net " + net + " (" + vias.length + " vias)",
          what: "Via count",
          actual: vias.length,
          required: r.max,
          limit: "max",
          at: [first.x, first.y],
          detail: "Net " + net + " has " + vias.length + " vias, exceeding the maximum of " + r.max + "."
        });
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 6. Assembly Testpoint Style
  function checkAssemblyTestpoint(doc, defs, ctx) {
    const R = ctx.R, K = kit();
    const rules = R.byType.assemblyTestpoint || [];
    if (!rules.length) return 0;
    const PCB = G.WafflePCBAppearance, VS = G.WaffleViaStack;
    const probes = [];
    for (const item of doc.items || []) {
      if (item.kind === "via" && item.assyTestpoint) {
        probes.push({id: item.id, item, parent: null, kind: "via", net: item.net || "", at: [item.x, item.y], label: "Via " + (item.net || item.id)});
      } else if (item.kind === "pad" && item.assyTestpoint) {
        probes.push({id: item.id, item, parent: null, kind: "pad", net: item.net || "", at: [item.x, item.y], label: "Pad " + (item.number || item.id)});
      } else if (item.kind === "part") {
        const fp = defs?.get?.(item.def)?.footprint;
        for (const p of fp?.pads || []) {
          const tag = item.padAssyTestpoints?.[p.number] ?? p.assyTestpoint;
          if (!tag) continue;
          const at = PCB?.padCenter ? PCB.padCenter(p, item) : [item.x + (p.x || 0), item.y + (p.y || 0)];
          probes.push({id: item.id, item: {...p, assyTestpoint: tag}, parent: item, kind: "pad", net: item.pinNets?.[p.number] || "", at, label: "Pad " + (item.ref || item.id) + "-" + (p.number || "?")});
        }
      }
    }
    let count = 0;
    const bySide = {Top: [], Bottom: []};
    for (const o of probes) {
      const i = o.item;
      for (const side of ["Top", "Bottom"]) {
        if (i.assyTestpoint !== side && i.assyTestpoint !== "Both") continue;
        count++;
        const idx = K ? K.copperIndex(side) : (side === "Top" ? 0 : 127);
        const r = R.first("assemblyTestpoint", {...o, layer: side, span: [idx, idx]});
        if (!r) continue;
        bySide[side].push({o, r});
        const loc = {id: o.id, title: o.label + " · " + side + " assembly testpoint", at: o.at};
        if (!r[side === "Top" ? "allowTop" : "allowBottom"]) {
          ctx.flag(r, {...loc, detail: "Assembly testpoint side " + side + " is disallowed"});
        }
        const land = o.kind === "via" ? (VS?.padOn?.(i, side) ?? {diameter: i.diameter, shape: i.shape || "round"}) : null;
        const size = land ? (land.shape === "round" ? land.diameter : null) : (i.w != null && i.h != null ? Math.min(i.w, i.h) : null);
        for (const [what, actual, min, max] of [["Land diameter", size, r.minSize, r.maxSize], ["Drill", i.drill || 0, r.minHole, r.maxHole]]) {
          if (!Number.isFinite(actual)) continue;
          if (min != null && actual + EPS < min) ctx.flag(r, {...loc, what, actual, required: min, limit: "min"});
          else if (max != null && actual - EPS > max) ctx.flag(r, {...loc, what, actual, required: max, limit: "max"});
        }
        if (r.grid > EPS) {
          const rx = Math.abs(o.at[0] - Math.round(o.at[0] / r.grid) * r.grid);
          const ry = Math.abs(o.at[1] - Math.round(o.at[1] / r.grid) * r.grid);
          if (rx > 1e-3 || ry > 1e-3) {
            ctx.flag(r, {...loc, what: "Testpoint grid", detail: "Assembly testpoint is off the " + r.grid + " mm probe grid"});
          }
        }
      }
    }
    // Probe-to-probe clearance on each side
    for (const side of ["Top", "Bottom"]) {
      const list = bySide[side];
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j];
          const req = Math.max(a.r.clearance || 0, b.r.clearance || 0);
          if (!(req > EPS)) continue;
          const d = dist2d(a.o.at, b.o.at);
          if (d + EPS < req) {
            const rule = (a.r.clearance || 0) >= (b.r.clearance || 0) ? a.r : b.r;
            ctx.flag(rule, {
              id: a.o.id, otherId: b.o.id,
              title: a.o.label + " ↔ " + b.o.label + " (" + side + " probe spacing)",
              what: "Assembly testpoint spacing", actual: d, required: req, limit: "min",
              at: a.o.at, otherAt: b.o.at
            });
          }
        }
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 7. Testpoint Usage (Fabrication & Assembly)
  function collectNetTestpoints(doc, defs, field, partMapField) {
    const PCB = G.WafflePCBAppearance;
    const nets = new Map(); // net -> {firstId, firstAt, top: n, bottom: n, total: n}
    const ensure = (net, id, at) => {
      let e = nets.get(net);
      if (!e) nets.set(net, e = {firstId: id, firstAt: at, top: 0, bottom: 0, total: 0});
      return e;
    };
    const recordTag = (e, tag) => {
      if (tag === "Top" || tag === "Both") e.top++;
      if (tag === "Bottom" || tag === "Both") e.bottom++;
      if (tag === "Top" || tag === "Bottom" || tag === "Both") e.total++;
    };
    for (const item of doc.items || []) {
      if (item.kind === "via" && item.net) {
        const e = ensure(item.net, item.id, [item.x, item.y]);
        if (item[field]) recordTag(e, item[field]);
      } else if (item.kind === "pad" && item.net) {
        const e = ensure(item.net, item.id, [item.x, item.y]);
        if (item[field]) recordTag(e, item[field]);
      } else if (item.kind === "part") {
        const fp = defs?.get?.(item.def)?.footprint;
        const padList = fp?.pads || [];
        for (const [pin, net] of Object.entries(item.pinNets || {})) {
          if (!net) continue;
          const p = padList.find(x => String(x.number) === String(pin));
          const at = p && PCB?.padCenter ? PCB.padCenter(p, item) : [item.x, item.y];
          const e = ensure(net, item.id, at);
          const tag = item[partMapField]?.[pin] ?? p?.[field];
          if (tag) recordTag(e, tag);
        }
      } else if (item.kind === "track" && item.net && item.points?.length) {
        ensure(item.net, item.id, item.points[0]);
      }
    }
    return nets;
  }

  function checkTestpointUsage(doc, defs, ctx, type, field, partMapField, label) {
    const R = ctx.R;
    const rules = R.byType[type] || [];
    if (!rules.length) return 0;
    const fullDoc = ctx.scopeDoc || doc;
    const nets = collectNetTestpoints(fullDoc, defs, field, partMapField);
    let count = 0;
    for (const [net, info] of nets) {
      const r = R.first(type, {net, kind: "net", span: [0, 127]});
      if (!r || !r.required) continue;
      count++;
      const allowedCount = (r.allowTop !== false ? info.top : 0) + (r.allowBottom !== false ? info.bottom : 0);
      const effective = Math.min(info.total, allowedCount);
      const need = r.minCount ?? 1;
      if (effective < need) {
        ctx.flag(r, {
          id: info.firstId,
          title: "Net " + net + " missing " + label + " testpoint",
          what: label + " testpoint usage",
          actual: effective,
          required: need,
          limit: "min",
          at: info.firstAt,
          detail: "Net " + net + " has " + effective + " valid " + label + " testpoint" + (effective === 1 ? "" : "s") + ", requires at least " + need + "."
        });
      } else if (r.singleSided && info.top > 0 && info.bottom > 0) {
        ctx.flag(r, {
          id: info.firstId,
          title: "Net " + net + " has " + label + " testpoints on both sides",
          what: label + " testpoint usage",
          at: info.firstAt,
          detail: "Single-sided testpoint rule requires all testpoints on one side."
        });
      }
    }
    return count;
  }

  // Unified DRC entry called from WaffleRules.drc().
  function drc(doc, defs, ctx) {
    let candidates = 0;
    if (ctx.active("solderMaskSliver")) candidates += checkSolderMaskSliver(doc, defs, ctx);
    if (ctx.active("smtToCorner")) candidates += checkSmtToCorner(doc, defs, ctx);
    if (ctx.active("smtToPlane")) candidates += checkSmtToPlane(doc, defs, ctx);
    if (ctx.active("smtNeckDown")) candidates += checkSmtNeckDown(doc, defs, ctx);
    if (ctx.active("viaCount")) candidates += checkViaCount(doc, defs, ctx);
    if (ctx.active("assemblyTestpoint")) candidates += checkAssemblyTestpoint(doc, defs, ctx);
    if (ctx.active("fabricationTestpointUsage")) candidates += checkTestpointUsage(doc, defs, ctx, "fabricationTestpointUsage", "fabTestpoint", "padFabTestpoints", "fabrication");
    if (ctx.active("assemblyTestpointUsage")) candidates += checkTestpointUsage(doc, defs, ctx, "assemblyTestpointUsage", "assyTestpoint", "padAssyTestpoints", "assembly");
    return candidates;
  }

  return Object.freeze({
    READS,
    affectedTypes,
    drc,
    checkSolderMaskSliver,
    checkSmtToCorner,
    checkSmtToPlane,
    checkSmtNeckDown,
    checkViaCount,
    checkAssemblyTestpoint,
    collectNetTestpoints
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleMoreRules;
