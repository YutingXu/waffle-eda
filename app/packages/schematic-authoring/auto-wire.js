"use strict";
// Point-to-point schematic auto-wire (Place › Auto-wire): orthogonal A* router on the
// schematic grid that avoids component bodies, unrelated hotspots and collinear wire overlaps.
globalThis.WaffleAutoWire = (() => {
  const A = () => globalThis.Waffle;
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const eps = 1e-4, BIT_BLOCKED = 1, BIT_BODY = 2, BIT_HWIRE = 4, BIT_VWIRE = 8;
  const near = (a, b) => Math.abs(a - b) < eps;

  function simplify(pts) {
    const clean = [];
    for (const p of pts) {
      if (clean.length && Math.hypot(p[0] - clean.at(-1)[0], p[1] - clean.at(-1)[1]) <= 1e-6) continue;
      if (clean.length >= 2) {
        const a = clean.at(-2), b = clean.at(-1);
        if (Math.abs((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) < 1e-6) { clean[clean.length - 1] = p; continue; }
      }
      clean.push(p);
    }
    return clean;
  }

  // Reusable generation-stamped scratch buffers for A* (avoids multi-MB allocations per move).
  const scratch = {cellFlags: new Uint8Array(0), gScore: new Float64Array(0), parent: new Int32Array(0), gGen: new Uint32Array(0), cGen: new Uint32Array(0), gen: 0, heapF: [], heapS: []};
  function ensureScratch(cells, states) {
    if (scratch.cellFlags.length < cells) scratch.cellFlags = new Uint8Array(cells);
    scratch.cellFlags.fill(0, 0, cells);
    if (scratch.gScore.length < states) {
      scratch.gScore = new Float64Array(states);
      scratch.parent = new Int32Array(states);
      scratch.gGen = new Uint32Array(states);
      scratch.cGen = new Uint32Array(states);
      scratch.gen = 0;
    }
    if (++scratch.gen >= 0x7fffffff) { scratch.gGen.fill(0); scratch.cGen.fill(0); scratch.gen = 1; }
    scratch.heapF.length = scratch.heapS.length = 0;
  }

  // onto: obstacles on the same grid that these are added to, in a copy.
  function prepareObstacles(doc, defs, g, onto = null) {
    const W = A(), [blockedPts, bodyBoxes, hSegs, vSegs] = onto ? [onto.blockedPts.slice(), onto.bodyBoxes.slice(), onto.hSegs.slice(), onto.vSegs.slice()] : [[], [], [], []];
    const addBlock = p => {
      const ix = Math.round(p[0] / g), iy = Math.round(p[1] / g);
      if (Math.hypot(ix * g - p[0], iy * g - p[1]) < g * 0.45) blockedPts.push(ix, iy);
    };
    const addSeg = (segs, c, a0, b0) => {
      const ic = Math.round(c / g);
      if (Math.abs(ic * g - c) < g * 0.35) segs.push(ic, Math.ceil(Math.min(a0, b0) / g), Math.floor(Math.max(a0, b0) / g));
    };
    const masked = globalThis.WaffleSchObjects?.maskedIds?.(doc, defs);
    for (const item of doc?.items || []) {
      if (masked?.has(item.id) || W.isImplicitWire?.(item)) continue;
      if (item.kind === "part") {
        const def = defs?.get ? defs.get(item.def) : defs?.[item.def];
        for (const pin of def ? W.pins(item, def, "schematic") : []) if (!pin.hidden) addBlock(pin.at);
        const pts = def?.symbol?.shapes ? def.symbol.shapes.filter(sh => sh.style !== "pin" && sh.kind !== "text").flatMap(sh =>
          (sh.kind === "circle" ? [[sh.x - sh.r, sh.y - sh.r], [sh.x + sh.r, sh.y + sh.r]] : sh.points || []).map(q => W.world(q, item))) : [];
        const b = pts.length ? W.bounds(pts) : null;
        if (b) {
          const m = g * 0.15;
          bodyBoxes.push(Math.ceil((b[0] + m) / g), Math.floor((b[2] - m) / g), Math.ceil((b[1] + m) / g), Math.floor((b[3] - m) / g));
        }
      } else if (item.kind === "wire" && item.points?.length >= 2) {
        for (const pt of item.points) addBlock(pt);
        for (let n = 1; n < item.points.length; n++) {
          const a = item.points[n - 1], b = item.points[n];
          if (near(a[1], b[1])) addSeg(hSegs, a[1], a[0], b[0]);
          else if (near(a[0], b[0])) addSeg(vSegs, a[0], a[1], b[1]);
        }
      } else if (item.kind === "junction" || item.kind === "netlabel") addBlock([item.x, item.y]);
      else if (globalThis.WaffleSchObjects?.KINDS?.has(item.kind)) for (const pt of WaffleSchObjects.hotspots(item)) addBlock(pt);
    }
    return {grid: g, blockedPts, bodyBoxes, hSegs, vSegs};
  }

  function attachEndpoints(gridPts, from, to) {
    const W = A();
    if (!gridPts.length) return simplify(W.pathBetween(from, to));
    const out = gridPts.map(p => p.slice());
    const attach = (pt, atEnd) => {
      const idx = atEnd ? out.length - 1 : 0, end = out[idx];
      if (W.same(pt, end)) return;
      const nb = out.length >= 2 ? out[atEnd ? idx - 1 : 1] : null;
      const corner = nb && near(end[0], nb[0]) ? [end[0], pt[1]] : [pt[0], end[1]];
      if (nb && (near(end[1], nb[1]) || near(end[0], nb[0]))) out[idx] = corner;
      else if (atEnd) out.push(corner); else out.unshift(corner);
      if (atEnd) out.push(pt.slice()); else out.unshift(pt.slice());
    };
    attach(from, false); attach(to, true);
    return simplify(out);
  }

  function routeGrid(doc, defs, s, t, g, opts = {}) {
    const toWorld = (ix, iy) => [+(ix * g).toFixed(6), +(iy * g).toFixed(6)];
    const pad = Math.max(10, Math.ceil(20 / g)), maxSpan = opts.maxCells || 160;
    const clampSpan = (a, b) => {
      let lo = Math.min(a, b) - pad, hi = Math.max(a, b) + pad;
      if (hi - lo > maxSpan) { const mid = (a + b) >> 1; lo = Math.min(a, b, mid - (maxSpan >> 1)); hi = Math.max(a, b, mid + (maxSpan >> 1)); }
      return [lo, hi];
    };
    const [minX, maxX] = clampSpan(s[0], t[0]), [minY, maxY] = clampSpan(s[1], t[1]);
    const cols = maxX - minX + 1, rows = maxY - minY + 1, cells = cols * rows;
    if (cells > 65000) return null;

    const totalStates = cells * 4;
    ensureScratch(cells, totalStates);
    const {cellFlags, gScore, parent, gGen, cGen, gen, heapF, heapS} = scratch;
    const idx = (ix, iy) => (iy - minY) * cols + (ix - minX);
    const inBounds = (ix, iy) => ix >= minX && ix <= maxX && iy >= minY && iy <= maxY;
    const isEnd = (ix, iy) => (ix === s[0] && iy === s[1]) || (ix === t[0] && iy === t[1]);

    const {blockedPts, bodyBoxes, hSegs, vSegs} = opts.obstacles?.grid === g ? opts.obstacles : prepareObstacles(doc, defs, g);
    for (let i = 0; i < blockedPts.length; i += 2) {
      const ix = blockedPts[i], iy = blockedPts[i + 1];
      if (inBounds(ix, iy) && !isEnd(ix, iy)) cellFlags[idx(ix, iy)] |= BIT_BLOCKED;
    }
    for (let i = 0; i < bodyBoxes.length; i += 4) {
      const x0 = Math.max(minX, bodyBoxes[i]), x1 = Math.min(maxX, bodyBoxes[i + 1]), y0 = Math.max(minY, bodyBoxes[i + 2]), y1 = Math.min(maxY, bodyBoxes[i + 3]);
      for (let iy = y0; iy <= y1; iy++) {
        const rowBase = (iy - minY) * cols - minX;
        for (let ix = x0; ix <= x1; ix++) if (!isEnd(ix, iy)) cellFlags[rowBase + ix] |= BIT_BODY;
      }
    }
    for (let i = 0; i < hSegs.length; i += 3) {
      const iy = hSegs[i];
      if (iy < minY || iy > maxY) continue;
      const rowBase = (iy - minY) * cols - minX;
      for (let ix = Math.max(minX, hSegs[i + 1]), x1 = Math.min(maxX, hSegs[i + 2]); ix <= x1; ix++) cellFlags[rowBase + ix] |= BIT_HWIRE;
    }
    for (let i = 0; i < vSegs.length; i += 3) {
      const ix = vSegs[i];
      if (ix < minX || ix > maxX) continue;
      for (let iy = Math.max(minY, vSegs[i + 1]), y1 = Math.min(maxY, vSegs[i + 2]); iy <= y1; iy++) cellFlags[idx(ix, iy)] |= BIT_VWIRE;
    }

    function push(f, st) {
      let i = heapF.length; heapF.push(f); heapS.push(st);
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heapF[p] <= f) break;
        heapF[i] = heapF[p]; heapS[i] = heapS[p]; i = p;
      }
      heapF[i] = f; heapS[i] = st;
    }
    function pop() {
      const top = heapS[0], lastF = heapF.pop(), lastS = heapS.pop();
      if (heapF.length) {
        let i = 0; const n = heapF.length;
        for (;;) {
          let l = (i << 1) + 1, r = l + 1, best = i;
          if (l < n && heapF[l] < (best === i ? lastF : heapF[best])) best = l;
          if (r < n && heapF[r] < (best === i ? lastF : heapF[best])) best = r;
          if (best === i) break;
          heapF[i] = heapF[best]; heapS[i] = heapS[best]; i = best;
        }
        heapF[i] = lastF; heapS[i] = lastS;
      }
      return top;
    }

    const startCell = idx(s[0], s[1]), goalCell = idx(t[0], t[1]);
    const h = (ix, iy) => Math.abs(ix - t[0]) + Math.abs(iy - t[1]);
    const startSt = startCell * 4;
    gScore[startSt] = 0; parent[startSt] = -1; gGen[startSt] = gen;
    push(h(s[0], s[1]), startSt);

    let bestGoal = -1, expanded = 0, limit = Math.min(totalStates, 90000);
    while (heapF.length && expanded++ < limit) {
      const st = pop();
      if (cGen[st] === gen) continue;
      cGen[st] = gen;
      const cell = st >> 2, dir = st & 3;
      if (cell === goalCell) { bestGoal = st; break; }
      const ix = minX + (cell % cols), iy = minY + Math.floor(cell / cols);
      const curG = gScore[st], curFlags = cellFlags[cell], hasParent = parent[st] !== -1;
      for (let nd = 0; nd < 4; nd++) {
        if ((dir ^ 1) === nd && hasParent) continue;
        const [dx, dy] = DIRS[nd], nx = ix + dx, ny = iy + dy;
        if (!inBounds(nx, ny)) continue;
        const nCell = idx(nx, ny), goal = nCell === goalCell, nFlags = cellFlags[nCell];
        if (!goal && (nFlags & BIT_BLOCKED)) continue;
        const horiz = nd < 2, wireBit = horiz ? BIT_HWIRE : BIT_VWIRE, crossBit = horiz ? BIT_VWIRE : BIT_HWIRE;
        if ((curFlags & wireBit) && (nFlags & wireBit)) continue;
        const bend = nd !== dir && hasParent;
        if (bend && (curFlags & (BIT_HWIRE | BIT_VWIRE)) && cell !== startCell) continue;
        const nextG = curG + 1 + (bend ? 2.5 : 0) + (!goal && (nFlags & BIT_BODY) ? 60 : 0) + (!goal && (nFlags & crossBit) ? 4 : 0);
        const nSt = nCell * 4 + nd;
        if (gGen[nSt] !== gen || nextG < gScore[nSt]) {
          gGen[nSt] = gen; gScore[nSt] = nextG; parent[nSt] = st;
          push(nextG + h(nx, ny), nSt);
        }
      }
    }

    if (bestGoal < 0) return null;
    const rev = [];
    for (let cur = bestGoal; cur !== -1; cur = parent[cur]) { const c = cur >> 2; rev.push(toWorld(minX + (c % cols), minY + Math.floor(c / cols))); }
    return rev.reverse();
  }

  // strict: null when nothing is free, instead of a plain path across what is in the way.
  function route(doc, defs, from, to, opts = {}) {
    const W = A();
    if (!from || !to) return [];
    if (W.same(from, to)) return [from.slice()];
    const g = Math.max(0.254, Number(opts.grid) || doc?.grid || 1.27);
    const s = [Math.round(from[0] / g), Math.round(from[1] / g)], t = [Math.round(to[0] / g), Math.round(to[1] / g)];
    if (s[0] === t[0] && s[1] === t[1]) {
      return simplify(!near(from[0], to[0]) && !near(from[1], to[1]) ? [from.slice(), [to[0], from[1]], to.slice()] : [from.slice(), to.slice()]);
    }
    const cache = opts.cache, key = cache ? s[0] + "," + s[1] + ":" + t[0] + "," + t[1] : null;
    const gridPts = cache && cache.lastCellKey === key ? cache.lastGridPts : routeGrid(doc, defs, s, t, g, opts);
    if (cache && cache.lastCellKey !== key) { cache.lastCellKey = key; cache.lastGridPts = gridPts; }
    return gridPts ? attachEndpoints(gridPts, from, to) : opts.strict ? null : simplify(W.pathBetween(from, to));
  }

  // ------------------------------------------------------------------ interactive tool
  let host = null, runToken = 0, session = null;
  function clearSession(token = null) {
    if (token != null && session?.token !== token) return;
    if (session?.rafId) (globalThis.cancelAnimationFrame || clearTimeout)(session.rafId);
    session = null;
  }
  const drawOverlay = (ctx, o) => {
    const p = host?.pointer?.(), d = host?.doc();
    if (!session || !p || d?.kind !== "schematic" || !session.current()) return;
    const pts = route(d, host.defs(), session.origin, p, {obstacles: session.obstacles, grid: session.grid, cache: session});
    if (pts.length < 2) return;
    ctx.save();
    ctx.strokeStyle = globalThis.WaffleSchAppearance?.wire || "#000080";
    ctx.lineWidth = Math.max(1.5 / (o.scale || 1), 0.254);
    ctx.setLineDash([4 / (o.scale || 1), 3 / (o.scale || 1)]);
    ctx.beginPath(); ctx.moveTo(...pts[0]); for (let i = 1; i < pts.length; i++) ctx.lineTo(...pts[i]); ctx.stroke();
    ctx.restore();
  };
  async function run() {
    const d = host?.doc?.();
    if (d?.kind !== "schematic") { host?.info?.("Open a schematic sheet first."); return; }
    const token = ++runToken; clearSession();
    const current = WaffleProjectSession.capture(host, {document:true, revision:true});
    const a = await host.pickPoint("Auto-Wire: click the start pin or point. Escape cancels.");
    if (token !== runToken || !a || !current()) return;
    const g = Math.max(0.254, d?.grid || 1.27), obstacles = prepareObstacles(d, host.defs(), g);
    const cur = session = {token, current, origin: a, grid: g, obstacles, lastCellKey: null, lastGridPts: null, rafId: 0};
    const c = host.canvas?.(), raf = globalThis.requestAnimationFrame || (fn => setTimeout(fn, 16));
    const move = () => { if (!cur.rafId && session === cur) cur.rafId = raf(() => { cur.rafId = 0; if (session === cur) host.redraw?.(); }); };
    c?.addEventListener("pointermove", move);
    let b;
    try { b = await host.pickPoint("Auto-Wire: click the destination pin or point."); }
    finally { c?.removeEventListener("pointermove", move); if (session === cur) { clearSession(token); host.redraw?.(); } }
    if (token !== runToken || !b || !current()) return;
    const pts = route(d, host.defs(), a, b, {obstacles, grid: g});
    if (pts.length < 2) { host.info?.("Start and destination are the same point."); return; }
    const wire = {id: A().id(), kind: "wire", points: pts};
    let touched = [wire];
    host.edit(() => {
      d.items.push(wire);
      touched = [wire, ...(globalThis.WaffleWireEdit?.finish?.(d, host.defs(), [wire]) || [])];
    }, "Auto-Wire", () => touched);
    host.info?.("Auto-wired (" + (pts.length - 1) + " segment" + (pts.length === 2 ? "" : "s") + ").");
  }
  function attach(h) {
    host = h;
    const reset = () => { runToken++; clearSession(); };
    if (h.onProjectScope) h.onProjectScope(s => s.add(reset)); else h.on?.("replace", reset);
    h.addRenderer?.((d, info) => session && info?.active && d?.kind === "schematic" ? {overlay: drawOverlay} : null);
    h.registerAction?.("sch-auto-wire", run);
  }
  globalThis.WaffleNavCommon?.ready(attach);

  return Object.freeze({route, simplify, prepareObstacles, run, attach});
})();
