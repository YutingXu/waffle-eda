"use strict";
// Positional PCB Re-Annotation with Back-Annotation & Board-Level Channel Designator Overrides.
globalThis.WafflePCBAnnotate = (() => {
  const A = () => globalThis.Waffle;
  const AN = () => globalThis.WaffleAnnotate;
  const MC = () => globalThis.WaffleMultichannel;
  const H = () => globalThis.WaffleHierarchy;
  const natural = new Intl.Collator("en", {numeric: true, sensitivity: "base"}).compare;
  const upper = s => String(s ?? "").trim().toUpperCase();
  const pending = ref => !String(ref ?? "").trim() || String(ref).includes("?");
  const pushMap = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = []); l.push(v); };

  const ORDERS = [
    ["across-down", "Across then down", "Rows from top to bottom; each row from left to right."],
    ["across-up", "Across then up", "Rows from bottom to top; each row from left to right."],
    ["down-across", "Down then across", "Columns from left to right; each column from top to bottom."],
    ["up-across", "Up then across", "Columns from left to right; each column from bottom to top."]
  ].map(([key, label, help]) => AN()?.ORDERS?.find(x => x.key === key) || {key, label, help});
  const SIDE_MODES = [
    ["top-then-bottom", "Top then bottom"], ["bottom-then-top", "Bottom then top"],
    ["combined", "Top and bottom combined"], ["top-only", "Top side only"], ["bottom-only", "Bottom side only"]
  ].map(([key, label]) => ({key, label}));
  const SCOPES = [
    ["all", "All components"], ["only-selected", "Only selected components"], ["ignore-selected", "Ignore selected components"]
  ].map(([key, label]) => ({key, label}));

  const boardOf = (project, id) => project.documents.find(d => d.kind === "pcb" && (!id || d.id === id)) || null;
  const sideOf = p => String(p.layer || p.side || "").toLowerCase() === "bottom" ? "Bottom" : "Top";
  const lookup = (map, id) => map instanceof Map ? map.get(id) : map && Object.hasOwn(map, id) ? map[id] : undefined;
  const partCenter = (part, def) => {
    const a = A(), pts = a.itemPoints?.(part, def, "pcb"), b = pts?.length ? a.bounds(pts) : null;
    return b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [part.x || 0, part.y || 0];
  };

  function comparator(order, band) {
    const snap = band > 0 ? v => Math.floor((v + band * 0.5) / band) : v => v;
    const by = {
      "across-down": (a, b) => snap(a.y) - snap(b.y) || a.x - b.x || a.y - b.y,
      "across-up": (a, b) => snap(b.y) - snap(a.y) || a.x - b.x || b.y - a.y,
      "down-across": (a, b) => snap(a.x) - snap(b.x) || a.y - b.y || a.x - b.x,
      "up-across": (a, b) => snap(a.x) - snap(b.x) || b.y - a.y || a.x - b.x
    }[order];
    if (!by) throw Error("Unknown PCB annotation order: " + order);
    return (a, b) => { const d = by(a, b); return (Math.abs(d) < 1e-6 ? 0 : d) || natural(a.current, b.current) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); };
  }

  const pickKey = (list, val, fb) => list.some(o => o.key === val) ? val : fb;
  const posInt = (v, fb) => Number.isInteger(v) && v > 0 ? v : fb;
  const pcbDocs = p => (p.documents || []).filter(d => d.kind === "pcb");

  function planPCB(project, boardId, options = {}) {
    const a = A(), board = boardOf(project, boardId);
    if (!board) throw Error("Choose a board layout from this project.");
    const order = pickKey(ORDERS, options.order, "across-down"), sides = pickKey(SIDE_MODES, options.sides, "top-then-bottom");
    const scope = pickKey(SCOPES, options.scope, "all"), action = ["annotate", "update", "none"].includes(options.action) ? options.action : "annotate";
    const band = typeof options.band === "number" && Number.isFinite(options.band) && options.band >= 0 ? options.band : 2.5;
    const startIndex = posInt(options.startIndex, 1), bottomStart = posInt(options.bottomStartIndex, null);
    const suffix = typeof options.suffix === "string" ? options.suffix.trim() : "";
    const selected = new Set(options.selected || []), defs = new Map((project.library || []).map(d => [d.id, d])), issues = new Set();

    let roomMembers = null;
    if (options.room && globalThis.WaffleRooms) {
      const r = WaffleRooms.list(board).find(x => x.id === options.room || x.name === options.room);
      if (r) roomMembers = new Set(WaffleRooms.members(board, r).map(p => p.id));
    }

    const all = [], listed = [];
    for (const item of board.items) {
      if (item.kind !== "part") continue;
      const def = defs.get(item.def), at = partCenter(item, def), side = sideOf(item);
      const sideOk = sides === "top-only" ? side === "Top" : sides === "bottom-only" ? side === "Bottom" : true;
      const inScope = sideOk && (scope === "all" || (scope === "only-selected") === selected.has(item.id)) && (!roomMembers || roomMembers.has(item.id));
      const lock = lookup(options.locks, item.id), locked = lock === undefined ? item.designatorLocked === true : !!lock;
      const entry = {id: item.id, item, def: item.def, defn: def, side, x: at[0], y: at[1], current: item.ref, proposed: item.ref, locked, listed: inScope, active: inScope && !locked};
      all.push(entry);
      if (inScope) listed.push(entry);
    }

    const cmp = comparator(order, band);
    const sideRank = s => sides === "top-then-bottom" ? (s === "Top" ? 0 : 1) : sides === "bottom-then-top" ? (s === "Bottom" ? 0 : 1) : 0;
    listed.sort((x, y) => sideRank(x.side) - sideRank(y.side) || cmp(x, y));

    if (action === "annotate" || action === "update") {
      const reserved = new Set(), counters = new Map();
      for (const e of all) if ((!e.active || action === "update") && !pending(e.current)) reserved.add(upper(e.current));
      for (const e of listed) {
        if (!e.active || (action === "update" && !pending(e.current))) continue;
        const prefix = a.designatorPrefix(e.current, e.defn, suffix);
        const sideKey = bottomStart && e.side === "Bottom" ? "Bottom" : "Main", start = sideKey === "Bottom" ? bottomStart : startIndex;
        const cKey = upper(prefix) + "\0" + upper(suffix) + "\0" + sideKey + "\0" + start;
        let n = counters.get(cKey) || start;
        while (reserved.has(upper(prefix + n + suffix))) n++;
        e.proposed = prefix + n + suffix;
        counters.set(cKey, n + 1); reserved.add(upper(e.proposed));
      }
    }

    const byRef = new Map(), duplicates = [];
    for (const e of all) { const ref = e.active ? e.proposed : e.current; if (!pending(ref)) pushMap(byRef, upper(ref), e); }
    for (const group of byRef.values()) if (group.length > 1) {
      duplicates.push(group[0].active ? group[0].proposed : group[0].current);
      for (const e of group) e.duplicate = true;
    }
    duplicates.sort(natural);
    if (duplicates.length) issues.add("Duplicate board designators: " + duplicates.join(", ") + ".");

    const back = planBackAnnotation(project, board, listed.filter(e => e.active && e.proposed !== e.current), defs);
    for (const m of back.issues) issues.add(m);
    const backByBoardPart = new Map();
    for (const r of back.schematic) pushMap(backByBoardPart, r.boardPartId, r.sheetName + ": " + r.before + " → " + r.after);
    for (const o of back.channelOverrides) pushMap(backByBoardPart, o.boardPartId, "Override " + o.channel + ": " + o.before + " → " + o.after);

    const rows = listed.map(e => ({
      id: e.id, side: e.side, current: e.current, proposed: e.proposed, locked: e.locked,
      changed: e.active && e.proposed !== e.current, duplicate: !!e.duplicate, location: [e.x, e.y],
      channel: e.item.channel || null, backNote: (backByBoardPart.get(e.id) || []).join("; ")
    }));
    return {
      board: board.id, boardName: board.name, rows, changes: rows.filter(r => r.changed),
      backAnnotation: {schematic: back.schematic, channelOverrides: back.channelOverrides},
      issues: [...issues], duplicates, options: {order, sides, scope, action, band, startIndex, bottomStartIndex: bottomStart, suffix}
    };
  }

  function planBackAnnotation(project, board, boardChanges, defs) {
    const schematic = [], channelOverrides = [], issues = new Set();
    if (!boardChanges.length) return {schematic, channelOverrides, issues: []};
    const sheets = (project.documents || []).filter(d => d.kind === "schematic"), schByLink = new Map();
    for (const sheet of sheets) for (const item of sheet.items) if (item.kind === "part" && item.link) pushMap(schByLink, item.link, {sheet, item});
    const instById = new Map((H()?.instances ? H().instances(project).instances : []).map(i => [i.id, i]));
    const mc = MC(), proposedSchRef = new Map();

    for (const ch of boardChanges) {
      const bp = ch.item, link = bp.link;
      if (!link) continue;
      const at = typeof link === "string" ? link.indexOf("@") : -1;
      // A Repeat sheet's channel footprint; an inline channel's (channelGroup) has its own schematic part, found by link below.
      if (at >= 0 || bp.channel && !bp.channelGroup) {
        const base = bp.sourceLink || (at >= 0 ? link.slice(0, at) : link), inst = instById.get(at >= 0 ? link.slice(at + 1) : bp.channel);
        const matches = schByLink.get(base) || [];
        if (!inst || !matches.length) { issues.add(bp.ref + ": channel instance not found in schematic; board-only rename."); continue; }
        const src = matches[0].item, formula = mc?.formulaDesignator ? mc.formulaDesignator(project, src, inst) : src.ref + (inst.suffix || "");
        channelOverrides.push({
          boardPartId: bp.id, instanceId: inst.id, channel: (inst.suffix || "").replace(/^_/, "") || inst.label || inst.id,
          sheetId: matches[0].sheet.id, sheetName: matches[0].sheet.name, partId: src.id,
          partKey: mc?.overrideKey ? mc.overrideKey(src) : (src.link || src.id), logicalRef: src.ref,
          formula, before: inst.designator ? inst.designator(src) : bp.ref, after: ch.proposed, clearsOverride: ch.proposed === formula
        });
        continue;
      }
      const matches = schByLink.get(link) || [];
      if (!matches.length) continue;
      if (matches.some(m => m.item.designatorLocked === true)) { issues.add(bp.ref + ": linked schematic component " + matches[0].item.ref + " is locked."); continue; }
      for (const m of matches) if (m.item.ref !== ch.proposed) {
        proposedSchRef.set(m.item.id, {boardPartId: bp.id, sheetId: m.sheet.id, sheetName: m.sheet.name, partId: m.item.id, before: m.item.ref, after: ch.proposed});
      }
    }

    const allSch = sheets.flatMap(s => s.items.filter(i => i.kind === "part").map(i => ({sheet: s, item: i})));
    const buckets = new Map();
    const bucketOf = k => { let b = buckets.get(k); if (!b) buckets.set(k, b = {fixed: [], renamed: []}); return b; };
    for (const s of allSch) {
      const prop = proposedSchRef.get(s.item.id), ref = prop ? prop.after : s.item.ref;
      if (pending(ref)) continue;
      const b = bucketOf(upper(ref));
      if (prop) b.renamed.push(s); else b.fixed.push(s);
    }
    const validMultiUnit = b => {
      const total = b.fixed.length + b.renamed.length;
      const first = (b.fixed[0] || b.renamed[0]).item, count = A().unitCount?.(defs.get(first.def)) || 1;
      if (!(count > 1) || total > count) return false;
      const units = new Set();
      for (const list of [b.fixed, b.renamed]) for (const g of list) {
        if (g.item.def !== first.def) return false;
        const u = A().unitOf?.(g.item) || 0;
        if (!u || units.has(u)) return false;
        units.add(u);
      }
      return true;
    };
    let dirty = [];
    for (const [k, b] of buckets) if (b.renamed.length && b.fixed.length + b.renamed.length >= 2) dirty.push(k);
    while (dirty.length) {
      const nextDirty = new Set();
      for (const k of dirty) {
        const b = buckets.get(k);
        if (!b || !b.renamed.length || b.fixed.length + b.renamed.length < 2 || validMultiUnit(b)) continue;
        const evicted = b.renamed; b.renamed = [];
        for (const g of evicted) {
          const p = proposedSchRef.get(g.item.id);
          issues.add("Back-annotating " + p.before + " to " + p.after + " would duplicate schematic designator " + k + ".");
          proposedSchRef.delete(g.item.id);
          if (!pending(g.item.ref)) {
            const origK = upper(g.item.ref), ob = bucketOf(origK);
            ob.fixed.push(g);
            if (ob.renamed.length && ob.fixed.length + ob.renamed.length >= 2) nextDirty.add(origK);
          }
        }
      }
      dirty = [...nextDirty];
    }
    for (const r of proposedSchRef.values()) schematic.push(r);
    schematic.sort((a, b) => natural(a.sheetName, b.sheetName) || natural(a.after, b.after));
    channelOverrides.sort((a, b) => natural(a.channel, b.channel) || natural(a.after, b.after));
    return {schematic, channelOverrides, issues: [...issues]};
  }

  function preparePCB(project, result, options = {}) {
    const board = boardOf(project, result.board);
    if (!board) throw Error("The board layout is no longer in this project.");
    const backOn = options.backAnnotate !== false, boardParts = new Map(board.items.filter(i => i.kind === "part").map(i => [i.id, i]));
    for (const c of result.changes) {
      const bp = boardParts.get(c.id);
      if (!bp || bp.ref !== c.current) throw Error("The board changed since these designators were proposed. Update the change list and try again.");
      if (bp.designatorLocked === true && lookup(options.locks, c.id) !== false) throw Error(c.current + " is locked.");
    }
    const lockChanges = [];
    if (options.locks) for (const [id, lock] of options.locks instanceof Map ? options.locks : Object.entries(options.locks)) {
      const bp = boardParts.get(id);
      if (bp && (bp.designatorLocked === true) !== !!lock) lockChanges.push([bp, !!lock]);
    }
    const schParts = new Map();
    for (const d of project.documents || []) if (d.kind === "schematic") for (const i of d.items) if (i.kind === "part") schParts.set(i.id, {doc: d, item: i});
    const schChanges = backOn ? (result.backAnnotation?.schematic || []) : [];
    const overrideChanges = backOn ? (result.backAnnotation?.channelOverrides || []) : [];

    function execute(touched = null) {
      A().locks.automatic("annotate");
      const preRefDocs = AN()?.captureRefDocs?.(project), docTouched = new Map(), mentionRenames = [], syncedBoardIds = new Set();
      const mark = (doc, item) => { if (!doc || !item) return; let s = docTouched.get(doc); if (!s) docTouched.set(doc, s = new Set()); s.add(item); };
      for (const c of result.changes) {
        const bp = boardParts.get(c.id); bp.ref = c.proposed; mark(board, bp);
        mentionRenames.push({docId: board.id, oldRef: c.current, newRef: c.proposed});
      }
      for (const [bp, lock] of lockChanges) { if (lock) bp.designatorLocked = true; else delete bp.designatorLocked; mark(board, bp); }
      let schCount = 0, ovCount = 0, syncTouched = false;
      for (const s of schChanges) {
        const hit = schParts.get(s.partId);
        if (!hit || hit.item.ref !== s.before) continue;
        hit.item.ref = s.after; schCount++;
        if (s.boardPartId) syncedBoardIds.add(s.boardPartId);
        mark(hit.doc, hit.item); mentionRenames.push({docId: hit.doc.id, oldRef: s.before, newRef: s.after});
      }
      const mc = MC();
      for (const o of overrideChanges) if (mc?.setOverride) {
        mc.setOverride(project, o.instanceId, o.partKey, o.clearsOverride ? null : o.after);
        ovCount++; if (o.boardPartId) syncedBoardIds.add(o.boardPartId);
      }
      if (backOn && board.sync?.base && syncedBoardIds.size) for (const c of result.changes) {
        if (!syncedBoardIds.has(c.id)) continue;
        const bp = boardParts.get(c.id);
        if (bp && Array.isArray(board.sync.base[bp.id])) { board.sync.base[bp.id] = [c.proposed, ...board.sync.base[bp.id].slice(1)]; syncTouched = true; }
      }
      const mentionRes = mentionRenames.length && AN()?.rewriteMentions ? AN().rewriteMentions(project, mentionRenames, preRefDocs) : null;
      if (mentionRes?.byDoc) for (const [doc, set] of mentionRes.byDoc) for (const it of set) mark(doc, it);
      if (Array.isArray(touched)) {
        for (const [doc, set] of docTouched) if (set.size) touched.push({doc, items: [...set]});
        if (syncTouched) touched.push({doc: board, items: [], fields: ["sync"]});
        if (mentionRes?.review) touched.push({fields: ["review"]});
        if (ovCount) touched.push({fields: ["multichannel"]});
      }
      return {board: result.changes.length, schematic: schCount, overrides: ovCount, locks: lockChanges.length};
    }
    return {board: result.changes, schematic: schChanges, overrides: overrideChanges, locks: lockChanges.length, issues: result.issues, execute};
  }
  const applyPCB = (project, result, options) => preparePCB(project, result, options).execute();

  // ------------------------------------------------------------------ dialogs
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  function createDialog(cls, titleText, primaryLabel, onPrimary) {
    const K = WaffleUIKit, d = el("dialog", null, "work-dialog ui-dialog " + cls);
    d.setAttribute("aria-label", titleText);
    const title = el("h2", titleText, "ui-dialog-title"), status = el("div", null, "ui-dialog-status");
    status.setAttribute("role", "status");
    const actions = el("div", null, "work-actions"), primaryBtn = K.button(primaryLabel, {variant: "primary", run: onPrimary});
    actions.append(status, K.button("Close", {variant: "secondary", run: () => d.close()}), primaryBtn);
    const show = (body, initialFocus) => { d.append(title, body, actions); WaffleShell.openDialog(d, {title, body, actions, initialFocus}); return d; };
    return {d, status, primaryBtn, show};
  }

  function open(ctx) {
    const project = ctx.project, board = ctx.doc?.kind === "pcb" ? ctx.doc : boardOf(project);
    if (!board || !board.items.some(i => i.kind === "part")) { ctx.info("There are no PCB components to re-annotate."); return null; }
    const K = WaffleUIKit, selected = [...((typeof ctx.selection === "function" ? ctx.selection() : ctx.selectedIds) || [])];
    const rooms = globalThis.WaffleRooms ? WaffleRooms.list(board) : [];
    const state = {order: "across-down", sides: "top-then-bottom", scope: "all", band: 2.5, startIndex: 1, bottomStartIndex: null, suffix: "", room: "", locks: {}, backAnnotate: true};
    let result = null, job = null, known = ctx.revision?.(), message = "";
    const moved = () => ctx.revision && ctx.revision() !== known;

    const order = AN().orderRow(K, ORDERS, state.order, "", v => { state.order = v; refresh(); });
    const optRows = [
      K.propRow("Sides", K.select(SIDE_MODES.map(s => [s.key, s.label]), {value: state.sides, label: "Board sides", onChange: v => { state.sides = v; refresh(); }})),
      K.propRow("Scope", K.select(SCOPES.filter(s => s.key === "all" || selected.length).map(s => [s.key, s.label]), {value: state.scope, label: "Component scope", disabled: !selected.length, onChange: v => { state.scope = v; refresh(); }}))
    ];
    if (rooms.length) optRows.push(K.propRow("Room", K.select([["", "All rooms"], ...rooms.map(r => [r.id, r.name])], {value: "", label: "Room filter", onChange: v => { state.room = v; refresh(); }})));
    const numIn = (opts, min, step, onChange) => {
      const f = K.field({type: "number", ...opts}), inp = opts.unit ? f.firstElementChild : f;
      inp.min = String(min); inp.step = String(step); inp.onchange = () => onChange(inp); return f;
    };
    const unit = Waffle.units.normal(ctx.project?.units), suffixIn = K.field({type: "text", value: "", label: "Designator suffix"}); suffixIn.maxLength = 12; suffixIn.spellcheck = false;
    suffixIn.onchange = () => { suffixIn.value = suffixIn.value.replace(/[\s?]/g, ""); state.suffix = suffixIn.value; refresh(); };
    optRows.push(
      K.propRow("Row/col band", numIn({value: Waffle.units.value(state.band, unit), unit, label: "Row or column band tolerance (" + unit + ")"}, 0, unit === "mil" ? "any" : 0.5, i => { state.band = Math.max(0, Waffle.units.toMm(Number(i.value), unit) || 0); refresh(); })),
      K.propRow("Start index", numIn({value: 1, label: "Start index"}, 1, 1, i => { state.startIndex = Math.max(1, Math.floor(Number(i.value) || 1)); i.value = String(state.startIndex); refresh(); })),
      K.propRow("Bottom start", numIn({value: "", placeholder: "Continue", label: "Bottom start index"}, 1, 1, i => { const n = Math.floor(Number(i.value)); state.bottomStartIndex = n >= 1 ? n : null; refresh(); })),
      K.propRow("Suffix", suffixIn),
      K.propRow("", K.checkbox("Back-annotate linked schematics and channel overrides", {checked: true, onChange: v => { state.backAnnotate = v; refresh(); }})));
    const rail = el("div", null, "ui-workspace-controls");
    rail.append(K.section("Order of processing", {}, order), K.section("Board options", {}, ...optRows));

    const wrap = K.analysisTable(["Lock", "Side", "Current", "Proposed", "Back-annotation"], null, null, {tableClass: "ui-table pcb-ann-table"});
    const table = wrap.firstElementChild, tbody = table.tBodies[0], issuesEl = el("div");
    table.querySelector("th").title = "Locked designators are never changed";
    const stage = el("div", null, "ui-workspace-stage");
    stage.append(K.section("Proposed changes", {}, table, issuesEl));
    const split = el("div", null, "ui-split-workspace");
    split.append(rail, stage);
    const accept = {label: "Re-annotate", role: "primary", run: () => { applyChanges(); return false; }};
    const d = WaffleShell.dialog({title: "Positional re-annotate PCB", size: "large", labelWidth: 120, body: [split],
      actions: [{label: "Close", role: "dismiss"}, accept], initialFocus: order.querySelector("select")});

    function refresh(msg = "") {
      message = msg; known = ctx.revision?.();
      try {
        result = planPCB(ctx.project, board.id, {...state, room: state.room || undefined, selected, action: "annotate"});
        job = preparePCB(ctx.project, result, {backAnnotate: state.backAnnotate, locks: state.locks});
      } catch (e) { message = e.message; job = null; }
      render();
    }
    // The footer status shows the counts; a message about the last step takes its place until the next refresh.
    function render() {
      if (!result) return;
      const frag = document.createDocumentFragment();
      for (const r of result.rows) {
        const tr = el("tr"), lock = el("input", null, "ui-checkbox"), lockTd = el("td"), proposed = el("td", r.changed ? null : r.proposed);
        lock.type = "checkbox"; lock.checked = r.locked; lock.setAttribute("aria-label", "Lock " + r.current);
        lock.onchange = () => { state.locks[r.id] = lock.checked; refresh(); };
        lockTd.append(lock);
        if (r.changed) proposed.append(K.diff(r.current, r.proposed));
        if (r.duplicate) { proposed.dataset.state = "error"; proposed.title = "Duplicate designator"; }
        tr.append(lockTd, el("td", r.side), el("td", r.current), proposed,
          el("td", state.backAnnotate ? (r.backNote || (r.changed ? "Board only" : "—")) : "Off"));
        frag.append(tr);
      }
      tbody.replaceChildren(frag);
      const schN = job?.schematic.length || 0, ovN = job?.overrides.length || 0;
      const counts = WaffleI18n.plural(result.rows.length, "footprint") + " · " + result.changes.length + " to rename" +
        (state.backAnnotate ? " · " + schN + " schematic" + (ovN ? " · " + ovN + " channel override" + (ovN === 1 ? "" : "s") : "") : "");
      issuesEl.replaceChildren();
      if (result.issues.length) {
        const ul = el("ul", null, "ann-issues"); for (const m of result.issues) ul.append(el("li", m));
        issuesEl.append(K.section(result.issues.length + " note" + (result.issues.length === 1 ? "" : "s"), {collapsible: true, open: false}, ul));
      }
      d.update({status: message || counts});
      accept.button.disabled = !job || !(job.board.length + job.locks);
    }
    function applyChanges() {
      if (moved()) {
        // What is accepted is what was on show: changes the edit elsewhere made different are shown first.
        const shown = JSON.stringify(result.rows);
        refresh();
        if (JSON.stringify(result.rows) !== shown) { d.update({status: "The project changed. Review the changes again."}); return; }
      }
      if (!job) return;
      try {
        const fresh = preparePCB(ctx.project, result, {backAnnotate: state.backAnnotate, locks: state.locks}), touched = [];
        let counts = null;
        if (ctx.edit(() => { counts = fresh.execute(touched); }, "Positional re-annotate PCB", () => touched) === false) return;
        known = ctx.revision?.();
        const parts = [counts.board + " board designator" + (counts.board === 1 ? "" : "s")];
        if (counts.schematic) parts.push(counts.schematic + " schematic");
        if (counts.overrides) parts.push(counts.overrides + " channel override" + (counts.overrides === 1 ? "" : "s"));
        const msg = "Re-annotated " + parts.join(", ") + ". Undo reverts.";
        ctx.info(msg); state.locks = {}; refresh(msg);
      } catch (e) { d.update({status: e.message}); }
    }
    refresh();
    return d;
  }

  function openOverrides(ctx) {
    const project = ctx.project, mc = MC();
    if (!mc) { ctx.info("Multichannel module is not loaded."); return null; }
    const rows = mc.overrideRows(project);
    if (!rows.length) { ctx.info("This project has no multichannel instances. Add a Repeat(CH,1,4) sheet symbol or reuse a sheet first."); return null; }
    const K = WaffleUIKit, keyOf = r => r.instanceId + "|" + r.partKey;
    const rowByKey = new Map(rows.map(r => [keyOf(r), r])), drafts = new Map(rows.map(r => [keyOf(r), r.override])), inputsByKey = new Map();
    const countOverrides = () => { let n = 0; for (const [k, v] of drafts) { const r = rowByKey.get(k); if (v && r && v !== r.formula) n++; } return n; };
    const duplicateKeys = () => {
      const seen = new Map(), dups = new Set();
      for (const r of rows) { const k = keyOf(r), eff = upper((drafts.get(k) || "").trim() || r.formula); if (eff && !pending(eff)) pushMap(seen, eff, k); }
      for (const list of seen.values()) if (list.length > 1) for (const k of list) dups.add(k);
      return dups;
    };

    const {d, status, primaryBtn: applyBtn, show} = createDialog("pcb-ov-dialog", "Board-level channel designators", "Apply & sync board", () => {
      if (duplicateKeys().size) return;
      const touched = [{fields: ["multichannel"]}];
      if (ctx.edit(() => {
        const {project} = ctx, boards = pcbDocs(project), beforeRefs = new Map();
        for (const doc of boards) for (const it of doc.items) if (it.kind === "part") beforeRefs.set(it, it.ref);
        for (const r of rows) { const val = (drafts.get(keyOf(r)) || "").trim(); mc.setOverride(project, r.instanceId, r.partKey, val && val !== r.formula ? val : null); }
        mc.renameChannels(project, "*");
        for (const doc of boards) {
          const changed = doc.items.filter(it => it.kind === "part" && beforeRefs.get(it) !== it.ref);
          if (changed.length) touched.push({doc, items: changed});
        }
      }, "Update board-level channel designators", () => touched) === false) return;
      const count = countOverrides();
      ctx.info(count ? "Saved " + count + " channel designator override" + (count === 1 ? "" : "s") + "." : "All channel designators reset to formula.");
      d.close();
    });

    const body = el("div", null, "pcb-ov-body"), topBar = el("div", null, "pcb-ov-bar");
    const filterWrap = K.search({placeholder: "Filter channel or designator…", label: "Filter channel designators", onInput: () => render()});
    filterWrap.classList.add("pcb-ov-search"); const filter = filterWrap.input;
    globalThis.WaffleLazy?.queryFilter?.(filter, {domain: "parts", project: () => ctx.project, doc: () => ctx.doc, onReady: () => render(), onAccept: () => render()});
    topBar.append(filterWrap, K.button("Reset all to formula", {variant: "quiet", size: "sm", run: () => { for (const k of drafts.keys()) drafts.set(k, ""); render(); }}));

    const wrap = K.analysisTable(["Channel", "Sheet", "Logical", "Formula", "Board designator", "Source"], null, null, {wrapClass: "pcb-ov-wrap", tableClass: "ui-table pcb-ov-table"});
    const table = wrap.firstElementChild, tbody = table.tBodies[0];
    const emptyEl = K.empty({title: "No matching channel components", text: "Try a different filter or clear the search box.", actions: [K.button("Clear filter", {size: "sm", run: () => { filter.value = ""; render(); filter.focus(); }})], centred: true});
    emptyEl.hidden = true; wrap.append(emptyEl); body.append(topBar, wrap);

    function syncValidation() {
      const dups = duplicateKeys(), total = countOverrides();
      for (const [k, inp] of inputsByKey) { if (dups.has(k)) inp.setAttribute("aria-invalid", "true"); else inp.removeAttribute("aria-invalid"); }
      applyBtn.disabled = dups.size > 0;
      status.textContent = dups.size
        ? dups.size + " duplicate board designator" + (dups.size === 1 ? "" : "s") + " — resolve duplicates before applying"
        : WaffleI18n.plural(rows.length, "channel component") + " · " + total + " override" + (total === 1 ? "" : "s");
    }
    function render() {
      const rawQ = filter.value.trim(), q = rawQ.toLowerCase(), frag = document.createDocumentFragment();
      const qf = rawQ ? globalThis.WaffleQueryFilter?.compile?.(rawQ, ctx.project, ctx.doc, {domain: "parts"}) : null;
      const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
      inputsByKey.clear(); let shown = 0;
      for (const r of rows) {
        const k = keyOf(r), cur = drafts.get(k) || "", isOv = !!cur && cur !== r.formula;
        if (rawQ && (useQuery ? !(qf.matchesPart(cur || r.formula) || qf.matchesPart(r.logicalRef)) : !(r.channel + " " + r.sheetName + " " + r.logicalRef + " " + r.formula + " " + cur).toLowerCase().includes(q))) continue;
        shown++;
        const tr = el("tr"), tdIn = el("td"), tdBadge = el("td"), badge = K.badge(isOv ? "Override" : "Formula", isOv ? "info" : "");
        const inp = K.field({value: cur, placeholder: r.formula, label: "Board designator for " + r.logicalRef + " in " + r.channel, onInput: raw => {
          const v = raw.trim(), on = !!v && v !== r.formula;
          drafts.set(k, v); badge.textContent = on ? "Override" : "Formula";
          if (on) badge.dataset.tone = "info"; else delete badge.dataset.tone;
          syncValidation();
        }});
        inp.autocomplete = "off"; inp.spellcheck = false; inputsByKey.set(k, inp);
        tdIn.append(inp); tdBadge.append(badge);
        tr.append(el("td", r.channel), el("td", r.sheetName), el("td", r.logicalRef, "pcb-ov-ref"), el("td", r.formula, "pcb-ov-ref"), tdIn, tdBadge);
        frag.append(tr);
      }
      tbody.replaceChildren(frag); filterWrap.setCount(q ? shown + " / " + rows.length : "");
      table.hidden = !shown; emptyEl.hidden = !!shown; syncValidation();
    }
    render();
    return show(body, filter);
  }

  const workflows = {"pcb-annotate": {open: ctx => open(ctx)}, "board-channel-overrides": {open: ctx => openOverrides(ctx)}};
  return {ORDERS, SIDE_MODES, SCOPES, planPCB, planBackAnnotation, preparePCB, applyPCB, open, openOverrides, workflows};
})();
