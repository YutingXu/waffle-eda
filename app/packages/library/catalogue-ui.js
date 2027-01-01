"use strict";
// Place › Component library: the dialog that picks a part to place. The side lists this project and the registered
// libraries, the open one with its categories; the list shows a picture, the name, a line of description and the
// package of each part; the detail has the rest, for the selected part only.
//   WaffleCatalogueUI.open(o) -> the dialog, with .search (the field), .render() and .reveal(def)
//   o: the editor's componentChoice(): {project(), target ("schematic" | "pcb"), footprints (one row per distinct footprint),
//      current() (the project and document it was opened for are still the ones on view), edit, info, act, newPart(),
//      onPick(def) (a part of the project)}
globalThis.WaffleCatalogueUI = (() => {
  const G = globalThis, KEY = "dialog", PAGE = 150, READS = 2;
  const FILTERS = [["package", "Package"], ["maker", "Maker"], ["state", "State"], [["value", "tolerance", "voltage", "pins", "mounting"], "More"]];
  const NOTED = new Set(["review", "deprecated", "obsolete"]); // the states a row names; the detail names every state
  const where = {project: null, source: "project"}; // the library last open, while the app runs
  const number = n => n.toLocaleString("en"), plural = n => G.WaffleI18n.plural(n, "part");

  // ---------------------------------------------------------------- the filter menus beside the search
  function filterMenus(st, getCounts, onChange) {
    const K = G.WaffleUIKit, F = G.WaffleLibraryFacetsUI;
    const menus = FILTERS.map(([facet, label]) => {
      const b = K.button("", {variant: "quiet", size: "sm"}), n = K.count(0, {tone: "accent"});
      b.classList.add("action-menu-button"); b.append(K.el("span", null, label), n, K.icon("chevron"));
      b.setAttribute("aria-haspopup", "dialog"); b.setAttribute("aria-expanded", "false");
      b.addEventListener("click", () => F.togglePopover(b, {key: KEY, onlyFacet: facet, title: label === "More" ? "More filters" : label, getCounts, onChange}));
      return {facet, label, b, n};
    });
    const reset = () => { for (const {facet} of menus) for (const k of [facet].flat()) st.facets[k]?.clear(); };
    const clear = K.button("Clear", {variant: "quiet", size: "sm", title: "Clear every filter", run: () => { reset(); onChange(); }});
    return {nodes: [...menus.map(m => m.b), clear], reset,
      /** Shows what is chosen; returns whether anything is. */
      show() {
        const counts = getCounts(); let any = 0;
        for (const {facet, label, b, n} of menus) {
          const active = F.activeCount(KEY, facet);
          any += active; n.textContent = String(active); n.hidden = !active;
          b.disabled = ![facet].flat().some(k => counts[k]?.size);
          b.title = b.disabled ? "These parts give no " + (label === "More" ? "other values" : label.toLowerCase()) + " to filter by" : "";
        }
        clear.hidden = !any;
        return any > 0;
      }};
  }

  // ---------------------------------------------------------------- the libraries, the open one with its categories
  function libraryTree(choose) {
    const K = G.WaffleUIKit, R = G.WaffleLibraryRows, C = G.WaffleCatalogue, node = K.list([], {role: "tree", label: "Libraries"});
    node.classList.add("ui-manager-side-list", "cat-side");
    node.addEventListener("keydown", e => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.target.click(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); node.querySelector("[aria-expanded=true]")?.focus(); }
      else R.handleTreeKey(e, node, {});
    });
    /** at: the chosen category's key, or null for the whole library; size(lib): how many parts it has. */
    function show({libs, lib, size, categories, at}) {
      const focus = node.contains(document.activeElement) ? document.activeElement.dataset.key : null, rows = [];
      const add = (row, key, selected, run) => {
        row.dataset.key = key; row.setAttribute("aria-selected", String(selected)); row.tabIndex = selected ? 0 : -1;
        row.addEventListener("click", run); rows.push(row);
      };
      for (const source of [null, ...libs]) {
        const id = source?.id || "project", isOpen = source === lib;
        add(R.groupRow({title: source ? source.name : "This project", count: source?.unopened ? null : number(size(source)), expanded: isOpen}),
          id, isOpen && !at, () => choose(id));
        if (!isOpen) continue;
        for (const [key, c] of [...categories || []].sort((a, b) => C.categoryOrder(a[1].label, b[1].label))) {
          const row = K.row({title: c.label, meta: number(c.n), depth: 0});
          row.setAttribute("aria-level", "2");
          add(row, id + "|" + key, key === at, () => choose(id, key, c.label));
        }
      }
      node.replaceChildren(...rows);
      if (focus) (rows.find(r => r.dataset.key === focus) || rows.find(r => !r.tabIndex))?.focus({preventScroll: true});
    }
    return {node, show};
  }

  // ---------------------------------------------------------------- reading a library's parts, for a picture or the detail
  /** read(def, wanted, first): the whole part, or null when it is no longer wanted by its turn. first: before the pictures. */
  function partReader(getLib) {
    const waiting = [];
    let reading = 0;
    const next = () => { while (reading < READS && waiting.length) { reading++; waiting.shift()(); } };
    return async (def, wanted, first) => {
      if (!def.stub) return def;
      const from = getLib();
      await new Promise(go => { waiting[first ? "unshift" : "push"](go); next(); });
      try {
        const sources = await G.WaffleLazy.need("WaffleLibrarySources");
        return wanted() ? await sources.load(from, def.id) : null;
      } finally { reading--; next(); }
    };
  }

  // ---------------------------------------------------------------- pictures
  // Drawn when its row comes near the visible part of the list, and kept while the part stays as it is (its record).
  function rowPictures(column, read, info) {
    const K = G.WaffleUIKit, wells = new WeakMap(), pictures = new WeakMap(), near = new Set();
    const sight = new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) if (isIntersecting) { near.add(target); draw(target); } else near.delete(target);
    }, {root: column, rootMargin: "160px"});
    async function draw(well) {
      const p = pictures.get(well);
      if (p.busy || well.firstChild) return;
      p.busy = true;
      try {
        const def = await read(p.def, () => near.has(well)), f = def?.footprint;
        if (!def || !near.has(well)) return;
        const canvas = K.el("canvas");
        well.append(canvas);
        // Its reference and value text would be specks at this size.
        G.WaffleCanvas.preview(canvas, f ? {...def, footprint: {...f, shapes: (f.shapes || []).filter(s => s.kind !== "text")}} : def, f ? "pcb" : "schematic");
      } catch (e) {
        well.replaceChildren(K.dot("warning"));
        info(p.def.name + " could not be drawn: " + e.message);
      } finally { p.busy = false; }
    }
    return {
      of(def, record) {
        let well = wells.get(record);
        if (!well) {
          wells.set(record, well = K.el("span", "ui-cad-well cat-pic"));
          well.setAttribute("aria-hidden", "true");
          if (!def.footprint) well.dataset.face = "paper";
          pictures.set(well, {def, busy: false});
        }
        sight.observe(well);
        return well;
      },
      clear() { sight.disconnect(); near.clear(); }
    };
  }

  // ---------------------------------------------------------------- keys
  // ArrowDown from the search enters the rows, ArrowUp from the first returns, Enter in the search places the first
  // match, Enter or Space on a row places it. Tab goes from the shown row to Place, then to the detail's controls.
  // Returns the function that ends it.
  function dialogKeys(d, {search, list, detail, place, lit, defOf, pick}) {
    const R = G.WaffleLibraryRows, plain = e => !e.altKey && !e.ctrlKey && !e.metaKey;
    const inDetail = () => [...detail.querySelectorAll("summary, button, a[href], input, select")].filter(n => !n.disabled && n.getClientRects().length);
    d.addEventListener("keydown", e => {
      if (e.defaultPrevented || !plain(e)) return;
      const back = e.key === "Tab" && e.shiftKey, go = node => { e.preventDefault(); node.focus(); };
      if (back && e.target === place.button) { if (lit()) go(lit()); return; }
      if (back && e.target === inDetail()[0] && !place.button.disabled) { go(place.button); return; }
      const def = defOf(e.target), typing = e.target === search;
      if (!typing && !list.contains(e.target)) return;
      if (def && e.key === "Tab" && !back && !place.button.disabled && e.target === lit()) { go(place.button); return; }
      if (def && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); pick(def); return; }
      if (!typing) { R.handleTreeKey(e, list, {onTopEscape: () => search.focus()}); return; }
      if (e.key !== "ArrowDown" && e.key !== "Enter") return;
      e.preventDefault();
      const first = R.visibleRows(list)[0];
      if (e.key === "Enter" && defOf(first) && !("packageChoice" in first.dataset)) pick(defOf(first)); else first?.focus();
    });
    d.addEventListener("click", e => { if (e.target === d) d.querySelector(".ui-split-foot-end button")?.click(); }); // the backdrop: Cancel
    // Place ends the dialog, so its Tab is taken before the modal's own wrap (shell/ui/dialog.js, on the document).
    const win = d.ownerDocument.defaultView, placeTab = e => {
      if (e.key !== "Tab" || e.shiftKey || !plain(e) || e.target !== place.button || !inDetail()[0]) return;
      e.preventDefault(); inDetail()[0].focus();
    };
    win.addEventListener("keydown", placeTab, true);
    return () => win.removeEventListener("keydown", placeTab, true);
  }

  // ---------------------------------------------------------------- what a library has for this document
  // A prepared index (a folder library) is searched as it is; a project or a file library is read part by part.
  function finder(o) {
    const C = G.WaffleCatalogue, membersOf = from => from.search?.members || G.WaffleComponentFamilies.memberships(from);
    const find = (source, q, state) => {
      const from = source || o.project(), defs = source ? source.defs : from.library, same = {state, footprints: o.footprints, members: membersOf(from)};
      const accept = def => !def.mirrorOf && !!G.Waffle.geometries(def, o.target);
      return from.search ? C.queryPrepared(defs, from.search, q, {...same, accept}) : C.query(defs.filter(accept), q, {...same, ids: new Set(defs.map(def => def.id))});
    };
    let sizes = new WeakMap();
    return {find, membersOf, recount() { sizes = new WeakMap(); },
      size(source) {
        const defs = source ? source.defs : o.project().library;
        if (!sizes.has(defs)) sizes.set(defs, find(source, "", {}).items.length);
        return sizes.get(defs);
      }};
  }

  function open(o) {
    const K = G.WaffleUIKit, el = K.el, C = G.WaffleCatalogue, R = G.WaffleLibraryRows, F = G.WaffleLibraryFacetsUI;
    const api = G.WaffleLibraryPanelUI.panelApi(), st = C.state(KEY), {find, membersOf, size, recount} = finder(o);
    let lib = null, libs = [], members, counts = {}, owner = null, closed = false;
    let shown = null, lit = null, grouped = false;

    const ctx = {currentProject: o.project, documentKind: () => o.target, edit: o.edit, placeDef: def => o.onPick(def),
      info: text => d.open ? d.update({status: text}) : o.info(text)};
    const actions = G.WaffleLibraryDockUI.createActions({getCtx: () => ctx, api, project: o.project, currentKind: () => o.target,
      getLib: () => lib, getLibs: () => libs, render: refresh,
      guard: from => () => !closed && o.current() && lib === from});
    const pick = def => actions.placeEntry(lib, def, o.target);

    const search = K.search({label: "Search component library", onInput: () => render()});
    const filters = filterMenus(st, () => counts, () => { render(); if (!document.activeElement?.closest("dialog")) search.input.focus(); });
    const tree = libraryTree(choose), notice = el("div", "cat-notice");
    const list = el("div", "ui-menu-picks cat-list"), column = el("div", "cat-col"), detail = el("aside", "cat-col cat-preview");
    detail.setAttribute("aria-live", "polite"); detail.setAttribute("aria-label", "Component preview");
    const nav = el("aside", "ui-manager-side"), main = el("div", "ui-manager-main cat-main"), body = el("div", "ui-split-manager");
    column.append(notice, list); nav.append(tree.node); main.append(column, detail); body.append(nav, main);
    const place = {label: "Place", role: "primary", disabled: true, run: () => { if (shown) pick(shown); return false; }};
    const d = G.WaffleShell.dialog({title: "Component library", size: "large", height: 640, labelWidth: 96, className: "cat-dialog",
      headActions: [K.menuButton("New", () => [{label: "New component…", run: o.newPart},
        {label: "Manage families…", enabled: !lib, title: lib ? "Families belong to the project's own parts" : "", run: () => G.WaffleLibraryFamiliesUI.manage(ctx, {done: refresh})},
        {label: "Symbol wizard…", title: "Symbol from a datasheet pin table", run: () => o.act("symbol-wizard")},
        {label: "IPC footprint wizard…", title: "IPC-7351B land patterns", run: () => o.act("footprint-wizard")}])],
      toolbar: [search, ...filters.nodes], body: [body], status: " ",
      actions: [{label: "Cancel", role: "dismiss"}, place], initialFocus: search.input});
    const read = partReader(() => lib), pictures = rowPictures(column, read, ctx.info);

    function choose(source, key = null, label = key) {
      if (source !== where.source) { where.source = source; filters.reset(); column.scrollTop = 0; }
      st.facets.category = new Map(key ? [[key, label]] : []);
      render();
      if (lib?.unopened) api.folderUI(u => u.restore([lib.folder]));
    }
    function renderNotice() {
      notice.replaceChildren();
      if (lib?.kind === "folder") G.WaffleLibrarySourcesUI?.sourceNotice(notice, lib);
      notice.hidden = !notice.children.length;
    }

    function paint(def) {
      detail.replaceChildren();
      C.preview(detail, def, {member: members?.get(def?.id), choosePackage: grouped, pins: true, rows: true, ...(def?.stub ? {draw() {}} : {})});
    }
    function show(def, row, choosePackage = false) {
      if (lit !== row) {
        if (lit) { lit.setAttribute("aria-selected", "false"); lit.tabIndex = -1; }
        lit = row;
        if (lit) { lit.setAttribute("aria-selected", "true"); lit.tabIndex = 0; }
      }
      const held = !!def && !R.lifecycleInfo(def).placeable;
      place.button.disabled = !def || held;
      place.button.title = held ? "Obsolete components cannot be placed." : "";
      if (shown === def && grouped === choosePackage && detail.firstChild) return;
      shown = def; grouped = choosePackage; st.selected = def?.id || null; detail.scrollTop = 0;
      paint(def);
      if (!def?.stub) return;
      const wanted = () => !closed && shown === def;
      read(def, wanted, true).then(full => { if (full && wanted()) paint(full); },
        e => { if (wanted()) detail.prepend(K.notice({tone: "danger", text: e.message})); });
    }
    const byRow = new WeakMap();
    function row(def, variant) {
      const record = C.record(def), life = R.lifecycleInfo(def), meta = el("span", "ui-row-meta cat-meta");
      if (!variant && record.f.package) meta.append(el("span", null, record.f.package));
      if (NOTED.has(life.state)) { const s = el("span", "cat-state", life.label); s.dataset.tone = life.tone; meta.append(s); }
      const text = variant ? variant.description : o.footprints ? def.footprint.name : def.description || (record.f.value === def.name ? "" : record.f.value) || record.cat;
      const b = K.row({title: variant?.label || def.name, detail: text, lead: pictures.of(def, record), meta, run: () => { show(def, b); b.focus(); }});
      b.classList.add("library-row"); b.dataset.def = def.id; b.dataset.cutTooltipHold = "";
      b.setAttribute("aria-selected", "false"); b.tabIndex = -1;
      if (variant) { b.dataset.packageChoice = ""; b.querySelector(".ui-row-text").append(el("span", "visually-hidden", variant.context)); }
      b.addEventListener("dblclick", () => pick(def));
      b.addEventListener("focus", () => show(def, b));
      // Filtering can put a different row under a stationary pointer.
      b.addEventListener("pointermove", e => { if (e.pointerType !== "touch") show(def, b); });
      byRow.set(b, def);
      return b;
    }
    const rowOf = id => id && [...list.querySelectorAll(".library-row")].find(r => r.dataset.def === id);
    function appendRows(parts, from = 0) {
      list.append(...parts.slice(from, from + PAGE).map(def => row(def)));
      const left = parts.length - from - PAGE;
      if (left <= 0) return;
      const b = K.button("Show " + Math.min(PAGE, left) + " more of " + number(left), {variant: "quiet", size: "sm", run: () => {
        const last = b.previousElementSibling;
        b.remove(); appendRows(parts, from + PAGE); last.nextElementSibling.focus();
      }});
      b.classList.add("lib-tree-more"); list.append(b);
    }
    const nothing = res => K.empty({text: lib?.scan || lib?.unopened ? "Parts appear here as the library is read." : size(lib) ? "No matching parts." : "No parts here yet.",
      actions: size(lib) && res.active ? [K.button("Clear the filters", {size: "sm", run: () => { C.clearFacets(KEY); render(); search.input.focus(); }})] : []});

    function renderList(res, q, filtered) {
      const held = list.contains(document.activeElement) && document.activeElement.dataset.def;
      const kept = st.query === q && st.selected ? res.items.find(def => def.id === st.selected) : null;
      st.query = q; lit = null;
      pictures.clear(); list.replaceChildren();
      const rest = R.familyTree(list, res.items, row, {key: KEY, source: where.source, owner: lib || owner, scope: owner, members,
        open: filtered || !!q.trim(), reveal: kept?.id, onGroup: () => show(null, null, true)});
      appendRows(rest);
      if (!res.items.length) list.append(nothing(res));
      // A family asks for a package first; otherwise the first match is the choice.
      const families = rest.length < res.items.length, choice = kept || (!families && res.items[0]) || null, at = rowOf(choice?.id);
      show(at ? choice : null, at || null, families);
      if (held) (rowOf(held) || search.input).focus({preventScroll: true});
    }

    function render() {
      if (closed) return;
      if (owner !== o.project()) { owner = o.project(); st.selected = null; search.input.focus(); } // the same ids in another project are other parts
      if (where.project !== owner.id) { where.project = owner.id; C.clearFacets(KEY); }
      libs = G.WaffleLibraryDockUI.allLibraries(api);
      lib = libs.find(l => l.id === where.source) || libs.find(l => l.folder && l.folder === lib?.folder) || null;
      where.source = lib?.id || "project";
      const q = search.input.value, res = find(lib, q, st.facets), total = size(lib);
      members = membersOf(lib || owner); counts = res.counts;
      tree.show({libs, lib, size, categories: counts.category, at: [...st.facets.category?.keys() || []][0] || null});
      renderNotice(); renderList(res, q, filters.show());
      search.input.placeholder = "Search " + plural(total);
      d.update({status: res.items.length < total ? number(res.items.length) + " of " + plural(total) : plural(total)});
    }
    /** As render, after the parts of a library may have changed. */
    function refresh() { recount(); render(); }

    const endKeys = dialogKeys(d, {search: search.input, list, detail, place, lit: () => lit, defOf: node => byRow.get(node), pick});
    // Folder and group libraries are watched once their modules load, and restored as the Library panel restores them.
    let offFolders, offGroups;
    const watch = () => {
      if (closed) return;
      offFolders ||= G.WaffleLibrarySources?.onChange((kind, id) => { if (kind !== "progress") refresh(); else if (lib?.folder === id) renderNotice(); });
      offGroups ||= G.WaffleGroupLocal?.onChange(refresh);
      refresh();
    };
    d.addEventListener("close", () => {
      closed = true; st.selected = null;
      endKeys(); F.close(); C.cancelPreview(detail); pictures.clear(); offFolders?.(); offGroups?.();
    }, {once: true});
    render();
    api.folderUI(u => { watch(); u.restore(o.project().library.map(def => def.libraryRef?.library).filter(Boolean)); }, true);
    api.restoreGroups(watch);
    return Object.assign(d, {search: search.input, render: refresh,
      reveal(def) { where.source = "project"; C.clearFacets(KEY); search.input.value = def.name; refresh(); }});
  }
  // part: the placed part that a footprint is chosen for.
  G.WaffleNavCommon.ready(host => host.registerAction("library-catalogue", part => {
    const o = host.componentChoice(part);
    if (o) o.opened(open(o));
  }));
  return Object.freeze({open});
})();
