"use strict";
// Validate project (compile) with its result in the Messages panel, and the Project options dialog (error reporting,
// connection matrix, net scope, calculations). The check and its settings live in erc.js (WaffleERC); this module is
// the UI: app/lazy.js loads it on demand after WaffleERC.
//   WaffleERCUI.compile(ctx) -> the result, or a promise while a module loads; WaffleERCUI.options(ctx) -> the dialog
globalThis.WaffleERCUI = (() => {
  const A = Waffle;
  const {CHECKS, LEVELS, MATRIX_TYPES, MATRIX, MATRIX_COUNT, ENTRY_IN, PORT_IN, pairKey, SCOPES, defaults, settings, stored, save, run,
    hasCalculations, prepareCalculations} = globalThis.WaffleERC;

  // ---- UI -------------------------------------------------------------------
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function button(text, fn, cls) {const b = el("button", text, cls); b.type = "button"; b.onclick = fn; return b;}
  // Compile the project and show the result in the Messages panel.
  function compile(ctx, calculationSnapshot) {
    if (ctx.isCurrent?.() === false) return;
    const project = ctx.currentProject?.() || ctx.project;
    const host = globalThis.WaffleNavHost, live = host?.project?.() === project ? host : null;
    ctx = {focusMoved: live?.watchFocus?.(), ...ctx};
    // The settings live in the rule book (project-rules.js, with the rules engine): load it first.
    const L = globalThis.WaffleLazy;
    if (!globalThis.WaffleProjectRules && L?.modules?.().includes("WaffleRules")) return L.need("WaffleRules").then(() => compile(ctx,calculationSnapshot), e => ctx.info?.(e.message));
    if (!globalThis.WaffleDesignQuery && L?.needsRuleQuery?.(project.rules,"schematic"))
      return L.need("WaffleDesignQuery").then(()=>compile(ctx,calculationSnapshot),e=>ctx.info?.(e.message));
    if (calculationSnapshot === undefined && hasCalculations(project)) {
      const revision = live?.revision?.();
      return prepareCalculations(project, {host:live, revision}).then(snapshot => {
        if (!snapshot) throw Error("The calculation engine is unavailable.");
        if ((ctx.currentProject?.() || ctx.project) !== project || live && live.revision() !== revision) return null;
        return compile(ctx, snapshot);
      }).catch(e => { if (e.name !== "AbortError") ctx.info?.(e.message); });
    }
    live?.putMoveBack?.();
    let result;
    try {result = run(project, {cache:new WeakMap(), calculationSnapshot});}
    catch (error) {ctx.info?.("Compile failed: " + error.message); throw error;}
    ctx.info?.(result.summary);
    // Live checking (erc-live.js): what Compile reports keeps its configured severity in Problems.
    globalThis.WaffleERCLive?.compiled(project, result);
    // A clean compile is confirmed with a toast, not only the status bar (PARITY §3.2 #17).
    const bad = result.counts.Fatal + result.counts.Error, warn = result.counts.Warning;
    globalThis.WaffleToast?.show(bad ? "Compile: " + bad + " error" + (bad === 1 ? "" : "s") + ", " + warn + " warning" + (warn === 1 ? "" : "s") : "Compile succeeded · 0 errors, " + warn + " warning" + (warn === 1 ? "" : "s"), {kind:bad ? "warn" : warn ? "info" : "ok"});
    // Messages can outlive the compiling document, and batch checks have no
    // edit capability. Start each click as a new command in the owning session.
    if (globalThis.WaffleMessages) {
      const owner = live?.act && WaffleProjectSession.hold(live);
      const command = (id, run) => () => {
        if (owner) {
          if (owner()?.id === live.activeProjectId()) return live.act(id);
        } else if ((ctx.currentProject?.() || ctx.project) === project) return run(ctx);
      };
      WaffleMessages.show(ctx, {title:"Compile " + (project.name || "project"), group:"Compiler", messages:result.messages,
        rerun:command("compile", compile), options:command("erc", options)});
    }
    return result;
  }
  const levelTone = v => v === "No Report" ? "none" : v.toLowerCase();
  const SEVERITY_SEGMENTS = [
    ["No Report", "Off", "off", false],
    ["Warning", "Warn", "warning", false],
    ["Error", "Error", "danger", false],
    ["Fatal", "Fatal", "danger", true]
  ];
  function severitySegmented(value, label, onchange) {
    const group = el("div", null, "ui-segmented");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", label);
    const buttons = SEVERITY_SEGMENTS.map(([levelVal, text, toneName, strong]) => {
      const b = el("button", text, "ui-segment");
      b.type = "button";
      b.value = levelVal;
      b.dataset.size = "sm";
      b.dataset.tone = toneName;
      if (strong) b.dataset.strong = "";
      b.setAttribute("aria-pressed", String(levelVal === value));
      b.title = levelVal;
      b.addEventListener("click", () => {
        if (b.getAttribute("aria-pressed") === "true") return;
        for (const other of buttons) other.setAttribute("aria-pressed", String(other === b));
        onchange(levelVal);
      });
      return b;
    });
    group.append(...buttons);
    group._setValue = next => {
      for (const b of buttons) b.setAttribute("aria-pressed", String(b.value === next));
    };
    return group;
  }
  /** @param {string} text @param {(ev?: Event) => void} fn @param {string} [cls]
   *  @param {{variant?: string, size?: string, title?: string, ariaLabel?: string, disabled?: boolean}} [options] */
  function uiButton(text, fn, cls, {variant, size, title, ariaLabel, disabled} = {}) {
    if (globalThis.WaffleUI?.nativeButton)
      return WaffleUI.nativeButton(text, fn, cls, title, {variant, size, ariaLabel, disabled});
    const b = button(text, fn, ("ui-button " + (cls || "")).trim());
    if (variant) b.dataset.variant = variant;
    if (size) b.dataset.size = size;
    if (title) b.title = title;
    if (ariaLabel) b.setAttribute("aria-label", ariaLabel);
    if (disabled) b.disabled = true;
    return b;
  }
  const navIcon = name => globalThis.WaffleNavCommon?.icon ? WaffleNavCommon.icon(name) : el("span");
  // Project Options → Error Reporting, Connection Matrix, Net Scope Options and Calculations.
  function options(ctx) {
    if (ctx.isCurrent?.() === false) return;
    const projectNow = () => ctx.currentProject?.() || ctx.project, project = projectNow(), L = globalThis.WaffleLazy;
    if (!globalThis.WaffleProjectRules && L?.modules?.().includes("WaffleRules")) return L.need("WaffleRules").then(() => options(ctx), e => ctx.info?.(e.message));
    if (!globalThis.WaffleUIKit && L) return L.need("WaffleUIKit").then(() => options(ctx), e => ctx.info?.(e.message));
    const K = globalThis.WaffleUIKit, base = defaults(), work = settings(project), P = globalThis.WaffleProjectRules;
    const authored = project.rules?.list?.filter(r => r.type === P?.CALCULATION) || [];
    const calcRules = A.clone(authored), baseDefaults = {...project.rules?.calculationTolerances}, calcDefaults = {...baseDefaults};
    const unchanged = WaffleProjectSession.holdValue(() => [settings(projectNow()), projectNow().rules?.calculationTolerances, projectNow().rules?.list?.filter(r => r.type === P?.CALCULATION)]);
    let d = null;

    const NAV_GROUPS = [
      {label: "Electrical checks", items: [
        {id: "Error reporting", title: "Error reporting", icon: "schematic"},
        {id: "Connection matrix", title: "Connection matrix", icon: "grid"}
      ]},
      {label: "Project", items: [
        {id: "Options", title: "Options", icon: "branch"},
        {id: "Calculations", title: "Calculations", icon: "measure"}
      ]}
    ];
    const ALL_PAGES = NAV_GROUPS.flatMap(g => g.items);
    const SCOPE_LABELS = {global: "Global", automatic: "Automatic", flat: "Flat", hierarchical: "Hierarchical", "strict-hierarchical": "Strict Hierarchical"};
    const SCOPE_NOTES = [
      ["Global", "Net labels, ports and power ports connect across all schematic sheets."],
      ["Automatic", "Uses hierarchical scope when sheet symbols have entries, flat scope when the project has ports, and global scope otherwise."],
      ["Flat", "Net labels stay local to their sheet; ports, off-sheet connectors and power ports connect across sheets. Duplicate nets are reported."],
      ["Hierarchical", "Ports connect to the matching sheet entries on their parent sheet symbol; power ports connect globally. Duplicate nets are reported."],
      ["Strict Hierarchical", "Ports connect only to their parent sheet entries, and power ports stay local to their sheet unless passed through ports and sheet entries."]
    ];

    // The library's manager: the pages and the search on the side, the selected page (or the search results) beside it.
    const bodyWrap = el("div", null, "ui-split-manager erc-body");
    const sidebar = el("aside", null, "ui-manager-side erc-nav");

    const searchInput = el("input", null, "ui-field");
    searchInput.type = "search";
    searchInput.placeholder = "Search project options";
    searchInput.setAttribute("aria-label", "Search project options");
    const searchBox = globalThis.WaffleUI?.searchField
      ? WaffleUI.searchField(searchInput)
      : (() => { const w = el("div", null, "ui-search"); w.append(navIcon("search"), searchInput); return w; })();
    let searchCount = searchBox.querySelector(".ui-search-count");
    if (!searchCount) { searchCount = el("span", null, "ui-search-count"); searchBox.append(searchCount); }
    const setSearchCount = text => {
      if (searchBox.setCount) { searchBox.setCount(text); return; }
      searchCount.textContent = text == null ? "" : String(text);
      searchBox.style.setProperty("--ui-search-count-w", searchCount.textContent.length + "ch");
    };
    K.adoptSearch(searchInput, {label: "Search project options"});

    const pickerWrap = el("div", null, "erc-page-picker");
    const picker = el("select", null, "ui-field erc-page-select");
    picker.setAttribute("aria-label", "Project options section");
    for (const item of ALL_PAGES) picker.add(new Option(item.title, item.id));
    picker.onchange = () => show(picker.value);
    pickerWrap.append(picker);

    const navScroll = el("div", null, "ui-manager-side-list erc-page-groups");
    navScroll.setAttribute("role", "tablist");
    navScroll.setAttribute("aria-orientation", "vertical");
    navScroll.setAttribute("aria-label", "Project options sections");
    const navButtons = new Map();
    const tabIds = new Map();
    let tabIndex = 0;
    for (const grp of NAV_GROUPS) {
      const grpLabel = el("div", grp.label, "erc-nav-label");
      grpLabel.setAttribute("role", "presentation");
      navScroll.append(grpLabel);
      const ul = el("ul");
      ul.setAttribute("role", "presentation");
      for (const item of grp.items) {
        const li = el("li");
        li.setAttribute("role", "presentation");
        const tabId = "erc-tab-" + ++tabIndex;
        tabIds.set(item.id, tabId);
        // A page is a library row (the pale selection of every list) that stays a tab of the page beside it.
        const btn = K.row({title: item.title, icon: item.icon, run: () => show(item.id)});
        btn.classList.add("erc-nav-item");
        btn.id = tabId;
        btn.setAttribute("role", "tab");
        btn.setAttribute("aria-controls", "erc-panel");
        li.append(btn);
        ul.append(li);
        navButtons.set(item.id, btn);
      }
      navScroll.append(ul);
    }
    navScroll.addEventListener("keydown", event => {
      const ids = ALL_PAGES.map(p => p.id), cur = ids.indexOf(page);
      if (cur < 0) return;
      let next = cur;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (cur + 1) % ids.length;
      else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (cur - 1 + ids.length) % ids.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = ids.length - 1;
      else return;
      event.preventDefault();
      show(ids[next]);
      navButtons.get(ids[next])?.focus();
    });
    sidebar.append(searchBox, pickerWrap, navScroll);

    const pane = el("div", null, "ui-manager-main ui-manager-detail erc-page");
    pane.id = "erc-panel";
    pane.setAttribute("role", "tabpanel");
    const pageBody = el("div", null, "erc-page-body");
    pane.append(pageBody);
    bodyWrap.append(sidebar, pane);


    const countCheckOverrides = () => CHECKS.filter(c => !c.authored && work.checks[c.id] !== base.checks[c.id]).length;
    const countMatrixOverrides = () => {
      let n = 0;
      for (let a = 0; a < MATRIX_COUNT; a++) for (let b = a; b < MATRIX_COUNT; b++) {
        const k = pairKey(a, b);
        if ((work.matrix[k] || "No Report") !== (base.matrix[k] || "No Report")) n++;
      }
      return n;
    };
    const countTotalOverrides = () => countCheckOverrides() + countMatrixOverrides() + (work.scope !== base.scope ? 1 : 0);

    let page = "Error reporting", query = "", lastMatchCount = null, resetChecksBtn = null;
    // Restore defaults resets the working copy without asking: off while nothing is overridden.
    const resetAction = {label: "Restore defaults", role: "utility", run: () => { Object.assign(work, defaults()); render(); return false; }};

    function updateSummary() {
      if (resetAction.button) resetAction.button.disabled = countTotalOverrides() === 0;
      if (resetChecksBtn) resetChecksBtn.hidden = resetChecksBtn.parentElement.hidden = countCheckOverrides() === 0;
    }

    /** @param {{id?: string, label: string, help?: string, control: Node, modified?: boolean, onReset?: () => void}} row */
    function settingRow({id, label, help, control, modified, onReset}) {
      const row = el("div", null, "ui-settings-row");
      if (modified) row.dataset.modified = "";
      const caption = el(id ? "label" : "span", label, "ui-settings-label");
      if (id) caption.setAttribute("for", id);
      row.append(caption);
      if (help) row.append(el("span", help, "ui-settings-help"));
      const slot = el("div", null, "ui-settings-control");
      slot.append(control);
      row.append(slot);
      if (onReset) {
        const rst = uiButton("Reset", onReset, "ui-settings-reset", {variant: "quiet", size: "sm", ariaLabel: "Reset " + label});
        if (!modified) rst.hidden = true;
        row.append(rst);
        row._setModified = isMod => {
          if (isMod) row.dataset.modified = ""; else delete row.dataset.modified;
          rst.hidden = !isMod;
        };
      }
      return row;
    }

    // The page has no title of its own (its row in the side list names it): a page-wide action ends a toolbar above it,
    // shown while the action is.
    const pageHead = action => { const bar = K.toolbar(["->", action], {label: "Page actions"}); bar.hidden = action.hidden; return bar; };

    function buildCheckGroups(filterText) {
      const q = (filterText || "").trim().toLowerCase();
      const grouped = new Map();
      let matched = 0;
      for (const c of CHECKS.filter(item => !item.authored)) {
        if (q) {
          const hay = (c.name + " " + c.help + " " + c.group + " " + work.checks[c.id]).toLowerCase();
          if (!hay.includes(q)) continue;
        }
        matched++;
        if (!grouped.has(c.group)) grouped.set(c.group, []);
        grouped.get(c.group).push(c);
      }
      const nodes = [];
      for (const [groupName, checks] of grouped) {
        const sec = K.section(groupName, {quiet: true});
        for (const c of checks) {
          let row;
          const control = severitySegmented(work.checks[c.id], c.name, v => {
            work.checks[c.id] = v;
            row._setModified(v !== base.checks[c.id]);
            updateSummary();
          });
          row = settingRow({
            label: c.name, help: c.help, control,
            modified: work.checks[c.id] !== base.checks[c.id],
            onReset: () => {
              work.checks[c.id] = base.checks[c.id];
              control._setValue(base.checks[c.id]);
              row._setModified(false);
              updateSummary();
            }
          });
          sec.append(row);
        }
        nodes.push(sec);
      }
      return {nodes, matched};
    }

    function reporting() {
      resetChecksBtn = uiButton("Reset checks", () => {
        Object.assign(work.checks, defaults().checks);
        render();
      }, "erc-page-reset", {variant: "quiet", size: "sm"});
      resetChecksBtn.hidden = countCheckOverrides() === 0;
      pageBody.append(pageHead(resetChecksBtn));
      pageBody.append(...buildCheckGroups("").nodes);
    }

    function matrix() {
      const resetMatrix = uiButton("Reset matrix", () => {
        work.matrix = {...MATRIX};
        render();
      }, "erc-page-reset", {variant: "quiet", size: "sm"});
      const syncResetMatrix = () => { resetMatrix.hidden = countMatrixOverrides() === 0; if (resetMatrix.parentElement) resetMatrix.parentElement.hidden = resetMatrix.hidden; };
      syncResetMatrix();
      pageBody.append(pageHead(resetMatrix));
      const sec = el("div");
      sec.append(el("p", "Select a cell to cycle the report mode when pins, sheet entries or ports of these electrical types share a net. Pins without an electrical type are not checked.", "ui-settings-note"));
      const wrap = el("div", null, "erc-matrix-wrap");
      const grid = el("table", null, "erc-matrix"), trHead = el("tr");
      trHead.append(el("th"));
      MATRIX_TYPES.forEach((t, idx) => {
        const th = el("th"); th.append(el("span", t)); th.scope = "col";
        if (idx === ENTRY_IN || idx === PORT_IN) th.dataset.groupStart = "";
        trHead.append(th);
      });
      grid.append(el("thead")); grid.tHead.append(trHead);
      const tbody = el("tbody"); grid.append(tbody);
      for (let a = 0; a < MATRIX_COUNT; a++) {
        const r = el("tr"), th = el("th", MATRIX_TYPES[a]); th.scope = "row"; r.append(th);
        if (a === ENTRY_IN || a === PORT_IN) r.dataset.groupStart = "";
        for (let b = 0; b < MATRIX_COUNT; b++) {
          const td = el("td");
          if (b === ENTRY_IN || b === PORT_IN) td.dataset.groupStart = "";
          if (b > a) { td.className = "erc-cell-mirror"; r.append(td); continue; }
          const k = pairKey(a, b), value = () => work.matrix[k] || "No Report";
          const cell = button("", () => {
            work.matrix[k] = LEVELS[(LEVELS.indexOf(value()) + 1) % LEVELS.length];
            paint();
            syncResetMatrix();
            updateSummary();
          }, "ui-severity-cell");
          function paint() {
            const lvl = value(); cell.dataset.severity = levelTone(lvl); cell.textContent = lvl === "No Report" ? "" : lvl[0];
            cell.title = MATRIX_TYPES[a] + " / " + MATRIX_TYPES[b] + ": " + lvl;
            cell.setAttribute("aria-label", cell.title);
          }
          paint(); td.append(cell); r.append(td);
        }
        tbody.append(r);
      }
      wrap.append(grid);
      const legend = el("div", null, "erc-legend");
      for (const v of LEVELS) { const s = el("span", v), swatch = el("i", null, "ui-severity-swatch"); swatch.dataset.severity = levelTone(v); s.prepend(swatch); legend.append(s); }
      sec.append(wrap, legend);
      pageBody.append(sec);
    }

    function scopeRow() {
      let row;
      const select = el("select", null, "ui-field");
      select.id = "erc-net-scope";
      select.setAttribute("aria-label", "Net identifier scope");
      for (const [v, text] of Object.entries(SCOPES)) select.add(new Option(SCOPE_LABELS[v] || text, v));
      select.value = work.scope;
      select.onchange = () => {
        work.scope = select.value;
        row._setModified(work.scope !== base.scope);
        updateSummary();
      };
      row = settingRow({
        id: "erc-net-scope",
        label: "Net identifier scope",
        help: "Controls how net labels, ports and sheet entries connect across schematic sheets.",
        control: select,
        modified: work.scope !== base.scope,
        onReset: () => {
          work.scope = base.scope;
          select.value = base.scope;
          row._setModified(false);
          updateSummary();
        }
      });
      return row;
    }

    function general() {
      const conn = K.section("Schematic connectivity", {quiet: true}, scopeRow());
      const guide = K.section("Scope reference", {quiet: true});
      for (const [name, desc] of SCOPE_NOTES) {
        const r = el("div", null, "ui-settings-row");
        r.dataset.note = "";
        r.append(el("span", name, "ui-settings-label"), el("span", desc, "ui-settings-help"));
        guide.append(r);
      }
      pageBody.append(conn, guide);
    }

    function calculations() {
      const wrap = el("div", null, "erc-calc-host");
      pageBody.append(wrap);
      const module = globalThis.WaffleCalculationChecks || L?.need("WaffleCalculationChecks");
      Promise.resolve(module).then(C => {
        if (!C || !d?.isConnected || page !== "Calculations" || query) return;
        wrap.replaceChildren();
        C.render(wrap, {project, rules: calcRules, defaults: calcDefaults, layout: "settings", kit: K,
          onChange: updateSummary,
          onEdit: target => C.focus(globalThis.WaffleNavHost, target).catch(e => ctx.info?.(e.message))});
      }).catch(e => ctx.info?.(e.message));
    }

    function renderSearch(q) {
      const low = q.toLowerCase();
      let total = 0;
      const {nodes, matched} = buildCheckGroups(q);
      total += matched;
      pageBody.append(...nodes);
      if (("net identifier scope " + Object.values(SCOPES).join(" ") + " flat hierarchical global automatic power ports").toLowerCase().includes(low)) {
        pageBody.append(K.section("Options", {quiet: true}, scopeRow()));
        total++;
      }
      const addPageCard = (haystack, title, label, help) => {
        if (!haystack.toLowerCase().includes(low)) return;
        const openBtn = uiButton("Open " + title.toLowerCase(), () => { searchInput.value = ""; query = ""; setSearchCount(null); show(title); }, null, {variant: "secondary", size: "sm"});
        pageBody.append(K.section(title, {quiet: true}, settingRow({label, help, control: openBtn})));
        total++;
      };
      addPageCard("connection matrix pin port sheet entry electrical type " + MATRIX_TYPES.join(" "), "Connection matrix",
        "Pin, port and sheet entry connection matrix", "Set report modes for pairs of pin, port and sheet entry electrical types sharing a net.");
      addPageCard("calculations default part tolerances resistors capacitors inductors assertions", "Calculations",
        "Calculation tolerances and assertions", "Configure default resistor, capacitor and inductor tolerances and schematic assertions.");
      lastMatchCount = String(total);
      setSearchCount(lastMatchCount);
      if (!total) pageBody.append(K.empty({text: "No project options match \u201C" + q + "\u201D."}));
    }

    const pages = {"Error reporting": reporting, "Connection matrix": matrix, "Options": general, "Calculations": calculations};

    function render() {
      resetChecksBtn = null;
      pageBody.replaceChildren();
      for (const [id, btn] of navButtons) {
        const current = id === page;
        const active = !query && current;
        btn.setAttribute("aria-selected", String(active));
        btn.tabIndex = current ? 0 : -1;
      }
      if (query) {
        pane.removeAttribute("aria-labelledby");
        pane.setAttribute("aria-label", "Search results");
      } else {
        pane.removeAttribute("aria-label");
        const activeTabId = tabIds.get(page);
        if (activeTabId) pane.setAttribute("aria-labelledby", activeTabId);
      }
      picker.value = page;
      pageBody.toggleAttribute("data-wide", !query && page === "Connection matrix");
      if (query) renderSearch(query);
      else pages[page]();
      updateSummary();
    }

    function show(name) {
      page = name;
      if (query) { query = ""; searchInput.value = ""; setSearchCount(null); }
      pane.scrollTop = 0;
      render();
    }

    searchInput.addEventListener("keydown", event => {
      if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); }
    });
    searchInput.addEventListener("input", () => {
      query = searchInput.value.trim();
      if (!query) { lastMatchCount = null; setSearchCount(null); }
      pane.scrollTop = 0;
      render();
    });

    function apply(then) {
      if (ctx.isCurrent?.() === false) return;
      if (!unchanged()) { ctx.info?.("The project options changed. Reopen Project options."); return; }
      const project = projectNow();
      const before = JSON.stringify(stored(settings(project))), after = JSON.stringify(stored(work));
      const calcChanged = JSON.stringify([calcRules, calcDefaults]) !== JSON.stringify([authored, baseDefaults]);
      const run = () => {
        if (before !== after) save(project, work);
        if (calcChanged) P.edit(project, b => P.setCalculationOptions(b, calcRules, authored, calcDefaults, baseDefaults));
      };
      // The options are rules of the project book.
      if (before !== after || calcChanged) {
        if (ctx.edit) {
          if (ctx.edit(run, undefined, [{fields: ["rules"]}]) === false) return;
        } else run();
      }
      d.close();
      if (then) compile(ctx);
    }
    // Save writes the options; Save and compile writes them and compiles; Cancel drops them.
    d = globalThis.WaffleShell.dialog({title: "Project options · " + (project.name || "Project"), className: "erc-options", size: "large", height: 620,
      body: [bodyWrap], actions: [resetAction, {label: "Save and compile", run: () => { apply(true); return false; }}, {label: "Cancel", role: "dismiss"},
        {label: "Save", role: "primary", run: () => { apply(false); return false; }}]});
    render();
    return d;
  }

  return Object.freeze({compile, options, open: compile});
})();
