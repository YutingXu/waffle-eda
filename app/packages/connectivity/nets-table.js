"use strict";
// The table is created the first time the Nets panel opens. Its menu, shortcuts and board colours are available at startup.
globalThis.WaffleNetsTable = (() => {
  const C = globalThis.WaffleNavCommon, N = globalThis.WaffleNetsPanel;
  const A = () => globalThis.Waffle, CP = globalThis.WaffleCounterparts;
  const {PALETTE, summary, filterRows, classColours, owner, colors, setOverride} = N;
  let host, panel = null, ui = null, rows = [], view = [], active = -1, dirty = true, timer = 0;
  const state = {query:"", cls:"", sort:"name", dir:1};

  let projectLoad, boardRead, boardDoc, schematicRequest, schematicDoc, schematicTotal = 0, schematicClasses = [], action, revealTarget;
  function cancelRequest() {
    schematicRequest?.controller.abort();
    schematicRequest = null;
    action = null;
  }
  function schematicRows(d, project, retries = 0) {
    if (schematicRequest || host.drag?.()?.before) return;
    if (schematicDoc !== d) {
      schematicDoc = d;
      rows = [];
      schematicTotal = 0;
      schematicClasses = [];
    }
    const revision = host.revision(), instanceId = C.paletteInstance(host, d.id);
    const request = schematicRequest = {controller:new AbortController(), promise:null};
    const current = () => schematicRequest === request && !panel.hidden && host.doc() === d &&
      host.project() === project && host.revision() === revision && C.paletteInstance(host, d.id) === instanceId;
    const isDesignQuery = !!globalThis.WaffleQueryFilter?.looksLikeQuery?.(state.query);
    const workerFilter = isDesignQuery ? {...state, query: ""} : {...state};
    request.promise = globalThis.WaffleDesignWorker.run(host, "schematic-nets", {docId:d.id, instanceId, filter:workerFilter},
      {signal:request.controller.signal, isCurrent:current}).then(result => {
      if (!current()) return;
      schematicRequest = null;
      rows = result.rows;
      schematicTotal = result.total;
      schematicClasses = result.classes;
      if (state.cls && !schematicClasses.includes(state.cls)) state.cls = "";
      dirty = false;
      paint();
    }).catch(error => {
      // The worker also cancels when the journal commits a record without an editor revision (a camera or
      // browsing record). Nothing else announces that, so a request that is still wanted starts again.
      if (error?.name === "AbortError" && !request.controller.signal.aborted && !host.drag?.()?.before && current() && retries < 3) {
        schematicRequest = null;
        return schematicRows(d, project, retries + 1);
      }
      if (current() && error?.name !== "AbortError") host.info(error.message || String(error));
    }).finally(() => {if (schematicRequest === request) schematicRequest = null;});
    return request.promise;
  }
  function compute() {
    const d = host.doc(), defs = host.defs(), project = host.project();
    let lengths = null, classes = null;
    if (d.kind === "schematic") {
      const load = N.ensureSchematicProject(host);
      if (load) {
        if (projectLoad !== load) {
          projectLoad = load;
          const settled = error => {
            if (projectLoad !== load) return;
            projectLoad = null;
            if (host.project() !== project || panel.hidden) return;
            if (error) host.info(error.message);
            else schedule();
          };
          load.then(() => settled(), settled);
        }
        rows = [];
        schematicTotal = 0;
        schematicClasses = [];
        dirty = false;
        return;
      }
      return schematicRows(d, project);
    }
    if (d.kind === "pcb") {
      try {lengths = globalThis.WaffleLength?.lengths ? WaffleLength.lengths(d, defs, {revision:host.revision()}) : globalThis.WaffleRules?.netLengths?.(d, defs) || null;} catch {lengths = null;}
      try {classes = globalThis.WaffleRules?.netClasses?.(d, {project:host.project()}) || null;} catch {classes = null;}
    }
    schematicDoc = null;
    const connections = d.kind === "pcb" ? host.connections() : null;
    if (d.kind === "pcb" && !connections) {
      // The rows shown stay until the board's connections are read.
      if (boardDoc !== d) rows = [];
      boardDoc = d;
      readBoard();
      return;
    }
    boardDoc = d;
    rows = summary(d, defs, {connections, lengths, classes, instanceId:C.paletteInstance(host, d.id)});
    dirty = false;
  }
  function readBoard() {
    if (boardRead) return;
    const settled = error => {
      boardRead = null;
      if (error) host.info(error.message);
      else paint();
    };
    boardRead = host.readConnections().then(() => settled(), settled);
  }
  function refilter() {
    if (host.doc().kind === "schematic") {dirty = true; cancelRequest();}
    paint();
  }
  const COLS = [["name", "Net"], ["cls", "Class"], ["nodes", "Nodes"], ["length", "Length"], ["unrouted", "Unrouted"]];
  function build() {
    const nav = document.getElementById("properties");
    if (!nav) return false;
    panel = C.el("section", null, "panel panel-nets"); panel.setAttribute("aria-labelledby", "nets-heading"); panel.hidden = true;
    const head = C.el("header", null, "pane-heading"), h2 = C.el("h2", "Nets"); h2.id = "nets-heading";
    const close = C.button("×", () => toggle(false), "ui-close nets-close", "Close nets panel");
    head.append(h2, close);
    const tools = C.el("div", null, "nets-tools");
    tools.setAttribute("role", "toolbar"); tools.setAttribute("aria-label", "Nets");
    const search = C.el("input", null, "ui-field"); search.type = "search"; search.placeholder = "Filter nets"; search.setAttribute("aria-label", "Filter nets");
    search.oninput = () => {state.query = search.value; refilter();};
    // The library search field: static .ui-search markup that WaffleUIKit adopts (clear button, count, Escape).
    // The net count lives in the field (.ui-search-count), not in the heading.
    const countNode = C.el("span", null, "ui-search-count");
    const find = C.el("div", null, "ui-search nets-search"); find.dataset.size = "compact"; find.append(C.icon("search"), search, countNode); globalThis.WaffleUIKit?.adoptSearch(search);
    globalThis.WaffleLazy?.queryFilter?.(search, {domain: "nets", project: () => host.project(), doc: () => host.doc(), onReady: () => refilter(), onAccept: () => { state.query = search.value; refilter(); }});
    const clsPick = C.el("select", null, "ui-compact-field"); clsPick.setAttribute("aria-label", "Net class");
    clsPick.onchange = () => {state.cls = clsPick.value; refilter();};
    const byClass = C.button("Colour by class", colourByClass, "nets-small nets-board ui-button", "Give every net class its own colour (one undo step)");
    const clear = C.button("Clear colours", clearColours, "nets-small ui-button", "Remove all net colours");
    const toggleBtn = C.button("Override", () => setOverride(!N.override()), "nets-small nets-override ui-button");
    const route = C.button("Route",()=>routeSelected(view[active]),"nets-small nets-board ui-button");
    toggleBtn.setAttribute("aria-label", "Net colour override");
    C.shortcutTitle(route, "Route selected net or differential pair", "R");
    // Quiet toolbar buttons. Override is a toggle, pressed while net colours show; the library draws the
    // pressed face only on a secondary button.
    for (const b of [byClass, clear, toggleBtn, route]) { b.dataset.size = "sm"; b.dataset.variant = b === toggleBtn ? "secondary" : "quiet"; }
    tools.append(route,byClass,clear,find,clsPick,toggleBtn);
    const scroller = C.el("div", null, "nets-scroll pane-scroll");
    const table = C.el("table", null, "ui-table nets-table"), thead = C.el("thead"), hr = C.el("tr"), tbody = C.el("tbody");
    table.tabIndex = 0; table.setAttribute("role", "grid"); table.setAttribute("aria-label", "Nets");
    const help = C.el("p", "Use arrow keys to choose a net and Enter to highlight it. Shift+Enter zooms to it. Press C to set its colour or Delete to clear it. On a board, press R to route it.", "visually-hidden");
    help.id = "nets-grid-help"; table.setAttribute("aria-describedby", help.id);
    const swatch = C.el("th", null, "nets-sw");
    swatch.scope = "col"; swatch.append(C.el("span", "Colour", "visually-hidden")); hr.append(swatch);
    hr.setAttribute("aria-rowindex", "1");
    const sorters = {};
    for (const [key, label] of COLS) {
      const th = C.el("th", null, "nets-col-" + key), b = C.button(label, () => {state.dir = state.sort === key ? -state.dir : 1; state.sort = key; refilter();});
      th.scope = "col"; th.append(b); hr.append(th); sorters[key] = th;
    }
    thead.append(hr); table.append(thead, tbody); scroller.append(table);
    const picker = C.el("input"); picker.type = "color"; picker.className = "nets-picker"; picker.tabIndex = -1; picker.setAttribute("aria-hidden", "true");
    panel.append(head, tools, help, scroller, picker);
    nav.append(panel);
    const grid = WaffleWindowedTable(scroller, tbody, () => hr.querySelectorAll("th:not([hidden])").length, paintRow, {rowHeight:22});
    ui = {countNode, find, search, clsPick, scroller, table, tbody, grid, sorters, picker, toggleBtn, route, clear};
    globalThis.WaffleKeymap?.onChange(overrideShortcut);
    tbody.addEventListener("click", e => {
      const tr = e.target.closest("tr[data-r]"); if (!tr) return;
      const r = Number(tr.dataset.r);
      if (e.target.closest(".nets-swatch")) {choose(r); pickColour(view[r]); return;}
      choose(r); highlight(view[r]);
    });
    tbody.addEventListener("dblclick", e => {const tr = e.target.closest("tr[data-r]"); if (tr) {choose(Number(tr.dataset.r)); zoom(view[Number(tr.dataset.r)]);}});
    table.addEventListener("keydown", keys);
    picker.addEventListener("input", () => {previewing = {...picking, value:picker.value}; host.invalidate();});
    picker.addEventListener("change", () => setColour(picking.net, picker.value, picking.at));
    return true;
  }
  function keys(e) {
    if (e.target !== ui.table) return;
    const step = {ArrowDown:1, ArrowUp:-1, PageDown:12, PageUp:-12}[e.key];
    if (step || e.key === "Home" || e.key === "End") {
      e.preventDefault(); e.stopPropagation();
      if (!view.length) return;
      choose(e.key === "Home" ? 0 : e.key === "End" ? view.length - 1 : Math.max(0, Math.min(view.length - 1, (active < 0 ? -1 : active) + step)));
      return;
    }
    const r = view[active];
    if (e.key.toLowerCase()==="r" && r && host.doc().kind==="pcb" && !e.ctrlKey && !e.metaKey) {e.preventDefault();e.stopPropagation();routeSelected(r);return;}
    if (e.key === "Enter" && r) {e.preventDefault(); e.stopPropagation(); if (e.shiftKey) zoom(r); else highlight(r); return;}
    if ((e.key === "c" || e.key === "C") && r && !e.ctrlKey && !e.metaKey) {e.preventDefault(); e.stopPropagation(); pickColour(r); return;}
    if ((e.key === "Delete" || e.key === "Backspace") && r && colors(host.doc())[r.name]) {e.preventDefault(); e.stopPropagation(); setColour(r.name, ""); return;}
    if (e.key === "Escape") {e.preventDefault(); e.stopPropagation(); host.setHighlight(""); host.canvas()?.focus(); return;}
    if (!e.ctrlKey && !e.metaKey) e.stopPropagation();
  }
  function paintRow(tr, r, i) {
    const d = host.doc(), pcb = d.kind === "pcb";
    tr.setAttribute("aria-selected", String(i === active));
    tr.setAttribute("aria-rowindex", String(i + 2));
    tr.id = i === active ? "nets-active-row" : "";
    if (r.name === host.highlight()) tr.classList.add("is-lit");
    if (owner(d)) {
      const col = colors(d)[r.name], sw = C.el("td", null, "nets-sw"), b = C.el("span", null, "nets-swatch");
      if (col) b.style.setProperty("--swatch", col); else b.classList.add("is-empty");
      b.title = col ? "Net colour " + col + " (click to change, Delete clears)" : "Assign a net colour";
      sw.append(b); tr.append(sw);
    }
    const name = C.el("td", r.name, "nets-col-name"); name.title = r.name + (r.shorted ? " · shorted to another net" : "");
    if (r.shorted || r.conflict) name.classList.add("is-bad");
    tr.append(name, C.el("td", r.cls, "nets-col-cls"), C.el("td", String(r.nodes ?? ""), "num nets-col-nodes"));
    if (pcb) {
      const unit = host.units();
      tr.append(C.el("td", r.length == null ? "—" : A().units.format(r.length, unit, unit === "mil" ? 0 : 2), "num"),
        C.el("td", r.unrouted == null ? "—" : String(r.unrouted), "num" + (r.unrouted ? " is-warn" : "")));
    }
  }
  // The key that toggles the override is in the button's tooltip; the label stays a word.
  function overrideShortcut() {
    if (panel.hidden) return;
    const K = globalThis.WaffleKeymap;
    C.shortcutTitle(ui.toggleBtn, "Net colour override", K?.hintKey("net-colours", host.doc().kind));
  }
  function paint() {
    if (!panel || panel.hidden) return;
    overrideShortcut();
    if (dirty) compute();
    const d = host.doc(), schematic = d.kind === "schematic", prev = view[active]?.name;
    const queryFilterOpts = {...state, project: host.project(), doc: d, defs: host.defs?.(), revision: host.revision?.()};
    view = schematic && !globalThis.WaffleQueryFilter?.looksLikeQuery?.(state.query, "nets") ? rows : filterRows(rows, queryFilterOpts);
    active = prev ? view.findIndex(r => r.name === prev) : -1;
    const classes = schematic ? schematicClasses : [...new Set(rows.map(r => r.cls).filter(Boolean))].sort();
    const sig = classes.join("|");
    if (ui.clsPick.dataset.sig !== sig) {
      ui.clsPick.replaceChildren(new Option("All classes", ""), ...classes.map(c => new Option(c, c)));
      ui.clsPick.dataset.sig = sig; ui.clsPick.value = classes.includes(state.cls) ? state.cls : "";
      ui.clsPick.hidden = !classes.length;
    }
    const total = schematic ? schematicTotal : rows.length;
    const counted = view.length === total ? String(total) : view.length + " of " + total;
    if (ui.find.setCount) ui.find.setCount(counted); else ui.countNode.textContent = counted;
    for (const [key] of COLS) ui.sorters[key].setAttribute("aria-sort", state.sort === key ? (state.dir > 0 ? "ascending" : "descending") : "none");
    for (const n of panel.querySelectorAll("thead .nets-sw,.nets-small")) n.hidden = !owner(d);
    for (const n of panel.querySelectorAll(".nets-col-length,.nets-col-unrouted,.nets-board")) n.hidden = d.kind !== "pcb";
    ui.route.disabled=active<0;
    ui.clear.disabled = !Object.keys(colors(d)).length;
    ui.toggleBtn.setAttribute("aria-pressed", String(N.override()));
    ui.table.setAttribute("aria-rowcount", String(view.length + 1));
    ui.grid.refresh(view);
    if (active >= 0) ui.table.setAttribute("aria-activedescendant", "nets-active-row"); else ui.table.removeAttribute("aria-activedescendant");
    if (!dirty && !projectLoad && revealTarget) {
      const i = revealTarget.doc === d ? view.findIndex(r => r.name === revealTarget.name) : -1;
      revealTarget = null;
      if (i >= 0) choose(i);
    }
  }
  function choose(i) {active = i;ui.route.disabled=i<0; ui.grid.scrollTo(i); if (active >= 0) ui.table.setAttribute("aria-activedescendant", "nets-active-row");}
  async function routeSelected(row) {
    const d=host.doc(); if(!row||d.kind!=="pcb")return;
    try{
      await globalThis.WaffleLazy?.need?.("WaffleRouter");
      if(host.doc()===d && !panel.hidden && view[active]?.name===row.name)host.routeSelectedNet(row.name);
    }catch(error){host.info(error.message);}
  }
  function currentRow(row) {
    if (!row || !dirty) return row;
    paint();
    return dirty ? null : view.find(r => r.name === row.name);
  }
  function withCompiledRow(row, use) {
    if (!row) return;
    const doc = host.doc();
    if (doc.kind !== "schematic") {
      const now = currentRow(row);
      if (now) use(now);
      else boardRead?.then(() => {
        const read = !dirty && !panel.hidden && host.doc() === doc && view.find(r => r.name === row.name);
        if (read) use(read);
      });
      return;
    }
    const project = host.project(), revision = host.revision(), service = globalThis.WaffleLiveSchematic;
    const ticket = action = {};
    const current = () => action === ticket && !panel.hidden && host.doc() === doc && host.project() === project &&
      host.revision() === revision && !host.drag?.()?.before;
    function finish(hierarchy) {
      if (!current() || dirty) return;
      const chosen = rows.find(r => r.name === row.name);
      const compiled = hierarchy?.nets.find(n => n.name === row.name);
      if (chosen && compiled) use({...chosen, compiled});
    }
    if (dirty) paint();
    const hierarchy = service.peek(host)?.hierarchy;
    if (hierarchy && !schematicRequest) {finish(hierarchy); return;}
    const runCompiled = (retries = 0) => Promise.resolve(schematicRequest?.promise).then(() => current() && !dirty ? service.request(host) : null)
      .then(result => {if (result) finish(result.hierarchy);})
      .catch(error => {
        if (error?.name === "AbortError" && current() && retries < 3) return runCompiled(retries + 1);
        if (current() && error?.name !== "AbortError") host.info(error.message || String(error));
      });
    runCompiled();
  }
  function highlight(r) {
    withCompiledRow(r, row => {
      const on = host.highlight() !== row.name;
      host.setHighlight(on ? row.name : "", on && row.compiled ? CP.compiledNetMembers(row.compiled) : null);
      host.info(on ? "Net " + row.name + " highlighted · " + WaffleI18n.plural(row.nodes, "node") + (row.unrouted ? " · " + row.unrouted + " unrouted" : "") : "Highlight cleared");
      paint();
    });
  }
  function zoom(r) {
    withCompiledRow(r, row => {
      const doc = host.doc(), defs = host.defs();
      const members = row.compiled ? CP.compiledNetMembers(row.compiled) : null;
      const local = members?.get(doc.id)?.get(row.instanceId);
      let box = null;
      if (local) {
        for (const item of doc.items) if (local.ids.has(item.id)) box = C.union(box, C.itemBox(doc, defs, item));
        for (const {pin} of local.pins) box = C.union(box, [pin.at[0] - 1, pin.at[1] - 1, pin.at[0] + 1, pin.at[1] + 1]);
      } else box = CP?.netObjects(doc, defs, row.name, undefined, host.project(), !host.drag?.()?.before ? host.revision?.() : null)?.box;
      host.setHighlight(row.name, members);
      if (box) host.zoomTo(box);
      paint();
    });
  }
  function pickColour(r) {
    const held = owner(host.doc());
    if (!r || !held) return;
    endPreview();
    picking = {owner:held, net:r.name, at:opened()}; ui.picker.value = colors(host.doc())[r.name] || PALETTE[rows.indexOf(r) % PALETTE.length];
    ui.picker.click();
  }
  // What the colour picker is open for, and the colour it shows at the moment. It stays so when another document opens.
  let picking = null, previewing = null;
  const opened = () => WaffleProjectSession.command(host, {document:false});
  function endPreview() {if (previewing) {previewing = null; host.invalidate();}}
  // What a colour edit changes, for the undo journal: the net colours of the board, or of the project for its sheets.
  const COLOURS = held => [held === host.project() ? {fields:["netColors"]} : {doc:held, items:[], fields:["netColors"]}];
  // at: the project and document the colour is for. Once another project is open nothing is changed, and that is said.
  function setColour(net, value, at = opened()) {
    const held = owner(at.doc, at.project);
    let done = false;
    endPreview();
    at.edit(() => {N.recolour(held, {[net]:value}); done = true;}, undefined, COLOURS(held));
    if (!done) return;
    if (value && !N.override()) setOverride(true);
    host.info(value ? "Net " + net + " coloured " + value : "Net colour removed from " + net);
  }
  function colourByClass() {
    const d = host.doc();
    if (d.kind !== "pcb") return;
    const apply = () => {
      const next = classColours(rows);
      if (!Object.keys(next).length) {host.info("This board has no net classes. Define them in Design › Design rules…"); return;}
      host.edit(() => {d.netColors = {...colors(d), ...next};}, undefined, COLOURS(d));
      setOverride(true);
      host.info("Coloured " + WaffleI18n.plural(Object.keys(next).length, "net") + " by class");
    };
    if (dirty || !rows.length && boardRead) {
      if (dirty) paint();
      if (dirty || boardRead) {
        const project = host.project(), revision = host.revision();
        const ticket = action = {};
        boardRead?.then(() => {
          if (action !== ticket || dirty || panel.hidden || host.doc() !== d || host.project() !== project || host.revision() !== revision) return;
          apply();
        });
        return;
      }
    }
    apply();
  }
  function clearColours() {
    const held = owner(host.doc());
    endPreview();
    if (!held?.netColors) return;
    host.edit(() => {delete held.netColors;}, undefined, COLOURS(held));
    host.info("Net colours cleared");
  }
  function toggle(show) {
    if (!panel && !build()) return;
    const on = show ?? panel.hidden;
    panel.hidden = !on;
    if (on && !globalThis.WaffleDock) document.body.classList.remove("hide-right");
    C.setChecked("nets-panel", on);
    if (on) {dirty = true; paint(); if (!host.focusMoved()) ui.table.focus({preventScroll:true});}
    else {cancelRequest(); revealTarget = null; host.canvas()?.focus();}
  }
  function reveal(net) {
    toggle(true);
    state.query = ""; ui.search.value = ""; state.cls = "";
    revealTarget = {doc:host.doc(), name:net};
    refilter();
  }
  function schedule() {
    dirty = true;
    cancelRequest();
    if (!panel || panel.hidden) return;
    clearTimeout(timer);
    timer = setTimeout(paint, host.doc().kind === "schematic" ? 0 : 120);
  }

  function attach(h) {
    host = h;
    h.registerAction("net-properties", () => {
      host = h;
      reveal(globalThis.WaffleContextMenu?.net?.(h) || CP.netsOf(h.doc(), h.defs(), h.selection(), {project: h.project(), revisionHost: h})[0] || h.highlight() || "");
    });
  }
  C?.ready?.(attach);

  return {
    toggle(h, show) {host = h; toggle(show);},
    reveal(h, net) {host = h; reveal(net);},
    attach,
    isOpen:() => !!panel && !panel.hidden, rows:() => rows.slice(), preview:() => previewing,
    schedule, resume() {if (dirty && panel && !panel.hidden) paint();},
    highlight() {if (panel && !panel.hidden) ui.grid.refresh();},
    syncOverride(on) {ui?.toggleBtn.setAttribute("aria-pressed", String(on));}
  };
})();
