"use strict";
// Datasheet reader: a dock panel with the documents family's page
// strip, outline tree, editable pager, true-scale zoom/pan, multi-match find, and snip card.
// Lazy, behind butter.datasheets.
globalThis.WaffleDatasheetReader = (() => {
  const G = globalThis, D = () => G.WaffleDatasheets, F = () => G.WaffleDocsFamily;
  const enabled = () => G.WaffleButter?.state("datasheets")?.enabled === true;
  const FULL = [0, 0, 1000000, 1000000];
  const ZOOMS = [["fit", "Fit width"], ["fit-page", "Fit page"], ["0.5", "50 %"], ["0.75", "75 %"], ["1", "100 %"], ["1.25", "125 %"], ["1.5", "150 %"], ["2", "200 %"]];
  const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2];
  let K, host, panel, ui = {}, frame = 0, wheelTimer = 0, suppressScroll = false;
  // The open document: ref, page count, aspect, true pt dimensions, current page, cache, readers.
  let open_ = null;
  // Rail & narrow-dock drawer state.
  let railOpen = true, wideRailOpen = true, narrowMode = false, railTab = "pages", drawerClose = null;
  // Explicit snip state machine: "idle" | "armed" | "dragging" | "previewing".
  let snipState = "idle", snipCleanup = null;
  // Brief clip highlight when reopening a sheet image's source clip.
  let clipFlashTimer = 0, clipFlashEl = null;

  async function ensure() {
    if (!enabled()) return false;
    const current = G.WaffleProjectSession.capture(G.WaffleNavHost);
    K = await G.WaffleLazy.need("WaffleUIKit");
    if (!current() || !enabled()) return false;
    host = G.WaffleNavHost;
    if (!panel) build();
    if (panel.hidden) panel.hidden = false; else G.WaffleDock?.reveal?.("datasheet");
    return current;
  }
  async function toggle() { if (panel && !panel.hidden) close(); else if (await ensure()) paint(); }
  // Closing only folds the narrow-dock drawer; a wide dock keeps its rail state for the next open.
  function close() {
    cancelSnip();
    if (narrowMode) setRailOpen(false, {remember: false});
    if (panel) panel.hidden = true;
    release();
    if (ui.search) ui.search.input.value = "";
  }

  function build() {
    panel = K.el("section", "panel panel-datasheet docs-panel"); panel.hidden = true;
    panel.setAttribute("aria-labelledby", "datasheet-heading");
    const head = K.el("header", "pane-heading"), h2 = K.el("h2", null, "Datasheet"); h2.id = "datasheet-heading";
    head.append(h2, K.closeButton(close, "Close Datasheet"));
    const pane = K.el("div", "docs-pane");

    const railBtn = K.iconButton("left", "Toggle pages and outline", {size: "sm", pressed: true, run: () => toggleRail()});
    const zoomOut = K.iconButton("minus", "Zoom out", {size: "sm", run: () => stepZoom(-1)});
    zoomOut.dataset.tooltipShortcut = "Mod+-";
    const zoom = K.select(ZOOMS, {value: "fit", label: "Zoom", onChange: v => setZoom(v)});
    zoom.classList.add("docs-zoom");
    const zoomIn = K.iconButton("plus", "Zoom in", {size: "sm", run: () => stepZoom(1)});
    zoomIn.dataset.tooltipShortcut = "Mod+=";
    const zoomGroup = K.el("div", "docs-zoom-group");
    zoomGroup.setAttribute("role", "group"); zoomGroup.setAttribute("aria-label", "Zoom");
    zoomGroup.append(zoomOut, zoom, zoomIn);

    const find = K.iconButton("search", "Find in datasheet", {pressed: false, run: () => toggleFind()});
    find.dataset.tooltipShortcut = "Mod+F";
    const snip = K.button("Snip", {variant: "quiet", size: "sm", pressed: false, run: () => toggleSnip()});
    snip.dataset.tooltip = "Drag over a page to copy or place a region";
    const more = K.button("More…", {variant: "quiet", size: "sm"});
    more.setAttribute("aria-haspopup", "menu");
    more.onclick = async () => {
      const reader = open_, M = await G.WaffleLazy.need("WaffleContextMenu");
      if (reader && open_ === reader) M.dropdown(more, menuEntries().map(e => e === "-" ? e : {...e, enabled: e.enabled ?? true}));
    };
    const bar = K.toolbar([railBtn, zoomGroup, "->", find, snip, more], {label: "Datasheet"});

    const findRow = K.el("div", "docs-find");
    const search = K.search({placeholder: "Find text", label: "Find in datasheet", onInput: v => findText(v)});
    const matches = K.pager({unit: "match", label: "Matches", onStep: d => stepMatch(d)});
    const findListBtn = K.button("List", {variant: "quiet", size: "sm", pressed: false, run: () => toggleFindList()});
    findListBtn.setAttribute("aria-expanded", "false");
    findListBtn.dataset.tooltip = "Show all matches";
    findListBtn.hidden = true;
    findRow.append(search, matches, findListBtn); findRow.hidden = true;
    search.input.addEventListener("keydown", e => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.key === "Enter") { e.preventDefault(); stepMatch(e.shiftKey ? -1 : 1); }
      else if (e.key === "Escape" && !search.input.value) toggleFind(false);
    });
    const findList = K.el("div", "docs-find-list"); findList.hidden = true;
    const onFindEscape = e => {
      if (e.defaultPrevented || e.isComposing || e.key !== "Escape") return;
      if (e.target === search.input && search.input.value) return;
      e.preventDefault();
      toggleFind(false);
    };
    findRow.addEventListener("keydown", onFindEscape);
    findList.addEventListener("keydown", onFindEscape);

    const notice = K.el("div", "docs-notice-slot");
    const reader = K.el("div", "docs-reader");
    const rail = K.el("aside", "ui-drawer docs-rail"); rail.setAttribute("aria-label", "Document navigation");
    const railTabs = K.tabs([["pages", "Pages"], ["outline", "Outline"]], {strip: true, label: "Document navigation", value: "pages", onChange: id => setRailTab(id)});
    const strip = F().strip(K, {label: "Pages", ratio: "1 / 1.294", onPick: n => { goTo(Number(n), true); if (narrowMode) setRailOpen(false); }});
    const outlinePane = K.el("div", "docs-outline"); outlinePane.hidden = true;
    rail.append(railTabs, strip.node, outlinePane);
    const splitter = K.splitter({label: "Resize page strip", onResize: d => {
      const w = Math.max(96, Math.min(260, rail.getBoundingClientRect().width + d));
      reader.style.setProperty("--docs-rail", w + "px");
    }});
    const viewport = K.el("div", "docs-viewport");
    const pages = K.el("div", "docs-pages"); pages.tabIndex = 0; pages.setAttribute("role", "document"); pages.setAttribute("aria-label", "Datasheet pages");
    viewport.append(pages);
    reader.append(rail, splitter, viewport);

    const library = K.el("div", "docs-scroll");
    const pager = K.pager({unit: "page", label: "Pages", editable: true, onStep: d => step(d), onJump: i => goTo(i + 1, true)});
    const status = K.statusLine("");
    const foot = K.el("div", "docs-foot"); foot.append(pager, status);
    pane.append(bar, findRow, findList, notice, reader, library, foot);
    panel.append(head, pane);
    (document.getElementById("properties") || document.body).append(panel);
    const spec = {id: "datasheet", title: "Datasheet", element: panel, area: "right", action: "butter.datasheets.reader"};
    if (G.WaffleDock?.register) G.WaffleDock.register(spec); else (G.WaffleDockPending ||= []).push(spec);

    ui = {pane, bar, railBtn, zoomOut, zoom, zoomIn, zoomGroup, find, snip, more, findRow, search, matches, findListBtn, findList,
      notice, reader, rail, railTabs, strip, outlinePane, splitter, viewport, pages, library, pager, status};

    pages.addEventListener("scroll", () => { if (!suppressScroll && !wheelTimer) schedule(); }, {passive: true});
    pages.addEventListener("keydown", pageKeys);
    pages.addEventListener("wheel", onWheelZoom, {passive: false});
    pages.addEventListener("pointerdown", onPagesPointerDown);
    panel.addEventListener("keydown", onPanelKeyDown);
    const resized = new ResizeObserver(() => {
      // Hidden by close or by another dock tab coming to the front: drop an armed snip with it.
      if (!panel.getClientRects().length) cancelSnip();
      syncNarrow();
      if (open_) { relayout(); if (open_.pending && sized()) goTo(open_.pending); else schedule(); }
    });
    // The panel for the dock's width and a hidden tab. The page view too: it can gain a size while the
    // panel keeps its own, and a page that waits for a size (goTo) is shown then.
    resized.observe(panel); resized.observe(pages);
    function refresh() {
      if (open_ && (host.project() !== open_.project || !refs().some(r => r.id === open_.ref.id && r.sha256 === open_.ref.sha256))) {
        release();
        panel.querySelector("h2").textContent = "Datasheet";
      }
      if (!open_) paint();
    }
    host.on?.("replace", refresh);
    host.on?.("change", refresh);
  }

  // ------------------------------------------------------------------ library (nothing open)
  const refs = () => host.project().datasheets || [];
  function paint() {
    if (!panel || panel.hidden) return;
    const has = !!open_;
    ui.reader.hidden = !has; ui.library.hidden = has; ui.bar.hidden = !has; ui.pager.hidden = !has;
    ui.findRow.hidden = !has || ui.find.getAttribute("aria-pressed") !== "true";
    ui.findList.hidden = ui.findRow.hidden || ui.findListBtn.getAttribute("aria-pressed") !== "true";
    if (has) return;
    setNotice(null);
    const list = refs();
    const openPdf = K.button("Open PDF…", {variant: list.length ? "quiet" : "secondary", run: () => void choose()});
    if (!list.length) {
      ui.library.replaceChildren(K.empty({title: "No datasheets", text: "Open a supplier PDF to add it to this project, or follow a part's datasheet link from its Properties.", actions: [openPdf]}));
    } else {
      const rows = list.map(r => {
        const row = K.row({title: r.title || "Datasheet", detail: [r.version && "Rev " + r.version, r.pageCount && WaffleI18n.plural(r.pageCount, "page"), r.asset ? "Embedded" : "Local copy"].filter(Boolean).join(" · "),
          icon: "book", meta: r.asset ? K.badge("Embedded") : undefined});
        row.tabIndex = 0; row.dataset.id = r.id;
        row.addEventListener("click", () => void show(r.id));
        row.addEventListener("keydown", e => { if (e.key === "Enter") void show(r.id); });
        return row;
      });
      ui.library.replaceChildren(K.section("In this project", {actions: [openPdf]}, K.list(rows, {label: "Datasheets"})));
    }
    status("");
  }
  function status(text, busy) {
    const s = ui.status, t = s.querySelector(".ui-status-text");
    const spinner = s.querySelector(".ui-spinner");
    if (!busy) spinner?.remove();
    else if (!spinner) s.prepend(K.spinner({size: "sm", label: text}));
    else if (spinner.getAttribute("aria-label") !== text) spinner.setAttribute("aria-label", text);
    if (t.textContent !== text) t.textContent = text;
  }
  function setNotice(spec) {
    ui.notice.replaceChildren(...(spec ? [K.notice({live: true, ...spec})] : []));
    ui.notice.hidden = !spec;
  }

  // ------------------------------------------------------------------ left rail & outline
  function isNarrow() {
    const w = panel?.getBoundingClientRect().width || 0;
    return w > 0 && w <= 340;
  }
  function syncNarrow() {
    if (!panel) return;
    const next = isNarrow();
    if (next === narrowMode) return;
    narrowMode = next;
    if (narrowMode) { wideRailOpen = railOpen; setRailOpen(false, {remember: false}); }
    else setRailOpen(wideRailOpen, {remember: false});
  }
  function setRailOpen(on, {remember = true} = {}) {
    if (!ui.rail) return;
    railOpen = !!on;
    if (remember && !narrowMode) wideRailOpen = railOpen;
    ui.railBtn.setAttribute("aria-pressed", String(railOpen));
    if (railOpen) delete ui.reader.dataset.rail; else ui.reader.dataset.rail = "closed";
    drawerClose?.(); drawerClose = null;
    if (railOpen && narrowMode) {
      const onDown = e => { if (!ui.rail.contains(e.target) && !ui.railBtn.contains(e.target)) setRailOpen(false); };
      const onKey = e => {
        if (e.key !== "Escape" || e.defaultPrevented || !panel.contains(e.target)) return;
        e.preventDefault(); e.stopPropagation(); setRailOpen(false); ui.railBtn.focus();
      };
      document.addEventListener("pointerdown", onDown, true);
      document.addEventListener("keydown", onKey, true);
      drawerClose = () => {
        document.removeEventListener("pointerdown", onDown, true);
        document.removeEventListener("keydown", onKey, true);
      };
    }
    if (open_) { relayout(); schedule(); }
  }
  function toggleRail() { setRailOpen(!railOpen); }
  function setRailTab(id) {
    railTab = id === "outline" ? "outline" : "pages";
    for (const b of ui.railTabs.querySelectorAll(".ui-tab")) {
      const on = b.value === railTab;
      b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1;
    }
    ui.strip.node.hidden = railTab !== "pages";
    ui.outlinePane.hidden = railTab !== "outline";
    if (railTab === "outline" && open_) void ensureOutline(open_);
  }
  async function ensureOutline(o) {
    if (o.outline) { renderOutline(o); return; }
    if (o.outlineLoading) return;
    o.outlineLoading = true;
    ui.outlinePane.replaceChildren(K.statusLine("Loading outline…", {busy: true}));
    try {
      const res = await o.pagesReader.outline();
      if (open_ !== o) return;
      o.outline = res || {items: [], truncated: false};
      o.outlineExpanded = new Set();
      renderOutline(o);
    } catch {
      if (open_ !== o) return;
      o.outline = {items: [], truncated: false};
      renderOutline(o);
    } finally { o.outlineLoading = false; }
  }
  function renderOutline(o, focusNode = null) {
    const items = o.outline?.items || [];
    if (!items.length) {
      ui.outlinePane.replaceChildren(K.empty({text: "This PDF has no outline."}));
      return;
    }
    const expanded = o.outlineExpanded || (o.outlineExpanded = new Set());
    const visible = [];
    const walk = (nodes, depth, parent) => {
      for (const node of nodes) {
        visible.push({node, depth, parent});
        if (node.items?.length && expanded.has(node)) walk(node.items, depth + 1, node);
      }
    };
    walk(items, 0, null);
    const activeNode = focusNode && visible.some(v => v.node === focusNode) ? focusNode : visible[0]?.node;
    const rows = visible.map(({node, depth}) => {
      const hasKids = !!(node.items && node.items.length);
      const row = K.row({title: node.title, depth, expanded: hasKids ? expanded.has(node) : undefined,
        meta: node.page ? String(node.page) : undefined});
      row.tabIndex = node === activeNode ? 0 : -1;
      row.dataset.tooltip = node.title;
      row.addEventListener("click", e => {
        if (hasKids && (e.target.closest(".ui-disclosure") || node.page == null)) {
          if (expanded.has(node)) expanded.delete(node); else expanded.add(node);
          renderOutline(o, node);
          return;
        }
        if (node.page != null) { goTo(node.page, true); if (narrowMode) setRailOpen(false); }
      });
      return row;
    });
    const tree = K.list(rows, {role: "tree", label: "Outline"});
    tree.addEventListener("keydown", e => {
      const idx = rows.indexOf(document.activeElement);
      if (idx < 0) return;
      const cur = visible[idx], hasKids = !!(cur.node.items && cur.node.items.length);
      const focusAt = i => {
        const target = rows[Math.max(0, Math.min(rows.length - 1, i))];
        rows.forEach(r => { r.tabIndex = r === target ? 0 : -1; });
        target?.focus();
      };
      if (e.key === "ArrowDown") { e.preventDefault(); focusAt(idx + 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); focusAt(idx - 1); }
      else if (e.key === "Home") { e.preventDefault(); focusAt(0); }
      else if (e.key === "End") { e.preventDefault(); focusAt(rows.length - 1); }
      else if (e.key === "ArrowRight" && hasKids) {
        e.preventDefault();
        if (!expanded.has(cur.node)) { expanded.add(cur.node); renderOutline(o, cur.node); }
        else focusAt(idx + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (hasKids && expanded.has(cur.node)) { expanded.delete(cur.node); renderOutline(o, cur.node); }
        else if (cur.parent) {
          const pi = visible.findIndex(v => v.node === cur.parent);
          if (pi >= 0) focusAt(pi);
        }
      } else if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (cur.node.page != null) { goTo(cur.node.page, true); if (narrowMode) setRailOpen(false); }
        else if (hasKids) {
          if (expanded.has(cur.node)) expanded.delete(cur.node); else expanded.add(cur.node);
          renderOutline(o, cur.node);
        }
      }
    });
    ui.outlinePane.replaceChildren(tree);
    if (focusNode) {
      const i = visible.findIndex(v => v.node === focusNode);
      if (i >= 0) rows[i].focus({preventScroll: true});
    }
  }

  // ------------------------------------------------------------------ opening
  /** Open a project datasheet reference at a 1-based page. */
  async function show(id, page = 1) {
    const owner = await ensure();
    if (!owner || !owner()) return false;
    const ref = refs().find(r => r.id === id);
    if (!ref) { setNotice({tone: "danger", title: "Unavailable.", text: "This datasheet is no longer in the project."}); paint(); return false; }
    release();
    const project = host.project();
    const load = D().loadFor(project.id), current = () => enabled() && host.project() === project && !panel.hidden;
    const pagesReader = D().createReader(ref, {load, current}), thumbsReader = D().createReader(ref, {load, current});
    open_ = {ref, project, pagesReader, thumbsReader, pages: 0, page, aspect: 1.294, pageWidthPt: 612, pageHeightPt: 792,
      zoom: ui.zoom.value, cache: new Map(), failed: new Set(), matches: [], match: -1, outline: null};
    const mine = open_;
    panel.querySelector("h2").textContent = ref.title || "Datasheet";
    paint();
    setNotice(null);
    status("Opening " + (ref.title || "datasheet") + "…", true);
    ui.pages.replaceChildren(...Array.from({length: 3}, () => K.el("div", "ui-skeleton docs-page")));
    try {
      const info = await pagesReader.info();
      if (open_ !== mine) return false;
      mine.pages = info.pages;
      mine.aspect = info.aspect || mine.aspect;
      mine.pageWidthPt = info.pageWidthPt || mine.pageWidthPt;
      mine.pageHeightPt = info.pageHeightPt || Math.round(mine.pageWidthPt * mine.aspect);
      layout(); goTo(page);
      status(statusText());
      if (railTab === "outline") void ensureOutline(mine);
      if (!ui.findRow.hidden && ui.search.input.value) findText(ui.search.input.value);
      return true;
    } catch (error) {
      if (open_ !== mine) return false;
      failOpen(error);
      return false;
    }
  }
  function statusText() {
    const o = open_;
    return [o.pages + (o.pages === 1 ? " page" : " pages"), o.ref.version && "Rev " + o.ref.version, o.ref.asset ? "Embedded in project" : "Local copy"].filter(Boolean).join(" · ");
  }
  function failOpen(error) {
    const o = open_, code = error?.code, ref = o?.ref;
    ui.pages.replaceChildren();
    ui.strip.update([]);
    ui.outlinePane.replaceChildren();
    status("");
    const pick = K.button("Select PDF…", {size: "sm", run: () => void choose({expected: ref})});
    const download = ref?.sourceURL ? K.button("Download", {size: "sm", variant: "quiet", run: () => void fetchSource(ref)}) : null;
    const spec = {
      missing_datasheet: {tone: "warning", title: "Not on this computer.", text: "Select the original PDF to verify it" + (ref?.sourceURL ? ", or download it from the supplier." : "."), actions: [pick, ...(download ? [download] : [])]},
      source_changed: {tone: "danger", title: "Different PDF.", text: "The file doesn't match this datasheet's recorded copy. Select the exact original.", actions: [pick]},
      pdf_timeout: {tone: "danger", title: "Took too long.", text: "The PDF reader stopped after 20 seconds.", actions: [K.button("Retry", {size: "sm", run: () => void show(ref.id, o.page)})]},
      pdf_unavailable: {tone: "danger", title: "Reader unavailable.", text: "This computer can't start the PDF reader."},
      cache_unavailable: {tone: "danger", title: "Cache unavailable.", text: error.message, actions: [pick]},
      cancelled: null
    }[code];
    if (spec === null) return;
    const password = /password/i.test(error?.message || "");
    const chosen = password ? {tone: "warning", title: "Password-protected.", text: "Waffle opens unprotected PDFs only. Save an unprotected copy from the supplier's file, then select it.", actions: [pick]}
      : spec || {tone: "danger", title: "Can't open.", text: error?.message || "The PDF couldn't be read.", actions: [pick]};
    const {actions = [], ...said} = chosen;
    setNotice(said);
    ui.reader.hidden = ui.pager.hidden = true; ui.library.hidden = false;
    const back = K.button("All datasheets", {size: "sm", variant: "quiet", run: () => { release(); panel.querySelector("h2").textContent = "Datasheet"; paint(); }});
    ui.library.replaceChildren(K.empty({actions: [...actions, back]}));
  }
  function release() {
    cancelSnip();
    clearClipFlash();
    clearTimeout(wheelTimer); wheelTimer = 0;
    if (!open_) return;
    clearMatches(open_);
    open_.pagesReader.close(); open_.thumbsReader.close();
    for (const p of open_.cache.values()) URL.revokeObjectURL(p.url);
    open_ = null;
    ui.pages.replaceChildren();
    ui.strip?.update([]);
    ui.outlinePane?.replaceChildren();
    cancelAnimationFrame(frame); frame = 0;
  }
  /** Open PDF…: a file the user chose becomes a project reference (one Undo step). With expected, the
   *  chosen bytes only verify an existing reference into this user's cache. */
  async function choose({expected} = {}) {
    const current = await ensure();
    if (!current || !current()) return;
    const input = Object.assign(document.createElement("input"), {type: "file", accept: "application/pdf,.pdf"});
    input.onchange = async () => {
      const file = input.files?.[0]; if (!file || !current()) return;
      status("Reading " + file.name + "…", true);
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (!current()) return;
        if (expected) {
          const ref = await D().openBytes({bytes, name: file.name, current});
          if (ref.sha256 !== expected.sha256 || ref.byteLength !== expected.byteLength) throw Object.assign(Error("This PDF differs from the recorded datasheet."), {code: "source_changed"});
          if (current()) await show(expected.id, open_?.page || 1);
        } else {
          const ref = await D().referenceBytes({bytes, name: file.name, current});
          if (!current() || !await show(ref.id, 1)) return;
          G.WaffleToast?.show("Added “" + (ref.title || file.name) + "” to the project.");
        }
      } catch (error) { if (!current()) return; status(""); if (open_) failOpen(error); else setNotice({tone: "danger", title: "Not added.", text: error.message}); }
    };
    input.click();
  }
  async function fetchSource(ref) {
    const current = G.WaffleProjectSession.capture(host);
    status("Downloading from the supplier…", true);
    try {
      await D().download({url: ref.sourceURL, expected: ref, current, authorizeURL: url => confirmDownload(url)});
      if (current()) await show(ref.id, open_?.page || 1);
    } catch (error) {
      if (!current()) return;
      status("");
      setNotice(error.code === "consent_required" ? null : {tone: "danger", title: error.code === "source_changed" ? "Different PDF." : "Offline or refused.", text: error.message,
        actions: [K.button("Select PDF…", {size: "sm", run: () => void choose({expected: ref})})]});
    }
  }
  function confirmDownload(url) {
    return new Promise(resolve => {
      const host_ = new URL(url).host;
      // Focus starts on Cancel: a key press alone never sends a request to the supplier.
      G.WaffleShell.dialog({title: "Download the datasheet from " + host_ + "?", body: [K.el("p", null, "Waffle sends no cookies or referrer, and checks the file against this datasheet’s recorded copy.")],
        actions: [{label: "Cancel", role: "dismiss", focus: true, run: () => resolve(false)}, {label: "Download", role: "primary", run: () => resolve(true)}], onClose: () => resolve(false)});
    });
  }

  // ------------------------------------------------------------------ pages, zoom & pan
  function layout() {
    const o = open_;
    const nodes = document.createDocumentFragment();
    for (let n = 1; n <= o.pages; n++) {
      const p = K.el("div", "docs-page"); p.dataset.page = String(n); p.dataset.state = "pending";
      p.setAttribute("aria-label", "Page " + n);
      nodes.append(p);
    }
    ui.pages.replaceChildren(nodes);
    ui.pages.style.setProperty("--docs-page-ratio", "1 / " + o.aspect);
    ui.strip.node.style.setProperty("--ui-thumb-ratio", "1 / " + o.aspect);
    relayout();
    ui.strip.update(Array.from({length: o.pages}, (_, i) => ({id: String(i + 1), label: String(i + 1), title: "Page " + (i + 1),
      draw: (canvas, signal) => drawThumb(o, i + 1, canvas, signal)})), String(o.page));
  }
  const effectiveScale = o => o.width / (o.pageWidthPt * (96 / 72));
  function relayout(anchor = null) {
    const o = open_; if (!o) return false;
    const availW = Math.max(120, ui.pages.clientWidth - 24), availH = Math.max(120, ui.pages.clientHeight - 24);
    let w;
    if (o.zoom === "fit") w = Math.round(availW);
    else if (o.zoom === "fit-page") w = Math.round(Math.min(availW, availH / o.aspect));
    else w = Math.round(o.pageWidthPt * (96 / 72) * Number(o.zoom));
    w = Math.max(80, Math.min(4096, w));
    if (w === o.width) return false;

    let focal = null;
    if (o.width > 0 && sized() && o.zoom !== "fit-page") {
      const pr = ui.pages.getBoundingClientRect();
      const vx = anchor ? anchor.clientX - pr.left : ui.pages.clientWidth / 2;
      const vy = anchor ? anchor.clientY - pr.top : ui.pages.clientHeight / 2;
      const hitNode = pageNodeAt(pr.top + vy) || pageNode(o.page);
      if (hitNode) {
        const box = hitNode.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) {
          focal = {node: hitNode, vx, vy, rx: (pr.left + vx - box.left) / box.width, ry: (pr.top + vy - box.top) / box.height};
        }
      }
    }
    o.width = w;
    ui.pages.style.setProperty("--docs-page-w", w + "px");
    if (focal) {
      const pr2 = ui.pages.getBoundingClientRect(), box2 = focal.node.getBoundingClientRect();
      suppressScroll = true;
      ui.pages.scrollLeft += box2.left - (pr2.left + focal.vx - focal.rx * box2.width);
      ui.pages.scrollTop += box2.top - (pr2.top + focal.vy - focal.ry * box2.height);
      suppressScroll = false;
      o.scrollTop = ui.pages.scrollTop;
    }
    G.WaffleOverlayScroll?.show?.(ui.pages);
    return true;
  }
  function pageNodeAt(clientY) {
    for (const node of ui.pages.children) {
      const r = node.getBoundingClientRect();
      if (r.bottom >= clientY && r.top <= clientY) return node;
    }
    return null;
  }
  function schedule() { if (open_ && !frame) frame = requestAnimationFrame(() => { frame = 0; void renderVisible(); }); }
  function inView() {
    const el = ui.pages, nodes = el.children, box = el.getBoundingClientRect(), seen = [];
    let low = 0, high = nodes.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (nodes[mid].getBoundingClientRect().bottom < box.top) low = mid + 1;
      else high = mid;
    }
    let best = null, bestArea = 0;
    for (let i = Math.max(0, low - 1); i < nodes.length; i++) {
      const r = nodes[i].getBoundingClientRect(), n = i + 1;
      if (r.top > box.bottom + r.height) break;
      const a = Math.max(0, Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top));
      if (seen.length < 6 && r.bottom >= box.top - r.height) seen.push(n);
      if (a > bestArea + 1) { bestArea = a; best = n; }
    }
    if (el.scrollTop <= 0) best = 1;
    else if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2) best = nodes.length;
    return {seen, best};
  }
  const sized = () => ui.pages.clientHeight > 0;
  async function renderVisible() {
    const o = open_; if (!o || !o.pages || !sized()) return;
    const {seen, best} = inView();
    const scrollTop = ui.pages.scrollTop;
    if (scrollTop !== o.scrollTop && best && best !== o.page) selectPage(o, best);
    o.scrollTop = scrollTop;
    const side = Math.min(4096, Math.round(Math.min(2400, o.width * Math.min(2, G.devicePixelRatio || 1)) * Math.max(1, o.aspect)));
    for (const [n, entry] of o.cache) if (Math.abs(n - o.page) > 12 && !seen.includes(n)) {
      URL.revokeObjectURL(entry.url); o.cache.delete(n);
      const node = pageNode(n); node.replaceChildren(); node.dataset.state = "pending";
    }
    const n = [o.page, ...seen].find(n => !o.failed.has(n) && (o.cache.get(n)?.side || 0) < side * .9);
    if (o.render?.page === n && o.render?.side >= side * .9) return;
    if (!n) {
      if (o.render) { o.render = null; await o.pagesReader.visible([]); }
      return;
    }
    const render = o.render = {page: n, side};
    let continueRendering = false;
    try {
      const {pages} = await o.pagesReader.visible([n], {side});
      if (open_ === o && o.render === render) { place(o, pages, side); continueRendering = true; }
    } catch (error) {
      if (open_ !== o || o.render !== render || error?.name === "AbortError" || error?.code === "cancelled") return;
      if (o.cache.has(n)) return;
      o.failed.add(n);
      markFailed(n, error);
      continueRendering = true;
    } finally {
      if (open_ === o && o.render === render) { o.render = null; if (continueRendering) schedule(); }
    }
  }
  const pageNode = n => ui.pages.children[n - 1];
  function place(o, rendered, side) {
    for (const r of rendered) {
      const url = URL.createObjectURL(new Blob([r.png], {type: "image/png"}));
      const old = o.cache.get(r.page); if (old) URL.revokeObjectURL(old.url);
      o.cache.set(r.page, {url, side});
      const node = pageNode(r.page); if (!node) continue;
      const img = new Image(); img.alt = "Page " + r.page; img.src = url; img.draggable = false;
      const keepFlash = clipFlashEl && clipFlashEl.dataset.page === String(r.page) ? clipFlashEl : null;
      node.replaceChildren(img); delete node.dataset.state;
      paintPageHighlights(o, r.page);
      if (keepFlash) node.append(keepFlash);
    }
  }
  function markFailed(n, error) {
    const node = pageNode(n); if (!node) return;
    node.dataset.state = "failed";
    node.replaceChildren(K.empty({text: "Page " + n + " couldn't be drawn.", actions: [K.button("Retry", {size: "sm", run: () => { open_?.failed.delete(n); node.dataset.state = "pending"; node.replaceChildren(); schedule(); }})]}));
    const t = ui.strip.tile(String(n)); if (t) t.dataset.state = "failed";
    if (error?.message) node.dataset.tooltip = error.message;
  }
  async function drawThumb(o, n, canvas, signal) {
    if (open_ !== o) return;
    const r = await o.thumbsReader.visible([n], {side: 160, signal});
    const page = r.pages[0]; if (!page || signal.aborted) return;
    const bitmap = await createImageBitmap(new Blob([page.png], {type: "image/png"}));
    if (!signal.aborted) {
      canvas.width = bitmap.width; canvas.height = bitmap.height;
      canvas.getContext("2d").drawImage(bitmap, 0, 0);
      canvas.dataset.ready = "true";
    }
    bitmap.close?.();
  }
  function selectPage(o, n) {
    o.page = n; ui.pager.set(n - 1, o.pages); ui.strip.select(String(n));
  }
  function goTo(n, manual = false) {
    const o = open_; if (!o || !o.pages) return;
    n = Math.max(1, Math.min(o.pages, n));
    selectPage(o, n);
    o.pending = sized() ? 0 : n;
    if (o.pending) return;
    const behavior = manual && G.WaffleMotionUI?.moves() ? "smooth" : "instant";
    pageNode(n)?.scrollIntoView({block: "start", behavior});
    o.scrollTop = ui.pages.scrollTop;
    schedule();
  }
  function step(d) { const o = open_; if (o) goTo(d === -Infinity ? 1 : d === Infinity ? o.pages : o.page + d, true); }

  function setZoom(v, {anchor = null, renderNow = true} = {}) {
    const o = open_; if (!o) return;
    const custom = ui.zoom.querySelector('option[data-custom-zoom="true"]');
    if (ZOOMS.some(([value]) => value === v)) {
      custom?.remove();
      ui.zoom.value = v;
    } else {
      const opt = custom || document.createElement("option");
      opt.dataset.customZoom = "true";
      opt.value = v;
      opt.textContent = Math.round(Number(v) * 100) + " %";
      if (!custom) ui.zoom.append(opt);
      ui.zoom.value = v;
    }
    o.zoom = v;
    const changed = relayout(anchor);
    if (v === "fit-page" && !anchor) goTo(o.page);
    else if (changed) {
      if (renderNow) schedule();
      G.WaffleOverlayScroll?.show?.(ui.pages);
    }
  }
  function stepZoom(d) {
    const o = open_; if (!o) return;
    const cur = effectiveScale(o);
    const next = d > 0
      ? ZOOM_STEPS.find(z => z > cur + 0.01) ?? ZOOM_STEPS.at(-1)
      : [...ZOOM_STEPS].reverse().find(z => z < cur - 0.01) ?? Math.min(cur, ZOOM_STEPS[0]);
    setZoom(String(next));
  }
  function onWheelZoom(e) {
    if (!(e.ctrlKey || e.metaKey) || !open_) return;
    e.preventDefault();
    const cur = effectiveScale(open_);
    const factor = Math.exp(-e.deltaY * 0.0025);
    const next = Math.max(0.25, Math.min(4, cur * factor));
    const val = String(Number(next.toFixed(3)));
    setZoom(val, {anchor: {clientX: e.clientX, clientY: e.clientY}, renderNow: false});
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => { wheelTimer = 0; schedule(); }, 80);
  }
  function onPagesPointerDown(e) {
    if (snipState !== "idle" || e.pointerType === "touch" || (e.button !== 0 && e.button !== 1)) return;
    if (e.target.closest("button,input,select,a,.ui-popover")) return;
    const el = ui.pages;
    if (el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1) return;
    e.preventDefault();
    el.focus({preventScroll: true});
    const sx = e.clientX, sy = e.clientY, sl = el.scrollLeft, st = el.scrollTop;
    G.WafflePointerDrag.follow(el, e, {
      move: ev => { el.scrollLeft = sl - (ev.clientX - sx); el.scrollTop = st - (ev.clientY - sy); },
      end: () => { G.WaffleOverlayScroll?.show?.(el); }
    });
  }
  function pageKeys(e) {
    if (e.target !== ui.pages) return;
    const map = {PageDown: 1, PageUp: -1, Home: -Infinity, End: Infinity};
    if (map[e.key] != null && !e.shiftKey) { e.preventDefault(); step(map[e.key]); }
  }
  function onPanelKeyDown(e) {
    if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "f") { e.preventDefault(); if (open_) toggleFind(true); }
    else if (open_ && (e.key === "=" || e.key === "+")) { e.preventDefault(); stepZoom(1); }
    else if (open_ && e.key === "-") { e.preventDefault(); stepZoom(-1); }
    else if (open_ && e.key === "0") { e.preventDefault(); setZoom("fit"); }
  }

  // ------------------------------------------------------------------ find & highlights
  function toggleFind(on = ui.findRow.hidden) {
    const wasHidden = ui.findRow.hidden;
    ui.findRow.hidden = !on; ui.find.setAttribute("aria-pressed", String(on));
    ui.findList.hidden = !on || ui.findListBtn.getAttribute("aria-pressed") !== "true";
    if (on) {
      ui.search.input.focus();
      if (wasHidden && ui.search.input.value) findText(ui.search.input.value);
    } else {
      ui.pages.focus();
      if (open_) { clearMatches(open_); if (open_.pages) status(statusText()); }
    }
  }
  function toggleFindList(on = ui.findListBtn.getAttribute("aria-pressed") !== "true") {
    ui.findListBtn.setAttribute("aria-pressed", String(on));
    ui.findListBtn.setAttribute("aria-expanded", String(on));
    ui.findList.hidden = !on || ui.findRow.hidden;
    if (on && open_) renderFindList(open_);
  }
  function clearMatches(o) {
    o.search?.abort();
    o.matches = []; o.match = -1;
    ui.matches.set(0, 0); ui.search.setCount("");
    ui.findListBtn.hidden = true;
    ui.findList.hidden = true;
    ui.findList.replaceChildren();
    for (const h of ui.pages.querySelectorAll(".docs-highlights")) h.remove();
  }
  function paintPageHighlights(o, pageNum) {
    const node = pageNode(pageNum);
    if (!node) return;
    node.querySelector(".docs-highlights")?.remove();
    if (!o.matches.length) return;
    const entries = [];
    for (let i = 0; i < o.matches.length; i++) if (o.matches[i].page === pageNum) entries.push([i, o.matches[i]]);
    if (!entries.length) return;
    const layer = K.el("div", "docs-highlights"); layer.setAttribute("aria-hidden", "true");
    for (const [idx, m] of entries) {
      for (const [l, t, r, b] of m.rects || []) {
        const rect = K.el("div", "docs-match-rect");
        if (idx === o.match) rect.dataset.current = "true";
        rect.style.left = (l / 10000) + "%";
        rect.style.top = (t / 10000) + "%";
        rect.style.width = Math.max(0.2, (r - l) / 10000) + "%";
        rect.style.height = Math.max(0.2, (b - t) / 10000) + "%";
        layer.append(rect);
      }
    }
    node.append(layer);
  }
  function paintHighlights(o) {
    for (let n = 1; n <= o.pages; n++) paintPageHighlights(o, n);
  }
  function renderFindList(o) {
    if (ui.findList.hidden) return;
    const rows = o.matches.slice(0, 200).map((m, i) => {
      const row = K.row({title: m.excerpt.trim() || "Match", meta: "p. " + m.page, selected: i === o.match});
      row.tabIndex = i === o.match ? 0 : -1;
      row.addEventListener("click", () => goToMatch(i));
      row.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); goToMatch(i); } });
      return row;
    });
    if (!rows.length) { ui.findList.replaceChildren(K.empty({text: "No matches."})); return; }
    const list = K.list(rows, {label: "Search matches"});
    list.addEventListener("keydown", e => {
      const idx = rows.indexOf(document.activeElement);
      if (idx < 0) return;
      const move = {ArrowDown: idx + 1, ArrowUp: idx - 1, Home: 0, End: rows.length - 1}[e.key];
      if (move == null) return;
      e.preventDefault();
      const target = rows[Math.max(0, Math.min(rows.length - 1, move))];
      rows.forEach(r => { r.tabIndex = r === target ? 0 : -1; });
      target?.focus();
    });
    ui.findList.replaceChildren(list);
  }
  function updateMatchCount(o) {
    if (!o.matches.length) { ui.search.setCount(""); ui.matches.set(0, 0); return; }
    ui.search.setCount((o.match + 1) + " / " + o.matches.length);
    ui.matches.set(o.match, o.matches.length);
  }
  function goToMatch(idx) {
    const o = open_; if (!o?.matches.length) return;
    o.match = idx;
    updateMatchCount(o);
    const m = o.matches[o.match];
    goTo(m.page);
    paintHighlights(o);
    const currentRect = pageNode(m.page)?.querySelector('.docs-match-rect[data-current="true"]');
    currentRect?.scrollIntoView({block: "nearest", inline: "nearest", behavior: "instant"});
    renderFindList(o);
  }
  function findText(text) {
    const o = open_; if (!o) return;
    clearMatches(o);
    if (!o.pages) return;
    const query = text.trim();
    if (!query) { status(statusText()); return; }
    const search = o.search = new AbortController();
    ui.search.setCount("…");
    void runSearch(o, query, search.signal);
  }
  async function runSearch(o, query, signal) {
    try {
      for (let start = 1, offset = 0; start && !signal.aborted && o.matches.length < 1000;) {
        status("Searching page " + start + " of " + o.pages + "…", true);
        const r = await o.pagesReader.search({query, start, offset, maxPages: 8, signal});
        if (signal.aborted) return;
        start = r.nextPage; offset = r.nextOffset || 0;
        if (!r.matches.length) continue;
        const room = 1000 - o.matches.length;
        o.matches.push(...r.matches.slice(0, room));
        ui.findListBtn.hidden = false;
        if (o.match < 0) {
          o.match = 0;
          goToMatch(0);
        } else {
          updateMatchCount(o);
          paintHighlights(o);
          renderFindList(o);
        }
      }
      if (signal.aborted) return;
      if (!o.matches.length) ui.search.setCount("0");
      status(o.matches.length ? statusText() : "No matches for “" + query + "”");
    } catch (error) {
      if (!signal.aborted && error?.name !== "AbortError") status(error.message);
    }
  }
  function stepMatch(d) {
    const o = open_; if (!o?.matches.length) return;
    const next = d === -Infinity ? 0 : d === Infinity ? o.matches.length - 1 : (o.match + d + o.matches.length) % o.matches.length;
    goToMatch(next);
  }

  // ------------------------------------------------------------------ snip state machine
  function setSnipState(next) {
    snipState = next;
    if (ui.snip) ui.snip.setAttribute("aria-pressed", String(next !== "idle"));
    if (ui.pages) ui.pages.dataset.snip = next === "idle" ? "" : "true";
  }
  // Escape cancels a snip only from inside the reader, so the canvas and dialogs keep their own Escape.
  function onSnipEscape(e) {
    if (snipState === "idle" || e.key !== "Escape" || e.defaultPrevented || !panel?.contains(e.target)) return;
    e.preventDefault(); e.stopPropagation();
    cancelSnip();
    if (panel && !panel.hidden && enabled()) (ui.snip?.offsetParent ? ui.snip : ui.pages)?.focus({preventScroll: true});
  }
  function cancelSnip() {
    if (snipCleanup) snipCleanup({disarm: true});
    else if (snipState !== "idle") {
      removeEventListener("keydown", onSnipEscape, true);
      setSnipState("idle");
      if (ui.status) status(open_ ? statusText() : "");
    }
  }
  function toggleSnip(on = snipState === "idle") {
    if (!on) { cancelSnip(); return; }
    if (snipState !== "idle") cancelSnip();
    setSnipState("armed");
    if (!panel.contains(document.activeElement)) ui.pages.focus({preventScroll: true});
    addEventListener("keydown", onSnipEscape, true);
    snipCleanup = ({disarm = true} = {}) => {
      if (!disarm) return;
      removeEventListener("keydown", onSnipEscape, true);
      setSnipState("idle");
      status(open_ ? statusText() : "");
      snipCleanup = null;
    };
    status("Drag over a page to snip a region. Esc cancels.");
  }
  function snipStart(e) {
    if (snipState !== "armed" || e.button) return;
    const page = e.target.closest(".docs-page"); if (!page || page.dataset.state) return;
    e.preventDefault();
    ui.pages.focus({preventScroll: true});
    setSnipState("dragging");
    const box = page.getBoundingClientRect(), x0 = e.clientX - box.left, y0 = e.clientY - box.top;
    const mark = K.el("div", "docs-snip-mark"); page.append(mark);
    const at = ev => [Math.max(0, Math.min(box.width, ev.clientX - box.left)), Math.max(0, Math.min(box.height, ev.clientY - box.top))];
    let last = [x0, y0], aborted = false;
    const stopDrag = G.WafflePointerDrag.follow(page, e, {
      move: ev => {
        const [x, y] = last = at(ev);
        Object.assign(mark.style, {left: Math.min(x, x0) + "px", top: Math.min(y, y0) + "px", width: Math.abs(x - x0) + "px", height: Math.abs(y - y0) + "px"});
      },
      end: ev => {
        if (aborted) return;
        const [x, y] = ev ? at(ev) : last;
        if (!ev || ev.type !== "pointerup" || Math.abs(x - x0) < 8 || Math.abs(y - y0) < 8) {
          mark.remove();
          if (snipState === "dragging") setSnipState("armed");
          return;
        }
        const region = [Math.min(x, x0) / box.width, Math.min(y, y0) / box.height, Math.max(x, x0) / box.width, Math.max(y, y0) / box.height].map(v => Math.round(v * 1e6));
        void snipPreview(Number(page.dataset.page), region, mark);
      }
    });
    snipCleanup = ({disarm = true} = {}) => {
      aborted = true;
      stopDrag?.();
      mark.remove();
      if (disarm) {
        removeEventListener("keydown", onSnipEscape, true);
        setSnipState("idle");
        status(open_ ? statusText() : "");
        snipCleanup = null;
      } else {
        setSnipState("armed");
      }
    };
  }
  async function snipPreview(page, region, mark) {
    const o = open_; if (!o) { mark.remove(); return; }
    setSnipState("previewing");
    // The snip, drawn on the paper face at the region's shape; a tall region is letterboxed, as wide as 1.6 × its height.
    const art = K.el("canvas", "ui-skeleton"), box = mark.getBoundingClientRect();
    art.width = 640; art.height = Math.max(64, Math.round(640 * Math.min(box.height / Math.max(1, box.width), 0.625)));
    art.setAttribute("role", "img"); art.setAttribute("aria-label", "Snip of page " + page);
    const well = K.el("div", "ui-cad-well"); well.dataset.face = "paper"; well.append(art);
    const meta = K.statusLine("Page " + page, {busy: true});
    let closed = false;
    // Save PNG…, Copy text and Extract pins… wait in the More menu until the snip is drawn.
    let extra = null;
    const more = K.iconButton("more", "More snip actions", {size: "sm"});
    more.setAttribute("aria-haspopup", "menu");
    more.onclick = () => void G.WaffleLazy.need("WaffleContextMenu").then(M => !closed && M.dropdown(more, [
      {label: "Save PNG…", enabled: !!extra, run: () => extra.save()},
      {label: "Copy text", enabled: !!extra, run: () => extra.copyText()},
      {label: "Extract pins…", enabled: !!extra, run: () => extra.extractPins()}
    ]));
    const copy = K.button("Copy PNG", {disabled: true});
    const sendAgent = K.button("Send to Agent", {variant: "quiet", disabled: true});
    const place = K.button("Place on sheet", {variant: "primary", disabled: true});
    // The ×, Escape and a press outside the reader's pages close the popover.
    const card = K.popover({title: "Snip", body: [well, meta], footStart: [more], actions: [sendAgent, copy, place], onClose: () => {
      done({disarm: true});
      (ui.snip?.offsetParent ? ui.snip : ui.pages)?.focus({preventScroll: true});
    }});
    Object.assign(card.style, {position: "absolute", zIndex: "var(--z-popover)"});
    card.style.setProperty("--ui-popover-room", "100%");

    const position = () => {
      if (!card.isConnected || !mark.isConnected) return;
      const vr = ui.viewport.getBoundingClientRect(), mr = mark.getBoundingClientRect(), cr = card.getBoundingClientRect();
      const cap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height")) || 0;
      const minTop = Math.max(8, Math.round(cap + 8 - vr.top));
      const maxTop = Math.max(minTop, Math.round(vr.height - cr.height - 8));
      const maxLeft = Math.max(8, Math.round(vr.width - cr.width - 8));
      let top = Math.round(mr.bottom - vr.top + 8);
      if (top > maxTop) top = Math.round(mr.top - vr.top - cr.height - 8);
      top = Math.max(minTop, Math.min(maxTop, top));
      const left = Math.max(8, Math.min(maxLeft, Math.round(mr.left - vr.left)));
      card.style.left = left + "px";
      card.style.top = top + "px";
    };

    const onScroll = () => position();
    const ro = new ResizeObserver(position);
    const done = ({disarm = true} = {}) => {
      if (closed) return;
      closed = true;
      ui.pages.removeEventListener("scroll", onScroll);
      ro.disconnect();
      card.remove(); mark.remove();
      if (disarm) {
        removeEventListener("keydown", onSnipEscape, true);
        setSnipState("idle");
        status(open_ ? statusText() : "");
        snipCleanup = null;
      } else {
        setSnipState("armed");
      }
    };
    snipCleanup = done;

    const session = host.folderProject?.(), doc = host.doc?.();
    const canPlace = !!session && !session.readOnly && session.canEdit?.(doc?.id) !== false && doc?.kind === "schematic";
    if (!canPlace) place.dataset.tooltip = "Open an editable schematic in a folder project to place this snip.";
    else place.dataset.tooltip = "Place this snip on the active schematic";

    ui.viewport.append(card);
    ui.pages.addEventListener("scroll", onScroll, {passive: true});
    ro.observe(ui.viewport);
    ro.observe(card);
    position();

    try {
      const r = await o.pagesReader.snip({page, region, side: 640});
      if (closed || open_ !== o) return;
      const blob = new Blob([r.png], {type: "image/png"}), bitmap = await createImageBitmap(blob);
      if (closed || open_ !== o) { bitmap.close(); return; }
      const k = Math.min(art.width / bitmap.width, art.height / bitmap.height), w = bitmap.width * k, h = bitmap.height * k;
      art.getContext("2d").drawImage(bitmap, (art.width - w) / 2, (art.height - h) / 2, w, h);
      bitmap.close();
      art.classList.remove("ui-skeleton");
      const mm = r.physical ? r.physical.map((v, i) => Math.round(v * (region[i + 2] - region[i]) / 1e6 * 25.4 / 72)) : null;
      meta.replaceWith(K.statusLine("Page " + page + (mm ? " · " + mm[0] + " × " + mm[1] + " mm" : "") + " · keeps its page link"));
      copy.disabled = false;
      sendAgent.disabled = false;
      place.disabled = !canPlace;
      position();
      sendAgent.onclick = () => void sendSnipToAgent(o, page, region, art, done);

      copy.onclick = async () => {
        try { await navigator.clipboard.write([new ClipboardItem({"image/png": blob})]); G.WaffleToast?.show("Copied the snip. Paste it on a sheet to place it."); done({disarm: true}); }
        catch { G.WaffleToast?.show("Couldn't copy the image.", {kind: "warn"}); }
      };
      place.onclick = async () => {
        const current = G.WaffleProjectSession.capture(host, {document: true});
        try {
          const [imageUI, bytes] = await Promise.all([
            G.WaffleLazy.need("WaffleNotebookImageUI"),
            D().readBytes(o.ref, {load: D().loadFor(o.project.id)})
          ]);
          if (closed || open_ !== o || !enabled() || !current()) return;
          const file = new File([bytes], (o.ref.title || "Datasheet") + ".pdf", {type: "application/pdf"});
          done({disarm: true});
          await imageUI.insert({host, file, clipSelection: {page, region}});
        } catch (error) {
          if (error?.name !== "AbortError") G.WaffleToast?.show(error.message, {kind: "error"});
        }
      };
      extra = {
        async save() {
          if (closed || open_ !== o) return;
          try { await G.WaffleButterEditor.apply("butter.datasheets.snip", {id: o.ref.id, page, region}); done({disarm: true}); }
          catch (error) { G.WaffleToast?.show(error.message, {kind: "error"}); }
        },
        async copyText() {
          try {
            const res = await o.pagesReader.text({page, region});
            const text = joinFields(res?.fields || []);
            if (!text) { G.WaffleToast?.show("No text in this snip.", {kind: "info"}); done({disarm: true}); return; }
            await navigator.clipboard.writeText(text);
            G.WaffleToast?.show("Copied text from the snip.");
            done({disarm: true});
          } catch (error) { G.WaffleToast?.show(error.message, {kind: "warn"}); }
        },
        extractPins() { if (!closed) { done({disarm: true}); void pinTable(region, page); } }
      };
      (canPlace ? place : copy).focus();
    } catch (error) {
      if (!closed) { meta.replaceWith(K.statusLine(error.message, {tone: "danger"})); position(); }
    }
  }

  async function sendSnipToAgent(o, page, region, art, done) {
    const current = G.WaffleProjectSession.capture(host, {document: false});
    try {
      const mod = G.WaffleLazy.forAction("agent-toggle")?.[0];
      if (!mod) { host.info("Agent Workbench is not available."); return; }
      const thumbCanvas = document.createElement("canvas");
      thumbCanvas.width = 32; thumbCanvas.height = 32;
      thumbCanvas.getContext("2d").drawImage(art, 0, 0, 32, 32);
      const thumb = thumbCanvas.toDataURL("image/png");
      thumbCanvas.width = thumbCanvas.height = 1;
      const [askUI, textRes] = await Promise.all([
        G.WaffleLazy.need(mod),
        o.pagesReader.text({page, region}).catch(() => { /* silent: optional-cache */ return null; })
      ]);
      if (!current() || !askUI?.open) return;
      const excerpt = joinFields(textRes?.fields || []).replace(/\s+/g, " ").slice(0, 280);
      const slug = String(o.ref.title || o.ref.id).replace(/\s+/g, "_").slice(0, 48);
      done({disarm: true});
      await askUI.open({
        attachment: {
          kind: "datasheet", token: "@datasheet:" + slug + ":p" + page,
          label: (o.ref.title || "Datasheet") + " p." + page,
          thumb, datasheetId: o.ref.id, page, region,
          summary: excerpt
            ? "Datasheet " + (o.ref.title || o.ref.id) + " p." + page + ": " + excerpt
            : "Datasheet snip from " + (o.ref.title || o.ref.id) + " page " + page
        }
      });
    } catch (error) {
      host.info(error.message);
    }
  }

  function joinFields(fields) {
    let out = "";
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i];
      out += f.text;
      if (i < fields.length - 1) out += f.endLine ? "\n" : " ";
    }
    return out.trim();
  }

  // ------------------------------------------------------------------ menu & part actions
  function selectedPart() {
    const sel = host?.selection?.() || [], d = host?.doc?.();
    if (sel.length !== 1 || !d?.items) return null;
    const item = d.items.find(i => i.id === sel[0]);
    return item?.kind === "part" ? item : null;
  }
  function menuEntries() {
    const o = open_, part = selectedPart();
    return [
      {label: "Open PDF…", run: () => choose()},
      {label: "Show all datasheets", run: () => { release(); panel.querySelector("h2").textContent = "Datasheet"; paint(); }},
      "-",
      {label: "Copy link to page " + (o?.page || ""), enabled: !!o, run: () => copyPageLink()},
      {label: "Copy page text", enabled: !!o, run: () => copyPageText()},
      {label: "Extract pin table from this page…", enabled: !!o, run: () => pinTable()},
      "-",
      {label: "Open selected part's datasheet", enabled: !!part, run: () => openForSelection()},
      {label: part ? "Assign to " + (part.ref || "selected part") : "Assign to selected part", enabled: !!o && !!part?.def, run: () => assignToSelection(o, part)},
      {label: "Embed in project…", enabled: !!o && !o.ref.asset && !!host.folderProject?.(), run: () => embed()}
    ];
  }
  async function copyPageLink() {
    const o = open_; if (!o) return;
    try {
      const r = (await G.WaffleButter.run("butter.datasheets.page-link", {id: o.ref.id, page: o.page}, {mode: "read"})).result;
      await navigator.clipboard.writeText(r.url); G.WaffleToast?.show("Copied the link to page " + o.page + ".");
    } catch (error) { G.WaffleToast?.show(error.message, {kind: "warn"}); }
  }
  async function copyPageText() {
    const o = open_; if (!o) return;
    try {
      const res = await o.pagesReader.text({page: o.page, region: FULL});
      const text = joinFields(res?.fields || []);
      if (!text) { G.WaffleToast?.show("No text on page " + o.page + ".", {kind: "info"}); return; }
      await navigator.clipboard.writeText(text);
      G.WaffleToast?.show("Copied text from page " + o.page + ".");
    } catch (error) { G.WaffleToast?.show(error.message, {kind: "warn"}); }
  }
  async function pinTable(region = FULL, page = open_?.page) {
    const o = open_; if (!o || !page) return;
    const current = G.WaffleProjectSession.capture(host, {document: true});
    status("Reading the pin table on page " + page + "…", true);
    try {
      const r = (await G.WaffleButter.run("butter.datasheets.pin-table", {id: o.ref.id, page, region}, {mode: "read"})).result;
      if (open_ !== o || !enabled()) return;
      status(statusText());
      if (!current()) return;
      if (!r.rows?.length) { setNotice({tone: "info", title: "No table found.", text: "Page " + page + " has no table Waffle can read. Try the page with the pin list, or copy the rows by hand."}); return; }
      if (r.partial) setNotice({tone: "warning", title: "Partial table.", text: "Only the first rows fit. Check the wizard's preview before you build the symbol."});
      host.act?.("symbol-wizard");
      const field = await waitFor(() => document.querySelector("dialog[open] .sw-paste"));
      if (open_ !== o || !enabled() || !current()) return;
      if (field && !field.value) { field.value = r.wizardInput.table; field.dispatchEvent(new Event("input", {bubbles: true})); }
    } catch (error) {
      if (open_ !== o || !enabled()) return;
      status(statusText());
      if (current()) setNotice({tone: "danger", title: "Not extracted.", text: error.message});
    }
  }
  async function assignToSelection(o, part) {
    if (!o || open_ !== o || !part?.def || selectedPart() !== part) return;
    try {
      await G.WaffleButterEditor.apply("butter.datasheets.assign-part", {id: o.ref.id, definitionId: part.def});
      G.WaffleToast?.show("Assigned “" + (o.ref.title || "datasheet") + "” to " + (part.ref || "part") + ".", {kind: "ok"});
    } catch (error) { G.WaffleToast?.show(error.message, {kind: "error"}); }
  }
  function waitFor(fn, ms = 3000) {
    return new Promise(resolve => { const t0 = performance.now(); const tick = () => { const v = fn(); if (v || performance.now() - t0 > ms) resolve(v); else requestAnimationFrame(tick); }; tick(); });
  }
  async function embed() {
    const o = open_; if (!o) return;
    try {
      const ref = await D().chooseEmbedded({expected: o.ref, confirm: () => new Promise(resolve => G.WaffleShell.dialog({title: "Embed datasheet",
        body: [K.el("p", null, "Copy this PDF into the project so everyone who opens it can read it offline. Embed only datasheets whose licence allows redistribution.")],
        actions: [{label: "Cancel", role: "dismiss", focus: true, run: () => resolve(false)}, {label: "Choose PDF…", role: "primary", run: () => resolve(true)}], onClose: () => resolve(false)}))});
      if (ref && open_ === o) { G.WaffleToast?.show("Embedded “" + (ref.title || "datasheet") + "” in the project.", {kind: "ok"}); o.ref = ref; status(statusText()); }
    } catch (error) {
      if (open_ !== o) return;
      const text = {source_changed: "The chosen PDF differs from this datasheet. Choose the exact original.", unsupported_surface: "Open the project as an editable folder to embed files."}[error.code] || error.message;
      setNotice({tone: "danger", title: "Not embedded.", text});
    }
  }

  // ------------------------------------------------------------------ external entry points
  /** Follow a waffle://…#datasheet:page=N link or a part's Datasheet link. */
  async function openLink({id, page = 1}) { return show(id, page); }
  async function openForSelection() {
    const current = await ensure();
    if (!current || !current()) return false;
    const p = host.project(), item = selectedPart(), def = item?.def;
    const link = item && Object.values(p.links || {}).find(l => (l.source?.objectId === def || l.source?.objectId === item.id) &&
      (l.label === "Datasheet" || l.target?.kind === "datasheet"));
    if (!link) { paint(); setNotice({tone: "info", title: "No datasheet.", text: "This part has no datasheet link. Open a PDF, then assign it to the part."}); return false; }
    const page = Number(/page=(\d+)/.exec(link.target.fragment || "")?.[1] || 1);
    return show(link.target.objectId, page);
  }
  function clearClipFlash() {
    clearTimeout(clipFlashTimer); clipFlashTimer = 0;
    clipFlashEl?.remove(); clipFlashEl = null;
  }
  /** Open a sheet image's source clip in the Datasheet Reader at `page` and briefly highlight `region`. */
  async function openSourceClip({source, name, page = 1, region, bytes} = {}) {
    const current = await ensure();
    if (!current || !current()) return false;
    let ref = source?.sha256 ? refs().find(r => r.sha256 === source.sha256 && r.byteLength === source.byteLength) : null;
    const copyBytes = b => b instanceof ArrayBuffer ? new Uint8Array(b.slice(0)) : Uint8Array.from(b);
    try {
      if (ref) {
        if (!ref.asset && bytes?.length) {
          try { await D().openBytes({bytes: copyBytes(bytes), name: name || ref.title}); } catch { /* ignore cache errors */ }
        }
      } else if (bytes?.length) {
        ref = await D().referenceBytes({bytes: copyBytes(bytes), name: name || "Datasheet", current});
      } else {
        paint();
        setNotice({tone: "warning", title: "Source unavailable.", text: "The source PDF for this image could not be found."});
        return false;
      }
      if (!current() || !await show(ref.id, page)) return false;
      if (Array.isArray(region) && region.length === 4 && region.every(Number.isFinite) && region[2] > region[0] && region[3] > region[1]) {
        clearClipFlash();
        const node = pageNode(page);
        if (node) {
          const flash = clipFlashEl = K.el("div", "docs-clip-flash");
          flash.dataset.page = String(page);
          flash.style.left = (region[0] / 10000) + "%";
          flash.style.top = (region[1] / 10000) + "%";
          flash.style.width = Math.max(0.2, (region[2] - region[0]) / 10000) + "%";
          flash.style.height = Math.max(0.2, (region[3] - region[1]) / 10000) + "%";
          node.append(flash);
          flash.scrollIntoView({block: "center", inline: "center", behavior: "instant"});
          clipFlashTimer = setTimeout(clearClipFlash, 2500);
        }
      }
      return true;
    } catch (error) {
      if (!current()) return false;
      paint();
      setNotice({tone: "danger", title: "Can't open source.", text: error.message});
      return false;
    }
  }

  G.WafflePrefs?.on?.("butter.datasheets", ({value}) => { if (value !== true) close(); });
  if (G.document) G.document.addEventListener("pointerdown", e => { if (panel && ui.pages?.contains(e.target)) snipStart(e); }, true);
  return Object.freeze({toggle, close, show, choose, openLink, openForSelection, openSourceClip, isOpen: () => !!panel && !panel.hidden,
    current: () => open_ && {id: open_.ref.id, page: open_.page, pages: open_.pages}});
})();
