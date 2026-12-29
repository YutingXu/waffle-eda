"use strict";
// Lasso selection (Altium: Edit › Select › Lasso Select, S then L).
//
// Drag a freeform outline around objects; on release every object fully inside it is
// selected. Clicks without a drag add polygon vertices instead; Enter, a double click or a
// click on the first vertex closes the outline. Shift adds to the selection, Ctrl/Cmd removes
// from it, otherwise the lasso replaces it. Escape or right-click cancels. The selection
// filter (pcb-edit.js) and layer visibility apply through the host's selectable().
// Works on schematics and boards. The live outline is drawn by a canvas overlay: dashed
// while open, with the objects that would be selected highlighted.
//
// Pure helpers (tests): WaffleLasso.contains(poly, p), WaffleLasso.inside(poly, points),
// WaffleLasso.pick(doc, defs, poly, {selectable, query}) → ids, WaffleLasso.combine(current, ids, mode).
globalThis.WaffleLasso = (() => {
  const A = () => globalThis.Waffle;
  const G = () => globalThis.WaffleGeometry;
  // Even-odd point in polygon.
  function contains(poly, p) { return G().inRing(p, poly); }
  function bbox(poly) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < poly.length; i++) {
      const x = poly[i][0], y = poly[i][1];
      if (Number.isNaN(x) || Number.isNaN(y)) return [NaN, NaN, NaN, NaN];
      if (x < x0) x0 = x; if (y < y0) y0 = y;
      if (x > x1) x1 = x; if (y > y1) y1 = y;
    }
    return [x0, y0, x1, y1];
  }
  // Indexed polygon for large freeform outlines: 1D horizontal y-slabs accelerate even-odd
  // ray-casting and a lazy 2D uniform edge grid accelerates strict segment-edge crossing tests.
  function polyIndex(poly, b = bbox(poly)) {
    const M = poly.length, [minX, minY, maxX, maxY] = b;
    if (M < 16 || !Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) return null;
    const spanX = maxX - minX, spanY = maxY - minY;
    const slabCount = spanY > 0 ? Math.min(256, Math.max(8, M >> 1)) : 0;
    const invSlab = slabCount ? slabCount / spanY : 0;
    if (!Number.isFinite(spanX) || !Number.isFinite(spanY) || !Number.isFinite(invSlab) ||
        (spanX > 0 && !Number.isFinite(64 / spanX)) || (spanY > 0 && !Number.isFinite(64 / spanY))) return null;
    const ax = new Float64Array(M), ay = new Float64Array(M), bx = new Float64Array(M), by = new Float64Array(M);
    const ex0 = new Float64Array(M), ey0 = new Float64Array(M), ex1 = new Float64Array(M), ey1 = new Float64Array(M);
    const slabs = slabCount ? Array.from({length: slabCount}, () => []) : null, tallSlabs = [];
    for (let i = 0, j = M - 1; i < M; j = i++) {
      const a = poly[i], c = poly[j];
      const xA = a[0], yA = a[1], xB = c[0], yB = c[1];
      ax[i] = xA; ay[i] = yA; bx[i] = xB; by[i] = yB;
      const lx = xA < xB ? xA : xB, hx = xA < xB ? xB : xA;
      const ly = yA < yB ? yA : yB, hy = yA < yB ? yB : yA;
      ex0[i] = lx; ex1[i] = hx; ey0[i] = ly; ey1[i] = hy;
      if (slabCount && yA !== yB) {
        let s0 = Math.floor((ly - minY) * invSlab), s1 = Math.floor((hy - minY) * invSlab);
        if (s0 < 0) s0 = 0; else if (s0 >= slabCount) s0 = slabCount - 1;
        if (s1 < 0) s1 = 0; else if (s1 >= slabCount) s1 = slabCount - 1;
        if (s1 - s0 > 16) tallSlabs.push(i);
        else for (let s = s0; s <= s1; s++) slabs[s].push(i);
      }
    }
    let grid = null;
    function ensureGrid() {
      if (grid) return grid;
      const gx = spanX > 0 ? Math.min(64, Math.max(4, Math.round(Math.sqrt(M)))) : 1;
      const gy = spanY > 0 ? Math.min(64, Math.max(4, Math.round(Math.sqrt(M)))) : 1;
      const invX = spanX > 0 ? gx / spanX : 0, invY = spanY > 0 ? gy / spanY : 0;
      const cells = new Array(gx * gy), wide = [];
      for (let i = 0; i < M; i++) {
        let cx0 = Math.floor((ex0[i] - minX) * invX), cx1 = Math.floor((ex1[i] - minX) * invX);
        let cy0 = Math.floor((ey0[i] - minY) * invY), cy1 = Math.floor((ey1[i] - minY) * invY);
        if (cx0 < 0) cx0 = 0; else if (cx0 >= gx) cx0 = gx - 1;
        if (cx1 < 0) cx1 = 0; else if (cx1 >= gx) cx1 = gx - 1;
        if (cy0 < 0) cy0 = 0; else if (cy0 >= gy) cy0 = gy - 1;
        if (cy1 < 0) cy1 = 0; else if (cy1 >= gy) cy1 = gy - 1;
        if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > 16) wide.push(i);
        else for (let cy = cy0; cy <= cy1; cy++) {
          const row = cy * gx;
          for (let cx = cx0; cx <= cx1; cx++) {
            const idx = row + cx;
            (cells[idx] || (cells[idx] = [])).push(i);
          }
        }
      }
      return grid = {gx, gy, invX, invY, cells, wide, seen: new Uint32Array(M), stamp: 0};
    }
    function containsPoint(p) {
      if (!slabCount) return false;
      const x = p[0], y = p[1];
      if (!(x >= minX && x <= maxX && y >= minY && y < maxY)) return false;
      let s = Math.floor((y - minY) * invSlab);
      if (s < 0) s = 0; else if (s >= slabCount) s = slabCount - 1;
      let ins = false;
      const crosses = G().crosses, bucket = slabs[s];
      for (let k = 0; k < bucket.length; k++) {
        const e = bucket[k];
        if (crosses(x, y, ax[e], ay[e], bx[e], by[e])) ins = !ins;
      }
      for (let k = 0; k < tallSlabs.length; k++) {
        const e = tallSlabs[k];
        if (crosses(x, y, ax[e], ay[e], bx[e], by[e])) ins = !ins;
      }
      return ins;
    }
    function crossesSegment(p0, p1) {
      const x0 = p0[0], y0 = p0[1], x1 = p1[0], y1 = p1[1];
      if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return false;
      const sx0 = x0 < x1 ? x0 : x1, sx1 = x0 < x1 ? x1 : x0;
      const sy0 = y0 < y1 ? y0 : y1, sy1 = y0 < y1 ? y1 : y0;
      if (!(sx1 >= minX && sx0 <= maxX && sy1 >= minY && sy0 <= maxY)) return false;
      const gr = ensureGrid(), geo = G();
      const {gx, gy, invX, invY, cells, wide, seen} = gr;
      if (++gr.stamp === 0xffffffff) { seen.fill(0); gr.stamp = 1; }
      const stamp = gr.stamp;
      for (let k = 0; k < wide.length; k++) {
        const e = wide[k];
        if (ex0[e] <= sx1 && ex1[e] >= sx0 && ey0[e] <= sy1 && ey1[e] >= sy0 &&
            geo.strictCrossing(p0, p1, poly[e], poly[e === 0 ? M - 1 : e - 1])) return true;
      }
      let cx0 = Math.floor((sx0 - minX) * invX), cx1 = Math.floor((sx1 - minX) * invX);
      let cy0 = Math.floor((sy0 - minY) * invY), cy1 = Math.floor((sy1 - minY) * invY);
      if (cx0 < 0) cx0 = 0; else if (cx0 >= gx) cx0 = gx - 1;
      if (cx1 < 0) cx1 = 0; else if (cx1 >= gx) cx1 = gx - 1;
      if (cy0 < 0) cy0 = 0; else if (cy0 >= gy) cy0 = gy - 1;
      if (cy1 < 0) cy1 = 0; else if (cy1 >= gy) cy1 = gy - 1;
      for (let cy = cy0; cy <= cy1; cy++) {
        const row = cy * gx;
        for (let cx = cx0; cx <= cx1; cx++) {
          const bucket = cells[row + cx];
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const e = bucket[k];
            if (seen[e] === stamp) continue;
            seen[e] = stamp;
            if (ex0[e] <= sx1 && ex1[e] >= sx0 && ey0[e] <= sy1 && ey1[e] >= sy0 &&
                geo.strictCrossing(p0, p1, poly[e], poly[e === 0 ? M - 1 : e - 1])) return true;
          }
        }
      }
      return false;
    }
    return {containsPoint, crossesSegment};
  }
  function insideWithIndex(poly, idx, points, segments = true) {
    if (poly.length < 3 || !points.length) return false;
    if (idx) {
      for (let k = 0; k < points.length; k++) if (!idx.containsPoint(points[k])) return false;
      if (segments && points.length > 1) for (let k = 1; k < points.length; k++)
        if (idx.crossesSegment(points[k - 1], points[k])) return false;
      return true;
    }
    for (const p of points) if (!contains(poly, p)) return false;
    if (segments && points.length > 1) for (let k = 1; k < points.length; k++)
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) if (G().strictCrossing(points[k - 1], points[k], poly[i], poly[j])) return false;
    return true;
  }
  // Every point inside, and (for polylines) no segment leaves through an edge of a concave outline.
  function inside(poly, points, segments = true) {
    if (poly.length < 3 || !points.length) return false;
    const idx = poly.length >= 16 && points.length >= 8 ? polyIndex(poly) : null;
    return insideWithIndex(poly, idx, points, segments);
  }
  // Points that stand for an item: its outline points; tracks and wires keep their order so
  // their segments are checked too. Parts use their drawn geometry (pads, body, pins).
  function pointsOf(item, doc, defs) {
    try { return A().itemPoints(item, defs?.get?.(item.def), doc.kind) || []; } catch { return item.points || (Number.isFinite(item.x) ? [[item.x, item.y]] : []); }
  }
  function pickItems(doc, defs, poly, {selectable = null, query = null, boxes = null} = {}) {
    if (!doc || poly.length < 3) return [];
    const b = bbox(poly), cand = query ? query(b) : doc.items;
    let idx;
    const out = [];
    for (const i of cand) {
      if (selectable && !selectable(i)) continue;
      const pts = pointsOf(i, doc, defs);
      if (!pts.length) continue;
      let outside = false, px0 = Infinity, py0 = Infinity, px1 = -Infinity, py1 = -Infinity;
      for (let k = 0; k < pts.length; k++) {
        const x = pts[k][0], y = pts[k][1];
        if (Number.isNaN(x) || Number.isNaN(y) || x < b[0] || x > b[2] || y < b[1] || y > b[3]) { outside = true; break; }
        if (boxes) {
          if (x < px0) px0 = x; if (y < py0) py0 = y;
          if (x > px1) px1 = x; if (y > py1) py1 = y;
        }
      }
      if (outside) continue;
      if (idx === undefined) idx = cand.length >= 2 ? polyIndex(poly, b) : null;
      if (insideWithIndex(poly, idx, pts, !!i.points)) {
        out.push(i.id);
        if (boxes) boxes.push([px0, py0, px1, py1]);
      }
    }
    return out;
  }
  function pick(doc, defs, poly, opts = {}) { return pickItems(doc, defs, poly, opts); }
  function combine(current, ids, mode) {
    if (mode === "add") return [...new Set([...current, ...ids])];
    if (mode === "remove") { const drop = new Set(ids); return current.filter(id => !drop.has(id)); }
    return ids.slice();
  }

  // ------------------------------------------------------------------ interactive tool
  let host = null, session = null;
  // editor.js liveTools. Delete takes back the last point, and with none does nothing: the selection is left alone.
  const mode = {name: "lasso", mode: true, live: () => !!session, get drag() { return !!session?.down; }, press, move, drop,
    double() { close(); return true; }, cancel() { if (session.down) { session.points.length = session.kept; session.down = session.dragging = false; refresh(); } else stop(false); },
    get commands() { return session ? {delete: takeBack} : null; }};
  function takeBack() { if (!session.down && session.points.length) { session.points.pop(); refresh(); } }
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  function modeOf(e) { return e.ctrlKey || e.metaKey ? "remove" : e.shiftKey ? "add" : "replace"; }
  function activePane() { return host.panes().find(p => p.active) || null; }
  function preview(boxes = null) {
    if (!session) return [];
    const poly = session.cursor && !session.dragging ? [...session.points, session.cursor] : session.points;
    if (poly.length < 3) return [];
    const d = host.doc(), defs = host.defs(), v = host.view();
    return pickItems(d, defs, poly, {selectable: i => host.selectable(i), query: b => v.query ? v.query(d, defs, b) : d.items, boxes});
  }
  function hint() {
    const m = session?.mode === "add" ? " (adding)" : session?.mode === "remove" ? " (removing)" : "";
    host.info(session?.points.length ? "Lasso" + m + ": " + session.hits.length + " object" + (session.hits.length === 1 ? "" : "s") + " inside · release, Enter or double-click to select · Escape cancels"
      : "Lasso select: drag around objects, or click to place outline points. Shift adds, Ctrl/⌘ removes. Escape cancels.");
  }
  function refresh() { if (session) { const boxes = []; session.hits = preview(boxes); session.hitBoxes = boxes; } hint(); host.redraw(); }
  function mark() { const pane = activePane(); if (pane) host.setCursor?.("lasso", "crosshair", {canvas: pane.canvas, layer: "mode"}); }
  function start() {
    if (host.addLiveTool?.(mode) === false) return;
    session = {points: [], cursor: null, dragging: false, down: false, mode: "replace", hits: [], hitBoxes: [], doc: host.currentId()};
    mark();
    hint();
  }
  function stop(apply) {
    const s = session; if (!s) return;
    s.cursor = null;
    const ids = apply && s.doc === host.currentId() && s.points.length >= 3 ? preview() : [];
    session = null;
    host.clearCursor?.("lasso");
    if (apply && s.doc === host.currentId()) {
      const next = combine(host.selection(), ids, s.mode);
      host.select(next, next[0] || null);
      host.info(ids.length ? (s.mode === "remove" ? ids.length + " removed by lasso" : ids.length + " selected by lasso") + " · " + next.length + " in selection" : "The lasso enclosed nothing selectable.");
    } else if (!apply) host.info("Lasso cancelled.");
    host.redraw();
  }
  function close() {
    if (!session) return;
    if (session.points.length < 3) { stop(false); return; }
    stop(true);
  }
  const pixels = n => n / (host.view().scale?.() || 1);
  function press(p, e) {
    session.mode = modeOf(e);
    if (session.points.length >= 3 && dist(p, session.points[0]) < pixels(8)) { close(); return true; }
    session.down = true; session.kept = session.points.length;
    if (!session.points.length) session.points.push(p);
    refresh();
    return true;
  }
  function move(p) {
    if (session.down) {
      session.dragging = true;
      if (dist(p, session.points.at(-1)) > pixels(3)) session.points.push(p);
    }
    session.cursor = p;
    refresh();
  }
  function drop(p) {
    const was = session.dragging; session.down = session.dragging = false;
    if (was) { close(); return; }
    // A click: add a vertex (the first one was placed on press).
    if (dist(p, session.points.at(-1)) > 1e-9) session.points.push(p);
    refresh();
  }
  // With the keyboard on the drawing. A text field or a dialog keeps its keys, and Escape is the editor's.
  function onKey(e) {
    if (!session || e.target !== document.body && e.target !== activePane()?.canvas) return;
    if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); close(); }
  }
  function overlay(ctx, {scale}) {
    const s = session; if (!s || !s.points.length) return;
    const px = 1 / scale;
    const pts = s.cursor && !s.dragging ? [...s.points, s.cursor] : s.points;
    const color = s.mode === "remove" ? "#ff6b6b" : s.mode === "add" ? "#7ee787" : "#58a6ff";
    ctx.save();
    // Objects that would change: outlined in the lasso colour.
    if (s.hitBoxes?.length) {
      ctx.strokeStyle = color; ctx.lineWidth = 2 * px; ctx.globalAlpha = .9;
      const g = 3 * px;
      for (let k = 0; k < s.hitBoxes.length; k++) {
        const b = s.hitBoxes[k];
        ctx.strokeRect(b[0] - g, b[1] - g, b[2] - b[0] + 2 * g, b[3] - b[1] + 2 * g);
      }
    }
    ctx.globalAlpha = 1;
    ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
    for (const p of pts.slice(1)) ctx.lineTo(p[0], p[1]);
    if (pts.length > 2) { ctx.closePath(); ctx.fillStyle = color + "1f"; ctx.fill(); }
    ctx.strokeStyle = color; ctx.lineWidth = 1.5 * px; ctx.setLineDash([6 * px, 4 * px]); ctx.stroke(); ctx.setLineDash([]);
    if (!s.dragging) for (const p of s.points) { ctx.beginPath(); ctx.arc(p[0], p[1], 3 * px, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill(); }
    ctx.restore();
  }
  function attach(h) {
    host = h;
    host.registerAction("lasso-select", start);
    host.addRenderer(d => session && d.id === session.doc ? {overlay} : null);
    host.on?.("document", () => { if (session) stop(false); });
    // A pane change or a refresh of the same project (a workspace window's mirror) keeps a Lasso on its document.
    const follow = () => { if (session) { if (session.doc !== host.currentId()) stop(false); else mark(); } };
    host.on?.("replace", follow);
    host.on?.("tool", t => { if (session && t !== "select") stop(false); });
    host.on?.("panes", follow);
    if (typeof window === "undefined") return;
    window.addEventListener("keydown", onKey, true);
  }
  globalThis.WaffleNavCommon?.ready?.(attach);
  return Object.freeze({contains, inside, pick, combine, start: () => host && start(), cancel: () => stop(false), active: () => !!session, attach});
})();
