"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (typeof require === "function") {
  if (!globalThis.WaffleGeometry) require("../../shared/geometry-graphics/geometry.js");
  if (!globalThis.WaffleStackup) require("../pcb-stackup/stackup.js");
  if (!globalThis.WaffleViaStack) require("../pcb-stackup/viastack.js");
  if (!globalThis.WaffleGeometryMaterial) require("../../kernel/geometry/geometry-material.js");
}
// 3D measurement snapping, inner copper layers, and plated through-hole / via barrels
// for Waffle's 3D view (view3d.js). Pure, DOM-free geometry & snapping builders.
//
// Coordinate convention (matches WaffleSTEP and Waffle3D):
//   - Board 2D coordinates are (x, y) in mm, Y down.
//   - 3D model coordinates are (x, -y, z) in mm, Y up, Z up.
//   - Substrate bottom face is z = 0; substrate top face is z = substrateThickness.
//   - Top copper sits at [t, t + tTop]; Bottom copper sits at [-tBot, 0];
//     Inner 1..N sit strictly inside (0, t) at their physical stackup Z ranges.
globalThis.WaffleView3DMeasureLayers = (() => {
  const TAU = Math.PI * 2, D2R = Math.PI / 180, EPS = 1e-9;
  const DEFAULT_BOARD_THICKNESS = 1.6, DEFAULT_COPPER_THICKNESS = 0.035;
  const DEFAULT_BARREL_WALL = 0.025;
  const IDENTITY = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  // Distinct warm metallic copper hues for inner layers so adjacent planes/signals
  // remain visually distinguishable through translucent substrate / X-ray views.
  const COPPER_BASE = [0.83, 0.68, 0.32];
  const BARREL_COPPER = [0.88, 0.66, 0.30];
  const BACKDRILL_BORE_COLOR = [0.30, 0.27, 0.21];
  const INNER_COPPER_PALETTE = [
    [0.86, 0.56, 0.26], // Inner 1: warm copper-amber
    [0.78, 0.72, 0.30], // Inner 2: brass-gold
    [0.85, 0.46, 0.34], // Inner 3: rose copper
    [0.56, 0.76, 0.50], // Inner 4: patinated bronze-green
    [0.52, 0.72, 0.84], // Inner 5: cool metallic cyan-copper
    [0.76, 0.56, 0.82], // Inner 6: violet-copper
    [0.88, 0.64, 0.42], // Inner 7: light bronze
    [0.64, 0.78, 0.68]  // Inner 8: sage copper
  ];

  const now = () => globalThis.performance?.now ? performance.now() : Date.now();
  const round = (v, d = 6) => Number(v.toFixed(d)) + 0;
  const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const len3 = a => Math.hypot(a[0], a[1], a[2]);
  const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

  function hexToRgb(hex, fallback) {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return fallback;
    const h = m[1].length === 3 ? m[1].replace(/./g, c => c + c) : m[1];
    return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
  }
  function copperIndex(key) {
    const fn = globalThis.WaffleStackup?.copperIndex;
    if (fn) return fn(key);
    if (key === "Top") return 0;
    if (key === "Bottom") return 127;
    const m = /^Inner ([1-9]\d?|1[01]\d|12[0-6])$/.exec(key || "");
    return m ? Number(m[1]) : -1;
  }
  const isCopperKey = k => copperIndex(k) >= 0;
  const isInnerKey = k => { const i = copperIndex(k); return i > 0 && i < 127; };
  const byCopperOrder = (a, b) => copperIndex(a) - copperIndex(b);

  function defsOf(project, defs) {
    if (defs instanceof Map) return defs;
    return new Map((project?.library || []).map(d => [d.id, d]));
  }
  function padCenter2D(pad, parent) {
    const PCB = globalThis.WafflePCBAppearance;
    if (PCB?.padCenter) return PCB.padCenter(pad, parent);
    const pt = [pad.x || 0, pad.y || 0];
    if (!parent) return pt;
    if (globalThis.Waffle?.world) return globalThis.Waffle.world(pt, parent);
    const a = (parent.angle || 0) * D2R, c = Math.cos(a), s = Math.sin(a);
    const lx = parent.mirror ? -pt[0] : pt[0], ly = pt[1];
    return [lx * c - ly * s + (parent.x || 0), lx * s + ly * c + (parent.y || 0)];
  }
  function padTurnDeg(pad, parent) {
    const PCB = globalThis.WafflePCBAppearance;
    if (PCB?.padTurn) return PCB.padTurn(pad, parent);
    return (parent?.angle || 0) + (parent?.mirror ? -(pad.angle || 0) : (pad.angle || 0));
  }
  function padDrillCore2D(pad, parent, center) {
    const PCB = globalThis.WafflePCBAppearance;
    if (PCB?.padDrillCore) return PCB.padDrillCore(pad, parent, center);
    const half = ((pad.slotLength || 0) - (pad.drill || 0)) / 2;
    if (!(half > 1e-6)) return [center];
    const angle = (padTurnDeg(pad, parent) + (parent?.mirror ? -(pad.slotAngle || 0) : (pad.slotAngle || 0))) * D2R;
    const dx = Math.cos(angle) * half, dy = Math.sin(angle) * half;
    return [[center[0] - dx, center[1] - dy], [center[0] + dx, center[1] + dy]];
  }
  function padIsPlated(pad, parent) {
    if (!(pad?.drill > 0)) return false;
    if (pad.kind === "via") return true;
    const PCB = globalThis.WafflePCBAppearance;
    if (PCB?.padPlated) return PCB.padPlated(pad, parent);
    if (pad.plated === false) return false;
    const layer = pad.layer || (parent ? "Multi" : "Top");
    if (layer === "Mechanical" || /^Mechanical\b/i.test(layer)) return false;
    const minDim = Math.min(pad.w ?? pad.diameter ?? Infinity, pad.h ?? pad.diameter ?? Infinity);
    if (Number.isFinite(minDim) && pad.drill >= minDim - 1e-6) return false;
    return true;
  }
  function padEffectiveLayer(pad, parent) {
    return WaffleLayers.padLayer(parent, pad);
  }
  function readFootprint(defs, part, doc) {
    const PCB = globalThis.WafflePCBAppearance;
    const def = PCB?.readDefinition ? PCB.readDefinition(defs, part.def, doc, part) : defs?.get?.(part.def);
    return globalThis.Waffle?.resolveFootprint ? globalThis.Waffle.resolveFootprint(def, part) : (def?.footprint || null);
  }

  // ---------------------------------------------------------------------------
  // 1. Stackup Z Elevations
  // ---------------------------------------------------------------------------
  function discoverCopperKeys(doc, defs, extraKeys) {
    const set = new Set(["Top", "Bottom"]);
    const see = k => { if (isCopperKey(k)) set.add(k); };
    if (Array.isArray(extraKeys)) extraKeys.forEach(see);
    if (Array.isArray(doc?.stackup?.layers)) {
      const cu = doc.stackup.layers.filter(l => l && (l.type === "Signal" || l.type === "Plane"));
      cu.forEach((l, i) => see(l.key || (i === 0 ? "Top" : i === cu.length - 1 ? "Bottom" : "Inner " + i)));
    }
    const seeObj = o => {
      see(o.layer); see(o.fromLayer); see(o.toLayer);
      for (const bd of globalThis.Waffle.backdrillsOf(o)) see(bd.toLayer);
    };
    for (const item of doc?.items || []) {
      seeObj(item);
      if (item.padStack && typeof item.padStack === "object") Object.keys(item.padStack).forEach(see);
      if (item.kind === "part") {
        const fp = readFootprint(defs, item, doc);
        for (const p of fp?.pads || []) seeObj(p);
        for (const s of fp?.shapes || []) see(s.layer);
      }
    }
    for (const r of WaffleCopper.regions(doc)) see(r.layer);
    const maxInner = [...set].reduce((m, k) => { const idx = copperIndex(k); return idx > 0 && idx < 127 ? Math.max(m, idx) : m; }, 0);
    for (let i = 1; i <= maxInner; i++) set.add("Inner " + i);
    return [...set].sort(byCopperOrder);
  }

  function innerCopperColor(key, idx) {
    if (key === "Top" || key === "Bottom") return COPPER_BASE.slice();
    const k = idx > 0 ? idx - 1 : Math.max(0, copperIndex(key) - 1);
    return INNER_COPPER_PALETTE[k % INNER_COPPER_PALETTE.length].slice();
  }
  function layerDisplayColor(key, fallback) {
    const PCB = globalThis.WafflePCBAppearance;
    if (PCB?.color) return hexToRgb(PCB.color(key), fallback);
    return fallback.slice();
  }

  // Compute physical Z elevations [z0, z1] (mm, bottom-up from lowest dielectric = 0)
  // for every copper layer in the board's stackup. Falls back cleanly to evenly
  // distributed Z elevations across boardThickness when explicit thicknesses are absent.
  function computeLayerElevations(doc, defs = null, opts = {}) {
    const M = globalThis.WaffleGeometryMaterial, S = globalThis.WaffleStackup;
    const defMap = defs instanceof Map ? defs : defsOf(opts.project, defs);
    let datum = null, stack = null, derived = false;

    if (opts.geometryView?.layers && M?.datumFromLayers) {
      datum = M.datumFromLayers(opts.geometryView.layers);
    } else if (doc && M?.datum && S && !opts.forceEvenDistribution) {
      try {
        const stored = S.stored(doc);
        derived = !stored;
        stack = stored || S.derive(doc, defMap);
        datum = M.datum(doc, defMap);
      } catch { datum = null; }
    }
    if (!stack && doc && S) {
      try { stack = S.stored(doc) || S.derive(doc, defMap); derived = !!stack?.derived; } catch { stack = null; }
    }

    const copperMeta = new Map();
    if (stack?.layers) {
      const cuRows = stack.layers.filter(l => l && (l.type === "Signal" || l.type === "Plane"));
      cuRows.forEach((row, i) => {
        const key = row.key || (i === 0 ? "Top" : i === cuRows.length - 1 ? "Bottom" : "Inner " + i);
        copperMeta.set(key, {name: row.name || key, type: row.type || "Signal", thickness: row.thickness});
      });
    }

    const validDatum = datum?.substrate && datum.substrate[1] > datum.substrate[0] && datum.copper?.size >= 2 &&
      [...datum.copper.values()].every(z => Array.isArray(z) && Number.isFinite(z[0]) && Number.isFinite(z[1]));

    const copper = new Map();
    const ordered = [];
    let substrate, totalThickness;

    if (validDatum && !opts.forceEvenDistribution) {
      substrate = [round(datum.substrate[0]), round(datum.substrate[1])];
      const keys = [...datum.copper.keys()].sort(byCopperOrder);
      keys.forEach((key, i) => {
        const z = datum.copper.get(key);
        const z0 = round(z[0]), z1 = round(z[1]), t = round(Math.max(0, z1 - z0));
        const meta = copperMeta.get(key);
        const side = key === "Top" ? "Top" : key === "Bottom" ? "Bottom" : "Inner";
        const cuColor = innerCopperColor(key, i);
        const entry = {
          key, name: meta?.name || key, type: meta?.type || "Signal", side, index: i,
          z0, z1, zMid: round((z0 + z1) / 2), thickness: t,
          color: cuColor, layerColor: layerDisplayColor(key, cuColor)
        };
        copper.set(key, entry);
        ordered.push(entry);
      });
      const zMin = Math.min(substrate[0], ...ordered.map(e => e.z0));
      const zMax = Math.max(substrate[1], ...ordered.map(e => e.z1));
      totalThickness = round(datum.nominal > 0 ? datum.nominal : zMax - zMin);
    } else {
      // Evenly distributed Z fallback across boardThickness.
      derived = true;
      const keys = discoverCopperKeys(doc, defMap, opts.layerKeys);
      const boardT = opts.boardThickness > 0 ? +opts.boardThickness : DEFAULT_BOARD_THICKNESS;
      const cuT = opts.copperThickness > 0 ? +opts.copperThickness : DEFAULT_COPPER_THICKNESS;
      const n = keys.length;
      substrate = [0, round(boardT)];
      keys.forEach((key, i) => {
        const meta = copperMeta.get(key);
        const t = meta?.thickness > 0 ? meta.thickness : cuT;
        let z0, z1;
        if (i === 0) { z0 = boardT; z1 = boardT + t; }
        else if (i === n - 1) { z0 = -t; z1 = 0; }
        else {
          const frac = 1 - i / (n - 1);
          const mid = boardT * frac;
          z0 = mid - t / 2; z1 = mid + t / 2;
        }
        const side = i === 0 ? "Top" : i === n - 1 ? "Bottom" : "Inner";
        const cuColor = innerCopperColor(key, i);
        const entry = {
          key, name: meta?.name || key, type: meta?.type || "Signal", side, index: i,
          z0: round(z0), z1: round(z1), zMid: round((z0 + z1) / 2), thickness: round(t),
          color: cuColor, layerColor: layerDisplayColor(key, cuColor)
        };
        copper.set(key, entry);
        ordered.push(entry);
      });
      totalThickness = round(boardT + ordered[0].thickness + ordered[ordered.length - 1].thickness);
    }

    const innerKeys = ordered.filter(e => e.side === "Inner").map(e => e.key);
    // Heights by place on a flex board, null on any other (WaffleGeometryMaterial.places).
    const places = validDatum && !opts.forceEvenDistribution && doc ? M.places(globalThis.WaffleRigidFlex?.regionsResolved(doc, defMap), datum) : null;
    return {
      places,
      substrate,
      thickness: round(substrate[1] - substrate[0]),
      totalThickness,
      derived,
      copper,
      ordered,
      innerKeys
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Mesh Buffer & Triangulation Primitives
  // ---------------------------------------------------------------------------
  class MeshBuf {
    constructor() { this.p = []; this.n = []; this.i = []; }
    get count() { return this.p.length / 3; }
    toTypedArrays() {
      return {
        positions: new Float32Array(this.p),
        normals: new Float32Array(this.n),
        indices: new Uint32Array(this.i)
      };
    }
  }

  // Flat ring [x0, y0, x1, y1, ...] signed area (Y up: > 0 is CCW).
  function flatRingArea(r) {
    let a = 0;
    const n = r.length >> 1;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      a += r[2 * i] * r[2 * j + 1] - r[2 * j] * r[2 * i + 1];
    }
    return a / 2;
  }
  function reverseFlatRing(r) {
    const out = new Array(r.length);
    const n = r.length >> 1;
    for (let i = 0; i < n; i++) {
      const src = (n - 1 - i) * 2;
      out[2 * i] = r[src]; out[2 * i + 1] = r[src + 1];
    }
    return out;
  }
  function cleanFlatRing(r, minDist = 1e-6) {
    const out = [];
    const n = r.length >> 1;
    for (let i = 0; i < n; i++) {
      const x = r[2 * i], y = r[2 * i + 1];
      if (out.length >= 2 && Math.hypot(x - out[out.length - 2], y - out[out.length - 1]) <= minDist) continue;
      out.push(x, y);
    }
    while (out.length >= 6 && Math.hypot(out[0] - out[out.length - 2], out[1] - out[out.length - 1]) <= minDist) {
      out.length -= 2;
    }
    return out;
  }

  // Ear-clipping fallback for simple polygons (CCW flat ring) when WaffleSTEP.triangulate is unavailable.
  function earClipSimple(ring) {
    const n = ring.length >> 1;
    if (n < 3) return new Uint32Array(0);
    if (n === 3) return Uint32Array.of(0, 1, 2);
    const idx = [];
    for (let i = 0; i < n; i++) idx.push(i);
    const out = [];
    const cross = (a, b, c) => (ring[2 * b] - ring[2 * a]) * (ring[2 * c + 1] - ring[2 * a + 1]) -
      (ring[2 * b + 1] - ring[2 * a + 1]) * (ring[2 * c] - ring[2 * a]);
    const samePt = (u, v) => Math.abs(ring[2 * u] - ring[2 * v]) < 1e-10 && Math.abs(ring[2 * u + 1] - ring[2 * v + 1]) < 1e-10;
    const inTri = (p, a, b, c) => {
      const c1 = cross(a, b, p), c2 = cross(b, c, p), c3 = cross(c, a, p);
      return c1 >= -1e-10 && c2 >= -1e-10 && c3 >= -1e-10;
    };
    let guard = n * n + 10;
    while (idx.length > 3 && guard-- > 0) {
      let clipped = false;
      for (let i = 0; i < idx.length; i++) {
        const a = idx[(i + idx.length - 1) % idx.length], b = idx[i], c = idx[(i + 1) % idx.length];
        if (cross(a, b, c) <= 1e-12) continue;
        let inside = false;
        for (let j = 0; j < idx.length; j++) {
          const p = idx[j];
          if (p === a || p === b || p === c || samePt(p, a) || samePt(p, b) || samePt(p, c)) continue;
          if (inTri(p, a, b, c)) { inside = true; break; }
        }
        if (inside) continue;
        out.push(a, b, c);
        idx.splice(i, 1);
        clipped = true;
        break;
      }
      if (!clipped) break;
    }
    if (idx.length === 3) out.push(idx[0], idx[1], idx[2]);
    return new Uint32Array(out);
  }

  // Merge holes into outer ring via rightmost-vertex bridge when WaffleSTEP.triangulate is absent.
  function bridgeHoles(rings) {
    if (rings.length === 1) return {ring: rings[0], map: null};
    let poly = [];
    for (let i = 0; i < rings[0].length; i += 2) poly.push({x: rings[0][i], y: rings[0][i + 1], orig: i >> 1});
    let offset = rings[0].length >> 1;
    const holes = [];
    for (let h = 1; h < rings.length; h++) {
      const r = rings[h], n = r.length >> 1;
      let maxIdx = 0;
      for (let i = 1; i < n; i++) if (r[2 * i] > r[2 * maxIdx]) maxIdx = i;
      holes.push({r, n, maxIdx, maxX: r[2 * maxIdx], offset});
      offset += n;
    }
    holes.sort((a, b) => b.maxX - a.maxX);
    for (const hole of holes) {
      const mx = hole.r[2 * hole.maxIdx], my = hole.r[2 * hole.maxIdx + 1];
      let bestI = 0, bestD = Infinity;
      for (let i = 0; i < poly.length; i++) {
        const dx = poly[i].x - mx, dy = poly[i].y - my;
        if (dx >= -1e-6) {
          const d = dx * dx + dy * dy;
          if (d < bestD) { bestD = d; bestI = i; }
        }
      }
      if (!Number.isFinite(bestD)) {
        for (let i = 0; i < poly.length; i++) {
          const d = (poly[i].x - mx) ** 2 + (poly[i].y - my) ** 2;
          if (d < bestD) { bestD = d; bestI = i; }
        }
      }
      const insert = [];
      for (let k = 0; k <= hole.n; k++) {
        const vi = (hole.maxIdx + k) % hole.n;
        insert.push({x: hole.r[2 * vi], y: hole.r[2 * vi + 1], orig: hole.offset + vi});
      }
      insert.push({x: poly[bestI].x, y: poly[bestI].y, orig: poly[bestI].orig});
      poly.splice(bestI + 1, 0, ...insert);
    }
    const flat = new Array(poly.length * 2), map = new Uint32Array(poly.length);
    for (let i = 0; i < poly.length; i++) { flat[2 * i] = poly[i].x; flat[2 * i + 1] = poly[i].y; map[i] = poly[i].orig; }
    return {ring: flat, map};
  }

  function triangulateRings(rings) {
    const clean = [];
    for (let k = 0; k < rings.length; k++) {
      let r = cleanFlatRing(rings[k]);
      if (r.length < 6) continue;
      const area = flatRingArea(r);
      if (Math.abs(area) < 1e-10) continue;
      if (k === 0 && area < 0) r = reverseFlatRing(r);
      if (k > 0 && area > 0) r = reverseFlatRing(r);
      clean.push(r);
    }
    if (!clean.length) return {rings: [], indices: new Uint32Array(0)};
    if (globalThis.WaffleSTEP?.triangulate) {
      try {
        const tri = globalThis.WaffleSTEP.triangulate(clean, false);
        if (tri?.length) return {rings: clean, indices: tri};
      } catch { /* fall back */ }
    }
    const bridged = bridgeHoles(clean);
    const raw = earClipSimple(bridged.ring);
    if (bridged.map) {
      const remapped = new Uint32Array(raw.length);
      for (let i = 0; i < raw.length; i++) remapped[i] = bridged.map[raw[i]];
      return {rings: clean, indices: remapped};
    }
    return {rings: clean, indices: raw};
  }

  // Emit a 3D prism (both +Z top cap and -Z bottom cap, plus optional side walls)
  // from Y-up flat rings [outerCCW, holeCW, ...].
  function emitPrismRings(buf, rawRings, z0, z1, includeWalls = true) {
    const {rings, indices: tri} = triangulateRings(rawRings);
    if (!rings.length || !tri.length) return 0;
    const P = buf.p, N = buf.n, I = buf.i;
    const startI = I.length;
    // Top cap (+Z) and Bottom cap (-Z) so inner layers are visible from both sides.
    for (const [z, nz] of [[z1, 1], [z0, -1]]) {
      const base = buf.count;
      for (const r of rings) for (let i = 0; i < r.length; i += 2) {
        P.push(r[i], r[i + 1], z);
        N.push(0, 0, nz);
      }
      if (nz > 0) for (let i = 0; i < tri.length; i++) I.push(base + tri[i]);
      else for (let i = 0; i < tri.length; i += 3) I.push(base + tri[i], base + tri[i + 2], base + tri[i + 1]);
    }
    if (includeWalls && z1 > z0 + 1e-7) {
      for (const r of rings) {
        const n = r.length >> 1;
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          const ax = r[2 * i], ay = r[2 * i + 1], bx = r[2 * j], by = r[2 * j + 1];
          const dx = bx - ax, dy = by - ay, l = Math.hypot(dx, dy);
          if (!(l > 1e-8)) continue;
          const nx = dy / l, ny = -dx / l;
          const b = buf.count;
          P.push(ax, ay, z0, bx, by, z0, bx, by, z1, ax, ay, z1);
          N.push(nx, ny, 0, nx, ny, 0, nx, ny, 0, nx, ny, 0);
          I.push(b, b + 1, b + 2, b, b + 2, b + 3);
        }
      }
    }
    return (I.length - startI) / 3;
  }

  // Convert a WaffleGeometryCurves Edge[] loop (board Y-down) into a Y-up flat ring.
  function flattenEdgesToUpRing(edges, tol = 0.025) {
    const C = globalThis.WaffleGeometryCurves;
    let pts;
    if (C?.flatten) {
      pts = C.flatten(edges, tol);
    } else {
      pts = [];
      for (const e of edges) {
        if (e.kind === "line") {
          if (!pts.length) pts.push(e.a);
          pts.push(e.b);
        } else if (e.kind === "arc") {
          const segs = Math.max(8, Math.ceil(Math.abs(e.sweep) / 15));
          for (let k = 0; k <= segs; k++) {
            const ang = (e.start + e.sweep * k / segs) * D2R;
            // Waffle.arcPoint convention: board Y-down uses cy - r * sin(ang).
            const pt = [e.center[0] + Math.cos(ang) * e.radius, e.center[1] - Math.sin(ang) * e.radius];
            if (k > 0 || !pts.length) pts.push(pt);
          }
        }
      }
    }
    if (!pts || pts.length < 3) return null;
    const end = pts.length > 1 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 1e-6
      ? pts.length - 1 : pts.length;
    const flat = new Array(end * 2);
    for (let i = 0; i < end; i++) { flat[2 * i] = pts[i][0]; flat[2 * i + 1] = -pts[i][1]; }
    return cleanFlatRing(flat);
  }

  function emitAreaPrisms(buf, area, z0, z1, tol = 0.025, includeWalls = true) {
    let tris = 0;
    for (const island of area || []) {
      const outer = flattenEdgesToUpRing(island.outer, tol);
      if (!outer || outer.length < 6) continue;
      const rings = [outer];
      for (const h of island.holes || []) {
        const hr = flattenEdgesToUpRing(h, tol);
        if (hr && hr.length >= 6) rings.push(hr);
      }
      tris += emitPrismRings(buf, rings, z0, z1, includeWalls);
    }
    return tris;
  }

  // ---------------------------------------------------------------------------
  // Direct 2D shape builders (Y-up flat rings) for fallback inner copper
  // ---------------------------------------------------------------------------
  function circleUpRing(cx, cy, r, segs = 20, ccw = true) {
    const out = new Array(segs * 2);
    for (let i = 0; i < segs; i++) {
      const a = (ccw ? 1 : -1) * TAU * i / segs;
      out[2 * i] = cx + Math.cos(a) * r;
      out[2 * i + 1] = cy + Math.sin(a) * r;
    }
    return out;
  }
  function stadiumUpRing(ax, ay, bx, by, r, halfSegs = 8, ccw = true) {
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
    if (!(L > 1e-6)) return circleUpRing(ax, ay, r, halfSegs * 2, ccw);
    const ux = dx / L, uy = dy / L, vx = -uy, vy = ux;
    const out = [];
    for (let k = 0; k <= halfSegs; k++) {
      const a = -Math.PI / 2 + Math.PI * k / halfSegs;
      const nx = Math.cos(a) * ux + Math.sin(a) * vx, ny = Math.cos(a) * uy + Math.sin(a) * vy;
      out.push(bx + nx * r, by + ny * r);
    }
    for (let k = 0; k <= halfSegs; k++) {
      const a = Math.PI / 2 + Math.PI * k / halfSegs;
      const nx = Math.cos(a) * ux + Math.sin(a) * vx, ny = Math.cos(a) * uy + Math.sin(a) * vy;
      out.push(ax + nx * r, ay + ny * r);
    }
    return ccw ? out : reverseFlatRing(out);
  }
  function rectUpRing(cx, cy, w, h, angleDeg = 0, cornerR = 0) {
    const hw = w / 2, hh = h / 2, rad = -angleDeg * D2R, c = Math.cos(rad), s = Math.sin(rad);
    const r = Math.min(cornerR, hw, hh);
    const local = [];
    if (r > 1e-5) {
      const segs = 4;
      const corners = [[hw - r, -hh + r, -Math.PI / 2], [hw - r, hh - r, 0], [-hw + r, hh - r, Math.PI / 2], [-hw + r, -hh + r, Math.PI]];
      for (const [ox, oy, a0] of corners) {
        for (let k = 0; k <= segs; k++) {
          const a = a0 + (Math.PI / 2) * k / segs;
          local.push([ox + Math.cos(a) * r, oy + Math.sin(a) * r]);
        }
      }
    } else {
      local.push([-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]);
    }
    const out = new Array(local.length * 2);
    for (let i = 0; i < local.length; i++) {
      out[2 * i] = cx + local[i][0] * c - local[i][1] * s;
      out[2 * i + 1] = cy + local[i][0] * s + local[i][1] * c;
    }
    return out;
  }
  function padUpRing(cx, cy, pad, totalAngleDeg) {
    const w = pad.w || pad.diameter || 0, h = pad.h || pad.diameter || w;
    if (!(w > 0 && h > 0)) return null;
    const shape = String(pad.shape || "round").toLowerCase();
    if (shape === "round" || shape === "circle") {
      if (Math.abs(w - h) < 1e-5) return circleUpRing(cx, cy, w / 2, 20, true);
    }
    if (shape === "oval" || shape === "oblong" || shape === "stadium" || (shape === "round" && Math.abs(w - h) >= 1e-5)) {
      const long = Math.max(w, h), short = Math.min(w, h), half = (long - short) / 2;
      const rad = -(totalAngleDeg + (h > w ? 90 : 0)) * D2R;
      const dx = Math.cos(rad) * half, dy = Math.sin(rad) * half;
      return stadiumUpRing(cx - dx, cy - dy, cx + dx, cy + dy, short / 2, 8, true);
    }
    if (shape === "octagon") {
      const hw = w / 2, hh = h / 2, ch = Math.min(hw, hh) * 0.41421356, rad = -totalAngleDeg * D2R, c = Math.cos(rad), s = Math.sin(rad);
      const pts = [[-hw + ch, -hh], [hw - ch, -hh], [hw, -hh + ch], [hw, hh - ch], [hw - ch, hh], [-hw + ch, hh], [-hw, hh - ch], [-hw, -hh + ch]];
      return pts.flatMap(([lx, ly]) => [cx + lx * c - ly * s, cy + lx * s + ly * c]);
    }
    if (shape === "roundrect") {
      const ratio = Number.isFinite(pad.roundrectRadiusRatio) ? Math.max(0, Math.min(0.5, pad.roundrectRadiusRatio)) : 0.18;
      return rectUpRing(cx, cy, w, h, totalAngleDeg, Math.min(w, h) * ratio);
    }
    return rectUpRing(cx, cy, w, h, totalAngleDeg, 0);
  }
  function emitArcTrack(buf, cx, cy, radius, startDeg, sweepDeg, width, z0, z1) {
    if (!(radius > 0 && width > 0 && Math.abs(sweepDeg) > 1e-5)) return 0;
    const segs = Math.max(6, Math.ceil(Math.abs(sweepDeg) / 10));
    const r = width / 2;
    let tris = 0;
    let prev = null;
    for (let k = 0; k <= segs; k++) {
      const a = (startDeg + sweepDeg * k / segs) * D2R;
      // Waffle.arcPoint: board (cx + r cos a, cy - r sin a) -> 3D Y-up (cx + r cos a, -cy + r sin a).
      const pt = [cx + Math.cos(a) * radius, -cy + Math.sin(a) * radius];
      if (prev) tris += emitPrismRings(buf, [stadiumUpRing(prev[0], prev[1], pt[0], pt[1], r, 5, true)], z0, z1, true);
      prev = pt;
    }
    return tris;
  }

  // ---------------------------------------------------------------------------
  // 3. Inner Copper Layers in 3D
  // ---------------------------------------------------------------------------
  function* innerCopperSteps(project, doc, opts = {}, pause) {
    const t0 = now();
    const defs = defsOf(project, opts.defs);
    const elevations = opts.elevations || computeLayerElevations(doc, defs, {geometryView: opts.geometryView, boardThickness: opts.boardThickness});
    const hidden = new Set(opts.hiddenLayers || []);
    const allowed = opts.layerKeys ? new Set(opts.layerKeys) : null;
    const innerEntries = elevations.ordered.filter(e => e.side === "Inner" && !hidden.has(e.key) && (!allowed || allowed.has(e.key)));
    const tol = opts.tolerance > 0 ? opts.tolerance : 0.025;
    const parts = [], warnings = [];
    let totalTriangles = 0;

    if (!innerEntries.length) {
      return {parts, elevations, warnings, stats: {layers: 0, triangles: 0, ms: round(now() - t0, 2)}};
    }

    const view = opts.geometryView || null;
    const M = globalThis.WaffleGeometryMaterial;
    const bores = view ? [...view.bores()] : [];
    const cutterIndex = view && bores.length && M?.cutterIndex ? M.cutterIndex(bores) : null;
    const places = elevations.places, drillOf = places && view ? M.drillOf(view) : () => null;

    for (let ei = 0; ei < innerEntries.length; ei++) {
      const entry = innerEntries[ei];
      const buf = new MeshBuf();
      const layerStats = {tracks: 0, arcs: 0, pads: 0, vias: 0, pours: 0, triangles: 0};
      const zRange = [entry.z0, entry.z1];
      // The layer's solids of a film area, less the drills, at the height of the stack they lie in.
      const heightOf = s => s.copper.get(entry.key), solids = (area, feature = null) => (places ? places.cut(area, heightOf, drillOf(feature)).filter(p => p.z) : [{area, z: zRange}])
        .flatMap(({area, z}) => (cutterIndex ? M.clip(area, cutterIndex, z) : area).map(island => ({island, z})));
      const color = opts.useLayerColors ? entry.layerColor : entry.color;

      if (view && M) {
        const features = [];
        let signed = false;
        for (const f of view.features({layer: entry.key})) {
          if (f.key.role === "keepout") continue;
          features.push(f);
          signed ||= f.polarity === "clear";
          if (pause?.()) { yield {layer: entry.key, layerIndex: ei, layerCount: innerEntries.length, frac: 0, done: 0}; view.assertCurrent?.(); }
        }
        if (signed && features.length) {
          try {
            const cut = solids(view.layerArea(entry.key, "film"));
            for (let idx = 0; idx < cut.length; idx++) {
              layerStats.triangles += emitAreaPrisms(buf, [cut[idx].island], ...cut[idx].z, tol, true);
              if (pause?.()) {
                yield {layer: entry.key, layerIndex: ei, layerCount: innerEntries.length, frac: (idx + 1) / Math.max(1, cut.length), done: layerStats.triangles};
                view.assertCurrent?.();
              }
            }
            layerStats.pours++;
          } catch (err) {
            if (err.code === "STALE_GEOMETRY") throw err;
            warnings.push(entry.key + ": " + err.message);
          }
        } else {
          for (let fi = 0; fi < features.length; fi++) {
            const f = features[fi];
            try {
              const role = f.key.role;
              if (role === "track") layerStats.tracks++;
              else if (role === "pour") layerStats.pours++;
              else if (role === "land") layerStats.pads++;
              if (f.ink.kind === "stroke") {
                for (const piece of M.filmPieces(f)) {
                  for (const {island, z} of solids([piece])) {
                    layerStats.triangles += emitAreaPrisms(buf, [island], ...z, tol, true);
                    if (pause?.()) {
                      yield {layer: entry.key, layerIndex: ei, layerCount: innerEntries.length, frac: (fi + 1) / Math.max(1, features.length), done: layerStats.triangles};
                      view.assertCurrent?.();
                    }
                  }
                }
              } else {
                for (const {island, z} of solids(view.area(f.key, "film"), f)) {
                  layerStats.triangles += emitAreaPrisms(buf, [island], ...z, tol, true);
                  if (pause?.()) {
                    yield {layer: entry.key, layerIndex: ei, layerCount: innerEntries.length, frac: (fi + 1) / Math.max(1, features.length), done: layerStats.triangles};
                    view.assertCurrent?.();
                  }
                }
              }
            } catch (err) {
              if (err.code === "STALE_GEOMETRY") throw err;
              warnings.push(entry.key + ": " + err.message);
            }
            if (pause?.()) { yield {layer: entry.key, layerIndex: ei, layerCount: innerEntries.length, frac: (fi + 1) / Math.max(1, features.length), done: layerStats.triangles}; view.assertCurrent?.(); }
          }
        }
      } else {
        // Direct document geometry builder fallback (works standalone without ResolvedGeometry).
        const VS = globalThis.WaffleViaStack;
        const LAND = globalThis.WaffleResolvedLand;
        const keys = elevations.ordered.map(e => e.key);
        const layerPours = WaffleCopper.regions(doc).filter(p => p.layer === entry.key);
        const evaluated = WaffleCopper.evaluated(doc);
        // A hole joins the layers its board region has (WaffleLayers.holeLayers).
        const regions = WaffleLayers.regionsOf(doc), meets = (hole, part) => WaffleLayers.holeLayers(hole, part, doc, regions)?.includes(entry.key) !== false;
        const inViaSpan = via => {
          if (!meets(via, null)) return false;
          if (VS?.inSpan) return VS.inSpan(via, entry.key) && !VS.backdrilled?.(via, entry.key);
          const a = copperIndex(via.fromLayer || "Top"), b = copperIndex(via.toLayer || "Bottom");
          const lo = Math.min(a, b), hi = Math.max(a, b), idx = copperIndex(entry.key);
          return lo <= idx && idx <= hi && !isViaBackdrilled(via, entry.key, lo, hi);
        };

        // 1. Tracks, arcs, graphics, vias, pads, polygons on this inner layer
        const items = doc?.items || [];
        for (let ii = 0; ii < items.length; ii++) {
          const item = items[ii];
          if (item.kind === "track" && item.layer === entry.key && opts.includeTracks !== false) {
            const w = item.width > 0 ? item.width : 0.2, r = w / 2;
            const C = globalThis.WaffleGeometryCurves;
            if (C?.pathEdges) {
              const edges = C.pathEdges(item);
              for (const e of edges) {
                if (e.kind === "arc") {
                  layerStats.triangles += emitArcTrack(buf, e.center[0], e.center[1], e.radius, e.start, e.sweep, w, entry.z0, entry.z1);
                  layerStats.arcs++;
                } else if (e.kind === "line") {
                  layerStats.triangles += emitPrismRings(buf, [stadiumUpRing(e.a[0], -e.a[1], e.b[0], -e.b[1], r, 6, true)], entry.z0, entry.z1, true);
                  layerStats.tracks++;
                }
              }
            } else {
              const pts = item.points || [];
              const arcs = item.arcs || {};
              for (let i = 0; i + 1 < pts.length; i++) {
                const segArc = Array.isArray(arcs) ? arcs[i] : arcs[i];
                if (segArc && segArc.radius > 0 && Number.isFinite(segArc.sweep)) {
                  const c = segArc.center || segArc.c;
                  layerStats.triangles += emitArcTrack(buf, c[0], c[1], segArc.radius, segArc.start, segArc.sweep, w, entry.z0, entry.z1);
                  layerStats.arcs++;
                } else {
                  const a = pts[i], b = pts[i + 1];
                  layerStats.triangles += emitPrismRings(buf, [stadiumUpRing(a[0], -a[1], b[0], -b[1], r, 6, true)], entry.z0, entry.z1, true);
                  layerStats.tracks++;
                }
              }
            }
          } else if ((item.kind === "arc" || (item.kind === "graphic" && item.shape === "arc")) && item.layer === entry.key && opts.includeTracks !== false) {
            const c = item.c || item.center || [item.cx ?? item.x ?? 0, item.cy ?? item.y ?? 0];
            const rad = item.radius ?? item.r ?? 0;
            const start = item.startAngle ?? item.start ?? 0;
            let sweep;
            if (Number.isFinite(item.sweep)) {
              sweep = item.sweep;
            } else {
              const end = item.endAngle ?? item.end ?? 90;
              if (typeof item.ccw === "boolean") {
                if (globalThis.Waffle?.arcSweep) {
                  sweep = globalThis.Waffle.arcSweep({start, end, ccw: item.ccw});
                } else {
                  const d = (item.ccw ? end - start : start - end) % 360;
                  sweep = (item.ccw ? 1 : -1) * (d === 0 ? 360 : d < 0 ? d + 360 : d);
                }
              } else {
                sweep = end - start;
              }
            }
            layerStats.triangles += emitArcTrack(buf, c[0], c[1], rad, start, sweep, item.width || 0.2, entry.z0, entry.z1);
            layerStats.arcs++;
          } else if (item.kind === "via" && opts.includeVias !== false && inViaSpan(item)) {
            const land = VS?.padOn ? VS.padOn(item, entry.key) : {diameter: item.diameter || 0.6, shape: item.shape || "round"};
            const d = land.diameter || 0;
            if (d > 0) {
              const outer = padUpRing(item.x, -item.y, {w: d, h: d, shape: land.shape}, 0);
              const hole = item.drill > 0 && item.drill < d - 1e-4 ? circleUpRing(item.x, -item.y, item.drill / 2, 16, false) : null;
              if (outer) {
                layerStats.triangles += emitPrismRings(buf, hole ? [outer, hole] : [outer], entry.z0, entry.z1, true);
                layerStats.vias++;
              }
            }
          } else if (item.kind === "pad" && opts.includePads !== false) {
            const onLayer = (item.layer === entry.key || (item.layer === "Multi" && item.drill > 0)) && meets(item, null);
            if (onLayer) {
              const eff = LAND?.effective ? LAND.effective(item, entry.key, keys) : item;
              const outer = padUpRing(item.x, -item.y, eff, eff.angle || 0);
              const hole = item.drill > 0 ? (() => {
                const core = padDrillCore2D(item, null, [item.x, item.y]);
                return core.length > 1
                  ? stadiumUpRing(core[0][0], -core[0][1], core[1][0], -core[1][1], item.drill / 2, 6, false)
                  : circleUpRing(item.x, -item.y, item.drill / 2, 16, false);
              })() : null;
              if (outer) {
                layerStats.triangles += emitPrismRings(buf, hole ? [outer, hole] : [outer], entry.z0, entry.z1, true);
                layerStats.pads++;
              }
            }
          } else if (item.kind === "part" && opts.includePads !== false) {
            const fp = readFootprint(defs, item, doc);
            for (const pad of fp?.pads || []) {
              const layer = padEffectiveLayer(pad, item);
              if (layer !== entry.key && !(layer === "Multi" && pad.drill > 0 && padIsPlated(pad, item)) || !meets(pad, item)) continue;
              const at = padCenter2D(pad, item);
              const eff = LAND?.effective ? LAND.effective(pad, entry.key, keys) : pad;
              const ang = padTurnDeg(eff, item);
              const outer = padUpRing(at[0], -at[1], eff, ang);
              const hole = pad.drill > 0 ? (() => {
                const core = padDrillCore2D(pad, item, at);
                return core.length > 1
                  ? stadiumUpRing(core[0][0], -core[0][1], core[1][0], -core[1][1], pad.drill / 2, 6, false)
                  : circleUpRing(at[0], -at[1], pad.drill / 2, 16, false);
              })() : null;
              if (outer) {
                layerStats.triangles += emitPrismRings(buf, hole ? [outer, hole] : [outer], entry.z0, entry.z1, true);
                layerStats.pads++;
              }
            }
          } else if ((item.kind === "polygon" || item.kind === "pour" || item.kind === "region") &&
              item.layer === entry.key && !item.keepout && !item.cutout && !item.shelved && opts.includePours !== false &&
              (item.kind !== "polygon" || !evaluated.has(item.id))) {
            const pts = item.points || item.outline;
            if (Array.isArray(pts) && pts.length >= 3) {
              const outer = pts.flatMap(p => [p[0], -p[1]]);
              const rings = [outer];
              for (const h of item.holes || []) if (Array.isArray(h) && h.length >= 3) rings.push(h.flatMap(p => [p[0], -p[1]]));
              layerStats.triangles += emitPrismRings(buf, rings, entry.z0, entry.z1, true);
              layerStats.pours++;
            }
          }
          if (pause?.()) yield {layer: entry.key, layerIndex: ei, layerCount: innerEntries.length, frac: (ii + 1) / Math.max(1, items.length + layerPours.length), done: layerStats.triangles};
        }

        // 2. Stored pours / planes in doc.pcbDrawing.pours
        if (opts.includePours !== false) {
          for (let pi = 0; pi < layerPours.length; pi++) {
            const pour = layerPours[pi];
            const P = globalThis.WafflePCBPours;
            let emitted = false;
            if (P?.contourEdges) {
              try {
                const contours = P.contourEdges(pour);
                if (contours?.length) {
                  const rs = contours.map(ringEdges => flattenEdgesToUpRing(ringEdges, tol)).filter(r => r && r.length >= 6);
                  if (rs.length) {
                    layerStats.triangles += emitPrismRings(buf, rs, entry.z0, entry.z1, true);
                    layerStats.pours++;
                    emitted = true;
                  }
                }
              } catch { /* fall through */ }
            }
            if (!emitted && Array.isArray(pour.rings) && pour.rings.length) {
              const rs = pour.rings.filter(r => r.length >= 3).map(r => r.flatMap(p => [p[0], -p[1]]));
              if (rs.length) {
                layerStats.triangles += emitPrismRings(buf, rs, entry.z0, entry.z1, true);
                layerStats.pours++;
              }
            }
            if (pause?.()) yield {layer: entry.key, layerIndex: ei, layerCount: innerEntries.length, frac: (items.length + pi + 1) / Math.max(1, items.length + layerPours.length), done: layerStats.triangles};
          }
        }
      }

      if (buf.i.length) {
        const arrays = buf.toTypedArrays();
        parts.push({
          name: entry.name || entry.key,
          key: entry.key,
          layerKey: entry.key,
          kind: "inner-copper",
          side: "Inner",
          color,
          matrix: IDENTITY.slice(),
          ...arrays,
          z0: entry.z0,
          z1: entry.z1,
          stats: layerStats
        });
        totalTriangles += layerStats.triangles;
      }
    }

    return {parts, elevations, warnings, stats: {layers: parts.length, triangles: totalTriangles, ms: round(now() - t0, 2)}};
  }

  function buildInnerCopperMeshes(project, doc, opts = {}) {
    const gen = innerCopperSteps(project, doc, opts);
    let r = gen.next();
    while (!r.done) r = gen.next();
    return r.value;
  }

  // ---------------------------------------------------------------------------
  // 4. Plated Barrels & Backdrill Bores in 3D
  // ---------------------------------------------------------------------------
  function isViaBackdrilled(via, layer, lo, hi) {
    const VS = globalThis.WaffleViaStack;
    if (VS?.backdrilled) return VS.backdrilled(via, layer);
    const idx = copperIndex(layer);
    if (idx < lo || idx > hi) return false;
    return globalThis.Waffle.backdrillsOf(via).some(bd => {
      const stop = copperIndex(bd.toLayer);
      return stop >= lo && stop <= hi && (bd.side === "bottom" ? idx > stop : idx < stop);
    });
  }
  function resolveViaSpan(via, elevations, doc) {
    const VS = globalThis.WaffleViaStack;
    const keys = elevations.ordered.map(e => e.key);
    let from = "Top", to = "Bottom";
    if (VS?.spanOf) {
      [from, to] = VS.spanOf(via);
    } else if (via.fromLayer || via.toLayer) {
      const a = via.fromLayer || "Top", b = via.toLayer || "Bottom";
      [from, to] = copperIndex(a) <= copperIndex(b) ? [a, b] : [b, a];
    }
    const A = elevations.copper.get(from) || elevations.ordered[0];
    const B = elevations.copper.get(to) || elevations.ordered[elevations.ordered.length - 1];
    const zTop = Math.max(A.z1, B.z1), zBot = Math.min(A.z0, B.z0);
    const kind = from === keys[0] && to === keys[keys.length - 1]
      ? "via"
      : (VS?.isMicrovia?.(via, keys) ? "microvia" : (from === keys[0] || to === keys[keys.length - 1] ? "blind-via" : "buried-via"));
    const lo = copperIndex(from), hi = copperIndex(to);
    const connectedLayers = (WaffleLayers.holeLayers(via, null, doc) ?? keys).filter(k => {
      const idx = copperIndex(k);
      return idx >= lo && idx <= hi && !isViaBackdrilled(via, k, lo, hi);
    });
    return {from, to, zBot, zTop, kind, connectedLayers};
  }

  function resolveBackdrills(via, span, elevations) {
    const VS = globalThis.WaffleViaStack;
    const out = [];
    for (const bd of globalThis.Waffle.backdrillsOf(via)) {
      const stop = elevations.copper.get(bd.toLayer);
      if (!stop) continue;
      const side = bd.side;
      const stubMax = Number.isFinite(bd.stubMax) ? Math.max(0, bd.stubMax) : 0.2;
      const drill = Number.isFinite(bd.diameter) && bd.diameter > 0 ? bd.diameter : round((via.drill || 0) + 0.2);
      const limitRaw = VS?.backdrillStop
        ? VS.backdrillStop({side, stubMax}, [stop.z0, stop.z1])
        : (side === "top" ? stop.z1 + stubMax : stop.z0 - stubMax);
      const limit = Math.max(span.zBot, Math.min(span.zTop, limitRaw));
      if (side === "top") {
        if (!(span.zTop - limit > 1e-5)) continue;
        out.push({side, stopLayer: bd.toLayer, stubMax, drill, boreZ0: round(limit), boreZ1: round(span.zTop), platedZ0: round(span.zBot), platedZ1: round(limit)});
      } else {
        if (!(limit - span.zBot > 1e-5)) continue;
        out.push({side, stopLayer: bd.toLayer, stubMax, drill, boreZ0: round(span.zBot), boreZ1: round(limit), platedZ0: round(limit), platedZ1: round(span.zTop)});
      }
    }
    return out;
  }
  function trimBarrelBackdrillZ(span, bds, place) {
    const bottom = round(span.zBot), top = round(span.zTop);
    let rawZ0 = bottom, rawZ1 = top;
    let topBd = null, botBd = null;
    for (const bd of bds) {
      if (bd.side === "top") {
        rawZ1 = Math.min(rawZ1, bd.platedZ1);
        if (!topBd || bd.platedZ1 <= topBd.platedZ1) topBd = bd;
      } else {
        rawZ0 = Math.max(rawZ0, bd.platedZ0);
        if (!botBd || bd.platedZ0 >= botBd.platedZ0) botBd = bd;
      }
    }
    const [z0, z1] = placedSpan(place, span.from, span.to, span.kind === "via", bottom, top);
    return {zBot: topBd || botBd ? Math.max(rawZ0, z0) : z0, zTop: topBd || botBd ? Math.min(rawZ1, z1) : z1, topBd, botBd};
  }

  // The z range of a drill of the main stack's [z0, z1] in the stack at its place: between the outermost of the copper
  // layers it spans that the stack has. Empty when it joins fewer than two; a through hole always passes through.
  function placedSpan(place, from, to, isThrough, z0, z1) {
    if (!place || place.id === "main") return [z0, z1];
    if (isThrough) return place.z;
    const a = copperIndex(from), b = copperIndex(to), lo = Math.min(a, b), hi = Math.max(a, b);
    const own = [...place.copper].filter(([key]) => copperIndex(key) >= lo && copperIndex(key) <= hi).map(e => e[1]);
    return own.length < 2 ? [z0, z0] : [Math.min(...own.map(z => z[0])), Math.max(...own.map(z => z[1]))];
  }

  function collectPlatedFeatures(project, doc, opts = {}) {
    const defs = defsOf(project, opts.defs);
    const elevations = opts.elevations || computeLayerElevations(doc, defs, {geometryView: opts.geometryView, boardThickness: opts.boardThickness});
    const places = elevations.places;
    const wall = opts.wallThickness > 0 ? +opts.wallThickness : DEFAULT_BARREL_WALL;
    const barrels = [], backdrills = [], npth = [];
    const keys = elevations.ordered.map(e => e.key);
    const topEntry = elevations.copper.get("Top") || elevations.ordered[0];
    const botEntry = elevations.copper.get("Bottom") || elevations.ordered[elevations.ordered.length - 1];

    const radiiFor = drill => {
      const r = drill / 2;
      const rInner = Math.max(r * 0.65, r - wall);
      const rOuter = r + wall * 0.5;
      return {rInner: round(rInner), rOuter: round(rOuter), rHole: round(r)};
    };

    const visitPad = (pad, parent) => {
      const d = pad?.drill;
      if (!(d > 0)) return;
      const at = padCenter2D(pad, parent);
      const core = padDrillCore2D(pad, parent, at);
      const isSlot = core.length > 1;
      if (!padIsPlated(pad, parent)) {
        npth.push({
          id: parent ? parent.id + ":" + (pad.number ?? "") : pad.id || null,
          ref: parent?.ref || null, padNumber: pad.number ?? null,
          x: at[0], y: -at[1], drill: d,
          endpoints: isSlot ? core.map(p => [p[0], -p[1]]) : null,
          slotLength: isSlot ? pad.slotLength : 0
        });
        return;
      }
      const from = pad.fromLayer && elevations.copper.has(pad.fromLayer) ? pad.fromLayer : topEntry.key;
      const to = pad.toLayer && elevations.copper.has(pad.toLayer) ? pad.toLayer : botEntry.key;
      const A = elevations.copper.get(from) || topEntry, B = elevations.copper.get(to) || botEntry;
      const isThrough = from === topEntry.key && to === botEntry.key;
      const [zBot, zTop] = placedSpan(places?.hole(at), from, to, isThrough, Math.min(A.z0, B.z0), Math.max(A.z1, B.z1));
      if (!(zTop > zBot + 1e-6)) return;
      const {rInner, rOuter, rHole} = radiiFor(d);
      const connectedLayers = (WaffleLayers.holeLayers(pad, parent, doc) ?? keys).filter(k => {
        const idx = copperIndex(k);
        return idx >= Math.min(copperIndex(from), copperIndex(to)) && idx <= Math.max(copperIndex(from), copperIndex(to));
      });
      barrels.push({
        kind: isSlot ? "plated-slot" : "pth-pad",
        id: parent ? parent.id + ":" + (pad.number ?? "") : pad.id || null,
        ref: parent?.ref || null,
        padNumber: pad.number ?? null,
        x: at[0], y: -at[1],
        drill: d,
        endpoints: isSlot ? core.map(p => [p[0], -p[1]]) : null,
        slotLength: isSlot ? pad.slotLength : 0,
        fromLayer: from, toLayer: to,
        z0: round(zBot), z1: round(zTop),
        rInner, rOuter, rHole,
        backdrilled: false,
        connectedLayers,
        padW: pad.w || pad.diameter || 0,
        padH: pad.h || pad.diameter || 0
      });
    };

    for (const item of doc?.items || []) {
      if (item.kind === "via") {
        const d = item.drill;
        if (!(d > 0)) continue;
        const span = resolveViaSpan(item, elevations, doc);
        const bds = resolveBackdrills(item, span, elevations);
        const place = places?.hole([item.x, item.y]);
        const {zBot: z0, zTop: z1} = trimBarrelBackdrillZ(span, bds, place);
        const {rInner, rOuter, rHole} = radiiFor(d);
        if (z1 > z0 + 1e-6) {
          barrels.push({
            kind: span.kind,
            id: item.id || null,
            ref: null, padNumber: null,
            net: item.net || "",
            x: item.x, y: -item.y,
            drill: d,
            endpoints: null, slotLength: 0,
            fromLayer: span.from, toLayer: span.to,
            z0, z1, rInner, rOuter, rHole,
            backdrilled: bds.length > 0,
            connectedLayers: span.connectedLayers,
            padW: item.diameter || 0, padH: item.diameter || 0
          });
        }
        for (const bd of bds) {
          const bz0 = Math.max(bd.boreZ0, place?.z[0] ?? -Infinity), bz1 = Math.min(bd.boreZ1, place?.z[1] ?? Infinity);
          if (bz1 > bz0 + 1e-5) {
            const br = bd.drill / 2;
            const bOuter = round(Math.max(br * 0.5, br - 0.002));
            const bInner = round(Math.max(bOuter * 0.5, Math.min(bOuter - 0.002, Math.max(br * 0.85, br - 0.01))));
            backdrills.push({
              id: (item.id || "via") + (bds.length > 1 ? ":backdrill:" + bd.side : ":backdrill"),
              viaId: item.id || null,
              x: item.x, y: -item.y,
              drill: bd.drill,
              side: bd.side,
              stopLayer: bd.stopLayer,
              stubMax: bd.stubMax,
              z0: bz0, z1: bz1,
              rInner: bInner,
              rOuter: bOuter
            });
          }
        }
      } else if (item.kind === "pad") {
        visitPad(item, null);
      } else if (item.kind === "part") {
        const fp = readFootprint(defs, item, doc);
        for (const pad of fp?.pads || []) visitPad(pad, item);
      } else if (item.kind === "hole" && item.drill > 0) {
        npth.push({id: item.id || null, ref: null, padNumber: null, x: item.x, y: -item.y, drill: item.drill, endpoints: null, slotLength: 0});
      }
    }
    return {barrels, backdrills, npth, elevations};
  }

  // Emit a hollow watertight tube (circular cylinder OR rounded stadium slot) along Z.
  // profile: [{cx, cy, nx, ny}] walked CCW around the perimeter.
  // Outer wall sits at rOuter, inner wall at rInner, and top/bottom rim caps close [rInner, rOuter]
  // flush at z0 and z1 so every edge is shared by two opposite-wound triangles (watertight 2-manifold).
  // Ring vertices are shared across adjacent wall quads to halve wall vertex count & GPU memory.
  function emitHollowBarrelProfile(buf, profile, rInner, rOuter, z0, z1) {
    const N = profile.length;
    if (N < 3 || !(z1 > z0 + 1e-7) || !(rOuter > rInner + 1e-7)) return 0;
    const P = buf.p, Nor = buf.n, I = buf.i;
    const startI = I.length;

    // 1. Outer cylindrical / stadium wall (outward normals, shared bottom/top ring vertices)
    const outerBase = buf.count;
    for (let i = 0; i < N; i++) {
      const a = profile[i];
      const ax = a.cx + a.nx * rOuter, ay = a.cy + a.ny * rOuter;
      P.push(ax, ay, z0, ax, ay, z1);
      Nor.push(a.nx, a.ny, 0, a.nx, a.ny, 0);
    }
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const b0 = outerBase + 2 * i, t0 = b0 + 1;
      const b1 = outerBase + 2 * j, t1 = b1 + 1;
      I.push(b0, b1, t1, b0, t1, t0);
    }

    // 2. Inner bore wall (inward normals, reversed winding, shared bottom/top ring vertices)
    const innerBase = buf.count;
    for (let i = 0; i < N; i++) {
      const a = profile[i];
      const ax = a.cx + a.nx * rInner, ay = a.cy + a.ny * rInner;
      P.push(ax, ay, z0, ax, ay, z1);
      Nor.push(-a.nx, -a.ny, 0, -a.nx, -a.ny, 0);
    }
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const b0 = innerBase + 2 * i, t0 = b0 + 1;
      const b1 = innerBase + 2 * j, t1 = b1 + 1;
      I.push(b0, t1, b1, b0, t0, t1);
    }

    // 3. Top (+Z) and Bottom (-Z) rim caps spanning full [rInner, rOuter]
    emitRim(buf, profile, rInner, rOuter, z1, 1);
    emitRim(buf, profile, rInner, rOuter, z0, -1);
    return (I.length - startI) / 3;
  }

  // The flat ring that closes a barrel at z, facing nz.
  function emitRim(buf, profile, rInner, rOuter, z, nz) {
    const N = profile.length, base = buf.count, I = buf.i;
    for (const a of profile) for (const r of [rOuter, rInner]) {
      buf.p.push(a.cx + a.nx * r, a.cy + a.ny * r, z);
      buf.n.push(0, 0, nz);
    }
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const o0 = base + 2 * i, i0 = base + 2 * i + 1;
      const o1 = base + 2 * j, i1 = base + 2 * j + 1;
      if (nz > 0) I.push(o0, o1, i1, o0, i1, i0);
      else I.push(o0, i1, o1, o0, i0, i1);
    }
  }

  function circleProfile(cx, cy, segs) {
    const prof = new Array(segs);
    for (let i = 0; i < segs; i++) {
      const a = TAU * i / segs;
      prof[i] = {cx, cy, nx: Math.cos(a), ny: Math.sin(a)};
    }
    return prof;
  }

  function slotProfile(p0, p1, halfSegs) {
    const dx = p1[0] - p0[0], dy = p1[1] - p0[1], L = Math.hypot(dx, dy);
    if (!(L > 1e-6)) return circleProfile(p0[0], p0[1], halfSegs * 2);
    const ux = dx / L, uy = dy / L, vx = -uy, vy = ux;
    const prof = [];
    for (let k = 0; k <= halfSegs; k++) {
      const a = -Math.PI / 2 + Math.PI * k / halfSegs;
      prof.push({cx: p1[0], cy: p1[1], nx: Math.cos(a) * ux + Math.sin(a) * vx, ny: Math.cos(a) * uy + Math.sin(a) * vy});
    }
    for (let k = 0; k <= halfSegs; k++) {
      const a = Math.PI / 2 + Math.PI * k / halfSegs;
      prof.push({cx: p0[0], cy: p0[1], nx: Math.cos(a) * ux + Math.sin(a) * vx, ny: Math.cos(a) * uy + Math.sin(a) * vy});
    }
    return prof;
  }

  function* barrelSteps(project, doc, opts = {}, pause) {
    const t0 = now();
    const collected = collectPlatedFeatures(project, doc, opts);
    const {barrels, backdrills, npth, elevations} = collected;
    const count = barrels.length;
    const segs = opts.segments > 0 ? Math.max(6, Math.round(opts.segments))
      : (count > 4000 ? 8 : count > 1000 ? 12 : 16);
    const halfSegs = Math.max(4, segs >> 1);
    const barrelBuf = new MeshBuf();
    // A barrel that ends on an outer face is copper of that face, which solder mask covers or leaves bare. On a flex
    // board the face is that of the stack at the hole, and its coverlay gives the colour: a part for each.
    const rims = new Map();
    function addRims(b, prof) {
      const place = elevations.places?.hole([b.x, -b.y]), cover = place?.cover || null;
      for (const [side, end, nz] of [["Top", 1, 1], ["Bottom", 0, -1]]) {
        const z = (place || elevations).copper.get(place ? place.foil[side] : side), face = place ? z?.[end] : z?.["z" + end];
        if (!(Math.abs(b["z" + end] - face) < 1e-5)) continue;
        const key = side + (cover || "");
        if (!rims.has(key)) rims.set(key, {side, cover, buf: new MeshBuf()});
        emitRim(rims.get(key).buf, prof, b.rInner, b.rOuter, face, nz);
        triangles += prof.length * 2;
      }
    }
    let triangles = 0, slots = 0;

    for (let i = 0; i < barrels.length; i++) {
      const b = barrels[i];
      const prof = b.endpoints ? (slots++, slotProfile(b.endpoints[0], b.endpoints[1], halfSegs)) : circleProfile(b.x, b.y, segs);
      triangles += emitHollowBarrelProfile(barrelBuf, prof, b.rInner, b.rOuter, b.z0, b.z1);
      addRims(b, prof);
      if (opts.includeInnerAnnularRings && b.padW > b.drill + 1e-4) {
        const ringR = Math.min(b.padW, b.padH || b.padW) / 2;
        for (const key of b.connectedLayers) {
          if (!isInnerKey(key)) continue;
          const lay = elevations.copper.get(key);
          if (!lay || lay.z1 < b.z0 - 1e-5 || lay.z0 > b.z1 + 1e-5) continue;
          const outer = b.endpoints
            ? stadiumUpRing(b.endpoints[0][0], b.endpoints[0][1], b.endpoints[1][0], b.endpoints[1][1], ringR, halfSegs, true)
            : circleUpRing(b.x, b.y, ringR, segs, true);
          const inner = b.endpoints
            ? stadiumUpRing(b.endpoints[0][0], b.endpoints[0][1], b.endpoints[1][0], b.endpoints[1][1], b.rHole, halfSegs, false)
            : circleUpRing(b.x, b.y, b.rHole, segs, false);
          triangles += emitPrismRings(barrelBuf, [outer, inner], lay.z0, lay.z1, true);
        }
      }
      if ((i & 63) === 63 && pause?.()) yield {done: i + 1, total: barrels.length + backdrills.length};
    }

    const parts = [];
    if (barrelBuf.i.length) {
      parts.push({
        name: "Plated barrels",
        kind: "barrel",
        side: "Multi",
        color: BARREL_COPPER.slice(),
        matrix: IDENTITY.slice(),
        count: barrels.length,
        ...barrelBuf.toTypedArrays()
      });
    }

    for (const {side, cover, buf} of rims.values())
      parts.push({name: side + " barrel rims", kind: "copper", side, layerKey: side, cover, color: COPPER_BASE.slice(), matrix: IDENTITY.slice(), ...buf.toTypedArrays()});

    if (opts.includeBackdrillBores !== false && backdrills.length) {
      const bdBuf = new MeshBuf();
      for (let i = 0; i < backdrills.length; i++) {
        const bd = backdrills[i];
        const prof = circleProfile(bd.x, bd.y, segs);
        triangles += emitHollowBarrelProfile(bdBuf, prof, bd.rInner, bd.rOuter, bd.z0, bd.z1);
        if (pause?.()) yield {done: barrels.length + i + 1, total: barrels.length + backdrills.length};
      }
      if (bdBuf.i.length) {
        parts.push({
          name: "Back-drill clearance bores",
          kind: "backdrill-bore",
          side: "Multi",
          color: BACKDRILL_BORE_COLOR.slice(),
          matrix: IDENTITY.slice(),
          count: backdrills.length,
          ...bdBuf.toTypedArrays()
        });
      }
    }

    return {
      parts,
      features: {barrels, backdrills, npth},
      elevations,
      stats: {barrels: barrels.length, backdrills: backdrills.length, npthExcluded: npth.length, slots, triangles, ms: round(now() - t0, 2)}
    };
  }

  function buildPlatedBarrelMeshes(project, doc, opts = {}) {
    const gen = barrelSteps(project, doc, opts);
    let r = gen.next();
    while (!r.done) r = gen.next();
    return r.value;
  }

  // ---------------------------------------------------------------------------
  // 5. 3D Measurement Snapping & Formatting
  // ---------------------------------------------------------------------------
  const SNAP_PRIORITY = Object.freeze({
    pad: 1,
    via: 1,
    hole: 1,
    "board-vertex": 2,
    "body-vertex": 2,
    "body-face": 3,
    "board-edge": 4,
    "body-edge": 4,
    surface: 5
  });

  function transformPoint3(M, p) {
    if (!M) return p;
    const fn = globalThis.WaffleGeometry?.affine3D?.point;
    if (fn) return fn(M, p);
    return [
      M[0] * p[0] + M[4] * p[1] + M[8] * p[2] + M[12],
      M[1] * p[0] + M[5] * p[1] + M[9] * p[2] + M[13],
      M[2] * p[0] + M[6] * p[1] + M[10] * p[2] + M[14]
    ];
  }
  function projectScreen(vp, p, w, h) {
    const fn = globalThis.Waffle3D?.math?.project;
    if (fn) return fn(vp, p, w, h);
    const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12];
    const y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
    const W = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
    return W > 1e-9 ? [(x / W + 1) / 2 * w, (1 - y / W) / 2 * h] : null;
  }
  function pointRayDistance(p, o, d) {
    const v = sub3(p, o);
    const t = dot3(v, d);
    if (t < 0) return {dist: Infinity, t};
    const cx = o[0] + d[0] * t - p[0], cy = o[1] + d[1] * t - p[1], cz = o[2] + d[2] * t - p[2];
    return {dist: Math.hypot(cx, cy, cz), t};
  }
  // Closest point on 3D segment [a, b] to ray (o, d).
  function closestRaySegment(o, d, a, b) {
    const u = d, v = sub3(b, a), w0 = sub3(o, a);
    const aDot = dot3(u, u), bDot = dot3(u, v), cDot = dot3(v, v);
    const dDot = dot3(u, w0), eDot = dot3(v, w0);
    const denom = aDot * cDot - bDot * bDot;
    let s, t;
    if (denom < 1e-12) {
      t = cDot > 1e-12 ? Math.max(0, Math.min(1, eDot / cDot)) : 0;
      s = Math.max(0, -dDot + bDot * t);
    } else {
      t = Math.max(0, Math.min(1, (aDot * eDot - bDot * dDot) / denom));
      s = Math.max(0, (bDot * t - dDot) / aDot);
    }
    const pSeg = [a[0] + v[0] * t, a[1] + v[1] * t, a[2] + v[2] * t];
    const pRay = [o[0] + u[0] * s, o[1] + u[1] * s, o[2] + u[2] * s];
    return {point: pSeg, dist: len3(sub3(pSeg, pRay)), rayT: s, segT: t};
  }
  // Closest point on 2D screen segment [sa, sb] to cursor [px, py], returning parameter t in [0, 1].
  function closestScreenSegment(px, py, sa, sb) {
    const dx = sb[0] - sa[0], dy = sb[1] - sa[1], l2 = dx * dx + dy * dy;
    if (l2 < 1e-9) return {t: 0, dist: Math.hypot(px - sa[0], py - sa[1])};
    const t = Math.max(0, Math.min(1, ((px - sa[0]) * dx + (py - sa[1]) * dy) / l2));
    return {t, dist: Math.hypot(px - (sa[0] + dx * t), py - (sa[1] + dy * t))};
  }
  function rayNearBox(o, d, box, pad = 1.5) {
    const rb = globalThis.Waffle3D?.math?.rayBox;
    if (rb) {
      return rb(o, d, [box[0] - pad, box[1] - pad, box[2] - pad, box[3] + pad, box[4] + pad, box[5] + pad]) < Infinity;
    }
    let t0 = 0, t1 = Infinity;
    for (let k = 0; k < 3; k++) {
      const lo = box[k] - pad, hi = box[k + 3] + pad;
      if (Math.abs(d[k]) < 1e-12) { if (o[k] < lo || o[k] > hi) return false; continue; }
      let a = (lo - o[k]) / d[k], c = (hi - o[k]) / d[k];
      if (a > c) { const tmp = a; a = c; c = tmp; }
      if (a > t0) t0 = a;
      if (c < t1) t1 = c;
      if (t0 > t1) return false;
    }
    return t1 >= 0;
  }

  // Extract deduplicated vertices, feature edges (ignoring coplanar/smooth facets),
  // and planar face centers from a component mesh instance, bounded so dense STEP
  // meshes never stall the UI thread.
  const MAX_FEATURE_TRIANGLES = 12000;
  const DEFAULT_CREASE_DOT = 0.96; // ~16.3 deg dihedral angle threshold
  const MAX_MESH_VERTICES = 1024;
  const MAX_MESH_EDGES = 1024;
  const MAX_MESH_FACES = 256;

  function extractBoxFeatures(box, M, labelBase, id) {
    const c = [
      [box[0], box[1], box[2]], [box[3], box[1], box[2]],
      [box[3], box[4], box[2]], [box[0], box[4], box[2]],
      [box[0], box[1], box[5]], [box[3], box[1], box[5]],
      [box[3], box[4], box[5]], [box[0], box[4], box[5]]
    ].map(p => transformPoint3(M, p));
    const edgePairs = [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]];
    const mx = (box[0] + box[3]) / 2, my = (box[1] + box[4]) / 2, mz = (box[2] + box[5]) / 2;
    const facePts = [
      [box[0], my, mz], [box[3], my, mz],
      [mx, box[1], mz], [mx, box[4], mz],
      [mx, my, box[2]], [mx, my, box[5]]
    ].map(p => transformPoint3(M, p));
    return {
      vertices: c.map(p => ({point: p, kind: "body-vertex", priority: SNAP_PRIORITY["body-vertex"], label: labelBase + " vertex", ref: labelBase, id})),
      edges: edgePairs.map(([u, v]) => ({a: c[u], b: c[v], kind: "body-edge", priority: SNAP_PRIORITY["body-edge"], label: labelBase + " edge", ref: labelBase, id})),
      faces: facePts.map(p => ({point: p, kind: "body-face", priority: SNAP_PRIORITY["body-face"], label: labelBase + " face centre", ref: labelBase, id}))
    };
  }

  function extractMeshFeatures(inst, opts = {}) {
    const P = inst.batch?.positions, I = inst.batch?.indices, M = inst.matrix;
    if (!P?.length || !I?.length) return {vertices: [], edges: [], faces: []};
    const labelBase = inst.ref || inst.batch?.name || "Body";
    const id = inst.id || null;
    const maxTriangles = opts.maxTriangles > 0 ? opts.maxTriangles : MAX_FEATURE_TRIANGLES;
    const creaseDot = Number.isFinite(opts.creaseDot) ? opts.creaseDot : DEFAULT_CREASE_DOT;
    const maxVertices = opts.maxVertices > 0 ? opts.maxVertices : MAX_MESH_VERTICES;
    const maxEdges = opts.maxEdges > 0 ? opts.maxEdges : MAX_MESH_EDGES;
    const maxFaces = opts.maxFaces > 0 ? opts.maxFaces : MAX_MESH_FACES;
    const quant = v => Math.round(v * 200); // 0.005 mm vertex merge grid
    const triCount = I.length / 3;

    // Fast bounded fallback for very dense curved STEP meshes (e.g. 50k+ triangle connectors):
    // emit exact oriented-AABB corners/edges/faces plus a uniform stride sample of surface vertices.
    if (triCount > maxTriangles) {
      let lb = inst.batch?.box;
      if (!lb) {
        lb = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
        for (let i = 0; i < P.length; i += 3) {
          for (let k = 0; k < 3; k++) {
            const v = P[i + k];
            if (v < lb[k]) lb[k] = v;
            if (v > lb[k + 3]) lb[k + 3] = v;
          }
        }
      }
      const base = extractBoxFeatures(lb, M, labelBase, id);
      const seen = new Set(base.vertices.map(v => quant(v.point[0]) + "," + quant(v.point[1]) + "," + quant(v.point[2])));
      const totalV = P.length / 3;
      const sampleBudget = Math.max(0, maxVertices - base.vertices.length);
      const stride = sampleBudget > 0 ? Math.max(1, Math.floor(totalV / sampleBudget)) : totalV;
      for (let vi = 0; vi < totalV && base.vertices.length < maxVertices; vi += stride) {
        const i = vi * 3;
        const wp = transformPoint3(M, [P[i], P[i + 1], P[i + 2]]);
        const key = quant(wp[0]) + "," + quant(wp[1]) + "," + quant(wp[2]);
        if (seen.has(key)) continue;
        seen.add(key);
        base.vertices.push({point: wp, kind: "body-vertex", priority: SNAP_PRIORITY["body-vertex"], label: labelBase + " vertex", ref: labelBase, id});
      }
      return {...base, truncated: true};
    }

    const vMap = new Map(), vList = [], vRemap = new Int32Array(P.length / 3);
    for (let i = 0; i < P.length; i += 3) {
      const wp = transformPoint3(M, [P[i], P[i + 1], P[i + 2]]);
      const key = quant(wp[0]) + "," + quant(wp[1]) + "," + quant(wp[2]);
      let idx = vMap.get(key);
      if (idx === undefined) { idx = vList.length; vMap.set(key, idx); vList.push(wp); }
      vRemap[i / 3] = idx;
    }
    // Group triangles of one plane that share edges into faces, each kept in its first triangle, and detect feature edges.
    // Two leads can lie in one plane, with nothing between them.
    const edgeMap = new Map(), tris = [];
    const faceOf = t => { while (t.in) { if (t.in.in) t.in = t.in.in; t = t.in; } return t; };
    const join = (t, u) => {
      let a = faceOf(t), b = faceOf(u);
      if (a === b) return;
      if (a.sz < b.sz) { const tmp = a; a = b; b = tmp; }
      b.in = a; a.sz += b.sz; a.w += b.w; for (let k = 0; k < 3; k++) a.s[k] += b.s[k];
    };
    for (let t = 0; t < I.length; t += 3) {
      const ia = vRemap[I[t]], ib = vRemap[I[t + 1]], ic = vRemap[I[t + 2]];
      if (ia === ib || ib === ic || ic === ia) continue;
      const a = vList[ia], b = vList[ib], c = vList[ic];
      const cr = cross3(sub3(b, a), sub3(c, a)), area2 = len3(cr);
      if (!(area2 > 1e-10)) continue;
      const n = [cr[0] / area2, cr[1] / area2, cr[2] / area2];
      const planeD = dot3(n, a);
      const fKey = Math.round(n[0] * 50) + "," + Math.round(n[1] * 50) + "," + Math.round(n[2] * 50) + "," + Math.round(planeD * 50);
      const tri = {fKey, in: null, sz: 1, w: area2, s: [0, 1, 2].map(k => (a[k] + b[k] + c[k]) / 3 * area2)};
      tris.push(tri);
      for (const [u, v] of [[ia, ib], [ib, ic], [ic, ia]]) {
        const ek = u < v ? u + ":" + v : v + ":" + u;
        const prev = edgeMap.get(ek);
        if (!prev) { edgeMap.set(ek, {u, v, n, feature: true, tris: [tri]}); continue; }
        if (dot3(prev.n, n) > creaseDot) prev.feature = false;
        for (const other of prev.tris) if (other.fKey === fKey) join(tri, other);
        prev.tris.push(tri);
      }
    }

    let rawEdges = [];
    for (const e of edgeMap.values()) {
      if (!e.feature) continue;
      const pa = vList[e.u], pb = vList[e.v];
      const dx = pb[0] - pa[0], dy = pb[1] - pa[1], dz = pb[2] - pa[2];
      rawEdges.push({u: e.u, v: e.v, a: pa, b: pb, len2: dx * dx + dy * dy + dz * dz});
    }
    let truncated = false;
    if (rawEdges.length > maxEdges) {
      rawEdges.sort((a, b) => b.len2 - a.len2);
      rawEdges = rawEdges.slice(0, maxEdges);
      truncated = true;
    }
    const edges = rawEdges.map(e => ({a: e.a, b: e.b, kind: "body-edge", priority: SNAP_PRIORITY["body-edge"], label: labelBase + " edge", ref: labelBase, id}));

    let rawFaces = tris.filter(f => !f.in && f.w > 1e-8);
    if (rawFaces.length > maxFaces) {
      rawFaces.sort((a, b) => b.w - a.w);
      rawFaces = rawFaces.slice(0, maxFaces);
      truncated = true;
    }
    const faces = rawFaces.map(f => ({point: f.s.map(v => v / f.w), kind: "body-face", priority: SNAP_PRIORITY["body-face"], label: labelBase + " face centre", ref: labelBase, id}));

    let keptVerts;
    if (vList.length <= maxVertices) {
      keptVerts = vList;
    } else {
      truncated = true;
      const picked = new Set();
      keptVerts = [];
      for (const e of rawEdges) {
        if (!picked.has(e.u) && keptVerts.length < maxVertices) { picked.add(e.u); keptVerts.push(vList[e.u]); }
        if (!picked.has(e.v) && keptVerts.length < maxVertices) { picked.add(e.v); keptVerts.push(vList[e.v]); }
      }
      if (keptVerts.length < maxVertices) {
        const remain = maxVertices - keptVerts.length;
        const step = Math.max(1, Math.floor(vList.length / remain));
        for (let i = 0; i < vList.length && keptVerts.length < maxVertices; i += step) {
          if (!picked.has(i)) { picked.add(i); keptVerts.push(vList[i]); }
        }
      }
    }
    const vertices = keptVerts.map(p => ({point: p, kind: "body-vertex", priority: SNAP_PRIORITY["body-vertex"], label: labelBase + " vertex", ref: labelBase, id}));
    return truncated ? {vertices, edges, faces, truncated: true} : {vertices, edges, faces};
  }

  // The board's outline and cutouts as contours, their arcs kept.
  function boardContours(doc) {
    const BS = globalThis.WaffleBoardShape, shape = BS.current(doc, {fitArcs: true});
    if (!shape) return [];
    return [{contour: shape.contour, kind: "Board"}, ...Array.from(BS.profileCutouts(shape), cut => ({contour: cut.contour, kind: "Cutout"}))];
  }

  function extractSnapTargets(project, doc, opts = {}) {
    const defs = defsOf(project, opts.defs);
    const elevations = opts.elevations || computeLayerElevations(doc, defs, {geometryView: opts.geometryView, boardThickness: opts.boardThickness});
    const includeInner = !!opts.includeInner;
    const hiddenInner = new Set(opts.hiddenInnerLayers || []);
    const visibleInst = opts.visibleInst || (() => true);
    const topEntry = elevations.copper.get("Top") || elevations.ordered[0];
    const botEntry = elevations.copper.get("Bottom") || elevations.ordered[elevations.ordered.length - 1];
    const zBoardTop = elevations.substrate[1], zBoardBot = elevations.substrate[0];
    const points = [], edges = [], components = [];
    const stats = {pads: 0, vias: 0, holes: 0, boardVertices: 0, boardEdges: 0, bodyVertices: 0, bodyEdges: 0, bodyFaces: 0};

    const places = elevations.places;
    // A copper layer's elevation at a board point; none where the stack there has no such layer.
    function entryAt(entry, at, drill = false) {
      if (!places || !entry) return entry;
      const z = (drill ? places.hole(at) : places.at(at)).copper.get(entry.key);
      return z && {...entry, z0: z[0], z1: z[1], zMid: (z[0] + z[1]) / 2};
    }
    const layerSnapVisible = layer => !isInnerKey(layer) || (includeInner && !hiddenInner.has(layer));
    const foldPlan = opts.foldT > 0 && globalThis.WaffleFlexFold?.hasBends?.(doc)
      ? (() => { try { return globalThis.WaffleFlexFold.plan(doc, defs); } catch { return null; } })()
      : null;
    const foldStates = foldPlan ? globalThis.WaffleFlexFold.stateOf(foldPlan, opts.foldT) : null;
    const mapPt = p => foldPlan ? globalThis.WaffleFlexFold.pointAt(foldPlan, p, opts.foldT, foldStates).p : p;

    // 1. Pads, vias, drills, mounting holes
    const addPadTargets = (pad, parent) => {
      const at = padCenter2D(pad, parent);
      const x = at[0], y = -at[1];
      const baseName = parent
        ? "Pad " + (parent.ref || parent.id) + (pad.number != null && pad.number !== "" ? "." + pad.number : "")
        : (pad.number != null && pad.number !== "" ? "Pad " + pad.number : "Pad");

      if (pad.drill > 0) {
        const plated = padIsPlated(pad, parent);
        const kind = plated ? "pad" : "hole";
        const label = plated ? baseName : (parent ? "Hole " + (parent.ref || parent.id) : "Mounting hole");
        const from = pad.fromLayer && elevations.copper.has(pad.fromLayer) ? pad.fromLayer : topEntry.key;
        const to = pad.toLayer && elevations.copper.has(pad.toLayer) ? pad.toLayer : botEntry.key;
        const topL = copperIndex(from) <= copperIndex(to) ? from : to;
        const botL = topL === from ? to : from;
        const A = elevations.copper.get(topL) || topEntry, B = elevations.copper.get(botL) || botEntry;
        const isThrough = topL === topEntry.key && botL === botEntry.key;
        const [zBot, zTop] = placedSpan(places?.hole(at), topL, botL, isThrough, Math.min(A.z0, B.z0), Math.max(A.z1, B.z1));
        if (!(zTop > zBot + 1e-6)) return;
        if (layerSnapVisible(topL)) {
          points.push({point: mapPt([x, y, zTop]), kind, priority: SNAP_PRIORITY[kind], label: label + " (" + topL + ")", layer: topL, ref: parent?.ref || null, id: parent?.id || pad.id || null});
          if (plated) stats.pads++; else stats.holes++;
        }
        if (layerSnapVisible(botL)) {
          points.push({point: mapPt([x, y, zBot]), kind, priority: SNAP_PRIORITY[kind], label: label + " (" + botL + ")", layer: botL, ref: parent?.ref || null, id: parent?.id || pad.id || null});
          if (plated) stats.pads++; else stats.holes++;
        }

        if (includeInner) {
          for (const entry of elevations.ordered) {
            if (entry.side !== "Inner" || hiddenInner.has(entry.key)) continue;
            const idx = copperIndex(entry.key);
            if (idx < Math.min(copperIndex(from), copperIndex(to)) || idx > Math.max(copperIndex(from), copperIndex(to))) continue;
            const zMid = entryAt(entry, at, true)?.zMid;
            if (zMid == null || zMid < zBot - 1e-5 || zMid > zTop + 1e-5) continue;
            points.push({point: mapPt([x, y, zMid]), kind, priority: SNAP_PRIORITY[kind], label: label + " (" + entry.key + ")", layer: entry.key, ref: parent?.ref || null, id: parent?.id || pad.id || null});
            if (plated) stats.pads++; else stats.holes++;
          }
        }
        return;
      }

      const layer = padEffectiveLayer(pad, parent);
      const entry = entryAt(elevations.copper.get(layer), at);
      if (!entry) return;
      if (entry.side === "Inner" && (!includeInner || hiddenInner.has(entry.key))) return;
      const z = entry.side === "Top" ? entry.z1 : entry.side === "Bottom" ? entry.z0 : entry.zMid;
      points.push({point: mapPt([x, y, z]), kind: "pad", priority: SNAP_PRIORITY.pad, label: entry.side === "Top" ? baseName : baseName + " (" + layer + ")", layer, ref: parent?.ref || null, id: parent?.id || pad.id || null});
      stats.pads++;
    };

    for (const item of doc?.items || []) {
      if (item.kind === "via") {
        const span = resolveViaSpan(item, elevations, doc);
        const bds = resolveBackdrills(item, span, elevations);
        const at = [item.x, item.y], {zBot, zTop, topBd, botBd} = trimBarrelBackdrillZ(span, bds, places?.hole(at));
        if (!(zTop > zBot + 1e-6)) continue;
        const topLayer = topBd ? topBd.stopLayer : span.from;
        const botLayer = botBd ? botBd.stopLayer : span.to;
        const topSuffix = topBd ? topBd.stopLayer + " stub" : span.from;
        const botSuffix = botBd ? botBd.stopLayer + " stub" : span.to;
        const tag = item.net ? "Via " + item.net : "Via centre";
        if (layerSnapVisible(topLayer)) {
          points.push({point: mapPt([item.x, -item.y, zTop]), kind: "via", priority: SNAP_PRIORITY.via, label: tag + " (" + topSuffix + ")", layer: topLayer, id: item.id || null});
          stats.vias++;
        }
        if (layerSnapVisible(botLayer)) {
          points.push({point: mapPt([item.x, -item.y, zBot]), kind: "via", priority: SNAP_PRIORITY.via, label: tag + " (" + botSuffix + ")", layer: botLayer, id: item.id || null});
          stats.vias++;
        }
        if (includeInner) {
          for (const key of span.connectedLayers) {
            if (!isInnerKey(key) || hiddenInner.has(key)) continue;
            const e = entryAt(elevations.copper.get(key), at, true);
            if (!e || e.zMid < zBot - 1e-5 || e.zMid > zTop + 1e-5) continue;
            points.push({point: mapPt([item.x, -item.y, e.zMid]), kind: "via", priority: SNAP_PRIORITY.via, label: tag + " (" + key + ")", layer: key, id: item.id || null});
            stats.vias++;
          }
        }
      } else if (item.kind === "pad") {
        addPadTargets(item, null);
      } else if (item.kind === "part") {
        const fp = readFootprint(defs, item, doc);
        for (const pad of fp?.pads || []) addPadTargets(pad, item);
      } else if (item.kind === "hole" && item.drill > 0) {
        const [hzBot, hzTop] = places?.hole([item.x, item.y]).body ?? [zBoardBot, zBoardTop];
        points.push({point: mapPt([item.x, -item.y, hzTop]), kind: "hole", priority: SNAP_PRIORITY.hole, label: "Mounting hole (Top)", layer: "Top", id: item.id || null});
        points.push({point: mapPt([item.x, -item.y, hzBot]), kind: "hole", priority: SNAP_PRIORITY.hole, label: "Mounting hole (Bottom)", layer: "Bottom", id: item.id || null});
        stats.holes += 2;
      }
    }

    // 2. Board outline & cutout vertices and edges (Top & Bottom Z faces, per-region for rigid-flex)
    if (opts.includeBoard !== false) {
      // bodyAt gives the board's faces at a corner; a cutout's edge across a step in height has no straight edge to snap to.
      const BS = globalThis.WaffleBoardShape, round = s => s.kind === "arc", F = globalThis.WaffleFlexFold;
      const sameCircle = (s, o) => round(s) && round(o) && Math.hypot(s.c[0] - o.c[0], s.c[1] - o.c[1], s.r - o.r) < 1e-5;
      const emitLoop = (contour, loopKind, bodyAt) => {
        for (const [face, faceName] of [[1, "Top"], [0, "Bottom"]]) {
          const at = (p, z) => mapPt([p[0], -p[1], z]), z = p => bodyAt(p)[face];
          const point = (p, z, what) => points.push({point: at(p, z), kind: "board-vertex", priority: SNAP_PRIORITY["board-vertex"], label: loopKind + " " + what + " (" + faceName + ")", layer: faceName});
          contour.forEach((s, i) => {
            const pts = round(s) ? BS.arcPoints(s, 0.05) : [s.a, s.b];
            // Two arcs of one circle meet without a corner.
            if (!sameCircle(s, contour.at(i - 1))) { point(pts[0], z(pts[0]), "corner"); stats.boardVertices++; }
            if (round(s) && !contour.slice(0, i).some(o => sameCircle(s, o))) point(s.c, z(pts[0]), "arc centre");
            for (let k = 1; k < pts.length; k++) {
              const h = z(pts[k - 1]);
              if (h !== z(pts[k])) continue;
              // An edge that runs through a bend follows its curve; a point on an arc is on the arc, not on its chord.
              const run = foldPlan ? F.cutSegment(foldPlan, pts[k - 1], pts[k]) : [pts[k - 1], pts[k]];
              for (let n = 1; n < run.length; n++) {
                const p = run[n - 1], q = run[n], edge = {a: at(p, h), b: at(q, h), kind: "board-edge", priority: SNAP_PRIORITY["board-edge"], label: loopKind + " edge (" + faceName + ")", layer: faceName};
                if (round(s)) edge.on = t => {
                  const d = [0, 1].map(k => p[k] + (q[k] - p[k]) * t - s.c[k]), l = s.r / Math.hypot(...d);
                  return at([s.c[0] + d[0] * l, s.c[1] + d[1] * l], h);
                };
                edges.push(edge);
              }
              stats.boardEdges++;
            }
          });
        }
      };
      if (places?.split) for (const {body, regions} of places.list) for (const r of regions)
        emitLoop(BS.fromPolygon(r.points, {fitArcs: true}).contour, r.name || (r.flex ? "Flex" : "Board"), () => body);
      for (const {contour, kind} of boardContours(doc))
        if (!places?.split || kind === "Cutout") emitLoop(contour, kind, places ? p => places.at(p).body : () => elevations.substrate);
    }

    // 3. Component body / STEP mesh vertices, feature edges, and face centers
    if (opts.includeComponents !== false && opts.scene?.batches) {
      const seenInst = new Set();
      for (const batch of opts.scene.batches) {
        if (batch.kind !== "component") continue;
        for (const inst of batch.instances || []) {
          if (!visibleInst(inst) || seenInst.has(inst)) continue;
          seenInst.add(inst);
          const vCount = (batch.positions?.length || 0) / 3;
          if (vCount > 0 && (opts.eagerComponents || vCount <= 256)) {
            const feat = extractMeshFeatures(inst);
            for (const v of feat.vertices) { points.push(v); stats.bodyVertices++; }
            for (const e of feat.edges) { edges.push(e); stats.bodyEdges++; }
            for (const f of feat.faces) { points.push(f); stats.bodyFaces++; }
          } else if (vCount > 0) {
            components.push({inst, features: null});
          }
        }
      }
    }

    return {points, edges, components, elevations, stats};
  }

  function snapMeasurePoint(targets, query = {}) {
    const fallback = query.fallbackPoint || null;
    const fallbackLabel = query.fallbackLabel || "Surface";
    if (query.enabled === false || !targets) {
      return {
        snapped: false, point: fallback, kind: fallback ? "surface" : "none",
        label: fallback ? fallbackLabel : "", priority: SNAP_PRIORITY.surface,
        screenDist: null, rayDist: null, target: null
      };
    }

    const ray = query.ray;
    const vp = query.vp || null;
    const viewport = query.viewport || null;
    const pointer = query.pointer || null;
    const useScreen = !!(vp && viewport && pointer && viewport[0] > 0 && viewport[1] > 0);
    const snapRadiusPx = query.snapRadiusPx > 0 ? query.snapRadiusPx : 14;
    const worldSnapRadius = query.worldSnapRadius > 0 ? query.worldSnapRadius : 0.75;
    const clip = query.clip || null;
    const clipped = p => !!(clip && dot3(p, clip.n) > clip.d + 1e-6);

    let best = null;
    // Compare candidate against current best:
    // Reject targets occluded behind an opaque hit surface when maxDepth is finite and !allowOccluded,
    // and those that query.hidden(point) says are out of view.
    // Otherwise priority tier wins strictly inside the snap radius, then closer distance.
    const maxDepth = Number.isFinite(query.maxDepth) ? query.maxDepth : Infinity;
    const allowOccluded = !!query.allowOccluded;
    const occluded = cand => cand.rayT > maxDepth + 0.35;
    const better = (cand, best) => {
      if (occluded(cand) !== occluded(best)) return !occluded(cand);
      if (cand.priority !== best.priority) return cand.priority < best.priority;
      const dCand = useScreen ? cand.screenDist : cand.rayDist;
      const dBest = useScreen ? best.screenDist : best.rayDist;
      if (Math.abs(dCand - dBest) > (useScreen ? 1.0 : 1e-4)) return dCand < dBest;
      return cand.rayT < best.rayT;
    };
    const consider = cand => { if ((allowOccluded || !occluded(cand)) && (!best || better(cand, best)) && !query.hidden?.(cand.point)) best = cand; };

    const testPoint = (tp) => {
      const p = tp.point;
      if (clipped(p)) return;
      const rd = ray ? pointRayDistance(p, ray.o, ray.d) : {dist: 0, t: 0};
      if (ray && rd.t < 0) return;
      if (useScreen) {
        const s = projectScreen(vp, p, viewport[0], viewport[1]);
        if (!s) return;
        const sd = Math.hypot(s[0] - pointer[0], s[1] - pointer[1]);
        if (sd <= snapRadiusPx) {
          consider({snapped: true, point: p, kind: tp.kind, label: tp.label, priority: tp.priority, screenDist: sd, rayDist: rd.dist, rayT: rd.t, target: tp});
        }
      } else if (ray) {
        if (rd.dist <= worldSnapRadius) {
          consider({snapped: true, point: p, kind: tp.kind, label: tp.label, priority: tp.priority, screenDist: null, rayDist: rd.dist, rayT: rd.t, target: tp});
        }
      }
    };

    const testEdge = (te) => {
      if (clipped(te.a) && clipped(te.b)) return;
      if (useScreen) {
        const sa = projectScreen(vp, te.a, viewport[0], viewport[1]);
        const sb = projectScreen(vp, te.b, viewport[0], viewport[1]);
        if (!sa || !sb) return;
        const hit = closestScreenSegment(pointer[0], pointer[1], sa, sb);
        if (hit.dist > snapRadiusPx) return;
        // Perspective-correct interpolation along the 3D segment using closest ray-segment when ray is available.
        let p, rayDist = 0, rayT = 0;
        if (ray) {
          const rs = closestRaySegment(ray.o, ray.d, te.a, te.b);
          p = te.on?.(rs.segT) || rs.point; rayDist = rs.dist; rayT = rs.rayT;
        } else {
          const t = hit.t;
          p = te.on?.(t) || [te.a[0] + (te.b[0] - te.a[0]) * t, te.a[1] + (te.b[1] - te.a[1]) * t, te.a[2] + (te.b[2] - te.a[2]) * t];
        }
        if (clipped(p)) return;
        const sp = projectScreen(vp, p, viewport[0], viewport[1]);
        const sd = sp ? Math.hypot(sp[0] - pointer[0], sp[1] - pointer[1]) : hit.dist;
        if (sd <= snapRadiusPx) {
          consider({snapped: true, point: p, kind: te.kind, label: te.label, priority: te.priority, screenDist: sd, rayDist, rayT, target: te});
        }
      } else if (ray) {
        const rs = closestRaySegment(ray.o, ray.d, te.a, te.b);
        const p = te.on?.(rs.segT) || rs.point;
        if (rs.dist <= worldSnapRadius && !clipped(p)) {
          consider({snapped: true, point: p, kind: te.kind, label: te.label, priority: te.priority, screenDist: null, rayDist: rs.dist, rayT: rs.rayT, target: te});
        }
      }
    };

    for (const tp of targets.points || []) testPoint(tp);
    for (const te of targets.edges || []) testEdge(te);

    // Lazy AABB-pruned inspection of large STEP component meshes.
    // Derive AABB world padding from snapRadiusPx and camera depth so snapping works when zoomed out.
    if (targets.components?.length && ray) {
      const focal = useScreen ? Math.hypot(vp[1], vp[5], vp[9]) : 0;
      for (const comp of targets.components) {
        const box = comp.inst.box;
        let pad = Math.max(worldSnapRadius * 1.5, 0.5);
        if (useScreen && focal > 1e-6) {
          const cx = (box[0] + box[3]) / 2, cy = (box[1] + box[4]) / 2, cz = (box[2] + box[5]) / 2;
          const halfDiag = Math.hypot(box[3] - box[0], box[4] - box[1], box[5] - box[2]) / 2;
          const wClip = vp[3] * cx + vp[7] * cy + vp[11] * cz + vp[15];
          const depth = Math.max(0.1, (wClip > 1e-6 ? wClip : Math.hypot(cx - ray.o[0], cy - ray.o[1], cz - ray.o[2])) + halfDiag);
          pad = Math.max(pad, (2 * depth / (viewport[1] * focal)) * (snapRadiusPx + 2));
        }
        if (!rayNearBox(ray.o, ray.d, box, pad)) continue;
        if (!comp.features) comp.features = extractMeshFeatures(comp.inst);
        for (const v of comp.features.vertices) testPoint(v);
        for (const f of comp.features.faces) testPoint(f);
        for (const e of comp.features.edges) testEdge(e);
      }
    }

    if (best) {
      const {rayT: _unused, ...out} = best;
      return out;
    }
    return {
      snapped: false,
      point: fallback,
      kind: fallback ? "surface" : "none",
      label: fallback ? fallbackLabel : "",
      priority: SNAP_PRIORITY.surface,
      screenDist: null,
      rayDist: null,
      target: null
    };
  }

  function formatDistance(mm, units = "mm", digits) {
    const U = globalThis.Waffle?.units;
    const u = U?.normal ? U.normal(units) : (units === "mil" ? "mil" : "mm");
    const d = digits ?? (u === "mil" ? 2 : 3);
    const val = u === "mil" ? mm / 0.0254 : mm;
    const num = Math.abs(val) < 1e-12 ? (0).toFixed(d) : val.toFixed(d);
    return num + " " + u;
  }

  function computeMeasurement(a, b, units = "mm") {
    const U = globalThis.Waffle?.units;
    const unit = U?.normal ? U.normal(units) : (units === "mil" ? "mil" : "mm");
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const d = Math.hypot(dx, dy, dz), dxy = Math.hypot(dx, dy);
    const digits = unit === "mil" ? 2 : 3;
    const fmtNum = mm => {
      const v = unit === "mil" ? mm / 0.0254 : mm;
      return Math.abs(v) < 1e-12 ? (0).toFixed(digits) : v.toFixed(digits);
    };
    const formatted = {
      d: fmtNum(d) + " " + unit,
      dx: fmtNum(dx),
      dy: fmtNum(dy),
      dz: fmtNum(dz),
      dxy: fmtNum(dxy) + " " + unit
    };
    return {
      a: a.slice(), b: b.slice(),
      d, dx, dy, dz, dxy, unit, formatted,
      shortText: formatted.d,
      text: "Distance " + formatted.d + " · ΔX " + formatted.dx + " · ΔY " + formatted.dy + " · ΔZ " + formatted.dz
    };
  }

  return Object.freeze({
    DEFAULT_BOARD_THICKNESS,
    DEFAULT_COPPER_THICKNESS,
    DEFAULT_BARREL_WALL,
    INNER_COPPER_PALETTE,
    BARREL_COPPER,
    BACKDRILL_BORE_COLOR,
    SNAP_PRIORITY,
    computeLayerElevations,
    buildInnerCopperMeshes,
    innerCopperSteps,
    collectPlatedFeatures,
    buildPlatedBarrelMeshes,
    barrelSteps,
    extractSnapTargets,
    extractMeshFeatures,
    snapMeasurePoint,
    computeMeasurement,
    formatDistance
  });
})();
