"use strict";
// Schematic sheet templates & custom title blocks (Design › Sheet Template…):
// save/load/delete reusable schematic templates, configure ISO 7200 / Standard / ANSI /
// Custom title block fields, and apply to the current sheet or all schematic sheets in one undo step.
globalThis.WaffleSchTemplates = (() => {
  const STORAGE_KEY = "waffle.schTemplates.v1";
  const PER_SHEET_PARAMS = new Set(["title", "documentnumber", "sheetnumber", "sheettotal"]);
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const clone = v => JSON.parse(JSON.stringify(v));

  const BUILTIN = Object.freeze([
    {id: "builtin-a4-standard", name: "A4 Landscape · Standard", builtin: true,
      sheet: {size: "A4", orientation: "landscape", titleBlock: "standard", border: true, showZones: true}},
    {id: "builtin-a3-iso", name: "A3 Landscape · ISO 7200", builtin: true,
      sheet: {size: "A3", orientation: "landscape", titleBlock: "iso", border: true, showZones: true}},
    {id: "builtin-ansi-b", name: "ANSI B · ASME Y14.1", builtin: true,
      sheet: {size: "ANSI B", orientation: "landscape", titleBlock: "ansi", border: true, showZones: true}},
    {id: "builtin-letter-custom", name: "Letter · Custom Title Block", builtin: true,
      sheet: {size: "Letter", orientation: "landscape", titleBlock: "custom", border: true, showZones: true,
        customTitleBlock: {width: 96, height: 24, fields: [
          {label: "TITLE", value: "=Title"}, {label: "COMPANY", value: "=CompanyName"},
          {label: "DOC NO.", value: "=DocumentNumber"}, {label: "REV", value: "=Revision"},
          {label: "DRAWN BY", value: "=DrawnBy"}, {label: "SHEET", value: "=SheetNumber of =SheetTotal"}
        ]}}},
    {id: "builtin-infinite", name: "Infinite Canvas (No Border)", builtin: true,
      sheet: {infinite: true, titleBlock: "none"}}
  ]);

  let memoryStore = [];
  function loadUserTemplates() {
    try {
      const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
      if (raw) {const parsed = JSON.parse(raw); if (Array.isArray(parsed)) return parsed;}
    } catch {}
    return memoryStore;
  }
  function saveUserTemplates(list) {
    memoryStore = clone(list);
    try {globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(list));} catch {}
  }

  function list(project) {
    const out = BUILTIN.map(t => clone(t));
    if (Array.isArray(project?.sheetTemplates)) {
      for (const t of project.sheetTemplates) if (plain(t) && t.id && t.name) out.push({...clone(t), source: "project"});
    }
    for (const t of loadUserTemplates()) if (plain(t) && t.id && t.name && !out.some(x => x.id === t.id)) out.push({...clone(t), source: "user"});
    return out;
  }

  function capture(doc, name = "Custom Template") {
    const cur = globalThis.WaffleSchAppearance?.sheetOf?.(doc) || {};
    const raw = plain(doc?.sheet) ? doc.sheet : {};
    const sharedParams = {};
    for (const [k, v] of Object.entries(cur.params || {})) {
      if (!PER_SHEET_PARAMS.has(k.toLowerCase())) sharedParams[k] = String(v);
    }
    const sheet = raw.infinite ? {infinite: true, titleBlock: cur.titleBlock || "none"} : {
      size: cur.size || "Altium A4",
      orientation: cur.orientation || "landscape",
      titleBlock: cur.titleBlock || "standard",
      ...(raw.zones ? {zones: clone(raw.zones)} : {}),
      ...(raw.border === false ? {border: false} : {}),
      ...(raw.showZones === false ? {showZones: false} : {}),
      ...(raw.customTitleBlock ? {customTitleBlock: clone(raw.customTitleBlock)} : {}),
      ...(Object.keys(sharedParams).length ? {params: sharedParams} : {})
    };
    return {id: globalThis.Waffle?.id?.() || "tpl-" + Date.now().toString(36), name: String(name || "Custom Template").trim(), sheet};
  }

  function saveUserTemplate(tpl) {
    const all = loadUserTemplates().filter(t => t.id !== tpl.id);
    all.push(clone(tpl));
    saveUserTemplates(all);
    return tpl;
  }

  function deleteUserTemplate(id) {
    const next = loadUserTemplates().filter(t => t.id !== id);
    saveUserTemplates(next);
  }

  function applyTemplate(doc, tpl, {preserveTitle = true} = {}) {
    if (!doc || doc.kind !== "schematic" || !plain(tpl?.sheet)) return false;
    const prevParams = plain(doc.sheet?.params) ? {...doc.sheet.params} : {};
    const next = clone(tpl.sheet);
    const mergedParams = {...(plain(next.params) ? next.params : {})};
    if (preserveTitle) {
      for (const [k, v] of Object.entries(prevParams)) {
        if (PER_SHEET_PARAMS.has(k.toLowerCase()) || !(k in mergedParams)) mergedParams[k] = v;
      }
    }
    if (Object.keys(mergedParams).length) next.params = mergedParams; else delete next.params;
    doc.sheet = next;
    return true;
  }

  function applyToProject(project, tpl, opts = {}) {
    const touched = [];
    for (const d of project?.documents || []) {
      if (d.kind !== "schematic") continue;
      if (applyTemplate(d, tpl, opts)) touched.push({doc: d, items: [], fields: ["sheet"]});
    }
    return touched;
  }

  // ------------------------------------------------------------------ UI
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);

  async function open(host) {
    const doc = host?.doc?.(), project = host?.project?.();
    if (!doc || doc.kind !== "schematic") {host?.info?.("Open a schematic sheet first."); return null;}
    const K = globalThis.WaffleUIKit || (globalThis.WaffleLazy ? await WaffleLazy.need("WaffleUIKit") : null);
    const dlg = el("dialog", null, "ui-dialog work-dialog sch-tpl-dialog");
    dlg.setAttribute("aria-label", "Sheet Templates and Title Blocks");
    const title = el("h2", "Sheet Templates & Title Block", "ui-dialog-title");
    const body = el("div", null, "ui-dialog-body sch-tpl-body");

    const tplSel = el("select", null, "ui-field");
    tplSel.setAttribute("aria-label", "Sheet template");
    function refillTemplates(pickId) {
      const all = list(project);
      tplSel.replaceChildren(...all.map(t => new Option(t.name + (t.builtin ? "" : " (saved)"), t.id)));
      if (pickId && all.some(t => t.id === pickId)) tplSel.value = pickId;
      delBtn.disabled = !all.find(t => t.id === tplSel.value && !t.builtin);
    }

    const row = (label, control) => {const l = el("label", null, "ui-prop-row"); l.append(el("span", label), control); body.append(l); return control;};
    const delBtn = K ? K.button("Delete", {variant: "quiet", size: "sm", run: () => {
      const id = tplSel.value; deleteUserTemplate(id); refillTemplates();
    }}) : WaffleNavCommon.actionButton("Delete", () => {deleteUserTemplate(tplSel.value); refillTemplates();}, "ui-button");
    const tplRow = el("div", null, "sch-tpl-row");
    tplRow.append(tplSel, delBtn);
    row("Template", tplRow);

    const preserve = el("input", null, "ui-checkbox"); preserve.type = "checkbox"; preserve.checked = true;
    const preserveRow = el("label", null, "ui-checkbox-row"); preserveRow.append(preserve, el("span", "Preserve per-sheet Title and Document Number"));
    body.append(preserveRow);

    const applyRow = el("div", null, "sch-tpl-actions");
    const applyOne = K ? K.button("Apply to this sheet", {variant: "secondary", size: "sm", run: () => {
      const tpl = list(project).find(t => t.id === tplSel.value); if (!tpl) return;
      host.edit(() => applyTemplate(doc, tpl, {preserveTitle: preserve.checked}), "Apply sheet template", [{doc, items: [], fields: ["sheet"]}]);
      host.info?.("Applied template “" + tpl.name + "” to " + doc.name + ".");
      dlg.close();
    }}) : WaffleNavCommon.actionButton("Apply to this sheet", () => {}, "ui-button");
    const applyAll = K ? K.button("Apply to all sheets", {variant: "primary", size: "sm", run: () => {
      const tpl = list(project).find(t => t.id === tplSel.value); if (!tpl) return;
      let scopes = [];
      host.edit(() => {scopes = applyToProject(project, tpl, {preserveTitle: preserve.checked});}, "Apply sheet template to all sheets", () => scopes);
      host.info?.("Applied template “" + tpl.name + "” to " + scopes.length + " sheet" + (scopes.length === 1 ? "" : "s") + ".");
      dlg.close();
    }}) : WaffleNavCommon.actionButton("Apply to all sheets", () => {}, "ui-button");
    applyRow.append(applyOne, applyAll);
    body.append(applyRow);

    // Save current sheet settings as a reusable template.
    body.append(el("h3", "Save current sheet as template", "sch-tpl-head"));
    const saveName = el("input", null, "ui-field"); saveName.type = "text"; saveName.placeholder = "Template name (e.g. Company A3)"; saveName.spellcheck = false;
    const saveBtn = K ? K.button("Save template", {size: "sm", run: () => {
      const name = saveName.value.trim(); if (!name) {saveName.focus(); return;}
      const tpl = saveUserTemplate(capture(doc, name));
      saveName.value = ""; refillTemplates(tpl.id);
      host.info?.("Saved sheet template “" + tpl.name + "”.");
    }}) : WaffleNavCommon.actionButton("Save template", () => {}, "ui-button");
    const saveRow = el("div", null, "sch-tpl-row"); saveRow.append(saveName, saveBtn);
    row("Name", saveRow);

    // Custom title block fields editor (when titleBlock === "custom").
    const curSheet = globalThis.WaffleSchAppearance?.sheetOf?.(doc) || {};
    const customFields = clone(doc.sheet?.customTitleBlock?.fields || [
      {label: "TITLE", value: "=Title"}, {label: "COMPANY", value: "=CompanyName"},
      {label: "DOC NO.", value: "=DocumentNumber"}, {label: "REV", value: "=Revision"},
      {label: "DRAWN BY", value: "=DrawnBy"}, {label: "SHEET", value: "=SheetNumber of =SheetTotal"}
    ]);
    body.append(el("h3", "Custom title block fields", "sch-tpl-head"));
    const fieldsBox = el("div", null, "sch-tpl-fields");
    function renderFields() {
      fieldsBox.replaceChildren();
      customFields.forEach((f, idx) => {
        const r = el("div", null, "sch-tpl-field-row");
        const li = el("input", null, "ui-field"); li.value = f.label || ""; li.placeholder = "Caption"; li.setAttribute("aria-label", "Field caption"); li.oninput = () => {f.label = li.value;};
        const vi = el("input", null, "ui-field"); vi.value = f.value || ""; vi.placeholder = "=Title"; vi.setAttribute("aria-label", "Field value"); vi.oninput = () => {f.value = vi.value;};
        const rm = K ? K.closeButton(() => {customFields.splice(idx, 1); renderFields();}, "Remove field") : WaffleNavCommon.button("×", () => {customFields.splice(idx, 1); renderFields();}, "ui-close");
        r.append(li, vi, rm); fieldsBox.append(r);
      });
    }
    renderFields();
    const addFieldBtn = K ? K.button("Add field", {variant: "quiet", size: "sm", run: () => {customFields.push({label: "FIELD", value: "=Param"}); renderFields();}})
      : WaffleNavCommon.actionButton("Add field", () => {customFields.push({label: "FIELD", value: "=Param"}); renderFields();}, "ui-button");
    const useCustomBtn = K ? K.button("Use custom title block", {size: "sm", run: () => {
      host.edit(() => {
        if (!plain(doc.sheet)) doc.sheet = {};
        doc.sheet.titleBlock = "custom";
        doc.sheet.customTitleBlock = {width: doc.sheet.customTitleBlock?.width || 96, height: Math.max(16, Math.ceil(customFields.length / 2) * 8), fields: clone(customFields)};
      }, "Update custom title block", [{doc, items: [], fields: ["sheet"]}]);
      host.info?.("Updated custom title block on " + doc.name + ".");
      dlg.close();
    }}) : WaffleNavCommon.actionButton("Use custom title block", () => {}, "ui-button");
    const customActions = el("div", null, "sch-tpl-actions"); customActions.append(addFieldBtn, useCustomBtn);
    body.append(fieldsBox, customActions);

    tplSel.onchange = () => {delBtn.disabled = !list(project).find(t => t.id === tplSel.value && !t.builtin);};
    refillTemplates();

    const foot = el("div", null, "ui-dialog-actions");
    const closeBtn = K ? K.button("Close", {run: () => dlg.close()}) : WaffleNavCommon.actionButton("Close", () => dlg.close(), "ui-button");
    foot.append(closeBtn);
    WaffleShell.openDialog(dlg, {title, body: [body], actions: foot, initialFocus: tplSel});
    return dlg;
  }

  globalThis.WaffleNavCommon?.ready(h => h.registerAction("sch-sheet-template", () => open(h)));

  return Object.freeze({BUILTIN, list, capture, saveUserTemplate, deleteUserTemplate, applyTemplate, applyToProject, open});
})();
