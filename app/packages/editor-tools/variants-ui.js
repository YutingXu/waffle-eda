"use strict";
// The variant manager (Project › Variants…), the status bar's variant switcher and the canvas overlay that crosses out
// not-fitted parts. The variants themselves, the resolver and the overlay's drawing live in variants.js
// (WaffleVariants); app/lazy.js loads this file right after it in the page only.
//   WaffleVariantsUI.open(ctx) -> the dialog
globalThis.WaffleVariantsUI = (() => {
  const {list, find, current, resolve, compare, rows, create, duplicate, rename, remove, setActive, setParts, parseParams, formatParams,
    notFittedBoxes, paint, LIMIT, FIELDS, uniqueName, entryOf, natural, mayBeDnp} = globalThis.WaffleVariants;
  const {sameName} = globalThis.Waffle.variants, {clean} = globalThis.Waffle.partParameters;

  // ------------------------------------------------------------ UI
  const hasDOM = () => typeof document !== "undefined" && !!document.createElement;
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  let host = null, switcher = null, switchSig = "";

  function contextFrom(ctx) {
    const live = () => ctx?.currentProject?.() || host?.project?.() || ctx?.project;
    // touched: what the edit changes, for the undo journal; the variant list and the active variant unless said.
    const edit = (fn, touched = [FIELDS]) => Waffle.editOrThrow(typeof ctx?.edit === "function" ? ctx : host || {}, fn, undefined, touched);
    return {live, edit, info: m => (ctx?.info || host?.info)?.(m)};
  }
  function activate(c, id) {
    WaffleRevisionRecord.allow(() => c.edit(() => setActive(c.live(), id)), c.live()); // viewing a variant is not a design edit
    const v = current(c.live());
    c.info("Active variant: " + (v ? v.name : "base design (no variations)"));
    syncSwitcher(true);
    host?.invalidate?.();
  }

  // ---- Variant management dialog
  // Banded large at one height for both tabs. Assembly is a manager: the side list (its heading with a quiet +, a new
  // row named in place, each row's commands in its context menu) beside the detail of the selected variant. The bulk
  // part commands are footer utilities and the status says what is selected or what the last command did.
  async function open(ctx) {
    if (!hasDOM()) throw Error("The variant manager needs a window.");
    document.querySelector("dialog.variants-dialog[open]")?.close();
    const K = await WaffleLazy.need("WaffleUIKit");
    if (ctx?.isCurrent?.() === false) return;
    const c = contextFrom(ctx);
    const state = {
      tab: "assembly",
      selectedId: list(c.live())[0]?.id ?? null, // null = Base design
      selRows: new Set(),
      anchorRow: -1,
      query: "",
      modOnly: false,
      compareA: "@base",
      compareB: list(c.live())[0]?.id ?? "",
      diffOnly: false,
      panel: null,
      naming: false,
    };
    let d = null, message = "";

    // Assembly: the side list under its heading, and the selected variant's detail.
    // The side list chooses the variant the detail shows: a listbox of rows that cut a long name with an ellipsis (its
    // whole text is the row's tooltip), one tab stop; its arrow keys choose.
    const sideList = K.list([], {label: "Assembly variants", followFocus: true});
    sideList.classList.add("ui-manager-side-list");
    const plus = K.iconButton("plus", "New variant", {size: "sm", run: () => addVariant()});
    const side = el("div", null, "ui-manager-side");
    side.append(K.section("Variants", {quiet: true, actions: [plus]}, sideList));

    const detailTitle = el("span", "Base design", "ui-section-title"), detailMeta = el("span", "", "ui-split-meta");
    const barLeft = el("div", null, "vr-bar-left"); barLeft.append(detailTitle, detailMeta);
    const searchWrap = K.search({placeholder: "Filter designators", label: "Filter designators"}), search = searchWrap.input;
    const disposeQF = globalThis.WaffleLazy?.queryFilter?.(search, {domain: "parts", project: () => c.live(), onReady: () => paint_(), onAccept: () => { state.query = search.value; paint_(); }});
    const modChip = K.chip("Modified 0", {pressed: false, onToggle: () => { state.modOnly = !state.modOnly; state.selRows.clear(); paint_(); }});
    const makeActiveBtn = K.button("Make active", {run: () => { activate(c, state.selectedId); paint_(); }});
    const actionsBtn = K.menuButton("Actions", () => menuOf(state.selectedId));
    const mainBar = el("div", null, "ui-manager-bar");
    mainBar.append(barLeft, K.toolbar([searchWrap, modChip, makeActiveBtn, actionsBtn], {label: "Variant"}));
    const panel = el("div", null, "variants-panel"); panel.hidden = true;
    const tableWrap = el("div", null, "ui-manager-table-wrap");
    const main = el("div", null, "ui-manager-main");
    main.append(mainBar, panel, tableWrap);
    const split = el("div", null, "ui-split-manager");
    split.append(side, main);

    // Compare: its controls are the toolbar band, shown on this tab only.
    const cmpA = K.select([], {label: "Compare variant"}), cmpB = K.select([], {label: "With variant"});
    const diffRow = K.checkbox("Differences only"), diffOnly = diffRow.querySelector("input");

    // A variant's commands, in its row's context menu and the detail's Actions menu. The base design can only be made
    // active, so its row has a menu only while another variant is active.
    function menuOf(id) {
      const p = c.live(), v = find(p, id), isAct = (current(p)?.id ?? null) === id;
      const makeActive = {label: "Make active", enabled: !isAct, run: () => { activate(c, id); paint_(); }};
      return v ? [makeActive,
        {label: "Duplicate", run: () => run(pr => { const copy = duplicate(pr, v.id); state.selectedId = copy.id; state.selRows.clear(); return "Duplicated as " + copy.name + "."; })},
        {label: "Rename", run: () => renameVariant(v)},
        {label: "Edit description…", run: () => describeVariant(v)},
        "-",
        {label: "Delete", run: () => askDelete(v)},
      ] : isAct ? [] : [makeActive];
    }
    // Delete, from the row's menu or its bin: the variant is chosen and the detail asks to confirm.
    function askDelete(v) { state.selectedId = v.id; state.selRows.clear(); paint_(); showPanel("delete"); }
    const refused = (except, name) => name.length > LIMIT.name ? "Variant names are at most " + LIMIT.name + " characters."
      : list(c.live()).some(x => x.id !== except && sameName(x.name, name)) ? "There is already a variant called " + name + "." : "";
    async function addVariant() {
      const row = K.row({title: ""});
      sideList.append(row);
      state.naming = true;
      const name = await K.nameRow(row, {value: uniqueName(c.live(), "Variant " + (list(c.live()).length + 1)), label: "New variant name", validate: n => refused(null, n)});
      state.naming = false;
      if (name == null) { row.remove(); plus.focus(); return; }
      run(p => {
        const v = create(p, {name});
        state.selectedId = v.id; state.selRows.clear();
        if (!state.compareB) state.compareB = v.id;
        return "Added " + v.name + ".";
      });
      focusChosen();
    }
    // New rows take their tab stop from the list on the next microtask (K.list): focus the chosen one after it.
    const focusChosen = () => queueMicrotask(() => sideList.querySelector('[aria-selected="true"]')?.focus({preventScroll: true}));
    async function renameVariant(v) {
      const row = sideList.querySelector('[data-id="' + CSS.escape(v.id) + '"]');
      if (!row) return;
      state.naming = true;
      const name = await K.nameRow(row, {label: "Variant name", validate: n => refused(v.id, n)});
      state.naming = false;
      if (name != null && name !== v.name) run(p => { rename(p, v.id, {name}); return "Renamed to " + clean(name) + "."; });
    }

    // The description, the one value its small dialog asks for (no caption: the title names the variant). An empty
    // value clears it. It goes through rename(), as the name does.
    function describeVariant(v) {
      const text = el("textarea", null, "ui-field");
      text.rows = 4; text.maxLength = LIMIT.description; text.value = v.description || ""; text.setAttribute("aria-label", "Description");
      // Opened from the row's menu, the opener is gone when it closes: the keyboard goes back to the variant's row.
      const back = () => requestAnimationFrame(() => {
        if (d?.isConnected && !d.contains(document.activeElement)) sideList.querySelector('[data-id="' + CSS.escape(v.id) + '"]')?.focus({preventScroll: true});
      });
      WaffleShell.dialog({title: "Description · " + v.name, size: "small", className: "variant-description", body: [text], initialFocus: text, onClose: back,
        actions: [{label: "Cancel", role: "dismiss"}, {label: "Save", role: "primary", run: () => {
          run(p => { rename(p, v.id, {description: text.value}); return find(p, v.id)?.description ? "Description of " + v.name + " saved." : "Description of " + v.name + " cleared."; });
        }}]});
    }

    let model = {rows: [], variants: [], resolvedBase: {}, resolvedById: new Map(), shown: []};
    // The footer status: the last command's message, else what is selected.
    function say(text) { message = text; paintStatus(); }
    function paintStatus() {
      if (!d) return;
      if (state.tab === "compare") { d.update({status: cmpStatus}); return; }
      const n = state.selRows.size;
      d.update({status: message || (n ? n + " selected" : model.rows.length ? "Select rows to set their state" : "")});
    }
    function run(fn, after) {
      message = "";
      if (WaffleRevisionRecord.locked(c.live())) { say(WaffleRevisionRecord.message(c.live())); return false; }
      let msg = "";
      const touched = [];
      try { c.edit(() => { msg = fn(c.live(), touched) || ""; }, () => touched.length ? touched : [FIELDS]); } catch (e) { say(e.message || String(e)); return false; }
      message = msg; paint_(); host?.invalidate?.(); syncSwitcher(true);
      after?.();
      return true;
    }
    function selectedRowObjs() {
      return model.shown.filter(r => state.selRows.has(r.id));
    }
    function bulk(change, what) {
      const picked = selectedRowObjs();
      if (!picked.length) { say("Select component rows first."); return; }
      if (!state.selectedId && typeof change.fitted !== "boolean" && !change.reset) {
        say("The base design only supports Fitted and Not fitted."); return;
      }
      const keys = picked.flatMap(r => r.keys);
      run((p, touched) => { setParts(p, state.selectedId || null, keys, change, touched); return "Set " + picked.length + " part" + (picked.length === 1 ? "" : "s") + " " + what + "."; });
    }
    function showPanel(kind) {
      state.panel = kind; panel.replaceChildren(); panel.hidden = false;
      const close = () => { state.panel = null; panel.hidden = true; panel.replaceChildren(); };
      panel.onkeydown = e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); } };
      const cancel = K.button("Cancel", {run: close});
      const field = (label, control, hint) => { const l = el("label", null, "variants-field"); l.append(el("span", label), control); if (hint) l.append(el("small", hint)); return l; };
      const v = state.selectedId ? find(c.live(), state.selectedId) : null;
      if (kind === "delete") {
        if (!v) { close(); return; }
        const go = K.button("Delete " + v.name, {variant: "danger", run: () => {
          close();
          // The choice and the focus go to the next row, else the previous one (the base design heads the list).
          const ids = list(c.live()).map(x => x.id), at = ids.indexOf(v.id), next = at + 1 < ids.length ? ids[at + 1] : at > 0 ? ids[at - 1] : null;
          run(p => { remove(p, v.id); state.selectedId = next; state.selRows.clear(); return "Deleted " + v.name + "."; });
          focusChosen();
        }});
        const box = el("div", null, "variants-confirm");
        box.append(el("span", "Delete variant “" + v.name + "” and its " + WaffleI18n.plural(Object.keys(v.parts || {}).length, "part override") + "? Undo restores it."), cancel, go);
        panel.append(box); go.focus(); return;
      }
      const picked = selectedRowObjs();
      if (!v || !picked.length) { close(); say(!v ? "Select an assembly variant first." : "Select component rows first."); return; }
      const firstEntry = entryOf(v, picked[0].keys[0]) || {};
      const apply_ = K.button("Apply to " + picked.length + " part" + (picked.length === 1 ? "" : "s"), {variant: "primary"});
      if (kind === "alternate") {
        const lib = el("select", null, "ui-field"), value = el("input", null, "ui-field"), params = el("textarea", null, "ui-field");
        params.spellcheck = false;
        const defs = (c.live().library || []).filter(x => x.symbol || x.footprint);
        const prefix = picked[0].prefix;
        lib.add(new Option("Keep library part", ""));
        const near = el("optgroup"), rest = el("optgroup"); near.label = "Same prefix (" + (prefix || "?") + ")"; rest.label = "Library";
        for (const x of defs.sort((a, b) => natural(a.name, b.name))) (x.prefix && x.prefix === prefix ? near : rest).append(new Option(x.name + (x.description ? " — " + clean(x.description).slice(0, 50) : ""), x.id));
        if (near.childElementCount) lib.append(near);
        if (rest.childElementCount) lib.append(rest);
        lib.value = firstEntry.alternate?.def || "";
        value.value = firstEntry.alternate?.value || ""; value.placeholder = "Comment, e.g. 4.7k"; params.rows = 3;
        params.value = formatParams(firstEntry.alternate?.params); params.placeholder = "Manufacturer Part Number = RC0603FR-074K7L";
        apply_.onclick = () => {
          let p;
          try { p = parseParams(params.value); } catch (e) { say(e.message); return; }
          const alt = {def: lib.value || undefined, value: value.value.trim() || undefined, params: p};
          if (!alt.def && !alt.value && !Object.keys(p).length) { say("Choose a library part, comment, or parameters."); return; }
          const keys = picked.flatMap(r => r.keys);
          if (run(pr => { setParts(pr, v.id, keys, {alternate: alt}); return "Set alternate on " + picked.length + " part" + (picked.length === 1 ? "" : "s") + "."; })) close();
        };
        panel.append(el("strong", "Alternate part"), field("Library part", lib), field("Comment", value), field("Parameters", params, "One per line: Name = value. -Name removes a parameter."));
        lib.focus();
      } else {
        const params = el("textarea", null, "ui-field"); params.rows = 4; params.spellcheck = false; params.value = formatParams(firstEntry.params);
        params.placeholder = "Value = 4.7k\nTolerance = 1%\n-Supplier";
        apply_.onclick = () => {
          let p;
          try { p = parseParams(params.value); } catch (e) { say(e.message); return; }
          const keys = picked.flatMap(r => r.keys);
          if (run(pr => { setParts(pr, v.id, keys, {params: p}); return "Updated parameter overrides on " + picked.length + " part" + (picked.length === 1 ? "" : "s") + "."; })) close();
        };
        panel.append(el("strong", "Parameter overrides"), field("Parameters", params, "One per line: Name = value. -Name removes a parameter. Empty clears overrides."));
        params.focus();
      }
      const pActs = el("div", null, "variants-panel-actions"); pActs.append(cancel, apply_); panel.append(pActs);
    }

    function stateNode(resolved, variant, key) {
      const box = el("span", null, "vr-state");
      if (!resolved) { box.append(el("span", "—", "vr-muted")); return box; }
      if (!resolved.fitted) {
        const b = el("span", "Not fitted", "ui-badge"); b.dataset.tone = "warning"; box.append(b);
      } else if (resolved.alternate) {
        const b = el("span", "Alternate · " + (resolved.value || "part"), "ui-badge"); b.dataset.tone = "info"; box.append(b);
      } else if (variant && resolved.overridden && resolved.fitted !== resolved.baseFitted) {
        const b = el("span", "Fitted (override)", "ui-badge"); b.dataset.tone = "success"; box.append(b);
      } else {
        box.append(el("span", variant ? "Fitted (base)" : "Fitted", "vr-muted"));
      }
      if (variant) {
        const entry = entryOf(variant, key);
        if (entry?.params && Object.keys(entry.params).length) {
          const pb = el("span", "+P", "ui-badge"); pb.dataset.tone = "accent";
          pb.title = "Parameters: " + formatParams(entry.params).replace(/\n/g, "; ");
          box.append(pb);
        }
      }
      return box;
    }

    function rebuild() {
      const p = c.live();
      model.variants = list(p);
      if (state.selectedId && !find(p, state.selectedId)) state.selectedId = model.variants[0]?.id ?? null;
      model.rows = rows(p);
      model.resolvedBase = resolve(p, null);
      model.resolvedById = new Map();
      for (const v of model.variants) model.resolvedById.set(v.id, resolve(p, v.id));
    }

    function variantStats(v) {
      const res = v ? model.resolvedById.get(v.id) : model.resolvedBase;
      let dnp = 0, alt = 0, mods = 0;
      for (const r of model.rows) {
        const st = res[r.keys[0]];
        if (!st) continue;
        if (!st.fitted) dnp++;
        if (st.alternate) alt++;
        if (v && st.overridden) mods++;
      }
      return {dnp, alt, mods};
    }

    function paintSelection() {
      const n = state.selRows.size, isBase = !state.selectedId;
      for (const a of [aFit, aNot, aReset]) a.button.disabled = !n;
      aAlt.button.hidden = aPar.button.hidden = isBase || !model.rows.length;
      aAlt.button.disabled = aPar.button.disabled = !n || isBase;
      for (const tr of tableWrap.querySelectorAll("tbody tr[data-id]")) {
        const on = state.selRows.has(tr.dataset.id);
        tr.setAttribute("aria-selected", String(on));
        const cb = tr.querySelector('input[type="checkbox"]');
        if (cb) cb.checked = on;
      }
      const allCb = tableWrap.querySelector('thead input[type="checkbox"]');
      if (allCb) {
        allCb.checked = model.shown.length > 0 && model.shown.every(r => state.selRows.has(r.id));
        allCb.indeterminate = n > 0 && !allCb.checked;
      }
      paintStatus();
    }
    const checkbox = (label, checked, onChange) => { const cb = el("input", null, "ui-checkbox"); cb.type = "checkbox"; cb.checked = checked; cb.setAttribute("aria-label", label); cb.onchange = onChange; return cb; };
    const emptyState = (wrap, title, text) => wrap.replaceChildren(K.empty({title, text, centred: true}));

    function sideRow(v, active, fitted) {
      const id = v?.id ?? null, selected = state.selectedId === id;
      const isActive = (active?.id ?? null) === id;
      // A variant's bin deletes it as its menu's Delete does; the base design has none.
      const bin = v ? [K.iconButton("delete", "Delete " + v.name, {size: "sm", run: () => askDelete(v)})] : [];
      const row = K.row({title: v ? v.name : "Base design", meta: isActive ? K.badge("Active") : fitted + " fitted", selected, actions: bin, menu: v || !isActive ? () => menuOf(id) : null});
      if (v) row.dataset.id = v.id;
      row.addEventListener("click", e => {
        if (row.dataset.editing != null || e.target.closest(".ui-row-actions")) return;
        state.selectedId = id; state.selRows.clear(); if (!id) state.modOnly = false; message = ""; paint_();
      });
      return row;
    }
    function paint_(skipRebuild = false) {
      if (!skipRebuild || !model.rows.length) rebuild();
      const p = c.live(), active = current(p);
      const count = d?.querySelector(".ui-tabs .ui-count");
      if (count) count.textContent = String(1 + model.variants.length);
      if (state.tab === "compare") { paintCompare(); return; }
      for (const a of [aFit, aNot, aAlt, aPar, aReset]) a.button.hidden = !model.rows.length;

      // The side list: Base design and the assembly variants. A row being named keeps its place.
      if (!state.naming) {
        const hadSideFocus = sideList.contains(document.activeElement);
        sideList.replaceChildren(sideRow(null, active, model.rows.length - variantStats(null).dnp),
          ...model.variants.map(v => sideRow(v, active, model.rows.length - variantStats(v).dnp)));
        if (hadSideFocus) focusChosen();
      }

      // The detail's bar
      const curVar = state.selectedId ? find(p, state.selectedId) : null;
      const isCurActive = curVar ? active?.id === curVar.id : !active;
      const st = variantStats(curVar);
      detailTitle.textContent = curVar ? curVar.name : "Base design";
      detailMeta.textContent = (model.rows.length - st.dnp) + " fitted" + (st.alt ? " · " + st.alt + " alternate" + (st.alt === 1 ? "" : "s") : "");
      modChip.hidden = !curVar;
      modChip.textContent = "Modified " + st.mods;
      modChip.setAttribute("aria-pressed", String(state.modOnly));
      makeActiveBtn.hidden = isCurActive;
      actionsBtn.hidden = !curVar;

      // Table
      const res = curVar ? model.resolvedById.get(curVar.id) : model.resolvedBase;
      const rawQ = state.query.trim(), q = rawQ.toLowerCase();
      const qf = rawQ ? globalThis.WaffleQueryFilter?.compile?.(rawQ, p, null, {domain: "parts"}) : null;
      const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
      model.shown = model.rows.filter(r => {
        if (rawQ && (useQuery ? !qf.matchesPart(r.ref) : (!r.label.toLowerCase().includes(q) && !r.comment.toLowerCase().includes(q) && !r.footprint.toLowerCase().includes(q)))) return false;
        if (curVar && state.modOnly && !res[r.keys[0]]?.overridden) return false;
        return true;
      });
      for (const id of [...state.selRows]) if (!model.shown.some(r => r.id === id)) state.selRows.delete(id);

      if (!model.rows.length) {
        emptyState(tableWrap, "No physical components yet", "Place parts with footprints to manage assembly variants.");
        paintSelection();
        return;
      }
      if (!model.shown.length) {
        emptyState(tableWrap, "No matching components", state.modOnly ? "This variant currently matches the base design." : "Try clearing the filter.");
        paintSelection();
        return;
      }
      const tbl = el("table", null, "ui-table vr-table"); tbl.dataset.flush = "";
      WaffleUI.labelBy(detailTitle, tbl);
      const thead = el("thead"), htr = el("tr"), thCb = el("th");
      thCb.style.width = "36px";
      thCb.append(checkbox("Select all components", false, e => {
        if (e.target.checked) for (const r of model.shown) state.selRows.add(r.id);
        else state.selRows.clear();
        paintSelection();
      }));
      htr.append(thCb, el("th", "Designator"), el("th", "Base value"), el("th", "Footprint"), el("th", "Variant state"));
      thead.append(htr); tbl.append(thead);

      const tbody = el("tbody");
      model.shown.forEach((row, idx) => {
        const rState = res[row.keys[0]];
        const tr = el("tr"); tr.dataset.id = row.id;
        const cbTd = el("td"), cb = checkbox("Select " + row.label, false, () => {
          if (cb.checked) state.selRows.add(row.id); else state.selRows.delete(row.id);
          state.anchorRow = idx;
          paintSelection();
        });
        cb.onclick = e => e.stopPropagation();
        cbTd.append(cb);
        tr.onclick = e => {
          if (e.target.closest("input,button")) return;
          if (e.shiftKey && state.anchorRow >= 0) {
            const lo = Math.min(state.anchorRow, idx), hi = Math.max(state.anchorRow, idx);
            for (let k = lo; k <= hi; k++) state.selRows.add(model.shown[k].id);
          } else if (e.metaKey || e.ctrlKey) {
            if (state.selRows.has(row.id)) state.selRows.delete(row.id); else state.selRows.add(row.id);
          } else {
            state.selRows.clear(); state.selRows.add(row.id);
          }
          state.anchorRow = idx; message = "";
          paintSelection();
        };
        tr.ondblclick = () => {
          state.selRows.clear(); state.selRows.add(row.id);
          bulk({fitted: rState?.fitted === false}, rState?.fitted === false ? "fitted" : "not fitted");
        };
        const stTd = el("td"); stTd.append(stateNode(rState, curVar, row.keys[0]));
        tr.append(cbTd, el("td", row.label), el("td", row.comment || "—"), el("td", row.footprint || "—"), stTd);
        tbody.append(tr);
      });
      tbl.append(tbody); tableWrap.replaceChildren(tbl);
      paintSelection();
    }

    let cmpStatus = "";
    function paintCompare() {
      const p = c.live();
      const fillSel = (sel, val) => {
        sel.replaceChildren(new Option("Base design", "@base"), ...model.variants.map(v => new Option(v.name, v.id)));
        sel.value = [...sel.options].some(o => o.value === val) ? val : sel.options[0]?.value || "@base";
      };
      fillSel(cmpA, state.compareA);
      fillSel(cmpB, state.compareB || model.variants[0]?.id || "@base");
      state.compareA = cmpA.value; state.compareB = cmpB.value;
      diffOnly.checked = state.diffOnly;
      // The comparison is the body itself, so its table fills the body edge to edge.
      const show = (status, node) => { cmpStatus = status; d.update({body: [node], status}); };
      if (!model.variants.length) {
        show("0 variants", K.empty({title: "Create a variant to compare", text: "Add an assembly variant on the Assembly tab, then compare fitted parts, alternates, and parameter overrides side by side.", centred: true}));
        return;
      }
      const idOf = v => v === "@base" ? null : v;
      const diffs = state.compareA !== state.compareB ? compare(p, idOf(state.compareA), idOf(state.compareB)) : [];
      const diffSet = new Set(diffs.map(x => x.key)), counted = diffs.length + " difference" + (diffs.length === 1 ? "" : "s");

      const vA = idOf(state.compareA) ? find(p, state.compareA) : null;
      const vB = idOf(state.compareB) ? find(p, state.compareB) : null;
      const resA = vA ? model.resolvedById.get(vA.id) : model.resolvedBase;
      const resB = vB ? model.resolvedById.get(vB.id) : model.resolvedBase;
      const rowsShown = model.rows.filter(r => !state.diffOnly || r.keys.some(k => diffSet.has(k)));
      if (!rowsShown.length) {
        show(counted, K.empty({title: "No differences found", text: "Both selected configurations have identical part states.", centred: true}));
        return;
      }
      const tbl = el("table", null, "ui-table vr-table");
      const thead = el("thead"), htr = el("tr");
      for (const h of ["Designator", "Base value", vA ? vA.name : "Base design", vB ? vB.name : "Base design"]) htr.append(el("th", h));
      thead.append(htr); tbl.append(thead);
      const tbody = el("tbody");
      for (const row of rowsShown) {
        const tr = el("tr");
        if (row.keys.some(k => diffSet.has(k))) tr.dataset.diff = "true";
        const tdA = el("td"); tdA.append(stateNode(resA[row.keys[0]], vA, row.keys[0]));
        const tdB = el("td"); tdB.append(stateNode(resB[row.keys[0]], vB, row.keys[0]));
        tr.append(el("td", row.label), el("td", row.comment || "—"), tdA, tdB);
        tbody.append(tr);
      }
      tbl.append(tbody);
      show(counted, tbl);
    }

    let searchTimer = 0;
    search.addEventListener("input", () => {
      state.query = search.value;
      clearTimeout(searchTimer);
      if (globalThis.WaffleQueryFilter?.looksLikeQuery?.(state.query)) searchTimer = setTimeout(() => paint_(true), 90);
      else paint_(true);
    });
    cmpA.onchange = () => { state.compareA = cmpA.value; paintCompare(); };
    cmpB.onchange = () => { state.compareB = cmpB.value; paintCompare(); };
    diffOnly.onchange = () => { state.diffOnly = diffOnly.checked; paintCompare(); };

    const util = (label, title, run) => ({label, title, role: "utility", run: () => { run(); return false; }});
    const aFit = util("Fitted", "Fitted (F)", () => bulk({fitted: true}, "fitted"));
    const aNot = util("Not fitted", "Not fitted (N)", () => bulk({fitted: false}, "not fitted"));
    const aAlt = util("Alternate…", "Alternate part or comment (A)", () => showPanel("alternate"));
    const aPar = util("Parameters…", "Parameter overrides (P)", () => showPanel("params"));
    const aReset = util("Reset", "Reset to base design (Delete)", () => bulk({reset: true}, "reset to base design"));
    const switchTab = next => {
      state.tab = next; state.panel = null; panel.hidden = true; panel.replaceChildren();
      d.querySelector(":scope > .ui-sheet-toolbar").hidden = next !== "compare";
      for (const a of [aFit, aNot, aAlt, aPar, aReset]) a.button.hidden = next !== "assembly";
      if (next === "assembly") d.update({body: [split]});
      paint_();
    };
    d = WaffleShell.dialog({title: "Variant management", size: "large", height: 470, className: "variants-dialog",
      tabs: {items: [["assembly", "Assembly", 1 + list(c.live()).length], ["compare", "Compare"]], value: "assembly", onChange: switchTab},
      toolbar: [K.toolbarField("Compare", cmpA), K.toolbarField("with", cmpB), diffRow], body: [split],
      actions: [aFit, aNot, aAlt, aPar, aReset, {label: "Close", role: "primary"}],
      onClose: () => { clearTimeout(searchTimer); disposeQF?.(); }});
    d.querySelector(":scope > .ui-sheet-toolbar").hidden = true;
    d.addEventListener("keydown", e => {
      if (e.target.closest("input,textarea,select,button")) return;
      if (state.tab !== "assembly" || !state.selRows.size) return;
      const k = e.key.toLowerCase();
      if (k === "f") { e.preventDefault(); bulk({fitted: true}, "fitted"); }
      else if (k === "n") { e.preventDefault(); bulk({fitted: false}, "not fitted"); }
      else if (k === "a") { e.preventDefault(); showPanel("alternate"); }
      else if (k === "p") { e.preventDefault(); showPanel("params"); }
      else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); bulk({reset: true}, "reset to base design"); }
    });
    // Escape with a form open in the detail closes that form, not the dialog.
    d.addEventListener("cancel", e => { if (state.panel) { e.preventDefault(); panel.hidden = true; panel.replaceChildren(); state.panel = null; } });
    paint_();
    return d;
  }

  // ---- Status bar switcher
  function syncSwitcher(force) {
    if (!switcher || !host) return;
    const p = host.project?.();
    const vs = list(p), sig = vs.map(v => v.id + "\u0001" + v.name).join("\u0002") + "|" + (p?.activeVariant || "");
    if (!force && sig === switchSig) return;
    switchSig = sig;
    const {root, select:s} = switcher;
    root.hidden = !vs.length;
    if (!vs.length) { s.replaceChildren(); return; }
    s.replaceChildren(new Option("Base design", ""), ...vs.map(v => new Option(v.name, v.id)));
    const sep = new Option("──────────", "@sep"); sep.disabled = true;
    s.append(sep, new Option("Manage variants…", "@manage"));
    const active = current(p);
    s.value = active ? active.id : "";
    switcher.root.classList.toggle("has-variant", !!active);
    switcher.root.title = active ? "Active assembly variant: " + active.name + (active.description ? " — " + active.description : "") + ". Not-fitted parts are crossed out; outputs use this variant." :
      "Assembly variant: the base design. Choose a variant to see and output it.";
  }
  function manage() {
    return open(WaffleProjectSession.command(host)).catch(e => host.info?.(e.message));
  }
  function installSwitcher() {
    const bar = document.querySelector("footer.statusbar");
    if (!bar || bar.querySelector(".variant-switch")) return;
    const root = el("label", null, "variant-switch"); root.dataset.sbItem = "variant";
    const select = el("select", null, "status-action"); select.setAttribute("aria-label", "Active assembly variant");
    const arrow = globalThis.WaffleNavCommon?.icon?.("chevron");
    if (arrow) arrow.classList.add("status-chevron");
    root.append(el("span", "Variant", "variant-switch-label"), select);
    if (arrow) root.append(arrow);
    const anchor = bar.querySelector(".hv-status") || bar.querySelector(".status-sep-project") || bar.querySelector("#doc-kind");
    if (anchor) anchor.after(root); else bar.append(root);
    switcher = {root, select};
    select.onchange = () => {
      const v = select.value;
      if (v === "@manage") { syncSwitcher(true); return manage(); }
      if (v === "@sep") return;
      activate(contextFrom({}), v || null);
    };
    syncSwitcher(true);
  }
  function install(h) {
    host = h;
    h.registerAction?.("variants", manage);
    globalThis.WaffleNavCommon?.menuItem?.("project", "variants", "Variants…", {after: "compare"});
    if (hasDOM()) installSwitcher();
    h.on?.("change", () => syncSwitcher(false));
    let cache = {project: null, key: "", boxes: []};
    h.addRenderer?.(doc => {
      syncSwitcher(false);
      const p = h.project?.();
      if (!p || !doc) return null;
      const key = h.revision?.() + "|" + doc.id + "|" + (p.activeVariant || "");
      if (cache.project !== p || cache.key !== key) {
        let boxes = [];
        try { boxes = list(p).length || mayBeDnp(p, h.defs?.()) ? notFittedBoxes(p, doc) : []; } catch { boxes = []; }
        cache = {project: p, key, boxes};
      }
      const boxes = cache.boxes;
      if (!boxes.length) return null;
      return {overlay: (ctx, v) => paint(ctx, boxes, v.scale, doc.kind)};
    });
  }
  globalThis.WaffleNavCommon?.ready?.(install);

  return Object.freeze({open});
})();
