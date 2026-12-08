"use strict";
// Point-to-point schematic auto-wire (Place › Auto-Wire): orthogonal A* router on the
// schematic grid that routes around component bodies, unrelated pins/hotspots and
// collinear wire overlaps while allowing clean perpendicular wire crossings.
globalThis.WaffleAutoWire = (() => {
  const A = () => globalThis.Waffle;
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const eps = 1e-4;

  function simplify(pts) {
    const clean = [];
    for (const p of pts) {
      if (clean.length && Math.hypot(p[0] - clean[clean.length - 1][0], p[1] - clean[clean.length - 1][1]) <= 1e-6) continue;
      if (clean.length >= 2) {
        const a = clean[clean.length - 2], b = clean[clean.length - 1];
        if (Math.abs((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) < 1e-6) { clean[clean.length - 1] = p; continue; }
      }
      clean.push(p);
    }
    return clean;
  }

  // Reusable generation-stamped scratch buffers for A* (avoids multi-MB allocations per move).
  const BIT_BLOCKED = 1, BIT_BODY = 2, BIT_HWIRE = 4, BIT_VWIRE = 8;
  const scratch = {
    cellFlags: new Uint8Array(0),
    gScore: new Float64Array(0),
    parent: new Int32Array(0),
    gGen: new Uint32Array(0),
    cGen: new Uint32Array(0),
    gen: 0,
    heapF: [],
    heapS: []
  };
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
    scratch.gen++;
    if (scratch.gen >= 0x7fffffff) {
      scratch.gGen.fill(0);
      scratch.cGen.fill(0);
      scratch.gen = 1;
    }
    scratch.heapF.length = 0;
    scratch.heapS.length = 0;
  }

  // Pre-scan document obstacles once for a given grid pitch so pointermove previews stay O(1) to prepare.
  function prepareObstacles(doc, defs, g) {
    const W = A();
    const snap = p => [Math.round(p[0] / g), Math.round(p[1] / g)];
    const blockedPts = [], bodyBoxes = [], hSegs = [], vSegs = [];
    const addBlock = p => {
      const [ix, iy] = snap(p);
      if (Math.hypot(ix * g - p[0], iy * g - p[1]) < g * 0.45) blockedPts.push(ix, iy);
    };
    const masked = globalThis.WaffleSchObjects?.maskedIds?.(doc, defs);
    for (const item of doc?.items || []) {
      if (masked?.has(item.id) || W.isImplicitWire?.(item)) continue;
      if (item.kind === "part") {
        const def = defs?.get ? defs.get(item.def) : defs?.[item.def];
        const pins = def ? W.pins(item, def, "schematic") : [];
        for (const pin of pins) if (!pin.hidden) addBlock(pin.at);
        const shapePts = def?.symbol?.shapes ? def.symbol.shapes.filter(sh => sh.style !== "pin" && sh.kind !== "text").flatMap(sh => {
          if (sh.kind === "circle") return [[sh.x - sh.r, sh.y - sh.r], [sh.x + sh.r, sh.y + sh.r]].map(q => W.world(q, item));
          return (sh.points || []).map(q => W.world(q, item));
        }) : [];
        const b = shapePts.length ? W.bounds(shapePts) : null;
        if (b) {
          const margin = g * 0.15;
          bodyBoxes.push(Math.ceil((b[0] + margin) / g), Math.floor((b[2] - margin) / g),
            Math.ceil((b[1] + margin) / g), Math.floor((b[3] - margin) / g));
        }
      } else if (item.kind === "wire" && item.points?.length >= 2) {
        const addSeg = (segs, c, a0, b0) => {
          const ic = Math.round(c / g);
          if (Math.abs(ic * g - c) < g * 0.35) segs.push(ic, Math.ceil(Math.min(a0, b0) / g), Math.floor(Math.max(a0, b0) / g));
        };
        for (const pt of item.points) addBlock(pt);
        for (let n = 1; n < item.points.length; n++) {
          const a = item.points[n - 1], b = item.points[n];
          if (Math.abs(a[1] - b[1]) < eps) addSeg(hSegs, a[1], a[0], b[0]);
          else if (Math.abs(a[0] - b[0]) < eps) addSeg(vSegs, a[0], a[1], b[1]);
        }
      } else if (item.kind === "junction" || item.kind === "netlabel") {
        addBlock([item.x, item.y]);
      } else if (globalThis.WaffleSchObjects?.KINDS?.has(item.kind)) {
        for (const pt of WaffleSchObjects.hotspots(item)) addBlock(pt);
      }
    }
    return {grid: g, blockedPts, bodyBoxes, hSegs, vSegs};
  }

  // Attach off-grid start/end points to an orthogonal grid polyline with orthogonal jogs (never diagonal).
  function attachEndpoints(gridPts, from, to) {
    const W = A();
    if (!gridPts.length) return simplify(W.pathBetween(from, to));
    const out = gridPts.map(p => p.slice());
    const jog = (pt, end, nb) => nb && Math.abs(end[0] - nb[0]) < eps ? [end[0], pt[1]] : [pt[0], end[1]];
    const attach = (pt, atEnd) => {
      const idx = atEnd ? out.length - 1 : 0, end = out[idx];
      if (W.same(pt, end)) return;
      const nb = out.length >= 2 ? out[atEnd ? idx - 1 : 1] : null, corner = jog(pt, end, nb);
      const aligned = nb && (Math.abs(end[1] - nb[1]) < eps || Math.abs(end[0] - nb[0]) < eps);
      if (aligned) out[idx] = corner; else if (atEnd) out.push(corner); else out.unshift(corner);
      if (atEnd) out.push(pt.slice()); else out.unshift(pt.slice());
    };
    attach(from, false);
    attach(to, true);
    return simplify(out);
  }

  // Core grid A* returning world-space grid vertices (or null when fallback needed).
  function routeGrid(doc, defs, s, t, g, opts = {}) {
    const toWorld = (ix, iy) => [+(ix * g).toFixed(6), +(iy * g).toFixed(6)];
    const pad = Math.max(10, Math.ceil(20 / g));
    let minX = Math.min(s[0], t[0]) - pad, maxX = Math.max(s[0], t[0]) + pad;
    let minY = Math.min(s[1], t[1]) - pad, maxY = Math.max(s[1], t[1]) + pad;
    // Keep search space bounded for responsiveness on huge sheets.
    const maxSpan = opts.maxCells || 160;
    if (maxX - minX > maxSpan) {const mid = (s[0] + t[0]) >> 1; minX = Math.min(s[0], t[0], mid - (maxSpan >> 1)); maxX = Math.max(s[0], t[0], mid + (maxSpan >> 1));}
    if (maxY - minY > maxSpan) {const mid = (s[1] + t[1]) >> 1; minY = Math.min(s[1], t[1], mid - (maxSpan >> 1)); maxY = Math.max(s[1], t[1], mid + (maxSpan >> 1));}
    const cols = maxX - minX + 1, rows = maxY - minY + 1;
    const cells = cols * rows;
    if (cells > 65000) return null;

    const totalStates = cells * 4;
    ensureScratch(cells, totalStates);
    const {cellFlags, gScore, parent, gGen, cGen, gen, heapF, heapS} = scratch;
    const idx = (ix, iy) => (iy - minY) * cols + (ix - minX);
    const inBounds = (ix, iy) => ix >= minX && ix <= maxX && iy >= minY && iy <= maxY;
    const isEnd = (ix, iy) => (ix === s[0] && iy === s[1]) || (ix === t[0] && iy === t[1]);

    const obs = opts.obstacles && opts.obstacles.grid === g ? opts.obstacles : prepareObstacles(doc, defs, g);
    const {blockedPts, bodyBoxes, hSegs, vSegs} = obs;
    for (let i = 0; i < blockedPts.length; i += 2) {
      const ix = blockedPts[i], iy = blockedPts[i + 1];
      if (inBounds(ix, iy) && !isEnd(ix, iy)) cellFlags[idx(ix, iy)] |= BIT_BLOCKED;
    }
    for (let i = 0; i < bodyBoxes.length; i += 4) {
      const x0 = Math.max(minX, bodyBoxes[i]), x1 = Math.min(maxX, bodyBoxes[i + 1]);
      const y0 = Math.max(minY, bodyBoxes[i + 2]), y1 = Math.min(maxY, bodyBoxes[i + 3]);
      if (x0 > x1 || y0 > y1) continue;
      for (let iy = y0; iy <= y1; iy++) {
        const rowBase = (iy - minY) * cols - minX;
        for (let ix = x0; ix <= x1; ix++) {
          if (!isEnd(ix, iy)) cellFlags[rowBase + ix] |= BIT_BODY;
        }
      }
    }
    for (let i = 0; i < hSegs.length; i += 3) {
      const iy = hSegs[i];
      if (iy < minY || iy > maxY) continue;
      const x0 = Math.max(minX, hSegs[i + 1]), x1 = Math.min(maxX, hSegs[i + 2]);
      const rowBase = (iy - minY) * cols - minX;
      for (let ix = x0; ix <= x1; ix++) cellFlags[rowBase + ix] |= BIT_HWIRE;
    }
    for (let i = 0; i < vSegs.length; i += 3) {
      const ix = vSegs[i];
      if (ix < minX || ix > maxX) continue;
      const y0 = Math.max(minY, vSegs[i + 1]), y1 = Math.min(maxY, vSegs[i + 2]);
      for (let iy = y0; iy <= y1; iy++) cellFlags[(iy - minY) * cols + (ix - minX)] |= BIT_VWIRE;
    }

    // Binary min-heap storing [fScore, state] in reused parallel arrays.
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
        while (true) {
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
      if (cell === goalCell) {bestGoal = st; break;}
      const ix = minX + (cell % cols), iy = minY + Math.floor(cell / cols);
      const curG = gScore[st], curFlags = cellFlags[cell], hasParent = parent[st] !== -1;
      for (let nd = 0; nd < 4; nd++) {
        // Disallow 180-degree reversal.
        if ((dir ^ 1) === nd && hasParent) continue;
        const [dx, dy] = DIRS[nd], nx = ix + dx, ny = iy + dy;
        if (!inBounds(nx, ny)) continue;
        const nCell = idx(nx, ny);
        const goal = nCell === goalCell;
        const nFlags = cellFlags[nCell];
        if (!goal && (nFlags & BIT_BLOCKED)) continue;
        const horiz = nd < 2;
        // Never overlap collinearly with an existing wire segment (would short!).
        if ((horiz && (curFlags & BIT_HWIRE) && (nFlags & BIT_HWIRE)) || (!horiz && (curFlags & BIT_VWIRE) && (nFlags & BIT_VWIRE))) continue;
        // Also avoid turning onto an existing wire cell (a bend on a wire connects electrically!).
        const bend = nd !== dir && hasParent;
        if (bend && (curFlags & (BIT_HWIRE | BIT_VWIRE)) && cell !== startCell) continue;
        let stepCost = 1;
        if (bend) stepCost += 2.5;
        if (!goal && (nFlags & BIT_BODY)) stepCost += 60;
        // Perpendicular wire crossing is valid but slightly penalized.
        if (!goal && ((horiz && (nFlags & BIT_VWIRE)) || (!horiz && (nFlags & BIT_HWIRE)))) stepCost += 4;
        const nextG = curG + stepCost;
        const nSt = nCell * 4 + nd;
        if (gGen[nSt] !== gen || nextG < gScore[nSt]) {
          gGen[nSt] = gen;
          gScore[nSt] = nextG;
          parent[nSt] = st;
          push(nextG + h(nx, ny), nSt);
        }
      }
    }

    if (bestGoal < 0) return null;
    const rev = [];
    for (let cur = bestGoal; cur !== -1; cur = parent[cur]) {
      const c = cur >> 2;
      rev.push(toWorld(minX + (c % cols), minY + Math.floor(c / cols)));
    }
    rev.reverse();
    return rev;
  }

  // Pure orthogonal grid A* router: returns [[x,y], ...] from `from` to `to`.
  function route(doc, defs, from, to, opts = {}) {
    const W = A();
    if (!from || !to) return [];
    if (W.same(from, to)) return [from.slice()];
    const g = Math.max(0.254, Number(opts.grid) || doc?.grid || 1.27);
    const s = [Math.round(from[0] / g), Math.round(from[1] / g)];
    const t = [Math.round(to[0] / g), Math.round(to[1] / g)];
    if (s[0] === t[0] && s[1] === t[1]) {
      return simplify(Math.abs(from[0] - to[0]) > eps && Math.abs(from[1] - to[1]) > eps
        ? [from.slice(), [to[0], from[1]], to.slice()] : [from.slice(), to.slice()]);
    }
    const cache = opts.cache, key = cache ? s[0] + "," + s[1] + ":" + t[0] + "," + t[1] : null;
    let gridPts;
    if (cache && cache.lastCellKey === key) gridPts = cache.lastGridPts;
    else {
      gridPts = routeGrid(doc, defs, s, t, g, opts);
      if (cache) { cache.lastCellKey = key; cache.lastGridPts = gridPts; }
    }
    return gridPts ? attachEndpoints(gridPts, from, to) : simplify(W.pathBetween(from, to));
  }

  // ------------------------------------------------------------------ interactive tool
  let host = null, runToken = 0, session = null;
  function clearSession(token = null) {
    if (token != null && session?.token !== token) return;
    if (session?.rafId) (globalThis.cancelAnimationFrame || clearTimeout)(session.rafId);
    session = null;
  }
  function overlay() {
    return (ctx, o) => {
      if (!session || !host) return;
      const p = host.pointer?.(), d = host.doc();
      if (!p || d?.kind !== "schematic" || session.doc !== d) return;
      const pts = route(d, host.defs(), session.origin, p, {obstacles: session.obstacles, grid: session.grid, cache: session});
      if (pts.length < 2) return;
      ctx.save();
      ctx.strokeStyle = globalThis.WaffleSchAppearance?.wire || "#000080";
      ctx.lineWidth = Math.max(1.5 / (o.scale || 1), 0.254);
      ctx.setLineDash([4 / (o.scale || 1), 3 / (o.scale || 1)]);
      ctx.beginPath(); ctx.moveTo(...pts[0]); for (let i = 1; i < pts.length; i++) ctx.lineTo(...pts[i]); ctx.stroke();
      ctx.restore();
    };
  }
  async function run() {
    const d = host?.doc?.();
    if (d?.kind !== "schematic") {host?.info?.("Open a schematic sheet first."); return;}
    const token = ++runToken;
    clearSession();
    const a = await host.pickPoint("Auto-Wire: click the start pin or point. Escape cancels.");
    if (token !== runToken || !a || host.doc() !== d) return;
    const g = Math.max(0.254, d?.grid || 1.27);
    const obstacles = prepareObstacles(d, host.defs(), g);
    const curSession = session = {token, doc: d, origin: a, grid: g, obstacles, lastCellKey: null, lastGridPts: null, rafId: 0};
    const c = host.canvas?.();
    const raf = globalThis.requestAnimationFrame || (fn => setTimeout(fn, 16));
    const move = () => {
      if (curSession.rafId || session !== curSession) return;
      curSession.rafId = raf(() => {
        curSession.rafId = 0;
        if (session === curSession) host.redraw?.();
      });
    };
    c?.addEventListener("pointermove", move);
    let b;
    try {b = await host.pickPoint("Auto-Wire: click the destination pin or point.");}
    finally {
      c?.removeEventListener("pointermove", move);
      if (session === curSession) {
        clearSession(token);
        host.redraw?.();
      }
    }
    if (token !== runToken || !b || host.doc() !== d) return;
    const pts = route(d, host.defs(), a, b, {obstacles, grid: g});
    if (pts.length < 2) {host.info?.("Start and destination are the same point."); return;}
    const wire = {id: A().id(), kind: "wire", points: pts};
    let touched = [wire];
    host.edit(() => {
      d.items.push(wire);
      const js = globalThis.WaffleWireEdit?.autoJunctions?.(d, wire) || globalThis.WafflePrefs?.junctions?.(d, wire) || [];
      touched = [wire, ...js];
    }, "Auto-Wire", () => touched);
    host.info?.("Auto-wired (" + (pts.length - 1) + " segment" + (pts.length === 2 ? "" : "s") + ").");
  }

  function attach(h) {
    host = h;
    const reset = () => { runToken++; clearSession(); };
    if (h.onProjectScope) h.onProjectScope(s => s.add(reset));
    else h.on?.("replace", reset);
    h.addRenderer?.((d, info) => session && info?.active && d?.kind === "schematic" ? {overlay: overlay()} : null);
    h.registerAction?.("sch-auto-wire", run);
  }
  globalThis.WaffleNavCommon?.ready(attach);

  return Object.freeze({route, simplify, prepareObstacles, run, attach});
})();
