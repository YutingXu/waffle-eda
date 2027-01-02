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
  const FILTERS = [["package", "Package"], ["maker", "Manufacturer"], ["state", "State"], [["value", "tolerance", "voltage", "pins", "mounting"], "More"]];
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
    let chosen = null;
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
      const now = rows.find(r => !r.tabIndex);
      if (now && chosen !== now.dataset.key) { chosen = now.dataset.key; now.scrollIntoView({block: "nearest"}); }
      if (focus) (rows.find(r => r.dataset.key === focus) || now)?.focus({preventScroll: true});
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
    const K = G.WaffleUIKit, wells = new WeakMap(), pictures = new WeakMap(), near = new Set(), failed = new Set();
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
        well.replaceChildren(K.dot("warning")); failed.add(well);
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
      clear() { sight.disconnect(); near.clear(); },
      /** What could not be drawn is tried again when it is next in sight. */
      retry() { for (const well of failed) well.replaceChildren(); failed.clear(); }
    };
  }

  // ---------------------------------------------------------------- a part's row
  /** variant: the package it is of a family's part; footprints: the rows are footprints to choose from. */
  function partRow(def, variant, depth, {footprints, pictures, run}) {
    const K = G.WaffleUIKit, el = K.el, record = G.WaffleCatalogue.record(def), life = G.WaffleLibraryRows.lifecycleInfo(def), meta = el("span", "ui-row-text cat-meta");
    if (!variant && record.f.package) meta.append(el("span", "ui-row-detail", record.f.package));
    if (NOTED.has(life.state)) { const s = el("span", "ui-row-detail cat-state", life.label); s.dataset.tone = life.tone; meta.append(s); }
    const text = variant ? variant.description : footprints ? def.footprint.name : def.description || (record.f.value === def.name ? "" : record.f.value) || record.cat;
    const b = K.row({title: variant?.label || def.name, detail: text, lead: pictures.of(def, record), meta, run});
    b.classList.add("library-row"); b.dataset.def = def.id; b.dataset.cutTooltipHold = "";
    b.setAttribute("role", "treeitem"); b.setAttribute("aria-level", String(depth + 1));
    b.setAttribute("aria-selected", "false"); b.tabIndex = -1;
    if (variant) b.querySelector(".ui-row-text").append(el("span", "visually-hidden", variant.context));
    return b;
  }

  // ---------------------------------------------------------------- keys
  // ArrowDown from the search enters the rows, ArrowUp from the first returns, Enter in the search places the chosen
  // part, Enter or Space on a row places that one. Tab goes from the chosen row to Place, then to the detail's controls
  // and on as usual; a Place reached as usual ends the round.
  // Returns the function that ends it.
  function dialogKeys(d, {search, list, detail, place, lit, defOf, pick}) {
    const R = G.WaffleLibraryRows, plain = e => !e.altKey && !e.ctrlKey && !e.metaKey;
    let detour = false; // Place was reached from a row or from the detail
    const inDetail = () => [...detail.querySelectorAll("summary, button, a[href], input, select")].filter(n => !n.disabled && n.getClientRects().length);
    d.addEventListener("keydown", e => {
      if (e.defaultPrevented || !plain(e)) return;
      const back = e.key === "Tab" && e.shiftKey, go = node => { e.preventDefault(); node.focus(); detour = node === place.button; };
      if (back && e.target === place.button) { if (lit()) go(lit()); return; }
      if (back && e.target === inDetail()[0] && !place.button.disabled) { go(place.button); return; }
      const def = defOf(e.target), typing = e.target === search;
      if (!typing && !list.contains(e.target)) return;
      if (def && e.key === "Tab" && !back && !place.button.disabled && e.target === lit()) { go(place.button); return; }
      if (def && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); pick(def); return; }
      if (!typing) { R.handleTreeKey(e, list, {onTopEscape: () => search.focus()}); return; }
      if (e.key !== "ArrowDown" && e.key !== "Enter") return;
      e.preventDefault();
      if (e.key === "Enter" && lit()) pick(defOf(lit())); else R.visibleRows(list)[0]?.focus();
    });
    d.addEventListener("click", e => { if (e.target === d) d.querySelector(".ui-split-foot-end button")?.click(); }); // the backdrop: Cancel
    // Place ends the dialog, so its Tab is taken before the modal's own wrap (shell/ui/dialog.js, on the document).
    const win = d.ownerDocument.defaultView, placeTab = e => {
      if (!detour || e.key !== "Tab" || e.shiftKey || !plain(e) || e.target !== place.button || !inDetail()[0]) return;
      e.preventDefault(); inDetail()[0].focus(); detour = false;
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
    // The project changes under its own list; a library is another list once it has changed, or is told of (all).
    return {find, membersOf, recount(all) { if (all) sizes = new WeakMap(); else sizes.delete(o.project().library); },
      size(source) {
        const defs = source ? source.defs : o.project().library;
        if (!sizes.has(defs)) sizes.set(defs, find(source, "", {}).items.length);
        return sizes.get(defs);
      }};
  }

  // ---------------------------------------------------------------- the window's parts
  function newMenu(o, getLib, families) {
    return G.WaffleUIKit.menuButton("New", () => [{label: "New component…", run: o.newPart},
      {label: "Manage families…", enabled: !getLib(), title: getLib() ? "Families belong to the project's own parts" : "", run: families},
      {label: "Symbol wizard…", title: "Symbol from a datasheet pin table", run: () => o.act("symbol-wizard")},
      {label: "IPC footprint wizard…", title: "IPC-7351B land patterns", run: () => o.act("footprint-wizard")}]);
  }
  function panes(side) {
    const el = G.WaffleUIKit.el, notice = el("div", "cat-notice"), list = el("div", "cat-list");
    const column = el("div", "cat-col"), detail = el("aside", "cat-col cat-preview");
    list.setAttribute("role", "tree"); list.setAttribute("aria-label", "Parts");
    detail.setAttribute("aria-live", "polite"); detail.setAttribute("aria-label", "Component preview");
    const nav = el("aside", "ui-manager-side"), main = el("div", "ui-manager-main cat-main"), body = el("div", "ui-split-manager");
    column.append(notice, list); nav.append(side); main.append(column, detail); body.append(nav, main);
    return {notice, list, column, detail, body};
  }

  function open(o) {
    const K = G.WaffleUIKit, el = K.el, C = G.WaffleCatalogue, R = G.WaffleLibraryRows, F = G.WaffleLibraryFacetsUI;
    const api = G.WaffleLibraryPanelUI.panelApi(), st = C.state(KEY), {find, membersOf, size, recount} = finder(o);
    let lib = null, libs = [], members, counts = {}, owner = null, closed = false;
    let shown = null, lit = null, grouped = false;
    let extent = PAGE, lost = false; // how many rows are listed; whether the chosen part went with a change of its library

    const ctx = {currentProject: o.project, documentKind: () => o.target, edit: o.edit, placeDef: def => o.onPick(def),
      info: text => d.open ? d.update({status: text}) : o.info(text)};
    const actions = G.WaffleLibraryDockUI.createActions({getCtx: () => ctx, api, project: o.project, currentKind: () => o.target,
      getLib: () => lib, getLibs: () => libs, render: refresh,
      guard: from => () => !closed && here() && lib?.id === from?.id});
    /** Whether the document it was opened for is still in front; the dialog goes with it. */
    function here() {
      if (o.current()) return true;
      d.close(); o.info("Nothing was placed: another document is in front now.");
      return false;
    }
    const pick = def => { if (here()) actions.placeEntry(lib, def, o.target); };

    const search = K.search({label: "Search component library", onInput: () => render()});
    const filters = filterMenus(st, () => counts, () => { render(); if (!document.activeElement?.closest("dialog")) search.input.focus(); });
    const tree = libraryTree(choose), {notice, list, column, detail, body} = panes(tree.node);
    const place = {label: "Place", role: "primary", disabled: true, run: () => { if (shown) pick(shown); return false; }};
    const d = G.WaffleShell.dialog({title: "Component library", size: "large", height: 640, labelWidth: 96, className: "cat-dialog",
      headActions: [newMenu(o, () => lib, () => G.WaffleLibraryFamiliesUI.manage(ctx, {done: refresh}))],
      toolbar: [search, ...filters.nodes], body: [body], status: " ",
      actions: [{label: "Cancel", role: "dismiss"}, place], initialFocus: search.input});
    const read = partReader(() => lib), pictures = rowPictures(column, read, ctx.info);

    function choose(source, key = null, label = key) {
      if (source !== where.source) { where.source = source; filters.reset(); column.scrollTop = 0; }
      st.facets.category = new Map(key ? [[key, label]] : []);
      render();
      if (lib?.unopened) api.folderUI(u => u.restore([lib.folder]), false, ctx.info);
    }
    function renderNotice() {
      const held = notice.contains(document.activeElement); // Stop indexing, as its count goes up
      notice.replaceChildren();
      if (lib?.kind === "folder") G.WaffleLibrarySourcesUI?.sourceNotice(notice, lib, held);
      notice.hidden = !notice.children.length;
      if (held && !notice.contains(document.activeElement)) search.input.focus();
    }

    function paint(def) {
      detail.replaceChildren();
      if (!def && !list.querySelector(".ui-row")) return; // nothing to choose from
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
    function row(def, variant, depth = 0) {
      const b = partRow(def, variant, depth, {footprints: o.footprints, pictures, run: () => { show(def, b); b.focus(); }});
      b.addEventListener("dblclick", () => pick(def));
      b.addEventListener("focus", () => show(def, b));
      byRow.set(b, def);
      return b;
    }
    const rowOf = id => id && [...list.querySelectorAll(".library-row")].find(r => r.dataset.def === id);
    function appendRows(parts, from, to) {
      list.append(...parts.slice(from, extent = to).map(def => row(def)));
      const left = parts.length - to;
      if (left <= 0) return;
      const b = K.button("Show " + Math.min(PAGE, left) + " more of " + number(left), {variant: "quiet", size: "sm", run: () => {
        const last = b.previousElementSibling;
        b.remove(); appendRows(parts, to, to + PAGE); last.nextElementSibling.focus();
      }});
      b.classList.add("lib-tree-more"); list.append(b);
    }
    const nothing = res => K.empty({text: lib?.scan || lib?.unopened ? "Parts appear here as the library is read." : size(lib) ? "No matching parts." : "No parts here yet.",
      actions: size(lib) && res.active ? [K.button("Clear the filters", {size: "sm", run: () => { C.clearFacets(KEY); render(); search.input.focus(); }})] : []});

    // again: the parts may have changed under the same question, so the rows listed, the chosen part and the focus stay.
    function renderList(res, q, filtered, again) {
      const held = list.contains(document.activeElement) ? document.activeElement : null, top = column.scrollTop;
      const kept = st.query === q && st.selected ? res.items.find(def => def.id === st.selected) : null, heading = again && grouped;
      lost = again && (lost || !!st.selected && !kept);
      st.query = q; lit = null;
      pictures.clear(); list.replaceChildren();
      const rest = R.familyTree(list, res.items, row, {key: KEY, source: where.source, owner: lib || owner, scope: owner, members,
        open: filtered || !!q.trim(), reveal: kept?.id, onGroup: () => show(null, null, true)});
      appendRows(rest, 0, again ? Math.max(extent, rest.indexOf(kept) + 1) : PAGE);
      if (!res.items.length) { detail.replaceChildren(); list.append(nothing(res)); }
      // The first match is the choice; among families one is chosen only when it is the one match.
      const first = res.items.length === 1 || rest.length === res.items.length ? res.items[0] : null;
      const at = rowOf(kept?.id) || !lost && rowOf(first?.id) || null;
      show(byRow.get(at) || null, at, !at && heading);
      if (again) column.scrollTop = top;
      if (held) (rowOf(held.dataset.def) || R.visibleRows(list).find(r => r.textContent === held.textContent) || search.input).focus({preventScroll: true});
    }

    function render(again = false) {
      if (closed) return;
      recount(again);
      if (owner !== o.project()) { owner = o.project(); st.selected = null; again = false; search.input.focus(); } // the same ids in another project are other parts
      if (where.project !== owner.id) { where.project = owner.id; C.clearFacets(KEY); }
      libs = G.WaffleLibraryDockUI.allLibraries(api);
      lib = libs.find(l => l.id === where.source) || libs.find(l => l.folder && l.folder === lib?.folder) || null;
      where.source = lib?.id || "project";
      const q = search.input.value, res = find(lib, q, st.facets), total = size(lib);
      members = membersOf(lib || owner); counts = res.counts;
      tree.show({libs, lib, size, categories: counts.category, at: [...st.facets.category?.keys() || []][0] || null});
      renderNotice(); renderList(res, q, filters.show(), again);
      search.input.placeholder = total ? "Search " + plural(total) : "Search";
      d.update({status: res.items.length < total ? number(res.items.length) + " of " + plural(total) : plural(total)});
    }
    /** As render, after the parts of a library may have changed. */
    function refresh() { pictures.retry(); render(true); }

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
    api.folderUI(u => { watch(); u.restore(o.project().library.map(def => def.libraryRef?.library).filter(Boolean)); }, true, ctx.info);
    api.restoreGroups(watch, ctx.info);
    return Object.assign(d, {search: search.input, render: refresh,
      reveal(def) { where.source = "project"; C.clearFacets(KEY); search.input.value = def.name; render(); }});
  }
  // part: the placed part that a footprint is chosen for.
  G.WaffleNavCommon.ready(host => host.registerAction("library-catalogue", part => {
    const o = host.componentChoice(part);
    if (o) o.opened(open(o));
  }));
  return Object.freeze({open});
})();
