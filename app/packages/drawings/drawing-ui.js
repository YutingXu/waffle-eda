"use strict";
// The drawing editor in the browser: sheets on the canvas, selection, the drawing tools, the Properties panel and the
// dialogs (drawing.css). The document, its operations and its output are drawing.js (WaffleDrawing), which loads first;
// workers, the MCP server and print load only that file.
//   open(host) -> the Add drawing dialog; inspect(panel, host); inputAt(point, scale); selection(); selectIds(doc, ids);
//   placeAt(kind, op, point); toolGroups; openTitleBlockEditor(host); openTemplatesDialog(host)
globalThis.WaffleDrawingUI = (() => {
  const {VIEW_TYPES, VIEW_LABELS, TABLE_TYPES, WEIGHTS, STYLES, fin, r4, normalize, drawingData, syncSheet, boardsOf, boardOf, contextFor, uniqueName, create, kindOf,
    detailScale, apply, summary, safeStem, svgPages, svgZipEntries, sheetOrigins, locate, fitBox, objectBox, sheetOfObject, drawingLists, listOf, selectionEntries} = globalThis.WaffleDrawing;
  const V = () => globalThis.WaffleDrawingViews;
  const A = () => globalThis.Waffle;

  async function downloadSVG(host) {
    const d = liveDoc();
    if (!d) { host?.info?.("Open a drawing first: Project › Add drawing…"); return; }
    const exporter = host?.exportFile || globalThis.WaffleIO?.exportFile;
    if (!exporter) { host?.info?.("File export is unavailable."); return; }
    const date = new Date();
    try {
      const sheets = svgPages(host.project(), d, {date}).list;
      const safe = safeStem(d.name, "Drawing");
      if (sheets.length === 1) {
        const name = safe + ".svg";
        const saved = await exporter(name, sheets[0].svg);
        if (saved !== false) host?.info?.("Exported " + name + ".");
        return;
      }
      const Z = globalThis.WaffleZip || await globalThis.WaffleLazy?.need?.("WaffleZip");
      if (!Z?.create) { host?.info?.("ZIP packaging is unavailable for multi-sheet SVG export."); return; }
      const entries = svgZipEntries(host.project(), d, {sheets: sheets.map(sh => ({doc: d, sh})), baseName: safe, multiDoc: false});
      const zipName = safe + "-svg.zip";
      const saved = await exporter(zipName, Z.create(entries, {date}));
      if (saved !== false) host?.info?.("Exported " + sheets.length + " drawing sheets to " + zipName + ".");
    } catch (e) {
      host?.info?.("SVG export failed: " + (e.message || e));
    }
  }

  // ================================================================== editor UI
  const hasDOM = () => typeof document !== "undefined" && !!document.createElement;
  let H = null;                       // WaffleNavHost
  const cache = {sigs: new Map(), geo: new Map(), iso: new Map()};
  const state = {sel: null, tool: null, pending: null, hover: null, drag: null, docId: null, flash: null};
  const ctxNow = () => { const p = H.project(), d = state.drag?.previewDoc || H.doc(); return contextFor(p, d, {cache, revision: H.revision?.()}); };
  const liveDoc = () => {
    const doc = H?.doc?.();
    if (doc?.kind !== "drawing") return null;
    const drawing = drawingData(doc);
    return drawing === doc.drawing ? doc : {...doc,drawing};
  };
  // Selection and tool feedback use the theme's accent token (re-read when the theme changes).
  let accent = null;
  function accentColor() {
    if (accent) return accent;
    try { accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#00a000"; } catch { accent = "#00a000"; }
    return accent;
  }
  function screenEnv(scale) {
    const S = globalThis.WaffleSchAppearance;
    return {paper: S?.paper || "#ffffff", ink: "#000000", muted: "#4a4a4a", faint: "#c9c9c4", dim: "#000000", dnp: "#c0281e", px: 1 / (scale || 1), sel: accentColor()};
  }
  function paintScreen(c, doc, env0) {
    if (!V()) return;
    const D = drawingData(doc);
    const canvas = env0.canvas, perf = globalThis.WaffleDiagnostics?.performance, opts = env0.options;
    const span = perf && canvas?.isConnected && opts && !opts.print && ("reuseBase" in opts || opts.editorPane)
      ? perf.begin("drawing", "draw") : null;
    let ctx;
    try { ctx = ctxNow(); } catch { span?.end("failed"); return; }
    let failed = false;
    try {
      const env = screenEnv(env0.scale), os = sheetOrigins(D);
      D.sheets.forEach((s, i) => {
        c.save(); c.translate(os[i][0], os[i][1]);
        try { V().paintSheet(c, ctx, s, i, env); } catch (e) { failed = true; globalThis.console?.error?.(e); }
        paintSelection(c, ctx, s, env);
        // Sheet name above the paper.
        c.fillStyle = env.ink; c.font = V().font(Math.max(2.5, 12 / env0.scale)); c.textBaseline = "bottom";
        c.globalAlpha = .7; c.fillText((i + 1) + ". " + s.name + " · " + V().sheetSize(s).size + " " + s.orientation, 0, -1.5); c.globalAlpha = 1;
        c.restore();
      });
      if (span && !failed) {
        span.ready();
        span.end(!D.sheets.length || canvas.inert || canvas.closest?.("[hidden], [inert]") ||
          globalThis.WafflePower?.visible?.() === false || globalThis.document?.visibilityState === "hidden" ? "completed" : "visible");
      } else if (failed) span?.end("failed");
    } catch (error) { span?.end("failed"); throw error; }
  }
  function paintSelection(c, ctx, sheet, env) {
    const D = ctx.drawing, sel = state.sel, px = env.px;
    c.save(); c.strokeStyle = env.sel; c.fillStyle = env.sel; c.lineWidth = 1.5 * px; c.setLineDash([4 * px, 3 * px]);
    if (sel?.kind === "view") {
      const v = D.views.find(x => x.id === sel.id);
      if (v && v.sheet === sheet.id) {
        const b = V().box(v, ctx); c.strokeRect(b[0] - 1, b[1] - 1, b[2] - b[0] + 2, b[3] - b[1] + 2); c.setLineDash([]);
        const h = 7 * px; c.fillRect(b[2] + 1 - h / 2, b[3] + 1 - h / 2, h, h);
      }
    } else if (sel?.kind === "dimension") {
      const m = D.dimensions.find(x => x.id === sel.id), r = m && m.sheet === sheet.id ? V().measure(m, ctx) : null;
      if (r) { c.setLineDash([]); c.lineWidth = 3 * px; c.globalAlpha = .45; c.beginPath(); for (const [p, q] of r.lines) { c.moveTo(p[0], p[1]); c.lineTo(q[0], q[1]); } c.stroke(); }
    } else if (sel?.kind === "callout") {
      const cl = D.callouts.find(x => x.id === sel.id);
      if (cl && cl.sheet === sheet.id) { c.setLineDash([]); c.lineWidth = 2 * px; c.beginPath(); c.arc(cl.x, cl.y, 3.8, 0, Math.PI * 2); c.stroke(); }
    } else if (sel?.kind === "text" || sel?.kind === "line") {
      const b = sheetOfObject(D, sel.kind, sel.id) === sheet.id ? objectBox(ctx, sel.kind, sel.id) : null;
      if (b) c.strokeRect(b[0] - .8, b[1] - .8, b[2] - b[0] + 1.6, b[3] - b[1] + 1.6);
      const l = sel.kind === "line" && D.lines.find(x => x.id === sel.id);
      if (l && l.sheet === sheet.id) { c.setLineDash([]); const h = 6 * px; for (const q of l.points) c.fillRect(q[0] - h / 2, q[1] - h / 2, h, h); }
    }
    c.setLineDash([]);
    // A placed object settles in: a ring that fades (WaffleMotion; nothing under Animations: Off).
    const f = state.flash;
    if (f && sheetOfObject(D, f.kind, f.id) === sheet.id) {
      const b = objectBox(ctx, f.kind, f.id), grow = (1 - f.a) * 2.5;
      if (b) { c.save(); c.globalAlpha = Math.max(0, f.a) * .8; c.lineWidth = 2.5 * px; c.strokeRect(b[0] - 1.5 - grow, b[1] - 1.5 - grow, b[2] - b[0] + 3 + grow * 2, b[3] - b[1] + 3 + grow * 2); c.restore(); }
    }
    // Tool feedback: the snap under the pointer and the pending object.
    if (state.tool && state.hover?.sheet === sheet.id) {
      const h = state.hover, P = state.pending;
      if (h.snap) { c.lineWidth = 1.5 * px; c.beginPath(); c.arc(h.snap.q[0], h.snap.q[1], 6 * px, 0, Math.PI * 2); c.stroke(); c.font = V().font(11 * px); c.fillText(h.snap.label, h.snap.q[0] + 8 * px, h.snap.q[1] - 8 * px); }
      if (P?.preview) { try { V().paintDimension(c, P.preview, ctx, {...env, ink: env.sel, dim: env.sel}); } catch { /* incomplete */ } }
      try { paintToolPreview(c, ctx, sheet, env, h, P); } catch { /* incomplete */ }
    }
    c.restore();
  }
  // Previews of the pointer tools: section cutting line, detail circle, break range, line, text spot.
  function paintToolPreview(c, ctx, sheet, env, h, P) {
    const px = env.px, T = state.tool;
    c.lineWidth = 1.5 * px;
    const v = P?.view && ctx.drawing.views.find(x => x.id === P.view), F = v && v.sheet === sheet.id ? V().frame(v, ctx.geometry(v), ctx) : null;
    if (T === "section" && F && P.points.length === 1) {
      const a = F.map(P.points[0]), b = F.map(P.ready ? P.points[1] : sectionEnd(P.points[0], F.unmap(h.p), h.alt));
      c.setLineDash([8 * px, 3 * px, 2 * px, 3 * px]); c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke(); c.setLineDash([]);
    }
    if (T === "section" && P?.ready && F) {
      const a = F.map(P.points[0]), b = F.map(P.points[1]);
      c.setLineDash([8 * px, 3 * px, 2 * px, 3 * px]); c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]); c.stroke(); c.setLineDash([]);
    }
    if (T === "section" && P?.ready) { c.setLineDash([4 * px, 3 * px]); c.strokeRect(h.p[0], h.p[1], 30, 10); c.setLineDash([]); }
    if (T === "detail" && F && P.points.length) {
      const q = F.map(P.points[0]), r = P.radius ? P.radius * F.s : Math.hypot(h.p[0] - q[0], h.p[1] - q[1]);
      c.beginPath(); c.arc(q[0], q[1], Math.max(px * 4, r), 0, Math.PI * 2); c.stroke();
      if (P.radius) { const k = detailScale(v) / F.s; c.setLineDash([4 * px, 3 * px]); c.beginPath(); c.arc(h.p[0], h.p[1], r * k, 0, Math.PI * 2); c.stroke(); c.setLineDash([]); }
    }
    if (T === "break" && F && P.points.length === 1) {
      const a = F.map(P.points[0]), b = h.p, vert = Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]), bx = V().box(v, ctx);
      c.save(); c.globalAlpha = .18; c.fillStyle = env.sel;
      if (vert) c.fillRect(Math.min(a[0], b[0]), bx[1], Math.abs(b[0] - a[0]), bx[3] - bx[1]); else c.fillRect(bx[0], Math.min(a[1], b[1]), bx[2] - bx[0], Math.abs(b[1] - a[1]));
      c.restore();
    }
    if (T === "line" && P?.points.length && P.sheet === sheet.id) {
      const end = lineEnd(P.points.at(-1), h.p, h.shift, h.alt);
      c.beginPath(); P.points.forEach((q, i) => i ? c.lineTo(q[0], q[1]) : c.moveTo(q[0], q[1])); c.lineTo(end[0], end[1]); c.stroke();
    }
    if (T === "text") { c.beginPath(); c.moveTo(h.p[0] - 2, h.p[1]); c.lineTo(h.p[0] + 2, h.p[1]); c.moveTo(h.p[0], h.p[1] - 2); c.lineTo(h.p[0], h.p[1] + 2); c.stroke(); }
  }
  // Section lines are horizontal or vertical on the board unless Alt is held.
  function sectionEnd(a, b, free) {
    if (free) return b;
    return Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]) ? [b[0], a[1]] : [a[0], b[1]];
  }
  // Line points snap to 0.5 mm on the sheet (Alt: free); Shift keeps 45° steps.
  function lineEnd(prev, p, shift, alt) {
    let q = alt ? p.slice() : [Math.round(p[0] * 2) / 2, Math.round(p[1] * 2) / 2];
    if (shift && prev) {
      const dx = q[0] - prev[0], dy = q[1] - prev[1], L = Math.hypot(dx, dy), a = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI / 4;
      q = [r4(prev[0] + Math.cos(a) * L), r4(prev[1] + Math.sin(a) * L)];
    }
    return q;
  }
  function flash(kind, id) {
    const M = globalThis.WaffleMotion;
    state.flash = null;
    if (!M?.animate || !M.enabled?.() || !id) return;
    const f = state.flash = {kind, id, a: 1};
    M.animate({duration: "slow", ease: "decelerate", step: e => { f.a = 1 - e; H?.redraw?.(); }, done: () => { if (state.flash === f) state.flash = null; H?.redraw?.(); }});
  }

  // ---------------------------------------------------------------- hit testing
  const segDist = globalThis.WaffleGeometry.pointSegmentDistance;
  function hitTest(ctx, sheet, p, tol) {
    const D = ctx.drawing;
    for (const t of [...D.texts].reverse()) { if (t.sheet !== sheet.id) continue; const b = V().textBox(t); if (p[0] >= b[0] - tol && p[0] <= b[2] + tol && p[1] >= b[1] - tol && p[1] <= b[3] + tol) return {kind: "text", id: t.id}; }
    for (const l of [...D.lines].reverse()) { if (l.sheet !== sheet.id) continue; for (let i = 0; i + 1 < l.points.length; i++) if (segDist(p, l.points[i], l.points[i + 1]) <= tol) return {kind: "line", id: l.id}; }
    for (const cl of [...D.callouts].reverse()) if (cl.sheet === sheet.id && Math.hypot(p[0] - cl.x, p[1] - cl.y) <= 3.4 + tol) return {kind: "callout", id: cl.id};
    for (const m of [...D.dimensions].reverse()) {
      if (m.sheet !== sheet.id) continue;
      let r = null; try { r = V().measure(m, ctx); } catch { r = null; }
      if (!r) continue;
      if (r.lines.some(([a, b]) => segDist(p, a, b) <= tol) || r.texts.some(t => Math.hypot(p[0] - t.at[0], p[1] - t.at[1]) <= t.size * 1.6)) return {kind: "dimension", id: m.id};
    }
    for (const v of [...D.views].reverse()) {
      if (v.sheet !== sheet.id) continue;
      let b; try { b = V().box(v, ctx); } catch { continue; }
      if (state.sel?.id === v.id && Math.abs(p[0] - b[2] - 1) <= tol * 1.5 && Math.abs(p[1] - b[3] - 1) <= tol * 1.5) return {kind: "view", id: v.id, handle: true};
      if (p[0] >= b[0] - tol && p[0] <= b[2] + tol && p[1] >= b[1] - tol && p[1] <= b[3] + tol) return {kind: "view", id: v.id};
    }
    return null;
  }
  // Snap for the dimension and callout tools: features of the board, assembly or detail view
  // under the pointer (a detail snaps only inside its circle).
  function snapAt(ctx, sheet, p, tol, circle) {
    let best = null;
    for (const v of ctx.drawing.views) {
      if (v.sheet !== sheet.id || !V().FRAMED.has(v.type)) continue;
      let b; try { b = V().box(v, ctx); } catch { continue; }
      if (p[0] < b[0] - 10 || p[0] > b[2] + 10 || p[1] < b[1] - 10 || p[1] > b[3] + 10) continue;
      const G = ctx.geometry(v), F = V().frame(v, G, ctx), round = v.type === "detail" ? [v.x + v.radius * F.s, v.y + v.radius * F.s, v.radius * F.s] : null;
      for (const s of V().snaps(G, circle ? "circle" : "point", F.src)) {
        const q = F.map(s.p);
        if (round && Math.hypot(q[0] - round[0], q[1] - round[1]) > round[2]) continue;
        const d = Math.hypot(q[0] - p[0], q[1] - p[1]) - (circle && s.r ? Math.min(s.r * F.s, tol) : 0);
        if (d <= tol && (!best || d < best.d)) best = {d, view: v.id, a: {...s.a, at: s.p}, q, label: s.label};
      }
    }
    return best;
  }
  // The board or assembly view under a sheet point (section, detail and break tools).
  function boardViewAt(ctx, sheet, p) {
    for (const v of [...ctx.drawing.views].reverse()) {
      if (v.sheet !== sheet.id || !V().BOARD_TYPES.has(v.type)) continue;
      const G = ctx.geometry(v), F = V().frame(v, G, ctx);
      if (p[0] >= v.x - 2 && p[0] <= v.x + F.w + 2 && p[1] >= v.y - 2 && p[1] <= v.y + F.h + 2) return {v, F};
    }
    return null;
  }

  // ---------------------------------------------------------------- editing
  let editing = false;
  function edit(fn, message) {
    if (!liveDoc()) return false;
    editing = true;
    try {
      // A drawing edit writes the drawing document's own fields: its drawing, its sheet and its name.
      const d = H.doc(), changed = H.edit(() => fn(d), undefined, [{doc: d, items: [], fields: ["drawing", "sheet", "name"]}]);
      if (!changed) refreshInspector();
      else if (message) H.info(message);
      return changed;
    } catch (e) { H.info(e.message || String(e)); return false; }
    finally { editing = false; }
  }
  function update(list, id, fields) {
    return edit(d => {
      const data = drawingData(d);
      d.drawing = normalize({...data, [list]: data[list].map(o => o.id === id ? {...o, ...fields} : o)});
      syncSheet(d);
    });
  }
  // Runs operations as one undo step; returns their results (null when refused).
  function run(ops, message) {
    let out = null;
    return edit(d => { out = apply(H.project(), d, ops); }, message) ? out : null;
  }
  // Placing something: run, select it, let it settle in.
  function place(kind, ops, message) {
    const r = run(ops, message), id = r?.at(-1)?.id;
    if (id) { state.sel = {kind, id}; flash(kind, id); refreshInspector(); }
    return id;
  }
  function refreshInspector() { H?.select?.([]); }
  const TOOLS = {
    "drawing-dim-linear": ["linear", "Linear dimension: click the first feature, then the second, then where the dimension line goes. Escape cancels.", "Linear dimension"],
    "drawing-dim-radial": ["radial", "Radial dimension: click a hole or an arc, then where the label goes.", "Radial dimension"],
    "drawing-dim-ordinate": ["ordinate", "Ordinate dimensions: click the origin feature, then each feature; press Enter (or double-click) to place them.", "Ordinate dimensions"],
    "drawing-callout": ["callout", "Note callout: click the feature to point at, then where the balloon goes.", "Note callout"],
    "drawing-section": ["section", "Section view: click the start of the cutting line on a board or assembly view, then its end (Alt: any angle), then where the section goes.", "Section view"],
    "drawing-detail": ["detail", "Detail view: click the centre of the area to magnify, then its edge, then where the detail goes.", "Detail view"],
    "drawing-break": ["break", "Break lines: click where the part of a board view to leave out starts, then where it ends.", "Break lines"],
    "drawing-text": ["text", "Text: click where the text goes.", "Text"],
    "drawing-line": ["line", "Line: click each point; double-click or press Enter to finish (Shift: 45° steps, Alt: off the 0.5 mm grid). Escape cancels.", "Line"]
  };
  const ACTION_OF = Object.fromEntries(Object.entries(TOOLS).map(([a, t]) => [t[0], a]));
  function setTool(tool, message) {
    state.tool = tool; state.pending = tool ? {points: []} : null; state.hover = null;
    if (message) H.info(message);
    shell();
    H.redraw?.();
  }
  function startTool(action) {
    const d = liveDoc();
    if (!d) { H.info("Open a drawing first: Project › Add drawing…"); return; }
    const t = TOOLS[action];
    if (t[0] === "callout" && !d.drawing.notes.length) { H.info("Add a note first (Properties › Notes)."); return; }
    if (["section", "detail", "break"].includes(t[0]) && !d.drawing.views.some(v => V().BOARD_TYPES.has(v.type))) { H.info("Add a board or assembly view first (Place › Drawing view…)."); return; }
    if (H.mayStart?.() === false) return;
    H.settle();
    H.addLiveTool?.(live);
    setTool(t[0], t[1]);
  }
  function pointerSheet(e, d) {
    const c = H.canvas(), v = H.view(), r = c.getBoundingClientRect(), w = v.screenToWorld([e.clientX - r.left, e.clientY - r.top]);
    const at = locate(d.drawing, w);
    return at ? {...at, tol: Math.max(.8, 6 / (v.scale() || 1))} : null;
  }
  function toolClick(at, e) {
    const ctx = ctxNow(), T = state.tool, P = state.pending;
    const snap = ["linear", "radial", "ordinate", "callout"].includes(T) ? snapAt(ctx, at.sheet, at.p, at.tol * 1.5, T === "radial" && !P.points.length) : null;
    const sheetId = at.sheet.id;
    if (T === "linear") {
      if (P.points.length < 2) {
        if (!snap) { H.info("Click a board feature: a corner, vertex, hole or arc centre."); return; }
        if (P.points.length && P.view !== snap.view) { H.info("Both ends of a dimension must be in the same view."); return; }
        P.view = snap.view; P.points.push(snap.a);
        if (P.points.length === 2) H.info("Click where the dimension line goes. Hold Shift for a vertical dimension, Alt for aligned.");
        return;
      }
      commitLinear(at, e); return;
    }
    if (T === "radial") {
      if (!P.points.length) { if (!snap) { H.info("Click a hole or an arc."); return; } P.view = snap.view; P.points.push(snap.a); H.info("Click where the label goes."); return; }
      const m = previewRadial(ctx, at.p);
      place("dimension", [{op: "add_dimension", view: P.view, type: "radial", a: P.points[0], angle: m.angle, offset: m.offset}], "Radial dimension placed.");
      setTool(null); return;
    }
    if (T === "ordinate") {
      if (P.ready) { commitOrdinate(at); return; }
      if (!snap) { H.info("Click a board feature."); return; }
      if (P.points.length && P.view !== snap.view) { H.info("Ordinate points must be in the same view."); return; }
      P.view = snap.view; P.points.push(snap.a);
      H.info(P.points.length === 1 ? "Origin set. Click each feature, then press Enter." : P.points.length - 1 + " point(s). Press Enter to place them.");
      if (e.detail >= 2 && P.points.length > 1) { P.ready = true; H.info("Click where the ordinate line goes (above the view for X, left of it for Y; Shift for Y)."); }
      return;
    }
    if (T === "callout") {
      if (!P.points.length) { P.points.push(snap ? {view: snap.view, at: snap.a} : {point: at.p}); P.sheet = sheetId; H.info("Click where the balloon goes."); return; }
      const t = P.points[0], notes = liveDoc().drawing.notes, n = P.note || notes.length;
      place("callout", [{op: "add_callout", note: n, sheet: P.sheet, ...(t.view ? {view: t.view, at: t.at} : {point: t.point}), x: at.p[0], y: at.p[1]}], "Callout for note " + n + " placed.");
      setTool(null); return;
    }
    if (T === "section" || T === "detail" || T === "break") {
      const hit = P.view ? null : boardViewAt(ctx, at.sheet, at.p);
      const v = P.view ? ctx.drawing.views.find(x => x.id === P.view) : hit?.v;
      if (!v) { H.info("Click inside a board or assembly view."); return; }
      const F = V().frame(v, ctx.geometry(v), ctx);
      if (!P.view) { P.view = v.id; P.sheet = v.sheet; }
      const bp = F.unmap(at.p).map(r4);
      if (T === "section") {
        if (!P.points.length) { P.points.push(bp); H.info("Click the end of the cutting line (Alt: any angle)."); return; }
        if (!P.ready) { const b = sectionEnd(P.points[0], bp, e.altKey).map(r4); if (Math.hypot(b[0] - P.points[0][0], b[1] - P.points[0][1]) < .2) { H.info("Click farther from the start."); return; } P.points.push(b); P.ready = true; H.info("Click where the section view goes (its top-left corner)."); return; }
        place("view", [{op: "add_view", type: "section", parent: P.view, a: P.points[0], b: P.points[1], sheet: sheetId, x: r4(at.p[0]), y: r4(at.p[1])}], "Section view placed.");
        setTool(null); return;
      }
      if (T === "detail") {
        if (!P.points.length) { P.points.push(bp); H.info("Click the edge of the area to magnify."); return; }
        if (!P.radius) { const c0 = F.map(P.points[0]), r = Math.hypot(at.p[0] - c0[0], at.p[1] - c0[1]) / F.s; if (r < .2) { H.info("Click farther from the centre."); return; } P.radius = r4(r); H.info("Click where the detail view goes (its centre)."); return; }
        const s = detailScale(v), R = P.radius * s;
        place("view", [{op: "add_view", type: "detail", parent: P.view, center: P.points[0], radius: P.radius, scale: s, sheet: sheetId, x: r4(at.p[0] - R), y: r4(at.p[1] - R)}], "Detail view placed.");
        setTool(null); return;
      }
      if (!P.points.length) { P.points.push(bp); H.info("Click where the left-out part ends."); return; }
      const a = P.points[0], dx = Math.abs(at.p[0] - F.map(a)[0]), dy = Math.abs(at.p[1] - F.map(a)[1]), axis = dx >= dy ? "x" : "y", k = axis === "x" ? 0 : 1;
      run([{op: "add_break", view: P.view, axis, from: Math.min(a[k], bp[k]), to: Math.max(a[k], bp[k])}], "Break lines added: dimensions across them keep the true length.");
      state.sel = {kind: "view", id: P.view}; flash("view", P.view);
      setTool(null); return;
    }
    if (T === "text") { const p = at.p.map(v => Math.round(v * 2) / 2); setTool(null); textDialog(H, {sheet: sheetId, x: p[0], y: p[1]}); return; }
    if (T === "line") {
      const q = lineEnd(P.points.at(-1), at.p, e.shiftKey, e.altKey);
      if (P.points.length && P.sheet !== sheetId) { H.info("A line stays on one sheet."); return; }
      P.sheet = sheetId;
      const last = P.points.at(-1);
      if (!last || Math.hypot(q[0] - last[0], q[1] - last[1]) > 1e-6) P.points.push(q);
      if (e.detail >= 2 && P.points.length >= 2) { commitLine(); return; }
      H.info(P.points.length < 2 ? "Click the next point." : P.points.length + " points. Double-click or press Enter to finish.");
    }
  }
  // The tool in hand, as a live operation (editor.js liveTools). Only a line is complete before its last click.
  const live = {
    get name() { return TOOLS[ACTION_OF[state.tool]][2].toLowerCase(); },
    live: () => !editing && !!state.tool && !!liveDoc(),
    // Delete takes back a point of the tool in hand, or removes what is selected.
    get commands() {
      if (!liveDoc()) return null;
      if (state.tool) return state.pending?.points.length ? {delete: live.back} : null;
      return state.sel ? {delete: state.drag ? held.cancel : removeSelection} : null;
    },
    back() {
      const P = state.pending;
      if (!P.points.length) { setTool(null, "Ready"); return; }
      if (P.radius) P.radius = undefined;
      else { P.points.pop(); if (!P.points.length) P.view = undefined; }
      P.ready = false;
      H.info(P.points.length ? "Went back one point." : TOOLS[ACTION_OF[state.tool]][1]); H.redraw();
    },
    finish() {
      const P = state.pending;
      if (state.tool !== "line" || P.points.length < 2) return live.cancel();
      commitLine(); return "Line placed.";
    },
    cancel() {
      const text = state.pending.points.length ? "The unfinished " + live.name + " was discarded." : "";
      setTool(null, text || "Ready"); return text;
    },
    enter(p) {
      const at = locate(liveDoc().drawing, p);
      if (!at) { H.info("That point is not on a sheet."); return false; }
      toolClick({...at, tol: .8}, {}); H.redraw();
    }
  };
  function commitLine() {
    const P = state.pending;
    if (P?.points.length >= 2) place("line", [{op: "add_line", sheet: P.sheet, points: P.points, weight: P.weight || "medium"}], "Line placed.");
    setTool(null);
  }
  function previewRadial(ctx, p) {
    const P = state.pending, v = ctx.drawing.views.find(x => x.id === P.view), G = ctx.geometry(v), R = V().resolve(P.points[0], G), c = V().frame(v, G, ctx).map(R.p);
    const ang = Math.atan2(-(p[1] - c[1]), p[0] - c[0]) * 180 / Math.PI, off = Math.max(2, Math.hypot(p[0] - c[0], p[1] - c[1]) - (R.r || 0) * v.scale);
    return {angle: r4(ang), offset: r4(off)};
  }
  function linearOf(ctx, at, e) {
    const P = state.pending, v = ctx.drawing.views.find(x => x.id === P.view), G = ctx.geometry(v), F = V().frame(v, G, ctx);
    const a = F.map(V().resolve(P.points[0], G).p), b = F.map(V().resolve(P.points[1], G).p);
    const axis = e?.altKey ? "aligned" : e?.shiftKey || Math.abs(b[0] - a[0]) < 1e-6 ? "y" : "x";
    let offset;
    if (axis === "x") offset = at.p[1] - Math.min(a[1], b[1]);
    else if (axis === "y") offset = at.p[0] - Math.min(a[0], b[0]);
    else { const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, n = [-(b[1] - a[1]) / L, (b[0] - a[0]) / L]; offset = (at.p[0] - a[0]) * n[0] + (at.p[1] - a[1]) * n[1]; }
    return {axis, offset: r4(offset)};
  }
  function commitLinear(at, e) {
    const P = state.pending, m = linearOf(ctxNow(), at, e);
    place("dimension", [{op: "add_dimension", view: P.view, type: "linear", a: P.points[0], b: P.points[1], axis: m.axis, offset: m.offset}], "Linear dimension placed.");
    setTool(null);
  }
  function commitOrdinate(at) {
    const P = state.pending, ctx = ctxNow(), v = ctx.drawing.views.find(x => x.id === P.view), b = V().box(v, ctx);
    const axis = at.p[1] < b[1] ? "x" : at.p[0] < b[0] ? "y" : "x", offset = axis === "x" ? b[1] - at.p[1] : b[0] - at.p[0];
    place("dimension", [{op: "add_dimension", view: P.view, type: "ordinate", a: P.points[0], points: P.points.slice(1), axis, offset: r4(Math.max(2, offset))}], "Ordinate dimensions placed.");
    setTool(null);
  }
  function hover(at, e) {
    if (!state.tool || !at) { state.hover = null; return; }
    const ctx = ctxNow(), P = state.pending;
    const snap = ["linear", "radial", "ordinate", "callout"].includes(state.tool) ? snapAt(ctx, at.sheet, at.p, at.tol * 1.5, state.tool === "radial" && !P.points.length) : null;
    state.hover = {sheet: at.sheet.id, snap, p: at.p, shift: !!e?.shiftKey, alt: !!e?.altKey};
    P.preview = null;
    try {
      if (state.tool === "linear" && P.points.length === 2) { const m = linearOf(ctx, at, e); P.preview = {id: "_", sheet: at.sheet.id, view: P.view, type: "linear", a: P.points[0], b: P.points[1], ...m}; }
      if (state.tool === "radial" && P.points.length === 1) P.preview = {id: "_", sheet: at.sheet.id, view: P.view, type: "radial", kind: "diameter", a: P.points[0], ...previewRadial(ctx, at.p)};
    } catch { P.preview = null; }
  }
  function selectIds(doc, ids) {
    if (liveDoc()?.id !== doc.id) return;
    state.sel = selectionEntries(drawingData(doc),ids)[0] ?? null;
    refreshInspector();
  }
  function inputAt(point,scale) {
    const d=liveDoc();if(!d)return null;
    const D=d.drawing,ctx=ctxNow(),at=point&&locate(D,point);
    const item=point?(at&&hitTest(ctx,at.sheet,at.p,Math.max(.8,6/scale))):state.sel;
    const tool=state.tool&&"drawing-"+state.tool;
    if(!item)return {tool};
    const sheetId=sheetOfObject(D,item.kind,item.id);
    const origin=sheetOrigins(D)[D.sheets.findIndex(s=>s.id===sheetId)];
    const box=origin&&objectBox(ctx,item.kind,item.id)?.map((n,i)=>n+origin[i%2]);
    return {tool,item,box,label:"Drawing "+item.kind,pick(){state.sel={id:item.id,kind:item.kind};refreshInspector();}};
  }
  function onDown(e) {
    if (!H || e.button !== 0 || e.target !== H.canvas?.() || H.panHeld?.()) return;
    const d = liveDoc();
    if (!d) return;
    const at = pointerSheet(e, d);
    if (state.tool) { e.preventDefault(); e.stopPropagation(); if (at) toolClick(at, e); H.redraw(); return; }
    if (!at) { if (state.sel) { state.sel = null; refreshInspector(); } return; }
    const ctx = ctxNow(), hit = hitTest(ctx, at.sheet, at.p, at.tol);
    if (!hit) { if (state.sel) { state.sel = null; refreshInspector(); } return; }
    e.preventDefault(); e.stopPropagation();
    const selected = state.sel?.kind === hit.kind && state.sel.id === hit.id;
    state.sel = {kind: hit.kind, id: hit.id};
    const D = ctx.drawing, obj = listOf(D, hit.kind).find(v => v.id === hit.id);
    state.drag = {hit, pointerId:e.pointerId, start: at.p, sheet: at.sheet.id, orig:obj, box: hit.handle ? V().box(obj, ctx) : null};
    H.addLiveTool?.(held);
    try { H.canvas().setPointerCapture(e.pointerId); } catch { /* synthetic */ }
    if (!selected) refreshInspector();
  }
  function dragTo(at, e, d) {
    const g = state.drag;
    if (!at || at.sheet.id !== g.sheet) return;
    const dx = at.p[0] - g.start[0], dy = at.p[1] - g.start[1];
    if (!g.preview) {
      if(Math.hypot(dx,dy)<at.tol*.5)return;
      // Drawing views read this transient document. Only release changes the authored geometry.
      const list=drawingLists[g.hit.kind];
      g.preview={...g.orig};
      g.previewDoc={...d,drawing:{...d.drawing,[list]:d.drawing[list].map(o=>o.id===g.hit.id?g.preview:o)}};
    }
    const snap = v => e.altKey ? r4(v) : Math.round(v);
    if (g.hit.kind === "view") {
      const v = g.preview;
      if (g.hit.handle) {
        const b = g.box, w0 = b[2] - b[0], h0 = b[3] - b[1], k = Math.max(.05, Math.max((w0 + dx) / w0, (h0 + dy) / h0));
        const raw = g.orig.scale * k;
        const scale = (V().BOARD_TYPES.has(v.type) || V().LINKED.has(v.type)) && !e.altKey ? V().SCALES.reduce((a, s) => Math.abs(Math.log(s / raw)) < Math.abs(Math.log(a / raw)) ? s : a) : r4(Math.round(raw * 20) / 20 || .05);
        if (v.scale === scale) return;
        v.scale = scale;
      } else { v.x = snap(g.orig.x + dx); v.y = snap(g.orig.y + dy); }
    } else if (g.hit.kind === "callout") {
      g.preview.x=snap(g.orig.x+dx);g.preview.y=snap(g.orig.y+dy);
    } else if (g.hit.kind === "text") {
      const half=v=>e.altKey?r4(v):Math.round(v*2)/2;
      g.preview.x=half(g.orig.x+dx);g.preview.y=half(g.orig.y+dy);
    } else if (g.hit.kind === "line") {
      const ox=e.altKey?dx:Math.round(dx*2)/2,oy=e.altKey?dy:Math.round(dy*2)/2;
      g.preview.points=g.orig.points.map(q=>[r4(q[0]+ox),r4(q[1]+oy)]);
    } else {
      const m=g.preview;
      if (m.type === "radial") { m.angle = r4(g.orig.angle + 0); const ctx = ctxNow(); state.pending = {view: m.view, points: [m.a]}; Object.assign(m, previewRadial(ctx, at.p)); state.pending = null; }
      else if (m.type === "linear" && m.axis === "y") m.offset = r4(g.orig.offset + dx);
      else if (m.type === "ordinate") m.offset = r4(g.orig.offset - (m.axis === "y" ? dx : dy));
      else m.offset = r4(g.orig.offset + (m.axis === "aligned" ? Math.hypot(dx, dy) * Math.sign(dy || dx) : dy));
    }
    H.redraw();
  }
  function endDrag(cancelled=false) {
    const g = state.drag; state.drag = null;
    if (!g?.preview) return;
    const list = drawingLists[g.hit.kind], d = liveDoc();
    if (cancelled || !d?.drawing[list].some(o => o.id === g.hit.id)) { H.redraw(); return; }
    if (!update(list, g.hit.id, g.preview)) H.redraw();
  }
  const held = {name: "move", drag: true, live: () => !!state.drag, holds: () => liveDoc()?.drawing[drawingLists[state.drag.hit.kind]].find(o => o.id === state.drag.hit.id), cancel() { endDrag(true); return H.info("Move cancelled."); }}; // editor.js liveTools
  function removeSelection() {
    const s = state.sel; if (!s) return false;
    state.sel = null;
    if (run([{op: "remove", id: s.id}], "Removed the " + s.kind + ".")) return true;
    state.sel = s;
    refreshInspector();
    return false;
  }
  function onKey(e) {
    if (!H || !liveDoc() || e.target !== H.canvas?.()) return;
    if (e.key === "Escape" && state.sel && !state.tool) { e.preventDefault(); e.stopPropagation(); state.sel = null; refreshInspector(); return; }
    if (e.key === "Enter" && state.tool === "ordinate" && state.pending?.points.length > 1) { e.preventDefault(); e.stopPropagation(); state.pending.ready = true; H.info("Click where the ordinate line goes (above the view for X, left of it for Y)."); return; }
    if (e.key === "Enter" && state.tool === "line" && state.pending?.points.length >= 2) { e.preventDefault(); e.stopPropagation(); commitLine(); }
  }

  // ---------------------------------------------------------------- dialogs
  function el(tag, txt, cls) { return WaffleNavCommon.el(tag, txt, cls); }
  function button(txt, fn, cls) {
    const b = el("button", txt, cls); b.type = "button"; b.onclick = fn;
    return globalThis.WaffleUI?.button(b, cls === "drawing-remove" ? "danger" : "secondary") ?? b;
  }
  // A library warning notice (.ui-notice): a status dot and the message, on the warning tint.
  function notice(text) { const n = el("div", null, "ui-notice drawing-warning"), body = el("div", text, "ui-notice-text"), dot = el("span", null, "ui-dot"); n.dataset.tone = dot.dataset.tone = "warning"; n.append(dot, body); return n; }
  function selectOf(values, value, label) { const s = el("select", null, "ui-field"); for (const [v, t] of values) s.add(new Option(t, v)); s.value = value; if (label) s.setAttribute("aria-label", label); return s; }
  // A Properties row (docs/ui-library.md › Property rows): a unit suffix such as "(mm)" moves from the caption
  // into the field, and a check is a switch. The label stays the control's name.
  function prop(label, control) {
    if (control.type === "checkbox") {
      const row = el("div", null, "ui-prop-row"), w = el("label", null, "ui-switch-row");
      control.className = "ui-switch"; control.setAttribute("role", "switch"); w.append(control); row.append(el("span", label), w); return row;
    }
    const m = / \(([^()]{1,4})\)$/.exec(label), l = el("label", null, "ui-prop-row");
    control.classList.add("ui-field");
    l.append(el("span", m ? label.slice(0, m.index) : label), m ? WaffleNavCommon.measure(control, m[1]) : control); return l;
  }
  // Add drawing, Add drawing view, Add table, Place text and Edit text: one small form on the builder. build(K) returns
  // the rows (caption and control), the hint and a reader of the values; onOk(values) throws to refuse them, and its
  // message takes the footer status.
  // The dialog belongs to the project and draft in front when it was asked for, and closes when they are not.
  async function modal(title, build, onOk, okText = "Add") {
    const held = WaffleProjectSession.capture(H);
    const K = await globalThis.WaffleLazy.need("WaffleUIKit");
    if (!held()) return null;
    const {rows, hint, get} = build(K), fields = K.el("div");
    fields.append(...rows.map(([caption, control]) => caption ? K.propRow(caption, control) : control));
    // A <form> on main: Enter in any field runs Add (form:true).
    return globalThis.WaffleShell.dialog({title, size: "small", labelWidth: 120, form: true, body: [fields, K.el("p", null, hint)],
      actions: [{label: "Cancel", role: "dismiss"}, {label: okText, role: "primary", run: d => {
        // A required field left empty shows the browser's own prompt on it, as the form did.
        const empty = fields.querySelector(":invalid");
        if (empty) { empty.reportValidity(); return false; }
        try { onOk(get()); } catch (e) { d.update({status: K.statusLine(e.message || String(e), {tone: "danger"})}); return false; }
      }}]});
  }
  function addDrawing(host) {
    const cmd = WaffleProjectSession.command(host, {document: false}), p = cmd.project, boards = boardsOf(p), DT = globalThis.WaffleDrawingTemplates;
    const tpls = DT?.listTemplates ? DT.listTemplates(p) : [];
    void modal("Add drawing", K => {
      const name = K.field({value: uniqueName(p, "Drawing")}); name.required = true;
      const board = selectOf(boards.length ? boards.map(b => [b.id, b.name]) : [["", "No board yet"]], A().currentBoard(p, host.doc?.())?.id || "", "Board");
      const presetOpts = [
        ["full", "Fabrication and assembly sheets"],
        ["fabrication-full", "Fabrication drawing (drill, stackup legend, impedance)"],
        ["fabrication", "Fabrication sheet (compact)"],
        ["assembly", "Assembly sheet"],
        ["empty", "Empty sheet"],
        ...tpls.map(t => ["tpl:" + t.id, "Template: " + DT.labelOf(t).name])
      ];
      const preset = selectOf(presetOpts, boards.length ? "full" : "empty", "Contents");
      const size = selectOf(Object.keys(V().SIZES).map(k => [k, k]), "A3", "Sheet size");
      return {rows: [["Name", name], ["Board", board], ["Contents", preset], ["Sheet size", size]],
        hint: "Views, tables and dimensions read the board live: board edits flow into the drawing.",
        get: () => ({name: name.value, board: board.value || undefined, preset: preset.value, size: size.value})};
    }, o => {
      const createOpts = o.preset?.startsWith("tpl:")
        ? {name: o.name, board: o.board, template: o.preset.slice(4), size: o.size, date: new Date()}
        : {...o, date: new Date()};
      const doc = create(p, createOpts);
      if (cmd.edit(() => { p.documents.push(doc); }, undefined, [{doc, items: [], fields: true}]) === false) return;
      host.selectDocument(doc.id);
      fitTo(doc);
      host.info(doc.name + " added: " + doc.drawing.sheets.length + " sheet" + (doc.drawing.sheets.length === 1 ? "" : "s") + ", " + doc.drawing.views.length + " views.");
    });
  }
  function fitTo(doc) {
    const b = fitBox(doc), N = globalThis.WaffleNavCommon, c = H?.canvas?.(), v = H?.view?.();
    if (!b || !N?.cameraFor || !c || !v) return;
    v.restoreCamera(N.cameraFor(b, c.clientWidth || 800, c.clientHeight || 600, v.camera(), {margin: .06}));
    H.redraw();
  }
  // Place › Drawing view… (every placed view type) and Place › Table… (tables only). Section and
  // detail views are drawn with their own tools: the dialog starts those.
  function addView(host, preset, tables) {
    const d = liveDoc();
    if (!d) { host.info("Open a drawing first: Project › Add drawing…"); return; }
    if (host.mayStart?.() === false) return;
    const types = tables ? TABLE_TYPES : VIEW_TYPES;
    void modal(tables ? "Add table" : "Add drawing view", K => {
      const type = selectOf(types.map(t => [t, VIEW_LABELS[t] + (t === "section" || t === "detail" ? " (draw it on a board view)" : "")]), preset || types[0], tables ? "Table" : "View");
      const side = selectOf([["Top", "Top"], ["Bottom", "Bottom (mirrored)"]], "Top", "Side");
      const sheet = selectOf(d.drawing.sheets.map((s, i) => [s.id, (i + 1) + ". " + s.name]), currentSheetId(d), "Sheet");
      const sideRow = K.propRow("Side", side), sheetRow = K.propRow("Sheet", sheet);
      const sync = () => { sideRow.hidden = type.value !== "assembly"; sheetRow.hidden = type.value === "section" || type.value === "detail"; };
      type.onchange = sync; sync();
      return {rows: [[tables ? "Table" : "View", type], [null, sideRow], [null, sheetRow]],
        hint: tables ? "The table is placed in a free spot and reads the board and the drawing live; drag it into place." :
          "The view is placed in a free spot; drag it into place and drag its corner handle to scale it.",
        get: () => ({type: type.value, side: side.value, sheet: sheet.value})};
    }, o => {
      if (o.type === "section") { startTool("drawing-section"); return; }
      if (o.type === "detail") { startTool("drawing-detail"); return; }
      place("view", [{op: "add_view", type: o.type, side: o.side, sheet: o.sheet}], VIEW_LABELS[o.type] + " added.");
    });
  }
  // Text: the dialog after the click (or to edit a selected text).
  function textDialog(host, at, existing) {
    void modal(existing ? "Edit text" : "Place text", K => {
      const t = el("textarea", null, "ui-field"); t.rows = 3; t.value = existing?.text || ""; t.required = true; t.setAttribute("aria-label", "Text");
      const size = selectOf([[1.8, "1.8 mm"], [2.5, "2.5 mm"], [3.5, "3.5 mm"], [5, "5 mm"], [7, "7 mm"], [10, "10 mm"]].map(([v, l]) => [String(v), l]), String(existing?.height || 2.5), "Height");
      const ang = selectOf([0, 90, 180, 270].map(v => [String(v), v + "°"]), String(existing?.angle || 0), "Angle");
      const bold = K.checkbox("Bold", {checked: !!existing?.bold});
      return {rows: [["Text", t], ["Height", size], ["Angle", ang], [null, bold]], hint: "ISO 3098 lettering heights; Enter starts a new line.",
        get: () => ({text: t.value, height: +size.value, angle: +ang.value, bold: bold.querySelector("input").checked})};
    }, o => {
      if (!o.text.trim()) throw Error("Type the text first.");
      if (existing) run([{op: "set_text", id: existing.id, ...o}], "Text changed.");
      else place("text", [{op: "add_text", sheet: at.sheet, x: at.x, y: at.y, ...o}], "Text placed.");
    }, existing ? "Apply" : "Place");
  }
  function currentSheetId(d) {
    const sel = state.sel, D = d.drawing;
    const v = sel && listOf(D, sel.kind).find(x => x.id === sel.id);
    if (v?.sheet) return v.sheet;
    if (sel?.kind === "sheet") return sel.id;
    return D.sheets[0].id;
  }

  // ---------------------------------------------------------------- shell: Active Bar, tab, status
  // Drawings get their own Active Bar tools (index.html, data-scope="drawing"; style.css hides the
  // schematic and board ones), flyout groups, the drawing tab icon and the status-bar kind. All of
  // it is set here, from this lazy module, so nothing eager grows.
  const GROUPS = {
    "drawing-view": [["drawing-view", "Drawing view…"], ["drawing-section", "Section view"], ["drawing-detail", "Detail view"], ["drawing-break", "Break lines"]],
    "drawing-dim-linear": [["drawing-dim-linear", "Linear dimension"], ["drawing-dim-radial", "Radial dimension"], ["drawing-dim-ordinate", "Ordinate dimension"]],
    "drawing-text": [["drawing-text", "Text"], ["drawing-line", "Line"]]
  };
  const tr = globalThis.WaffleI18n?.define?.({"drawing.kind": "Drawing"});
  const kindWord = () => { try { return tr ? tr("drawing.kind") : "Drawing"; } catch { return "Drawing"; } };
  let shellBusy = false, lastKind = [0, 0];
  function shell() {
    if (!hasDOM() || shellBusy) return;
    shellBusy = true;
    try {
      const d = liveDoc();
      for (const tab of document.querySelectorAll('[data-kind="drawing"] use[href="#i-schematic"]')) tab.setAttribute("href", "#i-drawing");
      if (d) {
        // At most 8 rewrites a second, so another pass over the text (translation) can never ping-pong with it.
        const k = document.getElementById("doc-kind"), word = kindWord(), now = Date.now();
        if (now - lastKind[0] > 1000) lastKind = [now, 0];
        if (k && k.textContent !== word && lastKind[1]++ < 8) k.textContent = word;
        const tv = document.getElementById("tool-value"), label = state.tool ? TOOLS[ACTION_OF[state.tool]]?.[2] || "" : "";
        if (tv && label && tv.textContent !== label) { tv.textContent = label; tv.title = "Active tool · Escape returns to Select"; }
      }
      for (const b of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#tools .tool[data-scope="drawing"]'))) {
        const a = b.dataset.action, on = !!d && !!state.tool && ACTION_OF[state.tool] === a || (GROUPS[a] || []).some(([x]) => state.tool && ACTION_OF[state.tool] === x);
        if (b.getAttribute("aria-pressed") !== String(on)) b.setAttribute("aria-pressed", String(on));
      }
    } finally { shellBusy = false; }
  }

  // ---------------------------------------------------------------- inspector
  function inspect(panel, host) {
    H = H || host;
    const d = host.doc();
    if (d?.kind !== "drawing") return;
    const p = host.project(), D = normalize(drawingData(d)), ui = host.ui;
    const section = t => ui?.section ? ui.section(panel, t) : (() => { const s = el("section", null, "inspect-section"); s.append(el("h3", t)); panel.append(s); return s; })();
    panel.append(el("h2", d.name));
    let ctx = null;
    try { ctx = ctxNow(); } catch { ctx = null; }
    const sel = state.sel && kindOf(D, state.sel.id) ? state.sel : null;
    if (sel?.kind === "view") inspectView(section, D.views.find(v => v.id === sel.id), ctx);
    else if (sel?.kind === "dimension") inspectDimension(section, D.dimensions.find(v => v.id === sel.id), ctx);
    else if (sel?.kind === "callout") inspectCallout(section, D.callouts.find(v => v.id === sel.id), D);
    else if (sel?.kind === "text") inspectText(section, D.texts.find(v => v.id === sel.id));
    else if (sel?.kind === "line") inspectLine(section, D.lines.find(v => v.id === sel.id));
    // Drawing: board, sheets, add actions.
    const s1 = section("Drawing");
    const boards = boardsOf(p), board = selectOf(boards.length ? boards.map(b => [b.id, b.name]) : [["", "No board"]], boardOf(p, D, null)?.id || "", "Board");
    board.onchange = () => run([{op: "set_board", board: board.value}], "The drawing now shows " + boards.find(b => b.id === board.value)?.name + ".");
    s1.append(prop("Board", board));
    const add = el("div", null, "drawing-actions");
    add.append(button("Add View…", () => addView(host)), button("Section", () => startTool("drawing-section")), button("Detail", () => startTool("drawing-detail")),
      button("Break", () => startTool("drawing-break")), button("Linear", () => startTool("drawing-dim-linear")), button("Radial", () => startTool("drawing-dim-radial")),
      button("Ordinate", () => startTool("drawing-dim-ordinate")), button("Callout", () => startTool("drawing-callout")), button("Table…", () => addView(host, null, true)),
      button("Text", () => startTool("drawing-text")), button("Line", () => startTool("drawing-line")),
      button("Templates…", () => globalThis.WaffleDrawingTitleBlockUI?.openTemplatesDialog?.(host)),
      button("Export SVG", () => downloadSVG(host)),
      button("Export PDF…", () => host.act ? host.act("export-pdf") : null));
    s1.append(add);
    const s2 = section("Sheets");
    D.sheets.forEach((s, i) => {
      const row = el("div", null, "drawing-sheet");
      const name = el("input", null, "ui-field"); name.value = s.name; name.setAttribute("aria-label", "Sheet " + (i + 1) + " name");
      name.onchange = () => run([{op: "set_sheet", sheet: s.id, name: name.value}]);
      const size = selectOf(Object.keys(V().SIZES).map(k => [k, k]), s.size, "Sheet " + (i + 1) + " size");
      size.onchange = () => run([{op: "set_sheet", sheet: s.id, size: size.value}], "Sheet " + (i + 1) + " is now " + size.value + ".");
      const ori = selectOf([["landscape", "Landscape"], ["portrait", "Portrait"]], s.orientation, "Sheet " + (i + 1) + " orientation");
      ori.onchange = () => run([{op: "set_sheet", sheet: s.id, orientation: ori.value}]);
      const tb = el("input"); tb.type = "checkbox"; tb.checked = s.titleBlock; tb.setAttribute("aria-label", "Sheet " + (i + 1) + " title block");
      tb.onchange = () => run([{op: "set_sheet", sheet: s.id, title_block: tb.checked}]);
      const tbl = el("label", null, "drawing-check"); tbl.append(tb, el("span", "Title block"));
      row.append(el("strong", String(i + 1)), name, size, ori, tbl);
      if (D.sheets.length > 1) row.append(button("Remove", () => run([{op: "remove", id: s.id}], "Sheet removed."), "drawing-remove"));
      s2.append(row);
    });
    s2.append(button("Add Sheet", () => run([{op: "add_sheet"}], "Sheet added.")));
    // Notes (numbered; callouts point at them).
    const s3 = section("Notes");
    D.notes.forEach((n, i) => {
      const row = el("div", null, "drawing-note"), t = el("textarea", null, "ui-field"); t.value = n.text; t.rows = 2; t.setAttribute("aria-label", "Note " + (i + 1));
      t.onchange = () => run([{op: "set_note", id: n.id, text: t.value}]);
      row.append(el("strong", (i + 1) + "."), t, button("Callout", () => { startTool("drawing-callout"); if (state.pending) state.pending.note = i + 1; }), button("Remove", () => run([{op: "remove", id: n.id}], "Note removed."), "drawing-remove"));
      s3.append(row);
    });
    s3.append(button("Add Note", () => run([{op: "add_note", text: "New note."}], "Note added.")));
    // Revisions.
    const s4 = section("Revisions");
    D.revisions.forEach(r => {
      const row = el("div", null, "drawing-rev");
      const f = (k, w, label) => { const i = el("input", null, "ui-field"); i.value = r[k]; i.size = w; i.setAttribute("aria-label", label); i.onchange = () => update("revisions", r.id, {[k]: i.value}); return i; };
      row.append(f("rev", 3, "Revision"), f("date", 10, "Date"), f("description", 18, "Description"), f("by", 6, "By"), button("Remove", () => run([{op: "remove", id: r.id}]), "drawing-remove"));
      s4.append(row);
    });
    s4.append(button("Add Revision", () => {
      const last = D.revisions.at(-1)?.rev || "", next = /^[A-Y]$/.test(last) ? String.fromCharCode(last.charCodeAt(0) + 1) : /^\d+$/.test(last) ? String(+last + 1) : last ? last + "1" : "A";
      run([{op: "add_revision", rev: next, date: new Date().toISOString().slice(0, 10), description: "", by: ""}], "Revision " + next + " added.");
    }));
    // Title block values (drawing parameters win over project parameters).
    const s5 = section("Title Block");
    s5.append(button("Edit Title Block…", () => globalThis.WaffleDrawingTitleBlockUI?.openTitleBlockEditor?.(host)));
    for (const [k, label] of [["Title", "Title"], ["DocumentNumber", "Drawing number"], ["DrawnBy", "Drawn by"], ["CheckedBy", "Checked by"], ["ApprovedBy", "Approved by"], ["CompanyName", "Company"]]) {
      const i = el("input"); i.value = D.parameters[k] || ""; i.placeholder = "From the project"; i.setAttribute("aria-label", label);
      i.onchange = () => run([{op: "set_parameters", parameters: {[k]: i.value}}]);
      s5.append(prop(label, i));
    }
    if (ctx) {
      // Variant and board revision (from the variants and revisions modules) shown in the title block.
      try {
        const f = V().titleFields(ctx, 0), info = [f.variant ? "Variant: " + f.variant : "", f.revision ? "Revision: " + f.revision + (f.revisionStatus ? " (" + f.revisionStatus + ")" : "") : ""].filter(Boolean).join(" · ");
        if (info) s5.append(el("p", info, "drawing-hint"));
      } catch { /* no board */ }
      const probs = summary(p, d, {cache, revision: H.revision?.()}).problems;
      if (probs.length) { const s6 = section("Check"); for (const m of probs) s6.append(notice(m)); }
    }
  }
  function inspectView(section, v, ctx) {
    if (!v) return;
    const newer = !!V().newerView?.(v);
    const s = section(newer ? "View from a newer version" : VIEW_LABELS[v.type] + (v.side ? " · " + v.side : "") + (v.label ? " " + v.label : ""));
    if (newer) s.append(el("p", "A newer Waffle made this view. This version can't draw or edit it, and keeps it unchanged when you save. You can move it.", "drawing-hint"));
    const num = (label,value,step,set,unit="mm")=>{const i=el("input");i.type="number";i.dataset.numericUnit=unit; i.step = String(step); i.value = String(value); i.setAttribute("aria-label", label); i.onchange = () => { if (fin(+i.value)) set(+i.value); }; s.append(prop(label, i)); return i; };
    if (newer) { /* its scale means what the newer version says */ } else if (V().BOARD_TYPES.has(v.type) || V().LINKED.has(v.type)) {
      const sc = selectOf(V().SCALES.map(k => [String(k), V().ratio(k)]), String(V().SCALES.includes(v.scale) ? v.scale : 1), "Scale");
      if (!V().SCALES.includes(v.scale)) sc.add(new Option(V().ratio(v.scale), String(v.scale)), 0), sc.value = String(v.scale);
      sc.onchange = () => run([{op: "set_view", id: v.id, scale: +sc.value}], "Scale " + V().ratio(+sc.value) + ".");
      s.append(prop("Scale", sc));
    } else num("Scale", v.scale, .05, k => run([{op: "set_view", id: v.id, scale: Math.max(.05, k)}]),"");
    num("X (mm)", v.x, 1, x => run([{op: "set_view", id: v.id, x}]));
    num("Y (mm)", v.y, 1, y => run([{op: "set_view", id: v.id, y}]));
    const D = ctx?.drawing;
    if (D && D.sheets.length > 1) {
      const sh = selectOf(D.sheets.map((x, i) => [x.id, (i + 1) + ". " + x.name]), v.sheet, "Sheet");
      sh.onchange = () => run([{op: "set_view", id: v.id, sheet: sh.value}]);
      s.append(prop("Sheet", sh));
    }
    if (newer) { s.append(button("Remove View", () => removeSelection(), "drawing-remove")); return; }
    if (v.type === "assembly") {
      const side = selectOf([["Top", "Top"], ["Bottom", "Bottom (mirrored)"]], v.side, "Side");
      side.onchange = () => run([{op: "set_view", id: v.id, side: side.value}]);
      s.append(prop("Side", side));
    }
    if (V().LINKED.has(v.type)) {
      const lab = el("input"); lab.value = v.label || ""; lab.maxLength = 3; lab.setAttribute("aria-label", "Letter");
      lab.onchange = () => run([{op: "set_view", id: v.id, label: lab.value}]);
      s.append(prop("Letter", lab));
      const up = D?.views.find(x => x.id === v.parent);
      if (up) s.append(el("p", "Taken from the " + VIEW_LABELS[up.type].toLowerCase() + (up.side ? " (" + up.side.toLowerCase() + ")" : "") + "; it follows the board.", "drawing-hint"));
      if (v.type === "detail") num("Radius (mm)", v.radius, .5, r => run([{op: "set_view", id: v.id, radius: Math.max(.1, r)}]));
      if (v.type === "section") {
        const z = selectOf([1, 2, 3, 4, 5, 8, 10].map(k => [String(k), k === 1 ? "True scale" : "×" + k]), String(v.options?.zscale || 1), "Vertical scale");
        if (![1, 2, 3, 4, 5, 8, 10].includes(v.options?.zscale || 1)) z.add(new Option("×" + v.options.zscale, String(v.options.zscale)), 0), z.value = String(v.options.zscale);
        z.onchange = () => run([{op: "set_view", id: v.id, options: {zscale: +z.value}}]);
        s.append(prop("Vertical scale", z));
      }
    }
    if (V().BOARD_TYPES.has(v.type)) {
      const br = v.options?.breaks || [];
      if (br.length) {
        s.append(el("p", br.length + " break" + (br.length === 1 ? "" : "s") + ": " + br.map(b => b.axis.toUpperCase() + " " + b.from.toFixed(1) + "–" + b.to.toFixed(1) + " mm").join(", "), "drawing-hint"));
        s.append(button("Remove Breaks", () => run([{op: "set_view", id: v.id, options: {breaks: []}}], "Break lines removed.")));
      }
      s.append(button("Add Break…", () => { state.sel = {kind: "view", id: v.id}; startTool("drawing-break"); if (state.pending) { state.pending.view = v.id; state.pending.sheet = v.sheet; } }));
    }
    const checks = {board: [["drillSymbols", "Drill symbols", true], ["caption", "Caption", true]], assembly: [["designators", "Designators", true], ["values", "Values", false], ["pads", "Pads", true], ["caption", "Caption", true]],
      isometric: [["caption", "Caption", true]], "drill-table": [["layerPairs", "Show layer pairs", false]], "layer-stack": [["overlay", "Overlay layers", false]],
      "stackup-legend": [["spans", "Via / backdrill spans", true], ["mil", "Show mil", false], ["overlay", "Overlay layers", false]],
      notes: [["flex", "Flex fabrication notes", false]], section: [["caption", "Caption", true]], detail: [["caption", "Caption", true]]}[v.type] || [];
    for (const [k, label, def] of checks) {
      const c = el("input"); c.type = "checkbox"; c.checked = v.options?.[k] ?? def; c.setAttribute("aria-label", label);
      c.onchange = () => run([{op: "set_view", id: v.id, options: {[k]: c.checked}}]);
      s.append(prop(label, c));
    }
    if (v.type === "bom") num("Rows", v.options?.rows || 40, 1, n => run([{op: "set_view", id: v.id, options: {rows: n}}]),"ea");
    if (v.type === "notes") num("Width (mm)", v.options?.width || 130, 5, n => run([{op: "set_view", id: v.id, options: {width: n}}]));
    s.append(button("Remove View", () => removeSelection(), "drawing-remove"));
  }
  function inspectDimension(section, m, ctx) {
    if (!m) return;
    if (V().newerDimension?.(m)) { section("Dimension from a newer version").append(el("p", "A newer Waffle made this dimension. This version can't draw or edit it, and keeps it unchanged when you save.", "drawing-hint")); return; }
    const s = section(m.type[0].toUpperCase() + m.type.slice(1) + " dimension");
    let r = null; try { r = V().measure(m, ctx); } catch { r = null; }
    s.append(el("p", r ? "Value: " + (Array.isArray(r.value) ? r.value.map(v => v.toFixed(m.precision ?? 2)).join(", ") : (r.value ?? 0).toFixed(m.precision ?? 2)) + " mm" + (r.ok ? "" : " (feature gone: last position)") : "Its view or features are gone.", "drawing-hint"));
    const prec = selectOf([0, 1, 2, 3, 4].map(n => [String(n), n + " decimals"]), String(m.precision ?? 2), "Precision");
    prec.onchange = () => run([{op: "set_dimension", id: m.id, precision: +prec.value}]);
    s.append(prop("Precision", prec));
    const t = el("input"); t.value = m.text || ""; t.placeholder = "<> is the value, e.g. <> ±0.1"; t.setAttribute("aria-label", "Text");
    t.onchange = () => run([{op: "set_dimension", id: m.id, text: t.value}]);
    s.append(prop("Text", t));
    if (m.type === "radial") {
      const k = selectOf([["diameter", "Diameter (⌀)"], ["radius", "Radius (R)"]], m.kind, "Kind");
      k.onchange = () => run([{op: "set_dimension", id: m.id, kind: k.value}]);
      s.append(prop("Kind", k));
    }
    s.append(button("Remove Dimension", () => removeSelection(), "drawing-remove"));
  }
  function inspectCallout(section, c, D) {
    if (!c) return;
    const s = section("Callout"), n = D.notes.findIndex(x => x.id === c.note);
    const note = selectOf(D.notes.map((x, i) => [x.id, (i + 1) + ". " + x.text.slice(0, 40)]), c.note, "Note");
    note.onchange = () => update("callouts", c.id, {note: note.value});
    s.append(prop("Note", note), el("p", n >= 0 ? D.notes[n].text : "", "drawing-hint"));
    s.append(button("Remove Callout", () => removeSelection(), "drawing-remove"));
  }
  function inspectText(section, t) {
    if (!t) return;
    const s = section("Text");
    const area = el("textarea"); area.value = t.text; area.rows = 3; area.setAttribute("aria-label", "Text");
    area.onchange = () => { if (area.value.trim()) run([{op: "set_text", id: t.id, text: area.value}]); };
    s.append(prop("Text", area));
    const size = selectOf([1.8, 2.5, 3.5, 5, 7, 10].map(v => [String(v), v + " mm"]), String(t.height || 2.5), "Height");
    if (![1.8, 2.5, 3.5, 5, 7, 10].includes(t.height || 2.5)) size.add(new Option(t.height + " mm", String(t.height)), 0), size.value = String(t.height);
    size.onchange = () => run([{op: "set_text", id: t.id, height: +size.value}]);
    const ang = selectOf([0, 90, 180, 270].map(v => [String(v), v + "°"]), String(t.angle || 0), "Angle");
    if (![0, 90, 180, 270].includes(t.angle || 0)) ang.add(new Option(t.angle + "°", String(t.angle)), 0), ang.value = String(t.angle);
    ang.onchange = () => run([{op: "set_text", id: t.id, angle: +ang.value}]);
    const bold = el("input"); bold.type = "checkbox"; bold.checked = !!t.bold; bold.setAttribute("aria-label", "Bold");
    bold.onchange = () => run([{op: "set_text", id: t.id, bold: bold.checked}]);
    s.append(prop("Height", size), prop("Angle", ang), prop("Bold", bold), button("Remove Text", () => removeSelection(), "drawing-remove"));
  }
  function inspectLine(section, l) {
    if (!l) return;
    const s = section("Line");
    const w = selectOf(WEIGHTS.map(k => [k, k[0].toUpperCase() + k.slice(1) + " (" + V().WEIGHTS[k] + " mm)"]), l.weight, "Weight");
    w.onchange = () => run([{op: "set_line", id: l.id, weight: w.value}]);
    const st = selectOf(STYLES.map(k => [k, k[0].toUpperCase() + k.slice(1)]), l.style, "Style");
    st.onchange = () => run([{op: "set_line", id: l.id, style: st.value}]);
    s.append(prop("Weight", w), prop("Style", st), el("p", l.points.length + " points", "drawing-hint"), button("Remove Line", () => removeSelection(), "drawing-remove"));
  }

  // ---------------------------------------------------------------- install
  function install() {
    const N = globalThis.WaffleNavCommon;
    N?.menuItem?.("place", "drawing-view", "Drawing view…", {scope: "drawing"});
    N?.menuItem?.("place", "drawing-section", "Section view", {scope: "drawing", after: "drawing-view"});
    N?.menuItem?.("place", "drawing-detail", "Detail view", {scope: "drawing", after: "drawing-section"});
    N?.menuItem?.("place", "drawing-break", "Break lines", {scope: "drawing", after: "drawing-detail"});
    N?.menuItem?.("place", "drawing-dim-linear", "Linear dimension", {scope: "drawing", after: "drawing-break"});
    N?.menuItem?.("place", "drawing-dim-radial", "Radial dimension", {scope: "drawing", after: "drawing-dim-linear"});
    N?.menuItem?.("place", "drawing-dim-ordinate", "Ordinate dimension", {scope: "drawing", after: "drawing-dim-radial"});
    N?.menuItem?.("place", "drawing-callout", "Note callout", {scope: "drawing", after: "drawing-dim-ordinate"});
    N?.menuItem?.("place", "drawing-table", "Table…", {scope: "drawing", after: "drawing-callout"});
    N?.menuItem?.("place", "drawing-text", "Text", {scope: "drawing", after: "drawing-table"});
    N?.menuItem?.("place", "drawing-line", "Line", {scope: "drawing", after: "drawing-text"});
    N?.menuItem?.("place", "drawing-sheet", "Drawing sheet", {scope: "drawing", after: "drawing-line"});
    N?.menuItem?.("place", "drawing-title-block", "Edit title block…", {scope: "drawing", after: "drawing-sheet"});
    N?.menuItem?.("place", "drawing-templates", "Sheet templates…", {scope: "drawing", after: "drawing-title-block"});
    N?.menuItem?.("file", "drawing-export-svg", "Drawing SVG…", {after: "export-pdf", scope: "drawing"});
    N?.ready?.(host => {
      H = host;
      host.addLiveTool?.(live);
      host.registerAction("add-drawing", () => addDrawing(host));
      host.registerAction("drawing-view", () => addView(host));
      host.registerAction("drawing-table", () => addView(host, null, true));
      host.registerAction("drawing-title-block", () => globalThis.WaffleDrawingTitleBlockUI?.openTitleBlockEditor?.(host));
      host.registerAction("drawing-templates", () => globalThis.WaffleDrawingTitleBlockUI?.openTemplatesDialog?.(host));
      host.registerAction("drawing-export-svg", () => downloadSVG(host));
      for (const a of Object.keys(TOOLS)) host.registerAction(a, () => startTool(a));
      host.registerAction("drawing-sheet", () => { if (!liveDoc()) { host.info("Open a drawing first: Project › Add drawing…"); return; } run([{op: "add_sheet"}], "Sheet added."); });
      host.addRenderer?.((d, info) => d?.kind === "drawing" && info?.active ? {overlay: (c, env) => paintScreen(c, d, env)} : null);
      host.on?.("document", () => { endDrag(true);state.sel = null; state.tool = null; state.pending = null; state.flash = null; shell(); });
      host.on?.("change", shell);
      // The editor rewrites the status-bar kind, the tool readout and tab icons on refresh: keep the
      // drawing's own (a microtask after each rewrite, only while a drawing is open).
      const watch = new MutationObserver(() => { if (!shellBusy) queueMicrotask(shell); });
      for (const id of ["doc-kind", "tool-value"]) { const n = document.getElementById(id); if (n) watch.observe(n, {childList: true, characterData: true, subtree: true}); }
      const tabs = document.querySelector('[role="tablist"]');
      if (tabs) watch.observe(tabs, {subtree: true, attributes: true, attributeFilter: ["href", "data-kind"], childList: true});
      new MutationObserver(() => { accent = null; }).observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme", "style", "class", "data-motion"]});
      // A drawing open before this module loaded: show it now.
      if (liveDoc()) refreshInspector();
      shell();
    });
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointermove", e => {
      if (!state.drag && !state.tool) return;
      const d = liveDoc();
      if (!d) return;
      if (state.drag) { if(state.drag.pointerId===e.pointerId)dragTo(pointerSheet(e, d), e, d); return; }
      if (e.target === H.canvas?.()) { hover(pointerSheet(e, d), e); H.redraw(); }
    }, true);
    document.addEventListener("pointerup", e => { if (state.drag?.pointerId===e.pointerId) { e.stopPropagation(); endDrag(); } }, true);
    const cancelPointer=e=>{if(state.drag?.pointerId===e.pointerId)endDrag(true);};
    document.addEventListener("pointercancel",cancelPointer,true);
    document.addEventListener("lostpointercapture",cancelPointer,true);
    document.addEventListener("dblclick", e => {
      if (e.target !== H?.canvas?.()) return;
      if (state.tool === "ordinate" && state.pending?.points.length > 1) { e.preventDefault(); e.stopPropagation(); state.pending.ready = true; H.info("Click where the ordinate line goes."); }
      else if (state.tool === "line") { e.preventDefault(); e.stopPropagation(); if (state.pending?.points.length >= 2) { commitLine(); H.redraw(); } }
      else if (!state.tool && state.sel?.kind === "text") { const t = liveDoc()?.drawing.texts.find(x => x.id === state.sel.id); if (t) { e.preventDefault(); e.stopPropagation(); textDialog(H, null, t); } }
    }, true);
    document.addEventListener("keydown", onKey, true);
  }
  if (hasDOM()) install();

  return Object.freeze({inspect, inputAt, selectIds, selection:() => state.sel ? [state.sel.id] : [], placeAt(kind, op, point) {
      const doc = liveDoc(), at = doc && locate(doc.drawing, point);
      if (!at) { H?.info("Choose a point on a drawing sheet."); return; }
      if (TOOLS[op]) {
        startTool(op);
        if (state.tool === TOOLS[op][0]) toolClick({...at, tol: Math.max(.8, 6 / H.view().scale())}, {});
        H.redraw();
      } else {
        return place(kind, [{...op, sheet: at.sheet.id, x: at.p[0], y: at.p[1]}]);
      }
    }, toolGroups: GROUPS, open: host => addDrawing(host || H),
    openTitleBlockEditor: host => globalThis.WaffleDrawingTitleBlockUI?.openTitleBlockEditor?.(host || H),
    openTemplatesDialog: host => globalThis.WaffleDrawingTitleBlockUI?.openTemplatesDialog?.(host || H)});
})();
