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
    "assembly.variants.base_edit": "Base design choices are edited on the item itself.",
    "assembly.variants.working": "Working design",
    "assembly.variants.rev": "Rev {letter}",
    "assembly.variants.resize": "Resize variant details",
    "assembly.variants.show": "Show",
    "assembly.variants.title": "Variants"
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

  const revKeyOf = src => !src ? "" : src.revision === "working" ? "working" : (src.revision?.id || "");
  const cacheKeyOf = src => src ? src.id + "@" + revKeyOf(src) : "";
  const revLabel = s => !s ? "" : s.revision === "working" ? t("assembly.variants.working") : t("assembly.variants.rev", {letter: s.revision.letter || "?"});
  const cleanCellText = text => typeof text === "string" && text.startsWith("Installed, ") ? text.slice("Installed, ".length) : text;

  function buildDiffRows(row, rowData, variantId, model, vList) {
    const stored = row.choices && Object.hasOwn(row.choices, variantId) ? row.choices[variantId] : null;
    if (!stored) return [K.statusLine(t("assembly.variants.same"))];
    const items = [];
    if (Object.hasOwn(stored, "installed")) {
      const baseInst = row.installed === false ? t("assembly.variants.not_installed") : t("assembly.variants.installed");
      const nextInst = stored.installed === false ? t("assembly.variants.not_installed") : t("assembly.variants.installed");
      items.push(K.propRow(t("assembly.variants.installed"), K.diff(baseInst, nextInst)));
    }
    if (Object.hasOwn(stored, "source")) {
      const baseSrc = model.sources.get(row.source), nextSrc = model.sources.get(stored.source);
      items.push(K.propRow(t("assembly.variants.revision"), K.diff(revLabel(baseSrc), revLabel(nextSrc))));
    }
    if (Object.hasOwn(stored, "variant")) {
      const nameOf = vid => !vid ? t("assembly.variants.base") : (vList.find(v => v.id === vid)?.name || rowData.cells[variantId] || vid);
      items.push(K.propRow(t("assembly.variants.variant"), K.diff(nameOf(row.variant), nameOf(stored.variant))));
    }
    if (Object.hasOwn(stored, "cable")) {
      const bCab = model.cables.get(row.cable)?.name || "–", nCab = model.cables.get(stored.cable)?.name || "–";
      items.push(K.propRow(t("assembly.variants.cable"), K.diff(bCab, nCab)));
    }
    if (Object.hasOwn(stored, "part")) {
      const fmt = p => [p?.comment, p?.mpn].filter(Boolean).join(" ") || "–";
      items.push(K.propRow(t("assembly.variants.part"), K.diff(fmt(row.part), fmt(stored.part))));
    }
    if (Object.hasOwn(stored, "quantity")) {
      items.push(K.propRow(t("assembly.variants.quantity"), K.diff(String(row.quantity || 1), String(stored.quantity || 1))));
    }
    if (!items.length && rowData.cells[variantId] !== undefined) {
      items.push(K.propRow(rowData.name, K.diff(rowData.base || t("assembly.variants.not_installed"), cleanCellText(rowData.cells[variantId]))));
    }
    return items.length ? items : [K.statusLine(t("assembly.variants.same"))];
  }

  function buildDetail(tab, tableData, sel, choiceCache, loadChoicesFor) {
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
    let vList = [];

    // Touching mates cannot be left out independently; everything else can.
    if (rowData.type !== "mate" || row.harness) {
      const sw = K.switchRow(t("assembly.variants.installed"), {
        checked: isInstalled,
        disabled: readOnly,
        hideLabel: true,
        onChange: checked => chooseEdit({installed: checked})
      });
      controls.push(K.propRow(t("assembly.variants.installed"), sw));
    }

    if (rowData.type === "instance" && isInstalled) {
      const src = model.sources.get(settled.source), cKey = cacheKeyOf(src), choices = choiceCache.get(cKey);
      if (src && !choices) void loadChoicesFor(row.id, src);
      vList = choices?.variants || childVariants(tab, row);
      const baseVarName = row.variant ? (vList.find(v => v.id === row.variant)?.name || row.variant) : null;
      const baseOptLabel = baseVarName ? t("assembly.variants.as_base_of", {name: baseVarName}) : t("assembly.variants.as_base");
      const opts = [["@base", baseOptLabel], ["@none", t("assembly.variants.no_variant")], ...vList.map(v => [v.id, v.name])];
      const curVal = stored && Object.hasOwn(stored, "variant") ? (stored.variant === null ? "@none" : stored.variant) : "@base";
      if (curVal !== "@base" && curVal !== "@none" && !opts.some(o => o[0] === curVal)) opts.push([curVal, cleanCellText(rowData.cells[variantId]) || curVal]);
      const varSel = K.select(opts, {
        value: curVal, disabled: readOnly, label: t("assembly.variants.variant"),
        onChange: v => v === "@base" ? chooseEdit(undefined, ["variant"]) : chooseEdit({variant: v === "@none" ? null : v})
      });
      varSel.dataset.key = "var-sel";
      controls.push(K.propRow(t("assembly.variants.variant"), varSel));
      const alts = sourcesFor(model, row), childRevs = choices?.revisions || [];
      if (alts.length > 1 || childRevs.length > 1) {
        const revOpts = [["@base", t("assembly.variants.as_base_of", {name: revLabel(model.sources.get(row.source))})]];
        if (alts.length > 1) {
          for (const s of alts) revOpts.push(["src:" + s.id, revLabel(s)]);
        } else {
          for (const r of childRevs) revOpts.push(["rev:" + r.id, t("assembly.variants.rev", {letter: r.letter || "?"})]);
          revOpts.push(["rev:working", t("assembly.variants.working")]);
        }
        const curRev = stored && Object.hasOwn(stored, "source")
          ? (alts.length > 1 ? "src:" + stored.source : "rev:" + revKeyOf(model.sources.get(stored.source)))
          : "@base";
        const revSel = K.select(revOpts, {
          value: curRev, disabled: readOnly, label: t("assembly.variants.revision"),
          onChange: v => {
            if (v === "@base") return void chooseEdit(undefined, ["source"]);
            if (v.startsWith("src:")) return void chooseEdit({source: v.slice(4)});
            const rid = v.slice(4);
            const target = rid === "working" ? "working" : childRevs.find(r => r.id === rid);
            if (target) void chooseEdit({revision: target === "working" ? "working" : {id: target.id, root: target.root, letter: target.letter}});
          }
        });
        revSel.dataset.key = "rev-sel";
        controls.push(K.propRow(t("assembly.variants.revision"), revSel));
      }
    } else if (rowData.type === "run" && isInstalled) {
      const baseCable = model.cables.get(row.cable);
      const sameEnds = [...model.cables.values()].filter(c => row.plugs.every(p => c.ends.some(e => e.id === p.id)));
      const opts = [["@base", t("assembly.variants.as_base_of", {name: baseCable?.name || ""})], ...sameEnds.map(c => [c.id, c.name])];
      const curCable = stored && Object.hasOwn(stored, "cable") ? stored.cable : "@base";
      const cabSel = K.select(opts, {
        value: curCable, disabled: readOnly, label: t("assembly.variants.cable"),
        onChange: v => v === "@base" ? chooseEdit(undefined, ["cable"]) : chooseEdit({cable: v})
      });
      cabSel.dataset.key = "cable-sel";
      controls.push(K.propRow(t("assembly.variants.cable"), cabSel));
    } else if (rowData.type === "part" && isInstalled) {
      const commentField = K.field({value: settled.part?.comment || "", disabled: readOnly, label: t("assembly.variants.part")});
      commentField.dataset.key = "part-comment";
      commentField.addEventListener("change", () => chooseEdit({part: {...(settled.part || {}), comment: commentField.value}}));
      const mpnField = K.field({value: settled.part?.mpn || "", disabled: readOnly, label: t("assembly.variants.mpn")});
      mpnField.dataset.key = "part-mpn";
      mpnField.addEventListener("change", () => chooseEdit({part: {...(settled.part || {}), mpn: mpnField.value}}));
      const qty = K.stepper({value: settled.quantity || 1, min: 1, max: tab.rows.LIMIT.quantity, disabled: readOnly, label: t("assembly.variants.quantity"),
        onChange: v => { const n = Number(v); if (Number.isInteger(n) && n >= 1) chooseEdit({quantity: n}); }});
      if (qty.input) qty.input.dataset.key = "part-qty";
      controls.push(K.propRow(t("assembly.variants.part"), commentField), K.propRow(t("assembly.variants.mpn"), mpnField), K.propRow(t("assembly.variants.quantity"), qty));
    }

    const left = K.section(title, {actions}, ...controls);
    const right = K.section(t("assembly.variants.against"), {}, ...buildDiffRows(row, rowData, variantId, model, vList));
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
      orientation: "horizontal", label: t("assembly.variants.resize"),
      onResize(d) { detailH = Math.max(120, Math.min(440, detailH - d)); split.style.setProperty("--ui-split-detail", detailH + "px"); }
    });
    split.append(scroller, handle, detail);
    root.append(bar, split);
    el.append(root);

    let mode = "all", sel = null, lastReadAt = tab.state.readAt;
    const choiceCache = new Map(), choiceInflight = new Set();
    const keepDetail = G.WaffleEditorKeys.handsBack(detail);

    async function loadChoicesFor(instId, explicitSrc = null) {
      const inst = tab.state.model.instances.get(instId);
      const src = explicitSrc || (inst && tab.state.model.sources.get(inst.source));
      const cKey = cacheKeyOf(src);
      if (!src || choiceCache.has(cKey) || choiceInflight.has(cKey)) return;
      const key = tab.sourceKey(src) || tab.state.boards.find(x => x.instance === instId)?.child;
      if (!key) return;
      choiceInflight.add(cKey);
      try {
        const res = await tab.reader.ask("assembly.choices", {key, revision: src.revision}, {signal: tab.signal});
        if (!tab.signal.aborted) { choiceCache.set(cKey, res); paintDetail(); }
      } catch { /* silent: probe */ }
      finally { choiceInflight.delete(cKey); }
    }

    function paintDetail() {
      const data = tab.state.variants;
      const subject = () => [sel ? `${sel.id}:${sel.variant ?? "base"}` : "none", tab.host.project()];
      K.redraw(detail, () => {
        if (!data) { detail.replaceChildren(K.statusLine(t("assembly.variants.loading"))); return; }
        detail.replaceChildren(...buildDetail(tab, data, sel, choiceCache, loadChoicesFor));
      }, subject, {keep: keepDetail});
    }

    function selectCell(rowData, variantId) {
      sel = {id: rowData.id, variant: variantId};
      tab.choose({kind: rowData.type, id: rowData.id});
      if (rowData.type === "instance") {
        const row = tab.state.model.instances.get(rowData.id);
        const settled = row && variantId ? tab.rows.settled(row, variantId) : row;
        const src = settled ? tab.state.model.sources.get(settled.source) : null;
        void loadChoicesFor(rowData.id, src);
      }
      paint();
    }

    function paint() {
      if (tab.state.readAt !== lastReadAt) { lastReadAt = tab.state.readAt; choiceCache.clear(); }
      const data = tab.state.variants;
      if (!data) {
        bar.replaceChildren(K.statusLine(t("assembly.variants.loading")));
        scroller.replaceChildren();
        detail.replaceChildren();
        return;
      }
      const changedRows = data.rows.filter(r => Object.keys(r.cells).length > 0);
      const rows = mode === "changed" ? changedRows : data.rows;
      K.keepFocus(bar, () => {
        const seg = K.segmented([
          ["all", t("assembly.variants.all", {n: data.total})],
          ["changed", t("assembly.variants.changed", {n: changedRows.length})]
        ], {value: mode, size: "sm", label: t("assembly.variants.show"), onChange: v => { mode = v; paint(); }});
        const editBtn = K.button(t("assembly.variants.edit"), {size: "sm", variant: "quiet", run: () => tab.host.act("variants")});
        bar.replaceChildren(...K.toolbar([seg, K.statusLine(t("assembly.variants.hint")), "->", editBtn], {label: t("assembly.variants.title")}).childNodes);
      });

      const cols = [t("assembly.variants.item"), t("assembly.variants.base"), ...data.variants.map(v => v.name)];
      const varCols = [null, ...data.variants.map(v => v.id)];
      const hasSelInRows = sel && rows.some(r => r.id === sel.id);
      K.keepFocus(scroller, () => {
        const box = K.analysisTable(cols, rows, (rowData, rowIdx = rows.indexOf(rowData)) => {
          const tr = K.el("tr");
          tr.append(K.el("td", null, rowData.name));
          varCols.forEach((vid, colIdx) => {
            const isBase = vid === null;
            const rawVal = isBase ? (rowData.base || t("assembly.variants.not_installed")) : (rowData.cells[vid] ?? "");
            const val = isBase ? rawVal : cleanCellText(rawVal);
            const cls = isBase
              ? (rowData.base === t("assembly.variants.not_installed") ? "asm-base-out" : null)
              : (rowData.cells[vid] === t("assembly.variants.not_installed") ? "asm-out-cell" : null);
            const td = K.el("td", cls, val);
            if (val) td.title = val;
            const isSel = sel?.id === rowData.id && sel?.variant === vid;
            const isDefaultFocus = !hasSelInRows && rowIdx === 0 && colIdx === 0;
            td.tabIndex = isSel || isDefaultFocus ? 0 : -1;
            td.dataset.key = `${rowData.id}:${vid ?? "base"}`;
            td.dataset.row = String(rowIdx);
            td.dataset.col = String(colIdx);
            if (isSel) td.setAttribute("aria-selected", "true");
            td.addEventListener("click", () => selectCell(rowData, vid));
            tr.append(td);
          });
          return tr;
        }, {tableClass: "ui-table asm-table", empty: t("assembly.variants.empty")});
        const tbl = box.firstElementChild;
        tbl.setAttribute("aria-label", t("assembly.variants.title"));
        tbl.addEventListener("keydown", ev => {
          const td = ev.target?.closest?.("td[data-row]");
          if (!td || !rows.length) return;
          const r = Number(td.dataset.row), c = Number(td.dataset.col), maxR = rows.length - 1, maxC = varCols.length - 1;
          let nr = r, nc = c;
          if (ev.key === "ArrowRight") nc = Math.min(maxC, c + 1);
          else if (ev.key === "ArrowLeft") nc = Math.max(0, c - 1);
          else if (ev.key === "ArrowDown") nr = Math.min(maxR, r + 1);
          else if (ev.key === "ArrowUp") nr = Math.max(0, r - 1);
          else if (ev.key === "Home") nc = 0;
          else if (ev.key === "End") nc = maxC;
          else if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); selectCell(rows[r], varCols[c]); return; }
          else return;
          ev.preventDefault();
          const nextTd = tbl.querySelector(`td[data-row="${nr}"][data-col="${nc}"]`);
          if (nextTd) {
            for (const x of tbl.querySelectorAll('td[tabindex="0"]')) x.tabIndex = -1;
            nextTd.tabIndex = 0;
            nextTd.focus();
          }
        });
        scroller.replaceChildren(box);
      });
      paintDetail();
    }

    const stop = tab.on(names => {
      if (names.has("variants") || names.has("model") || names.has("boards") || names.has("variant") || names.has("readAt")) paint();
    });
    paint();
    if (!tab.state.variants) void tab.ensure("variants");
    return {close() { stop(); root.remove(); }};
  }

  return Object.freeze({mount});
})();
