"use strict";
// The Bill of materials dialog (Reports › Bill of materials…). The collector, grid model, views and
// exports live in bom.js (WaffleBOM); this module is the UI: app/lazy.js loads it on demand after WaffleBOM.
//   WaffleBOMUI.open(ctx) -> the dialog
globalThis.WaffleBOMUI = (() => {
  const {clean, upper} = globalThis.Waffle.partParameters;
  const {collect, columns, build, prepareSearch, queryMatches, localQueryMatches, rowHints, report, views, findView, saveView, deleteView,
    viewVariant, gridDefaults, sortList, editable: editableKey, planEdit, applyChanges, dnpValue, tsv, field, statusText: STATUS_TEXT, compress,
    csv, xlsx, html, printable, fileName, previousMismatchOrder, defaults: {columns: defaultColumns, groupBy: defaultGroups}} = globalThis.WaffleBOM;

  // ---------------------------------------------------------------------- UI
  // An ActiveBOM-style editor: a virtualised grid (only visible rows exist in
  // the DOM, one delegated listener per event type), draggable and resizable
  // columns, multi-key sort, grouping with expandable lines, per-column
  // filters, inline editing as single undo steps, a solutions pane and named
  // views stored in the project.
  const STORE = "atrium-bom-v1";
  function loadPrefs() {
    try { const v = JSON.parse(globalThis.localStorage?.getItem(STORE) || "null"); return v && typeof v === "object" ? v : {}; }
    catch { return {}; }
  }
  function savePrefs(v) { try { globalThis.localStorage?.setItem(STORE, JSON.stringify(v)); } catch {} }
  const DEFAULT_WIDTH = {line: 58, status: 110, comment: 150, description: 220, designator: 170, footprint: 150, libref: 120, quantity: 72,
    manufacturer: 130, mpn: 180, supplier: 110, supplierPn: 140, stock: 80, price: 80, lifecycle: 90, dnp: 56, document: 150};
  const SEVERE = new Set(["duplicate", "out-of-stock", "obsolete", "eol"]);
  const DNP_HELP = "DNP means do not populate: the part stays in the design but is not fitted on the assembled board, so it is left out of the lines. " +
    "Mark parts in the DNP column, with a DNP parameter, or as Not Fitted in a variant.";
  const PANEL_MIN = 200, PANEL_MAX = 520;
  // Lines up to this many render at once, so scrolling never touches the DOM; longer lists render a
  // window of rows with a screenful of slack each side, replaced only when the view leaves it.
  const RENDER_ALL = 150;
  // Inline optimiser hints in the Lines grid.
  const T = globalThis.WaffleI18n?.define?.({
    "bom.hint.chip": "{suggestions} · −{lines}",
    "bom.hint.chip_label": "Show only lines with suggestions",
    "bom.hint.mark_label": "{suggestions}. {key} opens them.",
    "bom.hint.region": "Suggestions for line {line}",
    "bom.hint.apply": "Apply",
    "bom.hint.dismiss": "Dismiss",
    "bom.hint.show": "Show in Optimise",
    "bom.hint.close": "Close suggestions",
    "bom.hint.changes": "Changes",
    "bom.hint.why": "Why",
    "bom.hint.guarantee": "Never lowers a rating: the part kept meets or beats every known voltage, power, tolerance, temperature coefficient and dielectric of the lines it replaces.",
    "bom.hint.guarantee_notation": "The same part written one way: nothing about the part changes.",
    "bom.hint.advice": "Advice only: Waffle never changes a value or a footprint for you.",
    "bom.hint.applied": "Applied “{title}” to {parts}. Undo reverts it in one step.",
    "bom.hint.dismissed": "Hint dismissed for this project. Columns › Hints shows it again.",
    "bom.hint.heading": "Hints",
    "bom.hint.setting": "Show optimiser hints in the lines",
    "bom.hint.restore_all": "Show dismissed hints again ({count})",
    "bom.hint.hidden": "Hidden in Lines",
    "bom.hint.restore": "Show again",
    "bom.hint.detail": "{suggestions} · {key} opens them",
    "bom.hint.keys": "{key} or {escape} closes",
    "bom.hint.kind_merge": "Merge",
    "bom.hint.kind_package": "Package",
    "bom.hint.kind_cover": "Near-duplicates",
    "bom.hint.kind_series": "E-series",
    "bom.hint.kind_bias": "DC bias",
    "bom.hint.kind_power": "Power"
  }) || ((k, p) => k + (p ? " " + Object.values(p).join(" ") : ""));
  const HINT_KIND = {merge: () => T("bom.hint.kind_merge"), package: () => T("bom.hint.kind_package"), cover: () => T("bom.hint.kind_cover"),
    series: () => T("bom.hint.kind_series"), bias: () => T("bom.hint.kind_bias"), power: () => T("bom.hint.kind_power")};
  const hintSeverity = hs => hs.some(h => h.severity === "error") ? "error" : hs.some(h => h.severity === "warning") ? "warning" : "info";

  function open(ctx) {
    const project = ctx.project;
    const live = () => ctx.currentProject?.() || project;
    const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
    const button = (text, fn, cls) => {
      const b = el("button", text, cls); b.type = "button";
      b.classList.add("ui-button");
      if (cls === "bom-hint-apply") b.dataset.variant = "primary";
      b.onclick = fn;
      return b;
    };
    // A designator chip (the library chip): locates its part; it is a token, not a button face.
    const chip = (text, fn) => { const b = el("button", text, "ui-chip bom-chip"); b.type = "button"; b.onclick = fn; return b; };
    const small = (text, fn) => { const b = button(text, fn); b.dataset.size = "sm"; return b; };
    const count = (n, one, many = one + "s") => globalThis.WaffleI18n?.plural?.(n, one, many) ?? n + " " + (n === 1 ? one : many);
    const prefs = loadPrefs();
    const O = globalThis.WaffleBOMOptimiser;
    const personal = {
      columns: Array.isArray(prefs.columns) ? prefs.columns : gridDefaults(project),
      order: Array.isArray(prefs.order) ? prefs.order : null,
      groupBy: Array.isArray(prefs.groupBy) ? prefs.groupBy : defaultGroups.slice(),
      sort: sortList(prefs.sort).length ? sortList(prefs.sort) : [{key: "designator", dir: 1}],
      widths: prefs.widths && typeof prefs.widths === "object" ? prefs.widths : {},
      pinned: Number.isInteger(prefs.pinned) ? prefs.pinned : 2, filters: {}, query: "", showDnp: !!prefs.showDnp
    };
    const state = {
      tab: prefs.tab === "optimise" && O ? "optimise" : "lines", viewName: findView(project, prefs.viewName) ? prefs.viewName : "",
      source: prefs.source === "pcb" || prefs.source === "schematic" ? prefs.source : null,
      board: Waffle.currentBoard(project, ctx.doc)?.id,
      ...personal, format: ["csv", "xlsx", "html"].includes(prefs.format) ? prefs.format : "csv",
      titleBlock: prefs.titleBlock !== false, expanded: new Set(), active: {r: 0, c: 0}, anchor: null, solutions: new Map(), offers: new Map(),
      hints: prefs.hints !== false, hintsOnly: false, strip: null,
      panelOpen: prefs.panelOpen !== false, panelWidth: Number.isFinite(prefs.panelWidth) ? Math.max(PANEL_MIN, Math.min(PANEL_MAX, prefs.panelWidth)) : 272
    };
    if (state.viewName) Object.assign(state, viewState(findView(project, state.viewName)));
    let collected, all, rows = [], shown = [], flat = [], cols = [], rowH = 24, editor = null, optView = null, designFilter, searchIndex;
    // Hints: the analysis behind them (shared with the Optimise tab), its key, the hints per grid line,
    // the flat index of the line whose hint strip is open and that strip's measured height.
    let hintAnalysis = null, hintKey = "", hintData = null, lineHints = new Map(), stripAt = -1, stripH = 72, hintTimer = 0, hintIdle = 0, optStale = false;
    // Dismissed hints are kept per project name (the host gives the page no path that outlives a session).
    const projectKey = () => clean(live().name) || "untitled";
    const dismissed = O?.dismissals ? O.dismissals(projectKey()) : null;
    const keymap = globalThis.WaffleKeymap;
    const stripBinding = "Mod+.", stripKeySpoken = keymap?.display(stripBinding, true) || "Control+Period";
    const leadW = () => state.hints && O?.hints ? 42 : 28;
    function viewState(v) {
      return {columns: v.columns || defaultColumns.slice(), order: v.order || null, groupBy: v.groupBy || defaultGroups.slice(),
        sort: v.sort?.length ? v.sort : [{key: "designator", dir: 1}], widths: {...(v.widths || {})}, pinned: v.pinned ?? 2,
        filters: {...(v.filters || {})}, query: v.query || "", showDnp: !!v.showDnp, ...(v.source ? {source: v.source} : {}), ...(typeof v.variant === "string" ? {variant: v.variant} : {})};
    }
    const remember = () => {
      const keep = {source: state.source, format: state.format, titleBlock: state.titleBlock, tab: state.tab, viewName: state.viewName, hints: state.hints,
        panelOpen: state.panelOpen, panelWidth: state.panelWidth};
      if (!state.viewName) Object.assign(keep, {columns: state.columns, order: state.order, groupBy: state.groupBy, sort: state.sort,
        widths: state.widths, pinned: state.pinned, showDnp: state.showDnp});
      else Object.assign(keep, {columns: prefs.columns, order: prefs.order, groupBy: prefs.groupBy, sort: prefs.sort, widths: prefs.widths, pinned: prefs.pinned, showDnp: prefs.showDnp});
      Object.assign(prefs, keep); savePrefs(prefs);
    };

    // ------------------------------------------------------------ skeleton
    const K = globalThis.WaffleUIKit;
    const hintChip = el("button", "", "ui-chip bom-hint-chip"); hintChip.type = "button";
    hintChip.onclick = () => { state.hintsOnly = !state.hintsOnly; if (state.tab !== "lines") showTab("lines"); refilter(); paintSummary(); paintHintUI(); };
    hintChip.hidden = true; hintChip.setAttribute("aria-pressed", "false");

    const sourceSelect = el("select", null, "ui-field"); sourceSelect.setAttribute("aria-label", "BOM source");
    const viewSelect = el("select", null, "ui-field"); viewSelect.setAttribute("aria-label", "BOM view");
    const variantSelect = el("select", null, "ui-field"); variantSelect.setAttribute("aria-label", "Assembly variant");
    const search = el("input", null, "ui-field"); search.type = "search"; search.placeholder = "Search"; search.setAttribute("aria-label", "Search BOM lines"); search.value = state.query;
    // DNP (do not populate): parts kept in the design but left off the assembled board, from a DNP
    // parameter, the DNP column or a variant that marks them Not Fitted (Altium's model). They never
    // count in a line; this toggle lists them, struck through, in lines of their own.
    const dnpCount = el("span", null, "ui-count");
    const dnpToggle = K.checkbox("Show DNP parts", {meta: dnpCount, onChange: on => { state.showDnp = on; regroup({layoutChanged: false}); }});
    const dnpCheck = dnpToggle.querySelector("input"); dnpCheck.id = "bom-show-dnp";
    dnpCheck.setAttribute("aria-describedby", "bom-dnp-help");
    dnpToggle.title = DNP_HELP;
    const dnpHelp = el("span", DNP_HELP, "visually-hidden"); dnpHelp.id = "bom-dnp-help";
    const variantField = K.toolbarField("Variant", variantSelect), viewField = K.toolbarField("View", viewSelect), searchBox = WaffleUI.searchField(search);
    const disposeQF = globalThis.WaffleLazy?.queryFilter?.(search, {domain: "parts", project: live, onReady: () => refilter()});

    const table = el("table", null, "ui-sheet-grid"), colgroup = el("colgroup"), thead = el("thead"), tbody = el("tbody");
    table.append(colgroup, thead, tbody); table.setAttribute("role", "grid"); table.setAttribute("aria-label", "Bill of materials lines");
    const gridWrap = el("div", null, "ui-sheet-wrap"); gridWrap.tabIndex = 0; gridWrap.append(table);
    // Columns: a collapsible side panel (like ActiveBOM's Properties › Columns). Its open state and
    // width are remembered; the edge drags to resize and the chevron (or the slim rail) hides it.
    const panel = el("aside", null, "ui-drawer bom-columns"); panel.id = "bom-columns"; panel.setAttribute("aria-label", "Columns");
    const panelBody = el("div", null, "bom-panel-body"); panelBody.id = "bom-columns-body";
    const panelTitle = el("strong", "Columns", "bom-panel-title");
    const panelFold = K.iconButton("chevron", "Hide columns panel", {size: "sm", run: () => setPanel(!state.panelOpen)});
    panelFold.classList.add("bom-panel-fold");
    panelFold.setAttribute("aria-controls", panelBody.id);
    const panelHead = el("div", null, "bom-panel-head"); panelHead.append(panelTitle, panelFold);
    const panelEdge = el("div", null, "ui-splitter bom-panel-edge"); panelEdge.setAttribute("role", "separator"); panelEdge.setAttribute("aria-orientation", "vertical");
    panelEdge.setAttribute("aria-label", "Columns panel width"); panelEdge.tabIndex = 0;
    panelEdge.setAttribute("aria-valuemin", String(PANEL_MIN)); panelEdge.setAttribute("aria-valuemax", String(PANEL_MAX));
    panel.append(panelEdge, panelHead, panelBody);
    function setPanel(open, width = state.panelWidth) {
      state.panelOpen = open; state.panelWidth = Math.max(PANEL_MIN, Math.min(PANEL_MAX, Math.round(width)));
      panel.classList.toggle("collapsed", !open);
      panelBody.hidden = !open; panelEdge.hidden = !open;
      panel.style.width = open ? state.panelWidth + "px" : "";
      panelFold.setAttribute("aria-expanded", String(open));
      panelFold.setAttribute("aria-label", open ? "Hide columns panel" : "Show columns panel");
      panelFold.title = open ? "Hide columns" : "Show columns";
      panelEdge.setAttribute("aria-valuenow", String(state.panelWidth));
      remember(); syncScrollMode();
    }
    panelEdge.onpointerdown = e => {
      if (e.button) return;
      e.preventDefault();
      const x0 = e.clientX, w0 = state.panelWidth;
      panelEdge.classList.add("is-dragging");
      globalThis.WafflePointerDrag.follow(panelEdge, e, {move: ev => { state.panelWidth = Math.max(PANEL_MIN, Math.min(PANEL_MAX, Math.round(w0 - (ev.clientX - x0)))); panel.style.width = state.panelWidth + "px"; },
        end: () => { panelEdge.classList.remove("is-dragging"); setPanel(true); }});
    };
    panelEdge.onkeydown = e => {
      const d = {ArrowLeft: 16, ArrowRight: -16}[e.key];
      if (d) { e.preventDefault(); setPanel(true, state.panelWidth + d); }
    };
    // The collapsed rail is the handle: a press anywhere on it opens the panel.
    panel.addEventListener("click", e => { if (!state.panelOpen && !e.target.closest(".bom-panel-fold")) setPanel(true); });
    const body = el("div", null, "ui-sheet-body"); body.append(gridWrap, panel);
    const detail = el("div", null, "bom-detail");
    const notes = el("div", null, "bom-notes");
    // The lines over the selected line's detail and the notes, which keep the height of their content. A split layout,
    // so it fills the dialog's body edge to edge.
    const lines = el("div", null, "ui-split bom-split");
    lines.append(body, detail, notes);

    const format = el("select", null, "ui-field"); format.setAttribute("aria-label", "Export format");
    format.add(new Option("CSV (.csv)", "csv"));
    format.add(new Option("Excel workbook (.xlsx)", "xlsx"));
    format.add(new Option("Web page (.html)", "html"));
    const binary = typeof ctx.exportBytes === "function" || !globalThis.WaffleHost;
    if (!globalThis.WaffleZip?.create || !binary) {
      format.options[1].disabled = true;
      format.options[1].textContent += globalThis.WaffleZip?.create ? " · not available in this app" : " · unavailable";
      if (state.format === "xlsx") state.format = "csv";
    }
    format.value = state.format;
    const titleLabel = K.checkbox("Title block", {checked: state.titleBlock, onChange: on => { state.titleBlock = on; remember(); }});
    // The footer's status: the last message, else what the open tab counts (the lines, or the optimiser's metrics).
    let message = "", optSummary = "";
    // Print… and Export PDF… open the shared report dialog (print-report.js): paper, orientation and
    // a preview, then the system print panel. Mod+P while the BOM is open does the same.
    const exporter = {label: "Export…", role: "primary", default: false, run: () => exportNow().then(() => false)};
    const d = globalThis.WaffleShell.dialog({title: "Bill of materials · " + live().name, size: "workspace", labelWidth: 120, className: "bom-dialog",
      tabs: O ? {items: [["lines", "Lines"], ["optimise", "Optimise"]], value: state.tab, onChange: t => showTab(t)} : undefined,
      toolbar: [K.toolbarField("Source", sourceSelect), variantField, viewField, searchBox, dnpToggle, dnpHelp, hintChip],
      body: [lines], footStart: [titleLabel, format], status: " ",
      actions: [{label: "Print…", role: "utility", run: () => { printReport("print"); return false; }},
        {label: "Export PDF…", role: "utility", run: () => { printReport("pdf"); return false; }},
        {label: "Cancel", role: "dismiss"}, exporter],
      initialFocus: () => gridWrap, onClose: cleanup});
    d.dataset.grid = "";
    const strip = d.querySelector(".ui-tabs[data-strip]");
    const statusText = d.querySelector(".ui-dialog-status .ui-status-text");
    function say(text) { message = text || ""; paintStatus(); }
    const titleNode = d.querySelector("h2");
    // The title follows the project (a rename, a replace); the status shows the last message or the tab's counts.
    function paintStatus() {
      titleNode.textContent = "Bill of materials · " + live().name;
      statusText.textContent = message || (state.tab === "optimise" ? optSummary : summaryText());
    }
    d.dataset.printTarget = "";
    d.addEventListener("atrium-print", e => { e.stopPropagation(); printReport(e.detail?.mode === "pdf" ? "pdf" : "print"); });
    // Escape first leaves a cell editor or a hint strip; only then does it cancel the dialog.
    d.addEventListener("keydown", e => {
      if (e.key !== "Escape" || e.defaultPrevented || (!editor && !state.strip)) return;
      e.preventDefault();
      if (editor) cancelEdit(); else closeStrip(true);
    }, true);

    function settings() {
      return {source: state.source, pair: state.board, columns: state.columns, groupBy: state.groupBy, sort: state.sort, titleBlock: state.titleBlock,
        filters: state.filters, query: state.query, showDnp: state.showDnp, solutions: state.solutions, view: undefined, name: state.viewName || undefined,
        variant: state.variant};
    }
    const baseName = () => { const n = live().name; return state.tab === "optimise" ? n + "-optimised" : n; };
    // The dialog follows Undo when recollecting. Each calculation belongs to
    // the exact collection it started with, including the original placements.
    const designRevision = () => WaffleProjectSession.authoredRevision(ctx);
    let owner, revision;
    const staleLines = "The bill of materials changed. Reopen it to refresh the lines.";
    const currentCollection = source => d.open && ctx.isCurrent?.() !== false && source === collected &&
      live() === owner && designRevision() === revision;
    async function currentReport() {
      if (!currentCollection(collected)) {
        // The lines of an older design are collected again, and shown before they are used.
        recollect();
        throw Error(currentCollection(collected) ? "The bill of materials changed. Review the lines again." : staleLines);
      }
      if (state.tab === "optimise" && optView) return optView.report({titleBlock:state.titleBlock});
      const source = collected, options = settings(), request = designMatches();
      const matches = await request?.promise;
      if (!currentCollection(source) || request && !request.current()) throw Error("The bill of materials changed. Try again.");
      return report(live(), options, source, matches ?? undefined);
    }
    async function exportNow() {
      say("");
      try {
        const r = await currentReport(), base = baseName();
        let saved;
        if (state.format === "xlsx") {
          const bytes = xlsx(r), name = fileName(base, "xlsx");
          saved = typeof ctx.exportBytes === "function" ? await ctx.exportBytes(name, bytes) : await ctx.exportFile(name, bytes);
          if (saved) ctx.info?.("Exported " + name);
        } else {
          const name = fileName(base, state.format);
          saved = await ctx.exportFile(name, state.format === "csv" ? csv(r) : html(r));
          if (saved) ctx.info?.("Exported " + name);
        }
        if (saved) say("Exported " + count(r.lineCount, "line") + ".");
      } catch (e) { say(e.message || String(e)); }
    }
    async function printReport(mode) {
      say("");
      try {
        const source = collected;
        const R = globalThis.WafflePrintReport || await globalThis.WaffleLazy?.need("WafflePrintReport");
        if (!R) throw Error("Printing is unavailable in this build.");
        if (!currentCollection(source)) throw Error("The bill of materials changed. Try again.");
        const base = baseName();
        R.open(ctx, {mode, title: "Bill of materials", report: async () => printable(await currentReport(), base)});
      } catch (e) { say(e.message || String(e)); }
    }

    // --------------------------------------------------------------- data
    function sources() {
      sourceSelect.replaceChildren();
      const docs = live().documents || [], sheets = docs.filter(x => x.kind === "schematic");
      if (sheets.length) sourceSelect.add(new Option("Schematic · " + count(sheets.length, "sheet"), "schematic"));
      for (const b of docs.filter(x => x.kind === "pcb")) sourceSelect.add(new Option("Board · " + b.name, "pcb:" + b.id));
    }
    // Variants: the active one by default; "" is the base design.
    function paintVariants() {
      const V = globalThis.WaffleVariants, list = V ? V.list(live()) : [];
      variantField.hidden = !list.length;
      variantSelect.replaceChildren(new Option("Base design", ""), ...list.map(v => new Option(v.name, v.id)));
      const {id, lost} = viewVariant(live(), state.variant);
      state.variant = id;
      variantSelect.value = id;
      if (lost) say(lost + " Showing " + (Waffle.variants.find(live(), {id})?.name || "the base design") + ".");
    }
    function paintViews() {
      viewSelect.replaceChildren(new Option("My layout", ""));
      for (const v of views(live())) viewSelect.add(new Option(v.name, v.name));
      viewSelect.value = state.viewName;
    }
    function recollect(layoutChanged = false) {
      if (!d.open || ctx.isCurrent?.() === false) return;
      paintVariants();
      const next = collect(live(), {source: state.source, pair: state.board, variant: state.variant,
        [previousMismatchOrder]: collected?.mismatches});
      const before = collected?.params;
      layoutChanged ||= !state.columns.length || before?.length !== next.params.length || next.params.some((name, i) => name !== before[i]);
      collected = next; owner = live(); revision = designRevision();
      state.offers.clear();
      state.source = collected.source; state.board = collected.board?.id;
      sourceSelect.value = collected.source === "pcb" ? "pcb:" + state.board : "schematic";
      if (layoutChanged) {
        all = columns(collected);
        const keys = all.map(c => c.key);
        state.order = [...(state.order || []).filter(k => keys.includes(k)), ...keys.filter(k => !(state.order || []).includes(k))];
        state.columns = state.columns.filter(k => keys.includes(k));
        if (!state.columns.length) state.columns = defaultColumns.slice();
      }
      regroup({layoutChanged});
      if (optView) { if (state.tab === "optimise") { optView.update(collected, analysisNow()); optStale = false; } else optStale = true; }
      scheduleHints();
    }
    function rebuildRows() {
      rows = build(collected, state, all);
      lineHints = state.hints && hintData ? rowHints(rows, hintData) : new Map();
      indexRows();
    }
    function indexRows() {
      searchIndex?.cancel();
      searchIndex = prepareSearch(rows, state.columns);
    }
    function regroup({layoutChanged = true, rebuild = true} = {}) {
      // A live dialog can receive a replacement on Undo. Refresh the rows
      // before presenting that project's name or accepting a new export.
      if (!currentCollection(collected)) return recollect(layoutChanged);
      const previous = cols;
      if (layoutChanged) {
        state.columns = state.order.filter(k => state.columns.includes(k));
        cols = state.columns.map(k => all.find(c => c.key === k)).filter(Boolean);
      }
      const keep = activeId();
      if (rebuild) rebuildRows();
      else if (cols.length !== previous.length || cols.some(c => !previous.includes(c))) indexRows();
      refilter(keep);
      if (layoutChanged) { paintHead(); paintPanel(); }
      paintNotes(); paintSummary(); paintHintUI(); remember();
      dnpCheck.checked = state.showDnp;
      const dnp = collected.dnp?.length || 0;
      dnpCount.textContent = dnp ? String(dnp) : ""; dnpCount.hidden = !dnp;
    }
    function designMatches() {
      const labs = globalThis.WaffleLabs, source = state.query;
      if (!labs?.designQueryIntent(source)) {
        designFilter?.controller.abort();
        designFilter = null;
        return null;
      }
      if (designFilter?.current()) return designFilter;
      designFilter?.controller.abort();
      const controller = new AbortController(), {signal} = controller, snapshot = collected;
      const current = () => !signal.aborted && currentCollection(snapshot) && state.query === source && labs.butterEnabled("query");
      const promise = labs.designQueryService(source).then(service => {
        if (!current()) return null;
        return service && queryMatches(service,snapshot,source,{signal,revision,isCurrent:current,enabled:() => labs.butterEnabled("query")});
      });
      return designFilter = {controller,current,promise};
    }
    function refilter(keepId) {
      const request = designMatches();
      if (!request) {
        gridWrap.removeAttribute("aria-busy");
        const localMatches = localQueryMatches(collected, state.query);
        displayRows(searchIndex.filter(state, localMatches), keepId);
        return;
      }
      gridWrap.setAttribute("aria-busy","true");
      request.promise.then(matches => {
        if (!request.current()) return;
        gridWrap.removeAttribute("aria-busy");
        displayRows(searchIndex.filter(state,matches),keepId);
        paintSummary();
      }, error => {
        if (!request.current()) return;
        gridWrap.removeAttribute("aria-busy");
        displayRows([],keepId);
        say(error.message);
        paintSummary();
      });
    }
    function displayRows(filtered,keepId) {
      shown = filtered;
      if (state.hintsOnly && state.hints) shown = shown.filter(r => lineHints.has(r));
      flatten();
      if (keepId) { const i = flat.findIndex(f => f.type === "line" && f.row.parts.some(p => p.id === keepId)); if (i >= 0) state.active.r = i; }
      clamp();
      if (!hold) { paintRows(); paintDetail(); }
    }
    const lineKey = row => row.parts[0]?.id || row.first;
    const sameParts = (a, b) => a.parts.length === b.parts.length && a.parts.every((p, i) => p === b.parts[i]);
    const activeId = () => flat[state.active.r]?.row.parts[0]?.id;
    function flatten() {
      flat = [];
      for (const row of shown) {
        flat.push({type: "line", row});
        if (row.parts.length > 1 && state.expanded.has(lineKey(row))) for (const part of row.parts) flat.push({type: "part", row, part});
      }
      locateStrip();
    }
    // The open hint strip sits under its line; the virtualised grid accounts for its height.
    function locateStrip() {
      stripAt = state.strip ? flat.findIndex(f => f.type === "line" && lineKey(f.row) === state.strip) : -1;
      if (stripAt >= 0 && !lineHints.has(flat[stripAt].row)) stripAt = -1;
      if (stripAt < 0) state.strip = null;
    }
    const yOf = r => r * rowH + (stripAt >= 0 && r > stripAt ? stripH : 0);
    function rowAt(y) {
      if (stripAt < 0 || y < (stripAt + 1) * rowH) return Math.floor(y / rowH);
      if (y < (stripAt + 1) * rowH + stripH) return stripAt;
      return Math.floor((y - stripH) / rowH);
    }
    function clamp() {
      state.active.r = Math.max(0, Math.min(flat.length - 1, state.active.r));
      state.active.c = Math.max(0, Math.min(cols.length - 1, state.active.c));
      if (state.anchor) { state.anchor.r = Math.min(state.anchor.r, flat.length - 1); state.anchor.c = Math.min(state.anchor.c, cols.length - 1); }
    }
    // What the lines count: the source, the variant, the lines (and how many show), the parts and the DNP parts.
    function summaryText() {
      if (!collected) return "";
      const dnp = collected.dnp?.length || 0;
      return [(collected.source === "pcb" ? "Board · " + collected.board?.name : "All schematic sheets"),
        ...(collected.variant ? ["Variant " + collected.variant.name] : []),
        count(rows.length, "line") + (shown.length !== rows.length ? " (" + shown.length + " shown)" : ""), count(collected.parts.length, "part"),
        ...(dnp ? [dnp + " DNP"] : [])].join(" · ");
    }
    const paintSummary = () => paintStatus();
    function showExcluded() {
      const box = notes.querySelector('details[data-k="excluded"]'); if (!box) return;
      box.open = true;
      box.scrollIntoView?.({block: "nearest"});
      box.querySelector("summary")?.focus({preventScroll: true});
    }
    const cellText = (f, c) => {
      const v = f.type === "part" ? (c.key === "quantity" ? 1 : c.key === "line" ? "" : c.key === "status" ? (f.part.dnp ? "DNP" : "") : field(f.part, c.key, state)) : f.row.values[c.key];
      return v == null ? "" : typeof v === "number" ? String(Math.round(v * 1e6) / 1e6) : String(v);
    };

    // --------------------------------------------------------------- head
    const widthOf = c => state.widths[c.key] || DEFAULT_WIDTH[c.key] || 140;
    function pinLeft(i) { let x = leadW(); for (let k = 0; k < i; k++) x += widthOf(cols[k]); return x; }
    function paintHead() {
      colgroup.replaceChildren();
      const lead = el("col"); lead.style.width = leadW() + "px"; colgroup.append(lead);
      let total = leadW();
      for (const c of cols) { const col = el("col"); col.style.width = widthOf(c) + "px"; total += widthOf(c); colgroup.append(col); }
      table.style.width = total + "px";
      const tr = el("tr"), fr = el("tr", null, "ui-sheet-filter-row");
      const corner = el("th", null, "bom-lead pin"); corner.style.left = "0px"; corner.setAttribute("aria-label", "Status");
      const fcorner = el("th", null, "bom-lead pin"); fcorner.style.left = "0px";
      tr.append(corner); fr.append(fcorner);
      cols.forEach((c, i) => {
        const th = el("th"); th.scope = "col"; th.dataset.key = c.key; th.draggable = true;
        if (c.numeric) th.classList.add("num");
        if (i < state.pinned) { th.classList.add("pin"); th.style.left = pinLeft(i) + "px"; }
        const si = state.sort.findIndex(s => s.key === c.key);
        th.setAttribute("aria-sort", si === 0 ? (state.sort[0].dir < 0 ? "descending" : "ascending") : "none");
        const b = el("button", c.label, "ui-sheet-sort"); b.type = "button"; b.dataset.key = c.key; b.tabIndex = -1;
        b.title = (c.key === "dnp" ? "DNP: do not populate (not fitted on the assembled board) · Enter or double-click toggles · " : "") +
          "Sort by " + c.label + " · Shift-click adds a secondary sort · drag to move";
        if (si >= 0) { b.dataset.dir = state.sort[si].dir < 0 ? "▼" : "▲"; if (state.sort.length > 1) b.dataset.rank = String(si + 1); }
        if (state.groupBy.includes(c.key)) { b.classList.add("grouped"); b.title += " · Grouped by this column"; }
        const grip = el("span", null, "ui-sheet-resize"); grip.dataset.key = c.key; grip.setAttribute("aria-hidden", "true");
        th.append(b, grip); tr.append(th);
        const fth = el("th"); if (i < state.pinned) { fth.classList.add("pin"); fth.style.left = pinLeft(i) + "px"; }
        const input = el("input", null, "ui-sheet-filter ui-field"); input.dataset.key = c.key; input.value = state.filters[c.key] || "";
        input.placeholder = "Filter"; input.setAttribute("aria-label", "Filter " + c.label); input.spellcheck = false;
        fth.append(input); fr.append(fth);
      });
      thead.replaceChildren(tr, fr);
      syncScrollMode();
    }
    // Pinned columns stick only while the grid is wider than its view: sticky cells cost a layer
    // each on every scroll, so a grid that fits keeps them static.
    function syncScrollMode() {
      const wide = (parseFloat(table.style.width) || 0) > gridWrap.clientWidth + 1;
      gridWrap.classList.toggle("bom-hscroll", wide);
    }
    thead.onclick = e => {
      const b = e.target.closest(".ui-sheet-sort"); if (!b) return;
      const key = b.dataset.key, i = state.sort.findIndex(s => s.key === key);
      if (e.shiftKey) {
        if (i < 0) state.sort = [...state.sort, {key, dir: 1}].slice(0, 4);
        else if (state.sort[i].dir > 0) state.sort[i] = {key, dir: -1};
        else state.sort.splice(i, 1);
        if (!state.sort.length) state.sort = [{key: "designator", dir: 1}];
      } else state.sort = [{key, dir: i === 0 && state.sort[0].dir > 0 ? -1 : 1}];
      regroup();
    };
    function applyFilter(keepId) { refilter(keepId); paintSummary(); }
    thead.oninput = e => {
      const input = e.target.closest(".ui-sheet-filter"); if (!input) return;
      if (input.value.trim()) state.filters[input.dataset.key] = input.value; else delete state.filters[input.dataset.key];
      applyFilter();
    };
    thead.onkeydown = e => { if (e.target.closest(".ui-sheet-filter") && (e.key === "ArrowDown" || e.key === "Enter")) { e.preventDefault(); gridWrap.focus(); } };
    // Resizing: drag the grip on a header's right edge.
    thead.onpointerdown = e => {
      const grip = e.target.closest(".ui-sheet-resize"); if (!grip) return;
      e.preventDefault(); e.stopPropagation();
      const key = grip.dataset.key, c = cols.find(x => x.key === key), x0 = e.clientX, w0 = widthOf(c);
      const col = colgroup.children[cols.indexOf(c) + 1];
      globalThis.WafflePointerDrag.follow(grip, e, {move: ev => { state.widths[key] = Math.max(36, Math.min(900, Math.round(w0 + ev.clientX - x0))); col.style.width = state.widths[key] + "px";
        table.style.width = cols.reduce((n, x) => n + widthOf(x), leadW()) + "px"; }, end: () => { paintHead(); paintRows(); remember(); }});
    };
    // Reordering: drag a header onto another one (also works in the Columns panel).
    let dragKey = null;
    const dropTarget = e => e.target.closest?.("th[data-key], .bom-column[data-key]");
    function onDragStart(e) {
      if (e.target.closest?.(".ui-sheet-resize")) { e.preventDefault(); return; }
      const t = dropTarget(e); if (!t) return;
      dragKey = t.dataset.key; e.dataTransfer.effectAllowed = "move";
      try { e.dataTransfer.setData("text/plain", dragKey); } catch {}
    }
    function onDragOver(e) {
      const t = dropTarget(e); if (!dragKey || !t) return;
      e.preventDefault();
      const r = t.getBoundingClientRect(), vertical = t.classList.contains("bom-column");
      const before = vertical ? e.clientY < r.top + r.height / 2 : e.clientX < r.left + r.width / 2;
      for (const x of d.querySelectorAll(".drop-before,.drop-after")) x.classList.remove("drop-before", "drop-after");
      t.classList.add(before ? "drop-before" : "drop-after");
    }
    function onDrop(e) {
      const t = dropTarget(e); if (!dragKey || !t) return;
      e.preventDefault();
      const after = t.classList.contains("drop-after"), to = t.dataset.key;
      if (to !== dragKey) {
        state.order = state.order.filter(k => k !== dragKey);
        state.order.splice(state.order.indexOf(to) + (after ? 1 : 0), 0, dragKey);
        regroup({rebuild: false});
      }
      dragKey = null;
    }
    const onDragEnd = () => { dragKey = null; for (const x of d.querySelectorAll(".drop-before,.drop-after")) x.classList.remove("drop-before", "drop-after"); };
    for (const host of [thead, panel]) { host.ondragstart = onDragStart; host.ondragover = onDragOver; host.ondrop = onDrop; host.ondragend = onDragEnd; }

    // --------------------------------------------------------------- rows
    function range() {
      const a = state.anchor || state.active, b = state.active;
      return {r0: Math.min(a.r, b.r), r1: Math.max(a.r, b.r), c0: Math.min(a.c, b.c), c1: Math.max(a.c, b.c)};
    }
    // hold > 0: a caller paints the rows (and the detail) right after; paints until then are skipped.
    let hold = 0, measured = false, measureFrame = 0, rendered = {first: 0, last: 0};
    function paintRows() {
      if (hold) return;
      const span = cols.length + 1;
      if (!flat.length) {
        rendered = {first: 0, last: 0};
        const tr = el("tr", null, "bom-empty"), td = el("td"), box = el("div", rows.length ? "No lines match the search or filters." : "No components to list.", "ui-empty");
        box.dataset.centred = ""; td.colSpan = span; td.append(box); tr.append(td); tbody.replaceChildren(tr); return;
      }
      const view = gridWrap.clientHeight || 600, top = gridWrap.scrollTop, slack = Math.ceil(view / rowH);
      const first = flat.length <= RENDER_ALL ? 0 : Math.max(0, rowAt(top) - slack);
      const last = flat.length <= RENDER_ALL ? flat.length : Math.min(flat.length, rowAt(top + view) + 1 + slack);
      rendered = {first, last};
      const frag = document.createDocumentFragment(), sel = range(), lefts = cols.map((c, i) => i < state.pinned ? pinLeft(i) : null);
      const spacer = h => { const tr = el("tr", null, "ui-sheet-spacer"); const td = el("td"); td.colSpan = span; td.style.height = h + "px"; tr.append(td); return tr; };
      if (first) frag.append(spacer(yOf(first)));
      const partners = stripPartners();
      for (let r = first; r < last; r++) {
        const f = flat[r], tr = el("tr", null, f.type === "part" ? "bom-part" : "bom-line");
        tr.dataset.r = String(r);
        if (r % 2) tr.classList.add("odd");
        tr.setAttribute("aria-rowindex", String(r + 1));
        if (f.type === "line" && f.row.dnp || f.type === "part" && f.part.dnp) tr.classList.add("is-dnp");
        const lead = el("td", null, "bom-lead pin"); lead.style.left = "0px";
        if (f.type === "line") {
          if (f.row.parts.length > 1) { const caret = el("span", state.expanded.has(lineKey(f.row)) ? "▾" : "▸", "bom-caret"); lead.append(caret); }
          const issues = f.row.status.filter(s => s !== "dnp");
          if (issues.length) {
            const dot = el("span", null, "bom-mark " + (issues.some(s => SEVERE.has(s)) ? "sev-error" : "sev-warning"));
            dot.title = issues.map(s => STATUS_TEXT[s]).join(", "); lead.append(dot);
          }
          const hs = lineHints.get(f.row);
          if (hs) {
            // A quiet marker; click (or the shortcut on the row) opens the strip. No hover pop-up.
            const mark = el("span", null, "bom-hint-mark sev-" + hintSeverity(hs) + (r === stripAt ? " open" : ""));
            mark.setAttribute("aria-hidden", "true");
            lead.append(mark);
            lead.setAttribute("aria-label", T("bom.hint.mark_label", {suggestions: count(hs.length, "suggestion"), key: stripKeySpoken}));
            tr.classList.add("has-hint");
          }
          const partner = partners.get(f.row);
          if (partner) tr.classList.add(partner === "keep" ? "hint-keep" : "hint-partner");
          if (r === stripAt) tr.classList.add("hint-open");
        }
        tr.append(lead);
        cols.forEach((c, i) => {
          const td = el("td", cellText(f, c));
          td.dataset.c = String(i);
          if (c.numeric) td.className = "num"; else if (c.key === "designator") td.className = "refs";
          if (lefts[i] != null) { td.classList.add("pin"); td.style.left = lefts[i] + "px"; }
          if (r >= sel.r0 && r <= sel.r1 && i >= sel.c0 && i <= sel.c1) td.classList.add("sel");
          if (r === state.active.r && i === state.active.c) { td.classList.add("active"); td.id = "bom-active-cell"; }
          tr.append(td);
        });
        frag.append(tr);
        if (r === stripAt) frag.append(hintStrip(f.row, span));
      }
      const total = flat.length * rowH + (stripAt >= 0 ? stripH : 0);
      if (last < flat.length) frag.append(spacer(total - yOf(last)));
      // Scrolling repaints the rows; a focused button in the hint strip keeps the focus.
      const had = globalThis.document?.activeElement?.closest?.(".bom-hint-strip") ? document.activeElement : null;
      const focusKey = had ? (had.closest("[data-hint]")?.dataset.hint || "") + "\u0001" + (had.dataset.act || "") : null;
      tbody.replaceChildren(frag);
      if (focusKey != null) {
        const again = [...tbody.querySelectorAll(".bom-hint-strip button")].find(b => (b.closest("[data-hint]")?.dataset.hint || "") + "\u0001" + (b.dataset.act || "") === focusKey);
        (again || gridWrap).focus({preventScroll: true});
      }
      gridWrap.setAttribute("aria-activedescendant", "bom-active-cell");
      // Row and strip heights: measured at once on the first paint and with a strip open; after
      // that in the next frame (no forced layout per edit or keystroke), repainting if they changed.
      if (!measured || stripAt >= 0) measure();
      else if (!measureFrame && typeof requestAnimationFrame === "function") measureFrame = requestAnimationFrame(() => { measureFrame = 0; if (!editor && d.open) measure(); });
    }
    function measure() {
      const probe = tbody.querySelector("tr.bom-line,tr.bom-part");
      const h = probe?.getBoundingClientRect().height;
      if (h) measured = true;
      if (h && Math.abs(h - rowH) > 0.5) { rowH = h; paintRows(); return; }
      const strip = tbody.querySelector("tr.bom-hint-strip");
      const sh = strip?.getBoundingClientRect().height;
      if (sh && Math.abs(sh - stripH) > 0.5) { stripH = sh; paintRows(); }
    }
    // Scrolling repaints only when the view reaches the edge of the rendered rows (never for short BOMs).
    let scrollFrame = 0;
    function covered() {
      if (flat.length <= RENDER_ALL) return rendered.last === flat.length && rendered.first === 0;
      const top = gridWrap.scrollTop, view = gridWrap.clientHeight || 600;
      const a = rowAt(top), b = Math.min(flat.length, rowAt(top + view) + 1);
      return a >= rendered.first && b <= rendered.last;
    }
    gridWrap.onscroll = () => {
      if (scrollFrame || covered()) return;
      scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; if (!editor && !covered()) paintRows(); });
    };
    const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => { syncScrollMode(); if (d.open && !covered()) paintRows(); }) : null;
    resizeObserver?.observe(gridWrap);
    function cellAt(target) {
      const td = target.closest?.("td"), tr = td?.parentElement;
      if (!tr?.dataset.r) return null;
      return {r: Number(tr.dataset.r), c: td.dataset.c != null ? Number(td.dataset.c) : -1};
    }
    function moveTo(r, c, extend) {
      if (!extend) state.anchor = null; else if (!state.anchor) state.anchor = {...state.active};
      state.active = {r, c}; clamp();
      // Keep the active row in view.
      const y = yOf(state.active.r), h = Math.max(0, gridWrap.clientHeight - (thead.getBoundingClientRect?.().height || 0) - rowH);
      if (y < gridWrap.scrollTop) gridWrap.scrollTop = y;
      else if (y > gridWrap.scrollTop + h) gridWrap.scrollTop = y - h;
      const x = cols.slice(0, state.active.c).reduce((n, k) => n + widthOf(k), leadW()), w = widthOf(cols[state.active.c] || {});
      const pinW = state.active.c >= state.pinned ? pinLeft(Math.min(state.pinned, cols.length)) : 0;
      if (x < gridWrap.scrollLeft + pinW) gridWrap.scrollLeft = Math.max(0, x - pinW);
      else if (x + w > gridWrap.scrollLeft + gridWrap.clientWidth) gridWrap.scrollLeft = x + w - gridWrap.clientWidth;
      paintRows(); paintDetail();
    }
    function toggle(r) {
      const f = flat[r]; if (!f || f.row.parts.length < 2) return;
      const k = lineKey(f.row);
      if (state.expanded.has(k)) state.expanded.delete(k); else state.expanded.add(k);
      flatten(); state.active.r = flat.findIndex(x => x.type === "line" && x.row === f.row); clamp(); paintRows();
    }
    tbody.onmousedown = e => {
      const at = cellAt(e.target); if (!at) return;
      if (editor) commitEdit();
      if (e.target.closest(".bom-caret")) { e.preventDefault(); toggle(at.r); return; }
      if (e.target.closest(".bom-hint-mark")) { e.preventDefault(); gridWrap.focus({preventScroll: true}); moveTo(at.r, state.active.c); toggleStrip(at.r); return; }
      if (at.c < 0) at.c = state.active.c;
      e.preventDefault(); gridWrap.focus({preventScroll: true});
      moveTo(at.r, at.c, e.shiftKey);
    };
    tbody.ondblclick = e => {
      const at = cellAt(e.target); if (!at || at.c < 0) return;
      const c = cols[at.c];
      if (editableKey(c.key)) startEdit(); else { const f = flat[at.r]; reveal(f.type === "part" ? f.part : f.row.parts[0]); }
    };
    gridWrap.onkeydown = e => {
      if (editor || e.target !== gridWrap) return;
      const {r, c} = state.active, page = Math.max(1, Math.floor(gridWrap.clientHeight / rowH) - 1), mod = e.metaKey || e.ctrlKey;
      const go = {ArrowDown: [r + 1, c], ArrowUp: [r - 1, c], ArrowLeft: [r, c - 1], ArrowRight: [r, c + 1], PageDown: [r + page, c], PageUp: [r - page, c],
        Home: mod ? [0, 0] : [r, 0], End: mod ? [flat.length - 1, cols.length - 1] : [r, cols.length - 1]}[e.key];
      if (go) { e.preventDefault(); moveTo(go[0], go[1], e.shiftKey); return; }
      if (mod && (e.key === "c" || e.key === "C")) { e.preventDefault(); copyRange(); return; }
      if (mod && e.key === ".") { e.preventDefault(); toggleStrip(r, true); return; }
      if (mod && (e.key === "a" || e.key === "A")) { e.preventDefault(); state.anchor = {r: 0, c: 0}; state.active = {r: flat.length - 1, c: cols.length - 1}; paintRows(); return; }
      if (e.key === "Enter" || e.key === "F2") {
        e.preventDefault();
        const col = cols[c];
        if (col && editableKey(col.key)) startEdit(); else if (flat[r]?.row.parts.length > 1) toggle(r); else if (flat[r]) reveal(flat[r].type === "part" ? flat[r].part : flat[r].row.parts[0]);
        return;
      }
      if (e.key === " " && !mod) { e.preventDefault(); toggle(r); return; }
      if ((e.key === "Delete" || e.key === "Backspace") && editableKey(cols[c]?.key || "")) { e.preventDefault(); commitValue(""); return; }
      if (e.key.length === 1 && !mod && !e.altKey && editableKey(cols[c]?.key || "")) { e.preventDefault(); startEdit(e.key); }
    };
    function copyRange() {
      const s = range(), matrix = [];
      for (let r = s.r0; r <= s.r1; r++) { const row = []; for (let c = s.c0; c <= s.c1; c++) row.push(cellText(flat[r], cols[c])); matrix.push(row); }
      const text = tsv(matrix);
      const fallback = () => {
        const ta = el("textarea", text, "bom-clip ui-field"); d.append(ta); ta.select();
        try { document.execCommand("copy"); } catch {}
        ta.remove(); gridWrap.focus();
      };
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).catch(fallback); else fallback();
      say("Copied " + count((s.r1 - s.r0 + 1) * (s.c1 - s.c0 + 1), "cell") + ".");
    }

    // ---------------------------------------------------------- hints
    // Optimiser suggestions inline: a marker on each line a suggestion concerns, a strip under the
    // line (click the marker, or the shortcut on the focused row) with what changes, why, the
    // guarantee, and Apply / Dismiss / Show in Optimise. The analysis runs when the editor is idle,
    // never while a cell is being edited, once per undo revision (or content key).
    const EMPTY = new Map();
    let stripFresh = false;
    let partnerMemo = {row: null, hints: null, map: EMPTY};
    function stripPartners() {
      if (stripAt < 0) return EMPTY;
      const row = flat[stripAt].row;
      if (partnerMemo.row === row && partnerMemo.hints === lineHints) return partnerMemo.map;
      const keep = new Set(), others = new Set(), map = new Map();
      for (const h of lineHints.get(row) || []) {
        if (h.groups.length < 2) continue;
        h.groups.forEach((g, i) => { for (const id of g) (h.kind === "merge" && i === 0 ? keep : others).add(id); });
      }
      if (keep.size || others.size) for (const x of rows) {
        if (x === row) continue;
        for (const p of x.parts) { if (keep.has(p.id)) { map.set(x, "keep"); break; } if (others.has(p.id)) map.set(x, "partner"); }
      }
      partnerMemo = {row, hints: lineHints, map};
      return map;
    }
    function changeText(h) {
      if (!h.from?.length || !h.target) return "";
      const from = h.from.filter(f => !f.target), shown = from.slice(0, 4).map(f => (f.comment || f.description) + " (" + f.refs + ")");
      if (from.length > 4) shown.push("+" + (from.length - 4));
      const to = h.kind === "package" ? h.target.package : h.kind === "cover" ? h.target.description : (h.target.comment || h.target.description) + (h.target.mpn ? " · " + h.target.mpn : "");
      return shown.join(", ") + " → " + to;
    }
    function hintStrip(row, span) {
      const tr = el("tr", null, "bom-hint-strip"), td = el("td");
      tr.dataset.noCutTooltip = ""; // click and keyboard only, no hover pop-ups (bom.css)
      td.colSpan = span;
      // Animates once when it opens, not on the repaints that scrolling makes.
      const box = el("div", null, "bom-hint-box" + (stripFresh ? " entering" : ""));
      stripFresh = false;
      box.setAttribute("role", "group"); box.setAttribute("aria-label", T("bom.hint.region", {line: row.line}));
      // As wide as the visible grid (or the table, when it is narrower), pinned to the left edge.
      box.style.width = Math.max(260, Math.min(gridWrap.clientWidth, parseFloat(table.style.width) || Infinity) - 2) + "px";
      for (const h of lineHints.get(row) || []) {
        const item = el("div", null, "ui-notice bom-hint-item sev-" + h.severity); item.dataset.hint = h.id; item.dataset.tone = h.severity === "error" ? "danger" : h.severity === "warning" ? "warning" : "info";
        const text = el("div", null, "bom-hint-text"), head = el("div", null, "bom-hint-head");
        head.append(el("span", HINT_KIND[h.kind]?.() || h.kind, "bom-hint-kind"), el("strong", h.title));
        if (h.applicable && h.savings?.lines) head.append(el("span", "−" + count(h.savings.lines, "line"), "bom-hint-save"));
        text.append(head);
        const change = changeText(h);
        if (change) { const p = el("p", null, "bom-hint-change"); p.append(el("span", T("bom.hint.changes"), "bom-hint-label"), document.createTextNode(change)); text.append(p); }
        const why = el("p", null, "bom-hint-why"); why.append(el("span", T("bom.hint.why"), "bom-hint-label"), document.createTextNode(h.text)); text.append(why);
        for (const c of h.caveats.slice(0, 3)) text.append(el("p", c, "bom-hint-caveat"));
        text.append(el("p", h.applicable ? (h.subtype === "notation" ? T("bom.hint.guarantee_notation") : T("bom.hint.guarantee")) : T("bom.hint.advice"), "bom-hint-guarantee"));
        const acts = el("div", null, "bom-hint-actions");
        const act = (label, name, cls) => { const b = button(label, null, cls); b.dataset.act = name; acts.append(b); };
        if (h.applicable) act(T("bom.hint.apply"), "apply", "bom-hint-apply");
        act(T("bom.hint.dismiss"), "dismiss"); act(T("bom.hint.show"), "show");
        item.append(text, acts); box.append(item);
      }
      const foot = el("div", null, "bom-hint-foot");
      const x = button("×", null, "bom-hint-close"); x.dataset.act = "close"; x.setAttribute("aria-label", T("bom.hint.close"));
      const hint = el("span", null, "bom-hint");
      hint.append(...WaffleNavCommon.shortcutParts(T("bom.hint.keys"), {key:stripBinding, escape:"Escape"}));
      foot.append(hint, x);
      box.append(foot);
      td.append(box); tr.append(td);
      return tr;
    }
    function toggleStrip(r, focusFirst) {
      const f = flat[r]; if (!f) return;
      const key = lineKey(f.row);
      if (!lineHints.has(f.row)) return;
      if (state.strip === key) { closeStrip(true); return; }
      state.strip = key; locateStrip(); stripFresh = true;
      state.active.r = stripAt; state.anchor = null;
      // Bring the whole strip into view.
      const head = thead.getBoundingClientRect?.().height || 0, bottom = yOf(stripAt) + rowH + stripH + head;
      if (bottom > gridWrap.scrollTop + gridWrap.clientHeight) gridWrap.scrollTop = bottom - gridWrap.clientHeight;
      paintRows(); paintDetail();
      if (focusFirst) tbody.querySelector(".bom-hint-strip button")?.focus({preventScroll: true});
    }
    function closeStrip(refocus) {
      state.strip = null; stripAt = -1;
      paintRows(); paintDetail();
      if (refocus) gridWrap.focus({preventScroll: true});
    }
    const idle = fn => typeof requestIdleCallback === "function" ? requestIdleCallback(fn, {timeout: 1200}) : setTimeout(() => fn(null), 0);
    function cancelHints() {
      clearTimeout(hintTimer);
      if (hintIdle) { if (typeof cancelIdleCallback === "function") cancelIdleCallback(hintIdle); else clearTimeout(hintIdle); }
      hintTimer = hintIdle = 0;
    }
    const analysisKey = () => [collected.source, collected.board?.id || "", collected.variant?.id || "",
      typeof ctx.revision === "function" ? "r" + ctx.revision() : O.contentKey(collected)].join("|");
    const analysisOptions = () => ({collected, source: collected.source, board: collected.board?.id, variant: collected.variant?.id || null});
    let hintMs = 0;
    function scheduleHints() {
      cancelHints();
      if (!O?.hints || !state.hints) return;
      const key = analysisKey(), hit = O.cachedAnalysis(live(), key);
      if (hit) { if (hit !== hintAnalysis) useAnalysis(hit, key); return; }
      hintTimer = setTimeout(() => { hintTimer = 0; hintIdle = idle(runHints); }, 120);
    }
    function runHints(deadline) {
      hintIdle = 0;
      if (!currentCollection(collected)) return;
      // Never while a cell is being edited, and only in a long enough idle period (or once overdue).
      if (editor || (deadline && !deadline.didTimeout && deadline.timeRemaining() < 8)) {
        hintTimer = setTimeout(() => { hintTimer = 0; hintIdle = idle(runHints); }, editor ? 400 : 40);
        return;
      }
      const key = analysisKey(), t0 = performance.now();
      let a;
      try { a = O.analyseCached(live(), key, analysisOptions()); } catch { return; }
      hintMs = performance.now() - t0;
      useAnalysis(a, key);
    }
    // The analysis for the current BOM now (the Optimise tab, Apply); cached per key.
    function analysisNow() {
      const key = analysisKey(), a = O.analyseCached(live(), key, analysisOptions());
      if (state.hints && a !== hintAnalysis) useAnalysis(a, key);
      return a;
    }
    function useAnalysis(a, key) {
      hintAnalysis = a; hintKey = key;
      rehint();
    }
    function rehint() {
      const t0 = performance.now();
      hintData = hintAnalysis && state.hints ? O.hints(hintAnalysis, {dismissed}) : null;
      lineHints = hintData ? rowHints(rows, hintData) : new Map();
      if (state.hintsOnly && !lineHints.size) state.hintsOnly = false;
      if (state.hintsOnly) refilter(activeId()); else { locateStrip(); paintRows(); paintDetail(); }
      paintHintUI(); paintSummary();
      d.dataset.hintMs = (hintMs + performance.now() - t0).toFixed(1);
    }
    function paintHintUI() {
      const on = !!(O?.hints && state.hints && hintData), n = on ? hintData.count : 0;
      hintChip.hidden = !on || (!n && !state.hintsOnly) || state.tab !== "lines";
      hintChip.textContent = on && hintData.lines ? T("bom.hint.chip", {suggestions: count(n, "suggestion"), lines: count(hintData.lines, "line")}) : count(n, "suggestion");
      hintChip.setAttribute("aria-pressed", String(state.hintsOnly));
      hintChip.setAttribute("aria-description", T("bom.hint.chip_label"));
    }
    function setHints(on) {
      state.hints = on;
      if (!on) { state.strip = null; state.hintsOnly = false; cancelHints(); }
      hintData = null; lineHints = new Map();
      regroup();
      if (on) { if (hintAnalysis && hintKey === analysisKey()) rehint(); else scheduleHints(); }
      panel.querySelector(".bom-hint-settings input")?.focus();
    }
    function applyHint(id) {
      // Apply works on the analysis of the BOM as it is now.
      if (hintKey !== analysisKey()) analysisNow();
      const h = hintData?.list.find(x => x.id === id);
      let r;
      try {
        if (!h) throw Error("This suggestion no longer applies.");
        r = O.applyHint(live(), hintAnalysis, id, typeof ctx.edit === "function" ? ctx.edit : null);
      } catch (e) { say(e.message || String(e)); return; }
      say(T("bom.hint.applied", {title: h.title, parts: count(h.parts.length || r.parts, "part")}));
      ctx.info?.("BOM optimisation applied");
      state.strip = null;
      recollect();
      analysisNow();
      gridWrap.focus({preventScroll: true});
    }
    function dismissHint(id) {
      if (!dismissed) return;
      dismissed.add(id);
      say(T("bom.hint.dismissed"));
      const inStrip = !!globalThis.document?.activeElement?.closest?.(".bom-hint-strip");
      rehint(); paintPanel(); optView?.repaint();
      if (inStrip) (tbody.querySelector(".bom-hint-strip button") || gridWrap).focus({preventScroll: true});
    }
    function restoreHint(id) {
      if (id == null) dismissed?.clear(); else dismissed?.remove(id);
      rehint(); paintPanel();
    }
    function showInOptimise(id) {
      const h = hintData?.list.find(x => x.id === id);
      showTab("optimise");
      if (h) requestAnimationFrame(() => optView?.reveal(h.proposal || h.check));
    }
    tbody.onclick = e => {
      const b = e.target.closest?.(".bom-hint-strip button[data-act]"); if (!b) return;
      const act = b.dataset.act, id = b.closest("[data-hint]")?.dataset.hint;
      if (act === "close") closeStrip(true);
      else if (id && act === "apply") applyHint(id);
      else if (id && act === "dismiss") dismissHint(id);
      else if (id && act === "show") showInOptimise(id);
    };
    tbody.addEventListener("keydown", e => {
      if (!e.target.closest?.(".bom-hint-strip")) return;
      const mod = e.metaKey || e.ctrlKey;
      if (e.key === "Escape" || (mod && e.key === ".")) { e.preventDefault(); e.stopPropagation(); closeStrip(true); }
    });

    // ------------------------------------------------------------ editing
    const targetParts = f => f.type === "part" ? [f.part] : f.row.parts;
    function startEdit(initial) {
      const f = flat[state.active.r], c = cols[state.active.c];
      if (!f || !c || !editableKey(c.key)) return;
      if (c.key === "dnp") { commitValue(cellText(f, c) ? "" : "DNP"); return; }
      const td = tbody.querySelector("td.active"); if (!td) return;
      const input = el("input", null, "bom-editor ui-field"); input.dataset.gridEditing = ""; input.type = "text"; input.spellcheck = false;
      input.value = initial ?? cellText(f, c);
      input.setAttribute("aria-label", "Edit " + c.label);
      const wr = gridWrap.getBoundingClientRect(), cr = td.getBoundingClientRect();
      Object.assign(input.style, {left: cr.left - wr.left + gridWrap.scrollLeft + "px", top: cr.top - wr.top + gridWrap.scrollTop + "px", width: cr.width + "px", height: cr.height + "px"});
      editor = {input, f, c};
      gridWrap.append(input); input.focus();
      if (initial == null) input.select();
      input.onkeydown = e => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
        else if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          // The commit regroups; the move paints the grid once, for both.
          hold++; try { commitEdit(); } finally { hold--; }
          moveTo(state.active.r + (e.key === "Enter" ? (e.shiftKey ? -1 : 1) : 0), state.active.c + (e.key === "Tab" ? (e.shiftKey ? -1 : 1) : 0));
          gridWrap.focus({preventScroll: true});
        }
      };
      input.onblur = () => { if (editor?.input === input) commitEdit(); };
    }
    function cancelEdit() { const x = editor; editor = null; x?.input.remove(); gridWrap.focus({preventScroll: true}); }
    function commitEdit() {
      const x = editor; if (!x) return;
      editor = null; x.input.remove();
      if (x.input.value !== cellText(x.f, x.c)) commitValue(x.input.value, x.f, x.c);
      if (!hold) gridWrap.focus({preventScroll: true});
    }
    function commitValue(value, f = flat[state.active.r], c = cols[state.active.c]) {
      if (!f || !c) return;
      // With a variant chosen, DNP is that variant's fitted state, not the base design's flag.
      const V = globalThis.WaffleVariants;
      if (c.key === "dnp" && V && collected.variant) {
        const on = dnpValue(clean(value));
        const keys = targetParts(f).flatMap(p => [p.item, p.mate?.item].filter(Boolean).map(V.keyOf));
        try {
          const touched = [], run = () => V.setParts(live(), collected.variant.id, keys, {fitted: !on}, touched);
          Waffle.editOrThrow(ctx, run, undefined, () => touched);
        } catch (e) { say(e.message || String(e)); return; }
        say((on ? "Not fitted" : "Fitted") + " in " + collected.variant.name + ": " + count(targetParts(f).length, "part") + ".");
        recollect();
        return;
      }
      edit(planEdit(targetParts(f), c.key, value), c.label);
    }
    // Every edit is one undo step through the editor.
    function edit(changes, what) {
      if (!changes.length) return;
      try {
        const touched = [], run = () => applyChanges(live(), changes, touched);
        Waffle.editOrThrow(ctx, run, undefined, () => touched);
      } catch (e) { say(e.message || String(e)); return; }
      const parts = new Set(changes.map(x => x.ref)).size;
      say("Set " + what + " on " + count(parts, "part") + ".");
      recollect();
    }

    // ---------------------------------------------------------- side panel
    function paintPanel() {
      const panel = panelBody;
      panel.replaceChildren();
      const h = el("div", null, "bom-columns-head"); h.append(el("span", "Column"), el("span", "Show"), el("span", "Group"));
      panel.append(h);
      const list = el("div", null, "bom-column-list"); list.setAttribute("role", "list");
      state.order.forEach((key, i) => {
        const c = all.find(x => x.key === key); if (!c) return;
        const row = el("div", null, "bom-column"); row.setAttribute("role", "listitem"); row.dataset.key = key; row.draggable = true;
        const show = el("input", null, "ui-checkbox"); show.type = "checkbox"; show.dataset.role = "show"; show.checked = state.columns.includes(key);
        show.setAttribute("aria-label", "Show " + c.label);
        show.onchange = () => { state.columns = show.checked ? [...state.columns, key] : state.columns.filter(k => k !== key); regroup({rebuild: false}); refocus(i, "show"); };
        const group = el("input", null, "ui-checkbox"); group.type = "checkbox"; group.dataset.role = "group"; group.checked = state.groupBy.includes(key); group.disabled = !c.group;
        group.setAttribute("aria-label", "Group by " + c.label);
        group.onchange = () => { state.groupBy = group.checked ? [...state.groupBy, key] : state.groupBy.filter(k => k !== key); regroup(); refocus(i, "group"); };
        const move = (delta, label) => {
          const b = K.iconButton("chevron", label, {size: "sm", disabled: delta < 0 ? i === 0 : i === state.order.length - 1, run: () => {
            const j = i + delta; if (j < 0 || j >= state.order.length) return;
            [state.order[i], state.order[j]] = [state.order[j], state.order[i]];
            regroup({rebuild: false}); refocus(j, delta < 0 ? "up" : "down");
          }});
          b.classList.add("bom-move"); b.dataset.role = delta < 0 ? "up" : "down";
          return b;
        };
        const name = el("span", c.label, "bom-column-name"); name.title = [c.label, c.param && "Parameter " + c.param, "Drag to reorder"].filter(Boolean).join(" · ");
        row.append(name, show, group, move(-1, "Move " + c.label + " up"), move(1, "Move " + c.label + " down"));
        list.append(row);
      });
      panel.append(list);
      const pin = el("select", null, "ui-field"); pin.setAttribute("aria-label", "Pinned columns");
      for (let n = 0; n <= 4; n++) pin.add(new Option(n ? "First " + n : "None", String(n)));
      pin.value = String(state.pinned);
      pin.onchange = () => { state.pinned = Number(pin.value); regroup({rebuild: false}); };
      panel.append(K.propRow("Pin", pin));
      // Optimiser hints in the lines: on by default; dismissed ones are kept per project.
      if (O?.hints) {
        const hv = el("div", null, "bom-views bom-hint-settings");
        const on = el("input", null, "ui-checkbox"); on.type = "checkbox"; on.checked = state.hints;
        on.onchange = () => setHints(on.checked);
        const label = el("label", null, "bom-check"); label.append(on, el("span", T("bom.hint.setting")));
        hv.append(el("strong", T("bom.hint.heading")), label);
        if (dismissed?.size) hv.append(button(T("bom.hint.restore_all", {count: dismissed.size}), () => { restoreHint(null); optView?.repaint(); }, "bom-reset"));
        panel.append(hv);
      }
      const reset = button("Reset columns", () => {
        Object.assign(state, {columns: defaultColumns.slice(), groupBy: defaultGroups.slice(), order: null, sort: [{key: "designator", dir: 1}], widths: {}, pinned: 2, filters: {}});
        recollect(true);
      }, "bom-reset");
      panel.append(reset);
      // Named views live in the project, so exports and automation can use them.
      // Its own labelled group: the view name is not one of the column settings above it.
      const views_ = el("div", null, "bom-views"), viewsTitle = el("strong", "Saved views");
      viewsTitle.id = "bom-saved-views-title"; views_.setAttribute("role", "group"); views_.setAttribute("aria-labelledby", viewsTitle.id);
      views_.append(viewsTitle,el("p", "Saved in the project with column order, widths, grouping, sort and filters. Exports use the current view.", "bom-hint"));
      const name = el("input", null, "ui-field"); name.type = "text"; name.placeholder = "View name"; name.value = state.viewName; name.setAttribute("aria-label", "View name");
      const save = button("Save view", () => {
        if (!currentCollection(collected)) return say(staleLines);
        const v = {name: name.value, columns: state.columns, order: state.order, widths: state.widths, pinned: state.pinned, groupBy: state.groupBy,
          sort: state.sort, filters: state.filters, query: state.query, showDnp: state.showDnp, source: state.source,
          ...(variantField.hidden ? {} : {variant: state.variant || ""})};
        try {
          let saved;
          const run = () => { saved = saveView(live(), v); };
          Waffle.editOrThrow(ctx, run, undefined, [{fields: ["bomViews"]}]);
          revision = designRevision();
          state.viewName = saved.name; paintViews(); remember(); paintPanel();
          say("Saved view " + saved.name + " in the project.");
        } catch (e) { say(e.message); }
      });
      const del = button("Delete", () => {
        const n = state.viewName; if (!n) return;
        const run = () => deleteView(live(), n);
        if (typeof ctx.edit !== "function") run(); else if (ctx.edit(run, undefined, [{fields: ["bomViews"]}]) === false) { say(globalThis.WaffleNavHost.lastInfo()); return; }
        state.viewName = ""; Object.assign(state, viewState(prefsView())); paintViews(); recollect(true);
        say("Deleted view " + n + ".");
      });
      del.disabled = !state.viewName;
      const vr = el("div", null, "bom-panel-row"); vr.append(name, save, del);
      views_.append(vr); panel.append(views_);
    }
    const prefsView = () => ({columns: prefs.columns, order: prefs.order, groupBy: prefs.groupBy, sort: sortList(prefs.sort), widths: prefs.widths, pinned: prefs.pinned, showDnp: prefs.showDnp});
    function refocus(i, role) {
      const row = panel.querySelectorAll(".bom-column")[i];
      const target = row?.querySelector('[data-role="' + role + '"]');
      (target && !target.disabled ? target : row?.querySelector('[data-role="show"]'))?.focus();
    }

    // ---------------------------------------------------------- solutions
    function canReveal(part) { return typeof ctx.select === "function" || (typeof ctx.locate === "function" && part.docId === ctx.doc?.id); }
    function reveal(part) {
      if (!part || !canReveal(part)) { say(part ? "Open " + part.docName + " to locate " + part.ref + "." : ""); return; }
      d.close();
      if (typeof ctx.select === "function") ctx.select(part.id); else ctx.locate(part.id, part.at);
      ctx.info?.("Located " + part.ref);
    }
    function supplierProviders() {
      if (!O) return [];
      const s = O.loadSettings();
      return [...O.providers.values()].filter(p => !p.stub && p.network && s.providers[p.id]?.enabled && p.configured(s.providers[p.id]))
        .map(p => O.provider(p.id, {settings: s.providers[p.id]}));
    }
    async function findOffers(row) {
      const source = collected;
      if (!currentCollection(source)) return;
      const mpn = row.parts.find(p => p.mpn)?.mpn;
      const providers = supplierProviders();
      if (!providers.length) { say("Enable a supplier in Optimise › Suppliers first. Waffle stays offline until you do."); return; }
      const looking = "Looking up " + (mpn || row.values.comment) + "…";
      say(looking);
      const line = {key: "x", refs: row.refs, qty: row.parts.length, comment: row.values.comment, mpn, manufacturer: row.parts.find(p => p.manufacturer)?.manufacturer,
        supplierPn: row.parts.find(p => p.supplierPn)?.supplierPn};
      // Another line's reply makes the rows anew. A reply whose line was taken apart or collected anew is dropped, and said so.
      const dropped = () => {
        if (currentCollection(source) && rows.some(r => sameParts(r, row))) return false;
        if (d.open && message === looking) say("The lines have changed. Find offers again.");
        return true;
      };
      try {
        const res = await O.price([line], {providers});
        if (dropped()) return;
        const offers = res.lines.get("x")?.offers || [];
        state.offers.set(lineKey(row), offers);
        const qty = row.parts.length * Math.max(1, O.loadSettings().quantity || 1);
        const ranked = rank(offers, qty);
        if (mpn && ranked[0]) state.solutions.set(upper(mpn), {supplier: ranked[0].offer.supplier, sku: ranked[0].offer.sku, stock: ranked[0].offer.stock,
          unit: ranked[0].unit, currency: ranked[0].offer.currency, lifecycle: ranked[0].offer.lifecycle});
        say(offers.length ? count(offers.length, "offer") + " found." : "No exact match." + (res.errors[0] ? " " + res.errors[0].message : ""));
        rebuildRows(); applyFilter(activeId());
      } catch (e) { if (!dropped()) say(e.message || String(e)); }
    }
    // Offers that cover the quantity first, then by price at that quantity.
    function rank(offers, qty) {
      return offers.map(o => {
        const p = O.priceAt(o.priceBreaks, Math.max(qty, o.moq || 1));
        return {offer: o, unit: p?.unit ?? Infinity, ok: o.stock >= qty && !!p};
      }).sort((a, b) => (b.ok - a.ok) || a.unit - b.unit || (b.offer.stock - a.offer.stock));
    }
    // What the part choices on show were made for: the row's parts, which a saved edit or an undo collects anew, and
    // the maker's number in their head. While both stand, a repaint (the hints and the offers arrive late) leaves the
    // form, with what is typed in it, in place.
    let form = null;
    function paintDetail() {
      if (hold) return;
      const f = flat[state.active.r];
      if (!f) {
        form = null; detail.replaceChildren();
        const hint = el("span", null, "bom-hint");
        hint.append("Select a line. ", WaffleShortcut.render("Enter", {variant:"inline"}), " edits a cell, ",
          WaffleShortcut.render("Space", {variant:"inline"}), " expands a line, ",
          WaffleShortcut.render("Mod+C", {variant:"inline"}), " copies the selection.");
        detail.append(hint); return;
      }
      const row = f.row;
      // The line heads its detail; its state badges and the hint button end the head.
      const marks = row.status.map(s => K.badge(STATUS_TEXT[s], s !== "dnp" || SEVERE.has(s) ? (SEVERE.has(s) ? "danger" : "warning") : undefined));
      const hs = lineHints.get(row);
      if (hs) {
        const suggestions = count(hs.length, "suggestion");
        const b = button("", () => {
          const i = flat.findIndex(x => x.type === "line" && x.row === row);
          if (i >= 0) toggleStrip(i, true);
        }, "bom-hint-detail sev-" + hintSeverity(hs));
        b.setAttribute("aria-expanded", String(state.strip === lineKey(row)));
        b.append(...WaffleNavCommon.shortcutParts(T("bom.hint.detail", {suggestions, key:"{key}"}), {key:stripBinding}));
        b.setAttribute("aria-label", T("bom.hint.detail", {suggestions, key:stripKeySpoken}));
        marks.push(b);
      }
      const chips = el("div", null, "bom-chips");
      for (const p of row.parts.slice(0, 60)) {
        const b = chip(p.ref || "?", () => reveal(p));
        b.title = (canReveal(p) ? "Locate " : "") + p.ref + " on " + p.docName; b.disabled = !canReveal(p);
        chips.append(b);
      }
      if (row.parts.length > 60) chips.append(el("span", "+" + (row.parts.length - 60), "bom-hint"));
      const left = el("div", null, "bom-sol-parts");
      left.append(K.section("Line " + row.line + " · " + count(row.parts.length, "component"), {quiet: true, actions: marks}, chips));
      const {mpn, manufacturer: maker} = row.values;
      if (form?.mpn === mpn && form.maker === maker && sameParts(form, row)) {
        detail.firstElementChild.replaceWith(left);
      } else {
        form = {mpn, maker, parts: row.parts, ...partChoices(row)};
        detail.replaceChildren(left, form.sol);
      }
      paintOffers(row, form);
    }
    function partChoices(row) {
      const sol = el("div", null, "bom-solutions"), {mpn, manufacturer: maker} = row.values;
      const PC = globalThis.WafflePartChoices, firstPart = row.parts[0], liveDef = firstPart?.primaryDef || firstPart?.def || null;
      const currentChoices = firstPart?.partChoices || PC.resolve(firstPart?.item, liveDef, firstPart?.params);
      const saveRowChoices = (nextChoices, what) => {
        const defs = new Set(row.parts.map(p => p.primaryDef || p.def).filter(Boolean));
        const rowPartSet = new Set(row.parts), d0 = defs.size === 1 ? [...defs][0] : null;
        const sharedOutside = d0 && (collected.parts || []).some(p => !rowPartSet.has(p) && (p.primaryDef || p.def) === d0);
        const useDef = !!d0 && !sharedOutside && !row.parts.some(p => p.item?.partChoices?.length);
        const docsById = new Map((live().documents || []).map(d => [d.id, d])), byDoc = new Map();
        const touchItem = (docId, item) => {
          const doc = item && docsById.get(docId);
          if (!doc) return;
          let set = byDoc.get(doc);
          if (!set) byDoc.set(doc, set = new Set());
          set.add(item);
        };
        const run = () => {
          const insts = row.parts.flatMap(p => p.instances || [p]);
          if (useDef) {
            PC.set(d0, nextChoices, {syncPrimary: true});
            for (const inst of insts) for (const [docId, item] of [[inst.docId, inst.item], [inst.mate?.docId, inst.mate?.item]]) {
              if (item?.parameters && PC.syncPrimaryParams(item, nextChoices, {existingOnly: true})) touchItem(docId, item);
            }
          } else {
            for (const inst of insts) for (const [docId, item] of [[inst.docId, inst.item], [inst.mate?.docId, inst.mate?.item]]) {
              if (item) { PC.set(item, nextChoices, {syncPrimary: true}); touchItem(docId, item); }
            }
          }
        };
        const touched = () => [...(useDef ? [{library: true}] : []), ...[...byDoc.entries()].map(([doc, items]) => ({doc, items: [...items]}))];
        try {
          Waffle.editOrThrow(ctx, run, "Update part choices: " + what, touched);
          say("Saved part choices (" + what + ").");
          recollect();
          return true;
        } catch (err) { say(err.message || String(err)); return false; }
      };
      // The head counts the ranked choices; with none, the editor's own sentence says so.
      const pcHost = el("div", null, "bom-pc-host");
      PC.renderEditor(pcHost, {choices: currentChoices, relatedAlternates: liveDef?.related || [], onSave: saveRowChoices});
      const pcMeta = currentChoices.length ? currentChoices.length + " choice" + (currentChoices.length === 1 ? "" : "s") + (mpn ? " · #1 " + mpn : "") : mpn ? mpn + (maker ? " · " + maker : "") : "";
      sol.append(K.section("Part choices (ranked)", {quiet: true, actions: pcMeta ? [el("span", pcMeta, "ui-split-meta")] : []}, pcHost));
      return {sol, currentChoices, saveRowChoices};
    }
    // The offers found for the line, or the button that asks for them (which stays while it is what applies).
    function paintOffers(row, {sol, currentChoices, saveRowChoices}) {
      const offers = state.offers.get(lineKey(row)), find = sol.querySelector(".bom-find-offers");
      sol.querySelector(".bom-offers")?.remove();
      if (offers?.length) {
        find?.remove();
        const qty = row.parts.length * Math.max(1, O?.loadSettings().quantity || 1);
        const list = el("ol", null, "bom-offers");
        for (const [i, r] of rank(offers, qty).slice(0, 6).entries()) {
          const li = el("li", null, r.ok ? "" : "short");
          li.append(el("span", (i === 0 && r.ok ? "★ " : "") + r.offer.supplier, "bom-offer-sup"), el("code", r.offer.sku || ""),
            el("span", "stock " + (r.offer.stock ?? "?"), "bom-hint"), el("span", Number.isFinite(r.unit) ? r.offer.currency + " " + r.unit : "–", "num"),
            el("span", [r.offer.lifecycle !== "unknown" ? r.offer.lifecycle.toUpperCase() : "", r.offer.basic === true ? "JLC basic" : r.offer.basic === false ? "JLC extended" : ""].filter(Boolean).join(" · "), "bom-hint"));
          const use = small("Use", () => edit([...planEdit(row.parts, "supplier", r.offer.supplier), ...planEdit(row.parts, "supplierPn", r.offer.sku || "")], "the supplier"));
          use.title = "Write supplier and supplier part number to these parts";
          li.append(use);
          if (r.offer.mpn) {
            const addChoice = small("+ Choice", () => {
              const next = [...currentChoices, {mpn: r.offer.mpn, manufacturer: r.offer.manufacturer || "", supplier: r.offer.supplier, supplierPn: r.offer.sku || "", rank: currentChoices.length + 1, status: currentChoices.length ? "alternate" : "preferred"}];
              saveRowChoices(next, "add " + r.offer.mpn);
            });
            addChoice.title = "Save this supplier offer as a ranked part choice";
            li.append(addChoice);
          }
          list.append(li);
        }
        sol.append(list);
      } else if (O && !find) {
        const b = K.button("Find offers", {variant: "quiet", size: "sm", run: () => findOffers(flat[state.active.r].row), title: "Look up this line at your enabled suppliers (sends only the MPN or value)"});
        b.classList.add("bom-find-offers");
        (sol.querySelector(".pc-add-form") || sol).append(b);
      }
    }

    // ---------------------------------------------------------- notes
    function describeMismatch(m) {
      if (m.kind === "schematic-only") return m.ref + " is on the schematic but not on " + (collected.board?.name || "the board") + ".";
      if (m.kind === "board-only") return m.ref + " is on " + (collected.board?.name || "the board") + " but not on the schematic.";
      return m.ref + " " + (m.kind === "comment" ? "comment" : "footprint") + " differs: schematic " + (m.schematic || "–") + ", board " + (m.board || "–") + ".";
    }
    function paintNotes() {
      // Sections stay open across repaints (every edit regroups); the difference list is built when shown.
      const open = new Set([...notes.querySelectorAll("details[open]")].map(x => x.dataset.k));
      // A closed section of the library: its title is the summary, the rest its content.
      const section = (k, title) => { const box = K.section(title, {collapsible: true, open: open.has(k)}); box.dataset.k = k; return box; };
      // The notes share one row, each section in a column of its own.
      const column = box => { const c = el("div"); c.append(box); notes.append(c); };
      notes.replaceChildren();
      const ex = collected.excluded;
      {
        const box = section("excluded", ex.length ? count(ex.length, "component") + " excluded" : "No components excluded"), reasons = new Map(); box.id = "bom-excluded";
        for (const x of ex) { if (!reasons.has(x.reason)) reasons.set(x.reason, []); reasons.get(x.reason).push(x.ref || "?"); }
        box.append(el("p", "Left out of the lines: DNP (do not populate) parts, which stay in the design but are not fitted on the assembled board, " +
          "power and virtual symbols, parts without a footprint and parts marked Not in BOM.", "bom-hint"));
        const ul = el("ul");
        for (const [reason, refs] of reasons) {
          const li = el("li"); li.append(el("strong", (reason === "Do not populate" ? "DNP (do not populate)" : reason) + " · "), document.createTextNode(compress(refs)));
          if (reason === "Do not populate") {
            const b = button(state.showDnp ? "Hide from the lines" : "Show in the lines", () => { state.showDnp = !state.showDnp; regroup({layoutChanged: false}); showExcluded(); }, "bom-link");
            li.append(" ", b);
          }
          ul.append(li);
        }
        if (ul.childElementCount) box.append(ul);
        column(box);
      }
      const mm = collected.mismatches;
      if (collected.board && collected.sheets.length) {
        const box = section("differences", mm.length ? count(mm.length, "schematic and board difference") : "Schematic and " + collected.board.name + " match");
        const fill = () => {
          const ul = el("ul", null, "bom-mismatches"), byId = new Map();
          for (const p of collected.parts) if (!byId.has(p.id)) byId.set(p.id, p);
          for (const m of mm.slice(0, 300)) {
            const li = el("li"), id = m.schematicId || m.boardId;
            const part = byId.get(id) || {id, ref: m.ref, docId: null, docName: m.schematicId ? "the schematic" : collected.board.name, at: [0, 0]};
            const b = chip(m.ref, () => { if (typeof ctx.select === "function") { d.close(); ctx.select(id); } else reveal(part); });
            b.disabled = typeof ctx.select !== "function" && !canReveal(part);
            li.append(b, document.createTextNode(" " + describeMismatch(m).slice(m.ref.length + 1)));
            ul.append(li);
          }
          if (mm.length > 300) ul.append(el("li", "Showing 300 of " + mm.length + "."));
          box.append(ul);
        };
        if (mm.length) { if (box.open) fill(); else box.addEventListener("toggle", () => { if (box.open && !box.querySelector(".bom-mismatches")) fill(); }); }
        column(box);
      }
      if (collected.notes.length) {
        const box = section("notes", count(collected.notes.length, "note")), ul = el("ul");
        for (const n of collected.notes) ul.append(el("li", n));
        box.append(ul); column(box);
      }
      notes.hidden = !notes.childElementCount;
    }

    // ---------------------------------------------------------- tabs
    function showTab(t) {
      state.tab = t === "optimise" && O ? "optimise" : "lines";
      const lines_ = state.tab === "lines", revealLines = lines_ && !lines.isConnected;
      strip?.select(state.tab);
      for (const x of [searchBox, dnpToggle, viewField]) x.hidden = !lines_;
      if (!lines_) {
        if (!optView) {
          optView = O.panel(ctx, {project: live, say, metrics: text => { optSummary = text; paintStatus(); }, onApplied: () => recollect(), dismissed: dismissed || undefined,
            restore: id => restoreHint(id), text: {hidden: T("bom.hint.hidden"), restore: T("bom.hint.restore")}});
          optStale = true;
        }
        if (optStale) { optView.update(collected, analysisNow()); optStale = false; }
      }
      d.update({body: [lines_ ? lines : optView.element]});
      paintHintUI(); paintStatus();
      exporter.button.textContent = lines_ ? "Export…" : "Export optimised…";
      remember();
      if (revealLines) requestAnimationFrame(() => paintRows());
    }

    sources(); paintViews();
    variantSelect.onchange = () => { state.variant = variantSelect.value; say(""); recollect(); };
    sourceSelect.onchange = () => {
      const v = sourceSelect.value;
      if (v.startsWith("pcb:")) { state.source = "pcb"; state.board = v.slice(4); } else state.source = "schematic";
      recollect();
    };
    viewSelect.onchange = () => {
      state.viewName = viewSelect.value;
      Object.assign(state, viewState(state.viewName ? findView(live(), state.viewName) : prefsView()));
      search.value = state.query;
      say("");
      recollect(true);
    };
    search.oninput = () => {
      state.query = search.value;
      designFilter?.controller.abort();
      designFilter = null;
      say("");
      applyFilter();
    };
    search.onkeydown = e => { if (!e.defaultPrevented && (e.key === "ArrowDown" || e.key === "Enter")) { e.preventDefault(); gridWrap.focus(); } };
    format.onchange = () => { state.format = format.value; remember(); };
    const offQueryPrefs = globalThis.WafflePrefs?.on("butter.query", () => { if (d.open) applyFilter(); });
    function cleanup() {
      disposeQF?.(); searchIndex?.cancel(); searchIndex = null; offQueryPrefs?.(); designFilter?.controller.abort(); cancelHints();
      resizeObserver?.disconnect();
      if (typeof cancelAnimationFrame === "function") {
        if (measureFrame) { cancelAnimationFrame(measureFrame); measureFrame = 0; }
        if (scrollFrame) { cancelAnimationFrame(scrollFrame); scrollFrame = 0; }
      }
    }
    setPanel(state.panelOpen);
    recollect();
    showTab(state.tab);
    (state.tab === "lines" ? gridWrap : strip.querySelector('[aria-selected="true"]')).focus({preventScroll: true});
    return d;
  }

  return Object.freeze({open});
})();
