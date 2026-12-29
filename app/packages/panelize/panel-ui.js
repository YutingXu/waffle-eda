"use strict";
// Panelize UI (lazy: panel.js loads it on Tools › Panelize… or when a panel document is shown).
//
//   Dialog     presets (one click to a fab-ready panel), a live SVG preview (click a board to edit
//              its cell), sections for the array, separation, frame and fab profile, the panel
//              check (click a finding to zoom to it) and the outputs. Non-modal: the panel stays
//              visible on the canvas while you edit.
//   Canvas     direct manipulation on the panel document: drag a tab along its edge (double-click
//              resets that edge, Delete removes a picked tab), drag the gap handles to change the
//              X/Y spacing (Shift: both), drag a rail's inner edge to change its width, click a
//              board to pick its cell. Alt turns snapping off. Esc cancels a drag. Values show
//              only while dragging (no hover pop-ups); every drop is one undo step.
//   Inspector  the Properties panel for a panel document: summary, the picked cell (board,
//              rotation, flipped, skip) or tab, and the dialog.
// The panel document stores parameters only (panel.js); everything drawn here is derived from
// WafflePanel.layout, so board edits flow into the panel and its handles.
globalThis.WafflePanelUI = (() => {
  const PN = () => globalThis.WafflePanel;
  const r4 = v => Math.round(v * 1e4) / 1e4 + 0;
  const unit = () => H?.units?.(), len = mm => Waffle.units.format(mm, unit()), size = (w, h) => Waffle.units.value(w, unit()) + " × " + len(h);
  const SVGNS = "http://www.w3.org/2000/svg";
  let H = null;                      // the navigation host (WaffleNavHost)
  const state = {hover: null, drag: null, sel: null, tab: null, draft: null, G: null, layoutKey: null, check: null, settle: null, raf: 0, inspector: null};

  function ensureCss() {
    if (typeof document === "undefined" || !document.head || document.querySelector?.('link[href="packages/panelize/panel.css"]')) return;
    const l = document.createElement("link"); l.rel = "stylesheet"; l.href = "packages/panelize/panel.css"; document.head.append(l);
  }

  // ------------------------------------------------------------------ small DOM helpers
  function el(tag, text, cls, doc = document) {
    const n = (doc || document).createElement(tag);
    if (text != null) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  }
  function button(text, fn, cls, variant, doc = document) {
    const b = el("button", text, cls ? "ui-button " + cls : "ui-button", doc);
    b.type = "button";
    if (variant) b.dataset.variant = variant;
    b.onclick = fn;
    return b;
  }
  function propRow(label, control, doc = document) {
    const isLabelable = /^(INPUT|SELECT|TEXTAREA)$/.test(control?.tagName || "") || control?.classList?.contains("ui-field-measure");
    const r = el(isLabelable ? "label" : "div", null, "ui-prop-row", doc);
    r.append(el("span", label, null, doc), control);
    return r;
  }
  function checkbox(v, label, doc = document) {
    const i = el("input", null, null, doc);
    i.type = "checkbox"; i.checked = !!v;
    if (label) i.setAttribute("aria-label", label);
    return i;
  }
  function sel(values, v, label, doc = document) {
    const s = el("select", null, "ui-field", doc);
    for (const [k, t] of values) {
      const opt = el("option", t, null, doc);
      opt.value = String(k);
      s.append(opt);
    }
    s.value = String(v);
    if (label) s.setAttribute("aria-label", label);
    return s;
  }
  const svg = (tag, attrs = {}, doc = document) => { const n = (doc || document).createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); return n; };
  const css = name => { try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || null; } catch { return null; } };

  // ------------------------------------------------------------------ the live panel document
  const liveDoc = () => { const d = H?.doc?.(); return d?.kind === "panel" ? d : null; };
  const docById = (id, host = H) => host.project().documents.find(x => x.id === id);
  function commit(id, fn, message) {
    let ok = true;
    try {
      // The edit writes the panel's parameters and nothing else.
      H.edit(() => { const t = docById(id); if (!t || t.kind !== "panel") return; const next = PN().normalize(t.panel); fn(next, t); t.panel = PN().normalize(next); },
        undefined, () => { const t = docById(id); return t ? [{doc: t, items: [], fields: ["panel"]}] : []; });
    } catch (e) { ok = false; H.info?.(e.message); }
    if (ok && message) H.info?.(message);
    state.layoutKey = null;
    return ok;
  }
  // Layout of the live (or draft) panel, cached on the panel parameters and the project revision.
  function layoutOf(doc, panel) {
    const project = H.project(), revision = H.revision?.(), key = state.layoutKey;
    const params = !panel && JSON.stringify(doc.panel);
    if (!panel && key?.project === project && key.doc === doc && key.revision === revision && key.params === params) return state.G;
    let G = null;
    try { G = PN().layout(project, panel ? {...doc, panel} : doc); } catch { G = null; }
    if (!panel) {
      state.G = G;
      state.layoutKey = G && revision != null ? {project, doc, revision, params} : null;
    }
    return G;
  }
  // The panel check, kept for the panel parameters, the project revision (board, library and rule
  // edits) and the fab profiles (stored outside the project); the dialog and the inspector share it.
  // A check that could not analyse the boards is not kept: its cause (a module not yet loaded,
  // say) can clear without a revision change.
  function checkOf(project, doc) {
    const rev = H?.revision?.();
    if (rev == null) return PN().check(project, doc);
    const sig = JSON.stringify(doc.panel) + "|" + rev + "|" + doc.id + "|" + (globalThis.WaffleFabProfiles?.storedText?.() ?? "");
    if (state.check?.project === project && state.check.sig === sig) return state.check.result;
    const result = PN().check(project, doc);
    state.check = result.items.some(i => i.code === "analyse") ? null : {project, sig, result};
    return result;
  }

  // ------------------------------------------------------------------ canvas: handles and hit tests
  function handles(G) {
    const out = [], P = G.params;
    const used = new Set(G.instances.map(i => i.col)), usedR = new Set(G.instances.map(i => i.row));
    const midY = G.instances.length ? (Math.min(...G.instances.map(i => i.box[1])) + Math.max(...G.instances.map(i => i.box[3]))) / 2 : G.H / 2;
    const midX = G.instances.length ? (Math.min(...G.instances.map(i => i.box[0])) + Math.max(...G.instances.map(i => i.box[2]))) / 2 : G.W / 2;
    for (let c = 0; c < P.cols - 1; c++) if (used.has(c) && used.has(c + 1)) out.push({kind: "gapx", index: c, at: [G.colX[c] + G.colW[c] + G.spacingX / 2, midY]});
    for (let r = 0; r < P.rows - 1; r++) if (usedR.has(r) && usedR.has(r + 1)) out.push({kind: "gapy", index: r, at: [midX, G.rowY[r] + G.rowH[r] + G.spacingY / 2]});
    for (const rail of G.rails) {
      const [x0, y0, x1, y1] = rail.rect, w = P.rails.width;
      const at = rail.side === "top" ? [(x0 + x1) / 2 + G.W / 6, y0 + w] : rail.side === "bottom" ? [(x0 + x1) / 2 + G.W / 6, y1 - w] : rail.side === "left" ? [x0 + w, (y0 + y1) / 2 + G.H / 6] : [x1 - w, (y0 + y1) / 2 + G.H / 6];
      out.push({kind: "rail", side: rail.side, at});
    }
    return out;
  }
  function hitAt(G, p, tol) {
    for (const h of handles(G)) if (Math.hypot(p[0] - h.at[0], p[1] - h.at[1]) <= tol * 1.4) return h;
    for (const t of G.tabs) { const r = t.rect; if (p[0] >= r[0] - tol && p[0] <= r[2] + tol && p[1] >= r[1] - tol && p[1] <= r[3] + tol) return {kind: "tab", tab: t}; }
    // Empty places first: one of a row or column without boards lies over the boards beside it.
    for (const i of [...G.empty, ...G.instances]) { const b = i.box; if (p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]) return {kind: "cell", inst: i}; }
    return null;
  }
  const cursorFor = h => !h ? "" : h.kind === "gapx" ? "ew-resize" : h.kind === "gapy" ? "ns-resize" : h.kind === "rail" ? (h.side === "top" || h.side === "bottom" ? "ns-resize" : "ew-resize")
    : h.kind === "tab" ? (h.tab.side === "top" || h.tab.side === "bottom" ? "ew-resize" : "ns-resize") : "pointer";
  const reach = () => Math.max(.3, 6 / (H.view().scale() || 1));
  function world(e) {
    const r = H.canvas().getBoundingClientRect();
    return {p: H.view().screenToWorld([e.clientX - r.left, e.clientY - r.top]), tol: reach()};
  }
  const sameHit = (a, b) => (!a && !b) || (a && b && a.kind === b.kind && a.index === b.index && a.side === b.side && a.tab?.key === b.tab?.key && a.tab?.t === b.tab?.t && a.inst?.row === b.inst?.row && a.inst?.col === b.inst?.col);
  const snap = (v, step, e) => e.altKey ? r4(v) : Math.round(v / step) * step;

  const cellAt = (G, key) => [...G.instances, ...G.empty].find(i => i.row + "," + i.col === key);

  function pick(hit) {
    if(hit.kind==="cell"){state.sel=hit.inst.row+","+hit.inst.col;state.tab=null;}
    else if(hit.kind==="tab"){state.tab={key:hit.tab.key,t:hit.tab.t};state.sel=null;}
    refreshInspector(); syncDialog(); H.redraw();
  }
  function at(point,scale,e) {
    const doc=liveDoc(),G=doc&&layoutOf(doc);
    if(!G)return null;
    let hit;
    if(point)hit=hitAt(G,point,Math.max(.3,6/scale));
    else if(state.sel){
      const inst=cellAt(G,state.sel);
      if(inst)hit={kind:"cell",inst};
    }else if(state.tab){
      const tab=G.tabs.find(t=>t.key===state.tab.key&&t.t===state.tab.t);
      if(tab)hit={kind:"tab",tab};
    }
    if(!hit)return null;
    const key=hit.inst?hit.inst.index??hit.inst.row+","+hit.inst.col:(hit.tab?hit.tab.key+"/"+hit.tab.t:hit.side??hit.index);
    const box=hit.inst?.box||hit.tab?.rect||[...hit.at,...hit.at];
    const label={cell:hit.inst?.empty?"Empty cell":"Board cell",tab:"Board tab",gapx:"Column spacing",gapy:"Row spacing",rail:"Panel rail"}[hit.kind];
    // Spacing and rail handles are always-on grips: a finger drags them like a grip of a selection.
    return {item:{id:hit.kind+"/"+key,kind:hit.kind},box,label,grip:hit.kind!=="cell"&&hit.kind!=="tab"&&!e?.ctrlKey&&!e?.metaKey,pick:()=>pick(hit)};
  }

  // The tabs of one edge as fractions along it, by their number `t`, to set by hand: the dragged ones, or the automatic
  // ones where they stand (panel-geometry.js placeTabs).
  function fractions(G, P, key) {
    return P.tabs.manual?.[key]?.slice() || G.tabs.filter(x => x.key === key).sort((a, b) => a.t - b.t).map(x => r4(x.frac));
  }

  function press(p, e) {
    const doc = liveDoc(), G = doc && !e.ctrlKey && !e.metaKey && layoutOf(doc);
    if (!G) return false;
    const hit = hitAt(G, p, reach());
    if (!hit) { if (state.sel || state.tab) { state.sel = null; state.tab = null; refreshInspector(); syncDialog(); H.redraw(); } return false; }
    if (hit.kind === "cell") { pick(hit); return true; }   // a board is picked, not moved
    state.drag = {hit, start: p, doc: doc.id, base: PN().normalize(doc.panel), G0: G, moved: false, shift: e.shiftKey};
    H.setCursor?.("panel-ui-drag", cursorFor(hit), {layer: "gesture"});
    return true;
  }
  function dragTo(p, e) {
    const g = state.drag, doc = docById(g.doc);
    if (!doc) { cancel(); return; }
    const dx = p[0] - g.start[0], dy = p[1] - g.start[1];
    g.moved = true;
    const P = JSON.parse(JSON.stringify(g.base)), h = g.hit, G0 = g.G0;
    if (h.kind === "tab") {
      const t = h.tab, horiz = t.side === "top" || t.side === "bottom", inst = G0.instances.find(i => i.index === t.instance);
      const start = horiz ? inst.box[0] : inst.box[1], along = (horiz ? p[0] : p[1]) - start;
      const tw = P.tabs.width, mm = Math.min(t.len - tw / 2, Math.max(tw / 2, snap(along, .5, e)));
      const list = g.list = fractions(G0, P, t.key);
      list[t.t] = r4(mm / t.len);
      P.tabs.manual = {...(P.tabs.manual || {}), [t.key]: list};
      g.readout = "Tab at " + len(mm) + " along the edge";
    } else if (h.kind === "gapx" || h.kind === "gapy") {
      const x = h.kind === "gapx", k = h.index + .5 + (x ? (G0.rails.some(r => r.side === "left") ? 1 : 0) : (G0.rails.some(r => r.side === "top") ? 1 : 0));
      const base = x ? G0.spacingX : G0.spacingY, v = Math.max(0, snap(base + (x ? dx : dy) / k, .1, e));
      if (g.shift) { P.spacing = r4(v); delete P.spacingY; g.readout = "Spacing " + len(v) + " (X and Y)"; }
      else if (x) { P.spacingY = G0.spacingY; P.spacing = r4(v); g.readout = "Column gap " + len(v); }
      else { P.spacingY = r4(v); g.readout = "Row gap " + len(v); }
    } else if (h.kind === "rail") {
      const d = h.side === "top" ? dy : h.side === "bottom" ? -dy : h.side === "left" ? dx : -dx;
      P.rails.width = r4(Math.max(1, Math.min(50, snap(g.base.rails.width + d, .5, e))));
      g.readout = "Rails " + len(P.rails.width);
    }
    state.draft = PN().normalize(P);
    g.pointer = p;
    schedule();
  }
  function endDrag() {
    const g = state.drag;
    state.drag = null;
    H?.clearCursor?.("panel-ui-drag");
    if (!g) return;
    const doc = docById(g.doc);
    if (!g.moved) {
      state.draft=null;pick(g.hit);return;
    }
    const draft = state.draft;
    state.draft = null;
    if (doc && draft && commit(doc.id, next => { Object.keys(next).forEach(k => delete next[k]); Object.assign(next, draft); }, g.readout ? g.readout + "." : null)
        && g.list && state.tab?.key === g.hit.tab.key) {
      // A tab dragged past another changes their numbers; the picked one stays picked.
      state.tab.t = draft.tabs.manual[state.tab.key].indexOf(g.list[state.tab.t]);
      refreshInspector();
    }
    // The dropped handle settles with a short ring (motion system; nothing at Animations: Off).
    const M = globalThis.WaffleMotion, at = g.pointer;
    if (M?.enabled?.() && at) {
      state.settle = {at, t: 0};
      M.animate({duration: "base", ease: "spring", step: t => { if (state.settle) state.settle.t = t; H.redraw(); }, done: () => { state.settle = null; H.redraw(); }});
    }
    H.redraw();
    syncDialog();
  }
  function clearHover() { if (!state.hover) return; state.hover = null; H.clearCursor?.("panel-ui"); H.redraw(); }
  function cancel() { if (!state.drag) return; state.drag = null; state.draft = null; H.clearCursor?.("panel-ui-drag"); H.redraw(); }
  const held = {name: "panel edit", drag: true, live: () => !!state.drag, get holds() { return state.drag && (() => docById(state.drag.doc)?.panel); }, press, move: dragTo, drop: endDrag, double, at, cancel() { cancel(); return H.info("Panel edit cancelled."); }, // editor.js liveTools
    get commands() { return !liveDoc() ? null : !state.drag && state.tab ? {delete: () => removeTab(liveDoc(), state.tab)} : null; }};
  function onMove(e) {
    if (!H || !liveDoc() || state.drag || e.buttons) return;
    if (H.tool?.() !== "select" || e.target !== H.canvas?.()) { clearHover(); return; }
    const G = layoutOf(liveDoc());
    if (!G) return;
    const {p, tol} = world(e), hit = hitAt(G, p, tol);
    H.setCursor?.("panel-ui", cursorFor(hit));
    if (!sameHit(hit, state.hover)) { state.hover = hit; H.redraw(); }
  }
  function double(p) {
    const doc = liveDoc(), G = doc && layoutOf(doc), hit = G && hitAt(G, p, reach());
    if (hit?.kind !== "tab") return false;
    const key = hit.tab.key;
    if (!PN().normalize(doc.panel).tabs.manual?.[key]) { H.info?.("This edge already uses automatic tabs."); return true; }
    commit(doc.id, next => { delete next.tabs.manual[key]; if (!Object.keys(next.tabs.manual).length) delete next.tabs.manual; }, "Tabs on that edge are automatic again.");
    syncDialog();
    return true;
  }
  function removeTab(doc, tab) {
    const list = fractions(layoutOf(doc), PN().normalize(doc.panel), tab.key);
    // The picked tab may have gone with a change of the panel.
    if (tab.t in list) {
      list.splice(tab.t, 1);
      commit(doc.id, next => { next.tabs.manual = {...(next.tabs.manual || {}), [tab.key]: list}; }, "Tab removed (double-click the edge's tabs, or Reset dragged tabs, to bring them back).");
    }
    state.tab = null; refreshInspector(); syncDialog();
  }
  function schedule() {
    if (state.raf) return;
    const raf = globalThis.requestAnimationFrame || (f => setTimeout(f, 16));
    state.raf = raf(() => { state.raf = 0; H?.redraw(); });
  }

  // ------------------------------------------------------------------ canvas: overlay painting (world coordinates)
  function paint(c, doc, env) {
    const G = layoutOf(doc);
    if (!G) return;
    const s = env.scale || 1, px = v => v / s, accent = css("--accent") || "#f0a32e", ink = css("--ink") || "#e2e2e2", warn = css("--warning") || "#f0c46a";
    c.save();
    c.lineWidth = px(1.25);
    // Places without a board, then the picked cell and tab.
    c.strokeStyle = ink; c.globalAlpha = .45; c.setLineDash([px(3), px(4)]);
    for (const {box: b} of G.empty) c.strokeRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
    c.setLineDash([]); c.globalAlpha = 1;
    if (state.sel) {
      const i = cellAt(G, state.sel);
      if (i) { c.strokeStyle = accent; c.lineWidth = px(2); c.setLineDash([px(6), px(4)]); c.strokeRect(i.box[0], i.box[1], i.box[2] - i.box[0], i.box[3] - i.box[1]); c.setLineDash([]); }
    }
    const tabSel = state.tab && G.tabs.find(t => t.key === state.tab.key && t.t === state.tab.t);
    // Tabs: a grip on every tab; hover and the picked tab in the accent colour; dragged ones marked.
    for (const t of G.tabs) {
      const r = t.rect, on = (state.hover?.kind === "tab" && state.hover.tab.key === t.key && state.hover.tab.t === t.t) || t === tabSel;
      c.globalAlpha = on ? .9 : .45; c.fillStyle = on ? accent : WafflePCBAppearance.system.origin;
      const cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2, horiz = t.side === "top" || t.side === "bottom", gw = px(on ? 12 : 9), gh = px(3);
      c.fillRect(horiz ? cx - gw / 2 : cx - gh / 2, horiz ? cy - gh / 2 : cy - gw / 2, horiz ? gw : gh, horiz ? gh : gw);
      if (t.manual) { c.globalAlpha = .9; c.beginPath(); c.arc(cx, cy, px(2), 0, Math.PI * 2); c.fillStyle = accent; c.fill(); }
    }
    c.globalAlpha = 1;
    // Spacing and rail handles.
    for (const h of handles(G)) {
      const on = state.hover && state.hover.kind === h.kind && state.hover.index === h.index && state.hover.side === h.side;
      c.beginPath(); c.arc(h.at[0], h.at[1], px(on ? 6 : 4.5), 0, Math.PI * 2);
      c.fillStyle = on ? accent : css("--panel") || "#252526"; c.fill(); c.strokeStyle = accent; c.lineWidth = px(1.5); c.stroke();
      const horiz = h.kind === "gapx" || (h.kind === "rail" && (h.side === "left" || h.side === "right")), a = px(9);
      c.beginPath();
      if (horiz) { c.moveTo(h.at[0] - a, h.at[1]); c.lineTo(h.at[0] - a - px(4), h.at[1]); c.moveTo(h.at[0] + a, h.at[1]); c.lineTo(h.at[0] + a + px(4), h.at[1]); }
      else { c.moveTo(h.at[0], h.at[1] - a); c.lineTo(h.at[0], h.at[1] - a - px(4)); c.moveTo(h.at[0], h.at[1] + a); c.lineTo(h.at[0], h.at[1] + a + px(4)); }
      c.stroke();
    }
    // The drag's draft: the new outline, boards and tabs, and the value being set.
    const g = state.drag;
    if (g?.moved && state.draft) {
      const D = layoutOf(doc, state.draft);
      if (D) {
        c.strokeStyle = accent; c.lineWidth = px(1.5);
        for (const loop of [...D.profile.outer, ...D.profile.holes]) { c.beginPath(); loop.forEach((q, k) => k ? c.lineTo(q[0], q[1]) : c.moveTo(q[0], q[1])); c.closePath(); c.stroke(); }
        c.globalAlpha = .35; c.fillStyle = accent;
        for (const t of D.tabs) c.fillRect(t.rect[0], t.rect[1], t.rect[2] - t.rect[0], t.rect[3] - t.rect[1]);
        c.globalAlpha = 1;
      }
      if (g.readout && g.pointer) {
        const fs = px(12), text = g.readout;
        c.font = fs + "px " + (css("--font-ui") || "system-ui, sans-serif");
        const w = c.measureText(text).width, x = g.pointer[0] + px(14), y = g.pointer[1] - px(14);
        c.fillStyle = css("--menu-bg") || "#2d2d30"; c.globalAlpha = .92; c.fillRect(x - px(6), y - fs - px(3), w + px(12), fs + px(10)); c.globalAlpha = 1;
        c.fillStyle = ink; c.fillText(text, x, y + px(2));
      }
    }
    if (state.settle) {
      const t = state.settle.t, at = state.settle.at;
      c.globalAlpha = 1 - t; c.strokeStyle = accent; c.lineWidth = px(2);
      c.beginPath(); c.arc(at[0], at[1], px(6 + 14 * (1 - t)), 0, Math.PI * 2); c.stroke(); c.globalAlpha = 1;
    }
    // V-score lines get a readable dashed overlay.
    if (G.vlines.length) {
      c.strokeStyle = warn; c.globalAlpha = .7; c.lineWidth = px(1); c.setLineDash([px(8), px(4)]);
      for (const l of G.vlines) { c.beginPath(); c.moveTo(l.a[0], l.a[1]); c.lineTo(l.b[0], l.b[1]); c.stroke(); }
      c.setLineDash([]); c.globalAlpha = 1;
    }
    c.restore();
  }

  // ------------------------------------------------------------------ live preview (SVG)
  function preview(G, onPick, doc = document) {
    const pad = Math.max(G.W, G.H) * .03 + 1, s = svg("svg", {viewBox: [-pad, -pad, r4(G.W + 2 * pad), r4(G.H + 2 * pad)].join(" "), class: "panel-preview", role: "img",
      "aria-label": "Panel preview: " + size(G.W, G.H) + ", " + WaffleI18n.plural(G.instances.length, "board")}, doc);
    const path = loops => loops.map(l => "M" + l.map(q => r4(q[0]) + " " + r4(q[1])).join("L") + "Z").join("");
    s.append(svg("path", {d: path([...G.profile.outer, ...G.profile.holes]), class: "pv-profile", "fill-rule": "evenodd"}, doc));
    for (const r of G.rails) s.append(svg("rect", {x: r.rect[0], y: r.rect[1], width: r4(r.rect[2] - r.rect[0]), height: r4(r.rect[3] - r.rect[1]), class: "pv-rail"}, doc));
    if (G.thieving.dots.length) { const g = svg("g", {class: "pv-thief"}, doc); for (const d of G.thieving.dots.slice(0, 1500)) g.append(svg("circle", {cx: d[0], cy: d[1], r: r4(G.thieving.size / 2)}, doc)); s.append(g); }
    if (G.thieving.hatch.length) { const g = svg("g", {class: "pv-thief-hatch", "stroke-width": G.thieving.size}, doc); for (const h of G.thieving.hatch.slice(0, 1500)) g.append(svg("line", {x1: h[0][0], y1: h[0][1], x2: h[1][0], y2: h[1][1]}, doc)); s.append(g); }
    for (const t of G.tabs) s.append(svg("rect", {x: t.rect[0], y: t.rect[1], width: r4(t.rect[2] - t.rect[0]), height: r4(t.rect[3] - t.rect[1]), class: "pv-tab" + (t.manual ? " is-manual" : "")}, doc));
    const fs = Math.max(1.6, Math.min(G.W, G.H) * .05);
    for (const i of [...G.instances, ...G.empty]) {
      const g = svg("g", {class: "pv-board" + (i.empty ? " is-empty" : "") + (i.mirror && !i.empty ? " is-flipped" : "") + (state.sel === i.row + "," + i.col ? " is-selected" : ""), "data-cell": i.row + "," + i.col, tabindex: "0", role: "button",
        "aria-label": (i.empty ? "Empty cell" : "Board " + i.index + ", " + i.board.name) + ", row " + (i.row + 1) + " column " + (i.col + 1) + (i.rotation ? ", " + i.rotation + " degrees" + (i.rotation % 180 ? " clockwise" : "") : "") + (i.mirror ? ", flipped" : "")}, doc);
      const [x0, y0, x1, y1] = i.box;
      g.append(svg("path", {d: path([i.poly || [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]])}, doc));
      if (!i.empty) { const t = svg("text", {x: r4((x0 + x1) / 2), y: r4((y0 + y1) / 2 + fs / 3), "font-size": r4(fs), "text-anchor": "middle"}, doc); t.textContent = String(i.index); g.append(t);
        if (i.mirror) { const fSize = Math.min(fs * .75, Math.max(1.1, (x1 - x0) / 5.5)); const f = svg("text", {x: r4((x0 + x1) / 2), y: r4((y0 + y1) / 2 + fs * .35 + fSize * .95), "font-size": r4(fSize), "text-anchor": "middle"}, doc); f.textContent = "flipped"; g.append(f); } }
      if (onPick) { g.addEventListener("click", () => onPick(i)); g.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick(i); } }); }
      s.append(g);
    }
    const bites = svg("g", {class: "pv-bite"}, doc); for (const b of G.bites.slice(0, 3000)) bites.append(svg("circle", {cx: b.at[0], cy: b.at[1], r: r4(b.d / 2)}, doc)); s.append(bites);
    for (const t of G.tooling) s.append(svg("circle", {cx: t.at[0], cy: t.at[1], r: r4(t.d / 2), class: "pv-tool"}, doc));
    for (const f of G.fiducials) s.append(svg("circle", {cx: f.at[0], cy: f.at[1], r: r4(f.opening / 2), class: "pv-fid"}, doc));
    for (const l of G.vlines) s.append(svg("line", {x1: l.a[0], y1: l.a[1], x2: l.b[0], y2: l.b[1], class: "pv-vcut"}, doc));
    return s;
  }

  // ------------------------------------------------------------------ tool surface
  function open(host, options = {}) {
    H ||= host;
    // The rail is built from the UI kit (lazy): the tool opens once it is there.
    const current = WaffleProjectSession.capture(host, {document:true}), focusMoved = host.watchFocus();
    return WaffleLazy.need("WaffleUIKit").then(() => current() ? openPanel(host, options, focusMoved) : null, e => current() && host.info?.(e.message));
  }
  function openPanel(host, options, focusMoved) {
    ensureCss();
    const project = host.project();
    const from = host.doc();
    let doc = from.kind === "panel" && !options.create ? from : null;
    if (!doc) {
      const board = from.kind === "pcb" ? from : from.kind === "panel" ?
        PN().sourceBoards(project, from, {allowIncomplete:true})[0] : PN().panelBoards(project)[0];
      if (!board) { host.info("Add a board layout first, then panelize it."); return null; }
      if (!options.create) doc = project.documents.find(x => x.kind === "panel" &&
        PN().sourceBoards(project, x, {allowIncomplete:true}).includes(board));
      if (!doc) {
        doc = PN().create(project, {board: board.id});
        const preset = PN().PRESETS.find(x => x.id === PN().startPreset(board, new Map((project.library || []).map(d => [d.id, d]))));
        doc.panel = PN().applyPreset(doc.panel, preset.id, project);
        if (host.edit(() => { project.documents.push(doc); }, undefined, [{doc, items: [], fields: true}]) === false) return null;
        host.info("Panel " + doc.name + " created from the “" + preset.name + "” preset. Its boards stay linked: board edits show here.");
      }
    }
    if (host.doc() !== doc) host.selectDocument(doc.id);
    if (host.doc() !== doc) return null;
    // The tool re-reads its panel by ID and stays open while the boards it panelises are edited in their own tabs.
    const current = WaffleProjectSession.command(host, {live: true}).isCurrent;
    let pid = doc.id;
    let closed = false, offs = [], reuseFn = null, refreshFn = null, winFn = () => globalThis.window;

    return globalThis.WaffleShell.openTool({
      id: "panelize",
      isCurrent: current,
      focusMoved,
      title: "Panelize",
      scope: ["pcb", "panel"],
      defaultHost: "float",
      preferredDockArea: "right",
      defaultSize: {w: 840, h: 620},
      minSize: {w: 340, h: 320},
      rememberPosition: true,
      tearable: true,
      className: "ui-split-dialog panel-dialog",
      labelWidth: 120,
      args: {...options, docId: doc.id},
      build(sctx) {
        if (!current()) return sctx.close();
        const tDoc = () => sctx.doc(), tWin = () => sctx.win();
        winFn = tWin;
        const K = globalThis.WaffleUIKit;
        const pel = (tag, text, cls) => el(tag, text, cls, tDoc());
        // A number field with its unit inside (no unit for a count), named by its row's caption.
        // A length is shown and typed in the project's unit and read with mm(input); its step, limits and value here are mm.
        const u = Waffle.units.normal(unit()), shown = x => Waffle.units.value(x, u), mm = i => Waffle.units.toMm(+i.value, u);
        const pNum = (v, step, min, max, label, counts) => {
          const box = K.field({type: "number", value: counts ? v : shown(v), label, unit: counts ? undefined : u, doc: tDoc()}), i = box.querySelector?.("input") || box;
          i.dataset.numericUnit = counts ? "ea" : u; i.step = !counts && u === "mil" ? "any" : String(step); i.min = String(counts ? min : shown(min)); i.max = String(counts ? max : shown(max));
          return [box, i];
        };
        const pStepper = (v, min, max, label) => { const box = K.stepper({value: v, min, max, step: 1, label}); box.input.dataset.numericUnit = "ea"; return [box, box.input]; };
        const pSwitch = (v, label) => { const row = K.switchRow(label, {checked: !!v, hideLabel: true}); return [row, row.querySelector("input")]; };
        const pSel = (values, v, label) => K.select(values, {value: v, label});
        const row = (caption, control, o) => K.propRow(caption, control, o);
        const section = (title, ...content) => K.section(title, {}, ...content);

        const cur = () => docById(pid) || host.doc(), P = () => PN().normalize(cur().panel);
        const set = (fn, message) => { if (cur().kind !== "panel") return; if (commit(pid, fn, message)) { fill(); refresh(); } };

        const statusBadge = K.badge("");
        sctx.setBadge(statusBadge);
        const status = K.statusLine("");
        const statusText = status.querySelector(".ui-status-text");

        // Preset, with what it is for as the row's help.
        const p0 = P(), boards = PN().panelBoards(project);
        const presetList = PN().PRESETS;
        const presetSel = pSel([["", "Custom"], ...presetList.map(pr => [pr.id, pr.name])], p0.preset || "");
        presetSel.onchange = () => {
          const pr = presetList.find(x => x.id === presetSel.value);
          if (!pr) return;
          set(next => { const q = PN().applyPreset(next, pr.id, host.project()); Object.keys(next).forEach(k => delete next[k]); Object.assign(next, q); }, "Preset applied: " + pr.name + ".");
          pv.classList.remove("is-changing"); void pv.offsetWidth; pv.classList.add("is-changing");
        };
        const presetRow = row("Preset", presetSel, {help: " "}), presetHint = presetRow.querySelector(".ui-prop-help");

        // The stage: the live preview under its head, whose meta is the panel's size and contents.
        const cadDim = pel("span", "", "ui-split-meta");
        const cadHead = pel("div", null, "ui-workspace-stage-hd");
        cadHead.append(pel("span", "Live panel preview"), cadDim);
        const pv = pel("div", null, "ui-cad-well panel-preview-wrap");
        const pvCaption = pel("p", "Click a board to edit its cell; drag tabs, gaps or rails on the canvas.", "panel-hint");
        const cellBox = pel("div", null, "panel-cell");
        const cadPane = pel("div", null, "ui-workspace-stage panel-cad");
        cadPane.append(cadHead, pv, cellBox, pvCaption);
        let sizeText = "";

        // Array: one field per row, units inside.
        const name = K.field({value: cur().name, label: "Panel name", doc: tDoc()});
        name.onchange = () => { host.edit(() => { const t = docById(pid); if (t) t.name = name.value.trim() || "Panel"; }, undefined, () => { const t = docById(pid); return t ? [{doc: t, items: [], fields: ["name"]}] : []; }); };
        const board = pSel(boards.map(b => [b.id, b.name]), p0.board); board.onchange = () => set(p => { p.board = board.value; });
        const [rowsBox, rows] = pStepper(p0.rows, 1, 30, "Rows"), [colsBox, cols] = pStepper(p0.cols, 1, 30, "Columns");
        // A stepper sends change on Enter as well; an unchanged count is not an edit.
        rows.onchange = () => { if (+rows.value !== P().rows) set(p => { p.rows = +rows.value; }); };
        cols.onchange = () => { if (+cols.value !== P().cols) set(p => { p.cols = +cols.value; }); };
        const [sxBox, sx] = pNum(p0.spacing, .1, 0, 50, "Column gap"), [syBox, sy] = pNum(p0.spacingY ?? p0.spacing, .1, 0, 50, "Row gap"), [linkRow, link] = pSwitch(p0.spacingY == null, "Same X and Y gap");
        sx.onchange = () => set(p => { p.spacing = mm(sx); if (link.checked) delete p.spacingY; });
        sy.onchange = () => set(p => { if (link.checked) { p.spacing = mm(sy); delete p.spacingY; } else p.spacingY = mm(sy); });
        link.onchange = () => set(p => { if (link.checked) delete p.spacingY; else p.spacingY = p.spacing; });
        const rot = pSel([[0, "0°"], [90, "90°"], [180, "180°"], [270, "270°"]], p0.rotation); rot.onchange = () => set(p => { p.rotation = +rot.value; });
        const alt = pSel([["none", "None"], ["rows", "Every other row 180°"], ["cols", "Every other column 180°"], ["both", "Checkerboard 180°"]], p0.alternate || "none");
        alt.onchange = () => set(p => { if (alt.value === "none") delete p.alternate; else p.alternate = alt.value; });
        const [fitWBox, fitW] = pNum(100, 1, 10, 600, "Fill width"), [fitHBox, fitH] = pNum(100, 1, 10, 600, "Fill height");
        const fit = K.button("Fill", {run: () => {
          try {
            const f = PN().fitArray(host.project(), cur(), [mm(fitW), mm(fitH)]);
            if (!f.count) { statusText.textContent = "Not even one board fits " + size(mm(fitW), mm(fitH)) + " with these rails and gaps."; return; }
            set(p => { p.rows = f.rows; p.cols = f.cols; p.rotation = f.rotation; }, f.rows + " × " + f.cols + (f.rows * f.cols === 1 ? " board fits (" : " boards fit (") + size(...f.size) + ").");
          } catch (e) { statusText.textContent = e.message; }
        }});
        const arr = section("Array", row("Board", board), row("Rows", rowsBox), row("Columns", colsBox), row("Column gap", sxBox), row("Row gap", syBox),
          row("Same X and Y gap", linkRow), row("Rotation", rot), row("Alternate", alt), row("Fill width", fitWBox), row("Fill height", fitHBox), row("", fit));

        // Separation: mouse-bite tabs or V-score, and the tabs' rows.
        const seg = K.segmented([["mousebite", "Mouse-bite tabs"], ["vscore", "V-score"]], {value: p0.separation, label: "Separation", onChange: v => set(p => {
          p.separation = v; delete p.cuts; if (v === "vscore") { p.spacing = 0; delete p.spacingY; } else if (!(p.spacing > 0)) p.spacing = 2;
        })});
        const [twBox, tw] = pNum(p0.tabs.width, .1, .3, 50, "Tab width"), [tnBox, tn] = pNum(p0.tabs.perEdge, 1, 0, 12, "Tabs per edge", true);
        const [thBox, th] = pNum(p0.tabs.hole, .05, 0, 3, "Hole diameter"), [tpBox, tp] = pNum(p0.tabs.pitch, .05, .1, 10, "Hole pitch"), [toBox, to] = pNum(p0.tabs.offset, .05, -2, 2, "Hole offset");
        tw.onchange = () => set(p => { p.tabs.width = mm(tw); }); tn.onchange = () => set(p => { p.tabs.perEdge = +tn.value; });
        th.onchange = () => set(p => { p.tabs.hole = mm(th); }); tp.onchange = () => set(p => { p.tabs.pitch = mm(tp); }); to.onchange = () => set(p => { p.tabs.offset = mm(to); });
        const [millBox, mill] = pNum(p0.mill?.radius || 0, .1, 0, 5, "Mill radius"); mill.onchange = () => set(p => { if (mm(mill) > 0) p.mill = {radius: mm(mill)}; else delete p.mill; });
        const resetRow = row("", K.button("Reset dragged tabs", {run: () => set(p => { delete p.tabs.manual; }, "Every tab is automatic again.")}));
        const tabRows = pel("div");
        tabRows.append(row("Tab width", twBox), row("Tabs per edge", tnBox), row("Hole diameter", thBox), row("Hole pitch", tpBox), row("Hole offset", toBox), row("Mill radius", millBox), resetRow);
        const sepS = section("Separation", seg, tabRows);

        // Rails and features: each feature a switch on its caption row, its own rows under it while on.
        const railLabels = {top: "Top", bottom: "Bottom", left: "Left", right: "Right"}, railBoxes = {};
        const rails = K.chips(["top", "bottom", "left", "right"].map(side => {
          const c = K.checkbox(railLabels[side], {checked: p0.rails[side], onChange: on => set(p => { p.rails[side] = on; })});
          railBoxes[side] = c.querySelector("input"); railBoxes[side].setAttribute("aria-label", railLabels[side] + " rail");
          return c;
        }), "Rails");
        const [railWBox, railW] = pNum(p0.rails.width, .5, 0, 50, "Rail width");
        railW.onchange = () => set(p => { p.rails.width = mm(railW); });
        const [feRow, fe] = pSwitch(p0.fiducials.enabled, "Fiducials"), [fdBox, fd] = pNum(p0.fiducials.diameter, .1, .2, 5, "Fiducial diameter"), [foBox, fo] = pNum(p0.fiducials.opening, .1, .2, 10, "Fiducial mask opening");
        fe.onchange = () => set(p => { p.fiducials.enabled = fe.checked; }); fd.onchange = () => set(p => { p.fiducials.diameter = mm(fd); }); fo.onchange = () => set(p => { p.fiducials.opening = mm(fo); });
        const fidSub = pel("div"); fidSub.append(row("Copper", fdBox), row("Mask opening", foBox));
        const [geRow, ge] = pSwitch(p0.tooling.enabled, "Tooling holes"), [gdBox, gd] = pNum(p0.tooling.diameter, .1, .5, 6.5, "Tooling hole diameter");
        ge.onchange = () => set(p => { p.tooling.enabled = ge.checked; }); gd.onchange = () => set(p => { p.tooling.diameter = mm(gd); });
        const toolSub = pel("div"); toolSub.append(row("Hole diameter", gdBox));
        const [xeRow, xe] = pSwitch(p0.text.enabled, "Rail text"), xr = K.field({value: p0.text.revision, placeholder: "A", label: "Revision", short: true, doc: tDoc()});
        const dateRow = K.checkbox("Date", {checked: p0.text.date}), xd = dateRow.querySelector("input");
        xd.setAttribute("aria-label", "Date on rail");
        xe.onchange = () => set(p => { p.text.enabled = xe.checked; }); xr.onchange = () => set(p => { p.text.revision = xr.value; }); xd.onchange = () => set(p => { p.text.date = xd.checked; });
        const textSub = pel("div"); textSub.append(row("Revision", xr), row("", dateRow));
        const T0 = p0.thieving || PN().THIEVING, [ceRow, ce] = pSwitch(T0.enabled, "Copper thieving"), cp = pSel([["dots", "Dots"], ["hatch", "Hatch"]], T0.pattern);
        const [csBox, cs] = pNum(T0.size, .1, .2, 5, "Thieving size"), [cgBox, cg] = pNum(T0.pitch, .1, .5, 20, "Thieving pitch");
        const thv = fn => set(p => { p.thieving = {...(p.thieving || PN().THIEVING)}; fn(p.thieving); });
        ce.onchange = () => thv(t => { t.enabled = ce.checked; }); cp.onchange = () => thv(t => { t.pattern = cp.value; }); cs.onchange = () => thv(t => { t.size = mm(cs); }); cg.onchange = () => thv(t => { t.pitch = mm(cg); });
        const thvSub = pel("div"); thvSub.append(row("Pattern", cp), row("Size", csBox), row("Pitch", cgBox));
        const frame = section("Rails and features", row("Rails", rails), row("Rail width", railWBox),
          row("Fiducials", feRow), fidSub, row("Tooling holes", geRow), toolSub, row("Rail text", xeRow), textSub, row("Copper thieving", ceRow), thvSub);

        // Panel check: the fab profile it checks against and its findings (a finding with a place zooms to it).
        const FP = globalThis.WaffleFabProfiles, profs = FP?.list ? (() => { try { return FP.list(); } catch { return FP.BUILTIN || []; } })() : FP?.BUILTIN || [];
        const fab = pSel([["", "From board (default JLCPCB)"], ...profs.map(x => [x.id, x.name])], p0.fabProfile || "", "Check against");
        fab.onchange = () => set(p => { if (fab.value) p.fabProfile = fab.value; else delete p.fabProfile; });
        const findings = pel("div");
        const chk = section("Panel check (approximate)", row("Fab profile", fab), findings);
        const more = K.section("Panel name", {collapsible: true, open: false}, row("Name", name));

        const form = pel("div", null, "ui-workspace-controls panel-form"), blocks = pel("div");
        blocks.append(presetRow, arr, sepS, frame, chk, more);
        form.append(blocks);
        const body = pel("div", null, "ui-split-workspace");
        body.append(form, cadPane);

        // Footer: the Export menu and New panel at the start, with the status; Export fab ZIP… at the end.
        // The status is the last export's answer; a cancelled one has none.
        const exporting = make => async () => {
          statusText.textContent = "";
          try {
            const [fileName, data, notes = ""] = await make();
            if (await WaffleIO.exportFile(fileName, data)) statusText.textContent = "Exported " + fileName + "." + notes;
          } catch (e) { if (e?.name !== "AbortError") statusText.textContent = e.message; }
        };
        const now = () => new Date();
        const exportMenuBtn = K.menuButton("Export", () => [
          {label: "Panel drawing (SVG)…", run: exporting(() => { const r = PN().drawing(host.project(), cur(), {date: now()}); return [r.name, r.content]; })},
          {label: "Order notes (.txt)…", run: exporting(() => [globalThis.WaffleFabOutputs.baseName(cur().name) + "-Order-Notes.txt", PN().orderNotes(host.project(), cur(), {date: now()}).text])},
          {label: "3D model (STEP)…", run: exporting(async () => {
            const PS = WaffleProjectSession, target = cur(), unchanged = PS.capture(host, {revision:true});
            const check = PS.exportCheck(() => unchanged() && docById(pid) === target, {signal: {get aborted() { return closed; }}});
            const client = await WaffleLazy.need("WaffleTranslatorClient");
            check();
            const {files: [file], details} = await client.export("step", host.project(), {panelId: pid});
            check();
            return [file.name, file.text, details.notes.length ? " " + details.notes.join(" ") : ""];
          })}
        ]);
        const footFrag = tDoc().createDocumentFragment ? tDoc().createDocumentFragment() : pel("div");
        const footStart = pel("div", null, "ui-split-foot-start");
        footStart.append(exportMenuBtn, K.button("New panel", {run: () => open(host, {create: true})}), status);
        const actions = pel("div", null, "ui-split-foot-end");
        actions.append(K.button("Export fab ZIP…", {variant: "primary", run: exporting(() => {
          const r = PN().build(host.project(), cur(), {date: now()});
          return [r.name, globalThis.WaffleFabOutputs.zip(r), r.warnings.length ? " " + WaffleI18n.plural(r.warnings.length, "note") + " in the readme." : ""];
        })}));
        footFrag.append(footStart, actions);

        function pick(i) { state.sel = i.row + "," + i.col; state.tab = null; refresh(); refreshInspector(); H.redraw(); }
        const refresh = () => { if (!closed) K.keepFocus(body, draw); };
        function draw() {
          const dd = cur();
          if (dd.kind !== "panel") return;
          const q = P();
          let G = null;
          try { G = layoutOf(dd); } catch { G = null; }
          if (G) {
            const old = pv.querySelector("svg");
            const next = preview(G, pick, tDoc());
            if (old) old.replaceWith(next); else pv.append(next);
            cadDim.textContent = size(G.W, G.H) + sizeText;
          }
          const pr = presetList.find(x => x.id === q.preset);
          presetSel.value = pr ? pr.id : "";
          presetHint.textContent = pr ? pr.hint : "Custom panel parameters.";
          seg.select(q.separation);
          tabRows.hidden = q.separation === "vscore";
          resetRow.hidden = !q.tabs.manual;
          fidSub.hidden = !q.fiducials.enabled;
          toolSub.hidden = !q.tooling.enabled;
          textSub.hidden = !q.text.enabled;
          thvSub.hidden = !(q.thieving || PN().THIEVING).enabled;
          cellBox.replaceChildren(...cellEditor(dd, () => { refresh(); refreshInspector(); }, tDoc()));
          try {
            const r = checkOf(host.project(), dd);
            const e = r.items.filter(i => i.level === "error").length, w = r.items.filter(i => i.level === "warning").length;
            sizeText = " · " + r.boards + " board" + (r.boards === 1 ? "" : "s") + " · " + (q.separation === "vscore" ? WaffleI18n.plural(r.vlines, "V-score line") : WaffleI18n.plural(r.tabs, "tab") + " · " + WaffleI18n.plural(r.bites, "mouse bite"));
            cadDim.textContent = size(...r.size) + sizeText;
            statusBadge.textContent = e ? e + " error" + (e === 1 ? "" : "s") : w ? w + " warning" + (w === 1 ? "" : "s") : "Ready for fab";
            statusBadge.dataset.tone = e ? "danger" : w ? "warning" : "success";
            // One notice, errors first; a finding with a place has a button that zooms to it.
            const rank = {error: 0, warning: 1}, found = [...r.items].sort((a, b) => (rank[a.level] ?? 2) - (rank[b.level] ?? 2));
            const said = found.map(i => (i.level === "error" ? "Error: " : i.level === "warning" ? "Warning: " : "") + Waffle.units.told(i, "message", unit()));
            const notice = K.notice({tone: e ? "danger" : w ? "warning" : found.length ? "info" : "success", ...(found.length ? {items: said} : {text: "No panel problems found."}), doc: tDoc()});
            notice.querySelectorAll("li").forEach((li, k) => {
              const {at} = found[k];
              if (at) li.append(" ", K.button("Show", {variant: "quiet", size: "sm", ariaLabel: "Show: " + said[k], run: () => zoomTo(at)}));
            });
            findings.replaceChildren(notice);
          } catch (e) { sizeText = ""; cadDim.textContent = e.message; statusBadge.textContent = "Error"; statusBadge.dataset.tone = "danger"; }
        }
        function fill() {
          if (closed) return;
          const q = P(), v = (i, x) => { if (tDoc().activeElement !== i) i.value = String(x); }, vmm = (i, x) => v(i, shown(x));
          if (cur().kind !== "panel") return;
          if (tDoc().activeElement !== name) name.value = cur().name;
          v(board, q.board); v(rows, q.rows); v(cols, q.cols); vmm(sx, q.spacing); vmm(sy, q.spacingY ?? q.spacing); link.checked = q.spacingY == null; v(rot, q.rotation); v(alt, q.alternate || "none");
          vmm(railW, q.rails.width); for (const side of ["top", "bottom", "left", "right"]) railBoxes[side].checked = q.rails[side];
          vmm(tw, q.tabs.width); v(tn, q.tabs.perEdge); vmm(th, q.tabs.hole); vmm(tp, q.tabs.pitch); vmm(to, q.tabs.offset); vmm(mill, q.mill?.radius || 0);
          fe.checked = q.fiducials.enabled; vmm(fd, q.fiducials.diameter); vmm(fo, q.fiducials.opening); ge.checked = q.tooling.enabled; vmm(gd, q.tooling.diameter);
          xe.checked = q.text.enabled; v(xr, q.text.revision); xd.checked = q.text.date; v(fab, q.fabProfile || "");
          const T = q.thieving || PN().THIEVING; ce.checked = T.enabled; v(cp, T.pattern); vmm(cs, T.size); vmm(cg, T.pitch);
        }
        // Typing previews at once; the value commits on change (one undo step).
        for (const i of body.querySelectorAll("input[type=number]")) i.addEventListener("input", () => { if (i.onchange && i.value !== "" && Number.isFinite(+i.value)) livePreview(); });
        function livePreview() {
          const q = P(), dd = cur(), n = (x, k, of = i => +i.value) => Number.isFinite(+x.value) && x.value !== "" ? of(x) : k;
          const draft = {...q, rows: n(rows, q.rows), cols: n(cols, q.cols), spacing: n(sx, q.spacing, mm), rails: {...q.rails, width: n(railW, q.rails.width, mm)}, tabs: {...q.tabs, width: n(tw, q.tabs.width, mm), perEdge: n(tn, q.tabs.perEdge)}};
          if (!link.checked) draft.spacingY = n(sy, q.spacingY ?? q.spacing, mm);
          const G = layoutOf(dd, PN().normalize(draft));
          if (G) {
            const old = pv.querySelector("svg"), next = preview(G, pick, tDoc());
            if (old) old.replaceWith(next); else pv.append(next);
            cadDim.textContent = size(G.W, G.H);
          }
        }
        syncHook = () => { if (!closed) { fill(); refresh(); } };
        refreshFn = refresh;
        reuseFn = nextArgs => {
          if (nextArgs?.docId && nextArgs.docId !== pid) {
            pid = nextArgs.docId;
            state.sel = null;
            state.tab = null;
          }
          fill();
          refresh();
        };
        offs = [
          host.on?.("change", () => { if (!closed) { fill(); refresh(); } }),
          host.on?.("document", () => {
            if (closed) return;
            if (!host.project().documents.some(x => x.id === pid)) sctx.close();
            else { fill(); refresh(); }
          })
        ];
        fill(); refresh();
        return {content: body, footer: footFrag};
      },
      onReuse(sctx, nextArgs) {
        reuseFn?.(nextArgs);
      },
      onHostChange() {
        const raf = winFn()?.requestAnimationFrame || globalThis.requestAnimationFrame;
        raf?.(() => { if (!closed) refreshFn?.(); });
      },
      onClose() {
        closed = true;
        offs.forEach(f => f?.());
        offs = [];
        syncHook = null;
        reuseFn = null;
        refreshFn = null;
      }
    });
  }
  let syncHook = null;
  const syncDialog = () => syncHook?.();
  function zoomTo(at) {
    if (!H?.zoomTo) return;
    const r = 6; H.zoomTo([at[0] - r, at[1] - r, at[0] + r, at[1] + r]);
  }

  // The picked cell: board, rotation, flipped and skip (mixed-board panels without a text syntax).
  function cellEditor(doc, after, domDoc = document) {
    if (!state.sel) return [];
    const P = PN().normalize(doc.panel), [r, c] = state.sel.split(",").map(Number);
    if (r >= P.rows || c >= P.cols) { state.sel = null; return []; }
    const cell = P.cells[state.sel] || {}, boards = PN().panelBoards(H.project());
    const box = el("div", null, "panel-cell-editor", domDoc);
    const cellHead = el("div", null, "panel-cell-head", domDoc);
    const change = (fn, msg) => { if (commit(doc.id, next => { const k = state.sel, o = {...(next.cells[k] || {})}; fn(o); if (Object.keys(o).length) next.cells[k] = o; else delete next.cells[k]; }, msg)) { syncDialog(); after?.(); } };
    const reset = button("Reset cell", () => change(o => { Object.keys(o).forEach(k => delete o[k]); }), null, "quiet", domDoc);
    cellHead.append(el("p", "Cell row " + (r + 1) + ", column " + (c + 1), "panel-cell-title", domDoc), reset);
    const skip = !!cell.skip;
    const b = sel([["", "Panel board (" + (boards.find(x => x.id === P.board)?.name || "?") + ")"], ...boards.map(x => [x.id, x.name])], cell.board || "", "Board in this cell", domDoc);
    b.disabled = skip;
    b.onchange = () => change(o => { if (b.value) o.board = b.value; else delete o.board; });
    const rot = sel([["", "Panel rotation"], [0, "0°"], [90, "90°"], [180, "180°"], [270, "270°"]], cell.rotation ?? "", "Rotation of this cell", domDoc);
    rot.disabled = skip;
    rot.onchange = () => change(o => { if (rot.value === "") delete o.rotation; else o.rotation = +rot.value; });
    const flag = (key, label, disabled = false) => {
      const wrap = el("label", null, "ui-switch-row", domDoc), input = el("input", null, "ui-switch", domDoc);
      input.type = "checkbox"; input.setAttribute("role", "switch"); input.setAttribute("aria-label", label);
      input.checked = !!cell[key]; input.disabled = disabled;
      input.onchange = () => change(o => { if (input.checked) o[key] = true; else delete o[key]; });
      wrap.append(input);
      return propRow(label, wrap, domDoc);
    };
    box.append(cellHead, propRow("Board", b, domDoc), propRow("Rotation", rot, domDoc), flag("mirror", "Flipped (bottom side up)", skip), flag("skip", "Leave this cell empty"));
    return [box];
  }

  // ------------------------------------------------------------------ inspector
  function refreshInspector() {
    const n = state.inspector;
    if (n?.isConnected && liveDoc()) { n.replaceChildren(); inspect(n, H); }
  }
  function inspect(node, host) {
    H ||= host;
    state.inspector = node;
    const doc = host.doc(), ui = host.ui;
    node.append(el("h2", doc.name));
    const s = ui.section(node, "Panel");
    try {
      const r = checkOf(host.project(), doc), P = PN().normalize(doc.panel), names = [...new Set((layoutOf(doc)?.instances || []).map(i => i.board.name))];
      const e = r.items.filter(i => i.level === "error").length, w = r.items.filter(i => i.level === "warning").length;
      const line = (label, value) => ui.row(s, label, value);
      line("Boards", r.boards + " (" + (names.join(", ") || "none") + ", linked)");
      line("Array", P.rows + " × " + P.cols + (P.alternate ? ", alternating" : ""));
      line("Size", size(...r.size));
      line("Separation", P.separation === "vscore" ? "V-score, " + WaffleI18n.plural(r.vlines, "line") : "Mouse bites, " + WaffleI18n.plural(r.tabs, "tab"));
      line("Check", e ? WaffleI18n.plural(e, "error") + ", " + WaffleI18n.plural(w, "warning") : w ? WaffleI18n.plural(w, "warning") : "Ready for fab (approximate)");
    } catch (e) { s.append(el("p", e.message)); }
    if (state.sel) s.append(...cellEditor(doc, () => refreshInspector()));
    const G = layoutOf(doc), tab = state.tab && G?.tabs.find(t => t.key === state.tab.key && t.t === state.tab.t);
    if (tab) {
      const box = el("div", null, "panel-cell-editor");
      box.append(el("p", "Tab on board " + tab.instance + ", " + tab.side + " edge", "panel-cell-title"), el("p", "At " + len(tab.frac * tab.len) + " of " + len(tab.len) + (tab.manual ? " (dragged)" : " (automatic)"), "panel-hint"),
        WaffleNavCommon.actionButton("Remove tab", () => removeTab(doc, state.tab)));
      s.append(box);
    }
    s.append(el("p", "Drag tabs, gaps and rails on the canvas; click a board to edit its cell.", "panel-hint"), WaffleNavCommon.actionButton("Edit panel…", () => open(host)));
  }

  // ------------------------------------------------------------------ install
  function attach(host) {
    if (H && H !== host) return;
    H = host;
    host.addLiveTool?.(held);
    host.addRenderer?.((d, info) => d?.kind === "panel" && info?.active ? {overlay: (c, env) => paint(c, d, env)} : null);
    const resetPanel = () => {
      state.G = state.layoutKey = state.check = null;
      state.sel = state.tab = null;
      clearHover(); cancel();
    };
    host.on?.("document", resetPanel);
    host.on?.("replace", d => { if (!d?.sameProject) resetPanel(); });
    document.addEventListener("pointermove", onMove, true);
    if (liveDoc()) host.redraw?.();
  }
  if (typeof document !== "undefined" && document.createElement) globalThis.WaffleNavCommon?.ready?.(attach);

  return Object.freeze({open, inspect, preview, handles, hitAt, state});
})();
