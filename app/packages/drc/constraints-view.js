"use strict";
// Constraint Manager tool (Design › Constraint manager…) in the bottom dock: the spreadsheet, the Columns and
// Templates panels, the Spacing and DFA matrices and CSV export. The model lives in constraints.js
// (WaffleConstraints); this module is the UI and loads with it.
//
//   WaffleConstraintsView.open(ctx)
globalThis.WaffleConstraintsView = (() => {
  const R = () => globalThis.WaffleRules;
  const {COLUMNS, TABS, model, setCell, setCells, copyRange, pasteRange, setSpacing, setSpacingRow, deleteSpacingRow, setDfa, dfaRule, parseValue,
    templates, createTemplate, applyTemplate, csv, clone, plain, natural, r4, isNumCol, normRange, isClearable, csvCell} = globalThis.WaffleConstraints;
  const STORE = "atrium-constraints-v1";
  const loadPrefs = () => { try { const v = JSON.parse(globalThis.localStorage?.getItem(STORE) || "null"); return plain(v) ? v : {}; } catch { return {}; } };
  const savePrefs = v => { try { globalThis.localStorage?.setItem(STORE, JSON.stringify(v)); } catch { /* private window */ } };
  let openDialog = null;
  function open(ctx) {
    const host = globalThis.WaffleNavHost;
    if (openDialog?.isConnected) { openDialog.reveal?.(); openDialog.querySelector(".cm-search")?.focus(); return openDialog; }
    const project = () => host?.project?.() || ctx.project;
    // The manager re-reads the design on every use and stays with the project and draft it opened on.
    const owner = host && WaffleProjectSession.command(host, {live: true});
    const board0 = Waffle.currentBoard(project(), ctx.doc);
    if (!board0 && !project().documents.some(d => d.kind === "schematic")) { ctx.info?.("Open a schematic or board layout first."); return null; }
    const boardId = board0?.id || null;
    const board = () => project().documents.find(d => d.kind === "pcb" && (!boardId || d.id === boardId)) || null;
    const defs = () => host?.defs?.() || ctx.defs, revision = () => host?.revision?.() ?? ctx.revision?.() ?? 0, unit = () => host?.units?.() || "mm";
    const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
    const button = (text, fn, cls, title) => { const b = el("button", text, cls); if (!b.classList.contains("ui-tab")) b.classList.add("ui-button"); if (cls === "primary") b.dataset.variant = "primary"; b.type = "button"; b.onclick = fn; if (title) b.title = title; return b; };
    const prefs = loadPrefs();
    const state = {tab: TABS.some(([k]) => k === prefs.tab) ? prefs.tab : "nets", query: "", failing: false, sel: new Set(), anchor: null, cell: null, cellAnchor: null, range: null, per: {}};
    const per = tab => state.per[tab] ||= {order: Array.isArray(prefs[tab]?.order) ? prefs[tab].order : COLUMNS[tab]?.map(c => c.key) || [],
      hidden: new Set(Array.isArray(prefs[tab]?.hidden) ? prefs[tab].hidden : (COLUMNS[tab] || []).filter(c => c.hidden).map(c => c.key)),
      widths: plain(prefs[tab]?.widths) ? prefs[tab].widths : {}, sort: plain(prefs[tab]?.sort) ? prefs[tab].sort : {key: "name", dir: 1}, filters: {}};
    const remember = () => { const out = {tab: state.tab}; for (const [k, v] of Object.entries(state.per)) out[k] = {order: v.order, hidden: [...v.hidden], widths: v.widths, sort: v.sort}; savePrefs(out); };
    let M = null, mRev = -1;
    const getModel = () => { const r = revision(); if (!M || mRev !== r || M.doc !== board()) { M = model(project(), board(), defs(), {revision: r}); mRev = r; } return M; };

    // A tool in the bottom dock (modeless, over the board): the dock tab is its title and closes it, the failing count is
    // the tab's badge, and the sheet's summary and messages are the footer's status. d is the tool's content.
    const K = globalThis.WaffleUIKit;
    const d = el("div", null, "cm-tool"); d.dataset.grid = "";
    const summaryLine = WaffleUI.statusLine(""), summary = summaryLine.querySelector(".ui-status-text");
    const tabs = el("div", null, "cm-tabs ui-tabs"); tabs.dataset.strip = ""; tabs.setAttribute("role", "tablist");
    for (const [k, label] of TABS) { const b = button(label, () => switchTab(k), "cm-tab ui-tab"); b.setAttribute("role", "tab"); b.dataset.tab = k; tabs.append(b); }
    const tools = el("div", null, "ui-sheet-toolbar");
    const search = el("input", null, "cm-search ui-field"); search.type = "search"; search.placeholder = "Filter rows"; search.setAttribute("aria-label", "Filter rows");
    const failing = button("Failing only", () => { state.failing = !state.failing; failing.setAttribute("aria-pressed", String(state.failing)); repaint(); }, "cm-toggle", "Show only rows that fail a constraint");
    failing.setAttribute("aria-pressed", "false"); // a quiet toggle: the library's pressed face
    const colsBtn = button("Columns", () => toggleColumns(), null, "Show, hide and reorder columns");
    const tplBtn = button("Templates", () => toggleTemplates(), null, "ECSet-style templates: create from the selected net or pair, apply to the selected rows");
    const csvBtn = button("Export CSV…", () => exportCsv(), null, "Export this sheet as CSV");
    const runBtn = button("Check clearance", () => runClearance(), null, "Run the clearance check and count violations per class pair");
    for (const b of [failing, colsBtn, tplBtn, csvBtn, runBtn]) b.dataset.variant = "quiet";
    tools.setAttribute("role", "toolbar"); tools.setAttribute("aria-label", "Constraint manager");
    const find = WaffleUI.searchField(search, {cls: "cm-find", type: true});
    tools.append(find, failing, colsBtn, tplBtn, runBtn, el("span", null, "ui-toolbar-spacer"), csvBtn);
    const disposeQF = globalThis.WaffleLazy?.queryFilter?.(search, {domain: "nets", project, doc: board, onReady: () => repaint(), onAccept: () => { state.query = search.value; repaint(); }});
    const body = el("div", null, "ui-sheet-body ui-dialog-body"), wrap = el("div", null, "ui-sheet-wrap"); wrap.tabIndex = 0; wrap.setAttribute("role", "tabpanel");
    const table = el("table", null, "ui-sheet-grid"), colgroup = el("colgroup"), thead = el("thead"), tbody = el("tbody");
    const none = el("div"); // in place of the rows: what is missing and what makes it, or what hides it
    table.append(colgroup, thead, tbody); wrap.append(table, none);
    const side = el("div", null, "cm-side"); side.hidden = true;
    const matrix = el("div", null, "ui-sheet-wrap cm-matrix"); matrix.hidden = true; matrix.setAttribute("role", "tabpanel");
    body.append(wrap, matrix, side);
    // The footer: the sheet's summary, then the last message (an export, an edit, an error).
    const status = WaffleUI.statusLine(""), statusText = status.querySelector(".ui-status-text");
    status.classList.add("cm-status"); status.setAttribute("aria-live", "polite");
    const foot = el("div", null, "ui-split-foot-start"); foot.append(summaryLine, status);
    d.append(tabs, tools, body);
    let handle = null, closed = false;
    const cleanup = () => { if (closed) return; closed = true; clearTimeout(ft); clearTimeout(bgTimer); disposeQF?.(); remember(); grid.dispose(); off.forEach(f => f?.()); if (openDialog === d) openDialog = null; };
    // Closing from code (a project switch, a deleted board, Escape) closes the tool, as the dock tab's × does.
    d.close = () => { if (handle) handle.close(); else { cleanup(); d.remove(); } };
    d.reveal = () => handle?.reveal?.();
    const say = (t, bad) => { statusText.textContent = status.title = t; if (bad) status.dataset.tone = "danger"; else delete status.dataset.tone; };

    // -------- writing
    // One declared edit per commit (including multi-cell edits and range paste).
    function commit(label, fn) {
      try {
        const doc = board(), set = clone(R().effective(doc, project()));
        const what = fn(set, getModel());
        R().validate(R().normalize(clone(set)));
        const ok = (owner ? owner.edit : ctx.edit)(() => { R().store(board(), project(), set); }, label || "Edit constraints", [{fields: ["rules", "signals"]}]);
        if (ok === false) { say("This project is read-only.", true); return false; }
        say(Array.isArray(what) ? what.join("; ") : what || label);
        return true;
      } catch (e) { say(Waffle.units.told(e, "message", unit()), true); return false; }
    }

    // -------- grid
    const fmt = (c, v) => {
      if (v == null || v === "") return "";
      if (typeof v === "function") return "";
      if (c.kind === "bool") return v ? "Yes" : "No";
      if (c.kind === "choice") {
        const [type, field] = c.edit || [];
        const opt = type ? R().types[type]?.fields.find(x => x.key === field)?.options?.find(([k]) => k === v) : null;
        return opt ? opt[1] : String(v);
      }
      if (c.kind === "len") return typeof v === "number" ? String(R().units.value(v, unit())) : String(v);
      if (c.kind === "ps") return typeof v === "number" ? v.toFixed(1) : String(v);
      if (c.kind === "ohm") return typeof v === "number" ? v.toFixed(1) : String(v);
      if (c.kind === "num") return typeof v === "number" ? String(r4(v)) : String(v);
      return String(v);
    };
    const visibleCols = () => { const p = per(state.tab), all = COLUMNS[state.tab]; const order = [...p.order.filter(k => all.some(c => c.key === k)), ...all.map(c => c.key).filter(k => !p.order.includes(k))]; return order.map(k => all.find(c => c.key === k)).filter(c => !p.hidden.has(c.key)); };
    let cols = [], rows = [];
    const widthOf = c => per(state.tab).widths[c.key] || (c.key === "name" ? 160 : c.kind === "text" ? 120 : c.key === "status" ? 70 : Math.max(84, Math.round((c.label.length + unitLabel(c).length) * 6.4 + 22)));
    const cellUnit = c => c.kind === "len" || c.key === "widthActual" ? "\u00a0" + (unit() === "mil" ? "mil" : "mm") : c.kind === "ps" ? "\u00a0ps" : c.kind === "ohm" ? "\u00a0Ω" : "";
    const unitLabel = c => c.kind === "len" ? " (" + (unit() === "mil" ? "mil" : "mm") + ")" : c.kind === "ps" ? " (ps)" : c.kind === "ohm" ? " (Ω)" : "";
    function paintHead() {
      colgroup.replaceChildren(); let total = 0;
      for (const c of cols) { const g = el("col"); g.style.width = widthOf(c) + "px"; total += widthOf(c); colgroup.append(g); }
      table.style.width = total + "px";
      const p = per(state.tab), tr = el("tr"), fr = el("tr", null, "ui-sheet-filter-row");
      for (const c of cols) {
        const th = el("th"); th.scope = "col"; th.dataset.key = c.key; th.draggable = true;
        if (isNumCol(c)) th.classList.add("num");
        if (c.edit) th.classList.add("editable"); if (c.actual) th.classList.add("actual");
        th.setAttribute("aria-sort", p.sort.key === c.key ? (p.sort.dir < 0 ? "descending" : "ascending") : "none");
        // A header is a caption: the unit is in the cells; the tooltip names it, and a constraint column its family.
        const b = el("button", c.label, "ui-sheet-sort"); b.type = "button"; b.dataset.key = c.key; b.tabIndex = -1;
        b.title = (c.edit ? "Column family: constraints. " : "") + c.label + unitLabel(c) + ". " + (c.edit ? "Constraint (" + R().types[c.edit[0]].title + "). Double-click a cell to edit. " : c.actual ? "Actual value from the board. " : "") + "Click to sort · drag to move";
        if (p.sort.key === c.key) b.dataset.dir = p.sort.dir < 0 ? "▼" : "▲";
        const rs = el("span", null, "ui-sheet-resize"); rs.dataset.key = c.key;
        th.append(b, rs); tr.append(th);
        const fth = el("th"), input = el("input", null, "ui-sheet-filter ui-field"); input.dataset.key = c.key; input.value = p.filters[c.key] || ""; input.placeholder = "Filter";
        input.setAttribute("aria-label", "Filter " + c.label); fth.append(input); fr.append(fth);
      }
      thead.replaceChildren(tr, fr);
    }
    thead.onclick = e => {
      const b = e.target.closest(".ui-sheet-sort"); if (!b) return;
      const p = per(state.tab), k = b.dataset.key;
      p.sort = {key: k, dir: p.sort.key === k ? -p.sort.dir : 1}; clearCellSel(); remember(); repaint();
    };
    let ft = 0;
    thead.oninput = e => { const i = e.target.closest(".ui-sheet-filter"); if (!i) return; const p = per(state.tab); if (i.value.trim()) p.filters[i.dataset.key] = i.value; else delete p.filters[i.dataset.key]; clearCellSel(); clearTimeout(ft); ft = setTimeout(repaint, 120); };
    thead.onpointerdown = e => {
      const g = e.target.closest(".ui-sheet-resize"); if (!g) return;
      e.preventDefault(); e.stopPropagation();
      const c = cols.find(x => x.key === g.dataset.key), x0 = e.clientX, w0 = widthOf(c), colEl = colgroup.children[cols.indexOf(c)];
      globalThis.WafflePointerDrag.follow(g, e, {move: ev => { per(state.tab).widths[c.key] = Math.max(40, Math.min(600, Math.round(w0 + ev.clientX - x0))); colEl.style.width = widthOf(c) + "px"; table.style.width = cols.reduce((n, x) => n + widthOf(x), 0) + "px"; },
        end: remember});
    };
    let dragKey = null;
    const dropOf = e => e.target.closest?.("th[data-key], .cm-colitem[data-key]");
    function onDragStart(e) { if (e.target.closest?.(".ui-sheet-resize")) { e.preventDefault(); return; } const t = dropOf(e); if (!t) return; dragKey = t.dataset.key; e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", dragKey); } catch { /* old engines */ } }
    function onDragOver(e) {
      const t = dropOf(e); if (!dragKey || !t) return; e.preventDefault();
      const r = t.getBoundingClientRect(), vertical = t.classList.contains("cm-colitem"), before = vertical ? e.clientY < r.top + r.height / 2 : e.clientX < r.left + r.width / 2;
      for (const x of d.querySelectorAll(".drop-before,.drop-after")) x.classList.remove("drop-before", "drop-after");
      t.classList.add(before ? "drop-before" : "drop-after");
    }
    function onDrop(e) {
      const t = dropOf(e); if (!dragKey || !t) return; e.preventDefault();
      const p = per(state.tab), after = t.classList.contains("drop-after"), to = t.dataset.key;
      if (to !== dragKey) { const order = visibleOrder(); order.splice(order.indexOf(dragKey), 1); order.splice(order.indexOf(to) + (after ? 1 : 0), 0, dragKey); p.order = order; remember(); repaint(); if (!side.hidden && side.dataset.kind === "columns") paintColumns(); }
      dragKey = null;
    }
    const visibleOrder = () => { const p = per(state.tab), all = COLUMNS[state.tab].map(c => c.key); return [...p.order.filter(k => all.includes(k)), ...all.filter(k => !p.order.includes(k))]; };
    const onDragEnd = () => { dragKey = null; for (const x of d.querySelectorAll(".drop-before,.drop-after")) x.classList.remove("drop-before", "drop-after"); };
    for (const h of [thead, side]) { h.ondragstart = onDragStart; h.ondragover = onDragOver; h.ondrop = onDrop; h.ondragend = onDragEnd; }

    const value = (row, m, c) => c.key === "status" ? m.status : m.cells[c.key] ?? row[c.key];
    function sortedRows() {
      const Mo = getModel(), p = per(state.tab), rawQ = state.query.trim(), q = rawQ.toLowerCase();
      let list = Mo.rows(state.tab);
      if (rawQ) {
        const qf = globalThis.WaffleQueryFilter?.compile?.(rawQ, project(), board(), {defs: defs(), domain: "nets"});
        if (qf && (qf.mode === "query" || qf.mode === "error")) {
          list = list.filter(r => {
            const rowNets = Array.isArray(r.nets) ? r.nets
              : Array.isArray(r.netList) ? r.netList
              : r.group?.members ? r.group.members.flatMap(m => m.nets || [])
              : r.positive || r.negative ? [r.positive, r.negative].filter(Boolean)
              : [r.name];
            return rowNets.some(n => qf.matchesNet(n));
          });
        } else {
          list = list.filter(r => String(r.name).toLowerCase().includes(q) || String(r.classes || r.list || "").toLowerCase().includes(q));
        }
      }
      const filters = Object.entries(p.filters).map(([k, v]) => [COLUMNS[state.tab].find(c => c.key === k), v.trim().toLowerCase()]).filter(([c, v]) => c && v);
      // Sorting, filtering by a computed column or Failing only measure every row (cheap columns first; heavy ones on demand).
      const needs = state.failing || filters.some(([c]) => c.key !== "name") || p.sort.key !== "name";
      if (needs) {
        const sc = COLUMNS[state.tab].find(c => c.key === p.sort.key);
        list = list.map(r => { const m = Mo.metrics(state.tab, r); if (sc?.heavy || state.failing || filters.some(([c]) => c.heavy)) m.heavy?.(); return r; });
      }
      if (state.failing) list = list.filter(r => Mo.metrics(state.tab, r).status === "fail");
      for (const [c, v] of filters) list = list.filter(r => {
        const m = c.key === "name" ? null : Mo.metrics(state.tab, r), x = m ? value(r, m, c) : r.name;
        const s = typeof x === "number" ? fmt(c, x) : String(x ?? "");
        if (/^[<>]=?\s*[\d.]/.test(v) && typeof x === "number") { const n = parseFloat(v.replace(/^[<>]=?/, "")), y = c.kind === "len" ? R().units.value(x, unit()) : x; return v[0] === "<" ? (v[1] === "=" ? y <= n : y < n) : (v[1] === "=" ? y >= n : y > n); }
        return s.toLowerCase().includes(v);
      });
      const sc = COLUMNS[state.tab].find(c => c.key === p.sort.key) || COLUMNS[state.tab][0], dir = p.sort.dir || 1;
      const rank = {fail: 0, pass: 1, none: 2};
      const keyOf = r => { if (sc.key === "name") return r.name; const m = Mo.metrics(state.tab, r), v = value(r, m, sc); return sc.key === "status" ? rank[v] : v; };
      const decorated = list.map(r => [keyOf(r), r]);
      decorated.sort((a, b) => { const x = a[0], y = b[0]; if (x == null || x === "") return y == null || y === "" ? natural(a[1].name, b[1].name) : 1; if (y == null || y === "") return -1;
        const c = typeof x === "number" && typeof y === "number" ? x - y : natural(String(x), String(y)); return (c || natural(a[1].name, b[1].name)) * dir; });
      return decorated.map(x => x[1]);
    }
    const grid = WaffleWindowedTable(wrap, tbody, () => cols.length, paintRow);
    function inCellRange(rIdx, cIdx) {
      if (!state.range) return false;
      const {r0, r1, c0, c1} = normRange(state.range, rows.length, cols.length);
      return rIdx >= r0 && rIdx <= r1 && cIdx >= c0 && cIdx <= c1;
    }
    function paintRow(tr, row, i) {
      const Mo = getModel(), m = Mo.metrics(state.tab, row);
      m.heavy?.();
      tr.dataset.key = row.key; tr.className = (i % 2 ? "odd" : "") + (state.sel.has(row.key) ? " sel" : "");
      cols.forEach((c, cIdx) => {
        const v = value(row, m, c), td = el("td");
        td.dataset.c = c.key; td.dataset.cutTooltipHold = ""; // a hold shows a cut value (tooltip.js)
        if (c.key === "status") { const s = el("span", m.status === "fail" ? "Fail" : m.status === "pass" ? "Pass" : "—", "ui-badge cm-badge"); if (m.status === "fail" || m.status === "pass") s.dataset.tone = m.status === "fail" ? "danger" : "success"; td.append(s); }
        else { const t = fmt(c, v); td.textContent = /\d$/.test(t) ? t + cellUnit(c) : t; }
        if (isNumCol(c)) td.classList.add("num");
        if (c.edit) { td.classList.add("editable"); if (m.cells.inherited?.[c.key]) td.classList.add("inherited"); }
        if (m.fails.has(c.key)) td.classList.add("bad");
        if (c.actual && m.status === "pass" && !m.fails.has(c.key) && v != null && v !== "") td.classList.add("ok");
        if (inCellRange(i, cIdx)) td.classList.add("cell-sel");
        if (state.cell && state.cell.r === i && state.cell.c === cIdx) td.classList.add("cell-active");
        tr.append(td);
      });
    }
    // The matrix tabs (Spacing, DFA) have no rows to count: their summary names the tab and where the rules come from.
    const matrixTab = () => state.tab === "spacing" || state.tab === "dfa";
    function paintSummary() {
      const b = board(), name = TABS.find(([k]) => k === state.tab)[1];
      const scopeName = b ? b.name : (project().name || "Project") + " (Schematic)", source = project().rules ? "project rules" : "default rules";
      // The failing count is the tab's badge (none on a matrix sheet or without a board); the rest is the footer status.
      const show = (text, badge) => { summary.textContent = summaryLine.title = text; handle?.setBadge?.(badge); };
      if (matrixTab()) { show(scopeName + " · " + name + " · " + source, null); return; }
      const Mo = getModel(), all = Mo.rows(state.tab);
      let fails = 0, known = 0;
      for (const r of all) { const m = Mo.cached(state.tab, r); if (m) { known++; if (m.status === "fail") fails++; } }
      show(scopeName + " · " + name + ": " + all.length + " row" + (all.length === 1 ? "" : "s") + (rows.length !== all.length ? " (" + rows.length + " shown)" : "") +
        (b && known && known < all.length ? " · " + known + " checked" : !b ? " · schematic constraints (no PCB yet)" : "") + " · " + source,
        b && known ? WaffleUI.badge(fails + " failing", fails ? "danger" : "success") : null);
    }
    // Background: measure rows in chunks so the summary counts every failing row without blocking.
    let bgTimer = 0;
    function background() {
      clearTimeout(bgTimer);
      const tab = state.tab, Mo = getModel(), list = Mo.rows(tab);
      let i = 0;
      const step = () => {
        if (state.tab !== tab || Mo !== M || !d.isConnected) return;
        const end = Math.min(list.length, i + 300);
        for (; i < end; i++) Mo.metrics(tab, list[i]);
        paintSummary();
        if (i < list.length) bgTimer = setTimeout(step, 0);
      };
      bgTimer = setTimeout(step, 30);
    }
    function repaint() {
      runBtn.hidden = state.tab !== "spacing" || !board();
      if (matrixTab()) { wrap.hidden = true; matrix.hidden = false; paintMatrix(); paintSummary(); return; }
      wrap.hidden = false; matrix.hidden = true;
      cols = visibleCols(); K.keepFocus(thead, paintHead);
      let failed = false;
      try { rows = sortedRows(); } catch (e) { rows = []; failed = true; say(e.message, true); }
      grid.refresh(rows); paintNone(failed); paintSummary(); background();
    }
    // An empty tab says what goes there; an empty result says what hides the rows and shows them again. (Rows that could
    // not be read are neither: the footer says why.)
    const MAKE = {
      signals: ["No signals yet", "A signal carries one or more nets from end to end.", "Open Signals panel", "signals-panel"],
      classes: ["No net classes yet", "Tag nets in the Signals panel to give them the same rules.", "Open Signals panel", "signals-panel"],
      tags: ["No tags yet", "Tag signals or nets in the Signals panel to give them the same rules.", "Open Signals panel", "signals-panel"],
      pairs: ["No differential pairs yet", "Set a signal's kind to Differential in the Signals panel.", "Open Signals panel", "signals-panel"],
      groups: ["No matched groups yet", "A Matched Lengths rule makes a group of the nets it covers.", "Design rules…", "rules"],
      xsignals: ["No xSignals yet", "An xSignal is a path between two pins, through any series parts.", "xSignals…", "xsignal-wizard"]
    };
    function paintNone(failed) {
      const made = getModel().rows(state.tab).length, p = per(state.tab), [title, text, label, action] = MAKE[state.tab] || ["No nets yet", "Nets appear here once pins are connected."];
      table.hidden = !made;
      if (rows.length || failed) {
        const held = none.contains(none.ownerDocument.activeElement);
        none.replaceChildren();
        if (held) wrap.focus({preventScroll: true});
        return;
      }
      const all = () => { state.failing = false; failing.setAttribute("aria-pressed", "false"); state.query = search.value = ""; p.filters = {}; repaint(); };
      const onlyFailing = state.failing && !state.query.trim() && !Object.keys(p.filters).length;
      K.keepFocus(none, () => none.replaceChildren(made ? K.empty({text: onlyFailing ? "No row fails a constraint." : "No row matches the filter.", actions: [button("Show all rows", all)]})
        : K.empty({title, text, actions: host && action && (board() || action !== "xsignal-wizard") ? [button(label, () => host.act(action))] : []})));
    }
    const clearCellSel = () => { state.cell = state.cellAnchor = state.range = null; };
    function switchTab(k) {
      state.tab = k; state.sel.clear(); state.anchor = null; clearCellSel(); closeEditor();
      for (const b of tabs.children) {
        const selected = b.dataset.tab === k;
        if (selected) WaffleUI.labelBy(b, table, wrap, matrix);
        b.setAttribute("aria-selected", String(selected));
        b.tabIndex = selected ? 0 : -1;
      }
      find.hidden = failing.hidden = colsBtn.hidden = matrixTab(); tplBtn.hidden = k !== "nets" && k !== "pairs" && k !== "classes";
      if (!side.hidden && (side.dataset.kind === "columns" && matrixTab() || side.dataset.kind === "templates" && tplBtn.hidden)) side.hidden = true;
      if (!side.hidden) side.dataset.kind === "columns" ? paintColumns() : paintTemplates();
      wrap.scrollTop = 0; remember(); repaint();
    }
    search.oninput = () => { state.query = search.value; clearCellSel(); clearTimeout(ft); ft = setTimeout(repaint, 120); };

    // -------- selection and cross-probe
    function rowItems(row) {
      const Mo = getModel(), idx = Mo.index().nets, ids = [];
      let nets = [];
      if (state.tab === "nets") nets = [row.name];
      else if (state.tab === "pairs") nets = [row.positive, row.negative];
      else if (state.tab === "classes" || state.tab === "signals" || state.tab === "tags") nets = row.nets;
      else if (state.tab === "groups") nets = row.group.members.flatMap(m => m.nets || []);
      else if (state.tab === "xsignals") nets = row.netList;
      else if (row.scope) {
        if (row.scope.kind === "net") nets = [row.scope.value];
        else if (row.scope.kind === "netclass") nets = Mo.set.netClasses?.[row.scope.value] || [];
        else if (row.scope.kind === "diffpair") {
          const dp = (Mo.set.diffPairs || []).find(p => p.name === row.scope.value);
          if (dp) nets = [dp.positive, dp.negative];
        }
      }
      for (const n of nets) ids.push(...(idx.get(n)?.ids || []));
      return {ids, nets};
    }
    function crossProbe(row) {
      if (!host) return;
      const b = board(), curId = host.currentId?.(), {ids, nets} = rowItems(row);
      if (nets.length === 1 || state.tab === "pairs") host.setHighlight?.(nets[0] || "");
      let targetDoc = b?.id, picked = ids;
      if (!b) {
        const idx = getModel().index().nets; let fallback = null; picked = [];
        for (const n of nets) {
          const byDoc = idx.get(n)?.byDoc;
          if (byDoc?.has(curId)) picked.push(...byDoc.get(curId));
          else if (!fallback && byDoc?.size) fallback = byDoc.entries().next().value;
        }
        if (picked.length) targetDoc = curId;
        else if (fallback) [targetDoc, picked] = [fallback[0], [...fallback[1]]];
      }
      if (targetDoc && targetDoc !== curId) host.selectDocument?.(targetDoc);
      if (b || picked.length) host.select?.(picked.slice(0, 20000));
    }
    function setActiveCell(rIdx, cIdx, extend = false) {
      if (!rows.length || !cols.length) return;
      const r = Math.max(0, Math.min(rows.length - 1, rIdx));
      const c = Math.max(0, Math.min(cols.length - 1, cIdx));
      state.cell = {r, c};
      state.anchor = rows[r].key;
      if (extend && state.cellAnchor) {
        state.range = {r0: state.cellAnchor.r, c0: state.cellAnchor.c, r1: r, c1: c};
        const rLo = Math.min(state.cellAnchor.r, r), rHi = Math.max(state.cellAnchor.r, r);
        state.sel = new Set(rows.slice(rLo, rHi + 1).map(x => x.key));
      } else {
        state.cellAnchor = {r, c};
        state.range = {r0: r, c0: c, r1: r, c1: c};
        state.sel = new Set([rows[r].key]);
      }
      let x0 = 0; for (let k = 0; k < c; k++) x0 += widthOf(cols[k]);
      const cw = widthOf(cols[c]);
      if (x0 < wrap.scrollLeft) wrap.scrollLeft = x0;
      else if (x0 + cw > wrap.scrollLeft + wrap.clientWidth) wrap.scrollLeft = Math.max(0, x0 + cw - wrap.clientWidth);
      grid.scrollTo(r);
    }
    function nextEditableCell(r, c, step) {
      let nr = r, nc = c + step;
      while (nr >= 0 && nr < rows.length) {
        while (nc >= 0 && nc < cols.length) {
          if (cols[nc].edit) return {r: nr, c: nc};
          nc += step;
        }
        nr += step;
        nc = step > 0 ? 0 : cols.length - 1;
      }
      return null;
    }
    function selectedEditableTargets() {
      const out = [];
      if (state.range && rows.length && cols.length) {
        const {r0, r1, c0, c1} = normRange(state.range, rows.length, cols.length);
        for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (cols[c]?.edit) out.push({row: rows[r], col: cols[c], r, c});
      }
      return out;
    }
    let editor = null;
    const hasEditor = () => { if (editor && !editor.isConnected) editor = null; return !!editor; };
    function closeEditor() { if (editor) { editor.remove(); editor = null; } }
    wrap.onclick = e => {
      if (hasEditor() && (editor === e.target || editor.contains(e.target))) return;
      const tr = e.target.closest("tr[data-key]"); if (!tr) return;
      const td = e.target.closest("td[data-c]");
      const key = tr.dataset.key, i = rows.findIndex(r => r.key === key);
      const cIdx = td ? Math.max(0, cols.findIndex(x => x.key === td.dataset.c)) : 0;
      if (e.shiftKey && state.cellAnchor) {
        setActiveCell(i, cIdx, true);
      } else if (e.metaKey || e.ctrlKey) {
        state.sel.has(key) ? state.sel.delete(key) : state.sel.add(key);
        state.anchor = key;
        state.cell = {r: i, c: cIdx};
        state.cellAnchor = {r: i, c: cIdx};
        state.range = {r0: i, c0: cIdx, r1: i, c1: cIdx};
        grid.refresh();
      } else {
        setActiveCell(i, cIdx, false);
        crossProbe(rows[i]);
      }
      if (!side.hidden && side.dataset.kind === "templates") paintTemplates();
    };
    // -------- inline editing (single cell or multi-cell batch in ONE declared edit)
    function beginEdit(td, seedChar = null) {
      const key = td.parentElement.dataset.key, c = cols.find(x => x.key === td.dataset.c), row = rows.find(r => r.key === key);
      if (!c?.edit || !row) return;
      if (state.tab === "groups" && !row.rule) { say("Group " + row.name + " is not a Matched Lengths rule; its tolerance comes from the length tuning manager.", true); return; }
      closeEditor();
      const Mo = getModel(), m = Mo.metrics(state.tab, row), v = m.cells[c.key];
      const [type, field] = c.edit, f = R().types[type]?.fields.find(x => x.key === field);
      const multiTargets = selectedEditableTargets().filter(t => c.kind === "choice" ? t.col.key === c.key : t.col.kind === c.kind);
      const useMulti = multiTargets.length > 1 && multiTargets.some(t => t.row.key === row.key && t.col.key === c.key);
      let input;
      const u = unit(), isSelect = (c.kind === "choice" || c.kind === "bool") && seedChar == null;
      if (isSelect) {
        input = el("select", null, "ui-field"); input.dataset.gridEditing = "";
        const addOpt = (lbl, val) => { const o = el("option", lbl); o.value = val; input.append(o); };
        if (c.kind === "choice") {
          for (const [k, lbl] of f?.options || []) addOpt(lbl, String(k));
          input.value = v != null ? String(v) : (f?.def != null ? String(f.def) : "");
        } else {
          if (f?.optional) addOpt("—", "");
          addOpt("Yes", "true"); addOpt("No", "false");
          input.value = v == null ? (f?.optional ? "" : "false") : (v ? "true" : "false");
        }
      } else {
        input = el("input", null, "ui-field"); input.dataset.gridEditing = "";
        input.value = seedChar != null ? seedChar : (c.kind === "len" && typeof v === "number" ? String(R().units.value(v, u)) : v ?? "");
        input.placeholder = c.key === "profile" ? "Profile name (blank: none)" : u;
      }
      input.setAttribute("aria-label", c.label + " for " + (useMulti ? multiTargets.length + " selected cells" : row.name));
      td.replaceChildren(input); editor = input; input.focus();
      if (input.select && seedChar == null) input.select();
      let done = false;
      // leaving: the project is being left and the manager closes with it (input.leave): a value that does not
      // read is dropped, as on blur, with no error on a closing card.
      const finish = (ok, move = null, leaving = false) => {
        if (done) return; done = true;
        if (ok) {
          let val;
          try { val = parseValue(c, input.value, u); } catch (e) { closeEditor(); if (!leaving) { say(e.message, true); grid.refresh(); wrap.focus(); } return; }
          if (useMulti) {
            commit("Edit " + multiTargets.length + " cells", (set, M2) => {
              const res = setCells(set, state.tab, multiTargets.map(t => ({row: t.row, key: t.col.key, value: val})), M2, unit());
              return "Updated " + WaffleI18n.plural(res.count, "cell");
            });
          } else {
            commit("", (set, M2) => setCell(set, state.tab, row, c.key, val, M2, unit()));
          }
        }
        editor = null;
        if (move && state.cell) {
          if (move === "next" || move === "prev") {
            const nxt = nextEditableCell(state.cell.r, state.cell.c, move === "next" ? 1 : -1);
            if (nxt) setActiveCell(nxt.r, nxt.c, false); else grid.refresh();
          } else setActiveCell(state.cell.r + move[0], state.cell.c + move[1], false);
        } else grid.refresh();
        wrap.focus();
      };
      if (isSelect) input.onchange = () => finish(true);
      input.onkeydown = e => {
        if (e.key === "Enter") { e.preventDefault(); finish(true, [1, 0]); }
        else if (e.key === "Tab") { e.preventDefault(); finish(true, e.shiftKey ? "prev" : "next"); }
        else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
      };
      input.leave = () => finish(!isSelect, null, true); // (a select's choice is committed as it changes)
      input.onblur = () => {
        if (isSelect) {
          const P = globalThis.WaffleSelectPopup;
          const box = P?.isOpen?.() && P.field?.() === input ? P.element?.() : null;
          if (box) {
            // Popup dismissal via click-outside/scroll/resize removes `box` without firing `focusout`
            // and means the user did not change the option -> cancel without creating a spurious rule.
            let mo = null;
            const checkClosed = () => setTimeout(() => {
              if (done) { mo?.disconnect(); return; }
              const ae = input.ownerDocument.activeElement;
              if (ae === input || (box.isConnected && box.contains(ae))) return;
              mo?.disconnect();
              finish(false);
            }, 0);
            box.addEventListener("focusout", checkClosed, {once: true});
            if (box.parentNode && globalThis.MutationObserver) {
              mo = new MutationObserver(() => { if (!box.isConnected) checkClosed(); });
              mo.observe(box.parentNode, {childList: true});
            }
            return;
          }
          // Unchanged blur on <select> (onchange already handles option changes) -> cancel cleanly.
          finish(false);
          return;
        }
        finish(true);
      };
    }
    wrap.ondblclick = e => {
      if (hasEditor() && (editor === e.target || editor.contains(e.target))) return;
      const td = e.target.closest("td.editable"); if (td) beginEdit(td);
    };
    function cellNodeAt(rIdx, cIdx) {
      const row = rows[rIdx], col = cols[cIdx];
      if (!row || !col) return null;
      const tr = tbody.querySelector('tr[data-key="' + CSS.escape(row.key) + '"]');
      return tr?.querySelector('td[data-c="' + CSS.escape(col.key) + '"]') || null;
    }
    function doCopy() {
      const rg = state.range || (state.cell ? {r0: state.cell.r, c0: state.cell.c, r1: state.cell.r, c1: state.cell.c} : null);
      if (!rg || !rows.length || !cols.length) return "";
      const {r0, r1, c0, c1} = normRange(rg, rows.length, cols.length);
      if (r0 > r1 || c0 > c1) return "";
      const text = copyRange(getModel(), state.tab, rows, cols, {r0, c0, r1, c1}, unit());
      const rCount = r1 - r0 + 1, cCount = c1 - c0 + 1;
      say("Copied " + rCount + "×" + cCount + " cell" + (rCount * cCount === 1 ? "" : "s") + ".");
      return text;
    }
    function doPaste(text) {
      if (!rows.length || !cols.length || !text) return;
      const rg = state.range ? normRange(state.range, rows.length, cols.length) : null;
      const validRg = rg && rg.r0 <= rg.r1 && rg.c0 <= rg.c1 ? rg : null;
      const anchor = validRg ? {r: validRg.r0, c: validRg.c0} : (state.cell && state.cell.r < rows.length && state.cell.c < cols.length ? state.cell : {r: 0, c: Math.max(0, cols.findIndex(c => c.edit))});
      commit("Paste constraints", (set, M2) => {
        const res = pasteRange(set, M2, state.tab, rows, cols, anchor, text, unit(), validRg);
        return "Pasted " + res.count + " cell" + (res.count === 1 ? "" : "s") + (res.skipped ? " (" + res.skipped + " read-only skipped)" : "") + ".";
      });
      grid.refresh();
    }
    wrap.addEventListener("copy", e => {
      if (hasEditor()) return;
      const text = doCopy();
      if (text && e.clipboardData) { e.preventDefault(); e.clipboardData.setData("text/plain", text); }
    });
    wrap.addEventListener("paste", e => {
      if (hasEditor()) return;
      const text = e.clipboardData?.getData("text/plain");
      if (text != null) { e.preventDefault(); doPaste(text); }
    });
    wrap.onkeydown = e => {
      if (e.target !== wrap || !rows.length || !cols.length) return;
      const cur = state.cell || {r: Math.max(0, rows.findIndex(r => r.key === state.anchor)), c: 0};
      const mod = e.metaKey || e.ctrlKey;
      const nav = {ArrowDown: [cur.r + 1, cur.c, true], ArrowUp: [cur.r - 1, cur.c, true], ArrowRight: [cur.r, cur.c + 1, false], ArrowLeft: [cur.r, cur.c - 1, false],
        Home: [mod ? 0 : cur.r, 0, false], End: [mod ? rows.length - 1 : cur.r, cols.length - 1, false]}[e.key];
      if (nav) {
        e.preventDefault();
        setActiveCell(nav[0], nav[1], e.shiftKey);
        if (nav[2] && !e.shiftKey) crossProbe(rows[state.cell.r]);
      } else if (e.key === "Tab") {
        e.preventDefault();
        const nxt = nextEditableCell(cur.r, cur.c, e.shiftKey ? -1 : 1);
        if (nxt) setActiveCell(nxt.r, nxt.c, false);
      } else if (e.key === "F2" || e.key === "Enter") {
        const ec = cols[cur.c]?.edit ? cur.c : cols.findIndex(c => c.edit);
        if (ec >= 0) {
          if (ec !== cur.c) setActiveCell(cur.r, ec, false);
          else grid.scrollTo(cur.r);
          const td = cellNodeAt(cur.r, ec);
          if (td) { e.preventDefault(); beginEdit(td); }
        }
      } else if (e.key === "Delete" || e.key === "Backspace") {
        const targets = selectedEditableTargets();
        if (!targets.length) return;
        e.preventDefault();
        const clearable = targets.filter(t => isClearable(t.col));
        if (!clearable.length) { say(targets.length === 1 ? targets[0].col.label + " needs a value." : "Selected constraints are required and cannot be cleared.", true); return; }
        const skipped = targets.length - clearable.length;
        commit("Clear " + WaffleI18n.plural(clearable.length, "cell"), (set, M2) => {
          const res = setCells(set, state.tab, clearable.map(t => ({row: t.row, key: t.col.key, value: null})), M2);
          return "Cleared " + res.count + " cell" + (res.count === 1 ? "" : "s") + (skipped ? " (" + skipped + " required kept)" : "") + ".";
        });
        grid.refresh();
      } else if (!mod && !e.altKey && e.key.length === 1 && cols[cur.c]?.edit) {
        grid.scrollTo(cur.r);
        const td = cellNodeAt(cur.r, cur.c);
        const isDropdown = cols[cur.c].kind === "bool" || cols[cur.c].kind === "choice";
        if (td) { e.preventDefault(); beginEdit(td, e.key === " " && isDropdown ? null : e.key); }
      }
    };

    // -------- columns panel
    function toggleColumns() { if (!side.hidden && side.dataset.kind === "columns") { side.hidden = true; return; } side.dataset.kind = "columns"; side.hidden = false; paintColumns(); }
    const paintSide = draw => K.redraw(side, draw, () => [side.dataset.kind + " " + state.tab, project(), board()]), paintColumns = () => paintSide(drawColumns), paintTemplates = () => paintSide(drawTemplates);
    function drawColumns() {
      const p = per(state.tab), list = el("div", null, "cm-collist"); list.setAttribute("role", "list");
      for (const k of visibleOrder()) {
        const c = COLUMNS[state.tab].find(x => x.key === k), item = el("label", null, "cm-colitem"); item.dataset.key = k; item.draggable = true; item.setAttribute("role", "listitem");
        const box = el("input"); box.type = "checkbox"; box.checked = !p.hidden.has(k); box.disabled = k === "name";
        box.onchange = () => { box.checked ? p.hidden.delete(k) : p.hidden.add(k); clearCellSel(); remember(); repaint(); };
        item.append(box, el("span", c.label + (c.edit ? " ✎" : "")));
        list.append(item);
      }
      side.replaceChildren(el("h3", "Columns"), el("p", "Drag to reorder. ✎ marks constraints you can edit.", "cm-hint"), list,
        button("Reset columns", () => { delete state.per[state.tab]; delete prefs[state.tab]; remember(); repaint(); paintColumns(); }));
    }
    // -------- templates panel (ECSets)
    function toggleTemplates() { if (!side.hidden && side.dataset.kind === "templates") { side.hidden = true; return; } side.dataset.kind = "templates"; side.hidden = false; paintTemplates(); }
    function drawTemplates() {
      const Mo = getModel(), list = templates(Mo.set), kind = state.tab === "pairs" ? "pair" : "net";
      const picked = rows.filter(r => state.sel.has(r.key));
      const memberNames = state.tab === "classes" ? picked.flatMap(r => r.nets) : picked.map(r => r.name);
      const box = el("div", null, "cm-tpl");
      box.append(el("h3", "Templates (ECSets)"), el("p", "A template is a net class or pair class whose rules carry its constraints. Nets or pairs that join it follow them.", "cm-hint"));
      const name = el("input"); name.placeholder = "New template name"; name.setAttribute("aria-label", "New template name");
      name.value = state.template || ""; name.oninput = () => { state.template = name.value; };
      const one = picked.length === 1 && state.tab !== "classes" ? picked[0] : null;
      const make = button("Create from " + (one ? one.name : "selected " + kind), () => {
        if (!one) { say("Select one " + kind + " row to copy its constraints.", true); return; }
        if (commit("", set => { const r = createTemplate(set, name.value.trim(), kind === "pair" ? {pair: one.name} : {net: one.name}, getModel()); return "Template " + r.template + " created: " + r.rules.join(", "); })) { state.template = ""; paintTemplates(); }
      });
      make.disabled = !one;
      box.append(el("label", "From the selected row", "cm-hint"), name, make);
      const ul = el("div", null, "cm-tpl-list");
      for (const t of list.filter(t => t.kind === kind)) {
        const item = el("div", null, "cm-tpl-item"); item.dataset.key = t.name;
        const ap = button("Apply to " + memberNames.length + " selected", () => {
          if (!memberNames.length) { say("Select the " + kind + " rows to apply " + t.name + " to.", true); return; }
          if (commit("", set => { const r = applyTemplate(set, t.name, memberNames); return "Applied " + t.name + " to " + r.added + " more " + kind + (r.added === 1 ? "" : "s") + " (" + r.members + " in all)."; })) paintTemplates();
        });
        ap.disabled = !memberNames.length;
        item.append(el("strong", t.name), el("span", t.members.length + " " + kind + (t.members.length === 1 ? "" : "s") + " · " + WaffleI18n.plural(t.rules.length, "rule"), "cm-hint"), ap);
        item.title = t.rules.join(", ");
        ul.append(item);
      }
      if (!ul.children.length) ul.append(el("p", "No " + kind + " templates yet.", "cm-hint"));
      box.append(ul);
      side.replaceChildren(box);
    }
    // -------- spacing and DFA matrices
    let clearanceHits = null;
    function runClearance() {
      try {
        const doc = board(), out = R().checkBoard(doc, defs(), R().effective(doc, project()), {types: ["clearance"], limit: 5000});
        const Mo = getModel(), cls = Object.entries(Mo.set.netClasses || {}), byNet = new Map();
        for (const [c, ns] of cls) for (const n of ns) { if (!byNet.has(n)) byNet.set(n, []); byNet.get(n).push(c); }
        const netOf = new Map(); for (const i of doc.items) if (i.net) netOf.set(i.id, i.net);
        clearanceHits = new Map();
        for (const v of out.violations) {
          // (copper without a polygon is no object: the finding tells its net)
          const [m, n] = v.copper ? v.subject.nets : [netOf.get(v.id), netOf.get(v.otherId)], a = byNet.get(m) || ["All"], b = byNet.get(n) || ["All"];
          for (const x of a) for (const y of b) { const k = [x, y].sort().join("\u0001"); clearanceHits.set(k, (clearanceHits.get(k) || 0) + 1); }
        }
        say(out.total + " clearance violation" + (out.total === 1 ? "" : "s") + " (" + out.stats.ms + " ms)." , out.total > 0);
        paintMatrix();
      } catch (e) { say(e.message, true); }
    }
    function matrixInput(valueMm, placeholder, onSet, label, source) {
      const i = el("input", null, source ? "ui-field ui-field-number" : "ui-field"), u = unit();
      if (source) i.dataset.valueSource = source;
      i.value = i.defaultValue = valueMm == null ? "" : String(R().units.value(valueMm, u)); i.placeholder = placeholder ?? ""; i.setAttribute("aria-label", label);
      i.onchange = () => {
        if (i.value === i.defaultValue) return;
        let v;
        try { v = parseValue({key: "x"}, i.value, u); } catch (e) { say(e.message, true); i.value = i.defaultValue; return; }
        if (onSet(v) === false) i.value = i.defaultValue; else i.defaultValue = i.value;
      };
      i.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); i.onchange(); } }; // the keyboard stays in the field
      return i;
    }
    // What is chosen for the next rule stays while the matrix is drawn again, its gap in mm: the units may be others then.
    function keepAdding(bar, choices, gap, u) {
      const {chosen = [], mm = .2} = state.adding || {};
      chosen.forEach((v, i) => { if ([...choices[i].options].some(o => o.value === v)) choices[i].value = v; });
      gap.value = String(R().units.value(mm, u));
      bar.onchange = () => { const mm = R().units.parse(gap.value, u); state.adding = {chosen: choices.map(c => c.value), mm: Number.isFinite(mm) ? mm : undefined}; };
      bar.append(...choices, gap);
    }
    const paintMatrix = () => K.redraw(matrix, drawMatrix, () => [state.tab, project(), board()]);
    function drawMatrix() {
      const Mo = getModel();
      if (state.tab === "spacing") {
        const sp = Mo.spacing(), u = unit(), t = el("table", null, "cm-mtx"); // (u: a length is read in the unit it was drawn in)
        t.setAttribute("aria-label", "Class-to-class clearance");
        const hr = el("tr"); hr.append(el("th", "Clearance (" + unit() + ")"));
        for (const n of sp.names) hr.append(el("th", n));
        t.append(hr);
        sp.names.forEach((a, i) => {
          const tr = el("tr"); tr.append(el("th", a));
          sp.names.forEach((b, j) => {
            const td = el("td");
            if (j < i) { td.className = "mirror"; td.textContent = ""; tr.append(td); return; }
            const c = sp.cell(a, b), hits = clearanceHits?.get([a, b].sort().join("\u0001")) || 0;
            const inp = matrixInput(c.own ? c.gap : null, c.gap != null ? String(R().units.value(c.gap, unit())) : "", v => commit("", set => setSpacing(set, a, b, v, unit())), "Clearance " + a + " to " + b, c.own ? "authored" : "inherited");
            td.title = c.own ? "Rule " + c.rule : "Inherited from " + (c.rule || "defaults") + ". Type a value to add a class-to-class rule.";
            td.append(inp);
            if (clearanceHits) { const b2 = el("span", hits ? String(hits) : "✓", "cm-hits " + (hits ? "fail" : "pass")); b2.title = hits ? WaffleI18n.plural(hits, "violation") : "No violations"; td.append(b2); }
            tr.append(td);
          });
          t.append(tr);
        });
        // Per-net, per-pair, and same-net spacing rows beneath the class-to-class matrix.
        const secHead = el("div", null, "ui-section-head cm-spacing-sec");
        secHead.append(el("h3", "Per-Net & Per-Pair Spacing Rules", "ui-section-title"));
        const addBar = el("div", null, "cm-spacing-add");
        const scopeOpts = () => {
          const out = [["all:", "All"]];
          for (const n of sp.nets) out.push(["net:" + n, "Net: " + n]);
          for (const p of sp.pairs) out.push(["diffpair:" + p, "Pair: " + p]);
          for (const c of sp.names.filter(x => x !== "All")) out.push(["netclass:" + c, "Class: " + c]);
          return out;
        };
        const parseOpt = val => { const i = val.indexOf(":"); const k = val.slice(0, i), v = val.slice(i + 1); return k === "all" ? {kind: "all"} : {kind: k, value: v}; };
        const addOpts = (sel, opts) => { for (const [val, lbl] of opts) { const o = el("option", lbl); o.value = val; sel.append(o); } };
        const selType = el("select", null, "ui-field"); selType.setAttribute("aria-label", "Spacing rule type");
        addOpts(selType, [["clearance", "Different-net clearance"], ["sameNetClearance", "Same-net clearance"]]);
        const opts = scopeOpts();
        const selA = el("select", null, "ui-field"); selA.setAttribute("aria-label", "First scope"); addOpts(selA, opts);
        if (opts.length > 1) selA.value = opts[1][0];
        const selB = el("select", null, "ui-field"); selB.setAttribute("aria-label", "Second scope"); addOpts(selB, opts);
        selType.onchange = () => { if (selType.value === "sameNetClearance") selB.value = selA.value; };
        selA.onchange = () => { if (selType.value === "sameNetClearance") selB.value = selA.value; };
        const gapInp = el("input", null, "ui-field ui-field-number"); gapInp.placeholder = u; gapInp.setAttribute("aria-label", "Clearance gap");
        const addBtn = button("Add spacing rule", () => {
          let v; try { v = parseValue({key: "gap", kind: "len"}, gapInp.value, u); } catch (e) { say(e.message, true); return; }
          if (commit("Add spacing rule", set => setSpacingRow(set, parseOpt(selA.value), parseOpt(selB.value), v, {type: selType.value, unit: unit()}))) { state.adding = null; paintMatrix(); }
        });
        keepAdding(addBar, [selType, selA, selB], gapInp, u); addBar.append(addBtn);

        const rt = el("table", null, "cm-dfa-list"), rh = el("tr");
        WaffleUI.labelBy(secHead.firstElementChild, rt);
        for (const h of ["Rule", "Kind", "Scope 1", "Scope 2", "Gap (" + unit() + ")", ""]) rh.append(el("th", h));
        rt.append(rh);
        for (const row of sp.rows) {
          const tr = el("tr"); tr.dataset.key = row.id;
          tr.append(
            el("td", row.name),
            el("td", row.type === "sameNetClearance" ? "Same-net" : "Different-net"),
            el("td", row.scope1Label),
            el("td", row.scope2Label)
          );
          const tdGap = el("td");
          tdGap.append(matrixInput(row.gap, "", v => {
            const ok = commit("Edit spacing row", set => setSpacingRow(set, row.scope1, row.scope2, v, {type: row.type, ruleId: row.id, unit: unit()}));
            if (ok) paintMatrix();
            return ok;
          }, "Gap for " + row.name, "authored"));
          const tdDel = el("td");
          const delBtn = button("Remove", () => {
            if (commit("Remove spacing row", set => deleteSpacingRow(set, row.id))) paintMatrix();
          });
          delBtn.dataset.variant = "quiet"; delBtn.dataset.size = "sm";
          tdDel.append(delBtn);
          tr.append(tdGap, tdDel);
          rt.append(tr);
        }
        if (!sp.rows.length) {
          const tr = el("tr"), td = el("td", "No per-net, per-pair, or same-net spacing rules yet.");
          td.colSpan = 6; tr.append(td); rt.append(tr);
        }
        matrix.replaceChildren(
          el("p", "Class-to-class clearance. Blank cells inherit (grey). The lower triangle mirrors the upper one. Check clearance counts violations per pair.", "cm-hint"),
          t, secHead, addBar, rt
        );
        return;
      }
      // DFA
      const D = globalThis.WaffleDFA, r = dfaRule(Mo.set, false);
      const head2 = el("div", null, "cm-dfa-head");
      if (!D) { matrix.replaceChildren(el("p", "The DFA module (dfa.js) is not loaded.", "cm-hint")); return; }
      if (!r) {
        // No rule yet: the library's empty state; Add DFA rule is secondary (a live-editing tool has no primary).
        const add = button("Add DFA rule", () => { if (commit("", set => { dfaRule(set, true); return "DFA spacing rule added with the starter matrix."; })) repaint(); });
        const text = "Add one with the starter package matrix (0402–0402 " + Waffle.units.format(.2, unit()) + ", BGA–any " + Waffle.units.format(1, unit()) + " …).";
        matrix.replaceChildren(K.empty({title: "No DFA spacing rule", text, actions: [add]})); return;
      }
      const en = el("input"); en.type = "checkbox"; en.checked = r.enabled; en.onchange = () => commit("", set => setDfa(set, {enabled: en.checked}));
      const mSel = el("select"); for (const [k, v] of [["body", "Body to body"], ["courtyard", "Courtyard to courtyard"]]) mSel.add(new Option(v, k)); mSel.value = r.measure;
      mSel.onchange = () => commit("", set => setDfa(set, {measure: mSel.value}));
      const sSel = el("select"); for (const [k, v] of [["same", "Same side (through-hole: both)"], ["both", "Both sides"]]) sSel.add(new Option(v, k)); sSel.value = r.sides;
      sSel.onchange = () => commit("", set => setDfa(set, {sides: sSel.value}));
      const dg = matrixInput(r.defaultGap, "", v => { if (v == null) return say("Default gap needs a value.", true); commit("", set => setDfa(set, {defaultGap: v}, unit())); }, "Default gap");
      const lab = (t, c) => { const l = el("label", null, "cm-field"); l.append(el("span", t), c); return l; };
      head2.append(lab("Enabled", en), lab("Measure", mSel), lab("Sides", sSel), lab("Default gap (" + unit() + ")", dg));
      const doc = board();
      const counts = doc ? D.boardTypes(doc, defs()) : new Map();
      const showAll = !doc || state.dfaAll === true;
      const types = ["any", ...D.TYPES.map(([k]) => k).filter(k => showAll || counts.has(k) || r.matrix.some(e => e.a === k || e.b === k))];
      if (doc) {
        const allBtn = button(showAll ? "Board package types" : "All package types", () => { state.dfaAll = !showAll; paintMatrix(); });
        head2.append(allBtn);
      }
      const t = el("table", null, "cm-mtx");
      t.setAttribute("aria-label", "Package-pair gaps");
      const hr = el("tr"); hr.append(el("th", "Gap (" + unit() + ")"));
      for (const k of types) { const th = el("th", D.label(k)); th.title = counts.get(k) ? counts.get(k) + " on this board" : ""; hr.append(th); }
      t.append(hr);
      types.forEach((a, i) => {
        const tr = el("tr"), th = el("th", D.label(a) + (counts.get(a) ? " · " + counts.get(a) : "")); tr.append(th);
        types.forEach((b, j) => {
          const td = el("td");
          if (j < i) { td.className = "mirror"; tr.append(td); return; }
          const e = r.matrix.find(x => x.a === a && x.b === b || x.a === b && x.b === a);
          const eff = a === "any" || b === "any" ? (e?.gap ?? null) : D.gapFor(r, a, b);
          td.append(matrixInput(e ? e.gap : null, eff != null ? String(R().units.value(eff, unit())) : "", v => commit("", set => setDfa(set, {a, b, gap: v}, unit())), "DFA gap " + a + " to " + b, e ? "authored" : "inherited"));
          tr.append(td);
        });
        t.append(tr);
      });
      if (!doc) {
        matrix.replaceChildren(head2, el("p", "Package-pair gaps. Add a PCB layout to run live DFA spacing checks against placed packages.", "cm-hint"), t);
        return;
      }
      const res = D.check(doc, defs(), r, {limit: 1000});
      const vt = el("table", null, "cm-dfa-list"), vh = el("tr");
      vt.setAttribute("aria-label", "DFA violations");
      for (const h of ["Components", "Packages", "Gap", "Required"]) vh.append(el("th", h));
      vt.append(vh);
      for (const v of res.violations.slice(0, 300)) {
        const tr = el("tr"); tr.tabIndex = 0;
        tr.append(el("td", v.refs.join(" ↔ ")), el("td", v.types.map(D.label).join(" ↔ ")), el("td", String(R().units.value(v.actual, unit())), "num bad"), el("td", String(R().units.value(v.required, unit())), "num"));
        tr.onclick = () => { if (host) { if (host.currentId?.() !== doc.id) host.selectDocument?.(doc.id); host.select?.([v.id, v.otherId], v.id); host.centerOn?.(v.at); } };
        vt.append(tr);
      }
      const note = el("p", res.violations.length ? res.violations.length + " DFA violation" + (res.violations.length === 1 ? "" : "s") + " among " + WaffleI18n.plural(res.parts, "component") + " (" + res.ms + " ms). Click one to show it." : "No DFA violations among " + WaffleI18n.plural(res.parts, "component") + ".", "cm-hint" + (res.violations.length ? " bad" : ""));
      matrix.replaceChildren(head2, el("p", "Package-pair gaps. Blank cells use the type–any entries, then the default gap (grey shows the effective value). Live while placing and dragging (Tools › Rule checks › Live DFA spacing check).", "cm-hint"), t, note, vt);
    }
    // -------- CSV
    async function exportCsv() {
      say("");
      try {
        const Mo = getModel(), text = state.tab === "dfa" ? "" : csv(Mo, state.tab, {keys: cols.map(c => c.key), rows});
        const name = (board()?.name || project().name || "Project").replace(/[\\/:*?"<>|]/g, "-") + "-constraints-" + state.tab + ".csv";
        const out = state.tab !== "dfa" ? text : [["a", "b", "gap (mm)"], ...(dfaRule(Mo.set, false)?.matrix || []).map(e => [e.a, e.b, e.gap])].map(l => l.map(csvCell).join(",")).join("\r\n") + "\r\n";
        if (await (host?.exportFile || ctx.exportFile)(name, out) !== false) say("Exported " + name);
      } catch (e) { say(e.message, true); }
    }
    d.addEventListener("keydown", e => { if (e.key === "Escape" && !hasEditor()) { e.preventDefault(); d.close(); } });
    // -------- live updates: edits, undo, other tools
    // The manager belongs to the project it was opened on: it closes when another project is shown (leaving the
    // project first commits a cell being edited, as its blur would), or when its board is deleted.
    let rt = 0;
    const gone = () => boardId && !project().documents.some(x => x.id === boardId);
    const live = () => {
      if (!d.isConnected || hasEditor()) return;
      if (!side.hidden && side.dataset.kind === "templates") paintTemplates();
      repaint();
    };
    const changed = () => { if (gone()) { d.close(); return; } clearTimeout(rt); rt = setTimeout(live, 150); };
    const off = [host?.on?.("change", changed),
      host?.on?.("document", () => { if (gone()) d.close(); }),
      host?.on?.("replace", detail => { if (detail?.sameProject) changed(); else d.close(); }),
      globalThis.WaffleLeaveProject?.register?.("constraint-manager", {order: "input", ask(t) { if (!t.sameProject && !t.inactive && hasEditor()) editor.leave?.(); return true; }})];
    document.body.append(d);
    openDialog = d;
    switchTab(state.tab);
    // Hosted by the tool surface in the bottom dock where there is one; without it (a headless page) the content stands alone.
    const shell = globalThis.WaffleShell;
    if (shell?.openTool) shell.openTool({id: "constraints", title: "Constraint manager", isCurrent: owner.isCurrent, scope: "any", defaultHost: "bottom", preferredDockArea: "bottom",
      defaultSize: {w: 1000, h: 380}, minSize: {w: 420, h: 200}, rememberPosition: true, tearable: false, className: "ui-split-dialog cm-dialog",
      build(ctx) { handle = ctx; return {content: d, footer: foot}; }, focus: () => search.focus(), onClose: cleanup}).then(h => {
        if (!h) { cleanup(); return; }
        const tool = handle; handle = {setBadge: n => tool.setBadge(n), close: () => h.close(), reveal: () => h.reveal()};
        paintSummary();
      }, e => { cleanup(); ctx.info?.(e.message); });
    else { document.body.append(d, foot); search.focus(); }
    return d;
  }

  // Design › Constraint manager… (editor action "constraints", loaded on first use by WaffleLazy).
  if (globalThis.WaffleNavCommon?.ready && typeof document !== "undefined")
    WaffleNavCommon.ready(h => h.registerAction("constraints", () => open({project: h.project(), doc: h.doc(), defs: h.defs(), info: h.info, edit: h.edit, exportFile: h.exportFile})));

  return Object.freeze({open});
})();
