"use strict";
// Shared Library UI modules: WaffleLibraryRows, WaffleLibraryFacetsUI, WaffleLibraryInspector, WaffleLibraryDockUI.

// Shared library component rows and tree builder (Design A docked tab + Design B workspace).
// Built strictly from WaffleUIKit (.ui-list, .ui-row, .ui-tree-row, .ui-row-icons, .ui-badge, .ui-count, .ui-dot).
globalThis.WaffleLibraryRows = (() => {
  const K = () => globalThis.WaffleUIKit;
  // The full WaffleI18n (WaffleI18nCore, a dependency of this module in lazy.js): the eager shim has no plural.
  const plural = (n, w) => globalThis.WaffleI18n.plural(n, w);
  const closedNodes = new Set();
  const openFamilies = new WeakMap();
  let branchIds = 0;
  /** Tree semantics the kit's rows leave to the caller: a row's level, and a header owning its branch's group
   *  (the group is the header's sibling in the DOM, so the header names it with aria-owns). */
  function treeLevel(row, depth) { row.setAttribute("aria-level", String((depth || 0) + 1)); return row; }
  function ownBranch(head, box) { box.id ||= "lib-tree-branch-" + ++branchIds; head.setAttribute("aria-owns", box.id); }
  /** A focusable K.splitter is a separator with a value: the size it sets, within its limits (as the dock's own). */
  function splitterValue(splitter, now, min, max) {
    splitter.setAttribute("aria-valuemin", String(min));
    splitter.setAttribute("aria-valuemax", String(max));
    splitter.setAttribute("aria-valuenow", String(Math.round(now)));
    return splitter;
  }

  /** Compact symbol / footprint presence glyphs (14 px dense icons, dimmed when absent). */
  function presenceIcons(def, target) {
    const k = K(), wrap = k.el("span", "ui-row-icons");
    wrap.setAttribute("aria-hidden", "true");
    for (const kind of target ? [target] : ["schematic", "pcb"]) {
      const i = k.icon(kind === "pcb" ? "chip" : "schematic");
      const present = kind === "pcb" ? !!def?.footprint : !!def?.symbol;
      if (!present) i.dataset.absent = "";
      wrap.append(i);
    }
    return wrap;
  }

  const LIFECYCLE_ORDER = ["draft", "review", "released", "deprecated", "obsolete"];
  const LIFECYCLE_LABELS = {draft: "Draft", review: "In review", released: "Released", deprecated: "Deprecated", obsolete: "Obsolete"};
  const LIFECYCLE_TONES = {draft: "", review: "info", released: "success", deprecated: "warning", obsolete: "danger"};
  function lifecycleInfo(def) {
    const S = globalThis.WaffleLibraryStore;
    const state = S?.lifecycleOf ? S.lifecycleOf(def) : (LIFECYCLE_ORDER.includes(String(def?.state || "").toLowerCase()) ? String(def.state).toLowerCase() : "draft");
    return {
      state,
      label: (S?.LIFECYCLE_LABELS || LIFECYCLE_LABELS)[state] || state,
      tone: (S?.LIFECYCLE_TONES || LIFECYCLE_TONES)[state] || "",
      placeable: S?.isPlaceable ? S.isPlaceable(def) : state !== "obsolete"
    };
  }
  const obsoleteMsg = def => globalThis.WaffleLibraryStore?.obsoleteMessage ? WaffleLibraryStore.obsoleteMessage(def) : (def?.name || def?.id || "This component") + " is marked obsolete and cannot be placed. Replace it with another component or change its lifecycle state.";

  /** One component row (.ui-row.ui-tree-row.lib-row) with presence icons, title/detail, counts/badges and drag-to-place. */
  function componentRow(o) {
    const k = K(), def = o.def, f = o.facts || {};
    const life = lifecycleInfo(def);
    const title = o.variant?.label || def.name || def.id;
    const metaText = [f.prefix && f.prefix + "?", f.pkg, f.pins ? plural(f.pins, "pin") : "", !f.pins && f.pads ? plural(f.pads, "pad") : ""].filter(Boolean).join(" · ");
    // A placed count leads the detail line, which ends in an ellipsis with its full text as the tooltip.
    const detail = o.variant
      ? (o.variant.description || [f.pins ? plural(f.pins, "pin") : "", f.pads ? plural(f.pads, "pad") : ""].filter(Boolean).join(" · "))
      : [o.used ? o.used + " placed" : "", o.detail ?? (metaText || def.category || "")].filter(Boolean).join(" · ");
    const badges = k.el("span", "ui-row-meta lib-badges");
    if (o.issues) {
      const d = k.dot("warning", {label: plural(o.issues, "issue")});
      d.title = plural(o.issues, "issue");
      badges.append(d);
    }
    const lifeBadge = k.badge(life.label, life.tone);
    lifeBadge.title = "Lifecycle: " + life.label + (life.placeable ? "" : " (cannot be placed)");
    badges.append(lifeBadge);
    if (o.status && o.statusMark) {
      const b = k.badge(o.statusMark, o.statusTone);
      if (o.statusText) b.title = o.statusText;
      badges.append(b);
    }
    if (o.extraBadges) for (const b of o.extraBadges) badges.append(b);

    const row = k.row({
      title,
      detail,
      icon: presenceIcons(def, o.target),
      meta: badges.childElementCount ? badges : null,
      selected: !!o.selected,
      depth: o.depth ?? 0,
      role: o.role || "treeitem"
    });
    row.classList.add("lib-row");
    row.dataset.cutTooltipHold = ""; // a hold shows a cut name and package (tooltip.js)
    row.dataset.lifecycle = life.state;
    if (row.getAttribute("role") === "treeitem") treeLevel(row, o.depth);
    if (o.extraClass) row.classList.add(o.extraClass);
    row.dataset.def = def.id;
    row.tabIndex = o.selected ? 0 : -1;
    if (o.variant) {
      row.dataset.packageChoice = "";
      row.querySelector(".ui-row-text")?.append(k.el("span", "visually-hidden", o.variant.context));
    }
    if (o.onSelect) row.addEventListener("click", () => o.onSelect(def, row));
    if (o.onActivate) row.addEventListener("dblclick", () => o.onActivate(def, row));
    if (o.onPointerDown) row.addEventListener("pointerdown", e => o.onPointerDown(e, def, row));
    if (o.onFocus) row.addEventListener("focus", () => o.onFocus(def, row));
    if (o.onHover) row.addEventListener("pointermove", e => { if (e.pointerType !== "touch") o.onHover(def, row); });
    return row;
  }

  /** Arm placement of a project def. A document view over the active pane's canvas (the Library tab) steps aside first. */
  function place(ctx, def, kind) {
    if (!lifecycleInfo(def).placeable) {
      ctx?.info?.(obsoleteMsg(def));
      return false;
    }
    globalThis.WaffleDocViews.showCanvas();
    if (ctx.placeDef) return ctx.placeDef(def, kind);
    ctx.info?.("Placement is unavailable in this build.");
    return false;
  }

  /** Reveal a part in the dock or the tab: clear the parameter filters of `key`, and find where it lives (the source
   *  given, else a registered library holding its id when the project has none). A built-in part has neither. */
  function revealSource(key, def, source, {project, libs, api}) {
    globalThis.WaffleLibraryFacetsUI?.close();
    globalThis.WaffleCatalogue?.clearFacets?.(key);
    const inProject = project.library.some(d => d.id === def.id);
    return {inProject, lib: source || (inProject ? null : libs.find(l => api.sourceEntry(l, {id: def.id})) || null)};
  }

  // A row lifted from the list and not yet over a canvas (editor.js liveTools). From there on the editor places the part.
  let lifting = null;
  const held = {name: "placement", drag: true, live: () => !!lifting, cancel() { lifting(); return globalThis.WaffleNavHost.info("Placement cancelled."); }};
  /** Live pointer-driven drag-to-place onto the design canvas (Space rotates, X/Y mirror, release lands). */
  function startDragPlace(e, {def, lib, row, onSelect, placeEntry, currentKind, info}) {
    if (e.button !== 0 || e.pointerType === "touch") return;
    const host = globalThis.WaffleNavHost, id = e.pointerId, start = [e.clientX, e.clientY];
    let lifted = false, placing = false, full = null, at = null, added = null;
    const onCanvas = ev => !!host?.canvas?.() && document.elementFromPoint(ev.clientX, ev.clientY) === host.canvas();
    const listen = on => {
      for (const [type, fn] of [["pointermove", move], ["pointerup", up], ["pointercancel", cancel]]) {
        (on ? addEventListener : removeEventListener)(type, fn, true);
      }
    };
    const end = () => { listen(false); if (lifted) globalThis.WaffleSpatialMotion?.settle?.(row); lifted = false; lifting = null; };
    function begin(activate = false) {
      if (placing || !full || !at || !host?.canvasAt?.(at[0], at[1], activate)) return false;
      placing = true; lifting = null;
      const before = host.revision();
      placeEntry(lib, full, currentKind());
      if (host.revision() !== before) added = host.revision();
      return true;
    }
    function abandon() {
      if (placing && host?.placing?.()) host.act("select");
      if (added != null && host?.revision?.() === added) host.act("undo");
    }
    function move(ev) {
      if (ev.pointerId !== id) return;
      if (!lifted) {
        if (Math.hypot(ev.clientX - start[0], ev.clientY - start[1]) < 4) return;
        if (!lifecycleInfo(def).placeable) { end(); info?.(obsoleteMsg(def)); return; }
        lifted = true; lifting = end; host?.addLiveTool?.(held);
        onSelect?.(def, row); globalThis.WaffleSpatialMotion?.lift?.(row);
        const ready = lib && def.stub ? globalThis.WaffleLibrarySources.load(lib, def.id) : Promise.resolve(def);
        ready.then(d => {
          if (!lifted) return;
          if (!lifecycleInfo(d).placeable) { end(); info?.(obsoleteMsg(d)); return; }
          full = d; begin();
        }, error => { end(); info?.(error.message); });
      }
      at = [ev.clientX, ev.clientY];
      if (!placing) begin();
    }
    function up(ev) {
      if (ev.pointerId !== id) return;
      end();
      if (placing && !host?.placing?.()) return abandon();
      if (placing && onCanvas(ev)) return void host.placeAt(ev.clientX, ev.clientY, {amend: added != null && host.revision() === added});
      abandon(); placing = false; added = null; at = [ev.clientX, ev.clientY];
      if (begin(true) && host?.placing?.()) host.placeAt(ev.clientX, ev.clientY, {amend: added != null && host.revision() === added});
    }
    function cancel(ev) { if (ev.pointerId === id) { end(); abandon(); } }
    listen(true);
  }

  /** One collapsible group / category / family header row (.ui-row.ui-tree-row). */
  function groupRow({title, count, depth = 0, expanded = true, onToggle, onFocus}) {
    const k = K();
    const row = k.row({
      title,
      meta: typeof count === "number" ? k.count(count) : count, // a text count is shown as it is
      depth,
      expanded: !!expanded,
      role: "treeitem"
    });
    row.classList.add("lib-group-row");
    treeLevel(row, depth);
    row.tabIndex = -1;
    row.addEventListener("click", () => onToggle?.());
    if (onFocus) row.addEventListener("focus", () => onFocus(row));
    return row;
  }

  function mountTreeBranch(parent, {title, count, depth, open: initialOpen, boxClass, headClass, category, onFocus, onToggle, buildChildren}) {
    const k = K();
    let open = !!initialOpen, built = false;
    const box = k.el("div", boxClass || "lib-tree-branch");
    box.setAttribute("role", "group");
    box.hidden = !open;
    const ensure = () => { if (open && !built) { built = true; buildChildren(box, depth + 1); } };
    const head = groupRow({
      title, count, depth, expanded: open, onFocus,
      onToggle: () => {
        open = !open;
        head.setAttribute("aria-expanded", String(open));
        box.hidden = !open;
        onToggle?.(open, head);
        ensure();
      }
    });
    if (headClass) head.classList.add(headClass);
    if (category) head.dataset.category = category;
    ownBranch(head, box);
    parent.append(head, box);
    ensure();
  }

  /** Render a category tree (Group › Category › component rows) using shared .ui-tree-row disclosures. */
  function categoryTree(list, defs, buildRow, o = {}) {
    const C = globalThis.WaffleCatalogue, k = K();
    if (!C) {
      for (const d of defs) list.append(buildRow(d, null, 0));
      return;
    }
    const key = o.key || "list", cap = o.cap || (defs.length > 400 ? 24 : 150);
    const branch = (parent, name, count, id, depth, buildChildren) => {
      const stateKey = key + "|" + id;
      mountTreeBranch(parent, {
        title: name, count, depth, open: !!o.open || !closedNodes.has(stateKey), category: name, buildChildren,
        onToggle: open => { if (!o.open) { if (open) closedNodes.delete(stateKey); else closedNodes.add(stateKey); } }
      });
    };
    function fillItems(box, items, depth) {
      const add = (from, n) => {
        for (const d of items.slice(from, from + n)) box.append(buildRow(d, null, depth));
        if (items.length > from + n) {
          const rest = items.length - from - n;
          const more = k.button("Show " + Math.min(150, rest) + " more" + (rest > 150 ? " of " + rest : ""), {
            variant: "quiet", size: "sm",
            run: e => { e.stopPropagation(); more.remove(); add(from + n, 150); }
          });
          more.classList.add("lib-tree-more");
          box.append(more);
        }
      };
      add(0, cap);
    }
    for (const [g, cats, total] of C.groupByCategory(defs)) {
      branch(list, g, total, g, 0, (box, depth) => {
        if (cats.length === 1 && cats[0][0] === g) { fillItems(box, cats[0][1], depth); return; }
        for (const [c, items] of cats) branch(box, c, items.length, g + "/" + c, depth, (cBox, cDepth) => fillItems(cBox, items, cDepth));
      });
    }
  }

  /** Families (Family › Chip › Packages) using .ui-tree-row. Returns the parts that belong to none. */
  function familyTree(list, defs, buildRow, o = {}) {
    const members = o.members, F = globalThis.WaffleComponentFamilies, C = globalThis.WaffleCatalogue;
    if (!members?.size || !F) return defs;
    const scope = o.scope || o.owner || list;
    let opened = openFamilies.get(scope);
    if (!opened) { opened = new Set(); openFamilies.set(scope, opened); }
    const grouped = [], ordinary = [];
    for (const d of defs) (members.has(d.id) ? grouped : ordinary).push(d);
    const families = F.browse(o.owner, grouped);
    const branch = (parent, title, count, idKey, depth, reveal, boxClass, buildChildren) => {
      const id = JSON.stringify([o.key, o.source, idKey]);
      mountTreeBranch(parent, {
        title, count, depth, open: !!(o.open || reveal || opened.has(id)),
        boxClass, headClass: depth === 0 ? "lib-family-head" : "lib-chip-head",
        onFocus: o.onGroup, buildChildren,
        onToggle: (open, head) => {
          if (!o.open && !reveal) { if (open) opened.add(id); else opened.delete(id); }
          o.onGroup?.(head);
        }
      });
    };
    const packageRows = (family, part) => C?.familyPackageRows ? C.familyPackageRows(family, part) : (() => {
      const labels = new Map();
      for (const v of part.options) labels.set(v.packageName, (labels.get(v.packageName) || 0) + 1);
      return part.options.map(v => {
        const label = v.packageName || (v.def.symbol ? "Symbol only" : "Footprint");
        const exactName = v.def.name === part.name ? "" : v.def.name;
        const src = Object.entries(v.def?.parameters || {}).find(([k, val]) => /^(lcsc ?#?|lcsc part|mpn|manufacturer part number|supplier part number|jlc ?#?)$/i.test(k) && String(val || "").trim())?.[1] || "";
        return {def: v.def, variant: {label, description: labels.get(v.packageName) > 1 ? [exactName, String(src).trim(), v.id].filter(Boolean).join(" · ") : exactName, context: family.name + ", " + part.name}};
      });
    })();
    for (const family of families) {
      const partCount = family.parts.length, reveals = part => part.options.some(v => v.id === o.reveal);
      branch(list, family.name, partCount + (partCount === 1 ? " chip" : " chips"), family.id, 0, family.parts.some(reveals), "lib-tree-branch", (fBox, fDepth) => {
        for (const part of family.parts) {
          const n = part.options.length;
          branch(fBox, part.name, n + (n === 1 ? " package" : " packages"), [family.id, part.name], fDepth, reveals(part), "cat-family-packages", (pBox, pDepth) => {
            for (const {def, variant} of packageRows(family, part)) pBox.append(buildRow(def, variant, pDepth));
          });
        }
      });
    }
    return ordinary;
  }

  /** Families, then the category tree of the other parts. */
  const componentTree = (list, defs, buildRow, o) => categoryTree(list, familyTree(list, defs, buildRow, o), buildRow, o);

  /** Visible interactive rows inside a tree list (excluding rows inside collapsed branches). */
  function visibleRows(list) {
    return [...list.querySelectorAll(".ui-row, .lib-tree-more")].filter(node => !node.closest("[hidden]"));
  }

  /** Standard tree keyboard navigation: Up/Down across visible rows, Left/Right to collapse/expand, Enter/Space toggle a group. */
  function handleTreeKey(e, list, {onSelectRow, onTopEscape}) {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches?.(".lib-group-row")) {
      e.preventDefault(); e.target.click(); return true;
    }
    if (e.key === "ArrowRight" && e.target.matches?.(".lib-group-row[aria-expanded=false]")) {
      e.preventDefault(); e.target.click(); return true;
    }
    if (e.key === "ArrowLeft" && e.target.matches?.(".lib-group-row[aria-expanded=true]")) {
      e.preventDefault(); e.target.click(); return true;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return false;
    e.preventDefault();
    const rows = visibleRows(list);
    if (!rows.length) return true;
    let index = rows.indexOf(e.target);
    if (index < 0) index = rows.findIndex(r => r.getAttribute("aria-selected") === "true");
    if (e.key === "ArrowUp" && index <= 0) { onTopEscape?.(); return true; }
    const next = rows[Math.max(0, Math.min(rows.length - 1, index + (e.key === "ArrowDown" ? 1 : -1)))];
    if (next) {
      if (next.matches(".lib-row")) onSelectRow?.(next);
      next.focus();
      next.scrollIntoView?.({block: "nearest"});
    }
    return true;
  }

  return Object.freeze({presenceIcons, componentRow, groupRow, categoryTree, familyTree, componentTree, visibleRows, handleTreeKey, startDragPlace, place, revealSource, splitterValue, lifecycleInfo, obsoleteMsg});
})();

// Shared parameter facet popover for the Library docked tab (Design A) and workspace (Design B): K.popover, its head the
// title, Clear and ×; one section per parameter of check rows with their counts, the body scrolling under the head.
globalThis.WaffleLibraryFacetsUI = (() => {
  const K = () => globalThis.WaffleUIKit;
  const C = () => globalThis.WaffleCatalogue;
  let active = null; // {popover, trigger, onDown, onKey}

  function captionTop() {
    try { return parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height")) || 0; }
    catch { return 0; }
  }

  function activeCount(key, onlyFacet) {
    const st = C()?.state?.(key);
    if (!st) return 0;
    if (onlyFacet) return [onlyFacet].flat().reduce((n, fk) => n + (st.facets[fk]?.size || 0), 0);
    return Object.values(st.facets).reduce((n, m) => n + m.size, 0);
  }

  function summaryLabel(key, facetKey, fallback) {
    const m = C()?.state?.(key)?.facets?.[facetKey];
    if (!m?.size) return fallback;
    const vals = [...m.values()];
    return fallback + ": " + (vals.length <= 2 ? vals.join(", ") : vals.slice(0, 2).join(", ") + " +" + (vals.length - 2));
  }

  function close() {
    if (!active) return;
    const {popover, trigger, onDown, onKey} = active;
    active = null;
    document.removeEventListener("pointerdown", onDown, true);
    document.removeEventListener("keydown", onKey, true);
    popover.remove();
    trigger?.setAttribute("aria-expanded", "false");
  }

  // The popover's width (340) under its trigger, or over it when there is no room below.
  function position(popover, trigger) {
    const r = trigger.getBoundingClientRect();
    const minTop = captionTop() + 6;
    const vw = window.innerWidth || 1280, vh = window.innerHeight || 800;
    const w = Math.min(340, vw - 16);
    const left = Math.max(8, Math.min(r.left, vw - w - 8));
    let top = Math.max(minTop, r.bottom + 4);
    popover.style.left = Math.round(left) + "px";
    popover.style.top = Math.round(top) + "px";
    popover.style.maxHeight = Math.max(160, Math.round(vh - top - 12)) + "px";
    const pr = popover.getBoundingClientRect();
    if (pr.bottom > vh - 8 && r.top - pr.height - 4 >= minTop) {
      top = Math.max(minTop, r.top - pr.height - 4);
      popover.style.top = Math.round(top) + "px";
    }
  }

  /** Fill the popover's body with one section per parameter (all, or those onlyFacet lists; one alone shows just its rows)
   *  and set Clear. */
  function fill(body, clearBtn, key, counts, onChange, onlyFacet) {
    const k = K(), cat = C();
    if (!cat) return;
    const st = cat.state(key);
    clearBtn.disabled = !activeCount(key, onlyFacet);
    const list = onlyFacet ? cat.FACETS.filter(([fk]) => [onlyFacet].flat().includes(fk)) : cat.FACETS;
    const parts = [];
    for (const [fk, label] of list) {
      const m = counts?.[fk];
      if (!m?.size) continue;
      const sel = st.facets[fk] || (st.facets[fk] = new Map());
      const STATE_ORDER = ["draft", "review", "released", "deprecated", "obsolete"];
      const values = [...m].sort((a, b) =>
        (fk === "state" ? STATE_ORDER.indexOf(a[0]) - STATE_ORDER.indexOf(b[0]) : fk === "pins" ? (+a[1].label) - (+b[1].label) : fk === "value" || fk === "package" ? b[1].n - a[1].n : 0) ||
        cat.natural(a[1].label, b[1].label)
      );
      const cap = st.more.has(fk) ? Infinity : 8;
      const rows = [];
      values.forEach(([v, c], i) => {
        if (i >= cap && !sel.has(v)) return;
        const row = k.checkbox(c.label, {
          checked: sel.has(v), meta: String(c.n),
          onChange: checked => {
            if (checked) sel.set(v, c.label); else sel.delete(v);
            onChange?.();
          }
        });
        row.classList.add("lib-facet-row");
        row.querySelector("input").dataset.ref = fk + "|" + v;
        if (!c.n) row.dataset.zero = "";
        rows.push(row);
      });
      if (values.length > cap) {
        const more = k.button("Show all " + values.length, {
          variant: "quiet", size: "sm",
          run: () => { st.more.add(fk); onChange?.(); }
        });
        more.dataset.ref = "more|" + fk;
        rows.push(more);
      }
      parts.push(...(list.length === 1 ? rows : [k.section(label, {actions: sel.size ? [k.count(sel.size, {tone: "accent"})] : []}, ...rows)]));
    }
    body.replaceChildren(...(parts.length ? parts : [k.empty({text: "No parameters available to filter by."})]));
  }

  /** After a refill, focus the control that had it, found by its key (data-ref).
   *  A Show all that is gone hands focus to the first value it revealed; a disabled Clear to the first value. */
  function restoreFocus(pop, was) {
    if (!was) return;
    const controls = [...pop.querySelectorAll("[data-ref]")].filter(n => !n.disabled);
    const values = controls.filter(n => n.matches("input"));
    let next = controls.find(n => n.dataset.ref === was);
    if (!next && was.startsWith("more|")) {
      const facet = values.filter(n => n.dataset.ref.startsWith(was.slice(5) + "|"));
      next = facet[8] || facet[facet.length - 1];
    }
    (next || values[0] || controls[0])?.focus({preventScroll: true});
  }

  /** Toggle the popover anchored to `trigger`. Re-renders in place on filter changes. Escape, the × and a press
   *  outside close it; the first two give the focus back to the trigger. */
  function togglePopover(trigger, {key, getCounts, onChange, onlyFacet, title}) {
    if (active?.trigger === trigger) { close(); return false; }
    close();
    const k = K(), body = k.el("div", "lib-facets-scroll");
    const clearBtn = k.button("Clear", {
      variant: "quiet", size: "sm",
      title: typeof onlyFacet === "string" ? "Clear this filter" : onlyFacet ? "Clear these filters" : "Clear every parameter filter",
      run: () => {
        if (onlyFacet) for (const fk of [onlyFacet].flat()) C().state(key).facets[fk]?.clear();
        else C().clearFacets(key);
        refresh();
      }
    });
    clearBtn.dataset.ref = "clear"; // the focus keys: "clear", "facet|value", "more|facet"
    const dismiss = () => { close(); trigger.focus(); };
    const pop = k.popover({title: title || (onlyFacet ? "Filter" : "Filters"), headActions: [clearBtn], body: [body], onClose: dismiss});
    pop.classList.add("lib-facets-popover");
    function refresh() {
      const focused = document.activeElement, was = pop.contains(focused) ? focused.dataset?.ref || null : null, scrolled = body.scrollTop;
      onChange?.();
      if (active?.popover !== pop) return;
      fill(body, clearBtn, key, getCounts?.() || {}, refresh, onlyFacet);
      body.scrollTop = scrolled;
      restoreFocus(pop, was);
    }
    fill(body, clearBtn, key, getCounts?.() || {}, refresh, onlyFacet);
    // Over a modal dialog the popover joins it, in the top layer (as select-popup.js): outside it, it would be inert.
    const host = trigger.closest("dialog[open]");
    (host || document.body).append(pop);
    if (host) { pop.popover = "manual"; pop.showPopover(); }
    globalThis.WaffleLayer.placed(pop, () => position(pop, trigger));
    trigger.setAttribute("aria-expanded", "true");
    const onDown = e => { if (!pop.contains(e.target) && !trigger.contains(e.target)) close(); };
    // (With the keyboard in a dialog or a field elsewhere the key is theirs.)
    const onKey = e => { if (e.key === "Escape" && !e.isComposing && (e.target === document.body || pop.contains(e.target))) { e.preventDefault(); e.stopPropagation(); dismiss(); } };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    active = {popover: pop, trigger, onDown, onKey};
    (body.querySelector("input,button") || clearBtn).focus();
    return true;
  }

  return Object.freeze({activeCount, summaryLabel, togglePopover, close, isOpen: () => !!active});
})();

// Shared component inspector for the docked Library tab (Design A), Place dialog (transition),
// and the full Library workspace tab (Design B). Built strictly from WaffleUIKit + WaffleNavCommon.actionMenu.
globalThis.WaffleLibraryInspector = (() => {
  const K = () => globalThis.WaffleUIKit;

  const displayModesOf = sym => globalThis.Waffle?.displayModesOf ? Waffle.displayModesOf(sym)
    : (sym?.displayModes?.length > 1 ? sym.displayModes : sym?.alternate ? ["Normal", "De Morgan"] : ["Normal"]);

  function buildPinsTable(def) {
    const k = K(), pins = def?.symbol?.pins || [];
    if (!pins.length) return k.empty({text: "This component has no symbol pins."});
    const gated = (def.symbol?.parts || 1) > 1, modes = displayModesOf(def.symbol);
    const alternate = modes.length > 1 && pins.some(p => p.alt != null || p.displayMode != null), mapped = !!def.pinMap;
    const cols = ["#", ...(mapped ? ["Pads"] : []), "Name", "Type", ...(gated ? ["Gate"] : []), ...(alternate ? ["View"] : [])];
    return k.analysisTable(cols, pins, pin => {
      const tr = k.el("tr");
      tr.append(k.el("td", null, String(pin.number ?? "—")));
      if (mapped) {
        const pads = globalThis.Waffle?.padsForPin ? Waffle.padsForPin(def, pin.number) : [String(pin.number ?? "")];
        tr.append(k.el("td", null, pads.join(", ") || "—"));
      }
      tr.append(
        k.el("td", null, pin.name || "—"),
        k.el("td", null, pin.electrical || "passive")
      );
      if (gated) tr.append(k.el("td", null, pin.part > 0 ? String(pin.part) : "All"));
      if (alternate) {
        const dm = Number.isInteger(pin.displayMode) && pin.displayMode >= 0 ? pin.displayMode : (pin.alt === true ? 1 : pin.alt === false ? 0 : null);
        tr.append(k.el("td", null, dm == null ? (modes.length === 2 ? "Both" : "All") : (modes[dm] || ("Mode " + (dm + 1)))));
      }
      return tr;
    }, {wrapClass: "lib-pins-wrap", tableClass: "ui-table"});
  }

  function buildProperties(def, {facts, used, status, statusText, statusLabel, statusTone, lib, linked, onReviewUpdate, onChangeLifecycle}) {
    const k = K(), rows = [];
    // Short values (names, ids, counts) stay on one line and end in an ellipsis; a long one is the row's tooltip.
    const add = (caption, value, clip = true) => {
      if (value === "" || value == null) return null;
      const row = k.propRow(caption, value, {clip: clip && typeof value === "string"});
      rows.push(row);
      return row;
    };
    const life = globalThis.WaffleLibraryRows?.lifecycleInfo ? WaffleLibraryRows.lifecycleInfo(def) : {state: def.state || "draft", label: def.state || "Draft", tone: "", placeable: def.state !== "obsolete"};
    if (!lib && onChangeLifecycle) {
      const S = globalThis.WaffleLibraryStore;
      const states = S?.LIFECYCLE_STATES || ["draft", "review", "released", "deprecated", "obsolete"];
      const labels = S?.LIFECYCLE_LABELS || {draft: "Draft", review: "In review", released: "Released", deprecated: "Deprecated", obsolete: "Obsolete"};
      const sel = k.select(states.map(s => [s, labels[s] || s]), {
        value: life.state,
        label: "Lifecycle state",
        onChange: next => {
          const ok = onChangeLifecycle(next);
          if (ok === false) sel.value = life.state;
        }
      });
      add("Lifecycle", sel, false);
    } else {
      const badge = k.badge(life.label, life.tone);
      badge.title = "Lifecycle: " + life.label + (life.placeable ? "" : " (cannot be placed)");
      add("Lifecycle", badge, false);
    }
    add("Value", def.value || "");
    add("Footprint", facts.pkg || "");
    add("Pins / pads", (facts.pins || "–") + " / " + (facts.pads || "–"));
    if (facts.height) add("Height", facts.height + " mm");
    if (lib) {
      add("In project", linked?.length ? "Yes" : "No");
    } else if (used) {
      const refs = [...new Set(used.map(u => u.item.ref))];
      add("Placed", refs.length ? refs.slice(0, 10).join(", ") + (refs.length > 10 ? " +" + (refs.length - 10) : "") : "Not placed");
    }
    const dispModes = def.symbol ? displayModesOf(def.symbol) : ["Normal"];
    if (def.symbol?.parts > 1) add("Gates", def.symbol.parts + (dispModes.length > 1 ? " · " + dispModes.join(" / ") : ""));
    else if (dispModes.length > 1) add("Views", dispModes.join(" + "));
    const spModel = globalThis.WaffleLibraryStore?.readSpiceModel?.(def) || def.spiceModel;
    if (spModel) add("SPICE", typeof spModel === "string" ? spModel : (spModel.name || spModel.subckt || spModel.file || "Attached"));
    const ibModel = globalThis.WaffleLibraryStore?.readIbisModel?.(def) || def.ibisModel;
    if (ibModel) add("IBIS", typeof ibModel === "string" ? ibModel : (ibModel.component || ibModel.model || ibModel.file || "Attached"));
    if (!lib && status) {
      // The source's name and a short state badge; the state's sentence is the row's tooltip.
      const val = k.el("span", "ui-prop-value lib-prop-inline");
      val.append(k.el("span", null, status.lib?.name || def.libraryRef?.name || "Library"));
      if (statusLabel) val.append(k.badge(statusLabel, statusTone));
      if (status.src && !status.same && onReviewUpdate) {
        val.append(k.button("Review…", {size: "sm", run: onReviewUpdate}));
      }
      const row = add("Library", val);
      if (row && statusText) row.title = statusText;
    }
    // A parameter that reads as a sentence (a description, a note) wraps.
    for (const [key, val] of Object.entries(facts.params || {}).slice(0, 12)) add(key, String(val), !/\s\S+\s/.test(String(val)));
    return rows;
  }

  function buildOverflowCommands(spec) {
    const def = spec.def, a = spec.actions || {}, kind = spec.currentKind || "schematic";
    const placeable = globalThis.WaffleLibraryRows?.lifecycleInfo ? WaffleLibraryRows.lifecycleInfo(def).placeable : def?.state !== "obsolete";
    if (spec.lib) {
      const cmds = [];
      if (kind === "schematic" && def.footprint) cmds.push({label: "Place footprint on board", enabled: placeable, run: () => a.place?.("pcb")});
      if (kind === "pcb" && def.symbol) cmds.push({label: "Place symbol on sheet", enabled: placeable, run: () => a.place?.("schematic")});
      if (spec.linked?.length && spec.sourceDiffCount) {
        cmds.push({label: "Update project (" + spec.sourceDiffCount + ")…", run: () => a.reviewUpdate?.()});
      }
      return cmds;
    }
    const cmds = [];
    if (kind === "schematic") cmds.push({label: "Place footprint on board", enabled: placeable && !!def.footprint, run: () => a.place?.("pcb")});
    else cmds.push({label: "Place symbol on sheet", enabled: placeable && !!def.symbol, run: () => a.place?.("schematic")});
    cmds.push("-");
    // `action` names the Library list's keymap command (lazy.js LIST_COMMANDS), so the menu shows its key.
    cmds.push({label: def.symbol ? "Edit symbol" : "Create symbol", action: "library-edit-symbol", run: () => a.editSymbol?.()});
    cmds.push({label: def.footprint ? "Edit footprint" : "Create footprint", action: "library-edit-footprint", run: () => a.editFootprint?.()});
    if (def.footprint?.wizard) cmds.push({label: "IPC footprint wizard…", run: () => a.openWizard?.()});
    cmds.push("-");
    if (a.addFootprint && def.footprint) cmds.push({label: "Add alternate footprint…", run: () => a.addFootprint()});
    if (a.attachPackage && def.symbol && def.footprint) cmds.push({label: "Add package…", run: () => a.attachPackage(true)});
    else if (a.attachPackage && (def.symbol || def.footprint)) {
      const other = def.symbol ? "footprint" : "symbol";
      cmds.push({label: "Attach " + other + "…", run: () => a.attachPackage(false)});
    }
    if (a.manageFamily) cmds.push({label: spec.family ? "Edit family…" : "Group component…", run: () => a.manageFamily()});
    cmds.push({label: "Duplicate", action: "library-duplicate", run: () => a.duplicate?.()});
    cmds.push("-");
    cmds.push({label: "Update placed parts", run: () => a.updateParts?.()});
    if (spec.status?.src && !spec.status.same) {
      cmds.push({label: spec.status.pending ? "Compare with library…" : "Update from library…", run: () => a.reviewUpdate?.()});
    }
    cmds.push({label: "Save to library…", run: () => a.saveToLibrary?.()});
    if (a.saveToFolder) cmds.push({label: "Save to folder…", run: () => a.saveToFolder()});
    cmds.push("-");
    cmds.push({
      label: "Delete",
      action: spec.used?.length ? undefined : "library-delete",
      enabled: !(spec.used?.length > 0),
      run: () => a.remove?.()
    });
    return cmds;
  }

  /** Cancel the inspector's pending preview frame. WaffleCatalogue keys a frame by the node the preview went
   *  into (the inspector's body, or a tab's preview box), not by `host`. True when one was pending. */
  function cancelPreview(host) {
    const C = globalThis.WaffleCatalogue;
    if (!C?.cancelPreview) return false;
    let cancelled = C.cancelPreview(host);
    for (const n of host.querySelectorAll(".lib-inspector-body, .lib-single-preview")) cancelled = C.cancelPreview(n) || cancelled;
    return cancelled;
  }

  function buildFootprintList(fps, activeName, {label = "Component footprints", canRemove = () => false, onRemove, onSelect} = {}) {
    const k = K(), activeKey = String(activeName || "").toUpperCase();
    const rows = fps.map(fp => {
      const name = fp.name || "Footprint", isActive = name.trim().toUpperCase() === activeKey;
      const pads = (fp.pads || []).filter(p => !p.thermalVia).length;
      const actions = onRemove && canRemove(fp) ? [k.iconButton("minus", "Remove footprint " + name, {size: "sm", run: e => { e.stopPropagation(); onRemove(name); }})] : null;
      const row = k.row({
        title: name, detail: pads + (pads === 1 ? " pad" : " pads"),
        meta: isActive ? k.badge("Default", "accent") : null,
        current: isActive, actions, role: "listitem",
        run: !isActive && onSelect ? () => onSelect(name) : undefined
      });
      row.dataset.footprintName = name;
      if (!isActive && onSelect) row.title = "Set " + name + " as the default footprint";
      return row;
    });
    return k.list(rows, {role: "list", label});
  }

  function buildFootprintsSection(def, spec) {
    const k = K(), S = globalThis.WaffleLibraryStore;
    const fps = S?.footprintsOf ? S.footprintsOf(def) : (globalThis.Waffle?.footprintsOf ? Waffle.footprintsOf(def) : (def?.footprint ? [def.footprint] : []));
    const activeName = S?.activeFootprintName ? S.activeFootprintName(def) : (def?.activeFootprint || def?.footprint?.name || "");
    const headActions = !spec.lib && spec.actions?.addFootprint
      ? [k.iconButton("plus", "Add alternate footprint", {size: "sm", run: () => spec.actions.addFootprint()})] : [];
    if (!fps.length) return k.section("Footprints", {quiet: true, actions: headActions}, k.empty({text: "No footprints attached."}));
    return k.section("Footprints", {quiet: true, actions: headActions}, buildFootprintList(fps, activeName, {
      canRemove: () => !spec.lib && !!spec.actions?.removeFootprint && (fps.length > 1 || !!def.symbol),
      onRemove: spec.actions?.removeFootprint,
      onSelect: !spec.lib ? spec.actions?.setActiveFootprint : null
    }));
  }

  /** Render the inspector into `host`. Supports compact (docked) and tabbed (workspace) layouts. */
  function render(host, spec) {
    const k = K();
    cancelPreview(host);
    host.replaceChildren();
    const def = spec.def;
    if (!def) {
      if (spec.beforeEmpty) spec.beforeEmpty(host);
      host.append(k.empty({title: spec.emptyTitle, text: spec.emptyText || "Select a component. Drag it onto the sheet or board to place it."}));
      return;
    }
    if (def.stub) {
      const title = k.el("div", "lib-detail-title");
      title.append(k.el("strong", null, def.name), k.el("small", null, spec.lib?.name || ""));
      host.append(title, k.statusLine("Reading " + def.name + "…", {busy: true}));
      return;
    }

    const kind = spec.currentKind || "schematic";
    const tab = spec.tabbed ? (spec.activeTab || "overview") : "overview";

    // Optional strip tabs for Design B workspace inspector.
    if (spec.tabbed) {
      const strip = k.tabs([
        ["overview", "Overview"],
        ["symbol", "Symbol"],
        ["footprint", "Footprint"],
        ["pins", "Pins"],
        ["params", "Parameters"]
      ], {strip: true, value: tab, label: "Component inspector", onChange: next => spec.onTab?.(next)});
      host.append(strip);
    }

    const body = k.el("div", "lib-inspector-body");
    host.append(body);

    // Header: title + primary Place action + shared actionMenu (⋯).
    const head = k.el("div", "lib-detail-head");
    const title = k.el("div", "lib-detail-title");
    title.append(k.el("strong", null, def.name));
    const subParts = spec.lib
      ? [spec.lib.name, def.value, spec.family && (spec.family.name + " › " + spec.family.part)]
      : [def.prefix, def.value, spec.family && (spec.family.name + " › " + spec.family.part)];
    const sub = subParts.filter(Boolean).join(" · ");
    if (sub) title.append(k.el("small", null, sub));

    const life = globalThis.WaffleLibraryRows?.lifecycleInfo ? WaffleLibraryRows.lifecycleInfo(def) : {state: def.state || "draft", label: def.state || "Draft", tone: "", placeable: def.state !== "obsolete"};
    const acts = k.el("div", "lib-detail-actions");
    const canPlacePrimary = kind === "pcb" ? !!def.footprint : !!def.symbol;
    const placePrimaryKind = canPlacePrimary ? kind : (def.symbol ? "schematic" : "pcb");
    const placeBtn = k.button("Place", {
      variant: "primary",
      size: spec.tabbed ? undefined : "sm",
      disabled: !life.placeable || (!def.symbol && !def.footprint),
      title: !life.placeable ? "Obsolete components cannot be placed." : (placePrimaryKind === "pcb" ? "Place footprint on board" : "Place symbol on sheet"),
      run: () => spec.actions?.place?.(placePrimaryKind)
    });
    if (!spec.tabbed) {
      acts.append(placeBtn);
      if (spec.lib && spec.actions?.addToProject) {
        acts.append(k.button("Add to project", {
          size: "sm",
          disabled: !!(spec.linked?.length),
          title: spec.linked?.length ? "Already in the project" : "Copy into this project's library",
          run: () => spec.actions.addToProject()
        }));
      }
    }
    const overflowCmds = buildOverflowCommands(spec);
    if (overflowCmds.length) {
      const more = k.iconButton("more", "More component actions", {size: spec.tabbed ? "md" : "sm"});
      globalThis.WaffleNavCommon?.actionMenu?.(more, overflowCmds);
      acts.append(more);
    }
    head.append(title, acts);
    body.append(head);

    if (spec.tabbed) {
      const placeRow = k.el("div", "lib-detail-place-row");
      placeRow.append(
        k.button("Place on sheet", {variant: kind === "schematic" ? "primary" : "secondary", disabled: !life.placeable || !def.symbol, title: !life.placeable ? "Obsolete components cannot be placed." : undefined, run: () => spec.actions?.place?.("schematic")}),
        k.button("Place on board", {variant: kind === "pcb" ? "primary" : "secondary", disabled: !life.placeable || !def.footprint, title: !life.placeable ? "Obsolete components cannot be placed." : undefined, run: () => spec.actions?.place?.("pcb")})
      );
      if (spec.lib && spec.actions?.addToProject) {
        placeRow.append(k.button("Add to project", {disabled: !!(spec.linked?.length), run: () => spec.actions.addToProject()}));
      }
      body.append(placeRow);
    }

    // Lifecycle & validation notices (errors/warnings via shared K.notice).
    if (life.state === "obsolete") {
      body.append(k.notice({tone: "danger", text: "Obsolete: this component cannot be placed. Replace it with another component or change its lifecycle state."}));
    } else if (life.state === "deprecated") {
      body.append(k.notice({tone: "warning", text: "Deprecated: prefer a newer replacement for new designs."}));
    }
    const v = spec.validation;
    if (v?.errors?.length) {
      body.append(k.notice({tone: "danger", text: v.errors[0] + (v.errors.length > 1 ? " (+" + (v.errors.length - 1) + " more)" : "")}));
    } else if (v?.warnings?.length) {
      const otherWarnings = v.warnings.filter(w => !(life.state === "obsolete" && /obsolete/i.test(w)) && !(life.state === "deprecated" && /deprecated/i.test(w)));
      if (otherWarnings.length) {
        body.append(k.notice({tone: "warning", text: otherWarnings[0] + (otherWarnings.length > 1 ? " (+" + (otherWarnings.length - 1) + " more)" : "")}));
      }
    }

    if (tab === "overview") {
      globalThis.WaffleCatalogue?.preview?.(body, def, {title: false, params: false, pins: false});
      const pinCount = def.symbol?.pins?.length || 0;
      const secActions = !spec.tabbed && pinCount ? [k.button(spec.pinsOpen ? "Properties" : "Pins (" + pinCount + ")", {
        variant: "quiet", size: "sm", run: () => spec.onTogglePins?.()
      })] : [];
      if (!spec.tabbed && spec.pinsOpen && pinCount) {
        body.append(k.section("Pins", {quiet: true, actions: secActions}, buildPinsTable(def)));
      } else {
        const propRows = buildProperties(def, spec);
        body.append(k.section("Properties", {quiet: true, actions: secActions}, ...propRows));
        const fps = globalThis.Waffle?.footprintsOf ? Waffle.footprintsOf(def) : (def?.footprint ? [def.footprint] : []);
        if (fps.length > 1) body.append(buildFootprintsSection(def, spec));
      }
      if (spec.tabbed && v && (v.errors.length || v.warnings.length)) {
        const checkRows = [
          ...v.errors.map(msg => k.row({title: msg, icon: k.dot("danger"), role: "listitem"})),
          ...v.warnings.slice(0, 8).map(msg => k.row({title: msg, icon: k.dot("warning"), role: "listitem"}))
        ];
        body.append(k.section("Checks", {quiet: true, actions: [k.count(v.errors.length + v.warnings.length, {tone: v.errors.length ? "danger" : "warning"})]},
          k.list(checkRows, {role: "list", label: "Component checks"})));
      }
    } else if (tab === "symbol") {
      const box = k.el("div", "lib-single-preview");
      globalThis.WaffleCatalogue?.preview?.(box, def, {title: false, params: false, pins: false});
      box.dataset.only = "schematic";
      body.append(box);
      if (!spec.lib) {
        body.append(k.el("div", "lib-single-actions"));
        body.lastChild.append(k.button(def.symbol ? "Edit symbol" : "Create symbol", {run: () => spec.actions?.editSymbol?.()}));
      }
    } else if (tab === "footprint") {
      const box = k.el("div", "lib-single-preview");
      globalThis.WaffleCatalogue?.preview?.(box, def, {title: false, params: false, pins: false});
      box.dataset.only = "pcb";
      body.append(box);
      if (!spec.lib) {
        const row = k.el("div", "lib-single-actions");
        row.append(k.button(def.footprint ? "Edit footprint" : "Create footprint", {run: () => spec.actions?.editFootprint?.()}));
        if (def.footprint?.wizard) row.append(k.button("IPC footprint wizard…", {variant: "quiet", run: () => spec.actions?.openWizard?.()}));
        body.append(row);
      }
      body.append(buildFootprintsSection(def, spec));
    } else if (tab === "pins") {
      body.append(buildPinsTable(def));
    } else if (tab === "params") {
      const propRows = buildProperties(def, spec);
      body.append(k.section("Parameters", {quiet: true}, ...propRows));
    }
  }

  return Object.freeze({render, cancelPreview, buildPinsTable, buildProperties, buildFootprintList, buildFootprintsSection, displayModesOf});
})();

// Docked Library tab (Design A), mounted inside WaffleDock's "library" tab.
// Built strictly from shared UI library primitives: WaffleUIKit, WaffleSelectPopup, WaffleNavCommon.actionMenu,
// WaffleLibraryRows, WaffleLibraryFacetsUI, and WaffleLibraryInspector.
globalThis.WaffleLibraryDockUI = (() => {
  const K = () => globalThis.WaffleUIKit;
  const ROWS = () => globalThis.WaffleLibraryRows;
  const FACETS = () => globalThis.WaffleLibraryFacetsUI;
  const INSP = () => globalThis.WaffleLibraryInspector;

  // The Library tab: at a part, at a source, or as it was left.
  function openWorkspace(def, source) {
    const host = globalThis.WaffleNavHost, focusMoved = host.watchFocus();
    const go = view => host.afterWait(focusMoved, () => def ? view.reveal(def, source) : view.open({source: source?.id}));
    if (globalThis.WaffleLibraryView) go(WaffleLibraryView);
    else globalThis.WaffleLazy.need("WaffleLibraryView").then(go, e => host.info(e.message));
  }

  /** Review library updates for project defs: read each source entry, then WaffleLibraryDiff, while `current()` holds. */
  async function review(ctx, api, entries, {current, libs, done}) {
    if (!globalThis.WaffleLibraryDiff) { ctx.info?.("The library review is unavailable in this build."); return; }
    const p = ctx.currentProject ? ctx.currentProject() : ctx.project, rev = ctx.revision?.(), ready = [];
    const isCurrent = () => current() && rev === ctx.revision?.() && entries.every(e => {
      const live = libs().find(l => l.id === e.lib.id && l.kind === e.lib.kind);
      if (e.lib.kind === "group") return live?.revisionKeys?.get(e.src.id) === e.lib.revisionKeys?.get(e.src.id);
      return e.lib === live;
    });
    try {
      for (const e of entries) {
        if (!isCurrent()) return;
        const full = e.src.stub ? await globalThis.WaffleLibrarySources.load(e.lib, e.src.id) : e.src;
        if (!isCurrent()) return;
        if (!api.libraryStatus(e.def, [e.lib], p)?.same) ready.push({...e, src: full});
      }
      WaffleLibraryDiff.review(ctx, ready, {current: isCurrent, done});
    } catch (e) { if (current()) ctx.info?.(e.message); }
  }

  // Run a Library list keymap command (lazy.js LIST_COMMANDS) on `def` with the list's own
  // handlers: the dock's list and the Library tab's table share these keys.
  function listCommand(action, def, h) {
    if (action === "library-edit-symbol") h.edit(def.id, "schematic");
    else if (action === "library-edit-footprint") h.edit(def.id, "pcb");
    else if (action === "library-duplicate") h.duplicate(def);
    else if (action === "library-delete") h.remove(def);
  }
  /** Update placed parts of project `def`: older linked copies follow only when ticked (api.chooseCopies).
   *  `run(fn, message, touched)` applies the edit as the dock or the tab does; the report names retargets, rewires,
   *  stubs, cleared pin nets and pins left unconnected. The edit declares what updateParts reports it changed. */
  // The declaration of an edit that found nothing to change.
  const NOTHING = [{fields: []}];
  function updatePlaced(ctx, api, def, project, run) {
    const touched = [];
    const go = ids => run(() => {
      const r = api.updateParts(project(), def, {sources: ids, touched});
      ctx.info?.("Updated " + WaffleI18n.plural(r.parts, "part") + ": " + r.retargeted + " retargeted, " + WaffleI18n.plural(r.rewired, "wire end") + " followed moved pins, " + (r.stubs ? WaffleI18n.plural(r.stubs, "stub") + " kept connections, " : "") +
        WaffleI18n.plural(r.dropped, "stale pin net") + " cleared" + (r.disconnected.length ? " · ⚠ now unconnected: " + r.disconnected.slice(0, 8).join(", ") + (r.disconnected.length > 8 ? "…" : "") : "") + "." + (r.bodies.length ? " " + WaffleBoardEdit.lostBodies(r.bodies) : ""));
    }, undefined, () => touched.length ? touched : NOTHING, ctx);
    const older = api.similar(project(), def);
    if (!older.length) go([]); else api.chooseCopies(def, older, go);
  }

  // Shared Dock & Workspace controller helpers (reused by library-workspace.js).
  const allLibraries = api => [
    ...api.sourceStore.sources(),
    ...(globalThis.WaffleLibrarySources?.libraries() || []),
    ...(globalThis.WaffleGroupLocal?.libraries() || [])
  ];

  function addLibraryMenu(getCtx, api, {getLib, selectSource, render}) {
    return () => {
      const ctx = getCtx(), lib = getLib();
      return [
        {label: "Open library file…", run: () => api.openLibraryFile(ctx).then(opened => { if (opened) selectSource(opened.id); })},
        {label: "Add library folder…", run: () => api.folderUI(u => u.addFolder(ctx, {started: selectSource, done: () => render()}))},
        {label: "Import library files…", run: () => api.folderUI(u => u.importFiles(ctx, {started: selectSource, done: selectSource}))},
        {label: "Import Altium DbLib…", run: () => globalThis.WaffleLazy?.need?.("WaffleLibraryImportDbLib")?.then(d => d?.openDialog?.(ctx, {done: () => render()})).catch(e => ctx.info?.(e?.message || "Database library importer could not load."))},
        {label: "Group library…", run: () => api.groupUI(u => u.dialog(ctx, lib?.kind === "group" ? lib.id : null, {onChoose: id => { if (id) selectSource(id); else render(); }}))},
        "-",
        {label: "Add components to a library…", run: () => WaffleNavHost.act("library-harvest")},
        {label: "Get KiCad libraries…", run: () => api.folderUI(u => u.getKiCad(ctx, {started: selectSource, done: () => render()}))},
        {label: "Library sources…", run: () => api.manageLibraries(ctx, () => render())}
      ];
    };
  }

  function renderUpdateNotice(slot, {lib, project, statusOf, reviewUpdates}) {
    const k = K(), focusStop = slot.contains(document.activeElement) && document.activeElement?.tagName === "BUTTON";
    slot.replaceChildren();
    slot.hidden = true;
    if (lib) {
      if (lib.kind === "folder") globalThis.WaffleLibrarySourcesUI?.sourceNotice(slot, lib, focusStop);
      return;
    }
    const due = project.library.filter(d => !d.mirrorOf && ["update", "diverged"].includes(statusOf(d)?.state));
    if (!due.length) return;
    slot.hidden = false;
    slot.append(k.notice({
      tone: "warning", live: true,
      text: due.length + " component" + (due.length === 1 ? " has a library update" : "s have library updates"),
      actions: [k.button("Review…", {size: "sm", run: () => reviewUpdates(due.map(d => { const s = statusOf(d); return {def: d, lib: s.lib, src: s.src}; }))})]
    }));
  }

  function createActions({getCtx, api, project, currentKind, getLib, getLibs, getDef, setSelected, guard, render, asTab = false}) {
    const LIBRARY = defs => () => [{fields: true}, {library: defs()}];
    function run(fn, message, touched, ctx = getCtx()) {
      try {
        if (ctx.edit(fn, undefined, touched) === false) return;
        if (message) ctx.info?.(typeof message === "function" ? message() : message);
        render();
      } catch (e) { ctx.info?.(e.message); }
    }
    function replace(id, change, message) {
      const touched = [];
      run(() => {
        const live = project().library.find(d => d.id === id);
        if (!live) return;
        const next = JSON.parse(JSON.stringify(live));
        change(next);
        api.replaceDef(project(), next, {touched});
      }, message, () => touched.length ? touched : NOTHING);
    }
    function setLifecycle(def, next) {
      const S = globalThis.WaffleLibraryStore, ctx = getCtx();
      try {
        const live = project().library.find(d => d.id === def.id);
        if (!live) return false;
        const check = S?.canTransition ? S.canTransition(live, next, {project: project()}) : {ok: true, state: next, warnings: []};
        if (!check.ok) { ctx.info?.(check.errors[0]); return false; }
        if (ctx.edit(() => { if (S?.setLifecycle) S.setLifecycle(live, next); else live.state = next; }, undefined, [{library: [live]}]) === false) return false;
        const label = (S?.LIFECYCLE_LABELS?.[next]) || next;
        ctx.info?.(live.name + " marked " + label + (check.warnings?.length ? " (" + check.warnings[0] + ")" : ""));
        render();
        return true;
      } catch (e) { ctx.info?.(e.message); return false; }
    }
    const kindFor = def => currentKind() === "pcb" && def.footprint ? "pcb" : def.symbol ? "schematic" : "pcb";
    const place = (def, kind) => ROWS().place(getCtx(), def, kind);
    function ensureFromSource(lib, def) {
      if (def.stub) {
        const current = guard(lib, true);
        globalThis.WaffleLibrarySources.load(lib, def.id).then(full => { if (current()) ensureFromSource(lib, full); }, e => { if (current()) getCtx().info?.(e.message); });
        return null;
      }
      const p = project(), linked = p.library.find(d => api.linksEntry(lib, d.libraryRef, def.id));
      if (linked) return linked;
      let added;
      run(() => { added = api.addComponent(lib, def, p); }, () => [def.name + " added to the project from " + lib.name, added.said].filter(Boolean).join(". "), LIBRARY(() => [added.def]));
      return added?.def;
    }
    function placeFromSource(lib, def, kind) {
      if (!ROWS().lifecycleInfo(def).placeable) { getCtx().info?.(ROWS().obsoleteMsg(def)); return; }
      if (def.stub) {
        const current = guard(lib, true);
        globalThis.WaffleLibrarySources.load(lib, def.id).then(full => { if (current()) placeFromSource(lib, full, kind); }, e => { if (current()) getCtx().info?.(e.message); });
        return;
      }
      if (!Waffle.geometries(def, kind)) return;
      const exact = ensureFromSource(lib, def);
      if (exact) place(exact, kind);
    }
    const placeEntry = (lib, def, kind = kindFor(def)) => (lib ? placeFromSource(lib, def, kind) : place(def, kind));
    function editSelected(id, kind) {
      if (getLib()) return;
      const def = getDef(id);
      if (def) (kind === "pcb" || (!kind && !def.symbol && def.footprint) ? api.openFootprintEditor : api.openSymbolEditor)(getCtx(), def, asTab ? {asTab: true} : undefined);
    }
    const duplicate = def => { let copy; run(() => { copy = api.duplicate(project(), def); setSelected(copy.id); }, "Duplicated " + def.name, LIBRARY(() => [copy])); };
    function remove(def) {
      let gone = [];
      try { run(() => { gone = api.remove(project(), def.id); }, def.name + " deleted", LIBRARY(() => gone)); setSelected(null); }
      catch (e) { getCtx().info?.(e.message); }
    }
    const reviewUpdates = entries => review(getCtx(), api, entries, {current: guard(null), libs: getLibs, done: () => render()});
    return {replace, run, LIBRARY, setLifecycle, kindFor, placeEntry, place, editSelected, duplicate, remove, ensureFromSource, placeFromSource, reviewUpdates, listCommands: {edit: editSelected, duplicate, remove}};
  }

  function renderDetailPane(host, {ctx, api, project, kind, lib, libraries, selectedId, getRowDef, detailState, loadGuard, onDetailReady, onRender, setSelected, actions, family, extra, emptySourceText, emptyProjectText, emptyTitle, showGroupButton = false}) {
    const k = K(), el = k.el, p = project();
    if (lib) {
      const rowDef = selectedId && getRowDef(selectedId);
      const def = detailState.detailBody?.row === rowDef && detailState.detailBody.lib === lib ? detailState.detailBody.def : rowDef;
      if (!def) {
        INSP().render(host, {
          def: null, emptyText: emptySourceText,
          beforeEmpty: hostNode => {
            const title = el("div", "lib-detail-title");
            title.append(el("strong", null, lib.name), el("small", null, (lib.kind === "group" ? "Local group copy" : lib.path || "library file") + " · " + lib.defs.length.toLocaleString("en") + (lib.defs.length === 1 ? " component" : " components")));
            hostNode.append(title);
            if (showGroupButton && lib.kind === "group") {
              hostNode.append(k.button("Group library…", {size: "sm", run: () => api.groupUI(u => u.dialog(ctx, lib.id))}));
            }
            if (lib.kind === "folder") api.folderUI(u => u.folderDetail(ctx, hostNode, lib, {done: onRender}));
          }
        });
        return;
      }
      if (def.stub) {
        INSP().render(host, {def, lib});
        if (detailState.detailRead?.row !== rowDef || detailState.detailRead.lib !== lib) {
          const current = loadGuard(lib), req = detailState.detailRead = {row: rowDef, lib};
          globalThis.WaffleLibrarySources.load(lib, def.id).then(full => {
            if (detailState.detailRead !== req || !current()) return;
            detailState.detailRead = null; detailState.detailBody = {row: rowDef, lib, def: full}; onDetailReady();
          }, e => {
            if (detailState.detailRead !== req || !current()) return;
            detailState.detailRead = null; host.replaceChildren(k.notice({tone: "danger", text: e.message}));
          });
        }
        return;
      }
      const linked = p.library.filter(d => api.linksEntry(lib, d.libraryRef, def.id));
      let sourceDiffCount = 0;
      if (linked[0]) {
        const changes = api.diffDefs(linked[0], def);
        if (!changes.length && !api.libraryStatus(linked[0], [lib], p)?.same) changes.push("Component metadata changed");
        sourceDiffCount = changes.length;
      }
      INSP().render(host, {
        def, lib, project: p, facts: api.facts(def), family: family?.(def),
        linked, sourceDiffCount, currentKind: kind, ...extra,
        actions: {
          place: knd => actions.placeFromSource(lib, def, knd),
          addToProject: () => actions.ensureFromSource(lib, def),
          reviewUpdate: () => actions.reviewUpdates([{def: linked[0], lib, src: def}])
        }
      });
      return;
    }

    const def = selectedId && getRowDef(selectedId);
    if (!def) { INSP().render(host, {def: null, emptyTitle, emptyText: emptyProjectText}); return; }
    const status = api.libraryStatus(def, libraries, p);
    INSP().render(host, {
      def, project: p, facts: api.facts(def), used: api.usage(p, def.id),
      validation: api.cachedValidate(def), family: family?.(def),
      status, statusText: status ? api.stateText(status.missing ? {state: "missing", ref: def.libraryRef} : status) : null,
      statusLabel: api.stateLabel(status), statusTone: status ? api.STATE_TONE[status.state] : null,
      currentKind: kind, ...extra,
      onReviewUpdate: status?.src && !status.same ? () => actions.reviewUpdates([{def, lib: status.lib, src: status.src}]) : null,
      onChangeLifecycle: next => actions.setLifecycle(def, next),
      actions: {
        place: knd => actions.place(def, knd),
        editSymbol: () => actions.editSelected(def.id, "schematic"),
        editFootprint: () => actions.editSelected(def.id, "pcb"),
        openWizard: () => api.openWizard(ctx, def),
        addFootprint: () => { const live = project().library.find(d => d.id === def.id); if (live) api.addAlternateFootprintDialog?.(ctx, live, onRender); },
        setActiveFootprint: name => actions.replace(def.id, next => globalThis.WaffleLibraryStore.setActiveFootprint(next, name), def.name + " default footprint set to " + name),
        removeFootprint: name => actions.replace(def.id, next => globalThis.WaffleLibraryStore.removeFootprint(next, name), "Removed footprint " + name + " from " + def.name),
        attachPackage: globalThis.WaffleLibraryFamiliesUI ? variant => {
          const live = project().library.find(d => d.id === def.id);
          if (live) WaffleLibraryFamiliesUI.attach(ctx, live, {variant, done: id => { setSelected(id); onRender(); }});
        } : null,
        manageFamily: globalThis.WaffleLibraryFamiliesUI ? () => WaffleLibraryFamiliesUI.manage(ctx, {initial: def.id, done: id => { setSelected(id); onRender(); }}) : null,
        duplicate: () => actions.duplicate(def),
        updateParts: () => updatePlaced(ctx, api, def, project, actions.run),
        reviewUpdate: () => status?.src && actions.reviewUpdates([{def, lib: status.lib, src: status.src}]),
        saveToLibrary: () => api.saveToLibraryDialog(ctx, def, onRender),
        saveToFolder: (globalThis.WaffleHost?.chooseLibraryFolder || globalThis.showDirectoryPicker) ? () => api.folderUI(u => u.saveToFolder(ctx, def, onRender)) : null,
        remove: () => actions.remove(def)
      }
    });
  }

  function mount(ctx, api) {
    const k = K(), el = k.el;
    const N = globalThis.WaffleNavHost;
    const project = () => ctx.currentProject ? ctx.currentProject() : ctx.project;
    let needsRender = true;
    const P = {
      // Actions can start before the dock repaints after navigation. Replace
      // the command on access so pending dialogs keep their original guard.
      get ctx() {
        if (ctx.isCurrent && !ctx.isCurrent() && N.project() === project()) {
          ctx = Object.defineProperties({...ctx}, Object.getOwnPropertyDescriptors(Object.assign(WaffleProjectSession.command(N), {folderProject: N.folderProject()})));
          needsRender = true;
        }
        return ctx;
      },
      set ctx(next) { ctx = next; },
      node: null, selected: null, filter: "all", source: "project", pinsOpen: false, lastRevision: -1, lastLibrary: null
    };
    const host = document.getElementById("properties") || document.body;
    const node = el("section", "panel panel-library");
    node.setAttribute("aria-label", "Library");

    // Dock heading (.pane-heading is adopted by WaffleDock; hidden when the dock tab bar shows).
    const head = el("header", "pane-heading");
    head.append(el("h2", null, "Library"));
    const close = k.closeButton(() => api.togglePanel(P.ctx, false), "Close the library panel");
    close.classList.add("lib-panel-close");
    head.append(close);

    // Source bar: pure-data source select + "+" Add library menu + open-tab button + "⋯" Library commands menu.
    const sourceBar = el("div", "lib-source-bar");
    const sourceSel = k.select([], {label: "Library source"});
    sourceSel.classList.add("lib-source");
    const addBtn = k.iconButton("plus", "Add library");
    const openTabBtn = k.iconButton("book", "Open full library tab", {
      run: () => openWorkspace(P.selected ? currentDefinition(P.selected) : null, P.lib)
    });
    const moreBtn = k.iconButton("more", "Library commands");
    sourceBar.append(sourceSel, addBtn, openTabBtn, moreBtn);

    const selectSource = id => { if (id && P.source !== id) { P.source = id; P.selected = null; } render(); };
    globalThis.WaffleNavCommon?.actionMenu?.(addBtn, addLibraryMenu(() => P.ctx, api, {getLib: () => P.lib, selectSource, render}));
    globalThis.WaffleNavCommon?.actionMenu?.(moreBtn, () => [
      {label: "Open library tab", run: () => P.ctx.act?.("library-workspace") || globalThis.WaffleNavHost?.act?.("library-workspace")},
      "-",
      // `action` shows the command's key from WaffleKeymap; `run` opens it with this panel's context.
      {label: "New symbol…", action: "symbol-editor", run: () => api.openSymbolEditor(P.ctx, null)},
      {label: "New footprint…", run: () => api.openFootprintEditor(P.ctx, null)},
      {label: "IPC footprint wizard…", action: "footprint-wizard", run: () => api.openWizard(P.ctx)},
      {label: "Symbol wizard…", run: () => globalThis.WaffleNavHost?.act?.("symbol-wizard")},
      "-",
      {label: "Manage families…", enabled: !P.lib, run: () => manageFamilies(P.source === "project" ? P.selected : null)},
      {label: "Check library…", run: () => api.checkLibrary(P.ctx, P.lib)},
      {label: "Component library…", action: "library-catalogue", run: () => P.ctx.showCatalogue()}
    ]);

    const noticeSlot = el("div", "lib-notice-slot");
    noticeSlot.hidden = true;

    const searchWrap = k.search({
      placeholder: "Search the library",
      label: "Search the library",
      onInput: () => { cancelIntent(); P.selected = null; render("results"); }
    });
    const search = searchWrap.input;
    search.spellcheck = false;

    // Type filter chips + "Filters" popover trigger.
    const filterButtons = [];
    for (const [fk, label] of [["all", "All"], ["symbol", "Symbols"], ["footprint", "Footprints"], ["used", "Placed"], ["unused", "Unused"], ["issues", "Issues"]]) {
      const b = k.chip(label, {
        pressed: fk === P.filter,
        onToggle: () => { P.filter = fk; P.selected = null; render(); }
      });
      b.dataset.filter = fk;
      filterButtons.push(b);
    }
    const facetBtn = el("button", "ui-chip lib-facet-trigger");
    facetBtn.type = "button";
    facetBtn.setAttribute("aria-pressed", "false");
    facetBtn.setAttribute("aria-expanded", "false");
    facetBtn.append(k.icon("filter"), el("span", "ui-chip-label", "Filters"));
    const facetBadge = k.count(0, {tone: "accent"});
    facetBadge.hidden = true;
    facetBtn.append(facetBadge);
    facetBtn.addEventListener("click", () => {
      FACETS()?.togglePopover(facetBtn, {
        key: "panel",
        getCounts: () => P.lastCounts || {},
        onChange: () => { P.selected = null; render(); }
      });
    });
    const chips = k.chips([...filterButtons, facetBtn], "Filter components");

    const gateBar = el("div", "lib-gate");
    gateBar.hidden = true;

    // Vertical list-detail split using shared .ui-split[data-orientation=vertical] + K.splitter.
    const split = el("div", "ui-split lib-split");
    split.dataset.orientation = "vertical";
    const listWrap = el("div", "lib-list-pane pane-scroll");
    const list = k.list([], {role: "tree", label: "Library components"});
    list.classList.add("lib-list");
    list.tabIndex = 0;
    listWrap.append(list);

    let detailPct = 42;
    const splitter = k.splitter({
      orientation: "horizontal",
      label: "Resize component detail",
      onResize: delta => {
        const h = split.getBoundingClientRect().height || 400;
        detailPct = Math.max(20, Math.min(72, detailPct - (delta / h) * 100));
        split.style.setProperty("--ui-split-detail", detailPct.toFixed(1) + "%");
        ROWS().splitterValue(splitter, detailPct, 20, 72);
      }
    });
    ROWS().splitterValue(splitter, detailPct, 20, 72);
    const detail = el("div", "lib-detail pane-scroll");
    split.append(listWrap, splitter, detail);

    const body = el("div", "lib-panel-body");
    body.append(sourceBar, noticeSlot, searchWrap, chips, gateBar, split);
    node.append(head, body);

    const components = host.querySelector(".panel-components");
    if (components) components.after(node); else host.append(node);
    P.node = node;

    const visible = () => node.isConnected && !node.hidden && document.visibilityState !== "hidden" &&
      globalThis.WafflePower?.visible?.() !== false &&
      (node.checkVisibility?.() ?? (!node.closest("[hidden], .dock-inactive") && (node.getClientRects?.().length ?? 1) > 0));
    let checkTimer = 0, tick = 0, showing = false, focusOnShow = false, intent = 0;

    function cancelIntent() { intent++; P.detailRead = null; P.detailBody = null; }
    function guard(lib, placement = false) {
      const token = intent, owner = project(), rev = P.ctx.revision?.(), nav = globalThis.WaffleNavHost;
      const doc = nav?.doc?.() || P.ctx.doc, selected = P.selected, source = P.source;
      const camera = () => JSON.stringify(nav?.view?.()?.camera?.());
      const before = placement && camera();
      return () => token === intent && visible() && project() === owner && P.source === source && P.selected === selected &&
        (!lib || P.lib === lib || source === "project") &&
        (lib?.kind !== "folder" || globalThis.WaffleLibrarySources?.library(lib.folder) === lib) &&
        (!placement || rev === P.ctx.revision?.() && doc === (nav?.doc?.() || P.ctx.doc) && before === camera());
    }

    function markSelected(row) {
      const selected = row.dataset.def === P.selected;
      if (row.getAttribute("aria-selected") !== String(selected)) {
        row.setAttribute("aria-selected", String(selected));
        row.tabIndex = selected ? 0 : -1;
      }
    }
    function select(id, row = null) {
      if (P.selected === id) return;
      const previous = list.querySelector('.lib-row[aria-selected="true"]');
      cancelIntent(); P.selected = id; P.pinsOpen = false;
      if (previous) markSelected(previous);
      if (row) markSelected(row);
      render("selection");
    }

    const libs = () => allLibraries(api);

    function renderSources(listSources) {
      if (P.source !== "project" && !listSources.some(l => l.id === P.source)) {
        P.source = listSources.find(l => l.folder && l.folder === P.lib?.folder)?.id || "project";
      }
      const count = project().library.filter(d => !d.mirrorOf).length;
      const signature = JSON.stringify([count, ...listSources.map(l => [l.id, l.name, l.kind, l.defs.length, !!l.modified])]);
      if (P.sourceMenu === signature) { sourceSel.value = P.source; return; }
      P.sourceMenu = signature;
      sourceSel.replaceChildren(new Option("This project (" + count + ")", "project"));
      for (const l of listSources) {
        sourceSel.add(new Option(
          l.name + " (" + l.defs.length + ")" + (l.kind === "folder" ? " · folder" : l.kind === "group" ? " · group" : "") + (l.modified ? " •" : ""),
          l.id
        ));
      }
      sourceSel.value = P.source;
    }

    sourceSel.onchange = () => {
      cancelIntent();
      P.source = sourceSel.value;
      P.selected = null;
      render();
      if (P.lib?.unopened) api.folderUI(u => u.restore([P.lib.folder]));
    };

    const undo = () => globalThis.WaffleJournal;
    const versions = p => undo()?.documentVersions?.(p.documents[0], p);

    function placements(p, v) {
      const old = P.placements, U = undo();
      const reuse = old && old.project === p && v && old.v && v.floor === old.v.floor;
      if (reuse && v.assembly === old.v.assembly && v.library === old.v.library && v.project === old.v.project) {
        old.v = v; return old;
      }
      const byDoc = reuse ? old.byDoc : new Map(), direct = reuse ? old.direct : new Map();
      const bump = (id, n) => { if (id) direct.set(id, (direct.get(id) || 0) + n); };
      for (const doc of p.documents) {
        let parts = byDoc.get(doc);
        const diff = reuse && parts && U.recordedChanges(doc, old.v.seq);
        if (diff?.ids) {
          for (const id of diff.ids) {
            const before = parts.get(id), item = diff.items.get(id), after = item?.kind === "part" ? item.def : null;
            if (before === after) continue;
            if (before) { bump(before, -1); parts.delete(id); }
            if (after) { bump(after, 1); parts.set(id, after); }
          }
        } else {
          if (parts) for (const id of parts.values()) bump(id, -1);
          byDoc.set(doc, parts = new Map());
          for (const item of doc.items) if (item.kind === "part") { bump(item.def, 1); parts.set(item.id, item.def); }
        }
      }
      const counts = new Map(direct);
      for (const def of p.library) if (def.mirrorOf && direct.get(def.id)) counts.set(def.mirrorOf, (counts.get(def.mirrorOf) || 0) + direct.get(def.id));
      const used = new Set([...counts].filter(([, n]) => n).map(([id]) => id));
      for (const variant of Array.isArray(p.variants) ? p.variants : []) for (const value of Object.values(variant.parts || {})) if (value?.alternate?.def) used.add(value.alternate.def);
      return P.placements = {project: p, v, byDoc, direct, counts, used};
    }

    function filtered(owner, members) {
      const lib = owner.defs || owner.library, C = globalThis.WaffleCatalogue, fk = P.filter, p = project();
      const usedSourceIds = P.lib && (fk === "used" || fk === "unused")
        ? new Set(p.library.filter(d => api.sameLibrary(P.lib, d.libraryRef) && P.placements.used.has(d.id)).map(d => api.sourceEntry(P.lib, d.libraryRef)?.id || d.libraryRef.id))
        : null;
      const accept = ({
        symbol: d => !!d.symbol,
        footprint: d => !!d.footprint,
        used: d => usedSourceIds ? usedSourceIds.has(d.id) : P.placements.used.has(d.id),
        unused: d => usedSourceIds ? !usedSourceIds.has(d.id) : !P.placements.used.has(d.id),
        issues: d => { if (d.stub) return false; const v = api.cachedValidate(d); return !v.ok || v.warnings.length; }
      })[fk];
      let res;
      if (C && owner.search) {
        const st = C.state("panel");
        res = C.queryPrepared(lib, owner.search, search.value, {accept, state: st.facets, limit: 400, counts: true});
      } else {
        let defs = C ? lib : search.value.trim() ? api.search(lib, search.value) : lib.filter(d => !d.mirrorOf);
        if (accept) defs = defs.filter(accept);
        if (!C) {
          globalThis.WaffleLazy?.need("WaffleCatalogue").then(() => { if (!node.hidden && node.isConnected) render(); }, () => {});
          return {items: members?.size ? [] : defs, matching: members?.size ? 0 : defs.length, counts: {}};
        }
        const placed = P.placements.used;
        res = C.query(defs, search.value, {ids: new Set(lib.map(d => d.id)), keep: d => !P.lib && placed.has(d.id), state: C.state("panel").facets, members});
      }
      P.lastCounts = res.counts || {};
      const activeFacets = FACETS()?.activeCount("panel") || 0;
      if (P.activeFacets !== activeFacets) {
        P.activeFacets = activeFacets;
        facetBtn.setAttribute("aria-pressed", String(activeFacets > 0));
        facetBadge.textContent = String(activeFacets);
        facetBadge.hidden = !activeFacets;
      }
      return {items: res.items, matching: res.matching ?? res.items.length};
    }

    function statusOf(def) {
      if (!def.libraryRef || !P.libraries) return null;
      const version = undo()?.definitionVersion?.(def);
      const lib = P.libraries.find(l => l.id === def.libraryRef.library && (!def.libraryRef.groupRevision || l.kind === "group"));
      const source = lib ? api.sourceEntry(lib, def.libraryRef) : null;
      const key = lib?.kind === "group" ? lib.revisionKeys.get(def.libraryRef.id) : source;
      const cache = P.statusCache ||= new WeakMap(), old = version != null ? cache.get(def) : null;
      if (old && old.version === version && old.key === key && old.lib === lib && (lib || old.registry === P.libraries)) return old.result;
      const s = api.libraryStatus(def, P.libraries, project());
      const result = !s || s.pending || s.state === "current" ? null : s.missing ? {state: "missing", ref: def.libraryRef} : s;
      if (version != null) cache.set(def, {version, lib, key, registry: P.libraries, result});
      return result;
    }

    function buildRow(original, variant, depth = 0) {
      const def = P.shown.get(original.id) || original;
      const used = P.lib ? 0 : P.placements.counts.get(def.id) || 0;
      const version = undo()?.definitionVersion?.(def);
      const state = P.lib ? null : statusOf(def);
      const status = state ? api.stateText(state) : "";
      const lifecycle = ROWS().lifecycleInfo(def).state;
      const errors = !def.stub && (def.footprint || def.symbol) ? api.cachedValidate(def).errors.length : 0;
      const prior = P.rows.get(def.id);
      if (version != null && prior && prior.def === def && prior.version === version && prior.used === used && prior.status === status && prior.lifecycle === lifecycle && prior.errors === errors && prior.depth === depth) {
        markSelected(prior.node);
        return prior.node;
      }
      const r = ROWS().componentRow({
        def,
        facts: api.facts(def),
        used,
        issues: errors,
        status: state,
        statusMark: state ? api.STATE_MARK[state.state] : null,
        statusTone: state ? api.STATE_TONE[state.state] : null,
        statusText: status,
        variant,
        depth,
        selected: def.id === P.selected,
        onSelect: (d, nodeRow) => select(d.id, nodeRow),
        onActivate: d => placeSelected(d.id),
        onPointerDown: (e, d, nodeRow) => ROWS().startDragPlace(e, {
          def: d, lib: P.lib, row: nodeRow,
          onSelect: (dd, rr) => select(dd.id, rr),
          placeEntry, currentKind, info: m => P.ctx.info?.(m)
        })
      });
      P.rows.set(def.id, {node: r, def, version, status, lifecycle, used, errors, variant, depth});
      return r;
    }

    const renderNotice = () => renderUpdateNotice(noticeSlot, {lib: P.lib, project: project(), statusOf, reviewUpdates: actions.reviewUpdates});

    function render(update = "all") {
      if (!visible()) { needsRender = true; return; }
      const p = project(), revision = P.ctx.revision?.() ?? 0;
      const refresh = update === "all" || needsRender || P.lastProject !== p || P.lastLibrary !== p.library || P.lastRevision !== revision;
      if (refresh) {
        if (P.lastProject !== p) { cancelIntent(); P.lastProject = p; P.selected = null; }
        needsRender = false; P.lastRevision = revision; P.lastLibrary = p.library;
        P.versions = versions(p); P.familyVersion = undo()?.familyVersion?.(); placements(p, P.versions);
        const sources = libs();
        if (!P.libraries || sources.length !== P.libraries.length || sources.some((s, i) => s !== P.libraries[i])) P.libraries = sources;
        renderSources(P.libraries);
        P.lib = P.source === "project" ? null : P.libraries.find(l => l.id === P.source) || null;
        const owner = P.lib || p;
        P.members = owner.search?.members || globalThis.WaffleComponentFamilies?.memberships(owner);
        for (const b of filterButtons) b.setAttribute("aria-pressed", String(b.dataset.filter === P.filter));
      }
      if (refresh || update === "results") {
        const owner = P.lib || p;
        const {items: defs, matching} = filtered(owner, P.members);
        const searching = !!search.value.trim(), count = matching ? String(matching) : searching ? "0" : "";
        if (P.searchCount !== count) { P.searchCount = count; searchWrap.setCount(count); }
        const shown = defs.slice(0, 400);
        if (P.selected && !shown.some(d => d.id === P.selected)) P.selected = null;
        const C = globalThis.WaffleCatalogue;
        const treeKey = JSON.stringify([P.source, !!C, searching, matching, shown.map(d => {
          const m = P.members?.get(d.id), rec = C?.record(d);
          return [d.id, rec?.group, rec?.cat, m?.id, m?.name, m?.part, m ? d.footprint?.name : null];
        })]);
        P.shown = new Map(shown.map(d => [d.id, d]));
        if (P.treeKey === treeKey && P.treeProject === p) {
          for (const [id, prior] of P.rows) {
            const targetDef = P.shown.get(id);
            if (!targetDef) continue;
            const next = buildRow(targetDef, prior.variant, prior.depth);
            if (next !== prior.node) {
              const focused = document.activeElement === prior.node;
              prior.node.replaceWith(next);
              if (focused) next.focus({preventScroll: true});
            }
          }
        } else {
          const choice = [P.source, P.filter, search.value].join("\0");
          const motion = P.treeProject === p && P.treeChoice === choice && !P.lib?.scan && !searching
            ? globalThis.WaffleSpatialMotion : null;
          const rebuild = () => {
            P.treeKey = treeKey; P.treeProject = p; P.rows = new Map(); list.replaceChildren();
            if (shown.length) {
              ROWS().componentTree(list, shown, buildRow, {
                key: "panel", scope: p, source: P.source, owner, members: P.members,
                reveal: P.selected, open: searching, onGroup: () => select(null)
              });
            }
            if (matching > 400) {
              list.append(k.statusLine((matching - 400) + " more — refine search or open the full Library tab."));
            }
            if (!defs.length) {
              const hasAny = (P.lib?.defs || p.library).length > 0;
              const clearAction = hasAny && (searching || P.filter !== "all" || FACETS()?.activeCount("panel"))
                ? [k.button("Clear filters", {variant: "quiet", size: "sm", run: () => {
                    search.value = ""; P.filter = "all"; globalThis.WaffleCatalogue?.clearFacets?.("panel"); render();
                  }})]
                : [];
              list.append(k.empty({
                text: P.lib?.scan ? "More components will appear as indexing continues." :
                  !C && P.members?.size ? "Loading component library…" :
                  hasAny ? "No matching components." : "The library is empty.",
                actions: clearAction
              }));
            }
          };
          if (motion) motion.layout(list, ".lib-row[data-def]", r => r.dataset.def, rebuild); else rebuild();
          P.treeChoice = choice;
        }
      }
      if (refresh) renderNotice();
      if (refresh || update === "selection" || P.detailSelection !== P.selected) renderDetail();
      const selected = (P.ctx.selection?.() || []).join(",");
      if (refresh || selected !== P.lastSel) { P.lastSel = selected; renderGate(); }
    }

    function renderDetail() {
      P.detailSelection = P.selected;
      renderDetailPane(detail, {
        ctx: P.ctx, api, project, kind: currentKind(), lib: P.lib, libraries: P.libraries,
        selectedId: P.selected, getRowDef: currentDefinition, detailState: P, loadGuard: guard,
        onDetailReady: renderDetail, onRender: () => render(), setSelected: id => { P.selected = id; },
        actions, family: def => P.members?.get(def.id), showGroupButton: true,
        emptySourceText: "Select a library component to add it to the project or place it.", emptyTitle: "No component selected",
        extra: {pinsOpen: P.pinsOpen, onTogglePins: () => { P.pinsOpen = !P.pinsOpen; renderDetail(); }}
      });
    }

    function renderGate() {
      gateBar.replaceChildren(); gateBar.hidden = true;
      const ids = P.ctx.selection?.() || [];
      if (ids.length !== 1) return;
      const p = project();
      let item = null, owner = null;
      for (const d of p.documents) { item = d.items.find(i => i.id === ids[0]); if (item) { owner = d; break; } }
      const def = item?.kind === "part" && p.library.find(d => d.id === item.def);
      const sym = def?.symbol, modes = INSP().displayModesOf(sym);
      if (!sym || !((sym.parts || 1) > 1 || modes.length > 1)) return;
      gateBar.hidden = false;
      gateBar.append(el("span", null, item.ref + ((sym.parts || 1) > 1 ? " gate" : " view")));
      if ((sym.parts || 1) > 1) for (let g = 1; g <= sym.parts; g++) {
        gateBar.append(k.chip(String.fromCharCode(64 + g), {
          pressed: (item.unit || item.part || 1) === g,
          onToggle: () => actions.run(() => { item.unit = g; delete item.part; }, item.ref + " now shows gate " + String.fromCharCode(64 + g), [{doc: owner, items: [item]}])
        }));
      }
      if (modes.length > 1) {
        const curMode = Number.isInteger(item.displayMode) && item.displayMode >= 0 ? item.displayMode : (item.alt ? 1 : 0);
        modes.forEach((mName, mi) => {
          gateBar.append(k.chip(mName, {
            pressed: curMode === mi,
            onToggle: () => actions.run(() => {
              if (mi === 0) { delete item.displayMode; delete item.alt; }
              else if (mi === 1) { item.displayMode = 1; item.alt = true; }
              else { item.displayMode = mi; delete item.alt; }
            }, item.ref + " display mode: " + mName, [{doc: owner, items: [item]}])
          }));
        });
      }
    }

    function currentDefinition(id) {
      const p = project();
      if (P.lib) return api.sourceEntry(P.lib, {id});
      return N?.project?.() === p ? N.defs().get(id) : p.library.find(d => d.id === id);
    }
    const documentKind = () => P.ctx.documentKind?.() || P.ctx.doc?.kind || "schematic";
    const currentKind = () => documentKind() === "pcb" ? "pcb" : "schematic";
    const actions = createActions({
      getCtx: () => P.ctx, api, project, currentKind, getLib: () => P.lib, getLibs: libs,
      getDef: currentDefinition, setSelected: id => { P.selected = id; }, guard, render: () => render()
    });
    const {placeEntry, listCommands} = actions;
    function placeSelected(id, kind) {
      const def = currentDefinition(id);
      if (def) placeEntry(P.lib, def, kind);
    }
    function manageFamilies(initial) {
      globalThis.WaffleLibraryFamiliesUI?.manage(P.ctx, {initial, done: id => { P.selected = id; render(); }});
    }

    let hintsKind;
    function updateToolHints() {
      hintsKind = documentKind();
      api.ui.shortcut(close, "Close the library panel", WaffleKeymap.hintKey("library-panel", hintsKind), " from the design canvas");
    }
    const offKeys = WaffleKeymap.onChange(() => { if (visible()) updateToolHints(); });

    // Keyboard navigation & actions. The component keys are keymap commands with focus "library".
    const listKeys = {focus: "library", kind: "schematic"};
    node.addEventListener("keydown", e => {
      if (e.key === "Escape" && !FACETS()?.isOpen()) { cancelIntent(); select(null); return; }
      // Tab hops between a selected package row and the first detail action.
      if (e.key !== "Tab" || e.metaKey || e.ctrlKey || e.altKey) return;
      const first = detail.querySelector(".lib-detail-actions button:not(:disabled)");
      const selected = ROWS().visibleRows(list).find(r => r.dataset.def === P.selected && r.closest(".cat-family-packages"));
      if (!first || !selected) return;
      const [from, to] = e.shiftKey ? [first, selected] : [selected, first];
      if (e.target === from) { e.preventDefault(); to.focus(); }
    });
    list.addEventListener("keydown", e => {
      if (ROWS().handleTreeKey(e, list, {
        onSelectRow: row => select(row.dataset.def, row),
        onTopEscape: () => search.focus()
      })) return;
      if (e.target !== list && !e.target.matches(".lib-row")) return;
      const id = e.target.dataset.def || P.selected;
      if (!id) return;
      // The list itself acts on the selection only while its row is visible (not in a collapsed branch).
      if (e.target === list && !ROWS().visibleRows(list).some(r => r.dataset.def === id)) return;
      if (e.key === "Enter") { e.preventDefault(); placeSelected(id, currentKind()); return; }
      listKeys.kind = documentKind();
      const rec = WaffleKeymap.focusBinding(e, listKeys);
      if (rec) e.preventDefault();
      if (P.lib) {
        if (rec && !e.repeat) P.ctx.info?.("Library entries are read-only here. Add the component to the project to edit it.");
        return;
      }
      const def = currentDefinition(id);
      if (!def) return;
      if (rec && !e.repeat) listCommand(rec.command.action, def, listCommands);
    });
    search.addEventListener("keydown", e => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const first = ROWS().visibleRows(list)[0];
        if (first) { if (first.matches(".lib-row")) select(first.dataset.def, first); first.focus(); }
      }
    });

    function check(forceHints = false) {
      checkTimer = 0;
      if (!visible()) return;
      const rev = P.ctx.revision?.() ?? 0, p = project(), lib = p.library;
      const sel = (P.ctx.selection?.() || []).join(",");
      const contextChanged = hintsKind !== documentKind();
      if (forceHints || contextChanged) updateToolHints();
      const prev = P.versions, v = versions(p);
      const sameScope = prev && v && prev.floor === v.floor && prev.library === v.library && prev.assembly === v.assembly &&
        prev.project === v.project && P.familyVersion === undo()?.familyVersion?.();
      if (needsRender || p !== P.lastProject || lib !== P.lastLibrary || rev !== P.lastRevision && !sameScope) render();
      else {
        P.lastRevision = rev;
        if (v) P.versions = v;
        if (contextChanged) renderDetail();
        if (sel !== P.lastSel) { P.lastSel = sel; renderGate(); }
      }
    }
    function scheduleCheck() { if (showing && !node.hidden && !checkTimer) checkTimer = setTimeout(check, 0); }
    const offs = typeof N?.on === "function" ? ["change", "document", "selection"].map(t => N.on(t, scheduleCheck)) : null;

    function stop() {
      cancelIntent();
      FACETS()?.close();
      if (INSP().cancelPreview(detail)) needsRender = true;
      clearTimeout(checkTimer); checkTimer = 0;
      clearInterval(tick); tick = 0;
    }
    function visibilityChanged() {
      if (!node.isConnected) { dispose(); return; }
      const on = visible();
      if (on && !P.groupRestored) { P.groupRestored = true; api.restoreGroups(); }
      if (on !== showing) {
        showing = on;
        if (!on) { stop(); return; }
        api.folderUI(u => {
          if (!visible()) return;
          render();
          u.restore(P.lib?.folder ? [P.lib.folder] : project().library.map(d => d.libraryRef?.library).filter(Boolean));
        }, true);
        check(true);
        if (!offs) tick = setInterval(check, 500);
      }
      if (on && focusOnShow) { focusOnShow = false; search.focus(); }
    }

    const resize = globalThis.ResizeObserver && new ResizeObserver(visibilityChanged);
    resize?.observe(node);
    const offPower = globalThis.WafflePower?.onChange?.(visibilityChanged);
    document.addEventListener("visibilitychange", visibilityChanged);
    const sourceStorage = e => { if (e.key === api.SOURCES || e.key == null) render(); };
    globalThis.addEventListener?.("storage", sourceStorage);

    function dispose() {
      stop();
      resize?.disconnect(); offPower?.(); offKeys(); offs?.forEach(off => off?.()); P.folderSub?.(); P.groupSub?.();
      document.removeEventListener("visibilitychange", visibilityChanged);
      globalThis.removeEventListener?.("storage", sourceStorage);
    }

    P.reveal = (def, source) => {
      const {lib} = ROWS().revealSource("panel", def, source, {project: project(), libs: libs(), api});
      cancelIntent();
      P.source = lib?.id || "project"; P.filter = "all"; search.value = def.name || def.id;
      render(); select(def.id);
      list.querySelector('[aria-selected="true"]')?.scrollIntoView?.({block: "nearest"});
    };
    P.render = render; P.search = search; P.dispose = dispose;
    P.folderProgress = id => { if (P.lib?.folder === id && visible()) renderNotice(); };
    P.toggled = open => { focusOnShow = open && !WaffleNavHost.focusMoved(); visibilityChanged(); };
    P.focusSearch = () => { P.toggled(true); if (document.activeElement === search) search.select?.(); };
    api.mounted?.(P);
    visibilityChanged();
    return P;
  }

  return Object.freeze({mount, openWorkspace, review, updatePlaced, listCommand, allLibraries, addLibraryMenu, renderUpdateNotice, createActions, renderDetailPane});
})();
