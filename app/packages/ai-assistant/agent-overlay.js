"use strict";
// Spatial Bench Canvas Overlay for the Agent Workbench:
//   1. Live Inspection Halo: crisp --accent corner brackets + --overlay micro-tag over the
//      target component, net or bounding box that an agent tool is inspecting, without moving
//      the user's camera unless followAgent is explicitly enabled.
//   2. Tracing-Paper Ghost Proposals: translucent geometry for pending WaffleProposal ops
//      (dashed --error for before/removed, translucent --accent/--success/--warning for
//      after/added, plus move delta arrow & mm label). Toggling per-op checkboxes updates
//      the ghost preview live; applying, cancelling or leaving clears it cleanly.
// Pure geometry helpers (resolveTargetBounds, projectProposalGhosts, formatDelta) run headless.
globalThis.WaffleAgentOverlay = (() => {
  const G = globalThis;
  const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const finitePt = p => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);

  // ------------------------------------------------------------------ pure geometry helpers
  const clone = v => (v == null || typeof v !== "object") ? v : JSON.parse(JSON.stringify(v));

  function unionBox(a, b) {
    if (!b || b.length < 4 || !b.every(Number.isFinite)) return a;
    if (!a) return [b[0], b[1], b[2], b[3]];
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
  }

  function itemBox(doc, defs, item) {
    if (!item || typeof item !== "object") return null;
    if (typeof G.document !== "undefined") {
      const b = G.WaffleNavCommon.itemBox(doc, defs, item);
      if (b && b.length === 4 && b.every(Number.isFinite)) return b;
    }
    if (G.Waffle?.bounds && G.Waffle?.itemPoints && doc) {
      const raw = G.Waffle.itemPoints(item, defs?.get?.(item.def), doc.kind);
      const pts = Array.isArray(raw) ? raw.filter(finitePt) : null;
      if (pts?.length) {
        const b = G.Waffle.bounds(pts);
        if (b && b.length === 4 && b.every(Number.isFinite)) return b;
      }
    }
    if (Array.isArray(item.points) && item.points.length) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const pad = Number.isFinite(item.width) && item.width > 0 ? item.width / 2 : 0;
      for (const p of item.points) {
        if (!finitePt(p)) continue;
        if (p[0] - pad < minX) minX = p[0] - pad;
        if (p[1] - pad < minY) minY = p[1] - pad;
        if (p[0] + pad > maxX) maxX = p[0] + pad;
        if (p[1] + pad > maxY) maxY = p[1] + pad;
      }
      return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
    }
    if (Number.isFinite(item.x) && Number.isFinite(item.y)) {
      const rx = (Number.isFinite(item.w) && item.w > 0 ? item.w : Number.isFinite(item.diameter) && item.diameter > 0 ? item.diameter : 2) / 2;
      const ry = (Number.isFinite(item.h) && item.h > 0 ? item.h : Number.isFinite(item.diameter) && item.diameter > 0 ? item.diameter : 2) / 2;
      return [item.x - rx, item.y - ry, item.x + rx, item.y + ry];
    }
    return null;
  }

  function itemCenter(doc, defs, item) {
    if (Number.isFinite(item?.x) && Number.isFinite(item?.y)) return [item.x, item.y];
    const b = itemBox(doc, defs, item);
    return b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : null;
  }

  function resolveTargetBounds(doc, defs, {itemIds, net, bounds} = {}) {
    if (Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isFinite)) {
      return [Math.min(bounds[0], bounds[2]), Math.min(bounds[1], bounds[3]),
        Math.max(bounds[0], bounds[2]), Math.max(bounds[1], bounds[3])];
    }
    if (!doc || !Array.isArray(doc.items)) return null;
    let box = null;
    const idSet = Array.isArray(itemIds) && itemIds.length ? new Set(itemIds) : null;
    const wantNet = typeof net === "string" && net.trim() ? net.trim().toLowerCase() : null;
    for (const item of doc.items) {
      const hitId = idSet && (idSet.has(item.id) || (item.ref && idSet.has(item.ref)));
      const itemNetName = item.net || (G.Waffle?.netTagName ? G.Waffle.netTagName(item) : "");
      const hitNet = wantNet && typeof itemNetName === "string" && itemNetName.toLowerCase() === wantNet;
      if (!hitId && !hitNet) continue;
      box = unionBox(box, itemBox(doc, defs, item));
    }
    return box;
  }

  function safeKey(k) {
    return (typeof k === "string" || typeof k === "number") && !FORBIDDEN.has(String(k));
  }

  function setPath(target, path, value, hasValue) {
    if (!target || typeof target !== "object" || !Array.isArray(path) || !path.length) return;
    for (const seg of path) if (!safeKey(seg)) return;
    let cur = target;
    for (let i = 0; i < path.length - 1; i++) {
      const k = path[i];
      if (!own(cur, k) || !cur[k] || typeof cur[k] !== "object") cur[k] = {};
      cur = cur[k];
    }
    const last = path[path.length - 1];
    if (hasValue) cur[last] = clone(value);
    else delete cur[last];
  }

  function formatDelta(dx, dy, unit = "mm") {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return "";
    const scale = unit === "mil" ? 1 / 0.0254 : 1;
    const fmt = v => {
      const n = Math.round(v * scale * 100) / 100;
      return (n >= 0 ? "+" : "") + n;
    };
    return "Δ " + fmt(dx) + ", " + fmt(dy) + " " + unit;
  }

  // Project pending WaffleProposal ops targeting `doc` into drawable ghost geometry and move vectors.
  function projectProposalGhosts(project, doc, defs, proposal, enabledOpIds, unit = "mm") {
    const ops = Array.isArray(proposal?.ops) ? proposal.ops : [];
    const enabled = enabledOpIds == null ? null
      : (enabledOpIds instanceof Set ? enabledOpIds : new Set(enabledOpIds));
    const ghosts = [], vectors = [];
    let bounds = null, activeCount = 0;
    if (!doc || !Array.isArray(doc.items)) {
      return {docId: doc?.id ?? null, ghosts, vectors, bounds, activeCount, totalCount: ops.length};
    }
    const byId = new Map(doc.items.map(item => [item.id, item]));
    const groupedSets = new Map();
    for (let index = 0; index < ops.length; index++) {
      const op = ops[index];
      if (!op || op.target !== "item" || op.document !== doc.id) continue;
      if (enabled && !enabled.has(index)) continue;
      activeCount++;
      if (op.op === "remove") {
        const item = byId.get(op.id) || op.before;
        if (!item) continue;
        const box = itemBox(doc, defs, item);
        bounds = unionBox(bounds, box);
        ghosts.push({opIndices: [index], role: "removed", item, box});
      } else if (op.op === "add") {
        const item = op.value;
        if (!item) continue;
        const box = itemBox(doc, defs, item);
        bounds = unionBox(bounds, box);
        ghosts.push({opIndices: [index], role: "added", item, box});
      } else if (op.op === "set") {
        const base = byId.get(op.id);
        if (!base) continue;
        let entry = groupedSets.get(op.id);
        if (!entry) {
          entry = {base, after: clone(base), opIndices: []};
          groupedSets.set(op.id, entry);
        }
        entry.opIndices.push(index);
        setPath(entry.after, op.path, op.after, own(op, "after"));
      }
    }
    for (const {base, after, opIndices} of groupedSets.values()) {
      const beforeBox = itemBox(doc, defs, base);
      const afterBox = itemBox(doc, defs, after);
      bounds = unionBox(bounds, beforeBox);
      bounds = unionBox(bounds, afterBox);
      ghosts.push({opIndices, role: "before", item: base, box: beforeBox});
      ghosts.push({opIndices, role: "after", item: after, box: afterBox});
      const c0 = itemCenter(doc, defs, base), c1 = itemCenter(doc, defs, after);
      if (c0 && c1) {
        const dx = c1[0] - c0[0], dy = c1[1] - c0[1];
        if (Number.isFinite(dx) && Number.isFinite(dy) && Math.hypot(dx, dy) > 1e-4) {
          vectors.push({opIndices, from: c0, to: c1, dx, dy, label: formatDelta(dx, dy, unit)});
        }
      }
    }
    return {docId: doc.id, ghosts, vectors, bounds, activeCount, totalCount: ops.length};
  }

  // ------------------------------------------------------------------ canvas rendering
  let host = null, offRenderer = null, offDoc = null, offLeft = null;
  let halo = null, haloGuard = null;
  let preview = null, previewGuard = null;
  let previewBarEl = null, previewBarProposal = null, previewBarTitleEl = null, previewBarApplyEl = null;

  function removePreviewBar() {
    if (previewBarEl) { previewBarEl.remove(); previewBarEl = null; }
    previewBarProposal = null; previewBarTitleEl = null; previewBarApplyEl = null;
  }

  function previewTargetsDoc(doc) {
    return !!(preview?.proposal && doc && preview.proposal.ops?.some(op => op.target === "item" && op.document === doc.id));
  }

  function mountPreviewBar() {
    if (!preview?.proposal || !preview.bar || typeof G.document === "undefined" || !G.WaffleUIKit?.notice) {
      removePreviewBar();
      return;
    }
    const doc = host?.doc?.();
    if (doc && !previewTargetsDoc(doc)) { removePreviewBar(); return; }
    const count = preview.enabledOpIds ? preview.enabledOpIds.size : (preview.proposal.ops?.length || 0);
    if (!count) { removePreviewBar(); return; }
    const all = preview.proposal.ops?.length || 0, title = "Previewing " + (count < all ? count + " of " + all : count) + (all === 1 ? " change." : " changes.");
    const applyLabel = "Apply " + (count === 1 ? "change" : count + " changes");
    // Update in place when the same proposal remains active (avoids DOM thrash on op-row hover).
    if (previewBarEl && previewBarEl.isConnected && previewBarProposal === preview.proposal) {
      if (previewBarTitleEl) previewBarTitleEl.textContent = title;
      if (previewBarApplyEl) previewBarApplyEl.textContent = applyLabel;
      return;
    }
    removePreviewBar();
    const canvas = host?.canvas?.(), container = canvas?.parentElement;
    if (!container) return;
    const K = G.WaffleUIKit, d = container.ownerDocument;
    const guardRun = fn => () => {
      if (previewGuard && !previewGuard()) { clearProposalPreview(); return; }
      fn?.();
    };
    const actions = [];
    if (typeof preview.bar.onApply === "function") {
      previewBarApplyEl = K.button(applyLabel, {size: "sm", doc: d, run: guardRun(() => preview?.bar?.onApply?.())});
      actions.push(previewBarApplyEl);
    }
    actions.push(K.iconButton("close", "Hide the preview", {size: "sm", doc: d, run: () => {
      const dismiss = preview?.bar?.onDismiss;
      clearProposalPreview();
      dismiss?.();
    }}));
    const notice = K.notice({floating: true, title, text: preview.bar.summary || "", actions, doc: d});
    notice.classList.add("agent-preview-bar");
    container.append(notice);
    previewBarEl = notice;
    previewBarProposal = preview.proposal;
    previewBarTitleEl = notice.querySelector(".ui-notice-title");
  }

  function readTokens() {
    const css = G.document?.documentElement && G.getComputedStyle
      ? G.getComputedStyle(G.document.documentElement) : null;
    const get = (name, fallback) => css?.getPropertyValue(name)?.trim() || fallback;
    return {
      accent: get("--accent", "currentColor"),
      // What stands on the canvas takes the canvas's own inks, so it reads on every board background.
      mark: get("--canvas-ink", get("--accent", "currentColor")),
      ground: get("--canvas-bg", "transparent"),
      error: get("--error", "currentColor"),
      success: get("--success", "currentColor"),
      warning: get("--warning", "currentColor"),
      overlay: get("--overlay", "transparent"),
      ink: get("--ink", "currentColor"),
      line: get("--line", "currentColor"),
      font: get("--font-ui", "sans-serif"),
      mono: get("--mono", "monospace"),
      hc: G.document?.documentElement?.hasAttribute("data-hc") || G.document?.documentElement?.dataset?.theme === "hc"
    };
  }

  function drawShape(ctx, item, doc, defs, px, color, {dashed = false, alpha = 0.85, fillAlpha = 0.18, lineW = 1.5} = {}) {
    if (!item || typeof item !== "object" || !Number.isFinite(px) || px <= 0) return;
    ctx.save();
    try {
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.setLineDash(dashed ? [5 * px, 3.5 * px] : []);
      ctx.globalAlpha = alpha;
      const pts = Array.isArray(item.points) ? item.points.filter(finitePt) : null;
      const isArea = item.kind === "polygon" || item.kind === "region" || item.kind === "fill";
      if (isArea && pts && pts.length > 2) {
        ctx.lineWidth = lineW * px;
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        ctx.closePath();
        if (!dashed) { ctx.globalAlpha = alpha * fillAlpha; ctx.fill(); ctx.globalAlpha = alpha; }
        ctx.stroke();
      } else if ((item.kind === "track" || item.kind === "wire" || item.kind === "graphic") && pts && pts.length > 1) {
        const w = Number.isFinite(item.width) && item.width > 0 ? item.width : 0;
        ctx.lineWidth = Math.max(w, lineW * px);
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        if (item.closed) ctx.closePath();
        ctx.stroke();
      } else if (item.kind === "via" && Number.isFinite(item.x) && Number.isFinite(item.y)) {
        const d = Number.isFinite(item.diameter) && item.diameter > 0 ? item.diameter : 0.6;
        const r = Math.max(d / 2, 2 * px);
        ctx.lineWidth = lineW * px;
        ctx.beginPath(); ctx.arc(item.x, item.y, r, 0, Math.PI * 2);
        if (!dashed) { ctx.globalAlpha = alpha * fillAlpha; ctx.fill(); ctx.globalAlpha = alpha; }
        ctx.stroke();
      } else if (item.kind === "pad" && Number.isFinite(item.x) && Number.isFinite(item.y)) {
        const w = Number.isFinite(item.w) && item.w > 0 ? item.w : 0.8;
        const h = Number.isFinite(item.h) && item.h > 0 ? item.h : 0.8;
        const ang = Number.isFinite(item.angle) ? item.angle : 0;
        ctx.translate(item.x, item.y);
        ctx.rotate(ang * Math.PI / 180);
        ctx.lineWidth = lineW * px;
        if (!dashed) { ctx.globalAlpha = alpha * fillAlpha; ctx.fillRect(-w / 2, -h / 2, w, h); ctx.globalAlpha = alpha; }
        ctx.strokeRect(-w / 2, -h / 2, w, h);
      } else {
        const box = itemBox(doc, defs, item);
        if (box) {
          const w = Math.max(box[2] - box[0], 4 * px), h = Math.max(box[3] - box[1], 4 * px);
          ctx.lineWidth = lineW * px;
          if (!dashed) { ctx.globalAlpha = alpha * fillAlpha; ctx.fillRect(box[0], box[1], w, h); ctx.globalAlpha = alpha; }
          ctx.strokeRect(box[0], box[1], w, h);
        }
      }
    } finally {
      ctx.restore();
    }
  }

  function drawTag(ctx, worldX, worldY, text, px, env, tokens) {
    if (!text || !Number.isFinite(worldX) || !Number.isFinite(worldY) || !Number.isFinite(px) || px <= 0) return;
    ctx.save();
    try {
      if (typeof env?.worldToScreen === "function" && typeof ctx.setTransform === "function") {
        const sp = env.worldToScreen([worldX, worldY]);
        if (!finitePt(sp)) return;
        const dpr = Number.isFinite(env.dpr) && env.dpr > 0 ? env.dpr : (Number.isFinite(G.devicePixelRatio) && G.devicePixelRatio > 0 ? G.devicePixelRatio : 1);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.translate(Math.round(sp[0]), Math.round(sp[1]));
      } else {
        ctx.translate(worldX, worldY);
        ctx.scale(px, px);
      }
      ctx.font = "500 11px " + tokens.font;
      const padX = 6, h = 18, w = Math.ceil(ctx.measureText(text).width) + padX * 2;
      const top = -h - 4;
      ctx.fillStyle = tokens.overlay;
      ctx.strokeStyle = tokens.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(0, top, w, h, 4);
      else ctx.rect(0, top, w, h);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = tokens.ink;
      ctx.textBaseline = "middle";
      ctx.fillText(text, padX, top + h / 2);
    } finally {
      ctx.restore();
    }
  }

  function paintHalo(ctx, doc, defs, px, env, tokens) {
    if (haloGuard && !haloGuard()) { halo = null; haloGuard = null; return; }
    if (!halo || (halo.docId && halo.docId !== doc.id)) return;
    const box = resolveTargetBounds(doc, defs, halo);
    if (!box) return;
    const pad = 6 * px;
    const x0 = box[0] - pad, y0 = box[1] - pad, x1 = box[2] + pad, y1 = box[3] + pad;
    const arm = Math.min(12 * px, Math.max(6 * px, Math.min(x1 - x0, y1 - y0) * 0.35));
    ctx.save();
    try {
      ctx.strokeStyle = tokens.accent;
      ctx.lineWidth = (tokens.hc ? 2.5 : 2) * px;
      ctx.lineCap = "square";
      ctx.beginPath();
      ctx.moveTo(x0, y0 + arm); ctx.lineTo(x0, y0); ctx.lineTo(x0 + arm, y0);
      ctx.moveTo(x1 - arm, y0); ctx.lineTo(x1, y0); ctx.lineTo(x1, y0 + arm);
      ctx.moveTo(x1, y1 - arm); ctx.lineTo(x1, y1); ctx.lineTo(x1 - arm, y1);
      ctx.moveTo(x0 + arm, y1); ctx.lineTo(x0, y1); ctx.lineTo(x0, y1 - arm);
      ctx.stroke();
    } finally {
      ctx.restore();
    }
    if (halo.label) drawTag(ctx, x0, y0, halo.label, px, env, tokens);
  }

  // One entry per object, with how much of its shape a change leaves alone: its place (a value, a name), its line (only
  // the width differs) or nothing.
  function pairGhosts(ghosts) {
    const out = [], byItem = new Map(), at = item => JSON.stringify([item.points, item.x, item.y, item.angle, item.layer, item.w, item.h, item.diameter]);
    for (const g of ghosts) {
      if (g.role === "removed" || g.role === "added") { out.push({opIndices: g.opIndices, [g.role === "added" ? "after" : "before"]: g}); continue; }
      let p = byItem.get(g.item.id);
      if (!p) { p = {opIndices: g.opIndices}; byItem.set(g.item.id, p); out.push(p); }
      p[g.role] = g;
      if (p.before && p.after && at(p.before.item) === at(p.after.item)) p.same = p.before.item.width === p.after.item.width ? "place" : "width";
    }
    return out;
  }
  const changeText = (ops, indices) => indices.map(i => ops[i]).filter(op => typeof op?.after === "string" && op.after)
    .map(op => (typeof op.before === "string" && op.before ? op.before + " → " : "") + op.after).join(", ");

  // A width change keeps the copper in sight: only what is added (or taken away) at its edges is laid over it.
  let layer = null;
  function drawWidthChange(ctx, before, after, px, tokens, alpha) {
    const pts = Array.isArray(after.points) ? after.points.filter(finitePt) : [], target = ctx.canvas;
    const a = Number(before.width), b = Number(after.width);
    if (pts.length < 2 || !(a >= 0) || !(b > 0) || !target?.width || typeof ctx.getTransform !== "function") return false;
    if (!layer) layer = target.ownerDocument?.createElement("canvas");
    const g = layer?.getContext("2d");
    if (!g) return false;
    if (layer.width !== target.width || layer.height !== target.height) { layer.width = target.width; layer.height = target.height; }
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, layer.width, layer.height);
    g.setTransform(ctx.getTransform());
    g.lineCap = g.lineJoin = "round";
    const line = (width, color, mode = "source-over") => {
      g.globalCompositeOperation = mode; g.strokeStyle = color; g.lineWidth = width;
      g.beginPath();
      pts.forEach((q, i) => i ? g.lineTo(q[0], q[1]) : g.moveTo(q[0], q[1]));
      g.stroke();
    };
    const wide = Math.max(a, b), edge = (tokens.hc ? 2 : 1.5) * px;
    line(wide + 2 * edge, b >= a ? tokens.mark : tokens.error);
    line(Math.min(a, b), tokens.mark, "destination-out");
    ctx.save();
    try { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = alpha; ctx.drawImage(layer, 0, 0); } finally { ctx.restore(); }
    return true;
  }

  function paintProposal(ctx, doc, defs, px, env, tokens) {
    if (previewGuard && !previewGuard()) { preview = null; previewGuard = null; removePreviewBar(); return; }
    if (!preview?.proposal) return;
    const project = host?.project?.();
    const unit = host?.units?.() || "mm";
    const projected = projectProposalGhosts(project, doc, defs, preview.proposal, preview.enabledOpIds, unit);
    if (!projected.ghosts.length) return;
    const afterColor = preview.tone === "success" ? tokens.success
      : preview.tone === "warning" ? tokens.warning : tokens.accent;
    const lineW = tokens.hc ? 2.5 : 1.5;
    const focused = preview.focusedIndex;
    const pairs = pairGhosts(projected.ghosts);
    for (const p of pairs) {
      const isFocused = focused == null || p.opIndices.includes(focused), alpha = isFocused ? 0.92 : 0.3;
      const line = Array.isArray(p.after?.item.points) && p.after.item.width > 0;
      if ((p.same === "width" || p.same && line) && drawWidthChange(ctx, p.before.item, p.after.item, px, tokens, isFocused ? 0.85 : 0.3)) continue;
      if (p.same === "place" && p.after.item.points) {
        // The outline itself, on a dark edge so that it reads over copper of any colour.
        drawShape(ctx, p.after.item, doc, defs, px, tokens.ground, {alpha, fillAlpha: 0, lineW: lineW + 2});
        drawShape(ctx, p.after.item, doc, defs, px, tokens.mark, {alpha, fillAlpha: 0, lineW});
        continue;
      }
      if (p.same === "place" && p.after.box) {
        // Nothing moves: the object is framed and the new value stands beside it, off its reference.
        const [x0, y0, x1, y1] = p.after.box, pad = 4 * px;
        ctx.save();
        try {
          ctx.strokeStyle = tokens.mark; ctx.lineWidth = lineW * px; ctx.globalAlpha = alpha;
          ctx.strokeRect(x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad);
        } finally { ctx.restore(); }
        const said = isFocused && changeText(preview.proposal.ops, p.opIndices);
        if (said) drawTag(ctx, x1 + 2 * pad, (y0 + y1) / 2 + 13 * px, said, px, env, tokens);
        continue;
      }
      if (p.before) drawShape(ctx, p.before.item, doc, defs, px, tokens.error, {dashed: true, alpha, lineW});
      if (p.after) drawShape(ctx, p.after.item, doc, defs, px, afterColor, {alpha, fillAlpha: 0.18, lineW});
    }
    for (const v of projected.vectors) {
      if (!finitePt(v.from) || !finitePt(v.to)) continue;
      const isFocused = focused == null || v.opIndices.includes(focused);
      ctx.save();
      try {
        ctx.strokeStyle = afterColor;
        ctx.fillStyle = afterColor;
        ctx.globalAlpha = isFocused ? 0.95 : 0.3;
        ctx.lineWidth = lineW * px;
        ctx.beginPath();
        ctx.moveTo(v.from[0], v.from[1]);
        ctx.lineTo(v.to[0], v.to[1]);
        ctx.stroke();
        const ang = Math.atan2(v.to[1] - v.from[1], v.to[0] - v.from[0]);
        const head = 7 * px;
        ctx.beginPath();
        ctx.moveTo(v.to[0], v.to[1]);
        ctx.lineTo(v.to[0] - head * Math.cos(ang - 0.45), v.to[1] - head * Math.sin(ang - 0.45));
        ctx.lineTo(v.to[0] - head * Math.cos(ang + 0.45), v.to[1] - head * Math.sin(ang + 0.45));
        ctx.closePath();
        ctx.fill();
      } finally {
        ctx.restore();
      }
      if (isFocused) drawTag(ctx, (v.from[0] + v.to[0]) / 2, (v.from[1] + v.to[1]) / 2, v.label, px, env, tokens);
    }
  }

  function paint(ctx, env, doc) {
    const scale = env?.scale;
    if (!ctx || !doc || !Number.isFinite(scale) || scale <= 0) return;
    const px = 1 / scale;
    const defs = host?.defs?.() || new Map();
    const tokens = readTokens();
    paintProposal(ctx, doc, defs, px, env, tokens);
    paintHalo(ctx, doc, defs, px, env, tokens);
  }

  function hasWork(doc) {
    if (!doc) return false;
    if (haloGuard && !haloGuard()) { halo = null; haloGuard = null; }
    if (previewGuard && !previewGuard()) { preview = null; previewGuard = null; removePreviewBar(); }
    if (halo && (!halo.docId || halo.docId === doc.id)) return true;
    if (preview?.proposal?.ops?.some(op => op.target === "item" && op.document === doc.id)) return true;
    return false;
  }

  function armWhenLeft() {
    offLeft?.(); offLeft = null;
    if (host && typeof G.document !== "undefined") {
      offLeft = G.WaffleProjectSession.whenLeft(host, clearAll);
    }
  }

  function captureGuard() {
    if (!host || typeof G.document === "undefined") return null;
    return G.WaffleProjectSession.capture(host, {document: true});
  }

  function attach(h) {
    if (!h || host === h) return;
    detach();
    host = h;
    if (h.addRenderer) offRenderer = h.addRenderer(doc => hasWork(doc) ? {overlay: (ctx, env) => paint(ctx, env, doc)} : null);
    offDoc = h.on?.("document", () => {
      if (halo) clearInspectionHalo();
      if (preview && !previewTargetsDoc(h.doc?.())) removePreviewBar();
      else if (preview?.bar) mountPreviewBar();
    });
    armWhenLeft();
  }

  function detach() {
    offRenderer?.(); offRenderer = null;
    offDoc?.(); offDoc = null;
    offLeft?.(); offLeft = null;
    halo = null; haloGuard = null;
    preview = null; previewGuard = null;
    removePreviewBar();
    host = null;
  }

  function setInspectionHalo(spec) {
    if (!spec) { clearInspectionHalo(); return null; }
    halo = {
      docId: spec.docId ?? host?.doc?.()?.id ?? null,
      itemIds: Array.isArray(spec.itemIds) ? spec.itemIds.slice() : [],
      net: spec.net ?? null,
      bounds: Array.isArray(spec.bounds) ? spec.bounds.slice(0, 4) : null,
      label: typeof spec.label === "string" ? spec.label : "Agent · inspecting",
      followAgent: spec.followAgent === true
    };
    haloGuard = captureGuard();
    armWhenLeft();
    if (halo.followAgent && host && !host.drag?.() && (!halo.docId || halo.docId === host.doc?.()?.id)) {
      const doc = host.doc?.();
      const box = resolveTargetBounds(doc, host.defs?.(), halo);
      if (box) host.zoomTo?.(box);
    }
    host?.redraw?.();
    return halo;
  }

  function clearInspectionHalo() {
    if (!halo) return;
    halo = null; haloGuard = null;
    host?.redraw?.();
  }

  function setProposalPreview(proposal, enabledOpIds, {focusedIndex = null, tone = "accent", bar = null} = {}) {
    if (!proposal || !Array.isArray(proposal.ops) || !proposal.ops.length) {
      clearProposalPreview();
      return null;
    }
    preview = {
      proposal,
      enabledOpIds: enabledOpIds == null ? null : new Set(enabledOpIds),
      focusedIndex,
      tone,
      bar: bar || null
    };
    previewGuard = captureGuard();
    armWhenLeft();
    mountPreviewBar();
    host?.redraw?.();
    return preview;
  }

  function clearProposalPreview() {
    removePreviewBar();
    if (!preview) return;
    preview = null; previewGuard = null;
    host?.redraw?.();
  }

  function clearAll() {
    removePreviewBar();
    const dirty = !!(halo || preview);
    halo = null; haloGuard = null;
    preview = null; previewGuard = null;
    if (dirty) host?.redraw?.();
  }

  function state() {
    if (haloGuard && !haloGuard()) { halo = null; haloGuard = null; }
    if (previewGuard && !previewGuard()) { preview = null; previewGuard = null; removePreviewBar(); }
    return {halo: halo ? {...halo} : null, preview: preview ? {...preview} : null};
  }

  if (typeof G.document !== "undefined") G.WaffleNavCommon.ready(attach);
  return Object.freeze({
    attach, detach, setInspectionHalo, clearInspectionHalo,
    setProposalPreview, clearProposalPreview, clearAll, state,
    itemBox, resolveTargetBounds, projectProposalGhosts, formatDelta, paint
  });
})();
