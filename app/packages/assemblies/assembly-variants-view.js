"use strict";
// The view Variants of the Assembly tab: a line for each row that a variant changes, a column for each variant,
// and an empty cell where it is as in the base design. Draws tab.state.variants (WaffleAssemblyTree.table).
//   mount(el, tab) -> {close()}
globalThis.WaffleAssemblyVariantsView = (() => {
  const G = globalThis, K = G.WaffleUIKit;
  const t = G.WaffleI18n.define({
    "assembly.variants.all": "All {n}",
    "assembly.variants.changed": "Changed in any variant {n}",
    "assembly.variants.hint": "Empty means as in the base design",
    "assembly.variants.edit": "Edit variants…",
    "assembly.variants.item": "Item",
    "assembly.variants.base": "Base design",
    "assembly.variants.pick": "Choose a cell to change what a variant installs.",
    "assembly.variants.as_base": "As in the base design",
    "assembly.variants.as_base_of": "As in the base design ({name})",
    "assembly.variants.no_variant": "Without a variant",
    "assembly.variants.installed": "Installed",
    "assembly.variants.not_installed": "Not installed",
    "assembly.variants.variant": "Variant",
    "assembly.variants.revision": "Revision",
    "assembly.variants.cable": "Cable",
    "assembly.variants.part": "Part",
    "assembly.variants.mpn": "Part number",
    "assembly.variants.quantity": "Quantity",
    "assembly.variants.against": "Against the base design",
    "assembly.variants.same": "Same as the base design.",
    "assembly.variants.loading": "Reading variants…",
    "assembly.variants.empty": "No items changed in any variant.",
    "assembly.variants.base_edit": "Base design choices are edited on the item itself."
  });

  function rowOf(model, id, type) {
    if (type === "instance") return model.instances.get(id) || null;
    if (type === "mate") return model.mates.get(id) || null;
    if (type === "run") return model.runs.get(id) || null;
    if (type === "part") return model.parts.get(id) || null;
    return null;
  }

  function sourcesFor(model, inst) {
    const cur = model.sources.get(inst.source);
    if (!cur) return [];
    return [...model.sources.values()].filter(s => s.project.id === cur.project.id && s.pcb === cur.pcb);
  }

  function childVariants(tab, inst) {
    const cached = tab.state.boards.find(b => b.instance === inst.id);
    const list = cached?.variants || [];
    return list;
  }

  function buildDetail(tab, tableData, sel, choiceCache) {
    const model = tab.state.model, rowData = tableData.rows.find(r => r.id === sel?.id);
    if (!rowData) return [K.statusLine(t("assembly.variants.pick"))];
    const variantId = sel.variant ?? null;
    const variantObj = variantId ? tableData.variants.find(v => v.id === variantId) : null;
    const row = rowOf(model, rowData.id, rowData.type);
    if (!row) return [K.statusLine(t("assembly.variants.pick"))];
    const title = rowData.name + " · " + (variantObj ? variantObj.name : t("assembly.variants.base"));
    const readOnly = model.readOnly;

    if (!variantId) {
      return [K.section(title, {note: t("assembly.variants.base_edit")},
        K.propRow(t("assembly.variants.base"), rowData.base || t("assembly.variants.not_installed")))];
    }

    const stored = row.choices && Object.hasOwn(row.choices, variantId) ? row.choices[variantId] : null;
    const settled = tab.rows.settled(row, variantId);
    const isInstalled = settled.installed !== false;
    const chooseEdit = (values, clear) => tab.edit([{op: "choose", id: row.id, variant: variantId, ...(values !== undefined ? {values} : {}), ...(clear ? {clear} : {})}]);

    const actions = stored && !readOnly ? [K.button(t("assembly.variants.as_base"), {size: "sm", variant: "quiet", run: () => chooseEdit(null)})] : [];
    const controls = [];

    // Touching mates cannot be left out independently; everything else can.
    if (rowData.type !== "mate" || row.harness) {
      const cb = K.checkbox(t("assembly.variants.installed"), {
        checked: isInstalled,
        disabled: readOnly,
        onChange: checked => chooseEdit({installed: checked})
      });
      controls.push(K.propRow(t("assembly.variants.installed"), cb));
    }

    if (rowData.type === "instance" && isInstalled) {
      const src = model.sources.get(settled.source), choices = choiceCache.get(src?.id);
      const vList = choices?.variants || childVariants(tab, row);
      const baseVarName = row.variant ? (vList.find(v => v.id === row.variant)?.name || row.variant) : t("assembly.variants.no_variant");
      const opts = [["@base", t("assembly.variants.as_base_of", {name: baseVarName})], ["@none", t("assembly.variants.no_variant")], ...vList.map(v => [v.id, v.name])];
      const curVal = stored && Object.hasOwn(stored, "variant") ? (stored.variant === null ? "@none" : stored.variant) : "@base";
      controls.push(K.propRow(t("assembly.variants.variant"), K.select(opts, {
        value: curVal, disabled: readOnly, label: t("assembly.variants.variant"),
        onChange: v => v === "@base" ? chooseEdit(undefined, ["variant"]) : chooseEdit({variant: v === "@none" ? null : v})
      })));
      const alts = sourcesFor(model, row);
      if (alts.length > 1) {
        const revLabel = s => s.revision === "working" ? "Working design" : "Rev " + (s.revision.letter || "?");
        const revOpts = [["@base", t("assembly.variants.as_base_of", {name: revLabel(model.sources.get(row.source))})], ...alts.map(s => [s.id, revLabel(s)])];
        const curRev = stored && Object.hasOwn(stored, "source") ? stored.source : "@base";
        controls.push(K.propRow(t("assembly.variants.revision"), K.select(revOpts, {
          value: curRev, disabled: readOnly, label: t("assembly.variants.revision"),
          onChange: v => v === "@base" ? chooseEdit(undefined, ["source"]) : chooseEdit({source: v})
        })));
      }
    } else if (rowData.type === "run" && isInstalled) {
      const baseCable = model.cables.get(row.cable);
      const sameEnds = [...model.cables.values()].filter(c => row.plugs.every(p => c.ends.some(e => e.id === p.id)));
      const opts = [["@base", t("assembly.variants.as_base_of", {name: baseCable?.name || ""})], ...sameEnds.map(c => [c.id, c.name])];
      const curCable = stored && Object.hasOwn(stored, "cable") ? stored.cable : "@base";
      controls.push(K.propRow(t("assembly.variants.cable"), K.select(opts, {
        value: curCable, disabled: readOnly, label: t("assembly.variants.cable"),
        onChange: v => v === "@base" ? chooseEdit(undefined, ["cable"]) : chooseEdit({cable: v})
      })));
    } else if (rowData.type === "part" && isInstalled) {
      const commentField = K.field({value: settled.part?.comment || "", disabled: readOnly, label: t("assembly.variants.part")});
      commentField.addEventListener("change", () => chooseEdit({part: {...(settled.part || {}), comment: commentField.value}}));
      const mpnField = K.field({value: settled.part?.mpn || "", disabled: readOnly, label: t("assembly.variants.mpn")});
      mpnField.addEventListener("change", () => chooseEdit({part: {...(settled.part || {}), mpn: mpnField.value}}));
      const qty = K.stepper({value: settled.quantity || 1, min: 1, max: tab.rows.LIMIT.quantity, disabled: readOnly, label: t("assembly.variants.quantity"),
        onChange: v => { if (Number.isInteger(v) && v >= 1) chooseEdit({quantity: v}); }});
      controls.push(K.propRow(t("assembly.variants.part"), commentField), K.propRow(t("assembly.variants.mpn"), mpnField), K.propRow(t("assembly.variants.quantity"), qty));
    }

    const left = K.section(title, {actions}, ...controls);
    const cellText = rowData.cells[variantId];
    const right = K.section(t("assembly.variants.against"), {},
      cellText === undefined ? K.statusLine(t("assembly.variants.same")) : K.propRow(rowData.name, K.diff(rowData.base || t("assembly.variants.not_installed"), cellText)));
    const cols = K.el("div", "asm-cols");
    cols.append(left, right);
    return [cols];
  }

  function mount(el, tab) {
    const root = K.el("div", "asm-page");
    root.dataset.view = "variants";
    const bar = K.el("div", "ui-toolbar");
    const scroller = K.el("div", "asm-scroll");
    const detail = K.el("div", "asm-detail");
    let detailH = 224;
    const split = K.el("div", "ui-split asm-over");
    split.dataset.orientation = "vertical";
    const handle = K.splitter({
      orientation: "horizontal", label: "Resize variant details",
      onResize(d) { detailH = Math.max(120, Math.min(440, detailH - d)); split.style.setProperty("--ui-split-detail", detailH + "px"); }
    });
    split.append(scroller, handle, detail);
    root.append(bar, split);
    el.append(root);

    let mode = "all", sel = null;
    const choiceCache = new Map();

    async function loadChoicesFor(instId) {
      const inst = tab.state.model.instances.get(instId), src = inst && tab.state.model.sources.get(inst.source);
      if (!src || choiceCache.has(src.id)) return;
      const b = tab.state.boards.find(x => x.instance === instId);
      if (!b?.child) return;
      try {
        const res = await tab.reader.ask("assembly.choices", {key: b.child, revision: src.revision}, {signal: tab.signal});
        if (!tab.signal.aborted) { choiceCache.set(src.id, res); paintDetail(); }
      } catch { /* silent: probe */ }
    }

    function paintDetail() {
      const data = tab.state.variants;
      if (!data) { detail.replaceChildren(K.statusLine(t("assembly.variants.loading"))); return; }
      detail.replaceChildren(...buildDetail(tab, data, sel, choiceCache));
    }

    function paint() {
      const data = tab.state.variants;
      if (!data) {
        bar.replaceChildren(K.statusLine(t("assembly.variants.loading")));
        scroller.replaceChildren();
        detail.replaceChildren();
        return;
      }
      const changedRows = data.rows.filter(r => Object.keys(r.cells).length > 0);
      const rows = mode === "changed" ? changedRows : data.rows;
      const seg = K.segmented([
        ["all", t("assembly.variants.all", {n: data.total})],
        ["changed", t("assembly.variants.changed", {n: changedRows.length})]
      ], {value: mode, size: "sm", label: "Show", onChange: v => { mode = v; paint(); }});
      const editBtn = K.button(t("assembly.variants.edit"), {size: "sm", variant: "quiet", run: () => tab.host.act("variants")});
      bar.replaceChildren(...K.toolbar([seg, K.statusLine(t("assembly.variants.hint")), "->", editBtn], {label: "Variants"}).childNodes);

      const cols = [t("assembly.variants.item"), t("assembly.variants.base"), ...data.variants.map(v => v.name)];
      const box = K.analysisTable(cols, rows, rowData => {
        const tr = K.el("tr");
        tr.append(K.el("td", null, rowData.name));
        const baseTd = K.el("td", rowData.base === t("assembly.variants.not_installed") ? "asm-base-out" : null, rowData.base || t("assembly.variants.not_installed"));
        baseTd.tabIndex = sel?.id === rowData.id && sel?.variant === null ? 0 : -1;
        if (sel?.id === rowData.id && sel?.variant === null) baseTd.setAttribute("aria-selected", "true");
        baseTd.addEventListener("click", () => { sel = {id: rowData.id, variant: null}; tab.choose({kind: rowData.type, id: rowData.id}); paint(); });
        tr.append(baseTd);
        for (const v of data.variants) {
          const val = rowData.cells[v.id];
          const td = K.el("td", val === t("assembly.variants.not_installed") ? "asm-out-cell" : null, val ?? "");
          td.tabIndex = sel?.id === rowData.id && sel?.variant === v.id ? 0 : -1;
          if (sel?.id === rowData.id && sel?.variant === v.id) td.setAttribute("aria-selected", "true");
          td.addEventListener("click", () => {
            sel = {id: rowData.id, variant: v.id};
            tab.choose({kind: rowData.type, id: rowData.id});
            if (rowData.type === "instance") void loadChoicesFor(rowData.id);
            paint();
          });
          tr.append(td);
        }
        return tr;
      }, {tableClass: "ui-table asm-table", empty: t("assembly.variants.empty")});
      box.firstElementChild.setAttribute("aria-label", "Variants");
      scroller.replaceChildren(box);
      paintDetail();
    }

    const stop = tab.on(names => {
      if (names.has("variants") || names.has("model") || names.has("boards") || names.has("variant")) paint();
    });
    paint();
    if (!tab.state.variants) void tab.ensure("variants");
    return {close() { stop(); root.remove(); }};
  }

  return Object.freeze({mount});
})();
