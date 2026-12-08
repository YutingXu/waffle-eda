"use strict";
// Schematic sheet templates & custom title blocks (Design › Sheet Template…):
// save/load/delete reusable schematic templates, configure ISO 7200 / Standard / ANSI /
// Custom title block fields, and apply to the current sheet or all schematic sheets in one undo step.
globalThis.WaffleSchTemplates = (() => {
  const STORAGE_KEY = "waffle.schTemplates.v1";
  const PER_SHEET_PARAMS = new Set(["title", "documentnumber", "sheetnumber", "sheettotal"]);
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const clone = v => JSON.parse(JSON.stringify(v));

  const DEFAULT_CUSTOM_FIELDS = Object.freeze([
    {label: "TITLE", value: "=Title"}, {label: "COMPANY", value: "=CompanyName"},
    {label: "DOC NO.", value: "=DocumentNumber"}, {label: "REV", value: "=Revision"},
    {label: "DRAWN BY", value: "=DrawnBy"}, {label: "SHEET", value: "=SheetNumber of =SheetTotal"}
  ]);

  const BUILTIN = Object.freeze([
    {id: "builtin-a4-standard", name: "A4 Landscape · Standard", builtin: true,
      sheet: {size: "A4", orientation: "landscape", titleBlock: "standard", border: true, showZones: true}},
    {id: "builtin-a3-iso", name: "A3 Landscape · ISO 7200", builtin: true,
      sheet: {size: "A3", orientation: "landscape", titleBlock: "iso", border: true, showZones: true}},
    {id: "builtin-ansi-b", name: "ANSI B · ASME Y14.1", builtin: true,
      sheet: {size: "ANSI B", orientation: "landscape", titleBlock: "ansi", border: true, showZones: true}},
    {id: "builtin-letter-custom", name: "Letter · Custom Title Block", builtin: true,
      sheet: {size: "Letter", orientation: "landscape", titleBlock: "custom", border: true, showZones: true,
        customTitleBlock: {width: 96, height: 24, fields: DEFAULT_CUSTOM_FIELDS}}},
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
    const K = WaffleUIKit;
    const rowBox = (...kids) => { const b = el("div", null, "sch-tpl-row"); b.append(...kids); return b; };
    const stopEnter = e => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); } };
    let dlg = null;

    const body = el("div", null, "sch-tpl-body");
    const canDelete = id => list(project).some(t => t.id === id && t.source === "user");
    const tplSel = K.select([], {label: "Sheet template", onChange: () => { delBtn.disabled = !canDelete(tplSel.value); }});
    const delBtn = K.button("Delete", {variant: "quiet", size: "sm", run: () => {
      if (!canDelete(tplSel.value)) return;
      deleteUserTemplate(tplSel.value);
      refillTemplates();
    }});
    function refillTemplates(pickId) {
      const all = list(project);
      tplSel.replaceChildren(...all.map(t => new Option(t.name + (t.builtin ? "" : t.source === "project" ? " (project)" : " (saved)"), t.id)));
      if (pickId && all.some(t => t.id === pickId)) tplSel.value = pickId;
      delBtn.disabled = !canDelete(tplSel.value);
    }

    const scopeSel = K.select([
      ["current", "This sheet (" + (doc.name || "Sheet") + ")"],
      ["all", "All schematic sheets"]
    ], {value: "current", label: "Apply template to"});
    const preserveRow = K.checkbox("Preserve per-sheet Title and Document Number", {checked: true});
    const preserve = preserveRow.firstElementChild;

    body.append(K.section("Apply template", {},
      K.propRow("Template", rowBox(tplSel, delBtn)),
      K.propRow("Apply to", scopeSel),
      preserveRow
    ));

    // Save current sheet settings as a reusable template.
    const saveName = K.field({placeholder: "Template name (e.g. Company A3)", label: "Template name"});
    saveName.spellcheck = false;
    const saveCurrent = () => {
      const name = saveName.value.trim();
      if (!name) { saveName.setAttribute("aria-invalid", "true"); saveName.focus(); return; }
      saveName.removeAttribute("aria-invalid");
      const tpl = saveUserTemplate(capture(doc, name));
      saveName.value = ""; refillTemplates(tpl.id);
      host.info?.("Saved sheet template “" + tpl.name + "”.");
    };
    saveName.addEventListener("input", () => saveName.removeAttribute("aria-invalid"));
    saveName.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); saveCurrent(); } });
    const saveBtn = K.button("Save template", {size: "sm", run: saveCurrent});
    body.append(K.section("Save current sheet as template", {}, K.propRow("Name", rowBox(saveName, saveBtn))));

    // Custom title block fields editor (when titleBlock === "custom").
    const customFields = clone(doc.sheet?.customTitleBlock?.fields || DEFAULT_CUSTOM_FIELDS);
    const fieldsBox = el("div", null, "sch-tpl-fields");
    function renderFields() {
      fieldsBox.replaceChildren();
      customFields.forEach((f, idx) => {
        const r = el("div", null, "sch-tpl-field-row");
        const li = K.field({value: f.label || "", placeholder: "Caption", label: "Field caption", onInput: v => { f.label = v; }});
        const vi = K.field({value: f.value || "", placeholder: "=Title", label: "Field value", onInput: v => { f.value = v; }});
        li.addEventListener("keydown", stopEnter);
        vi.addEventListener("keydown", stopEnter);
        const rm = K.closeButton(() => { customFields.splice(idx, 1); renderFields(); }, "Remove field");
        r.append(li, vi, rm); fieldsBox.append(r);
      });
    }
    renderFields();
    const addFieldBtn = K.button("Add field", {variant: "quiet", size: "sm", run: () => { customFields.push({label: "FIELD", value: "=Param"}); renderFields(); }});
    const useCustomBtn = K.button("Use custom title block", {size: "sm", run: () => {
      host.edit(() => {
        if (!plain(doc.sheet)) doc.sheet = {};
        doc.sheet.titleBlock = "custom";
        doc.sheet.customTitleBlock = {width: doc.sheet.customTitleBlock?.width || 96, height: Math.max(16, Math.ceil(customFields.length / 2) * 8), fields: clone(customFields)};
      }, "Update custom title block", [{doc, items: [], fields: ["sheet"]}]);
      host.info?.("Updated custom title block on " + doc.name + ".");
      dlg?.close();
    }});
    const customActions = el("div", null, "sch-tpl-actions"); customActions.append(addFieldBtn, useCustomBtn);
    body.append(K.section("Custom title block fields", {}, fieldsBox, customActions));

    refillTemplates();

    const applySelected = () => {
      const tpl = list(project).find(t => t.id === tplSel.value); if (!tpl) return;
      if (scopeSel.value === "all") {
        let scopes = [];
        host.edit(() => { scopes = applyToProject(project, tpl, {preserveTitle: preserve.checked}); }, "Apply sheet template to all sheets", () => scopes);
        host.info?.("Applied template “" + tpl.name + "” to " + scopes.length + " sheet" + (scopes.length === 1 ? "" : "s") + ".");
      } else {
        host.edit(() => applyTemplate(doc, tpl, {preserveTitle: preserve.checked}), "Apply sheet template", [{doc, items: [], fields: ["sheet"]}]);
        host.info?.("Applied template “" + tpl.name + "” to " + doc.name + ".");
      }
    };

    dlg = WaffleShell.dialog({
      title: "Sheet templates & title block",
      className: "sch-tpl-dialog",
      label: "Sheet templates and title blocks",
      body: [body],
      actions: [
        {label: "Close"},
        {label: "Apply template", primary: true, run: applySelected}
      ]
    });
    return dlg;
  }

  globalThis.WaffleNavCommon?.ready(h => h.registerAction("sch-sheet-template", () => open(h)));

  return Object.freeze({BUILTIN, list, capture, saveUserTemplate, deleteUserTemplate, applyTemplate, applyToProject, open});
})();
