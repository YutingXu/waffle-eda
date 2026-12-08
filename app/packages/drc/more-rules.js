"use strict";
// Additional manufacturing, mask, SMT, via-count, and testpoint DRC checks.
// Every rule type's object-kind read list lives in WaffleRules.RULE_READS;
// shared testpoint collection & eligibility helpers are reused by WaffleTestpointManager.
globalThis.WaffleMoreRules = (() => {
  const G = globalThis;
  const TYPES = Object.freeze(["solderMaskSliver", "smtToCorner", "smtToPlane", "smtNeckDown", "viaCount", "assemblyTestpoint", "fabricationTestpointUsage", "assemblyTestpointUsage"]);
  const kit = () => G.WaffleRules?.kit;
  const EPS = () => kit()?.EPS ?? 1e-5;
  const DEFAULT_SOLDER = () => G.WaffleMaskOpenings?.DEFAULTS?.maskExpansion ?? 0.1016;
  const pairKey = (a, b) => Math.min(a, b) * 67108864 + Math.max(a, b);
  const dist2d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const r4 = v => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  const boxGapExceeds = (a, b, need) =>
    a[0] - b[2] >= need || b[0] - a[2] >= need || a[1] - b[3] >= need || b[1] - a[3] >= need;

  function affectedTypes(kinds) {
    return G.WaffleRules?.rulesReadingKinds ? G.WaffleRules.rulesReadingKinds(TYPES, kinds) : [...TYPES];
  }

  // ------------------------------------------------------------------ Shared Testpoint Collection & Eligibility
  function padSides(item, parent) {
    if (item?.holeOnly === true) return [];
    const PCB = G.WafflePCBAppearance;
    const layer = PCB?.padLayer ? PCB.padLayer(parent, item) : (item.layer || (item.drill > 0 ? "Multi" : parent?.layer || "Top"));
    if (layer === "Multi" || item.drill > 0) return ["Top", "Bottom"];
    return layer === "Top" || layer === "Bottom" ? [layer] : [];
  }

  function viaSides(item) {
    const VS = G.WaffleViaStack;
    const from = item.fromLayer || "Top", to = item.toLayer || "Bottom";
    const sides = [];
    const hasCopper = side => {
      if (!VS?.padOn) return true;
      const land = VS.padOn(item, side);
      return !(land && land.diameter <= 0);
    };
    if ((from === "Top" || to === "Top" || (!item.fromLayer && !item.toLayer)) && hasCopper("Top")) sides.push("Top");
    if ((from === "Bottom" || to === "Bottom" || (!item.fromLayer && !item.toLayer)) && hasCopper("Bottom")) sides.push("Bottom");
    return sides;
  }

  function tpSubject(cand, side) {
    const K = kit(), idx = K ? K.copperIndex(side) : (side === "Top" ? 0 : 127);
    if (cand.kind === "via") {
      return {id: cand.itemId, item: cand.item, kind: "via", net: cand.net, layer: side, span: [idx, idx], at: cand.at, drill: cand.drill};
    }
    const pad = cand.padItem || cand.item;
    return {
      id: cand.itemId, item: pad, parent: cand.parent, part: cand.parent,
      component: cand.parent?.ref || "", pin: cand.pin, kind: "pad",
      padKind: cand.drill > 0 ? "thru" : "smd", plated: pad?.plated !== false,
      net: cand.net, layer: side, span: [idx, idx], at: cand.at, drill: cand.drill
    };
  }

  function resolvePartFootprint(doc, defs, item) {
    const PCB = G.WafflePCBAppearance, A = G.Waffle;
    const def = PCB?.readDefinition?.(defs, item.def, doc, item) ?? defs?.get?.(item.def);
    return {def, fp: A?.resolveFootprint ? A.resolveFootprint(def, item) : def?.footprint};
  }

  function landSizeOnSide(cand, side) {
    const VS = G.WaffleViaStack, L = G.WaffleResolvedLand;
    if (cand.kind === "via") {
      const land = VS?.padOn?.(cand.item, side) ?? {diameter: cand.item.diameter, shape: cand.item.shape || "round"};
      return land.shape === "round" || !land.shape ? land.diameter : null;
    }
    const pad = cand.padItem || cand.item;
    const eff = pad.padStack && L?.effective ? L.effective(pad, side) : pad;
    return eff?.w > 0 && eff?.h > 0 ? Math.min(eff.w, eff.h) : null;
  }

  function isOffGrid(at, grid) {
    if (!(grid > EPS())) return false;
    return Math.abs(at[0] - Math.round(at[0] / grid) * grid) > 1e-3 ||
      Math.abs(at[1] - Math.round(at[1] / grid) * grid) > 1e-3;
  }

  function sideEligible(cand, side, rule) {
    if (!cand.sides.includes(side)) return false;
    if (side === "Top" && cand.tentTop) return false;
    if (side === "Bottom" && cand.tentBottom) return false;
    if (!rule) return true;
    if (side === "Top" && rule.allowTop === false) return false;
    if (side === "Bottom" && rule.allowBottom === false) return false;
    const size = landSizeOnSide(cand, side);
    const eps = EPS();
    if (size != null) {
      if (rule.minSize != null && size + eps < rule.minSize) return false;
      if (rule.maxSize != null && size - eps > rule.maxSize) return false;
    }
    if (rule.minHole != null && cand.drill + eps < rule.minHole) return false;
    if (rule.maxHole != null && cand.drill - eps > rule.maxHole) return false;
    if (isOffGrid(cand.at, rule.grid)) return false;
    return true;
  }

  // One board pass returning per-net testpoint info and candidate records, shared by
  // assemblyTestpoint, fabricationTestpointUsage, assemblyTestpointUsage, and WaffleTestpointManager.
  function collectTestpoints(doc, defs) {
    const PCB = G.WafflePCBAppearance, A = G.Waffle;
    const byNet = new Map();
    const probes = []; // every item with fab or assy assigned
    const ensure = (net, id, at) => {
      let e = byNet.get(net);
      if (!e) byNet.set(net, e = {net, firstId: id, firstAt: at, fab: [], assy: [], candidates: []});
      return e;
    };

    for (const item of doc.items || []) {
      if (item.kind === "via") {
        const VS = G.WaffleViaStack;
        const at = [item.x, item.y], sides = viaSides(item);
        const dia = VS?.padOn?.(item, sides[0] || "Top")?.diameter ?? item.diameter ?? 0;
        const cand = {
          kind: "via", itemId: item.id, item, padItem: null, parent: null, pin: null,
          label: "Via (" + r4(at[0]) + ", " + r4(at[1]) + ")", net: item.net || "",
          at, sides, diameter: dia, drill: item.drill || 0,
          fab: item.fabTestpoint || null, assy: item.assyTestpoint || null,
          isDedicatedTP: false,
          tentTop: !!item.tent?.top || !!VS?.covered?.(item, "Top"),
          tentBottom: !!item.tent?.bottom || !!VS?.covered?.(item, "Bottom")
        };
        if (cand.fab || cand.assy) probes.push(cand);
        if (item.net) {
          const e = ensure(item.net, item.id, at);
          e.candidates.push(cand);
          if (cand.fab) e.fab.push(cand);
          if (cand.assy) e.assy.push(cand);
        }
      } else if (item.kind === "pad") {
        const at = [item.x, item.y], sides = padSides(item, null);
        const cand = {
          kind: "pad", itemId: item.id, item, padItem: item, parent: null, pin: item.number || "1",
          label: "Pad " + (item.number || item.id), net: item.net || "",
          at, sides, diameter: Math.min(item.w || 0, item.h || 0), drill: item.drill || 0,
          fab: item.fabTestpoint || null, assy: item.assyTestpoint || null,
          isDedicatedTP: false, tentTop: !!item.tent?.top, tentBottom: !!item.tent?.bottom
        };
        if (cand.fab || cand.assy) probes.push(cand);
        if (item.net) {
          const e = ensure(item.net, item.id, at);
          e.candidates.push(cand);
          if (cand.fab) e.fab.push(cand);
          if (cand.assy) e.assy.push(cand);
        }
      } else if (item.kind === "part") {
        const {def, fp} = resolvePartFootprint(doc, defs, item);
        const isTP = /^TP\d*/i.test(item.ref || "") || /testpoint/i.test(fp?.name || def?.name || "");
        const padByNum = new Map();
        for (const p of fp?.pads || []) padByNum.set(String(p.number), p);
        const visitedPins = new Set();
        const addPartPad = (pin, p, net) => {
          const at = PCB?.padCenter ? PCB.padCenter(p, item) : (A?.world ? A.world([p.x || 0, p.y || 0], item) : [item.x + (p.x || 0), item.y + (p.y || 0)]);
          const fab = item.padFabTestpoints?.[pin] ?? p.fabTestpoint ?? null;
          const assy = item.padAssyTestpoints?.[pin] ?? p.assyTestpoint ?? null;
          const cand = {
            kind: "partPad", itemId: item.id, item, padItem: p, parent: item, pin: String(pin),
            label: (item.ref || item.id) + "." + pin, net: net || "",
            at, sides: padSides(p, item), diameter: Math.min(p.w || 0, p.h || 0), drill: p.drill || 0,
            fab, assy, isDedicatedTP: isTP, tentTop: !!p.tent?.top, tentBottom: !!p.tent?.bottom
          };
          if (cand.fab || cand.assy) probes.push(cand);
          if (net) {
            const e = ensure(net, item.id, at);
            e.candidates.push(cand);
            if (cand.fab) e.fab.push(cand);
            if (cand.assy) e.assy.push(cand);
          }
        };
        for (const [pin, net] of Object.entries(item.pinNets || {})) {
          visitedPins.add(String(pin));
          const p = padByNum.get(String(pin));
          if (p) addPartPad(pin, p, net);
          else if (net) ensure(net, item.id, [item.x, item.y]);
        }
        // Also capture probes explicitly assigned to unassigned pins
        for (const p of fp?.pads || []) {
          const pin = String(p.number);
          if (visitedPins.has(pin)) continue;
          if (item.padFabTestpoints?.[pin] || item.padAssyTestpoints?.[pin] || p.fabTestpoint || p.assyTestpoint) {
            addPartPad(pin, p, "");
          }
        }
      } else if (item.kind === "track" && item.net && item.points?.length) {
        ensure(item.net, item.id, item.points[0]);
      }
    }
    return {byNet, probes};
  }

  // ------------------------------------------------------------------ 1. Solder Mask Sliver
  function makeOpeningFeature(K, base, shape) {
    const clean = {...base, pieces: undefined};
    let f = K.feature(clean, shape.core, shape.radius);
    if (f && base.item && G.WaffleResolvedLand?.shape?.(base.item.shape, base.item.w, base.item.h) === "custom") {
      const pieces = G.WaffleRules?.fillPieces?.(shape.core);
      if (!pieces?.length) return null;
      const sub = pieces.map(core => K.feature(clean, core, 0));
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of sub) { x0 = Math.min(x0, q.box[0]); y0 = Math.min(y0, q.box[1]); x1 = Math.max(x1, q.box[2]); y1 = Math.max(y1, q.box[3]); }
      f = {...clean, box: [x0, y0, x1, y1], pieces: sub};
    }
    return f;
  }

  function checkSolderMaskSliver(doc, defs, ctx) {
    const K = kit(), R = ctx.R, geo = ctx.geo, eps = EPS(), defExp = DEFAULT_SOLDER();
    const rules = R.byType.solderMaskSliver || [];
    if (!K || !rules.length) return 0;
    const reach = Math.max(0, ...rules.map(r => +r.min || 0));
    if (!(reach > 0)) return 0;
    const includeVias = rules.some(r => r.includeVias !== false);
    const L = G.WaffleResolvedLand, VS = G.WaffleViaStack;
    const openings = [];

    for (const p of geo.pads || []) {
      const sides = [p.span[0] === 0 ? 0 : null, p.span[1] === 127 ? 127 : null].filter(x => x != null);
      for (const side of sides) {
        const layer = side === 0 ? "Top" : "Bottom", top = side === 0;
        const mask = R.first("solderMask", {...p, layer, span: [side, side]});
        const ownTent = p.item.tent?.[top ? "top" : "bottom"];
        const ruleTent = mask?.[top ? "tentTop" : "tentBottom"];
        const tent = typeof ownTent === "boolean" ? ownTent : (Number.isFinite(p.item.maskExpansion) ? false : ruleTent === true);
        if (tent) continue;
        const expansion = Number.isFinite(p.item.maskExpansion) ? p.item.maskExpansion : (mask?.expansion ?? defExp);
        const placed = L?.place ? L.place(p.item, p.parent) : {at: p.at, angle: (p.item.angle || 0) + (p.parent?.angle || 0), mirror: false};
        const shape = p.maskOnly ? (expansion > 0 ? {core: [placed.at], radius: expansion} : null) : K.padCore(p.item, placed.at, placed.angle, expansion, placed.mirror);
        if (!shape) continue;
        const ap = makeOpeningFeature(K, {...p, layer, span: [side, side]}, shape);
        if (ap) openings.push({...ap, side, isVia: false});
      }
    }

    if (includeVias) {
      for (const v of geo.vias || []) {
        const i = v.item;
        const sides = [v.span[0] === 0 ? 0 : null, v.span[1] === 127 ? 127 : null].filter(x => x != null);
        for (const side of sides) {
          const layer = side === 0 ? "Top" : "Bottom", sideKey = side === 0 ? "top" : "bottom";
          const mask = R.first("solderMask", {...v, layer, span: [side, side]});
          const viaOpen = VS?.maskOpening?.(i, sideKey, 0);
          if (viaOpen?.open === false) continue;
          const ownTent = i.tent?.[sideKey];
          const ruleTent = mask?.[side === 0 ? "tentTop" : "tentBottom"];
          // Respect explicit via opening/tenting, else explicit maskExpansion, else explicit boolean ruleTent, else tented by default.
          const tent = typeof ownTent === "boolean" ? ownTent
            : viaOpen?.open === true ? false
            : Number.isFinite(i.maskExpansion) ? false
            : typeof ruleTent === "boolean" ? ruleTent : true;
          if (tent) continue;
          const land = VS?.padOn?.(i, layer) ?? {diameter: i.diameter, shape: i.shape || "round"};
          const dia = viaOpen?.land || land.diameter;
          if (!(dia > 0)) continue;
          const expansion = Number.isFinite(i.maskExpansion) ? i.maskExpansion : (mask?.expansion ?? defExp);
          const shape = land.shape && land.shape !== "round"
            ? K.padCore({w: dia, h: dia, shape: land.shape}, v.at, 0, expansion)
            : (dia / 2 + expansion > 0 ? {core: [v.at], radius: dia / 2 + expansion} : null);
          if (!shape) continue;
          const ap = K.feature({...v, layer, span: [side, side], pieces: undefined}, shape.core, shape.radius);
          openings.push({...ap, side, isVia: true});
        }
      }
    }

    if (openings.length < 2) return 0;
    const found = new Map();
    const candidates = K.pairs(openings, reach, (a, b) => {
      if (a.side !== b.side || a.obj === b.obj) return;
      const r = R.either("solderMaskSliver", a, b);
      if (!r || !(r.min > 0)) return;
      if ((a.isVia || b.isVia) && r.includeVias === false) return;
      if (boxGapExceeds(a.box, b.box, r.min)) return;
      const g = K.pieceGap(a, b, r.min);
      const key = (a.side === 0 ? "T:" : "B:") + pairKey(a.obj, b.obj);
      const sideTitle = a.label + " ↔ " + b.label + " (" + (a.side === 0 ? "Top" : "Bottom") + " mask)";
      if (g.d <= eps) {
        if (r.flagBridged === true) {
          const prev = found.get(key);
          if (!prev || 0 < prev.actual) found.set(key, {
            r, id: a.id, otherId: b.id, title: sideTitle, what: "Solder mask bridge",
            actual: 0, required: r.min, limit: "min", at: g.at || a.at, otherAt: b.at,
            detail: "Solder mask openings overlap (gang relief); minimum web is " + r.min + " mm."
          });
        }
        return;
      }
      if (g.d + eps >= r.min) return;
      const prev = found.get(key);
      if (!prev || g.d < prev.actual) found.set(key, {
        r, id: a.id, otherId: b.id, title: sideTitle, what: "Solder mask sliver",
        actual: g.d, required: r.min, limit: "min", at: g.at || a.at, otherAt: b.at
      });
    });

    for (const {r, ...v} of found.values()) ctx.flag(r, v);
    return candidates;
  }

  // ------------------------------------------------------------------ Shared SMD & Track Helpers
  function pointDistToPad(K, pt, pad, tol) {
    if (Number.isFinite(tol) && (pt[0] + tol < pad.box[0] || pt[0] - tol > pad.box[2] || pt[1] + tol < pad.box[1] || pt[1] - tol > pad.box[3])) return Infinity;
    return K.pieceGap(K.feature({}, [pt], 0), pad, Number.isFinite(tol) ? tol : Infinity).d;
  }

  function segDistToPad(K, a, b, width, pad, tol) {
    const f = K.feature({}, [a, b], (width || 0) / 2);
    if (boxGapExceeds(f.box, pad.box, tol)) return Infinity;
    return K.pieceGap(f, pad, tol).d;
  }

  function buildTrackSegments(tracks, copperIndexFn) {
    const map = new Map();
    for (const t of tracks || []) {
      const net = t.net, pts = t.points;
      if (!net || !Array.isArray(pts) || pts.length < 2) continue;
      const layerIdx = t.span ? t.span[0] : copperIndexFn(t.layer || "Top");
      if (layerIdx == null) continue;
      const key = net + "\u0001" + layerIdx;
      let list = map.get(key);
      if (!list) map.set(key, list = []);
      const r = (t.width || 0) / 2;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        list.push({
          track: t, a, b, width: t.width || 0,
          box: [Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + r]
        });
      }
    }
    return map;
  }

  function exitDistFromPadEdge(K, insidePt, outsidePt, pad) {
    const eps = EPS(), total = dist2d(insidePt, outsidePt);
    if (total <= eps || pointDistToPad(K, outsidePt, pad, eps * 2) <= eps * 2) return 0;
    let lo = 0, hi = 1;
    for (let iter = 0; iter < 18; iter++) {
      const mid = (lo + hi) * 0.5;
      const q = [insidePt[0] + (outsidePt[0] - insidePt[0]) * mid, insidePt[1] + (outsidePt[1] - insidePt[1]) * mid];
      if (pointDistToPad(K, q, pad, eps * 2) <= eps * 2) lo = mid;
      else hi = mid;
    }
    return total * (1 - hi);
  }

  function angleBetween(u, v) {
    const lu = Math.hypot(u[0], u[1]), lv = Math.hypot(v[0], v[1]);
    if (lu <= EPS() || lv <= EPS()) return 0;
    return Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1]) / (lu * lv)))) * (180 / Math.PI);
  }

  function ptSegDist(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  }

  // ------------------------------------------------------------------ 2. SMT To Corner
  function isOnPadBoundary(K, pt, pad, eps) {
    const step = eps * 6;
    return pointDistToPad(K, [pt[0] + step, pt[1]], pad, eps * 2) > eps * 2 ||
      pointDistToPad(K, [pt[0] - step, pt[1]], pad, eps * 2) > eps * 2 ||
      pointDistToPad(K, [pt[0], pt[1] + step], pad, eps * 2) > eps * 2 ||
      pointDistToPad(K, [pt[0], pt[1] - step], pad, eps * 2) > eps * 2;
  }

  function closestPointOnSeg(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    return [a[0] + t * dx, a[1] + t * dy];
  }

  function checkSmtToCorner(ctx, shared) {
    const K = kit(), R = ctx.R, eps = EPS();
    if (!K || !(R.byType.smtToCorner || []).length) return 0;
    const smds = shared.smds(), segsByNL = shared.segsByNL();
    if (!smds.length) return 0;
    const flagged = new Set();
    let count = 0;

    function traceExit(pad, r, segs, segIdx, inPt, outPt) {
      const s = segs[segIdx];
      let currDir = [outPt[0] - inPt[0], outPt[1] - inPt[1]];
      if (Math.hypot(currDir[0], currDir[1]) <= eps) return;
      count++;

      // Detect bend right on the pad boundary (exitDist = 0): an interior segment meets `inPt` at >5°.
      let edgeBend = false;
      if (isOnPadBoundary(K, inPt, pad, eps)) {
        for (let j = 0; j < segs.length; j++) {
          if (j === segIdx) continue;
          const o = segs[j], tol = Math.max(eps * 4, (s.width + o.width) * 0.05);
          const atA = dist2d(o.a, inPt) <= tol, atB = dist2d(o.b, inPt) <= tol;
          if (!atA && !atB) continue;
          const other = atA ? o.b : o.a;
          const inDir = [inPt[0] - other[0], inPt[1] - other[1]];
          if (Math.hypot(inDir[0], inDir[1]) > eps && angleBetween(inDir, currDir) > 5) { edgeBend = true; break; }
        }
      }

      let hasBend = edgeBend, straightEnd = edgeBend ? inPt : outPt;
      let exitDist = edgeBend ? 0 : exitDistFromPadEdge(K, inPt, outPt, pad);

      if (!edgeBend) {
        let currPt = outPt;
        const visited = new Set([segIdx]);
        for (let guard = 0; guard < 16; guard++) {
          let collinear = null;
          for (let j = 0; j < segs.length; j++) {
            if (visited.has(j)) continue;
            const o = segs[j], tol = Math.max(eps * 4, (s.width + o.width) * 0.05);
            const atA = dist2d(o.a, currPt) <= tol, atB = dist2d(o.b, currPt) <= tol;
            if (!atA && !atB) continue;
            const far = atA ? o.b : o.a;
            const oDir = [far[0] - currPt[0], far[1] - currPt[1]];
            const oLen = Math.hypot(oDir[0], oDir[1]);
            if (oLen <= eps) { visited.add(j); continue; } // ignore degenerate zero-length segments
            if (angleBetween(currDir, oDir) > 5) { hasBend = true; break; }
            if (!collinear) collinear = {j, far, oDir, oLen};
          }
          if (hasBend || !collinear) break;
          visited.add(collinear.j);
          exitDist += collinear.oLen;
          straightEnd = currPt = collinear.far;
          currDir = collinear.oDir;
        }
      }
      if (!hasBend) return;

      const fKey = pad.obj + ":" + s.track.id;
      if (flagged.has(fKey)) return;
      const low = r.min != null && exitDist + eps < r.min;
      const high = !low && r.max != null && exitDist - eps > r.max;
      if (low || high) {
        flagged.add(fKey);
        ctx.flag(r, {
          id: s.track.id, otherId: pad.id,
          title: pad.label + " → corner on " + s.track.label,
          what: "SMD to corner", actual: exitDist, required: low ? r.min : r.max, limit: low ? "min" : "max",
          at: straightEnd, otherAt: pad.at
        });
      }
    }

    for (const pad of smds) {
      if (!pad.net) continue;
      const r = R.first("smtToCorner", pad);
      if (!r) continue;
      const segs = segsByNL.get(pad.net + "\u0001" + pad.span[0]);
      if (!segs?.length) continue;

      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (boxGapExceeds(s.box, pad.box, eps * 4)) continue;
        const aIn = pointDistToPad(K, s.a, pad, eps * 2) <= eps * 2;
        const bIn = pointDistToPad(K, s.b, pad, eps * 2) <= eps * 2;
        if (aIn && bIn) continue;
        if (aIn !== bIn) {
          traceExit(pad, r, segs, i, aIn ? s.a : s.b, aIn ? s.b : s.a);
        } else if (segDistToPad(K, s.a, s.b, 0, pad, eps * 2) <= eps * 2) {
          // Track passes straight through the pad without a vertex inside it.
          const mid = closestPointOnSeg(pad.at, s.a, s.b);
          if (pointDistToPad(K, mid, pad, eps * 2) <= eps * 2) {
            traceExit(pad, r, segs, i, mid, s.a);
            traceExit(pad, r, segs, i, mid, s.b);
          }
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

    const fullDoc = ctx.scopeDoc || doc;
    const viasByNet = new Map();
    for (const item of fullDoc.items || []) {
      if (item.kind !== "via" || !item.net) continue;
      const sp = K.layerSpan(item, null);
      if (!sp) continue;
      let list = viasByNet.get(item.net);
      if (!list) viasByNet.set(item.net, list = []);
      list.push({item, span: sp});
    }
    const fullSegsByNL = fullDoc === doc ? shared.segsByNL()
      : buildTrackSegments((fullDoc.items || []).filter(i => i.kind === "track"), K.copperIndex);

    // Cache one multi-source Dijkstra from all valid vias per (net, layer) so large
    // power/ground nets are solved ONCE instead of once per SMD pad.
    const graphCache = new Map();
    function routedGraph(net, layerIdx, layerName, netVias) {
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
        nodes[u].adj.push([v, len]);
        nodes[v].adj.push([u, len]);
        edges.push({u, v, s});
      }
      const distArr = new Float64Array(nodes.length).fill(Infinity);
      const viaAt = new Array(nodes.length).fill(null);
      const visited = new Uint8Array(nodes.length);
      for (let i = 0; i < nodes.length; i++) {
        for (const {item: via, dia} of netVias) {
          if (dist2d(nodes[i].p, [via.x, via.y]) <= dia / 2 + eps * 4) { distArr[i] = 0; viaAt[i] = via; break; }
        }
      }
      // Seed endpoints of segments that pass through a via mid-segment.
      for (const {u, v, s} of edges) {
        for (const {item: via, dia} of netVias) {
          if (ptSegDist([via.x, via.y], s.a, s.b) <= dia / 2 + s.width / 2 + eps * 4) {
            const du = dist2d(nodes[u].p, [via.x, via.y]), dv = dist2d(nodes[v].p, [via.x, via.y]);
            if (du < distArr[u]) { distArr[u] = du; viaAt[u] = via; }
            if (dv < distArr[v]) { distArr[v] = dv; viaAt[v] = via; }
          }
        }
      }
      for (let step = 0; step < nodes.length; step++) {
        let u = -1, bestD = Infinity;
        for (let i = 0; i < nodes.length; i++) if (!visited[i] && distArr[i] < bestD) { bestD = distArr[i]; u = i; }
        if (u < 0) break;
        visited[u] = 1;
        for (const [v, w] of nodes[u].adj) {
          if (bestD + w < distArr[v]) { distArr[v] = bestD + w; viaAt[v] = viaAt[u]; }
        }
      }
      const g = {nodes, edges, distArr, viaAt};
      graphCache.set(key, g);
      return g;
    }

    let count = 0;
    for (const pad of smds) {
      if (!pad.net) continue;
      const r = R.first("smtToPlane", pad);
      if (!r || !(r.max >= 0)) continue;
      const layerIdx = pad.span[0], layerName = pad.layer || (layerIdx === 0 ? "Top" : layerIdx === 127 ? "Bottom" : "Inner " + layerIdx);
      const netVias = [];
      for (const v of viasByNet.get(pad.net) || []) {
        if (v.span[0] > layerIdx || layerIdx > v.span[1]) continue;
        const dia = VS?.padOn?.(v.item, layerName)?.diameter ?? v.item.diameter ?? 0;
        if (!(dia > 0)) continue; // skip back-drilled vias with no copper on this layer
        netVias.push({item: v.item, dia});
      }
      if (!netVias.length) continue;
      count++;

      let bestDirect = Infinity, bestVia = netVias[0].item, bestCenterDist = Infinity;
      for (const {item: v, dia} of netVias) {
        const cd = dist2d(pad.at, [v.x, v.y]);
        if (cd < bestCenterDist) { bestCenterDist = cd; bestVia = v; }
        const edge = Math.max(0, pointDistToPad(K, [v.x, v.y], pad, r.max + dia) - dia / 2);
        if (edge < bestDirect) bestDirect = edge;
      }
      if (bestDirect <= eps) continue;

      let routedDist = Infinity, reachedVia = null;
      const g = routedGraph(pad.net, layerIdx, layerName, netVias);
      if (g) {
        for (let i = 0; i < g.nodes.length; i++) {
          if (g.distArr[i] < routedDist && pointDistToPad(K, g.nodes[i].p, pad, eps * 4) <= eps * 4) {
            routedDist = g.distArr[i];
            reachedVia = g.viaAt[i];
          }
        }
        // Also catch tracks crossing the SMD pad mid-segment without a vertex inside it.
        for (const {u, v, s} of g.edges) {
          if (boxGapExceeds(s.box, pad.box, eps * 4)) continue;
          if (segDistToPad(K, s.a, s.b, 0, pad, eps * 2) > eps * 2) continue;
          const mid = closestPointOnSeg(pad.at, s.a, s.b);
          const du = g.distArr[u] + dist2d(s.a, mid), dv = g.distArr[v] + dist2d(s.b, mid);
          if (du < routedDist) { routedDist = du; reachedVia = g.viaAt[u]; }
          if (dv < routedDist) { routedDist = dv; reachedVia = g.viaAt[v]; }
        }
      }
      const actual = Number.isFinite(routedDist) ? routedDist : bestCenterDist;
      const targetVia = reachedVia || bestVia;
      if (actual - eps > r.max) {
        ctx.flag(r, {
          id: pad.id, otherId: targetVia.id,
          title: pad.label + " → plane via", what: "SMD to plane",
          actual, required: r.max, limit: "max", at: pad.at, otherAt: [targetVia.x, targetVia.y]
        });
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 4. SMT Neck-Down
  function padEntryWidth(pad, seg) {
    const w = pad.item.w || 0, h = pad.item.h || 0;
    if (Math.abs(w - h) <= EPS()) return w;
    const dx = seg.b[0] - seg.a[0], dy = seg.b[1] - seg.a[1];
    if (Math.hypot(dx, dy) <= EPS()) return Math.min(w, h);
    const placed = G.WaffleResolvedLand?.place?.(pad.item, pad.parent);
    const rad = ((placed?.angle ?? ((pad.item.angle || 0) + (pad.parent?.angle || 0))) * Math.PI) / 180;
    const c = Math.cos(rad), s = Math.sin(rad);
    // Project segment direction into pad-local axes; width of entry edge is perpendicular dimension.
    const lx = Math.abs(dx * c + dy * s), ly = Math.abs(-dx * s + dy * c);
    return lx >= ly ? h : w;
  }

  function checkSmtNeckDown(ctx, shared) {
    const K = kit(), R = ctx.R, eps = EPS();
    if (!K || !(R.byType.smtNeckDown || []).length) return 0;
    const smds = shared.smds(), segsByNL = shared.segsByNL();
    if (!smds.length) return 0;
    const seen = new Set();
    let count = 0;

    for (const pad of smds) {
      if (!pad.net) continue;
      const r = R.first("smtNeckDown", pad);
      if (!r) continue;
      const segs = segsByNL.get(pad.net + "\u0001" + pad.span[0]);
      if (!segs?.length) continue;

      for (const s of segs) {
        if (!(s.width > eps) || boxGapExceeds(s.box, pad.box, eps * 4)) continue;
        // Skip wholly-interior stubs so only the actual exiting segment determines pad entry edge.
        if (pointDistToPad(K, s.a, pad, eps * 2) <= eps * 2 && pointDistToPad(K, s.b, pad, eps * 2) <= eps * 2) continue;
        // Require track centerline to actually intersect the pad (avoids flagging parallel grazing tracks).
        if (segDistToPad(K, s.a, s.b, 0, pad, eps * 2) > eps * 2) continue;
        const key = pad.obj + ":" + s.track.id;
        if (seen.has(key)) continue;
        seen.add(key);
        const padW = padEntryWidth(pad, s);
        if (!(padW > eps)) continue;
        count++;
        const pct = (s.width / padW) * 100;
        const low = r.minPercent != null && pct + 1e-4 < r.minPercent;
        const high = !low && r.maxPercent != null && pct - 1e-4 > r.maxPercent;
        if (low || high) {
          const req = low ? r.minPercent : r.maxPercent;
          ctx.flag(r, {
            id: s.track.id, otherId: pad.id,
            title: s.track.label + " entering " + pad.label,
            what: "SMD neck-down", actual: Math.round(pct * 100) / 100, required: req,
            limit: low ? "min" : "max", unit: "%", at: pad.at,
            detail: "Track width " + s.width.toFixed(4) + " mm is " + pct.toFixed(1) + "% of pad width " + padW.toFixed(4) + " mm (" + (low ? "min " : "max ") + req + "%)."
          });
        }
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 5. Via Count
  function checkViaCount(doc, ctx) {
    const R = ctx.R;
    if (!(R.byType.viaCount || []).length) return 0;
    const fullDoc = ctx.scopeDoc || doc;
    const byNet = new Map();
    for (const item of fullDoc.items || []) {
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
        const first = vias[0];
        ctx.flag(r, {
          id: first.id, title: "Net " + net + " (" + vias.length + " vias)", what: "Via count",
          actual: vias.length, required: r.max, limit: "max", at: [first.x, first.y],
          detail: "Net " + net + " has " + vias.length + " vias, exceeding the maximum of " + r.max + "."
        });
      }
    }
    return count;
  }

  // ------------------------------------------------------------------ 6. Assembly Testpoint Style & 7. Usage
  function checkAssemblyTestpoint(ctx, shared) {
    const R = ctx.R, K = kit(), eps = EPS();
    if (!(R.byType.assemblyTestpoint || []).length) return 0;
    const {probes} = shared.testpoints();
    let count = 0;
    const bySide = {Top: [], Bottom: []};

    for (const c of probes) {
      if (!c.assy) continue;
      for (const side of ["Top", "Bottom"]) {
        if (c.assy !== side && c.assy !== "Both") continue;
        count++;
        const r = R.first("assemblyTestpoint", tpSubject(c, side));
        if (!r) continue;
        bySide[side].push({c, r});
        const loc = {id: c.itemId, title: c.label + " · " + side + " assembly testpoint", at: c.at};
        if (!c.sides.includes(side)) ctx.flag(r, {...loc, detail: "Object has no copper land on " + side + " side"});
        if ((side === "Top" && c.tentTop) || (side === "Bottom" && c.tentBottom)) ctx.flag(r, {...loc, detail: "Assembly testpoint is tented or covered on " + side + " side"});
        if (!r[side === "Top" ? "allowTop" : "allowBottom"]) ctx.flag(r, {...loc, detail: "Assembly testpoint side " + side + " is disallowed"});
        const size = landSizeOnSide(c, side);
        for (const [what, actual, min, max] of [["Land diameter", size, r.minSize, r.maxSize], ["Drill", c.drill, r.minHole, r.maxHole]]) {
          if (!Number.isFinite(actual)) continue;
          if (min != null && actual + eps < min) ctx.flag(r, {...loc, what, actual, required: min, limit: "min"});
          else if (max != null && actual - eps > max) ctx.flag(r, {...loc, what, actual, required: max, limit: "max"});
        }
        if (isOffGrid(c.at, r.grid)) ctx.flag(r, {...loc, what: "Testpoint grid", detail: "Assembly testpoint is off the " + r.grid + " mm probe grid"});
      }
    }

    for (const side of ["Top", "Bottom"]) {
      const list = bySide[side];
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i], b = list[j], req = Math.max(a.r.clearance || 0, b.r.clearance || 0);
          if (!(req > eps)) continue;
          const d = dist2d(a.c.at, b.c.at);
          if (d + eps < req) {
            const rule = (a.r.clearance || 0) >= (b.r.clearance || 0) ? a.r : b.r;
            ctx.flag(rule, {
              id: a.c.itemId, otherId: b.c.itemId,
              title: a.c.label + " ↔ " + b.c.label + " (" + side + " probe spacing)",
              what: "Assembly testpoint spacing", actual: d, required: req, limit: "min",
              at: a.c.at, otherAt: b.c.at
            });
          }
        }
      }
    }
    return count;
  }

  function checkTestpointUsage(ctx, shared, type, prop, label) {
    const R = ctx.R;
    if (!(R.byType[type] || []).length) return 0;
    const {byNet} = shared.testpoints();
    let count = 0;
    for (const [net, info] of byNet) {
      const r = R.first(type, {kind: "net", name: net, net, span: [0, 127]});
      if (!r || !r.required) continue;
      count++;
      let top = 0, bottom = 0, validTotal = 0;
      for (const c of info[prop]) {
        const tag = c[prop];
        const onTop = (tag === "Top" || tag === "Both") && c.sides.includes("Top");
        const onBot = (tag === "Bottom" || tag === "Both") && c.sides.includes("Bottom");
        if (onTop) top++;
        if (onBot) bottom++;
        if ((onTop && r.allowTop !== false) || (onBot && r.allowBottom !== false)) validTotal++;
      }
      const need = r.minCount ?? 1;
      if (validTotal < need) {
        ctx.flag(r, {
          id: info.firstId, title: "Net " + net + " missing " + label + " testpoint", what: label + " testpoint usage",
          actual: validTotal, required: need, limit: "min", at: info.firstAt,
          detail: "Net " + net + " has " + validTotal + " valid " + label + " testpoint" + (validTotal === 1 ? "" : "s") + ", requires at least " + need + "."
        });
      } else if (r.singleSided && top > 0 && bottom > 0) {
        ctx.flag(r, {
          id: info.firstId, title: "Net " + net + " has " + label + " testpoints on both sides",
          what: label + " testpoint usage", at: info.firstAt,
          detail: "Single-sided testpoint rule requires all testpoints on one side."
        });
      }
    }
    return count;
  }

  // Unified DRC entry called from WaffleRules.drc(). Caches shared board indexes per pass.
  function drc(doc, defs, ctx) {
    const K = kit();
    let smdCache = null, segCache = null, tpCache = null;
    const shared = {
      smds: () => smdCache ??= (ctx.geo?.pads || []).filter(p => p.ck === "smd" && !p.maskOnly && p.span[0] === p.span[1]),
      segsByNL: () => segCache ??= buildTrackSegments(ctx.geo?.tracks || [], K.copperIndex),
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
    return candidates;
  }

  return Object.freeze({
    affectedTypes,
    drc,
    collectTestpoints,
    tpSubject,
    sideEligible,
    landSizeOnSide
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleMoreRules;
