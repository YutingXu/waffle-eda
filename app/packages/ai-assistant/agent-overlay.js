"use strict";
// What the Agent view draws on the canvas:
//   1. What the agent reads or the user chose: corner brackets on a part, a net's own copper or wires
//      lit, and a small tag with its name. The camera follows only when followAgent is on.
//   2. Ghost Proposals for pending WaffleProposal ops. What stays in its place keeps its drawing in
//      sight: a thin ring on its outline (or on the copper that a track gains) and a tag with the
//      two values, one for a run of equal changes. What moves, comes or goes is drawn as a ghost
//      (dashed for before and removed), with a move arrow and its length. Toggling per-op
//      checkboxes updates it live; applying, cancelling or leaving clears it cleanly.
//   3. The object that is pointed at in the panel: the same ring, with no tag. Where it is out of
//      view, the views go to it and back again.
// 1 and 3 are drawn in every open sheet, board and 3D view that shows the object (inDoc).
// Everything takes the drawing's own inks (--canvas-*, on a schematic --sheet-*).
// Pure geometry helpers (resolveTargetBounds, projectProposalGhosts) run headless.
globalThis.WaffleAgentOverlay = (() => {
  const G = globalThis, t = G.WaffleI18n.define({"agentOverlay.by": "by {distance}", "agentOverlay.in3d": "3D does not show this change."});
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

  /** How far something moves, as every place of the view says it. */
  function distance(dx, dy) {
    const way = Math.hypot(dx, dy), far = +way.toFixed(way < .1 ? 4 : 2);
    return far ? t("agentOverlay.by", {distance: G.Waffle.units.sentence([far], G.WaffleNavHost.units())}) : "";
  }
  /** The library with the parts that a suggestion brings along. */
  function defsWith(defs, proposal) {
    const brought = (proposal?.ops || []).filter(op => op?.op === "add" && op.target === "library" && op.value?.id);
    return brought.length ? new Map([...defs || [], ...brought.map(op => [op.value.id, op.value])]) : defs;
  }

  // Project pending WaffleProposal ops targeting `doc` into drawable ghost geometry and move vectors.
  function projectProposalGhosts(project, doc, defs, proposal, enabledOpIds) {
    defs = defsWith(defs, proposal);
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
          vectors.push({opIndices, from: c0, to: c1, dx, dy, box: afterBox, label: distance(dx, dy)});
        }
      }
    }
    return {docId: doc.id, ghosts, vectors, bounds, activeCount, totalCount: ops.length};
  }

  // ------------------------------------------------------------------ canvas rendering
  const repaint = () => host?.invalidate?.(); // the other pane too
  let host = null, offRenderer = null, offDoc = null, offDrop = null, offLeft = null;
  let halo = null, haloGuard = null;
  let preview = null, previewGuard = null, pointed = null;
  let previewBarEl = null, previewBarProposal = null, previewBarTitleEl = null, previewBarTextEl = null, previewBarApplyEl = null;

  /** Over the canvas, what the preview is and what can be done with it, in the one place of a floating notice. */
  function removePreviewBar() {
    if (previewBarEl) { G.WaffleToast.notice(null, previewBarEl); previewBarEl = null; }
    previewBarProposal = null; previewBarTitleEl = null; previewBarTextEl = null; previewBarApplyEl = null;
  }

  /** Forgets the preview, with its bar, what was read for it and the layers that it was drawn on. */
  function dropPreview() {
    preview = null; previewGuard = null;
    read.clear();
    for (const layer of layers.splice(0)) layer.width = 0;
    removePreviewBar();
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
    const ops = preview.proposal.ops?.length || 0, {count = preview.enabledOpIds ? preview.enabledOpIds.size : ops, all = ops} = preview.bar;
    if (!count) { removePreviewBar(); return; }
    const title = "Preview of " + (count < all ? count + " of " + all : count) + (all === 1 ? " change." : " changes.");
    const applyLabel = "Apply " + (count === 1 ? "change" : count + " changes");
    // Update in place when the same proposal remains active (avoids DOM thrash on op-row hover).
    const told = ({summary = "", news}) => {
      previewBarTextEl.textContent = news ? summary + ". " + news.text : summary;
      const dot = previewBarEl.querySelector(".ui-dot");
      if (news) dot.dataset.tone = news.tone; else delete dot.dataset.tone;
    };
    if (previewBarEl && previewBarEl.isConnected && previewBarProposal === preview.proposal) {
      if (previewBarTitleEl) previewBarTitleEl.textContent = title;
      if (previewBarApplyEl) previewBarApplyEl.textContent = applyLabel;
      told(preview.bar);
      return;
    }
    const old = previewBarEl, d = host?.canvas?.()?.ownerDocument;
    if (!d) { removePreviewBar(); return; }
    const K = G.WaffleUIKit;
    const guardRun = fn => () => {
      if (previewGuard && !previewGuard()) { clearProposalPreview(); return; }
      fn?.();
    };
    const actions = [];
    if (typeof preview.bar.onReview === "function") actions.push(K.button("Review…", {variant: "quiet", size: "sm", doc: d, run: guardRun(() => preview?.bar?.onReview?.())}));
    if (typeof preview.bar.onApply === "function") {
      previewBarApplyEl = K.button(applyLabel, {size: "sm", doc: d, run: guardRun(() => preview?.bar?.onApply?.())});
      actions.push(previewBarApplyEl);
    }
    actions.push(K.iconButton("close", "Hide the preview", {size: "sm", doc: d, run: () => {
      const dismiss = preview?.bar?.onDismiss;
      clearProposalPreview();
      dismiss?.();
    }}));
    previewBarTextEl = K.el("span", null, null, d);
    const text = K.el("span", null, null, d);
    text.append(previewBarTextEl, " ", drafted(doc) || marked(doc).length ? "" : K.el("span", "agent-preview-3d", t("agentOverlay.in3d"), d)); // while the 3D view lies over the board (ai-workbench.css)
    const notice = K.notice({floating: true, title, text, actions, doc: d});
    notice.classList.add("agent-preview-bar");
    G.WaffleToast.notice(notice, old);
    previewBarEl = notice;
    previewBarProposal = preview.proposal;
    previewBarTitleEl = notice.querySelector(".ui-notice-title");
    told(preview.bar);
  }

  function readTokens(paper = false) {
    const css = G.document?.documentElement && G.getComputedStyle
      ? G.getComputedStyle(G.document.documentElement) : null;
    const get = (name, fallback) => css?.getPropertyValue(name)?.trim() || fallback;
    const on = paper ? "--sheet-" : "--canvas-";
    return {
      mark: get(paper ? "--sheet-accent" : "--agent-mark", get("--accent", "currentColor")),
      error: get(on + "danger", get("--error", "currentColor")),
      success: get(on + "success", get("--success", "currentColor")),
      warning: get(on + "warning", get("--warning", "currentColor")),
      overlay: get("--overlay", "transparent"),
      ink: get("--ink", "currentColor"),
      paper: get("--sheet", "Canvas"),
      line: get("--line", "currentColor"),
      font: get("--font-ui", "sans-serif"),
      hc: G.document?.documentElement?.hasAttribute("data-hc") || G.document?.documentElement?.dataset?.theme === "hc"
    };
  }

  function drawShape(ctx, item, doc, defs, px, color, {dashed = false, alpha = 0.85, fillAlpha = 0.18, lineW = 1.5} = {}) {
    if (!item || typeof item !== "object" || !Number.isFinite(px) || px <= 0) return;
    ctx.save();
    try {
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineCap = dashed ? "butt" : "round";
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

  const TAG_H = 18, tagFont = tokens => "500 11px " + tokens.font;
  // The tag's box with its top left corner at the origin, in screen pixels.
  function tagFace(ctx, text, w, tokens) {
    ctx.fillStyle = tokens.overlay;
    ctx.strokeStyle = tokens.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(.5, .5, w - 1, TAG_H - 1, TAG_H / 2);
    else ctx.rect(.5, .5, w - 1, TAG_H - 1);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = tokens.ink;
    ctx.textBaseline = "middle";
    ctx.fillText(text, 7, TAG_H / 2 + .5);
  }
  const onScreen = env => typeof env?.worldToScreen === "function";
  const dprOf = env => Number.isFinite(env.dpr) && env.dpr > 0 ? env.dpr : (Number.isFinite(G.devicePixelRatio) && G.devicePixelRatio > 0 ? G.devicePixelRatio : 1);
  function drawTag(ctx, worldX, worldY, text, px, env, tokens) {
    if (!text || !Number.isFinite(worldX) || !Number.isFinite(worldY) || !Number.isFinite(px) || px <= 0) return;
    ctx.save();
    try {
      if (onScreen(env) && typeof ctx.setTransform === "function") {
        const sp = env.worldToScreen([worldX, worldY]);
        if (!finitePt(sp)) return;
        ctx.setTransform(dprOf(env), 0, 0, dprOf(env), 0, 0);
        ctx.translate(Math.round(sp[0]), Math.round(sp[1]) - TAG_H - 4);
      } else {
        ctx.translate(worldX, worldY - (TAG_H + 4) * px);
        ctx.scale(px, px);
      }
      ctx.font = tagFont(tokens);
      tagFace(ctx, text, Math.ceil(ctx.measureText(text).width) + 14, tokens);
    } finally {
      ctx.restore();
    }
  }

  // ------------------------------------------------------------------ what is on the drawing
  // Read once for each document and kept until an edit: what a tag should not cover, the writing that a mark goes round and
  // the copper of each net. A drag moves things without an edit, so what it holds is left out of that and read for each paint.
  // The revision is key enough: it counts every edit, Undo and outside change, and a refused edit or a cancelled drag puts the same objects back as they were.
  const WORDS = 8; // what covering writing costs a tag, where a part costs 1 and a pad 2
  const HELD_MAX = 2000; // a larger selection is left out only: reading it would slow the drag (2000 take about 6 ms a paint, 10,000 take 48)
  let kept = new WeakMap(), hand = null, frame = null;
  // What a drag has moved so far (dragHint in editor.js).
  const heldBy = d => [d.item, ...(d.resize?.affected || d.segment?.followers?.map(f => f.wire) || d.translation?.affected || []), ...(d.mirrorItems || [])].filter(Boolean);
  function drawingOf(doc, defs) {
    if (frame) return frame;
    const revision = host?.revision?.(), drag = host?.doc?.() === doc && host.drag?.(), rest = kept.get(doc);
    let d = rest?.revision === revision ? rest : null;
    if (!drag?.before) {
      if (!d) kept.set(doc, d = {revision, reads: [readItems(doc, defs, doc.items || [])], spots: new Map()});
      return frame = d;
    }
    const held = heldBy(drag), same = hand?.drag === drag;
    if (!same || hand.revision !== revision || held.some(item => !hand.items.has(item))) {
      const items = new Set([...(same ? hand.items : []), ...held]), ids = new Set([...items].map(item => item.id)), all = d?.reads[0] || readItems(doc, defs, doc.items || []), free = o => !ids.has(o.id);
      hand = {drag, revision, items, spots: new Map(d?.spots), rest: {boxes: all.boxes.filter(free), texts: all.texts.filter(free), names: all.names.filter(free), lines: all.lines.filter(free), copper: all.copper, free, shapes: new Map()}};
    }
    return frame = {reads: hand.items.size > HELD_MAX ? [hand.rest] : [hand.rest, readItems(doc, defs, hand.items)], spots: hand.spots};
  }
  function readItems(doc, defs, items) {
    const r = {boxes: [], texts: [], names: [], lines: [], copper: new Map(), free: null, shapes: new Map()}, pcb = doc.kind === "pcb";
    const T = G.WafflePCBText, SCH = G.WaffleSchAppearance, shown = item => T?.hasDynamicText(item) ? T.projectItem(item, host?.project?.(), null, doc) : item;
    const text = (id, item, box) => { if (box) { r.boxes.push({id, box, weight: WORDS}); r.texts.push({id, item, box}); } };
    const copper = (id, net, item, part) => { const key = String(net || "").toLowerCase(); if (!r.copper.has(key)) r.copper.set(key, []); r.copper.get(key).push({id, item, part}); };
    const name = (id, p, part, at) => {
      const L = G.WaffleResolvedLand, g = L?.geometry(p), hole = p.drill > 0, words = part ? String(p.number ?? "") : "", net = String(L?.padNet(p, part) || "");
      if (g && !g.holeOnly && (words || net && (!hole || !part))) r.names.push({id, at, w: g.w, h: g.h, min: g.min, turn: L.place(g, part).angle, text: words || net, pair: !!words && !!net && !hole});
    };
    for (const item of items) {
      const {id} = item;
      if (Array.isArray(item.points)) {
        const pts = isRun(item) ? item.points.filter(finitePt) : [];
        pts.slice(1).forEach((q, i) => r.lines.push({id, a: pts[i], b: q, width: Number(item.width) || 0}));
        if (isRun(item) || pcb && isPour(item)) copper(id, netOf(item), item);
        continue;
      }
      const look = pcb ? item : SCH?.displayItem(doc, item) || item;
      if (item.kind === "label" || item.kind === "netlabel") { const label = pcb ? shown(item) : look; text(id, label, (pcb ? T?.hitBox(label) : SCH.labelBox(label, doc)) || itemBox(doc, defs, item)); continue; }
      const box = itemBox(doc, defs, item), part = item.kind === "part", def = part ? defs?.get?.(item.def) : null;
      if (box) r.boxes.push({id, box, weight: part ? 1 : 2});
      if (def && !pcb) for (const f of G.WaffleSchFields.list(look, def, G.WaffleCanvas.referencePositions(look, def, doc.kind), doc)) text(id, f, G.Waffle.bounds(G.WaffleSchFields.quad(f)));
      if (!pcb) continue;
      if (item.kind === "via" || item.kind === "pad") { name(id, item, null, [item.x, item.y]); copper(id, netOf(item), item); }
      if (!part) continue;
      for (const {text: t} of G.WafflePCBAppearance.partText(doc, item, def)) if (t?.text) text(id, shown(t), T?.hitBox(shown(t)));
      for (const pad of G.Waffle?.pins(item, def, "pcb") || []) { name(id, pad, item, pad.at); copper(id, G.WaffleResolvedLand.padNet(pad, item), pad, item); }
    }
    return r;
  }

  // ------------------------------------------------------------------ marks along copper
  const isRun = item => (item?.kind === "track" || item?.kind === "wire") && Array.isArray(item.points);
  const isPour = item => item?.kind === "polygon" && !item.cutout && !item.shelved;
  const netOf = item => String(item.net || G.Waffle?.netTagName?.(item) || "").toLowerCase();
  /** What a mark follows, as one path for each width of its tracks or wires, one for its vias and pads and one for the
   *  outlines of its pours: `list` holds {item, before} (before: the same track with its old width) and {item, part} (a pad).
   *  sides: its straight pieces, for a tag to stand on; those of a pour only where there are no tracks. */
  function shapeOf(list) {
    const runs = new Map(), sides = [], edges = [];
    let land = null, pour = null;
    for (const {item, before, part} of list) {
      if (isRun(item)) {
        const pts = item.points.filter(finitePt), width = Number(item.width) || 0, old = before ? Number(before.width) || 0 : null, key = width + "/" + old;
        if (pts.length < 2) continue;
        if (!runs.has(key)) runs.set(key, {width, old, path: new G.Path2D()});
        const {path} = runs.get(key);
        pts.forEach((q, i) => { if (i) { path.lineTo(q[0], q[1]); sides.push([pts[i - 1], q, Math.max(width, old || 0) / 2]); } else path.moveTo(q[0], q[1]); });
        continue;
      }
      if (isPour(item)) {
        const pts = item.points.filter(finitePt);
        if (pts.length < 3) continue;
        pour ??= new G.Path2D();
        pts.forEach((q, i) => { if (i) pour.lineTo(q[0], q[1]); else pour.moveTo(q[0], q[1]); edges.push([pts.at(i - 1), q, 0]); });
        pour.closePath();
        continue;
      }
      const L = G.WaffleResolvedLand, g = L.geometry(item);
      if (!g || g.holeOnly) continue;
      const {at, angle, mirror} = L.place(g, part), frame = {x: at[0], y: at[1], angle, mirror}, ring = G.WaffleLandContours.outline(g).map(q => G.Waffle.world(q, frame));
      // One way round for all, so that a via in a pad does not cut it.
      if (ring.reduce((sum, q, i) => sum + q[0] * ring.at(i - 1)[1] - q[1] * ring.at(i - 1)[0], 0) < 0) ring.reverse();
      land ??= new G.Path2D();
      ring.forEach((q, i) => i ? land.lineTo(q[0], q[1]) : land.moveTo(q[0], q[1]));
      land.closePath();
    }
    return {runs: [...runs.values()], lands: land ? [land] : [], pours: pour ? [pour] : [], sides: sides.length ? sides : edges};
  }
  /** The tracks, vias, pads and pours of a net, or its wires. */
  function netShape(doc, defs, net) {
    const key = net.trim().toLowerCase(), shapes = drawingOf(doc, defs).reads.map(r => {
      if (!r.shapes.has(key)) { const list = r.copper.get(key) || []; r.shapes.set(key, shapeOf(r.free ? list.filter(r.free) : list)); }
      return r.shapes.get(key);
    });
    return {runs: shapes.flatMap(s => s.runs), lands: shapes.flatMap(s => s.lands), pours: shapes.flatMap(s => s.pours), sides: shapes.flatMap(s => s.sides)};
  }
  const isEmpty = shape => !shape.runs.length && !shape.lands.length && !shape.pours.length;
  const canRing = ctx => !!ctx.canvas?.width && typeof ctx.getTransform === "function";
  // Layers of their own over the view, where a drawing can be cut out and tinted without touching what is under it.
  const layers = [];
  /** An empty layer of the size of the view, with its transform. */
  function layerFor(ctx, n = 0) {
    const {width, height, ownerDocument} = ctx.canvas, canvas = layers[n] ||= ownerDocument.createElement("canvas"), g = canvas.getContext("2d");
    if (canvas.width === width && canvas.height === height && g.reset) g.reset();
    else { canvas.width = width; canvas.height = height; }
    g.setTransform(ctx.getTransform());
    g.lineCap = g.lineJoin = "round";
    return g;
  }
  /** Lays it over the view. edge: {color, by} a line round all that is drawn on it, by so many pixels: its outline in that colour, on the second layer, a step out to every side. */
  function lay(ctx, {canvas}, {alpha = 1, edge = null, mode = "source-over"} = {}) {
    let rim = null;
    if (edge) {
      rim = layerFor(ctx, 1);
      lay(rim, {canvas});
      rim.setTransform(1, 0, 0, 1, 0, 0); rim.globalCompositeOperation = "source-in"; rim.fillStyle = edge.color; rim.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.save();
    try {
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = alpha; ctx.globalCompositeOperation = mode;
      for (let k = 0; rim && k < 8; k++) ctx.drawImage(rim.canvas, edge.by * Math.cos(k * Math.PI / 4), edge.by * Math.sin(k * Math.PI / 4));
      ctx.drawImage(canvas, 0, 0);
    } finally { ctx.restore(); }
  }
  // A line round copper, which itself stays as it is, with a tint only on what a track gains or loses in width. The whole
  // shape is one pass on a layer of its own, since a canvas cuts a stroke out only there: the cost does not grow with the
  // number of tracks. The writing on the drawing is cut out too, so the line runs behind it.
  function ring(ctx, shape, doc, defs, env, px, color, {alpha = 1, line = 1.5, over = []} = {}) {
    if (isEmpty(shape)) return;
    const g = layerFor(ctx);
    g.strokeStyle = g.fillStyle = color;
    const wide = r => Math.max(r.width, r.old ?? 0, px);
    const runs = (mode, a, width, list = shape.runs) => { g.globalCompositeOperation = mode; g.globalAlpha = a; for (const r of list) { g.lineWidth = width(r); g.stroke(r.path); } };
    runs("source-over", 1, r => wide(r) + 2 * line * px);
    g.lineWidth = 2 * line * px;
    for (const land of shape.lands) g.stroke(land);
    g.lineWidth = line * px;
    for (const pour of shape.pours) g.stroke(pour);
    runs("destination-out", 1, wide);
    for (const land of shape.lands) g.fill(land);
    const changed = shape.runs.filter(r => r.old != null);
    runs("source-over", .45, wide, changed);
    runs("destination-out", 1, r => Math.max(Math.min(r.width, r.old), px), changed);
    for (const land of over) g.fill(land);
    if (doc.kind === "pcb") for (const read of drawingOf(doc, defs).reads) cutWriting(g, read, env, px);
    lay(ctx, g, {alpha});
  }
  // Pad numbers and net names stand in a box of their size (canvas.js, padText); text is cut out by its own letters.
  function cutWriting(g, {names, texts}, env, px) {
    const scale = 1 / px, view = env?.worldViewport?.(), hidden = env?.options?.hidden, seen = (x0, y0, x1, y1) => !view || x1 > view[0] && x0 < view[2] && y1 > view[1] && y0 < view[3];
    g.globalCompositeOperation = "destination-out"; g.globalAlpha = 1;
    g.beginPath();
    for (const n of names) {
      if (n.min * scale <= 15 || !seen(n.at[0] - n.w, n.at[1] - n.w, n.at[0] + n.w, n.at[1] + n.w)) continue;
      const turned = Math.abs(Math.round(n.turn / 90)) % 2 === 1, w = turned ? n.h : n.w, h = turned ? n.w : n.h;
      const size = Math.min(h * .45, w * .85 / (.62 * n.text.length + .3)), half = n.pair ? w * .43 : (.31 * n.text.length + .1) * size, up = n.pair ? h * .34 : size * .5;
      g.rect(n.at[0] - half, n.at[1] - up, 2 * half, 2 * up);
    }
    g.fill();
    // The board's lettering loads with its first text.
    for (const {item, box} of texts) if ((item.size || 1) * scale >= 6 && seen(...box) && !hidden?.has(item.layer)) G.WafflePCBText?.draw(g, item, scale, "#000", {lod: 0});
  }

  // What a suggestion adds or moves, drawn by the canvas as it will stand there, in the colour of the suggestion. A layer that is
  // hidden, dimmed or behind another shows it too: it is what the user looks at.
  const PLAIN = {selected: null, selectedIds: null, highlight: null, netColors: null, hidden: null, visibleLayers: null, layerMode: null, hide: null, ghost: null, partBoxesOnly: false};
  function draft(ctx, items, doc, defs, env, tint) {
    const g = layerFor(ctx);
    G.WaffleCanvas.drawLoose(g, items, doc, defs, env.scale, {...env.options, ...PLAIN});
    tint((mode, alpha, fill) => { g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = mode; g.globalAlpha = alpha; g.fillStyle = fill; g.fillRect(0, 0, g.canvas.width, g.canvas.height); }, g);
    return g;
  }
  function paintSuggested(ctx, items, doc, defs, env, tokens, color, alpha) {
    if (!items.length) return;
    const board = doc.kind === "pcb", g = draft(ctx, items, doc, defs, env, (whole, g) => {
      // Copper keeps the colour of its layer. On paper all ink takes the colour of the suggestion, and what is light stays so.
      if (board) { whole("source-atop", .3, color); return; }
      const art = layerFor(ctx, 1);
      lay(art, g);
      whole("saturation", 1, "#808080"); whole("screen", 1, color);
      lay(g, art, {mode: "destination-in"});
    });
    lay(ctx, g, {alpha, edge: alpha === 1 && {color: board ? color : "color-mix(in srgb, " + color + " 24%, " + tokens.paper + ")", by: (board ? 1.5 : 3) * dprOf(env)}});
  }
  // What it takes away. Copper is struck through. On paper the ink goes, and what nothing takes the place of stays as a faint trace.
  function paintGone(ctx, items, made, doc, defs, env, px, tokens, alpha) {
    if (doc.kind === "pcb") { for (const item of items) drawShape(ctx, item, doc, defs, px, tokens.error, {dashed: true, alpha, lineW: tokens.hc ? 2.5 : 1.5}); return; }
    if (!items.length) return;
    lay(ctx, draft(ctx, items, doc, defs, env, whole => whole("source-atop", 1, tokens.paper)), {edge: {color: tokens.paper, by: 1.5 * dprOf(env)}});
    const taken = new Set(made.map(i => i.x + "," + i.y)), left = items.filter(i => i.points || !taken.has(i.x + "," + i.y));
    if (left.length) lay(ctx, draft(ctx, left, doc, defs, env, whole => whole("source-atop", 1, tokens.error)), {alpha: alpha * .4});
  }

  // Marks objects that stay in their place: copper is followed, a part has a line on its box.
  function markItems(ctx, list, doc, defs, env, px, tokens, {alpha = 1} = {}) {
    const line = tokens.hc ? 2.5 : 1.5, along = canRing(ctx) ? list.filter(({item}) => isRun(item) || item.kind === "via") : [];
    // A track ends in the middle of its pad, and the line round it at the edge of the pad.
    const nets = doc.kind === "pcb" ? [...new Set(along.map(({item}) => netOf(item)))].filter(Boolean) : [];
    if (along.length) ring(ctx, shapeOf(along), doc, defs, env, px, tokens.mark, {alpha, line, over: nets.flatMap(net => netShape(doc, defs, net).lands)});
    for (const {item} of list) {
      if (along.some(a => a.item === item)) continue;
      if (item.points || item.kind === "via") { drawShape(ctx, item, doc, defs, px, tokens.mark, {alpha, fillAlpha: .12, lineW: line}); continue; }
      const box = itemBox(doc, defs, item);
      if (!box) continue;
      ctx.save();
      try {
        ctx.strokeStyle = tokens.mark; ctx.globalAlpha = alpha; ctx.lineWidth = line * px;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(box[0], box[1], box[2] - box[0], box[3] - box[1], 2 * px); else ctx.rect(box[0], box[1], box[2] - box[0], box[3] - box[1]);
        ctx.stroke();
      } finally { ctx.restore(); }
    }
  }

  // ------------------------------------------------------------------ tags beside what they speak of
  // Where a stem can leave an object: [point, the way out], in world units. The middle of a side of its box, on its top and
  // bottom also near the ends (the name and value of a lying part stand over the middle), or the middle and the quarters of a track.
  const boxSpots = b => { const x = (b[0] + b[2]) / 2, y = (b[1] + b[3]) / 2, q = (b[2] - b[0]) * .4; return [[[b[2], y], [1, 0]], [[b[0], y], [-1, 0]], ...[0, -q, q].flatMap(d => [[[x + d, b[3]], [0, 1]], [[x + d, b[1]], [0, -1]]])]; };
  const sideSpots = ([a, b, half]) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1, n = [-dy / len, dx / len];
    return [.5, .25, .75].flatMap(t => [1, -1].map(k => [[a[0] + dx * t + k * n[0] * half, a[1] + dy * t + k * n[1] * half], [k * n[0], k * n[1]]]));
  };
  // The part of the line a-b inside a box, as shares of its length, or nothing.
  function within(x0, y0, x1, y1, [l, t, r, b]) {
    let from = 0, to = 1;
    const dx = x1 - x0, dy = y1 - y0;
    for (const [d, lo, hi] of [[dx, l - x0, r - x0], [dy, t - y0, b - y0]]) {
      if (Math.abs(d) < 1e-9) { if (lo > 0 || hi < 0) return null; continue; }
      from = Math.max(from, Math.min(lo / d, hi / d)); to = Math.min(to, Math.max(lo / d, hi / d));
    }
    return to > from ? [from, to] : null;
  }
  function inside(x0, y0, x1, y1, box) { const part = within(x0, y0, x1, y1, box); return part ? (part[1] - part[0]) * Math.hypot(x1 - x0, y1 - y0) : 0; }
  /** The longest pieces that are in view, each as far as it is. */
  function longest(sides, env) {
    const view = env?.worldViewport?.(), out = [];
    for (const side of sides) {
      const [a, b, half] = side, part = view ? within(a[0], a[1], b[0], b[1], view) : [0, 1];
      if (!part) continue;
      const size = (part[1] - part[0]) * Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (out.length === 6 && size <= out[5].size) continue;
      const at = t => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], n = out.findIndex(o => o.size < size);
      out.splice(n < 0 ? out.length : n, 0, {size, side: part[0] === 0 && part[1] === 1 ? side : [at(part[0]), at(part[1]), half]});
      if (out.length > 6) out.pop();
    }
    return out.map(o => o.side);
  }
  // Where a stem from s ends in the box of its tag.
  const stemEnd = (s, [x, y, r, b]) => [Math.min(r - 8, Math.max(x + 8, s[0])), Math.min(b - 8, Math.max(y + 8, s[1]))];
  const overlap = ([l, t, r, b], [x0, y0, x1, y1], by) => Math.max(0, Math.min(r + by, x1) - Math.max(l - by, x0)) * Math.max(0, Math.min(b + by, y1) - Math.max(t - by, y0));
  /** Draws a tag on a short stem from one of the spots, where the two cover the least. Where every place near the object is
   *  taken, one of many has none: the line round the object and the panel still tell it. sure: it is what the user looks at, and
   *  has the best place there is. `of` names the object: its tag keeps to its place beside it while it is dragged. */
  function placeTag(ctx, of, spots, text, px, env, tokens, doc, defs, tags, sure = false) {
    if (!text || !spots.length) return;
    if (!onScreen(env) || typeof ctx.setTransform !== "function") { drawTag(ctx, spots[0][0][0], spots[0][0][1], text, px, env, tokens); return; }
    ctx.save();
    try {
      ctx.setTransform(dprOf(env), 0, 0, dprOf(env), 0, 0);
      ctx.font = tagFont(tokens);
      const d = drawingOf(doc, defs), w = Math.ceil(ctx.measureText(text).width) + 14, wide = (ctx.canvas?.width || Infinity) / dprOf(env), high = (ctx.canvas?.height || Infinity) / dprOf(env);
      // The box of a tag at the end of a stem, or nothing where it leaves the view.
      const at = ([p, way], stem, slide) => {
        const s = env.worldToScreen(p), e = env.worldToScreen([p[0] + way[0], p[1] + way[1]]);
        if (!finitePt(s) || !finitePt(e)) return null;
        const len = Math.hypot(e[0] - s[0], e[1] - s[1]) || 1, n = [(e[0] - s[0]) / len, (e[1] - s[1]) / len], put = (v, size) => v > .4 ? 0 : v < -.4 ? -size : -size * slide;
        const x = Math.round(s[0] + n[0] * stem + put(n[0], w)), y = Math.round(s[1] + n[1] * stem + put(n[1], TAG_H));
        return x < 4 || y < 4 || x + w > wide - 4 || y + TAG_H > high - 4 ? null : {s, box: [x, y, x + w, y + TAG_H]};
      };
      const key = [of, text, px, spots.length].join("|"), last = d.spots.get(key);
      const still = last && spots.find(spot => String(spot[0]) === last.point); // it is not in the hand
      let place = still ? at(still, last.spot[1], last.spot[2]) : null;
      if (place && tags.some(o => inside(place.box[0], place.box[1] + TAG_H / 2, place.box[2], place.box[1] + TAG_H / 2, o))) place = null;
      if (!place) {
        const tries = spots.flatMap((spot, n) => [10, 22, 34].flatMap(stem => [.5, .15, .85].map(slide => ({spot: [n, stem, slide], ...at(spot, stem, slide)})))).filter(t => t.box);
        for (const t of tries) { const e = stemEnd(t.s, t.box); t.stem = [Math.min(t.s[0], e[0]), Math.min(t.s[1], e[1]), Math.max(t.s[0], e[0]), Math.max(t.s[1], e[1])]; }
        const reach = tries.reduce((all, t) => unionBox(unionBox(all, t.box), t.stem), null) || [0, 0, 0, 0], near = (a, b) => Math.max(a[0], b[0]) > reach[0] && Math.min(a[0], b[0]) < reach[2] && Math.max(a[1], b[1]) > reach[1] && Math.min(a[1], b[1]) < reach[3];
        const boxes = tags.map(box => ({box, weight: WORDS})), lines = [];
        for (const read of d.reads) {
          for (const {box, weight} of read.boxes) { const a = env.worldToScreen([box[0], box[1]]), c = env.worldToScreen([box[2], box[3]]); if (near(a, c)) boxes.push({box: [Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[0], c[0]), Math.max(a[1], c[1])], weight}); }
          for (const l of read.lines) { const a = env.worldToScreen(l.a), c = env.worldToScreen(l.b); if (near(a, c)) lines.push([a[0], a[1], c[0], c[1], Math.max(l.width / px, 2)]); }
        }
        let least = sure ? Infinity : .5 * w * TAG_H;
        for (const t of tries) {
          const [l, top, r, b] = t.box, [n, stem, slide] = t.spot, ease = n + stem + (slide === .5 ? 0 : 4);
          // A short straight stem is best. In a drag the tag changes its place only for a much better one.
          let cost = !last ? ease : String(t.spot) === String(last.spot) ? 0 : 200 + ease;
          // Words are not struck through by a stem either, however thin it is.
          for (const o of boxes) cost += o.weight * (overlap(t.box, o.box, 3) + (o.weight === WORDS ? 6 * overlap(t.stem, o.box, 1) : 0));
          for (const o of lines) if (cost < least) cost += inside(o[0], o[1], o[2], o[3], [l - 3, top - 3, r + 3, b + 3]) * o[4];
          if (cost < least) { least = cost; place = t; }
        }
        if (!place) return;
        d.spots.set(key, {spot: place.spot, point: String(spots[place.spot[0]][0])});
      }
      const {s, box: [x, y]} = place, e = stemEnd(s, place.box);
      tags.push(place.box);
      ctx.strokeStyle = tokens.mark; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(e[0], e[1]); ctx.stroke();
      ctx.translate(x, y);
      tagFace(ctx, text, w, tokens);
    } finally {
      ctx.restore();
    }
  }
  const spotsOf = (sides, boxes) => sides.length ? sides.flatMap(sideSpots) : boxes.slice(0, 6).filter(b => b?.every?.(Number.isFinite)).flatMap(boxSpots);

  // ------------------------------------------------------------------ one object, in every document that shows it
  // A mark names an object of the design: {docId, itemIds, net, bounds}. A sheet and a board show each other's parts and nets,
  // as cross-probing finds them. The nets of a sheet are those of the compiled project, which the design worker makes. Until
  // that is here a net goes by its name.
  const markOf = spec => ({docId: spec.docId ?? host?.doc?.()?.id ?? null, itemIds: Array.isArray(spec.itemIds) ? spec.itemIds.slice() : [], net: spec.net ?? null,
    bounds: Array.isArray(spec.bounds) ? spec.bounds.slice(0, 4) : null, follow: false, hierarchy: null, asked: null, seen: new Map()});
  function readNets(mark, revision) {
    if (mark.asked === revision || typeof G.document === "undefined") return;
    mark.asked = revision;
    const L = G.WaffleLiveSchematic, h = host, ready = L?.peek(h)?.hierarchy;
    if (ready) { mark.hierarchy = ready; return; } // else the nets as they were, until the new ones are here
    (L ? Promise.resolve(L) : G.WaffleLazy.need("WaffleLiveSchematic")).then(api => api.request(h)).then(({hierarchy}) => {
      if (h !== host || mark.asked !== revision || mark !== halo && mark !== pointed) return;
      mark.hierarchy = hierarchy;
      if (mark.follow) bring(mark);
      repaint();
    }, () => { /* silent: optional-cache, the net goes by its name */ });
  }
  /** What the document shows of a mark: {itemIds, nets, bounds}, or null. */
  function inDoc(mark, doc) {
    if (!mark || !doc) return null;
    const own = !mark.docId || mark.docId === doc.id, sheet = doc.kind === "schematic";
    if (own && !(mark.net && sheet)) return {itemIds: mark.net ? [] : mark.itemIds, nets: mark.net ? [mark.net] : [], bounds: mark.bounds};
    const X = G.WaffleCrossProbe, project = host?.project?.(), from = own ? doc : project?.documents.find(d => d.id === mark.docId);
    if (!X || !from || !sheet && doc.kind !== "pcb") return null;
    const revision = host.revision?.();
    if (mark.net) readNets(mark, revision);
    const known = mark.seen.get(doc.id), {hierarchy} = mark, defs = host.defs();
    if (known?.revision === revision && known.hierarchy === hierarchy) return known.shown;
    let itemIds = [], nets = [];
    if (mark.net) {
      nets = X.netCandidates(project, defs, from, mark.net, undefined, hierarchy);
      if (sheet) { itemIds = [...new Set([...X.netObjectsBatch(doc, defs, nets, {project, compiled: true, hierarchy, idsOnly: true}).values()].flatMap(row => row.ids))]; nets = []; }
    } else if (from.kind !== doc.kind) itemIds = X.mirror(project, defs, from.id, partsOf(from, mark.itemIds), doc.id, null);
    const shown = itemIds.length || nets.length ? {itemIds, nets, bounds: null} : null;
    mark.seen.set(doc.id, {revision, hierarchy, shown});
    return shown;
  }
  const partsOf = (doc, ids) => { const want = new Set(ids); return doc.items.filter(i => i.kind === "part" && want.has(i.id)).map(i => i.id); };
  const boxOf = (shown, doc) => {
    const defs = host.defs?.(), {itemIds, bounds} = shown;
    return shown.nets.length ? shown.nets.reduce((box, net) => unionBox(box, resolveTargetBounds(doc, defs, {net})), null) : resolveTargetBounds(doc, defs, {itemIds, bounds});
  };
  /** The parts of a board that its 3D view marks: what is looked at, and what a suggestion changes and leaves in its place. */
  function marked(doc) {
    const looked = [halo, pointed].flatMap(mark => inDoc(mark, doc)?.itemIds ?? []);
    return partsOf(doc, [...looked, ...changesOf(doc)?.pairs.filter(p => p.same).map(p => p.after.item.id) || []]);
  }
  /** What the preview makes of a board, for its 3D view (view3d-draft.js), or null. The same object until it or the design changes. */
  const drafted = doc => changesOf(doc)?.drafted || null;
  // One for each board, since the 3D views of two of them ask in turn.
  const read = new Map();
  function changesOf(doc) {
    const {preview: shown} = state(), proposal = shown?.proposal;
    if (!proposal || !previewTargetsDoc(doc)) return null;
    const key = [host.revision?.(), ...shown.enabledOpIds || ["all"]].join(), known = read.get(doc.id);
    if (known?.key === key && known.proposal === proposal) return known;
    const defs = defsWith(host.defs?.() || new Map(), proposal), pairs = pairGhosts(projectProposalGhosts(host.project(), doc, defs, proposal, shown.enabledOpIds).ghosts);
    const stands = pairs.filter(p => p.after && p.same !== "place" && !isPour(p.after.item)).map(p => p.after.item), isPart = p => (p.after || p.before).item.kind === "part";
    const moved = pairs.filter(p => isPart(p) && p.before && p.after && !p.same).map(p => ({from: p.before.item, to: p.after.item})), gone = pairs.filter(p => isPart(p) && !p.after).map(p => p.before.item.id);
    const changes = {key, proposal, pairs, drafted: stands.length || gone.length ? {items: stands, added: pairs.filter(p => isPart(p) && !p.before).map(p => p.after.item), moved, gone, defs} : null};
    read.set(doc.id, changes);
    return changes;
  }
  // The mark has the name of its object, and none where it stands for a place or for several.
  function nameOf(mark) {
    if (mark.net) return mark.net;
    const doc = mark.itemIds.length === 1 && host?.project?.()?.documents.find(d => d.id === mark.docId);
    const item = doc && doc.items.find(i => i.id === mark.itemIds[0]);
    return item && G.WaffleNavCommon.asShown(host, doc, item).ref || "";
  }

  // ------------------------------------------------------------------ the views go to it
  // As Follow goes (split-follow.js): what is well in view stays where it is, and nothing comes closer than it reads.
  // Of a preview ({proposal, ops}) it is what those operations change. near: the user went to it. Then each thing of a change, and
  // the place of a problem, is to be large enough to see it on.
  function bring(mark, {near = false, go = G.WaffleSplitFollow.glide} = {}) {
    if (host.drag?.()) return;
    const placeIn = doc => {
      const shown = !mark.proposal && inDoc(mark, doc), change = mark.proposal && projectProposalGhosts(host.project(), doc, host.defs?.(), mark.proposal, mark.ops);
      return {box: change ? change.bounds : shown && boxOf(shown, doc), close: !!(change || shown?.bounds), things: change ? change.ghosts.filter(g => g.box && g.role !== "before") : doc.items.filter(i => shown?.itemIds.includes(i.id)).map(item => ({item})), change};
    };
    for (const pane of host.panes().filter(p => !p.covered)) {
      const doc = host.docById(pane.docId), {box, close, things, change} = placeIn(doc);
      if (box) go(pane, box, {kind: doc.kind, near: near && close, ...(change && near && {size: Math.min(...things.map(g => Math.max(g.box[2] - g.box[0], g.box[3] - g.box[1])))})});
    }
    if (go === G.WaffleSplitFollow.glide) for (const view of G.Waffle3D?.viewers.values() || []) {
      const doc = view.doc?.(), {box, things} = doc ? placeIn(doc) : {};
      if (box) view.goToPlace?.(box, sideOf(things.map(g => g.item)));
    }
  }
  // The side of a board that parts are on, else the copper; the top where they are on both.
  const sideOf = items => { const on = items.some(i => i.kind === "part") ? items.filter(i => i.kind === "part") : items; return on.length && on.every(i => i.layer === "Bottom") ? "Bottom" : "Top"; };
  const REST = 300, LEAVE = 200;
  let lookTimer = 0;
  // A name that is passed over moves nothing; one that the user rests on brings its object into view. Once they have left
  // the names, each view goes back to where they had it.
  function look(mark) {
    clearTimeout(lookTimer);
    lookTimer = setTimeout(mark ? () => bring(mark, {near: true, go: G.WaffleSplitFollow.visit}) : G.WaffleSplitFollow.visitBack, mark ? REST : LEAVE);
  }
  /** The views stay where they are now. */
  function stay() { clearTimeout(lookTimer); G.WaffleSplitFollow.stay(); }

  const lineOf = tokens => tokens.hc ? 2.5 : 1.5;
  /** A line round what is marked: along copper and wires, on the box of anything else. */
  function paintShown(ctx, shown, doc, defs, px, env, tokens) {
    for (const net of shown.nets) if (canRing(ctx)) ring(ctx, netShape(doc, defs, net), doc, defs, env, px, tokens.mark, {line: lineOf(tokens)});
    const ids = new Set(shown.itemIds), hits = ids.size ? doc.items.filter(i => ids.has(i.id)) : [], b = shown.bounds;
    if (!hits.length && b) hits.push({kind: "box", x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2, w: b[2] - b[0], h: b[3] - b[1]});
    markItems(ctx, hits.map(item => ({item})), doc, defs, env, px, tokens);
    return hits;
  }
  function paintPointed(ctx, doc, defs, px, env, tokens) {
    const shown = inDoc(pointed, doc);
    if (shown) paintShown(ctx, shown, doc, defs, px, env, tokens);
  }

  function paintHalo(ctx, doc, defs, px, env, tokens) {
    const shown = inDoc(halo, doc);
    if (!shown) return;
    if (halo.net || shown.itemIds.length > 1) {
      const hits = paintShown(ctx, shown, doc, defs, px, env, tokens);
      if (!halo.net) return;
      const sides = shown.nets.length ? netShape(doc, defs, shown.nets[0]).sides : shapeOf(hits.filter(isRun).map(item => ({item}))).sides;
      placeTag(ctx, halo.net, spotsOf(longest(sides, env), hits.map(item => itemBox(doc, defs, item))), nameOf(halo), px, env, tokens, doc, defs, [], true);
      return;
    }
    const box = boxOf(shown, doc);
    if (!box) return;
    const pad = 6 * px;
    const x0 = box[0] - pad, y0 = box[1] - pad, x1 = box[2] + pad, y1 = box[3] + pad;
    const arm = Math.min(12 * px, Math.max(6 * px, Math.min(x1 - x0, y1 - y0) * 0.35));
    ctx.save();
    try {
      ctx.strokeStyle = tokens.mark;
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
    drawTag(ctx, x0, y0, nameOf(halo), px, env, tokens);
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
  /** The box of the pins of a part that get another net, which is where that is told. */
  const pinsBox = ({before, after}, doc, defs) => (G.Waffle?.pins(after.item, defs.get(after.item.def), doc.kind) || []).filter(pin => (before.item.pinNets || {})[pin.number] !== (after.item.pinNets || {})[pin.number])
    .reduce((box, {at: [x, y], w = 0, h = 0}) => { const r = Math.min(w, h) / 2; return unionBox(box, [x - r, y - r, x + r, y + r]); }, null);
  const FEW = 4; // so many changes are each told on the canvas, however full it is
  function paintProposal(ctx, doc, defs, px, env, tokens) {
    if (previewGuard && !previewGuard()) { dropPreview(); return; }
    if (!preview?.proposal) return;
    const project = host?.project?.();
    defs = defsWith(defs, preview.proposal);
    const projected = projectProposalGhosts(project, doc, defs, preview.proposal, preview.enabledOpIds);
    if (!projected.ghosts.length) return;
    const afterColor = preview.tone === "success" ? tokens.success
      : preview.tone === "warning" ? tokens.warning : tokens.mark;
    const lineW = tokens.hc ? 2.5 : 1.5;
    const focused = preview.focused && new Set(preview.focused), inFocus = p => !focused || p.opIndices.some(i => focused.has(i)), tags = new Map(), marks = {1: [], .35: []}, made = {1: [], .35: []}, gone = {1: [], .35: []};
    for (const p of pairGhosts(projected.ghosts)) {
      const isFocused = inFocus(p), alpha = isFocused ? 1 : 0.35;
      if (p.same) {
        const {item, box} = p.after;
        marks[alpha].push({item, before: p.same === "width" ? p.before.item : null});
        if (doc.kind === "pcb" && item.kind === "part") made[alpha].push(item); // it may lie under the copper of the other side
        const said = isFocused && p.opIndices.map(i => preview.tags?.[i]).filter(Boolean).join(", "), key = (item.points && item.net || item.id) + "\0" + said;
        if (said && box) tags.set(key, {said, marks: [...(tags.get(key)?.marks || []), {item, before: p.before.item, box: item.kind === "part" && pinsBox(p, doc, defs) || box}]});
        continue;
      }
      if (p.before) gone[alpha].push(p.before.item);
      if (p.after) made[alpha].push(p.after.item);
    }
    const all = [...made[1], ...made[.35]];
    for (const alpha of [.35, 1]) paintGone(ctx, gone[alpha], all, doc, defs, env, px, tokens, alpha);
    for (const alpha of [.35, 1]) paintSuggested(ctx, made[alpha], doc, defs, env, tokens, afterColor, alpha);
    for (const alpha of [.35, 1]) markItems(ctx, marks[alpha], doc, defs, env, px, tokens, {alpha});
    const placed = [], sure = !!focused || tags.size + projected.vectors.length <= FEW;
    for (const [key, {said, marks: list}] of tags) placeTag(ctx, key, spotsOf(canRing(ctx) ? longest(shapeOf(list.filter(m => isRun(m.item))).sides, env) : [], list.map(m => m.box)), said, px, env, tokens, doc, defs, placed, sure);
    for (const v of projected.vectors) {
      if (!finitePt(v.from) || !finitePt(v.to)) continue;
      const isFocused = inFocus(v);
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
      if (isFocused) placeTag(ctx, "move " + v.opIndices, spotsOf([], [v.box]), v.label, px, env, tokens, doc, defs, placed, sure); // beside the ghost, which it would cover
    }
  }

  function paint(ctx, env, doc) {
    const scale = env?.scale;
    if (!ctx || !doc || !Number.isFinite(scale) || scale <= 0) return;
    const px = 1 / scale;
    const defs = host?.defs?.() || new Map();
    const tokens = readTokens(doc.kind === "schematic");
    frame = null;
    try {
      paintProposal(ctx, doc, defs, px, env, tokens);
      paintHalo(ctx, doc, defs, px, env, tokens);
      paintPointed(ctx, doc, defs, px, env, tokens);
    } finally { frame = null; }
  }

  function hasWork(doc) {
    if (!doc) return false;
    if (haloGuard && !haloGuard()) { halo = null; haloGuard = null; }
    if (previewGuard && !previewGuard()) dropPreview();
    if (inDoc(pointed, doc) || inDoc(halo, doc)) return true;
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
    return G.WaffleProjectSession.capture(host);
  }

  function attach(h) {
    if (!h || host === h) return;
    detach();
    host = h;
    if (h.addRenderer) offRenderer = h.addRenderer(doc => hasWork(doc) ? {over: (ctx, env) => paint(ctx, env, doc)} : null);
    offDoc = h.on?.("document", () => {
      if (preview && !previewTargetsDoc(h.doc?.())) removePreviewBar();
      else if (preview?.bar) mountPreviewBar();
    });
    offDrop = h.on?.("move-end", () => { hand = null; });
    armWhenLeft();
  }

  function detach() {
    offRenderer?.(); offRenderer = null;
    offDoc?.(); offDoc = null;
    offDrop?.(); offDrop = null;
    offLeft?.(); offLeft = null;
    halo = null; haloGuard = null; pointed = null; kept = new WeakMap(); hand = null; stay();
    dropPreview();
    host = null;
  }

  /** Marks an object ({docId, itemIds, net, bounds}) until the next one. followAgent: the views go to it. */
  function setInspectionHalo(spec) {
    if (!spec) { clearInspectionHalo(); return null; }
    halo = markOf(spec);
    halo.follow = spec.followAgent === true;
    haloGuard = captureGuard();
    armWhenLeft();
    if (halo.follow) { stay(); bring(halo, {near: true}); }
    repaint();
    return halo;
  }

  function clearInspectionHalo() {
    if (!halo) return;
    halo = null; haloGuard = null;
    repaint();
  }

  /** The object that is pointed at in the panel ({docId, itemIds, net, bounds}), or null: a ring, for as long as it is.
   *  go: the user went to its name, so the views go to it. */
  function point(spec, go = false) {
    if (!spec && !pointed) return;
    pointed = spec ? markOf(spec) : null;
    look(go ? pointed : null);
    repaint();
  }

  function setProposalPreview(proposal, enabledOpIds, {focused = null, tone = "accent", bar = null, tags = null} = {}) {
    if (!proposal || !Array.isArray(proposal.ops) || !proposal.ops.length) {
      clearProposalPreview();
      return null;
    }
    preview = {
      proposal,
      enabledOpIds: enabledOpIds == null ? null : new Set(enabledOpIds),
      focused,
      tone, tags,
      bar: bar || null
    };
    previewGuard = captureGuard();
    armWhenLeft();
    mountPreviewBar();
    repaint();
    return preview;
  }

  /** What was found of a proposal, {text, tone} or null, in the bar of its preview where that is shown. */
  function tellPreview(proposal, news) {
    if (!preview?.bar || preview.proposal !== proposal || preview.bar.news?.text === news?.text) return;
    preview.bar.news = news;
    mountPreviewBar();
  }

  /** Lets these operations stand out in the preview that is shown (null: all of them alike), or answers false where it is of
   *  another proposal. go: the user went to them, so the views go to what they change. */
  function focusProposal(proposal, focused, go = false) {
    if (preview?.proposal !== proposal) return false;
    preview.focused = focused;
    look(go && focused ? {proposal, ops: focused} : null);
    repaint();
    return true;
  }
  /** Whether a view that is open now has something of a suggestion to draw. One that is about no place is shown everywhere. */
  function shows(proposal) {
    const places = new Set((proposal.ops || []).filter(op => op.target === "item").map(op => op.document)), solid = [...G.Waffle3D?.viewers.values() || []];
    return !places.size || (host?.panes() || []).some(pane => !pane.covered && places.has(pane.docId)) || solid.some(view => places.has(view.doc?.()?.id));
  }

  /** The views go to what the preview changes. near: the user asked for it, so also closer than it needs to be seen at all. */
  function goToProposal(near = false) {
    if (!preview) return;
    stay();
    bring({proposal: preview.proposal, ops: preview.enabledOpIds}, {near});
  }

  function clearProposalPreview() {
    const shown = !!preview;
    dropPreview();
    if (shown) repaint();
  }

  function clearAll() {
    const dirty = !!(halo || preview || pointed);
    halo = null; haloGuard = null; pointed = null; kept = new WeakMap(); hand = null;
    clearTimeout(lookTimer); G.WaffleSplitFollow.visitBack();
    dropPreview();
    if (dirty) repaint();
  }

  function state() {
    if (haloGuard && !haloGuard()) { halo = null; haloGuard = null; }
    if (previewGuard && !previewGuard()) dropPreview();
    return {halo: halo ? {...halo} : null, preview: preview ? {...preview} : null};
  }

  if (typeof G.document !== "undefined") G.WaffleNavCommon.ready(attach);
  /** The documents that the change on the canvas is on. */
  const changed = () => [...new Set(touched().map(op => op.document))];
  function touched() {
    const {proposal, enabledOpIds: on} = state().preview || {};
    return (proposal?.ops || []).filter((op, i) => op.target === "item" && (!on || on.has(i)));
  }

  return Object.freeze({
    attach, detach, changed, setInspectionHalo, clearInspectionHalo, point, stay, marked, drafted,
    setProposalPreview, tellPreview, focusProposal, shows, goToProposal, clearProposalPreview, clearAll, state,
    itemBox, resolveTargetBounds, projectProposalGhosts, paint
  });
})();
