"use strict";
// @ts-ignore CommonJS entry point. Browser loaders declare these files.
if (typeof module!=="undefined" && typeof require==="function") {
  if (!globalThis.WaffleQuery) require("./query.js");
  if (!globalThis.WaffleQueryComplete) require("./query-complete.js");
}
// The Filter panel (Panels › Filter, F12), the filter it applies to the canvas, and the rules editor's "Custom query"
// scope field. The query language and its evaluation are the engine, query.js (WaffleQuery); this module is the UI:
// it loads on demand and needs WaffleQuery (app/lazy.js).
//   WaffleQueryView.toggle(), apply(text, modes), applyIds(docId, ids, subs, modes), clear(), scopeField({...}).
globalThis.WaffleQueryView = (() => {
  const A = () => globalThis.Waffle;
  const D = globalThis.WaffleDesignQueryContext, I = globalThis.WaffleDesignQueryIndex;
  const X = globalThis.WaffleQueryExchange, Q = globalThis.WaffleDesignQuery;
  const {quote} = X.reader;
  const {check, context, run, runIndexed, fromItem, layerKey, displayName, queryContext, suggestionsOf, shapeOf, subShape,
    limits:{length:MAX_LENGTH}} = globalThis.WaffleQuery;

  // The shapes of an applied set kept by object, for an overlay that follows edits: an edit reshapes
  // the objects it changed and nothing else. The shapes are kept in groups of GROUP, each with its own
  // paths, made again only for a group whose shapes changed: what an edit costs is the objects it
  // changed and the groups they are in, not the set. Keys: an object's id, and a part's pins or pads
  // under its id in subs (ownerId -> [sub, ...]).
  const GROUP = 128;
  function marks() {
    const own = new Map(), subs = new Map(), groups = [];
    let open = null;
    const M = {groups, subs, version:0, size:0,
      // A key's shape now (null: none). A shape that is not finite is not drawn.
      put(key, shape) {
        const was = own.get(key);
        if (was) {own.delete(key); was.g.shapes.delete(was); was.g.paths = undefined; M.size--; if (was.g.shapes.size < GROUP) open = was.g;}
        if (shape?.box?.every(Number.isFinite)) {
          if (!open || open.shapes.size >= GROUP) {open = groups.find(g => g.shapes.size < GROUP) || null; if (!open) groups.push(open = {shapes:new Set(), paths:undefined});}
          // (a shape is made for its key alone and names its group)
          shape.g = open; open.shapes.add(shape); open.paths = undefined; own.set(key, shape); M.size++;
        }
        if (was || shape) M.version++;
      },
      // A part's pins or pads, in place of those it had.
      sub(doc, id, list) {
        for (const s of subs.get(id) || []) M.put(s, null);
        if (list?.length) {subs.set(id, list); for (const s of list) M.put(s, subShape(doc, s));}
        else subs.delete(id);
      },
      // The groups with their paths ({fill, strokes}), each made again only after its shapes changed.
      drawn() {
        if (typeof Path2D === "undefined") return [];
        const out = [];
        for (const g of groups) {
          if (g.paths === undefined) {
            const lines = [], boxes = [];
            for (const e of g.shapes) if (e.line) lines.push(e.line); else boxes.push(e.box);
            g.paths = g.shapes.size ? paths({lines, boxes}) : null;
          }
          if (g.paths) out.push(g.paths);
        }
        return out;
      },
      // The box of every shape, or null.
      box() {
        let b = null;
        for (const g of groups) for (const e of g.shapes) {const x = e.box; b = b ? [Math.min(b[0], x[0]), Math.min(b[1], x[1]), Math.max(b[2], x[2]), Math.max(b[3], x[3])] : x.slice();}
        return b;
      },
      // Every shape, for a comparison with shapesOf: {lines, boxes}.
      shapes() {
        const lines = [], boxes = [];
        for (const g of groups) for (const e of g.shapes) if (e.line) lines.push(e.line); else boxes.push(e.box);
        return {lines, boxes};
      }};
    return M;
  }
  // The objects of a document by id: the journal's projection while it has one (no list is read),
  // else an index of the list.
  function itemsById(doc) {
    const U = globalThis.WaffleJournal;
    const byId = !host?.drag?.()?.before && U?.documentItems?.(doc, host?.project?.())?.byId;
    if (byId) return byId;
    const m = new Map();
    for (const i of doc.items) m.set(i.id, i);
    return m;
  }
  // The kept shapes of an applied set, built afresh: every one of its objects that is on the
  // document, and its pins and pads.
  function keepShapes(st, doc, defs, byId = itemsById(doc)) {
    const m = marks(), subs = st.marks ? st.marks.subs : null;
    for (const id of st.ids) {const item = byId.get(id); if (item) m.put(id, shapeOf(doc, defs, item));}
    if (subs) for (const [id, list] of subs) m.sub(doc, id, list);
    st.marks = m; st.defs = defs;
    st.cursor = globalThis.WaffleEditSummary?.cursor?.(doc, {project:host?.project?.()}) || null;
  }
  // An applied set (without query text) after an edit: the objects of it the edit changed take their
  // shapes now (the change summary since the set's cursor, edit-summary.js); when the journal cannot
  // say, or the library changed (a part's outline is its footprint's), it is built afresh.
  let summaryAsked = false;
  function follow(st) {
    const doc = host.docById(st.docId);
    if (!doc) return;
    const E = globalThis.WaffleEditSummary, defs = host.defs();
    if (!E && !summaryAsked) {summaryAsked = true; globalThis.WaffleLazy?.need?.("WaffleEditSummary")?.catch?.(() => { /* silent: optional-cache */ });}
    const S = E && st.cursor && st.defs === defs ? E.of(doc, st.cursor, {project:host.project?.()}) : null;
    if (!S?.outside || S.outside.library) {keepShapes(st, doc, defs); return;}
    for (const [id, o] of S.objects) if (st.ids.has(id)) st.marks.put(id, o.live ? shapeOf(doc, defs, o.live) : null);
    st.cursor = S.cursor;
  }

  // ------------------------------------------------------------------ UI state and overlay
  // One applied filter at a time: {docId, ids:Set, subs, modes, shapes, text}.
  let host = null, applied = null, maskCanvas = null, maskKey = null, panel = null, ui = null, rerun = 0, applyController;
  function stopApply() {applyController?.abort();applyController=undefined;}
  const MODES_KEY = "atrium.query.modes.v1", HISTORY_KEY = "atrium.query.history.v1", FAV_KEY = "atrium.query.favourites.v1";
  const store = {
    get(k, d) {try {const v = JSON.parse(globalThis.localStorage?.getItem(k) || "null"); return v ?? d;} catch {return d;}},
    set(k, v) {try {globalThis.localStorage?.setItem(k, JSON.stringify(v));} catch {}}
  };
  const modes = Object.assign({select:true, zoom:true, mask:true, highlight:false}, store.get(MODES_KEY, {}));
  const strList = v => Array.isArray(v) ? v.filter(x => typeof x === "string" && x.length <= MAX_LENGTH).slice(0, 50) : [];
  let history = strList(store.get(HISTORY_KEY, [])), favourites = [];
  const sharedFavourites = globalThis.WaffleShared(FAV_KEY, {changed: () => paintLists(), text: () => JSON.stringify(favourites),
    read(text) {const v = JSON.parse(text || "[]"); if (!Array.isArray(v)) throw Error("These are not favourites."); favourites = strList(v);}});
  sharedFavourites.sync();

  function paths(shapes) {
    if (typeof Path2D === "undefined") return null;
    const fill = new Path2D(), byWidth = new Map();
    for (const b of shapes.boxes) fill.rect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
    for (const l of shapes.lines) {
      const k = Math.round(l.w * 100) / 100;
      if (!byWidth.has(k)) byWidth.set(k, new Path2D());
      const p = byWidth.get(k); p.moveTo(l.points[0][0], l.points[0][1]);
      for (let n = 1; n < l.points.length; n++) p.lineTo(l.points[n][0], l.points[n][1]);
    }
    return {fill, strokes:[...byWidth]};
  }
  function overlay(ctx, info) {
    const st = applied, drawn = st?.marks?.drawn() || [];
    if (!drawn.length) return;
    const scale = info.scale || 1;
    if (st.modes.mask && ctx.getTransform && typeof document !== "undefined") {
      const cv = ctx.canvas;
      if (!maskCanvas) maskCanvas = document.createElement("canvas");
      if (maskCanvas.width !== cv.width || maskCanvas.height !== cv.height) {maskCanvas.width = cv.width; maskCanvas.height = cv.height; maskKey = null;}
      // The mask is rebuilt only when the view, the canvas size or the matches change: frames that
      // redraw the same view (hover, marquee, router preview) reuse it.
      const t = ctx.getTransform(), key = [cv.width, cv.height, t.a, t.b, t.c, t.d, t.e, t.f, st.marks, st.marks.version, st.alpha, st.dim, scale];
      if (!maskKey || key.some((v, k) => v !== maskKey[k])) {
        const m = maskCanvas.getContext("2d");
        m.setTransform(1, 0, 0, 1, 0, 0); m.globalCompositeOperation = "source-over"; m.clearRect(0, 0, cv.width, cv.height);
        m.globalAlpha = st.alpha || .65; m.fillStyle = st.dim; m.fillRect(0, 0, cv.width, cv.height);
        m.setTransform(t); m.globalAlpha = 1; m.globalCompositeOperation = "destination-out";
        m.lineCap = "round"; m.lineJoin = "round";
        for (const g of drawn) {m.fill(g.fill); for (const [w, p] of g.strokes) {m.lineWidth = w + 2 / scale; m.stroke(p);}}
        m.globalCompositeOperation = "source-over";
        maskKey = key;
      }
      ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.drawImage(maskCanvas, 0, 0); ctx.restore();
    }
    if (st.modes.highlight || !st.modes.mask) {
      ctx.save(); ctx.strokeStyle = st.accent; ctx.lineCap = "round"; ctx.lineJoin = "round";
      ctx.globalAlpha = .9; ctx.lineWidth = 2 / scale;
      for (const g of drawn) ctx.stroke(g.fill);
      ctx.globalAlpha = .45;
      for (const g of drawn) for (const [w, p] of g.strokes) {ctx.lineWidth = w + 4 / scale; ctx.stroke(p);}
      ctx.restore();
    }
  }
  function colours(kind) {
    const PCB = globalThis.WafflePCBAppearance?.system, SCH = globalThis.WaffleSchAppearance;
    const base = String(kind === "pcb" ? PCB?.workspace || "#1e1e1e" : SCH?.workspace || "#f4f4f2");
    // Dim towards black on dark canvases and towards white on light ones.
    const m = /^#([0-9a-f]{6})$/i.exec(base), v = m ? parseInt(m[1], 16) : 0x1e1e1e;
    const light = (0.2126 * (v >> 16 & 255) + 0.7152 * (v >> 8 & 255) + 0.0722 * (v & 255)) > 140;
    return {dim:light ? "#ffffff" : "#000000", alpha:light ? .7 : .62, accent:PCB?.selection || "#4cc9f0"};
  }
  // Apply a set of matches to the editor (used by the Filter and Navigator panels). o.owner names who
  // applied it (amendIds); a set applied without query text follows edits (follow).
  function applyIds(docId, ids, subs = [], m = modes, o = {}) {
    if (!host) return null;
    const doc = host.docById(docId);
    if (!doc) return null;
    if (docId !== host.currentId() && !o.inOther) host.selectDocument(docId);
    const defs = host.defs(), byId = ids.length ? itemsById(doc) : null, c = colours(doc.kind), bySub = new Map();
    for (const s of subs) {const k = s.ownerId ?? s.part?.id ?? s.id; if (!bySub.has(k)) bySub.set(k, []); bySub.get(k).push(s);}
    const st = {docId, ids:new Set(ids), marks:{subs:bySub}, modes:{...m}, text:o.text || "", scope:o.scope && A().clone(o.scope), dim:c.dim, alpha:c.alpha,
      accent:c.accent, revision:host.revision(), owner:o.owner || null};
    keepShapes(st, doc, defs, byId);
    const box = st.marks.box();
    applied = (m.mask || m.highlight) && (ids.length || subs.length || o.scope) ? st : null;
    if (m.select && !o.inOther) host.select(byId ? ids.filter(id => byId.has(id)).slice(0, 50000) : []);
    if (m.zoom && box && !o.inOther) host.zoomTo(box);
    host.invalidate();
    return box;
  }
  // The set `owner` applied (applyIds o.owner), changed at the objects named: changes is a Map id ->
  // {in: whether the object is in the set now, subs: its pins or pads now (a part's), when given}. Each
  // named object takes its shape now; nothing else is read. false when the set applied now is not
  // that owner's (another was applied since, or none).
  function amendIds(owner, changes) {
    const st = applied, doc = st && owner && st.owner === owner && host?.docById(st.docId);
    if (!doc) return false;
    const defs = host.defs(), byId = changes.size ? itemsById(doc) : null;
    for (const [id, c] of changes) {
      if (c.in) {st.ids.add(id); const item = byId.get(id); st.marks.put(id, item ? shapeOf(doc, defs, item) : null);}
      else if (st.ids.delete(id)) st.marks.put(id, null);
      if (c.subs) st.marks.sub(doc, id, c.subs);
    }
    host.invalidate();
    return true;
  }
  const subsOf = st => [...st.marks.subs.values()].flat();
  function apply(text, m = modes, o = {}) {
    if (!host) return null;
    if (!o.quiet) host.putMoveBack?.();
    const doc = host.doc();
    if (doc.kind === "panel") {host.info("The Filter panel works on schematics and boards."); return null;}
    const started = Date.now();
    const r = run(host.project(), doc, text, {defs:host.defs(), revision:host.revision(), timeLimit:o.timeLimit ?? 3000,suggestions:!o.quiet && !!ui && !panel?.hidden});
    stopApply();
    return applyResult(doc,text,r,m,o,started);
  }
  async function applyIndexed(text,m = modes,o = {}) {
    if (!host) return null;
    stopApply();
    const controller=applyController=new AbortController();
    let off;
    try {
      if (!o.quiet) host.putMoveBack?.();
      else if (host.drag?.()?.before) {
        if (!host.afterWorkspaceGesture) return null;
        await host.afterWorkspaceGesture(() => {});
        if (controller.signal.aborted || o.isCurrent?.() === false) return null;
      }
      const doc=host.doc(),project=host.project(),revision=host.revision(),started=Date.now();
      if (doc.kind === "panel") {host.info("The Filter panel works on schematics and boards.");return null;}
      let moved=false;
      off=host.on?.("move-end",changed=>{moved ||= changed;});
      const isCurrent=()=>!controller.signal.aborted && !moved && !host.drag?.()?.before && project===host.project() && doc===host.doc() &&
        revision===host.revision() && (o.isCurrent?.() ?? true);
      const r=await runIndexed(project,doc,text,{defs:host.defs(),revision,signal:controller.signal,isCurrent,
        timeLimit:o.timeLimit ?? 3000,suggestions:o.suggestions});
      if(r.kind==="net" && r.count && !globalThis.WaffleCounterparts && isCurrent())
        await globalThis.WaffleLazy.need("WaffleCounterparts");
      if(!isCurrent())return null;
      if(r.ok && (r.complete || r.count))applyResult(doc,text,r,m,o,started);
      return r;
    } catch (error) {
      return !controller.signal.aborted && !host.drag?.()?.before && (o.isCurrent?.() ?? true)
        ? {ok:false,diagnostics:[{message:error.message,span:[0,text.length]}]} : null;
    } finally {
      off?.();
      if(applyController===controller)applyController=undefined;
    }
  }
  function applyResult(doc,text,r,m,o,started) {
    const nets = r.kind==="net" && globalThis.WaffleCounterparts?.netObjectsBatch(doc,host.defs(),
      r.ids.map(id=>id.slice(4)),{project:host.project(),terminals:true,revisionHost:host});
    const members = nets ? [...nets.values()] : null;
    applyIds(doc.id,members ? [...new Set(members.flatMap(row=>row.ids))] : r.ids,
      members ? members.flatMap(row=>row.subs) : r.subs,m,{text,scope:o.scope});
    if (!o.quiet) {
      remember(text);
      host.info("Filter: " + r.count + " object" + (r.count === 1 ? "" : "s") + (r.subs.length ? " (" + (doc.kind === "pcb" ? WaffleI18n.plural(r.subs.length, "pad") : WaffleI18n.plural(r.subs.length, "pin")) + ")" : "") + " · " + (Date.now() - started) + " ms" + (r.unknown ? " · "+r.unknown+" unavailable" : "") + (r.truncated ? " · stopped early" : ""));
    }
    return r;
  }
  // Shift+C (and the Clear button) also clears the net highlight, as Altium's Clear Filter
  // does. host.clearHighlight comes from the editor; older hosts fall back to setHighlight("").
  function clear(quiet) {
    stopApply();
    const had = !!applied;
    applied = null;
    // Release the full-canvas mask bitmap and the paths its key holds.
    maskKey = null; if (maskCanvas) maskCanvas.width = maskCanvas.height = 1;
    let lit = false;
    if (host && !quiet) {
      try {
        lit = !!(typeof host.highlight === "function" && host.highlight());
        if (typeof host.clearHighlight === "function") {const r = host.clearHighlight(); if (r === true) lit = true;}
        else if (lit && typeof host.setHighlight === "function") host.setHighlight("");
      } catch {/* the highlight is the editor's; a failing host leaves it as it is */}
    }
    if (host) {host.invalidate(); if (!quiet) host.info(had && lit ? "Filter and net highlight cleared" : had ? "Filter cleared" : lit ? "Net highlight cleared" : "No filter to clear");}
    if (ui) ui.count.textContent = "";
  }
  function remember(text) {
    const t = text.trim(); if (!t) return;
    history = [t, ...history.filter(h => h !== t)].slice(0, 25); store.set(HISTORY_KEY, history); paintLists();
  }
  function toggleFavourite(text) {
    const t = String(text || "").trim(); if (!t) return;
    const drop = favourites.includes(t);
    sharedFavourites.change(() => {const rest = favourites.filter(f => f !== t); favourites = drop ? rest : [t, ...rest].slice(0, 50);}); paintLists();
  }

  // ------------------------------------------------------------------ Filter panel
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const button = (text, fn, cls, title) => {const b = el("button", text, cls); b.type = "button"; b.onclick = fn; if (title) b.title = title; return b;};
  function insert(text) {
    const box = ui.input, s = box.selectionStart ?? box.value.length, e = box.selectionEnd ?? s;
    const before = box.value.slice(0, s), after = box.value.slice(e);
    const pad = before && !/[\s(]$/.test(before) ? " " : "", pad2 = after && !/^[\s)]/.test(after) ? " " : "";
    box.value = before + pad + text + pad2 + after;
    const at = (before + pad + text).length; box.focus(); box.setSelectionRange?.(at, at); validate();
  }
  function validate() {
    const t = ui.input.value;
    if (!t.trim()) {ui.error.textContent = ""; ui.input.removeAttribute("aria-invalid"); ui.compilation=null; ui.fieldHints?.update({hints:[],diagnostics:[]}); return false;}
    const current=host?.doc?.(), c=current && context(host.project?.(),current,{defs:host.defs?.(),revision:host.revision?.()});
    const r=check(t,c), published=ui.published;
    if(published && published.source===t && published.project===host.project() && published.doc===current && published.revision===host.revision()){
      r.hints=[...(r.hints || []),...published.hints];
    }
    ui.compilation=r;
    ui.fieldHints?.update(r,{kind:r.plan?.kind || "object"});
    if (!r.ok) {
      ui.error.textContent = r.error + (r.at >= 0 ? " (at " + (r.at + 1) + ")" : "");
      ui.error.dataset.tone = "danger";
      ui.input.setAttribute("aria-invalid", "true");
    } else {
      ui.input.removeAttribute("aria-invalid");
      const lint = globalThis.WaffleQueryLint?.lint?.(t, {project:host.project?.(), doc:current, revision:host.revision?.(), compiled:r, context:"read"});
      const warn = lint?.issues?.find(i => i.severity === "warning" || i.severity === "info");
      ui.error.textContent = warn ? warn.message : "";
      if (warn) ui.error.dataset.tone = warn.severity === "warning" ? "warning" : "info";
      else delete ui.error.dataset.tone;
    }
    return r.ok;
  }
  function namesFor(kind) {
    const d = host.doc(), defs = host.defs(), out = new Set();
    if (kind === "net") {
      if (d.kind === "pcb") {for (const i of d.items) {if (i.net) out.add(i.net); if (i.pinNets) for (const v of Object.values(i.pinNets)) if (v) out.add(v);}}
      // A sheet's nets as the owner names them (c.schNets, compiled): those of its pins, wires and net tags.
      else {const n = context(host.project(), d, {defs, revision:host.revision()}).schNets(); for (const m of [n?.byPin, n?.byWire, n?.byTag]) for (const v of m?.values() || []) if (v) out.add(v);}
    } else if (kind === "component") {for (const i of d.items) if (i.kind === "part" && i.ref) out.add(i.ref);}
    else if (kind === "layer") {for (const l of host.copperLayers?.() || []) out.add(l); for (const i of d.items) if (i.layer) out.add(i.layer);}
    else if (kind === "netclass") {const board = A().currentBoard(host.project(), d); try {for (const k of Object.keys(globalThis.WaffleRules?.netClasses?.(board, {project:host.project()}) || (board?.rules?.version === 2 ? board.rules.netClasses : null) || {})) out.add(k);} catch {}}
    else if (kind === "componentclass") {const board = A().currentBoard(host.project(), d); try {if (board && globalThis.WaffleComponentClasses) for (const k of WaffleComponentClasses.map(board, host.project()).keys()) out.add(k);} catch {}}
    return [...out].sort((a, b) => String(a).localeCompare(String(b), undefined, {numeric:true})).slice(0, 5000);
  }
  function paintLists() {
    if (!ui) return;
    const fill = (sel, list, label) => {sel.replaceChildren(new Option(label + " (" + list.length + ")", "")); for (const t of list) sel.add(new Option(t.length > 80 ? t.slice(0, 77) + "…" : t, t)); sel.value = "";};
    fill(ui.history, history, "History"); fill(ui.favs, favourites, "Favourites");
    ui.star.setAttribute("aria-pressed", String(favourites.includes(ui.input.value.trim())));
  }
  function build() {
    const nav = document.getElementById("navigator");
    if (!nav) return false;
    panel = el("section", null, "panel panel-query"); panel.setAttribute("aria-labelledby", "query-heading"); panel.hidden = true;
    const head = el("header", null, "pane-heading"), h2 = el("h2", "Filter"); h2.id = "query-heading";
    head.append(h2, button("×", () => toggle(false), "ui-close query-close", "Close filter panel"));
    const input = el("textarea", null, "query-input ui-field"); input.rows = 3; input.spellcheck = false; input.maxLength = MAX_LENGTH;
    input.placeholder = "IsTrack And OnLayer('Top') And Width < 0.2mm"; input.setAttribute("aria-label", "Query expression");
    const error = el("div", null, "query-error"); error.setAttribute("role", "status"); error.id = "query-error"; input.setAttribute("aria-describedby", error.id);
    let t = 0; input.oninput = () => {stopApply();ui.published=null;ui.fieldHints?.update({hints:[],diagnostics:[]});clearTimeout(t); t = setTimeout(validate, 120); ui.star.setAttribute("aria-pressed", String(favourites.includes(input.value.trim())));};
    input.addEventListener("keydown", e => {
      if (ui?.completer?.isOpen?.()) { e.stopPropagation(); return; }
      if (e.key === "Enter" && !e.shiftKey) {e.preventDefault(); run_();}
      else if (e.key === "Escape") {e.preventDefault(); clear(); host.canvas()?.focus();}
      e.stopPropagation();
    });
    async function run_() {
      clearTimeout(t);
      const source=input.value, project=host.project(), doc=host.doc();
      if(!source.trim()){validate();host.info("Type a query, for example IsVia And HoleSize > 0.3mm");return;}
      const r=await applyIndexed(source,modes,{suggestions:true,isCurrent:()=>source===input.value && !panel.hidden});
      if(!r)return;
      if(!r.ok){ui.error.textContent=r.diagnostics[0]?.message || Q.unavailable();input.setAttribute("aria-invalid","true");
        ui.fieldHints?.update(r);return;}
      validate();
      if (modes.select && r.complete && !r.subs.length && r.ids.length <= 200)
        globalThis.WaffleMacros?.recordCurrent("butter.query.search",
          {source:r.source, documentId:doc.id, limit:200}, {complete:true, count:r.ids.length}, "read", true);
      ui.count.textContent=r.truncated && !r.count ? "Stopped early" :
        r.count+" matched"+(r.unknown ? " · "+r.unknown+" unavailable" : "")+(r.truncated ? " · stopped early" : "");
      if (r.diagnostics.length) ui.error.textContent=r.diagnostics[0].message;
      ui.published={source,project,doc,revision:host.revision(),hints:r.suggestions || []};
      const compiled={...ui.compilation,hints:[...(r.hints || []),...ui.published.hints]};
      ui.compilation=compiled;
      ui.fieldHints?.update(compiled,{kind:compiled.plan?.kind || "object"});
    }
    const U = WaffleUIKit;
    const applyBtn = U.button("Apply", {variant:"primary", size:"sm", run:run_});
    const clearBtn = U.button("Clear", {variant:"quiet", size:"sm", run:() => clear()});
    const star = U.button("Favourite", {variant:"quiet", size:"sm", pressed:false, run:() => toggleFavourite(input.value), title:"Add to or remove from favourites"});
    const status = U.statusLine(""), count = status.querySelector(".ui-status-text");
    const modeRow = U.chips([["select", "Select", "Select the matching objects"], ["zoom", "Zoom", "Zoom to the matching objects"], ["mask", "Mask", "Dim everything else"], ["highlight", "Highlight", "Outline the matching objects"]]
      .map(([k, label, tip]) => U.chip(label, {pressed:!!modes[k], title:tip, onToggle:on => {
        modes[k] = on; store.set(MODES_KEY, modes);
        if (applied) {applied.modes[k] = on; if (!applied.modes.mask && !applied.modes.highlight) clear(true); else host.invalidate();}
      }})), "On apply");
    // Query helper: press a term to insert it into the expression.
    const term = (text, ins = text, title) => U.button(text, {size:"sm", run:() => insert(ins), title:title || "Insert " + ins});
    const terms = U.chips([...["IsTrack", "IsVia", "IsPad", "IsComponent", "IsPolygon", "IsWire", "IsNetLabel", "IsPort", "And", "Or", "Not", "(", ")"].map(k => term(k)),
      ...[["Width <", "Width < 0.2mm"], ["HoleSize >", "HoleSize > 0.3mm"], ["Comment Like", "Comment Like '10k*'"]].map(([k, ins]) => term(k, ins))], "Query terms");
    const what = U.select([["net", "InNet"], ["netclass", "InNetClass"], ["component", "InComponent"], ["componentclass", "InComponentClass"], ["layer", "OnLayer"]], {label:"Query helper function"});
    const which = U.select([], {label:"Query helper value"});
    const fillWhich = () => {which.replaceChildren(); const list = namesFor(what.value); if (!list.length) which.add(new Option("(none)", "")); for (const v of list) which.add(new Option(what.value === "layer" ? displayName(v) : v, v));};
    what.onchange = fillWhich; which.onfocus = () => {if (which.options.length <= 1) fillWhich();};
    const add = U.button("Insert", {variant:"quiet", size:"sm", run:() => {if (!which.value) return; insert({net:"InNet", netclass:"InNetClass", component:"InComponent", componentclass:"InComponentClass", layer:"OnLayer"}[what.value] + "(" + quote(which.value) + ")");}});
    const fromSel = U.button("From selection", {variant:"quiet", size:"sm", title:"Build a query from the selected object", run:() => {
      const d = host.doc(), id = host.selection()[0], item = id && d.items.find(i => i.id === id);
      if (!item) {host.info("Select an object first."); return;}
      input.value = fromItem(d, item, {project:host.project(), defs:host.defs(), revision:host.revision()}); validate(); input.focus();
    }});
    const helper = U.section("Query helper", {collapsible:true}, terms, U.chips([what, which, add, fromSel], "Insert a function"));
    const historySel = U.select([], {label:"Query history"}), favSel = U.select([], {label:"Favourite queries"});
    for (const sel of [historySel, favSel]) sel.onchange = () => {if (sel.value) {input.value = sel.value; validate(); run_();} sel.value = "";};
    const lists = el("div", null, "query-lists");
    lists.append(historySel, favSel);
    const help = el("p", null, "query-help"), C = globalThis.WaffleNavCommon, K = globalThis.WaffleKeymap;
    C.shortcutTitle(applyBtn, "Apply the query", "Enter");
    function refreshShortcuts() {
      const key = K?.hintKey("query-clear", host.doc().kind);
      C.shortcutTitle(clearBtn, "Clear the filter", key);
      help.replaceChildren("Examples: IsVia And HoleSize > 0.3mm · InNet('GND') · Comment Like '10k*' · Not OnLayer('Top'). ",
        WaffleShortcut.render("Enter", {variant:"inline-keycap"}), " applies, ", WaffleShortcut.render("Escape", {variant:"inline-keycap"}));
      if (key) help.append(" or ", WaffleShortcut.render(key, {variant:"inline-keycap"}));
      help.append(" clears.");
    }
    refreshShortcuts(); K?.onChange(refreshShortcuts); host.on("document", refreshShortcuts);
    const inputWrap = el("div", null, "query-input-wrap");
    // The expression's caption sits over it, its examples under it.
    inputWrap.append(input, error, help);
    const expression = U.propRow("Query expression", inputWrap, {stacked:true});
    const body = el("div", null, "ui-panel-body");
    body.append(expression, U.propRow("On apply", modeRow), helper, lists);
    panel.append(head, U.toolbar([applyBtn, clearBtn, status, "->", star], {label:"Filter"}), body);
    nav.append(panel);
    const completer = globalThis.WaffleQueryComplete?.attach?.(input, {
      container: inputWrap,
      project: () => host?.project?.(),
      label: "Filter query suggestions",
      onAccept: () => { validate(); }
    }) || null;
    ui = {input, error, count, star, history:historySel, favs:favSel, which, what, fillWhich, completer};
    const attachHints=()=>{
      if (!ui.fieldHints && globalThis.WaffleQueryFieldUI) {
        ui.fieldHints=WaffleQueryFieldUI.attach(input,{project:()=>host.project(),host,changed:validate,
          context:()=>({kind:ui.compilation?.plan?.kind || "object"}),result:()=>ui.compilation});
        if (ui.compilation) ui.fieldHints.update(ui.compilation,{kind:ui.compilation.plan?.kind || "object"});
      }
    };
    if (globalThis.WaffleQueryFieldUI) attachHints();
    else globalThis.WaffleLazy?.need("WaffleQueryFieldUI").then(attachHints).catch(()=>{});
    paintLists();
    return true;
  }
  function toggle(show, focusMoved = host?.watchFocus()) {
    // The panel is built from the UI kit, which is prefetched at idle; the first open waits for it if it is not.
    if (!panel && !globalThis.WaffleUIKit) {WaffleLazy.need("WaffleUIKit").then(() => toggle(show, focusMoved), e => host?.info(e.message)); return;}
    if (!panel && !build()) return;
    const on = show ?? panel.hidden;
    if (!on) stopApply();
    panel.hidden = !on;
    document.body.classList.remove("hide-left");
    globalThis.WaffleNavCommon?.setChecked("query-panel", on);
    if (on) {ui.fillWhich(); if (!focusMoved?.()) ui.input.focus({preventScroll:true}); host?.info("Filter panel: type a query and press " + (globalThis.WaffleKeymap?.display("Enter") || "Enter"));}
    else host?.canvas()?.focus();
  }
  function attach(h) {
    host = h;
    host.registerAction("query-panel", () => toggle());
    host.registerAction("query-clear", () => clear());
    host.addRenderer(d => applied && d.id === applied.docId ? {overlay} : null);
    // The filter follows edits: re-run it (debounced) so masks match the changed design. A set applied
    // without query text keeps its objects and follows what the edit changed of them.
    host.on("change", () => {
      stopApply();
      if(ui?.published){ui.published=null;if(!panel?.hidden)validate();}
      if (!applied?.text) {if (applied) follow(applied); return;}
      clearTimeout(rerun);
      rerun = setTimeout(() => {
        const previous=applied;
        if(applyController || !previous?.text || previous.docId!==host.currentId())return;
        void applyIndexed(previous.text,{...previous.modes,select:false,zoom:false},
          {quiet:true,scope:previous.scope,isCurrent:()=>applied===previous && previous.docId===host.currentId()});
      }, 300);
    });
    host.on("document", () => {stopApply();if(ui)ui.published=null;if(ui && panel && !panel.hidden){ui.fillWhich();validate();}});
    host.on("replace", detail => {
      if (detail?.sameProject) return;
      stopApply(); clearTimeout(rerun);
      if (applied) clear(true);
      if (ui) ui.published = null;
      if (ui && panel && !panel.hidden) { ui.fillWhich(); validate(); }
    });
  }
  if (typeof document !== "undefined") globalThis.WaffleNavCommon?.ready(attach);

  return Object.freeze({
    toggle, apply, applyIndexed, applyIds, amendIds, owner:() => applied?.owner || null,
    // (the shapes the applied set draws, for tests: {lines, boxes})
    appliedShapes:() => applied ? applied.marks.shapes() : null,
    clear, attach, applied:() => applied ? {docId:applied.docId, ids:[...applied.ids], modes:{...applied.modes},
      text:applied.text, ...(applied.scope && {scope:applied.scope})} : null,
    snapshotMask:() => applied ? {ids:[...applied.ids], modes:{mask:applied.modes.mask, highlight:applied.modes.highlight},
      subs:subsOf(applied).map(s => ({id:s.id, at:s.at?.slice(), w:s.w, h:s.h, ownerId:s.ownerId ?? s.part?.id, pin:s.pin, padIndex:s.padIndex}))} : null,
    modes:() => ({...modes}), history:() => history.slice(), favourites:() => favourites.slice(), toggleFavourite,
    isOpen:() => !!panel && !panel.hidden,
    // Rules dialog: a "Custom query" scope kind (rules-editor.js scopeEditor hook).
    scopeField});

  function workingMatchesCommitted(project, doc, working) {
    if (!working || !doc) return true;
    const committed = globalThis.WaffleRules?.stored?.(doc, project) || {};
    const normMap = m => {
      const out = {};
      for (const k of Object.keys(m || {}).sort()) out[k] = (Array.isArray(m[k]) ? m[k] : []).slice().sort();
      return out;
    };
    const normPairs = list => (Array.isArray(list) ? list : [])
      .map(p => [p?.name || "", p?.positive || "", p?.negative || ""])
      .sort((a, b) => a[0].localeCompare(b[0]));
    return JSON.stringify([normMap(working.netClasses), normPairs(working.diffPairs), normMap(working.diffPairClasses)]) ===
      JSON.stringify([normMap(committed.netClasses), normPairs(committed.diffPairs), normMap(committed.diffPairClasses)]);
  }

  function workingOverlayRelation(project, doc, defs, working) {
    if (!working) return undefined;
    const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
    const committed = globalThis.WaffleRules?.stored?.(doc, project) || {};
    const pairs = Array.isArray(working.diffPairs) ? working.diffPairs : [];
    const pairOfNet = net => {
      if (!net) return null;
      const hit = pairs.find(x => x.positive === net || x.negative === net);
      return hit?.name || null;
    };
    return (row, role, target) => {
      const name = target.name;
      const net = D.raw(row, "net.name", doc, defs) || "";
      if (role === "netclass") {
        if (own(working.netClasses, name)) return !!net && Array.isArray(working.netClasses[name]) && working.netClasses[name].includes(net);
        if (name === "All Nets") return !!net;
        if (own(committed.netClasses, name)) return false;
        return undefined;
      }
      if (role === "diffpair") {
        const hit = pairs.find(p => p.name === name);
        if (hit) return !!net && (hit.positive === net || hit.negative === net);
        if ((committed.diffPairs || []).some(p => p.name === name)) return false;
        return undefined;
      }
      if (role === "diffpairclass") {
        const pair = pairOfNet(net);
        if (own(working.diffPairClasses, name)) return !!pair && Array.isArray(working.diffPairClasses[name]) && working.diffPairClasses[name].includes(pair);
        if (name === "All Differential Pairs") return !!pair;
        if (own(committed.diffPairClasses, name)) return false;
        return undefined;
      }
      return undefined;
    };
  }

  // The rules dialog's scope editor gains a "Custom query" kind with dual-syntax autocomplete,
  // unit/case field hints and a live scope preview with clickable canvas cross-probing.
  function scopeField({row, kind, value, preview, rule, key, scopeQuery, project, doc, defs, working, entities, host: passedHost, legend}) {
    if (!row || !kind || typeof document === "undefined") return null;
    const d = row.ownerDocument || document;
    const editorHost = passedHost || globalThis.WaffleNavHost;
    const currentScope = () => !disposed && editorHost?.project?.() === project && (!doc || project.documents.includes(doc));
    const PREVIEW_LIMIT = 8;
    const PREVIEW_FIELDS = ["designator", "name", "text", "layer", "net.name"];
    const DEBOUNCE_MS = 160;

    kind.add(new Option("Custom query", "query"));
    const fieldWrap = d.createElement("div");
    fieldWrap.className = "rules-query-box";
    const box = d.createElement("input");
    box.type = "text";
    box.className = "rules-query-input ui-field";
    box.maxLength = MAX_LENGTH;
    box.spellcheck = false;
    box.autocomplete = "off";
    box.setAttribute("aria-label", "Scope query");
    box.placeholder = "InNetClass('Power') Or InNet('VBUS')";
    const builderBtn = d.createElement("button");
    builderBtn.type = "button";
    builderBtn.className = "ui-button rules-query-builder-toggle";
    builderBtn.dataset.variant = "secondary";
    builderBtn.dataset.size = "sm";
    builderBtn.textContent = "Builder";
    builderBtn.setAttribute("aria-pressed", "false");
    builderBtn.title = "Build this scope visually";
    const builderWrap = d.createElement("div");
    builderWrap.className = "rules-query-builder";
    builderWrap.hidden = true;
    fieldWrap.append(box, builderBtn);
    let builderCtrl = null, builderOpen = false, fromBuilder = false;
    const builderSource = () => {
      const raw = box.value.trim();
      if (!raw) return "";
      const lowered = X.fromClassic(raw, {layer: layerKey});
      return lowered.ok ? lowered.scope.source : raw;
    };
    const closeBuilder = () => {
      builderOpen = false;
      builderBtn.setAttribute("aria-pressed", "false");
      builderWrap.hidden = true;
    };
    builderBtn.addEventListener("click", async () => {
      if (builderOpen) { closeBuilder(); return; }
      builderOpen = true;
      builderBtn.setAttribute("aria-pressed", "true");
      builderWrap.hidden = false;
      const QB = globalThis.WaffleQueryBuilder ?? await globalThis.WaffleLazy?.need?.("WaffleQueryBuilder").catch(() => null);
      if (!QB) { closeBuilder(); return; }
      if (!builderOpen || disposed) return;
      if (!builderCtrl) {
        builderCtrl = QB.mount(builderWrap, {
          project, doc,
          entities: () => (typeof entities === "function" ? entities() : entities) || QB.entitiesOf(project, doc),
          initialSource: builderSource(),
          onChange: text => {
            if (box.value !== text) {
              fromBuilder = true;
              try {
                box.value = text;
                const EventCtor = d.defaultView?.Event || Event;
                box.dispatchEvent(new EventCtor("input", {bubbles: true}));
                completer?.dismiss();
              } finally { fromBuilder = false; }
            }
          }
        });
      } else {
        builderCtrl.syncFromText(builderSource());
      }
    });
    box.addEventListener("input", () => { if (!fromBuilder && builderCtrl && builderOpen) builderCtrl.syncFromText(builderSource()); });

    const status = d.createElement("small");
    status.className = "rules-query-status";
    status.setAttribute("role", "status");

    const previewBox = d.createElement("div");
    previewBox.className = "rules-query-preview";
    previewBox.hidden = true;
    const previewHead = d.createElement("div");
    previewHead.className = "rules-query-preview-head";
    const previewLine = d.createElement("div");
    previewLine.className = "ui-status-line";
    previewLine.setAttribute("role", "status");
    previewLine.setAttribute("aria-live", "polite");
    const countBadge = d.createElement("span");
    countBadge.className = "ui-badge rules-query-count";
    countBadge.hidden = true;
    const previewText = d.createElement("span");
    previewText.className = "ui-status-text";
    previewLine.append(countBadge, previewText);

    const inspectBtn = d.createElement("button");
    inspectBtn.type = "button";
    inspectBtn.className = "ui-button rules-query-inspect";
    inspectBtn.dataset.variant = "quiet";
    inspectBtn.dataset.size = "sm";
    inspectBtn.textContent = "Inspect in query…";
    inspectBtn.hidden = true;
    let lastLoweredSource = "";
    inspectBtn.addEventListener("click", async () => {
      if (globalThis.WaffleLabs?.butterEnabled?.("query") !== true) return;
      const src = lastLoweredSource || box.value.trim();
      if (!src || !currentScope()) return;
      // The Butter editor registers Query's surface for each Butter feature that is on, as links-desktop.js relies on.
      if (!globalThis.WaffleIntelUI) await globalThis.WaffleLazy?.need?.("WaffleButterEditor").catch(() => null);
      const ui = globalThis.WaffleIntelUI ?? await globalThis.WaffleLazy?.need?.("WaffleIntelUI").catch(() => null);
      if (currentScope()) await ui?.open?.("query", {source: src, current:currentScope, scope: doc?.id ? {documentId: doc.id} : {}});
    });
    previewHead.append(previewLine, inspectBtn);

    const sampleList = d.createElement("div");
    sampleList.className = "ui-list rules-query-samples";
    sampleList.setAttribute("role", "group");
    sampleList.setAttribute("aria-label", (legend ? legend + ": " : "") + "Matched objects");
    sampleList.hidden = true;
    previewBox.append(previewHead, sampleList);

    row.append(fieldWrap, builderWrap, status, previewBox);

    let disposed = false, epoch = 0, debounceTimer = 0, previewAC = null, pendingRun = null;
    let fieldHints = null, fieldHintsLoading = false, latestHints = null, latestHintCtx = null;

    const completer = globalThis.WaffleQueryComplete?.attach?.(box, {
      container: fieldWrap,
      project: () => project,
      working: () => working,
      entities,
      label: (legend ? legend + ": " : "") + "Query suggestions",
      onAccept: () => {
        if (tryBindSync(box.value)) void scheduleValidate(0, {commit: true});
      }
    }) || null;

    function ensureFieldHints() {
      if (disposed || fieldHints || !box.isConnected) return;
      if (globalThis.WaffleQueryFieldUI) {
        fieldHints = globalThis.WaffleQueryFieldUI.attach(box, {
          project: () => project,
          host: editorHost,
          changed: () => scheduleValidate(0),
          context: () => latestHintCtx || {kind: "object", definitions: project?.library},
          result: () => latestHints || {hints: []}
        });
        if (latestHints) fieldHints.update(latestHints, latestHintCtx);
      } else if (!fieldHintsLoading && globalThis.WaffleLazy?.need) {
        fieldHintsLoading = true;
        globalThis.WaffleLazy.need("WaffleQueryFieldUI").then(() => {
          fieldHintsLoading = false;
          ensureFieldHints();
        }, () => { fieldHintsLoading = false; });
      }
    }

    function updateFieldHints(translated, planKind) {
      latestHints = translated || {hints: []};
      latestHintCtx = {kind: planKind || "object", definitions: project?.library};
      if (latestHints.hints?.length) ensureFieldHints();
      fieldHints?.update(latestHints, latestHintCtx);
    }

    function setError(message) {
      status.textContent = message;
      if (message) {
        status.dataset.tone = "danger";
        box.setAttribute("aria-invalid", "true");
      } else {
        delete status.dataset.tone;
        box.removeAttribute("aria-invalid");
      }
      box.setCustomValidity(message);
    }

    function setBusy(message) {
      status.textContent = message;
      delete status.dataset.tone;
      box.setCustomValidity("");
      box.removeAttribute("aria-invalid");
    }

    function clearStatus() {
      status.textContent = "";
      delete status.dataset.tone;
      box.setCustomValidity("");
      box.removeAttribute("aria-invalid");
    }

    function clearPreview() {
      previewAC?.abort();
      previewAC = null;
      previewBox.hidden = true;
      countBadge.hidden = true;
      countBadge.textContent = "";
      delete countBadge.dataset.tone;
      previewText.textContent = "";
      inspectBtn.hidden = true;
      sampleList.replaceChildren();
      sampleList.hidden = true;
    }

    async function probeSample(sampleRow) {
      const h = editorHost || globalThis.WaffleNavHost;
      if (!h || !doc || !sampleRow || !currentScope()) return;
      const item = sampleRow.kind !== "net" && doc.items?.find(i => i.id === (sampleRow.ownerId ?? sampleRow.id));
      const target = {
        documentId: doc.id,
        docId: doc.id,
        id: sampleRow.id,
        ownerId: sampleRow.ownerId,
        kind: sampleRow.kind,
        pin: sampleRow.pin,
        padIndex: sampleRow.padIndex,
        padId: sampleRow.padId,
        instanceId: sampleRow.instanceId,
        net: sampleRow.net ?? sampleRow.fields?.["net.name"] ?? item?.net,
        fields: sampleRow.fields
      };
      if (globalThis.WaffleIntelUI?.probe) {
        await globalThis.WaffleIntelUI.probe(target, {focus:false, current:currentScope});
        return;
      }
      const cp = globalThis.WaffleCounterparts ?? await globalThis.WaffleLazy?.need?.("WaffleCounterparts").catch(() => null);
      if (!currentScope() || !cp?.resolveLocal) return;
      if (h.currentId?.() !== doc.id && h.selectDocument) await h.selectDocument(doc.id);
      if (!currentScope() || h.doc() !== doc) return;
      const hit = cp.resolveLocal(doc, defs || h.defs?.(), target, {project: h.project?.()});
      if (!hit) { h.info?.("This object is no longer in " + (doc.name || "this board") + "."); return; }
      if (hit.ids?.length) h.select?.(hit.ids);
      if (hit.net) h.setHighlight?.(hit.net);
      if (hit.box) h.zoomTo?.(hit.box);
      h.info?.("Showing " + hit.label + " in " + (doc.name || "this board"));
    }

    function paintPreviewResult(res) {
      previewBox.hidden = false;
      const rows = Array.isArray(res.rows) ? res.rows.slice(0, PREVIEW_LIMIT) : [];
      const docName = doc?.name || "this board";
      if (res.status === "complete" || res.complete) {
        const count = res.count ?? rows.length;
        countBadge.textContent = count === 1 ? "1 match" : count + " matches";
        if (count === 0) countBadge.dataset.tone = "warning";
        else delete countBadge.dataset.tone;
        countBadge.hidden = false;
        previewText.textContent = count === 0
          ? "No objects on " + docName
          : rows.length < count
            ? "Showing " + rows.length + " of " + count + " on " + docName
            : "on " + docName;
      } else {
        const bound = res.lowerBound ?? res.count ?? rows.length;
        countBadge.textContent = "At least " + bound + " · partial";
        countBadge.dataset.tone = "warning";
        countBadge.hidden = false;
        previewText.textContent = res.diagnostic?.message || "Partial preview";
      }
      inspectBtn.hidden = globalThis.WaffleLabs?.butterEnabled?.("query") !== true;

      sampleList.replaceChildren();
      if (!rows.length) {
        sampleList.hidden = true;
        return;
      }
      for (const sample of rows) {
        const item = sample.kind !== "net" && doc?.items?.find(i => i.id === (sample.ownerId ?? sample.id));
        const desc = sample.presentation || globalThis.WaffleQueryPresentation?.describe?.(sample, doc, item) || {label: sample.id, kind: sample.kind || "Object"};
        const f = sample.fields || {};
        const btn = d.createElement("button");
        btn.type = "button";
        btn.className = "ui-row rules-query-sample";
        const textWrap = d.createElement("span");
        textWrap.className = "ui-row-text";
        const title = d.createElement("span");
        title.className = "ui-row-title";
        title.textContent = String(desc.label || sample.id || "Object");
        textWrap.append(title);
        const detailParts = [
          desc.kind && !String(desc.label || "").startsWith(desc.kind) ? desc.kind : null,
          sample.kind !== "net" && sample.kind !== "part" ? (f["net.name"] || item?.net) : null
        ].filter(Boolean);
        if (detailParts.length) {
          const detail = d.createElement("span");
          detail.className = "ui-row-detail";
          detail.textContent = detailParts.join(" · ");
          textWrap.append(detail);
        }
        const meta = d.createElement("span");
        meta.className = "ui-row-meta";
        meta.textContent = String(f.layer || desc.layer || desc.kind || "");
        btn.append(textWrap, meta);
        btn.addEventListener("click", () => { void probeSample(sample); });
        sampleList.append(btn);
      }
      sampleList.hidden = false;
    }

    async function runPreview(raw, lowered, prepared, translated, requested) {
      previewAC?.abort();
      if (!doc || !prepared?.plan || disposed) return;
      const ac = previewAC = new AbortController();
      const {signal} = ac;
      const isCurrent = () => !disposed && !signal.aborted && requested === epoch && kind.value === "query" && box.isConnected;
      previewBox.hidden = false;
      countBadge.hidden = true;
      previewText.textContent = "Counting matches…";
      inspectBtn.hidden = true;

      const matchesCommitted = workingMatchesCommitted(project, doc, working);
      let result = null;
      if (matchesCommitted && editorHost && editorHost.project?.() === project && globalThis.WaffleDesignWorker) {
        try {
          const wr = await globalThis.WaffleDesignWorker.run(editorHost, "query-search", {
            query: lowered.scope,
            documentId: doc.id,
            limit: PREVIEW_LIMIT,
            fields: PREVIEW_FIELDS,
            preview: false
          }, {signal, isCurrent});
          if (!isCurrent()) return;
          if (wr && (wr.status === "complete" || wr.status === "partial" || wr.status === "budget")) {
            result = wr;
          }
        } catch {
          if (!isCurrent()) return;
        }
      }

      const needsCaseCheck = result && (result.status === "complete" || result.complete) && (result.count ?? 0) === 0 &&
        prepared.plan.comparisons?.some(c => ["text", "polymorphic", "undeclared"].includes(c.fieldType) && c.op === "=");

      if (!result || needsCaseCheck) {
        const overlay = matchesCommitted ? undefined : workingOverlayRelation(project, doc, defs, working);
        const previewCtx = D.context(project, doc, {defs, revision: editorHost?.revision?.(), signal, retainGeometry: false, ...(overlay ? {relation: overlay} : {})});
        const localPrepared = await Q.prepare(lowered.scope, previewCtx);
        if (!isCurrent() || !localPrepared?.ok) return;
        const localRes = await I.runDocument(localPrepared.plan, previewCtx, {
          project,
          doc,
          revision: editorHost?.revision?.(),
          signal,
          limit: result ? 0 : PREVIEW_LIMIT,
          fields: PREVIEW_FIELDS,
          presentation: true,
          suggestions: true,
          isCurrent
        });
        if (!isCurrent()) return;
        if (!result) {
          result = localRes;
        }
        if (localRes?.suggestions?.length) {
          const caseHints = suggestionsOf(raw, lowered.map, localRes.suggestions);
          updateFieldHints({...translated, hints: [...(translated.hints || []), ...caseHints]}, prepared.plan.kind);
        }
      }

      if (!isCurrent() || !result) return;
      paintPreviewResult(result);
    }

    function buildValidationCtx(raw) {
      const overlay = workingMatchesCommitted(project, doc, working) ? undefined : workingOverlayRelation(project, doc, defs, working);
      const baseCtx = doc ? context(project, doc, {defs}) : null;
      return overlay && doc
        ? D.context(project, doc, {defs, revision: editorHost?.revision?.(), retainGeometry: false, relation: overlay})
        : queryContext(raw, baseCtx);
    }

    function tryBindSync(raw, {emit = true} = {}) {
      if (disposed || kind.value !== "query" || box.hidden) return false;
      if (!raw.trim()) return false;
      const lowered = X.fromClassic(raw, {layer: layerKey});
      if (!lowered.ok) return false;
      lastLoweredSource = lowered.scope.source;
      const original = rule[key];
      if (lowered.scope.source === original?.source) return true;
      if (!Q.bind) return false;
      const bound = Q.bind(lowered.scope, buildValidationCtx(raw));
      if (!bound?.ok) return false;
      // Only an accepted text edit may replace its original source and stable target IDs.
      rule[key] = bound.record;
      preview.textContent = bound.record.source;
      if (emit && box.isConnected) {
        const EventCtor = d.defaultView?.Event || Event;
        box.dispatchEvent(new EventCtor("change", {bubbles: true}));
      }
      return true;
    }

    async function runValidation(requested, raw, {commit = true} = {}) {
      const published = () => !disposed && requested === epoch && raw === box.value && kind.value === "query" && box.isConnected;
      if (!raw.trim()) {
        clearPreview();
        updateFieldHints({hints: []}, "object");
        setError("Enter a rule scope query.");
        return;
      }
      const lowered = X.fromClassic(raw, {layer: layerKey});
      if (!lowered.ok) {
        clearPreview();
        updateFieldHints({hints: []}, "object");
        setError(lowered.diagnostics[0].message);
        return;
      }
      lastLoweredSource = lowered.scope.source;
      const original = rule[key];
      const sameSource = lowered.scope.source === original?.source;
      if (!sameSource) setBusy("Checking…");
      const ctx = buildValidationCtx(raw);
      const prepared = await Q.prepare(lowered.scope, ctx);
      if (!published()) return;
      const translated = X.translateResult(prepared, lowered.map);
      if (!prepared.ok) {
        clearPreview();
        const extractedKind = (/^\s*([a-z]+)/i.exec(lowered.scope.source)?.[1] || "object").toLowerCase();
        updateFieldHints(translated, extractedKind);
        setError(translated.diagnostics[0]?.message || Q.unavailable());
        return;
      }
      if (commit && !sameSource) {
        const bound = Q.bind?.(lowered.scope, ctx);
        if (!bound?.ok) {
          clearPreview();
          const boundTranslated = bound ? X.translateResult(bound, lowered.map) : translated;
          updateFieldHints(boundTranslated, prepared.plan?.kind);
          setError(boundTranslated.diagnostics?.[0]?.message || "The rule scope could not be bound.");
          return;
        }
        // Only an accepted text edit may replace its original source and stable target IDs.
        rule[key] = bound.record;
        preview.textContent = bound.record.source;
        const EventCtor = d.defaultView?.Event || Event;
        box.dispatchEvent(new EventCtor("change", {bubbles: true}));
      }
      clearStatus();
      const lint = globalThis.WaffleQueryLint?.lint?.(raw, {project, doc, revision:ctx?.revision, compiled:prepared, context: "rule"});
      const warn = lint?.issues?.find(i => i.severity === "warning");
      if (warn) {
        status.textContent = warn.message;
        status.dataset.tone = "warning";
      }
      updateFieldHints(translated, prepared.plan?.kind);
      void runPreview(raw, lowered, prepared, translated, requested);
    }

    function scheduleValidate(delay = DEBOUNCE_MS, opts = {}) {
      clearTimeout(debounceTimer);
      debounceTimer = 0;
      previewAC?.abort();
      previewAC = null;
      const requested = ++epoch;
      const raw = box.value;
      if (delay <= 0) {
        if (opts.commit !== false) tryBindSync(raw);
        const p = runValidation(requested, raw, opts);
        pendingRun = p;
        p.finally(() => { if (pendingRun === p) pendingRun = null; });
        return p;
      }
      if (!raw.trim()) {
        clearPreview();
        updateFieldHints({hints: []}, "object");
        setError("Enter a rule scope query.");
        return Promise.resolve();
      }
      if (opts.commit !== false) tryBindSync(raw);
      setBusy("Checking…");
      countBadge.hidden = true;
      const p = new Promise(resolve => {
        debounceTimer = setTimeout(() => {
          debounceTimer = 0;
          if (disposed || requested !== epoch || kind.value !== "query") { resolve(); return; }
          runValidation(requested, box.value, opts).finally(() => resolve(undefined));
        }, delay);
      });
      pendingRun = p;
      p.finally(() => { if (pendingRun === p) pendingRun = null; });
      return p;
    }

    async function flush() {
      if (disposed || kind.value !== "query" || box.hidden) return;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = 0;
        const requested = ++epoch;
        const p = runValidation(requested, box.value, {commit: true});
        pendingRun = p;
        try { await p; } finally { if (pendingRun === p) pendingRun = null; }
        return;
      }
      if (pendingRun) await pendingRun;
    }

    const native = () => rule[key]?.languageVersion != null;
    const custom = () => native() ? !globalThis.WaffleDesignQueryRecord?.toSelector(rule[key]) : rule[key]?.kind === "query";
    const source = () => native() ? rule[key].source : rule[key]?.value || "";
    const sync = () => {
      const show = kind.value === "query";
      fieldWrap.hidden = !show;
      box.hidden = !show;
      status.hidden = !show;
      if (!show) {
        closeBuilder();
        clearTimeout(debounceTimer);
        debounceTimer = 0;
        epoch++;
        completer?.dismiss();
        clearStatus();
        clearPreview();
        updateFieldHints({hints: []}, "object");
        return;
      }
      value.hidden = true;
      box.value = source();
      if (builderCtrl && builderOpen) builderCtrl.syncFromText(builderSource());
      ensureFieldHints();
      if (box.value.trim()) void scheduleValidate(0, {commit: false});
      else clearPreview();
    };
    if (custom()) kind.value = "query";
    const original = kind.onchange;
    kind.onchange = e => {
      clearTimeout(debounceTimer);
      debounceTimer = 0;
      epoch++;
      completer?.dismiss();
      clearStatus();
      clearPreview();
      if (kind.value === "query") {
        fieldWrap.hidden = false;
        box.hidden = false;
        status.hidden = false;
        value.hidden = true;
        box.value = native() ? rule[key].source : custom() ? source() : scopeQuery(rule[key]);
        if (builderCtrl && builderOpen) builderCtrl.syncFromText(builderSource());
        ensureFieldHints();
        if (box.value.trim()) void scheduleValidate(0, {commit: false});
        box.focus();
        return;
      }
      original?.call(kind, e);
      sync();
    };
    const onBlur = () => {
      if (disposed || kind.value !== "query" || box.hidden) return;
      if (debounceTimer) {
        tryBindSync(box.value);
        void flush();
      }
    };
    box.addEventListener("blur", onBlur);
    box.oninput = () => { void scheduleValidate(DEBOUNCE_MS, {commit: true}); };
    sync();

    function dispose() {
      if (disposed) return;
      if (debounceTimer && kind.value === "query" && !box.hidden) {
        tryBindSync(box.value, {emit: false});
      }
      disposed = true;
      clearTimeout(debounceTimer);
      debounceTimer = 0;
      epoch++;
      previewAC?.abort();
      previewAC = null;
      box.removeEventListener("blur", onBlur);
      completer?.dispose();
      builderCtrl?.dispose();
      builderCtrl = null;
      fieldHints?.dispose();
      fieldHints = null;
    }

    return Object.freeze({flush, dispose, input: box, preview: previewBox, completer});
  }
})();
