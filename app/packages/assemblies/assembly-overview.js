"use strict";
// Interactive 2D Overview canvas for the Assembly tab:
// draws real board outlines & solder-mask colours at one relative mm scale, real connector pad groups,
// internal wires inside opened sub-products, neutral/brand marked-edge ribbons (red reserved strictly for faults),
// open-end indicators, cable labels, and fault callouts.
//   create(stage, tab, uiState, onToggleMod) -> {update(refit), zoom(factor), fit(), close()}
globalThis.WaffleAssemblyOverview = (() => {
  const G = globalThis, K = G.WaffleUIKit, I = G.WaffleI18n;
  const t = I.define({
    "assembly.ov.not_installed": "Not installed",
    "assembly.ov.not_known": "Not known",
    "assembly.ov.working": "Working",
    "assembly.ov.rev_letter": "Rev {letter}",
    "assembly.ov.aria": "Overview"
  });
  const plural = (n, one, many) => I.plural(n, one, many);
  const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, {numeric: true});
  const revLabel = rev => !rev || rev === "working" ? t("assembly.ov.working") : t("assembly.ov.rev_letter", {letter: rev.letter || "?"});
  const isErrorSev = sev => sev === "fatal" || sev === "error" || sev === "Error" || sev === "Fatal";

  function readPalette(el) {
    const cs = getComputedStyle(el), get = (name, fb) => cs.getPropertyValue(name).trim() || fb;
    return {
      bg: get("--surface", ""), ink: get("--ink", ""), boardBg: get("--canvas-bg", ""), boardInk: get("--canvas-ink", get("--ink", "")),
      muted: get("--muted", ""), line: get("--line-strong", get("--line", "")),
      accent: get("--accent", ""), focus: get("--focus", get("--accent", "")),
      error: get("--error", get("--danger", "")), warning: get("--warning", ""),
      surface: get("--surface", ""), raised: get("--raised", ""), font: get("--font-ui", "sans-serif")
    };
  }

  function hexToRgba(hex, alpha) {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return null;
    const h = m[1].length === 3 ? m[1].replace(/./g, c => c + c) : m[1];
    return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${alpha})`;
  }

  function computeScale(boards) {
    const dims = (boards || []).map(b => b.size).filter(s => Array.isArray(s) && s[0] > 0 && s[1] > 0);
    if (!dims.length) return 1.5;
    const maxDim = Math.max(...dims.map(([w, h]) => Math.max(w, h)));
    return Math.max(0.6, Math.min(2.2, 136 / Math.max(32, maxDim)));
  }

  function buildGraph(tab, uiState) {
    const {model, report, poses, findings, missing, boards} = tab.state;
    const tree = report?.tree || [], missingSources = new Set((missing || []).map(m => m.source));
    const boardByInst = new Map((boards || []).map(b => [b.instance, b]));
    const mmScale = computeScale(boards);
    const nodes = [], byPath = new Map(), edges = [];
    const visibleTop = tree.length ? tree : [...model.instances.values()].map(i => {
      const s = model.sources.get(i.source);
      return {path: i.id, up: null, name: i.name, depth: 0, product: s?.pcb === null, title: s?.name || i.name, source: i.source, revision: s?.revision, variant: null, installed: i.installed !== false};
    });
    const isShown = n => {
      if (!n.up) return true;
      const parts = n.path.split("/");
      for (let i = 1; i < parts.length; i++) if (!uiState.openModules.has(parts.slice(0, i).join("/"))) return false;
      return true;
    };
    const childCountOf = path => visibleTop.filter(x => x.path.startsWith(path + "/") && !x.product).length;
    for (const n of visibleTop) {
      if (!isShown(n)) continue;
      const mat = poses?.matrices?.get?.(n.path), bData = boardByInst.get(n.path);
      const isProd = !!n.product || model.sources.get(n.source || model.instances.get(n.path)?.source)?.pcb === null;
      const openMod = isProd && uiState.openModules.has(n.path);
      const isMiss = missingSources.has(n.source) || (!isProd && n.installed !== false && !bData && report != null);
      const sizeMm = bData?.size || null;
      const w = isProd ? (openMod ? 170 : 132) : isMiss ? 92 : sizeMm ? Math.max(78, Math.min(188, Math.round(sizeMm[0] * mmScale))) : 108;
      const h = isProd ? (openMod ? 104 : 64) : isMiss ? 92 : sizeMm ? Math.max(54, Math.min(148, Math.round(sizeMm[1] * mmScale))) : 64;
      const item = {
        path: n.path, up: n.up, name: n.name, title: n.title || n.name, product: isProd, openMod,
        installed: n.installed !== false, missing: isMiss, rev: revLabel(n.revision),
        variant: n.variant?.name || "", childCount: isProd ? childCountOf(n.path) : 0,
        poseXY: mat ? [mat[12] * mmScale, -mat[13] * mmScale] : null,
        sizeMm, outline: bData?.outline || null, mask: bData?.mask || null,
        connectors: bData?.connectors || [], w, h, x: 0, y: 0, faults: []
      };
      nodes.push(item); byPath.set(n.path, item);
    }
    const resolveVis = path => {
      if (!path) return null;
      if (byPath.has(path)) return byPath.get(path);
      const parts = String(path).split("/");
      for (let i = parts.length - 1; i >= 1; i--) { const p = parts.slice(0, i).join("/"); if (byPath.has(p)) return byPath.get(p); }
      return null;
    };
    const active = findings?.active || [];
    for (const f of active) {
      if (!isErrorSev(f.severity)) continue;
      const target = (f.places || []).map(pl => resolveVis(pl.path)).find(Boolean);
      if (target && !target.faults.some(x => x.key === f.key)) target.faults.push(f);
    }
    const rowErr = new Set(active.filter(f => isErrorSev(f.severity)).flatMap(f => (f.places || []).filter(p => !p.path).map(p => p.id)));
    const pushLink = (link, aEnd, bEnd) => {
      const a = resolveVis(aEnd?.[0]), b = resolveVis(bEnd?.[0]);
      if (!a || !b || a === b) return;
      edges.push({
        kind: link.kind, id: link.id, name: link.name, a, b,
        aFace: aEnd?.[0] === a.path ? aEnd?.[1] : null, bFace: bEnd?.[0] === b.path ? bEnd?.[1] : null,
        style: link.style, via: link.via || "", pins: link.pins || 0, ways: link.ways || 0,
        state: link.state, fault: rowErr.has(link.id) || !!link.fault, internal: !!link.internal, loose: false
      });
    };
    const links = tab.state.links;
    if (Array.isArray(links) && links.length) {
      for (const link of links) {
        if (link.loose) {
          const resolved = (link.ends || []).map(end => ({end, node: resolveVis(end?.[0])})).filter(x => x.node);
          const aEntry = resolved.find(x => x.node.installed) || resolved[0];
          const bEntry = resolved.find(x => x.node !== aEntry?.node && !x.node.installed) || resolved.find(x => x.node !== aEntry?.node) || null;
          if (aEntry) {
            const a = aEntry.node, b = bEntry ? bEntry.node : null;
            edges.push({
              kind: link.kind, id: link.id, name: link.name, a, b,
              aFace: aEntry.end?.[0] === a.path ? aEntry.end?.[1] : null,
              bFace: b && bEntry.end?.[0] === b.path ? bEntry.end?.[1] : null,
              style: link.style, via: "", pins: 0, ways: link.ways || 0, state: "open", fault: true,
              internal: !!link.internal, loose: true, because: link.because || ""
            });
          }
          continue;
        }
        for (let i = 1; i < (link.ends?.length || 0); i++) pushLink(link, link.ends[i - 1], link.ends[i]);
      }
    } else {
      for (const m of model.mates.values()) {
        const mRows = (report?.rows || []).filter(r => r.mate === m.id);
        const open = mRows.some(r => r.state === "open"), unk = mRows.some(r => r.state === "unknown");
        pushLink({kind: "mate", id: m.id, name: m.name, style: m.harness ? "harness" : "direct", via: m.harness?.name || "", pins: m.pins.length, state: open ? "open" : unk ? "unknown" : "joined", fault: open}, m.from, m.to);
      }
      for (const run of model.runs.values()) {
        const c = model.cables.get(run.cable), wires = (report?.wires || []).filter(w => w.run === run.id);
        const open = wires.some(w => w.state === "open"), unk = wires.some(w => w.state === "unknown");
        const link = {kind: "run", id: run.id, name: run.name, style: c?.kind || "ribbon", ways: c?.ways || 0, state: open ? "open" : unk ? "unknown" : "joined", fault: open};
        for (let i = 1; i < run.plugs.length; i++) pushLink(link, run.plugs[i - 1].on, run.plugs[i].on);
      }
    }
    layoutNodes(nodes, edges, uiState.foldedOut);
    return {nodes, byPath, edges};
  }

  function layoutNodes(nodes, edges, foldedOut) {
    if (!nodes.length) return;
    const byParent = new Map();
    for (const n of nodes) if (n.up) { if (!byParent.has(n.up)) byParent.set(n.up, []); byParent.get(n.up).push(n); }
    const PAD = 18, HEAD = 36, KGAP = 46;
    const measure = n => {
      if (!n.openMod) return;
      const kids = byParent.get(n.path) || [];
      if (!kids.length) return;
      for (const k of kids) measure(k);
      const cols = Math.max(1, Math.ceil(Math.sqrt(kids.length)));
      const rowCount = Math.ceil(kids.length / cols);
      const colW = Array(cols).fill(0), rowH = Array(rowCount).fill(0);
      kids.forEach((k, i) => {
        const c = i % cols, r = Math.floor(i / cols);
        colW[c] = Math.max(colW[c], k.w);
        rowH[r] = Math.max(rowH[r], k.h);
      });
      n._grid = {cols, colW, rowH};
      n.w = PAD * 2 + colW.reduce((a, b) => a + b, 0) + Math.max(0, cols - 1) * KGAP;
      n.h = HEAD + PAD + rowH.reduce((a, b) => a + b, 0) + Math.max(0, rowCount - 1) * KGAP;
    };
    const topNodes = nodes.filter(n => !n.up);
    for (const n of topNodes) measure(n);

    const GAP_X = 44, GAP_Y = 64;
    if (!foldedOut && topNodes.some(n => n.poseXY)) {
      let fx = 0;
      for (const n of topNodes) {
        if (n.poseXY) { n.x = n.poseXY[0]; n.y = n.poseXY[1]; }
        else { n.x = fx; n.y = 180; fx += n.w + GAP_X; }
      }
    } else {
      const deg = new Map(topNodes.map(n => [n.path, 0]));
      for (const e of edges) {
        if (!e.a || !e.b || e.internal || e.loose) continue;
        const aTop = e.a.path.split("/")[0], bTop = e.b.path.split("/")[0];
        if (deg.has(aTop)) deg.set(aTop, deg.get(aTop) + 1);
        if (deg.has(bTop)) deg.set(bTop, deg.get(bTop) + 1);
      }
      const sorted = [...topNodes].sort((a, b) => (deg.get(b.path) || 0) - (deg.get(a.path) || 0) || byName(a, b));
      if (sorted.length <= 12 && sorted.length > 2 && (deg.get(sorted[0].path) || 0) >= 2) {
        const hub = sorted[0], rest = sorted.slice(1), perRow = Math.min(4, rest.length);
        hub.x = 0; hub.y = 0;
        const rows = [];
        for (let i = 0; i < rest.length; i += perRow) rows.push(rest.slice(i, i + perRow));
        let belowY = hub.h + GAP_Y, aboveY = -GAP_Y;
        rows.forEach((row, rIdx) => {
          const totalW = row.reduce((s, n) => s + n.w, 0) + Math.max(0, row.length - 1) * GAP_X;
          const rowH = Math.max(...row.map(n => n.h));
          const isBelow = rIdx % 2 === 0;
          const y = isBelow ? belowY : aboveY - rowH;
          let cx = hub.x + hub.w / 2 - totalW / 2;
          for (const n of row) { n.x = cx; n.y = y; cx += n.w + GAP_X; }
          if (isBelow) belowY += rowH + GAP_Y; else aboveY -= rowH + GAP_Y;
        });
      } else {
        const cols = Math.max(1, Math.ceil(Math.sqrt(sorted.length * 1.4)));
        const rowCount = Math.ceil(sorted.length / cols);
        const colW = Array(cols).fill(0), rowH = Array(rowCount).fill(0);
        sorted.forEach((n, i) => {
          const c = i % cols, r = Math.floor(i / cols);
          colW[c] = Math.max(colW[c], n.w);
          rowH[r] = Math.max(rowH[r], n.h);
        });
        const colX = [], rowY = [];
        colW.reduce((acc, w, i) => { colX[i] = acc; return acc + w + GAP_X; }, 0);
        rowH.reduce((acc, h, i) => { rowY[i] = acc; return acc + h + GAP_Y; }, 0);
        sorted.forEach((n, i) => { n.x = colX[i % cols]; n.y = rowY[Math.floor(i / cols)]; });
      }
    }
    const placeKids = parent => {
      if (!parent.openMod || !parent._grid) return;
      const kids = byParent.get(parent.path) || [], {cols, colW, rowH} = parent._grid;
      const colX = [], rowY = [];
      colW.reduce((acc, w, i) => { colX[i] = acc; return acc + w + KGAP; }, parent.x + PAD);
      rowH.reduce((acc, h, i) => { rowY[i] = acc; return acc + h + KGAP; }, parent.y + HEAD);
      kids.forEach((k, i) => { k.x = colX[i % cols]; k.y = rowY[Math.floor(i / cols)]; placeKids(k); });
    };
    for (const n of topNodes) placeKids(n);
  }

  function anchorPoint(node, faceId, otherCenter) {
    if (faceId && node.connectors?.length && node.sizeMm) {
      const conn = node.connectors.find(c => c.id === faceId);
      if (conn?.at) {
        const sx = node.w / Math.max(1, node.sizeMm[0]), sy = node.h / Math.max(1, node.sizeMm[1]);
        return [node.x + Math.max(4, Math.min(node.w - 4, conn.at[0] * sx)), node.y + Math.max(4, Math.min(node.h - 4, conn.at[1] * sy))];
      }
    }
    const cx = node.x + node.w / 2, cy = node.y + node.h / 2;
    if (!otherCenter) return [cx, node.y + node.h];
    const dx = otherCenter[0] - cx, dy = otherCenter[1] - cy;
    if (Math.abs(dx) < 1e-4 && Math.abs(dy) < 1e-4) return [cx, cy];
    const tx = Math.abs(dx) > 1e-4 ? (node.w / 2) / Math.abs(dx) : Infinity;
    const ty = Math.abs(dy) > 1e-4 ? (node.h / 2) / Math.abs(dy) : Infinity;
    const k = Math.min(tx, ty);
    return [cx + dx * k, cy + dy * k];
  }

  function looseStubDir(node, allEdges) {
    const ac = [node.x + node.w / 2, node.y + node.h / 2], usedAngles = [];
    for (const o of allEdges || []) {
      if (o.loose || !o.b || (o.a !== node && o.b !== node)) continue;
      const other = o.a === node ? o.b : o.a;
      usedAngles.push(Math.atan2(other.y + other.h / 2 - ac[1], other.x + other.w / 2 - ac[0]));
    }
    const dirs = [[0, -1], [1, 0], [-1, 0], [0, 1]];
    if (!usedAngles.length) return dirs[0];
    let best = dirs[0], bestSep = -1;
    for (const d of dirs) {
      const ang = Math.atan2(d[1], d[0]);
      let minSep = Infinity;
      for (const u of usedAngles) {
        const diff = Math.abs(Math.atan2(Math.sin(ang - u), Math.cos(ang - u)));
        if (diff < minSep) minSep = diff;
      }
      if (minSep > bestSep) { bestSep = minSep; best = d; }
    }
    return best;
  }

  function edgeEndpoints(e, allEdges) {
    if (e.loose) {
      const ac = [e.a.x + e.a.w / 2, e.a.y + e.a.h / 2];
      if (e.b) {
        const bc = [e.b.x + e.b.w / 2, e.b.y + e.b.h / 2];
        const aEdge = anchorPoint(e.a, null, bc), bPt = anchorPoint(e.b, e.bFace, ac);
        const frac = 0.58;
        return [aEdge[0], aEdge[1], aEdge[0] + (bPt[0] - aEdge[0]) * frac, aEdge[1] + (bPt[1] - aEdge[1]) * frac];
      }
      const [dx, dy] = looseStubDir(e.a, allEdges);
      const aEdge = anchorPoint(e.a, null, [ac[0] + dx * 48, ac[1] + dy * 48]);
      return [aEdge[0], aEdge[1], aEdge[0] + dx * 38, aEdge[1] + dy * 38];
    }
    if (!e.b) {
      const aPt = anchorPoint(e.a, e.aFace, [e.a.x + e.a.w / 2, e.a.y + e.a.h + 44]);
      return [aPt[0], aPt[1], aPt[0], aPt[1] + 34];
    }
    const bc = [e.b.x + e.b.w / 2, e.b.y + e.b.h / 2], ac = [e.a.x + e.a.w / 2, e.a.y + e.a.h / 2];
    const aPt = anchorPoint(e.a, e.aFace, bc), bPt = anchorPoint(e.b, e.bFace, ac);
    return [aPt[0], aPt[1], bPt[0], bPt[1]];
  }

  function drawEdgeStroke(ctx, e, pal, chosen, allEdges) {
    const [ax, ay, bx, by] = edgeEndpoints(e, allEdges);
    const isChosen = chosen && chosen.kind === e.kind && chosen.id === e.id;
    const isCable = e.style === "ribbon" || e.style === "ffc" || e.style === "table";
    ctx.save();
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
    ctx.strokeStyle = e.fault ? pal.error : isChosen ? pal.focus : pal.ink;
    ctx.globalAlpha = e.fault || isChosen ? 0.95 : isCable ? 0.45 : 0.65;
    ctx.lineWidth = isCable ? Math.min(11, Math.max(5, (e.ways || 8) * 0.55)) : e.pins > 40 ? 6 : isChosen ? 2.5 : 1.75;
    if (e.state === "open") ctx.setLineDash([6, 4]); else if (e.state === "unknown") ctx.setLineDash([2, 4]);
    ctx.stroke(); ctx.setLineDash([]);
    // Neutral/accent marked-edge stripe for healthy ribbons — red is strictly reserved for findings.
    if (e.style === "ribbon") {
      const dx = bx - ax, dy = by - ay, d = Math.hypot(dx, dy) || 1, off = Math.max(2, Math.min(4.5, (e.ways || 8) * 0.25));
      const nx = -dy / d * off, ny = dx / d * off;
      ctx.beginPath(); ctx.moveTo(ax + nx, ay + ny); ctx.lineTo(bx + nx, by + ny);
      ctx.strokeStyle = e.fault ? pal.error : isChosen ? pal.focus : pal.accent;
      ctx.globalAlpha = e.fault || isChosen ? 0.95 : 0.78; ctx.lineWidth = 1.6; ctx.stroke();
    }
    if (e.loose) {
      ctx.beginPath(); ctx.arc(bx, by, 5, 0, Math.PI * 2);
      ctx.fillStyle = pal.surface; ctx.fill(); ctx.strokeStyle = pal.error; ctx.lineWidth = 1.8; ctx.stroke();
    }
    ctx.restore();
  }

  function clipSegmentOutside(ax, ay, bx, by, nodeA, nodeB) {
    const inside = (x, y, n) => n && x > n.x + 1 && x < n.x + n.w - 1 && y > n.y + 1 && y < n.y + n.h - 1;
    const exitT = (x0, y0, dx, dy, n) => {
      if (!inside(x0, y0, n)) return 0;
      const ts = [];
      if (dx > 1e-4) ts.push((n.x + n.w - x0) / dx); else if (dx < -1e-4) ts.push((n.x - x0) / dx);
      if (dy > 1e-4) ts.push((n.y + n.h - y0) / dy); else if (dy < -1e-4) ts.push((n.y - y0) / dy);
      const pos = ts.filter(v => v >= 0 && v <= 1);
      return pos.length ? Math.min(...pos) : 0;
    };
    const dx = bx - ax, dy = by - ay;
    const t0 = exitT(ax, ay, dx, dy, nodeA);
    const t1 = 1 - exitT(bx, by, -dx, -dy, nodeB);
    if (t1 <= t0 + 0.05) return [ax, ay, bx, by];
    return [ax + dx * t0, ay + dy * t0, ax + dx * t1, ay + dy * t1];
  }

  function rectsOverlap(a, b, pad = 0) {
    return a[0] - pad < b[0] + b[2] && a[0] + a[2] + pad > b[0] && a[1] - pad < b[1] + b[3] && a[1] + a[3] + pad > b[1];
  }

  function drawEdgeLabels(ctx, items, nodes, pal) {
    if (!items.length) return;
    ctx.save();
    ctx.font = "500 10px " + pal.font;
    const nodeRects = nodes.filter(n => !n.openMod).map(n => [n.x, n.y, n.w, n.h]);
    const tipRects = items.filter(it => it.e.loose).map(it => [it.bx - 7, it.by - 7, 14, 14]);
    const placedRects = [], placed = [];
    // Place chosen edge first so it claims its preferred spot, then draw it last so it renders on top.
    const order = [...items].sort((a, b) => Number(b.isChosen) - Number(a.isChosen));
    for (const it of order) {
      const {e, ax, ay, bx, by, tPos, short} = it;
      const tw = ctx.measureText(short).width + 10, th = 17;
      const [vx0, vy0, vx1, vy1] = e.loose ? [ax, ay, bx, by] : clipSegmentOutside(ax, ay, bx, by, e.a, e.b);
      const tList = e.loose ? [0.46, 0.35, 0.6] : [tPos, 0.5, 0.35, 0.65, 0.25, 0.75, 0.82, 0.18];
      const candidates = [];
      for (const t of tList) candidates.push([vx0 + (vx1 - vx0) * t, vy0 + (vy1 - vy0) * t]);
      const baseX = vx0 + (vx1 - vx0) * tPos, baseY = vy0 + (vy1 - vy0) * tPos;
      for (const dy of [-20, 20, -38, 38]) candidates.push([baseX, baseY + dy]);
      let chosenPt = candidates[0], bestPenalty = Infinity;
      for (const [cx, cy] of candidates) {
        const rect = [cx - tw / 2, cy - th / 2, tw, th];
        const hitPill = placedRects.some(r => rectsOverlap(rect, r, 3));
        const hitTip = tipRects.some(r => rectsOverlap(rect, r, 2));
        const hitNode = nodeRects.some(r => rectsOverlap(rect, r, 2));
        const penalty = (hitPill ? 10 : 0) + (hitTip ? 3 : 0) + (hitNode ? 2 : 0);
        if (penalty < bestPenalty) { bestPenalty = penalty; chosenPt = [cx, cy]; if (penalty === 0) break; }
      }
      const rect = [chosenPt[0] - tw / 2, chosenPt[1] - th / 2, tw, th];
      placedRects.push(rect);
      placed.push({...it, mx: chosenPt[0], my: chosenPt[1], tw, th});
    }
    // Draw unselected pills first, selected pill last so it is never obscured.
    placed.sort((a, b) => Number(a.isChosen) - Number(b.isChosen));
    for (const {e, isChosen, short, mx, my, tw, th} of placed) {
      ctx.globalAlpha = 0.94; ctx.fillStyle = pal.surface; ctx.strokeStyle = e.fault ? pal.error : isChosen ? pal.focus : pal.line; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.roundRect(mx - tw / 2, my - th / 2, tw, th, 3); ctx.fill(); ctx.stroke();
      ctx.fillStyle = e.fault ? pal.error : isChosen ? pal.focus : pal.ink; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(short, mx, my);
    }
    ctx.restore();
  }

  function drawNode(ctx, n, pal, chosen, scale) {
    const isChosen = chosen?.kind === "instance" && chosen.id === n.path;
    ctx.save();
    if (!n.product && !n.missing && n.outline?.length >= 3 && n.sizeMm) {
      const sx = n.w / Math.max(1, n.sizeMm[0]), sy = n.h / Math.max(1, n.sizeMm[1]);
      ctx.beginPath();
      n.outline.forEach(([ox, oy], i) => { const px = n.x + ox * sx, py = n.y + oy * sy; if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); });
      ctx.closePath();
    } else {
      ctx.beginPath(); ctx.roundRect(n.x, n.y, n.w, n.h, 5);
    }
    const maskFill = !n.product && !n.missing ? hexToRgba(n.mask || "#1d5e35", 0.56) : null;
    ctx.fillStyle = n.product ? pal.raised : n.missing ? pal.surface : pal.boardBg;
    ctx.globalAlpha = !n.installed ? 0.45 : n.product && n.openMod ? 0.52 : 0.96;
    ctx.fill();
    if (maskFill && n.installed) { ctx.fillStyle = maskFill; ctx.globalAlpha = 1; ctx.fill(); }
    ctx.globalAlpha = 1;
    ctx.lineWidth = isChosen ? 2.4 : n.faults.length ? 2 : 1.25;
    ctx.strokeStyle = isChosen ? pal.focus : n.faults.length ? pal.error : pal.line;
    if (n.missing || !n.installed) ctx.setLineDash([4, 3]);
    ctx.stroke(); ctx.setLineDash([]);
    // Draw real connector stubs & pads at actual board-local coordinates (never invented yellow bars).
    if (!n.product && !n.missing && n.connectors?.length && n.sizeMm) {
      const sx = n.w / Math.max(1, n.sizeMm[0]), sy = n.h / Math.max(1, n.sizeMm[1]);
      for (const conn of n.connectors) {
        if (conn.box) {
          const bx = n.x + conn.box[0] * sx - 2, by = n.y + conn.box[1] * sy - 2;
          const bw = Math.max(6, (conn.box[2] - conn.box[0]) * sx + 4), bh = Math.max(6, (conn.box[3] - conn.box[1]) * sy + 4);
          ctx.fillStyle = pal.surface; ctx.globalAlpha = 0.22; ctx.fillRect(bx, by, bw, bh);
          ctx.strokeStyle = pal.boardInk; ctx.globalAlpha = 0.55; ctx.lineWidth = 0.9; ctx.strokeRect(bx, by, bw, bh);
        }
        ctx.fillStyle = pal.accent; ctx.globalAlpha = 0.85;
        for (const [px, py] of (conn.pads || []).slice(0, 32)) {
          ctx.fillRect(n.x + px * sx - 1.7, n.y + py * sy - 1.7, 3.4, 3.4);
        }
      }
      ctx.globalAlpha = 1;
    }
    if (scale > 0.3) {
      const onDark = !n.product && !n.missing;
      const nameStr = n.name.slice(0, 20);
      const sub = !n.installed ? t("assembly.ov.not_installed") : n.missing ? t("assembly.ov.not_known") : n.product ? (n.openMod ? n.rev : plural(n.childCount, "board") + " · " + n.rev) : [n.rev, n.variant].filter(Boolean).join(" · ");
      const subStr = sub.slice(0, 22);
      const tx = n.openMod ? n.x + 10 : n.x + n.w / 2, ty = n.openMod ? n.y + 7 : n.y + Math.max(8, (n.h - 28) / 2);
      if (onDark && n.connectors?.length) {
        ctx.font = "600 11px " + pal.font;
        const bw = Math.min(n.w - 8, Math.max(ctx.measureText(nameStr).width, ctx.measureText(subStr).width) + 12);
        ctx.fillStyle = pal.boardBg; ctx.globalAlpha = 0.72;
        ctx.beginPath(); ctx.roundRect(tx - bw / 2, ty - 2, bw, 30, 3); ctx.fill();
        ctx.globalAlpha = 1;
      }
      ctx.fillStyle = !n.installed ? pal.muted : onDark ? pal.boardInk : pal.ink;
      ctx.font = "600 11px " + pal.font;
      ctx.textAlign = n.openMod ? "left" : "center"; ctx.textBaseline = "top";
      ctx.fillText(nameStr, tx, ty);
      ctx.fillStyle = onDark ? pal.boardInk : pal.muted;
      ctx.globalAlpha = onDark ? 0.78 : 1;
      ctx.font = "10px " + pal.font;
      ctx.fillText(subStr, tx, ty + 15);
      ctx.globalAlpha = 1;
    }
    if (n.faults.length) {
      const fx = n.x + n.w - 6, fy = n.y + 6;
      ctx.beginPath(); ctx.arc(fx, fy, 8.5, 0, Math.PI * 2); ctx.fillStyle = pal.error; ctx.fill();
      ctx.fillStyle = pal.surface; ctx.font = "700 11px " + pal.font; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText("!", fx, fy + 0.5);
    }
    ctx.restore();
  }

  function drawCanvas(ctx, w, h, graph, cam, pal, chosen) {
    ctx.save();
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = pal.bg; ctx.fillRect(0, 0, w, h);
    ctx.translate(cam.tx, cam.ty); ctx.scale(cam.scale, cam.scale);
    const vl = -cam.tx / cam.scale - 220, vr = (w - cam.tx) / cam.scale + 220, vt = -cam.ty / cam.scale - 220, vb = (h - cam.ty) / cam.scale + 220;
    const inView = n => !n || (n.x + n.w >= vl && n.x <= vr && n.y + n.h >= vt && n.y <= vb);

    // Draw open sub-product containers first, then edge strokes, then leaf boards, then collision-free edge labels (selected last).
    for (const n of graph.nodes) if (n.openMod && inView(n)) drawNode(ctx, n, pal, chosen, cam.scale);
    const fanCount = new Map(), fanSeen = new Map(), labelItems = [];
    for (const e of graph.edges) if (!e.internal && !e.loose) fanCount.set(e.a.path, (fanCount.get(e.a.path) || 0) + 1);
    const STAGGER = [0.42, 0.58, 0.34, 0.66];
    for (const e of graph.edges) {
      if (!inView(e.a) && !inView(e.b)) continue;
      let tPos = 0.5;
      if (!e.internal && !e.loose && (fanCount.get(e.a.path) || 0) > 2) {
        const idx = fanSeen.get(e.a.path) || 0;
        fanSeen.set(e.a.path, idx + 1);
        tPos = STAGGER[idx % STAGGER.length];
      }
      drawEdgeStroke(ctx, e, pal, chosen, graph.edges);
      const baseName = e.internal ? String(e.name || "").split(" › ").at(-1) : e.name;
      const labelText = e.via ? `${baseName} · ${e.via}` : baseName;
      if (labelText && cam.scale > 0.42) {
        const [ax, ay, bx, by] = edgeEndpoints(e, graph.edges);
        const isChosen = !!(chosen && chosen.kind === e.kind && chosen.id === e.id);
        const short = labelText.length > 18 ? labelText.slice(0, 17) + "…" : labelText;
        labelItems.push({e, ax, ay, bx, by, tPos, isChosen, short});
      }
    }
    let callout = null;
    for (const n of graph.nodes) {
      if (!n.openMod && inView(n)) drawNode(ctx, n, pal, chosen, cam.scale);
      if (!callout && n.faults.length && inView(n)) callout = {x: n.x + n.w + 6, y: n.y - 6, text: n.faults[0].text};
    }
    drawEdgeLabels(ctx, labelItems, graph.nodes, pal);
    if (callout && cam.scale > 0.4) {
      const label = callout.text.length > 44 ? callout.text.slice(0, 43) + "…" : callout.text;
      ctx.save(); ctx.font = "500 11px " + pal.font; const tw = ctx.measureText(label).width + 16;
      ctx.beginPath(); ctx.roundRect(callout.x, callout.y, tw, 24, 4);
      ctx.fillStyle = pal.surface; ctx.fill(); ctx.strokeStyle = pal.error; ctx.lineWidth = 1.25; ctx.stroke();
      ctx.fillStyle = pal.error; ctx.textAlign = "left"; ctx.textBaseline = "middle"; ctx.fillText(label, callout.x + 8, callout.y + 12);
      ctx.restore();
    }
    ctx.restore();
  }

  function create(stage, tab, uiState, onToggleMod) {
    const canvas = K.el("canvas");
    canvas.tabIndex = 0; canvas.setAttribute("role", "img"); canvas.setAttribute("aria-label", t("assembly.ov.aria"));
    stage.append(canvas);
    let graph = {nodes: [], byPath: new Map(), edges: []}, fitted = false, userMoved = false, raf = 0;
    const cam = {tx: 40, ty: 40, scale: 1};

    function paintNow() {
      raf = 0;
      const r = stage.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1), pw = Math.max(1, Math.round(r.width * dpr)), ph = Math.max(1, Math.round(r.height * dpr));
      if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.save(); ctx.scale(dpr, dpr); drawCanvas(ctx, r.width, r.height, graph, cam, readPalette(stage), tab.state.chosen); ctx.restore();
    }
    const schedule = () => { if (!raf) raf = requestAnimationFrame(paintNow); };

    function fit() {
      const r = stage.getBoundingClientRect();
      if (!r.width || !r.height || !graph.nodes.length) return;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of graph.nodes) { x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x + n.w); y1 = Math.max(y1, n.y + n.h); }
      const bw = Math.max(100, x1 - x0), bh = Math.max(80, y1 - y0);
      const pad = Math.min(40, Math.max(16, Math.min(r.width, r.height) * 0.12));
      cam.scale = Math.max(0.15, Math.min(1.6, Math.min((r.width - pad * 2) / bw, (r.height - pad * 2) / bh)));
      cam.tx = (r.width - bw * cam.scale) / 2 - x0 * cam.scale; cam.ty = (r.height - bh * cam.scale) / 2 - y0 * cam.scale;
      fitted = true; userMoved = false; schedule();
    }

    const worldPt = ev => { const r = canvas.getBoundingClientRect(); return [(ev.clientX - r.left - cam.tx) / cam.scale, (ev.clientY - r.top - cam.ty) / cam.scale]; };
    function hitAt(wx, wy) {
      for (let i = graph.nodes.length - 1; i >= 0; i--) {
        const n = graph.nodes[i]; if (!n.openMod && wx >= n.x && wx <= n.x + n.w && wy >= n.y && wy <= n.y + n.h) return {type: "node", node: n};
      }
      for (const e of graph.edges) {
        const [ax, ay, bx, by] = edgeEndpoints(e, graph.edges);
        if (G.WaffleGeometry.pointSegmentDistance([wx, wy], [ax, ay], [bx, by]) <= 10 / cam.scale) return {type: "edge", edge: e};
      }
      for (let i = graph.nodes.length - 1; i >= 0; i--) {
        const n = graph.nodes[i]; if (n.openMod && wx >= n.x && wx <= n.x + n.w && wy >= n.y && wy <= n.y + n.h) return {type: "node", node: n};
      }
      return null;
    }

    canvas.addEventListener("pointerdown", ev => {
      if (ev.button !== 0) return;
      const sx = ev.clientX, sy = ev.clientY, stx = cam.tx, sty = cam.ty;
      let moved = false;
      G.WafflePointerDrag.follow(canvas, ev, {
        move(e) { const dx = e.clientX - sx, dy = e.clientY - sy; if (Math.hypot(dx, dy) > 4) moved = true; if (moved) { userMoved = true; cam.tx = stx + dx; cam.ty = sty + dy; schedule(); } },
        end(e) {
          if (moved) return;
          const hit = hitAt(...worldPt(e));
          if (!hit) tab.choose(null);
          else if (hit.type === "node") tab.choose({kind: "instance", id: hit.node.path});
          else if (!hit.edge.internal) tab.choose({kind: hit.edge.kind, id: hit.edge.id});
        }
      });
    });
    canvas.addEventListener("dblclick", ev => { const hit = hitAt(...worldPt(ev)); if (hit?.type === "node" && hit.node.product) onToggleMod(hit.node.path); });
    canvas.addEventListener("wheel", ev => {
      ev.preventDefault();
      const r = canvas.getBoundingClientRect(), px = ev.clientX - r.left, py = ev.clientY - r.top;
      const next = Math.max(0.15, Math.min(3, cam.scale * (ev.deltaY < 0 ? 1.15 : 1 / 1.15)));
      userMoved = true;
      cam.tx = px - (px - cam.tx) * (next / cam.scale); cam.ty = py - (py - cam.ty) * (next / cam.scale); cam.scale = next; schedule();
    }, {passive: false});
    canvas.addEventListener("keydown", ev => {
      if (!graph.nodes.length) return;
      const curIdx = graph.nodes.findIndex(n => tab.state.chosen?.kind === "instance" && tab.state.chosen.id === n.path);
      if (ev.key === "ArrowRight" || ev.key === "ArrowDown") { ev.preventDefault(); tab.choose({kind: "instance", id: graph.nodes[(curIdx + 1) % graph.nodes.length].path}); }
      else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") { ev.preventDefault(); tab.choose({kind: "instance", id: graph.nodes[(curIdx - 1 + graph.nodes.length) % graph.nodes.length].path}); }
      else if (ev.key === "Enter" && curIdx >= 0) {
        const n = graph.nodes[curIdx];
        if (n.product) onToggleMod(n.path);
        else { const e = graph.edges.find(x => !x.internal && (x.a === n || x.b === n)); if (e) tab.choose({kind: e.kind, id: e.id}); }
      }
    });

    const ro = new ResizeObserver(() => { if (!fitted || !userMoved) fit(); else schedule(); });
    ro.observe(stage);
    const mo = new MutationObserver(() => schedule());
    mo.observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme", "data-theme-id", "data-hc", "class"]});
    let lastNodeSig = "";
    return {
      update(refit = false) {
        graph = buildGraph(tab, uiState);
        const sig = graph.nodes.map(n => `${n.path}:${n.openMod}:${n.installed}:${n.w}x${n.h}`).join("|");
        const changed = sig !== lastNodeSig;
        lastNodeSig = sig;
        canvas.setAttribute("aria-label", `Overview: ${plural(graph.nodes.length, "board")}, ${plural(graph.edges.length, "connection")}. Arrow keys cycle boards.`);
        if (refit || !fitted || changed) fit(); else schedule();
      },
      zoom(factor) {
        const r = stage.getBoundingClientRect(), cx = r.width / 2, cy = r.height / 2, next = Math.max(0.15, Math.min(3, cam.scale * factor));
        cam.tx = cx - (cx - cam.tx) * (next / cam.scale); cam.ty = cy - (cy - cam.ty) * (next / cam.scale); cam.scale = next; schedule();
      },
      fit,
      close() { mo.disconnect(); ro.disconnect(); if (raf) cancelAnimationFrame(raf); canvas.remove(); }
    };
  }

  return Object.freeze({create});
})();
