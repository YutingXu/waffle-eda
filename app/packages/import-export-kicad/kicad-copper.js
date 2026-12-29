"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleLayers && typeof require === "function") require("../../kernel/model/layers.js");
if (!globalThis.WaffleResolvedLand && typeof require === "function") require("../../kernel/geometry/resolved-land.js");
// Spatial copper and zone barrel-touch index shared by import-kicad.js (remove_unused_layers)
// and kicad-export.js (zone_layer_connections). Headless: uses no page or UI code.
globalThis.WaffleKiCadCopper = (() => {
  const EPS = 1e-4, CELL = 4, WIDE_CELLS = 64;
  const G = WaffleGeometry;
  const {boxGrid, safeCell, inRing, inRingAt, inFlatRing, pointSegmentDistanceSquared: ptSeg2, segmentDistanceSquared: segSeg2} = G;

  const keyOf = (layer, net) => layer + "\0" + (net || "");
  const partKey = (layer, partId) => layer + "\0\u0001" + partId;
  const overlap = (a, b) => !(a[0] > b[2] + EPS || a[2] < b[0] - EPS || a[1] > b[3] + EPS || a[3] < b[1] - EPS);

  function boxOf(pts, pad = 0) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of pts) {
      if (p[0] < x0) x0 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[0] > x1) x1 = p[0];
      if (p[1] > y1) y1 = p[1];
    }
    return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
  }

  function segTouchesCore(ax, ay, bx, by, core, tol) {
    const tol2 = tol * tol, len = core.length;
    if (len === 1) return ptSeg2(core[0][0], core[0][1], ax, ay, bx, by) <= tol2;
    if (len === 2) return segSeg2(core[0][0], core[0][1], core[1][0], core[1][1], ax, ay, bx, by) <= tol2;
    if (inRingAt(ax, ay, core) || inRingAt(bx, by, core)) return true;
    for (let i = 0, j = len - 1; i < len; j = i++)
      if (segSeg2(core[j][0], core[j][1], core[i][0], core[i][1], ax, ay, bx, by) <= tol2) return true;
    return false;
  }

  function ptDistCore(px, py, core) {
    const len = core.length;
    if (len === 1) return Math.hypot(px - core[0][0], py - core[0][1]);
    if (len === 2) return Math.sqrt(ptSeg2(px, py, core[0][0], core[0][1], core[1][0], core[1][1]));
    if (inRingAt(px, py, core)) return 0;
    let best = Infinity;
    for (let i = 0, j = len - 1; i < len; j = i++) best = Math.min(best, ptSeg2(px, py, core[j][0], core[j][1], core[i][0], core[i][1]));
    return Math.sqrt(best);
  }

  function circleTouchesCore(e, core, r) {
    const minD = ptDistCore(e.cx, e.cy, core);
    if (e.hw == null) return minD <= r + e.r + EPS;
    if (minD > r + e.r + e.hw + EPS) return false;
    let maxD = 0;
    for (const p of core) maxD = Math.max(maxD, Math.hypot(e.cx - p[0], e.cy - p[1]));
    return maxD + r >= e.r - e.hw - EPS;
  }

  function ringTouchesCore(ring, core, r) {
    const len = ring.length;
    if (len < 3) return false;
    if (inRing(core[0], ring)) return true;
    for (let i = 0, j = len - 1; i < len; j = i++)
      if (segTouchesCore(ring[j][0], ring[j][1], ring[i][0], ring[i][1], core, r + EPS)) return true;
    return false;
  }

  function flatRingsTouchCore(rings, core, r) {
    let inside = false;
    const [px, py] = core[0];
    for (const xy of rings) if (inFlatRing(px, py, xy)) inside = !inside;
    if (inside) return true;
    const tol = r + EPS;
    for (const xy of rings) {
      const m = xy.length >> 1;
      for (let i = 0, j = m - 1; i < m; j = i++)
        if (segTouchesCore(xy[2 * j], xy[2 * j + 1], xy[2 * i], xy[2 * i + 1], core, tol)) return true;
    }
    return false;
  }

  function coreTouchesCore(a, ra, b, rb) {
    const tol = ra + rb + EPS;
    if (b.length === 1) return ptDistCore(b[0][0], b[0][1], a) <= tol;
    if (a.length === 1) return ptDistCore(a[0][0], a[0][1], b) <= tol;
    if (a.length >= 3 && inRing(b[0], a) || b.length >= 3 && inRing(a[0], b)) return true;
    const edges = c => c.length === 2 ? [[c[0], c[1]]] : c.map((p, i) => [c[(i + c.length - 1) % c.length], p]);
    for (const [p, q] of edges(b)) if (segTouchesCore(p[0], p[1], q[0], q[1], a, tol)) return true;
    return false;
  }

  function hitCopper(e, core, r, ownerId, at) {
    if (e.kind === "seg") return segTouchesCore(e.ax, e.ay, e.bx, e.by, core, r + e.hw + EPS);
    if (e.kind === "circle") return circleTouchesCore(e, core, r);
    if (e.kind === "ring") return ringTouchesCore(e.ring, core, r + e.hw);
    if (e.kind === "pad") {
      if (ownerId != null && e.ownerId === ownerId && (!at || Math.hypot(e.at[0] - at[0], e.at[1] - at[1]) < 1e-4)) return false;
      return coreTouchesCore(core, r, e.core, e.r);
    }
    return false;
  }

  function copperIndex() {
    const copper = new Map(), zones = new Map();
    const putCopper = (key, entry, x0, y0, x1, y1) => {
      if (!(x0 <= x1 && y0 <= y1)) return;
      let b = copper.get(key);
      if (!b) copper.set(key, b = {items: [], wide: [], grid: boxGrid(CELL)});
      const cx0 = Math.floor(x0 / CELL), cy0 = Math.floor(y0 / CELL), cx1 = Math.floor(x1 / CELL), cy1 = Math.floor(y1 / CELL);
      if (!safeCell(cx0) || !safeCell(cy0) || !safeCell(cx1) || !safeCell(cy1) || (cx1 - cx0 + 1) * (cy1 - cy0 + 1) > WIDE_CELLS) {
        entry.box = [x0, y0, x1, y1]; b.wide.push(entry); return;
      }
      const id = b.items.length;
      b.items.push(entry);
      b.grid.insert(id, x0, y0, x1, y1);
    };
    const putZone = (key, entry, b) => {
      if (!(b[0] <= b[2] && b[1] <= b[3])) return;
      let z = zones.get(key);
      if (!z) zones.set(key, z = {items: [], wide: [], levels: new Map()});
      let size = CELL;
      const fits = s => {
        const cx0 = Math.floor(b[0] / s), cy0 = Math.floor(b[1] / s), cx1 = Math.floor(b[2] / s), cy1 = Math.floor(b[3] / s);
        return safeCell(cx0) && safeCell(cy0) && safeCell(cx1) && safeCell(cy1) && (cx1 - cx0 + 1) * (cy1 - cy0 + 1) <= 24;
      };
      while (Number.isFinite(size) && !fits(size)) size *= 4;
      if (!Number.isFinite(size)) { z.wide.push(entry); return; }
      const id = z.items.length;
      z.items.push(entry);
      let grid = z.levels.get(size);
      if (!grid) z.levels.set(size, grid = boxGrid(size));
      grid.insert(id, b[0], b[1], b[2], b[3]);
    };

    return {
      addPath(layer, net, points, hw, closed = false, partId = null) {
        if (!points || points.length < 2) return;
        const key = partId != null ? partKey(layer, partId) : keyOf(layer, net);
        const add = (a, b) => putCopper(key, {kind: "seg", ax: a[0], ay: a[1], bx: b[0], by: b[1], hw},
          Math.min(a[0], b[0]) - hw, Math.min(a[1], b[1]) - hw, Math.max(a[0], b[0]) + hw, Math.max(a[1], b[1]) + hw);
        for (let i = 1; i < points.length; i++) add(points[i - 1], points[i]);
        if (closed && points.length > 2) add(points.at(-1), points[0]);
      },
      addCircle(layer, net, cx, cy, r, partId = null, strokeHalfWidth = null) {
        if (!(r >= 0)) return;
        const reach = r + (strokeHalfWidth ?? 0);
        putCopper(partId != null ? partKey(layer, partId) : keyOf(layer, net), {kind: "circle", cx, cy, r, ...(strokeHalfWidth != null ? {hw: strokeHalfWidth} : {})}, cx - reach, cy - reach, cx + reach, cy + reach);
      },
      addFilledRing(layer, net, ring, hw = 0, partId = null) {
        if (!ring || ring.length < 3) return;
        const b = boxOf(ring, hw);
        putCopper(partId != null ? partKey(layer, partId) : keyOf(layer, net), {kind: "ring", ring, hw}, b[0], b[1], b[2], b[3]);
      },
      addPad(layer, net, ownerId, at, core, r) {
        const b = boxOf(core, r);
        putCopper(keyOf(layer, net), {kind: "pad", ownerId, at, core, r}, b[0], b[1], b[2], b[3]);
      },
      addPourRegion(region, poursApi) {
        if (!region?.bounds || !region.layer) return;
        putZone(keyOf(region.layer, region.net), {kind: "pour", box: region.bounds, region, poursApi, pc: null}, region.bounds);
      },
      addUnfilledZone(zone) {
        if (!zone?.points || zone.points.length < 3) return;
        const b = boxOf(zone.points);
        putZone(keyOf(zone.layer, zone.net), {kind: "zone", box: b, zone}, b);
      },
      queryCopper(layer, net, core, r, ownerId, at, partId) {
        const b = boxOf(core, r);
        if (!(b[0] <= b[2] && b[1] <= b[3])) return false;
        const hits = key => {
          const entry = copper.get(key);
          if (!entry) return false;
          for (const e of entry.wide) if (overlap(b, e.box) && hitCopper(e, core, r, ownerId, at)) return true;
          let found = false;
          entry.grid.query(b[0] - EPS, b[1] - EPS, b[2] + EPS, b[3] + EPS, id => {
            if (hitCopper(entry.items[id], core, r, ownerId, at)) { found = true; return true; }
          });
          return found;
        };
        return hits(keyOf(layer, net)) || partId != null && hits(partKey(layer, partId));
      },
      queryZone(layer, net, core, r, allowsZone) {
        const entry = zones.get(keyOf(layer, net));
        if (!entry) return false;
        const b = boxOf(core, r);
        if (!(b[0] <= b[2] && b[1] <= b[3])) return false;
        const test = e => {
          if (!overlap(b, e.box)) return false;
          if (e.kind === "pour") {
            const pc = e.pc ?? (e.pc = G.pouredCopper(e.poursApi, e.region));
            const rings = pc.where((x0, y0, x1, y1) => !(x0 > b[2] + EPS || x1 < b[0] - EPS || y0 > b[3] + EPS || y1 < b[1] - EPS), true);
            return rings.length > 0 && flatRingsTouchCore(rings, core, r);
          }
          return (!allowsZone || allowsZone(e.zone)) && ringTouchesCore(e.zone.points, core, r);
        };
        for (const e of entry.wide) if (test(e)) return true;
        let found = false;
        for (const grid of entry.levels.values()) {
          grid.query(b[0] - EPS, b[1] - EPS, b[2] + EPS, b[3] + EPS, id => {
            if (test(entry.items[id])) { found = true; return true; }
          });
          if (found) return true;
        }
        return false;
      }
    };
  }

  // Index all board copper and zones to determine which spanned copper layers connect to a via/pad barrel.
  // isFixed(padOrVia, layer): when provided, layers where it returns false are omitted so adjacent removable
  // lands do not mutually keep each other alive during remove_unused_layers resolution.
  function indexBoard(doc, {copperLayers, regions, footprintOf, viaDiameter, isFixed = null}) {
    const idx = copperIndex(), A = Waffle, RL = WaffleResolvedLand, isCopper = l => WaffleLayers.index(l) >= 0;
    const addPadGeom = (p, parent, ownerId) => {
      const net = RL.padNet(p, parent) || "", padAt = parent ? A.world([p.x, p.y], parent) : [p.x, p.y];
      if (p.kind === "via") {
        for (const layer of copperLayers) if (WaffleLayers.onLayer("Multi", layer, p) && (!isFixed || isFixed(p, layer))) {
          const d = viaDiameter(p, layer);
          if (d > 0) idx.addPad(layer, net, ownerId, padAt, [padAt], d / 2);
        }
        return;
      }
      const layers = p.layer === "Multi" ? copperLayers : isCopper(p.layer) ? [p.layer] : [];
      for (const layer of layers) {
        if (isFixed && !isFixed(p, layer)) continue;
        const land = RL.film(p, layer, copperLayers);
        if (land) {
          const {at, angle, mirror} = RL.place(land, parent), {core, r} = RL.core(land, at, angle, mirror);
          idx.addPad(layer, net, ownerId, padAt, core, r);
        }
      }
    };
    for (const item of doc.items) {
      if (item.kind === "track" && isCopper(item.layer)) idx.addPath(item.layer, item.net, item.points, (item.width || 0) / 2);
      else if (item.kind === "graphic" && !item.keepout && !item.cutout && isCopper(item.layer)) {
        if (item.fill && item.points?.length >= 3) idx.addFilledRing(item.layer, item.net, item.points, item.strokeOutline ? (item.width || 0) / 2 : 0);
        else idx.addPath(item.layer, item.net, item.points, (item.width || 0) / 2, !!item.closed);
      } else if (item.kind === "via" || item.kind === "pad") addPadGeom(item, null, item.id);
      else if (item.kind === "part") {
        const g = footprintOf(item);
        if (!g) continue;
        for (const s of g.shapes || []) {
          if (s.keepout || s.cutout || !isCopper(s.layer)) continue;
          const net = s.net || "", partId = net ? null : item.id;
          if (s.kind === "circle") {
            const c = A.world([s.x, s.y], item);
            if (s.fill) idx.addCircle(s.layer, net, c[0], c[1], (s.r || 0) + (s.strokeOutline ? (s.width || 0) / 2 : 0), partId);
            else idx.addCircle(s.layer, net, c[0], c[1], s.r || 0, partId, (s.width || 0) / 2);
          } else if (s.points?.length >= 2) {
            const pts = s.points.map(q => A.world(q, item));
            if (s.fill && pts.length >= 3) idx.addFilledRing(s.layer, net, pts, s.strokeOutline ? (s.width || 0) / 2 : 0, partId);
            else idx.addPath(s.layer, net, pts, (s.width || 0) / 2, !!s.closed, partId);
          }
        }
        for (const p of g.pads || []) addPadGeom(p, item, item.id);
      }
    }
    const filled = new Set();
    if (globalThis.WafflePCBPours) for (const r of regions || []) if (isCopper(r.layer)) {
      if (r.polygon != null) filled.add(r.polygon + "\0" + r.layer);
      idx.addPourRegion(r, globalThis.WafflePCBPours);
    }
    for (const item of doc.items) if (item.kind === "polygon" && !item.cutout && !item.shelved && isCopper(item.layer) && !filled.has(item.id + "\0" + item.layer)) {
      idx.addUnfilledZone(item);
    }
    return idx;
  }

  return Object.freeze({copperIndex, indexBoard});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleKiCadCopper;
