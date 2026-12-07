"use strict";
// Point-to-point schematic auto-wire (Place › Auto-Wire): orthogonal A* router on the
// schematic grid that routes around component bodies, unrelated pins/hotspots and
// collinear wire overlaps while allowing clean perpendicular wire crossings.
globalThis.WaffleAutoWire = (() => {
  const A = () => globalThis.Waffle;
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const eps = 1e-4;

  function simplify(pts) {
    const out = [];
    for (const p of pts) {
      if (!out.length || Math.hypot(p[0] - out[out.length - 1][0], p[1] - out[out.length - 1][1]) > 1e-6) out.push(p);
    }
    const clean = [];
    for (let i = 0; i < out.length; i++) {
      if (clean.length >= 2) {
        const a = clean[clean.length - 2], b = clean[clean.length - 1], c = out[i];
        const col = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) < 1e-6;
        if (col) {clean[clean.length - 1] = c; continue;}
      }
      clean.push(out[i]);
    }
    return clean;
  }

  // Pure orthogonal grid A* router: returns [[x,y], ...] from `from` to `to`.
  function route(doc, defs, from, to, opts = {}) {
    const W = A();
    if (!from || !to) return [];
    if (W.same(from, to)) return [from.slice()];
    const g = Math.max(0.254, Number(opts.grid) || doc?.grid || 1.27);
    const snap = p => [Math.round(p[0] / g), Math.round(p[1] / g)];
    const toWorld = (ix, iy) => [+(ix * g).toFixed(6), +(iy * g).toFixed(6)];
    const s = snap(from), t = snap(to);
    if (s[0] === t[0] && s[1] === t[1]) return simplify([from.slice(), to.slice()]);

    const pad = Math.max(10, Math.ceil(20 / g));
    let minX = Math.min(s[0], t[0]) - pad, maxX = Math.max(s[0], t[0]) + pad;
    let minY = Math.min(s[1], t[1]) - pad, maxY = Math.max(s[1], t[1]) + pad;
    // Keep search space bounded for responsiveness on huge sheets.
    const maxSpan = opts.maxCells || 160;
    if (maxX - minX > maxSpan) {const mid = (s[0] + t[0]) >> 1; minX = Math.min(s[0], t[0], mid - (maxSpan >> 1)); maxX = Math.max(s[0], t[0], mid + (maxSpan >> 1));}
    if (maxY - minY > maxSpan) {const mid = (s[1] + t[1]) >> 1; minY = Math.min(s[1], t[1], mid - (maxSpan >> 1)); maxY = Math.max(s[1], t[1], mid + (maxSpan >> 1));}
    const cols = maxX - minX + 1, rows = maxY - minY + 1;
    if (cols * rows > 65000) return simplify(W.pathBetween(from, to));

    const blockedNodes = new Uint8Array(cols * rows);
    const bodyPenalty = new Uint8Array(cols * rows);
    // Horizontal & vertical wire occupancy (blocks collinear overlap, penalizes perpendicular cross).
    const hWire = new Uint8Array(cols * rows);
    const vWire = new Uint8Array(cols * rows);
    const idx = (ix, iy) => (iy - minY) * cols + (ix - minX);
    const inBounds = (ix, iy) => ix >= minX && ix <= maxX && iy >= minY && iy <= maxY;
    const isEnd = (ix, iy) => (ix === s[0] && iy === s[1]) || (ix === t[0] && iy === t[1]);
    const blockPt = p => {
      const [ix, iy] = snap(p);
      if (inBounds(ix, iy) && !isEnd(ix, iy) && Math.hypot(ix * g - p[0], iy * g - p[1]) < g * 0.45) blockedNodes[idx(ix, iy)] = 1;
    };

    const masked = globalThis.WaffleSchObjects?.maskedIds?.(doc, defs);
    for (const item of doc?.items || []) {
      if (masked?.has(item.id) || W.isImplicitWire?.(item)) continue;
      if (item.kind === "part") {
        const def = defs?.get ? defs.get(item.def) : defs?.[item.def];
        const pins = def ? W.pins(item, def, "schematic") : [];
        for (const pin of pins) if (!pin.hidden) blockPt(pin.at);
        // Symbol body obstacle (shrunk inward slightly so pins on the border stay reachable).
        const shapePts = def?.symbol?.shapes ? def.symbol.shapes.filter(sh => sh.style !== "pin" && sh.kind !== "text").flatMap(sh => {
          if (sh.kind === "circle") return [[sh.x - sh.r, sh.y - sh.r], [sh.x + sh.r, sh.y + sh.r]].map(q => W.world(q, item));
          return (sh.points || []).map(q => W.world(q, item));
        }) : [];
        const b = shapePts.length ? W.bounds(shapePts) : null;
        if (b) {
          const margin = g * 0.15;
          const x0 = Math.max(minX, Math.ceil((b[0] + margin) / g)), x1 = Math.min(maxX, Math.floor((b[2] - margin) / g));
          const y0 = Math.max(minY, Math.ceil((b[1] + margin) / g)), y1 = Math.min(maxY, Math.floor((b[3] - margin) / g));
          for (let iy = y0; iy <= y1; iy++) for (let ix = x0; ix <= x1; ix++) {
            if (!isEnd(ix, iy)) bodyPenalty[idx(ix, iy)] = 1;
          }
        }
      } else if (item.kind === "wire" && item.points?.length >= 2) {
        for (const pt of item.points) blockPt(pt);
        for (let n = 1; n < item.points.length; n++) {
          const a = item.points[n - 1], b = item.points[n];
          if (Math.abs(a[1] - b[1]) < eps) {
            const iy = Math.round(a[1] / g);
            if (iy >= minY && iy <= maxY && Math.abs(iy * g - a[1]) < g * 0.35) {
              const x0 = Math.max(minX, Math.ceil(Math.min(a[0], b[0]) / g));
              const x1 = Math.min(maxX, Math.floor(Math.max(a[0], b[0]) / g));
              for (let ix = x0; ix <= x1; ix++) hWire[idx(ix, iy)] = 1;
            }
          } else if (Math.abs(a[0] - b[0]) < eps) {
            const ix = Math.round(a[0] / g);
            if (ix >= minX && ix <= maxX && Math.abs(ix * g - a[0]) < g * 0.35) {
              const y0 = Math.max(minY, Math.ceil(Math.min(a[1], b[1]) / g));
              const y1 = Math.min(maxY, Math.floor(Math.max(a[1], b[1]) / g));
              for (let iy = y0; iy <= y1; iy++) vWire[idx(ix, iy)] = 1;
            }
          }
        }
      } else if (item.kind === "junction" || item.kind === "netlabel") {
        blockPt([item.x, item.y]);
      } else if (globalThis.WaffleSchObjects?.KINDS?.has(item.kind)) {
        for (const pt of WaffleSchObjects.hotspots(item)) blockPt(pt);
      }
    }

    // A* with state = (cellIndex * 4 + dirIndex), dirIndex 0..3.
    const totalStates = cols * rows * 4;
    const gScore = new Float64Array(totalStates); gScore.fill(Infinity);
    const parent = new Int32Array(totalStates); parent.fill(-1);
    const closed = new Uint8Array(totalStates);
    // Binary min-heap storing [fScore, state] in parallel arrays.
    const heapF = [], heapS = [];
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
    const startH = h(s[0], s[1]);
    for (let d = 0; d < 4; d++) {
      const st = startCell * 4 + d;
      gScore[st] = 0;
      push(startH, st);
    }

    let bestGoal = -1, expanded = 0, limit = Math.min(totalStates, 90000);
    while (heapF.length && expanded++ < limit) {
      const st = pop();
      if (closed[st]) continue;
      closed[st] = 1;
      const cell = st >> 2, dir = st & 3;
      if (cell === goalCell) {bestGoal = st; break;}
      const ix = minX + (cell % cols), iy = minY + Math.floor(cell / cols);
      const curG = gScore[st];
      for (let nd = 0; nd < 4; nd++) {
        // Disallow 180-degree reversal.
        if ((dir ^ 1) === nd && parent[st] !== -1) continue;
        const [dx, dy] = DIRS[nd], nx = ix + dx, ny = iy + dy;
        if (!inBounds(nx, ny)) continue;
        const nCell = idx(nx, ny);
        const goal = nCell === goalCell;
        if (!goal && blockedNodes[nCell]) continue;
        const horiz = nd < 2;
        // Never overlap collinearly with an existing wire segment (would short!).
        if ((horiz && hWire[cell] && hWire[nCell]) || (!horiz && vWire[cell] && vWire[nCell])) continue;
        // Also avoid turning onto an existing wire cell (a bend on a wire connects electrically!).
        const bend = nd !== dir && parent[st] !== -1;
        if (bend && (hWire[cell] || vWire[cell]) && cell !== startCell) continue;
        let stepCost = 1;
        if (bend) stepCost += 2.5;
        if (!goal && bodyPenalty[nCell]) stepCost += 60;
        // Perpendicular wire crossing is valid but slightly penalized.
        if (!goal && ((horiz && vWire[nCell]) || (!horiz && hWire[nCell]))) stepCost += 4;
        const nextG = curG + stepCost;
        const nSt = nCell * 4 + nd;
        if (nextG < gScore[nSt]) {
          gScore[nSt] = nextG;
          parent[nSt] = st;
          push(nextG + h(nx, ny), nSt);
        }
      }
    }

    if (bestGoal < 0) return simplify(W.pathBetween(from, to));
    const rev = [];
    for (let cur = bestGoal; cur !== -1; cur = parent[cur]) {
      const c = cur >> 2;
      rev.push(toWorld(minX + (c % cols), minY + Math.floor(c / cols)));
    }
    rev.reverse();
    rev[0] = from.slice();
    rev[rev.length - 1] = to.slice();
    return simplify(rev);
  }

  // ------------------------------------------------------------------ interactive tool
  let host = null, origin = null;
  function overlay() {
    return (ctx, o) => {
      if (!origin || !host) return;
      const p = host.pointer?.(); if (!p) return;
      const d = host.doc(); if (d?.kind !== "schematic") return;
      const pts = route(d, host.defs(), origin, p);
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
    const a = await host.pickPoint("Auto-Wire: click the start pin or point. Escape cancels.");
    if (!a || host.doc() !== d) return;
    origin = a;
    const c = host.canvas?.(), move = () => host.redraw?.();
    c?.addEventListener("pointermove", move);
    let b;
    try {b = await host.pickPoint("Auto-Wire: click the destination pin or point.");}
    finally {c?.removeEventListener("pointermove", move); origin = null; host.redraw?.();}
    if (!b || host.doc() !== d) return;
    const pts = route(d, host.defs(), a, b);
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
    h.addRenderer?.((d, info) => origin && info?.active && d?.kind === "schematic" ? {overlay: overlay()} : null);
    h.registerAction?.("sch-auto-wire", run);
  }
  globalThis.WaffleNavCommon?.ready(attach);

  return Object.freeze({route, simplify, run, attach});
})();
