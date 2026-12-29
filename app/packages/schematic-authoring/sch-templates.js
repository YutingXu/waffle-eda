"use strict";
// Schematic sheet templates and custom title blocks (Design › Sheet templates and title blocks…).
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
    {id: "builtin-a4-standard", name: "A4 landscape · Standard", builtin: true, sheet: {size: "A4", orientation: "landscape", titleBlock: "standard", border: true, showZones: true}},
    {id: "builtin-a3-iso", name: "A3 landscape · ISO 7200", builtin: true, sheet: {size: "A3", orientation: "landscape", titleBlock: "iso", border: true, showZones: true}},
    {id: "builtin-ansi-b", name: "ANSI B · ASME Y14.1", builtin: true, sheet: {size: "ANSI B", orientation: "landscape", titleBlock: "ansi", border: true, showZones: true}},
    {id: "builtin-letter-custom", name: "Letter · Custom title block", builtin: true, sheet: {size: "Letter", orientation: "landscape", titleBlock: "custom", border: true, showZones: true, customTitleBlock: {width: 96, height: 24, fields: DEFAULT_CUSTOM_FIELDS}}},
    {id: "builtin-infinite", name: "Infinite canvas (no border)", builtin: true, sheet: {infinite: true, titleBlock: "none"}}
  ]);

  let memoryStore = [];
  function loadUserTemplates() {
    try { const raw = globalThis.localStorage?.getItem(STORAGE_KEY), parsed = raw && JSON.parse(raw); if (Array.isArray(parsed)) return parsed; } catch {}
    return memoryStore;
  }
  function saveUserTemplates(list) {
    memoryStore = clone(list);
    try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(list)); } catch {}
  }

  function list(project) {
    const out = BUILTIN.map(clone);
    const pushFrom = (src, tag, dedupe) => {
      for (const t of Array.isArray(src) ? src : []) if (plain(t) && t.id && t.name && (!dedupe || !out.some(x => x.id === t.id))) out.push({...clone(t), source: tag});
    };
    pushFrom(project?.sheetTemplates, "project", false);
    pushFrom(loadUserTemplates(), "user", true);
    return out;
  }

  function capture(doc, name = "Custom Template") {
    const cur = globalThis.WaffleSchAppearance?.sheetOf?.(doc) || {}, raw = plain(doc?.sheet) ? doc.sheet : {};
    const sharedParams = {};
    for (const [k, v] of Object.entries(cur.params || {})) if (!PER_SHEET_PARAMS.has(k.toLowerCase())) sharedParams[k] = String(v);
    const sheet = raw.infinite ? {infinite: true, titleBlock: cur.titleBlock || "none"} : {
      size: cur.size || "Altium A4", orientation: cur.orientation || "landscape", titleBlock: cur.titleBlock || "standard",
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
    all.push(clone(tpl)); saveUserTemplates(all); return tpl;
  }
  const deleteUserTemplate = id => saveUserTemplates(loadUserTemplates().filter(t => t.id !== id));

  function applyTemplate(doc, tpl, {preserveTitle = true} = {}) {
    if (!doc || doc.kind !== "schematic" || !plain(tpl?.sheet)) return false;
    const prevParams = plain(doc.sheet?.params) ? doc.sheet.params : {}, next = clone(tpl.sheet);
    const mergedParams = {...(plain(next.params) ? next.params : {})};
    if (preserveTitle) for (const [k, v] of Object.entries(prevParams)) if (PER_SHEET_PARAMS.has(k.toLowerCase()) || !(k in mergedParams)) mergedParams[k] = v;
    if (Object.keys(mergedParams).length) next.params = mergedParams; else delete next.params;
    doc.sheet = next;
    return true;
  }
  function applyToProject(project, tpl, opts = {}) {
    const touched = [];
    for (const d of project?.documents || []) if (d.kind === "schematic" && applyTemplate(d, tpl, opts)) touched.push({doc: d, items: [], fields: ["sheet"]});
    return touched;
  }

  // ------------------------------------------------------------------ UI
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);

  // Three sections whose commands sit on their head rows; the custom fields are a flush table of in-cell editors whose
  // remove action shows on the row under the pointer or focus.
  async function open(host) {
    const doc = host?.doc?.();
    if (!doc || doc.kind !== "schematic") { host?.info?.("Open a schematic sheet first."); return null; }
    // The dialog edits the sheet and project it opened on, or nothing.
    const cmd = WaffleProjectSession.command(host);
    const K = WaffleUIKit;
    const stopEnter = e => { if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); } };

    const canDelete = id => list(cmd.project).some(t => t.id === id && t.source === "user");
    const tplSel = K.select([], {label: "Sheet template", onChange: () => { delBtn.disabled = !canDelete(tplSel.value); }});
    const delBtn = K.button("Delete…", {variant: "quiet", size: "sm", run: async () => {
      const id = tplSel.value, name = list(cmd.project).find(t => t.id === id)?.name;
      if (!canDelete(id) || !await WaffleShell.confirm("It is deleted for all your projects. This cannot be undone.", {title: "Delete the template " + name + "?", confirmLabel: "Delete", danger: true})) return;
      deleteUserTemplate(id); refillTemplates();
    }});
    function refillTemplates(pickId) {
      const all = list(cmd.project);
      tplSel.replaceChildren(...all.map(t => new Option(t.name + (t.builtin ? "" : t.source === "project" ? " (project)" : " (saved)"), t.id)));
      if (pickId && all.some(t => t.id === pickId)) tplSel.value = pickId;
      delBtn.disabled = !canDelete(tplSel.value);
    }
    const scopeSel = K.select([["current", "This sheet (" + (doc.name || "Sheet") + ")"], ["all", "All schematic sheets"]], {value: "current", label: "Apply template to"});
    const preserveRow = K.checkbox("Preserve per-sheet title and document number", {checked: true}), preserve = preserveRow.firstElementChild;
    const applySection = K.section("Apply template", {}, K.propRow("Template", K.fieldWith(tplSel, delBtn)), K.propRow("Apply to", scopeSel), K.propRow("", preserveRow));

    const saveName = K.field({placeholder: "Template name (e.g. Company A3)", label: "Template name"}); saveName.spellcheck = false;
    const saveCurrent = () => {
      const name = saveName.value.trim();
      if (!name) { saveName.setAttribute("aria-invalid", "true"); saveName.focus(); return; }
      saveName.removeAttribute("aria-invalid");
      const tpl = saveUserTemplate(capture(cmd.doc, name));
      saveName.value = ""; refillTemplates(tpl.id);
      host.info?.("Saved sheet template “" + tpl.name + "”.");
    };
    saveName.addEventListener("input", () => saveName.removeAttribute("aria-invalid"));
    saveName.addEventListener("keydown", e => { if (e.key === "Enter") { stopEnter(e); saveCurrent(); } });
    const saveSection = K.section("Save current sheet as template", {actions: [K.button("Save template", {variant: "quiet", size: "sm", run: saveCurrent})]}, K.propRow("Name", saveName));

    const customFields = clone(doc.sheet?.customTitleBlock?.fields || DEFAULT_CUSTOM_FIELDS), unchanged = WaffleProjectSession.holdValue(() => cmd.doc.sheet?.customTitleBlock);
    const table = el("table", null, "ui-table ui-sheet-fields"), headRow = el("tr"), rows = el("tbody"), thead = el("thead");
    headRow.append(el("th", "Caption"), el("th", "Value"), el("th"));
    thead.append(headRow); table.append(thead, rows);
    function renderFields() {
      rows.replaceChildren(...customFields.map((f, idx) => {
        const li = K.field({value: f.label || "", label: "Field caption", onInput: v => { f.label = v; }});
        const vi = K.field({value: f.value || "", placeholder: "=Title", label: "Field value", onInput: v => { f.value = v; }});
        li.addEventListener("keydown", stopEnter); vi.addEventListener("keydown", stopEnter);
        const actions = el("span", null, "ui-row-actions"), tr = el("tr"), cells = [el("td"), el("td"), el("td")];
        actions.dataset.reveal = "";
        actions.append(K.iconButton("delete", "Remove " + (f.label || "field"), {size: "sm", run: () => { customFields.splice(idx, 1); renderFields(); }}));
        cells[0].append(li); cells[1].append(vi); cells[2].append(actions); tr.append(...cells);
        return tr;
      }));
    }
    renderFields();
    const fieldsSection = K.section("Custom title block fields", {actions: [K.iconButton("plus", "Add field", {size: "sm", run: () => { customFields.push({label: "FIELD", value: "=Param"}); renderFields(); }})]}, table);

    refillTemplates();
    const applySelected = () => {
      const {project, doc} = cmd, tpl = list(project).find(t => t.id === tplSel.value), opts = {preserveTitle: preserve.checked};
      if (!tpl) return;
      if (scopeSel.value === "all") {
        let scopes = [];
        if (cmd.edit(() => { scopes = applyToProject(project, tpl, opts); }, "Apply sheet template to all sheets", () => scopes) === false) return false;
        host.info?.("Applied template “" + tpl.name + "” to " + scopes.length + " sheet" + (scopes.length === 1 ? "" : "s") + ".");
      } else {
        if (cmd.edit(() => applyTemplate(doc, tpl, opts), "Apply sheet template", [{doc, items: [], fields: ["sheet"]}]) === false) return false;
        host.info?.("Applied template “" + tpl.name + "” to " + doc.name + ".");
      }
    };
    const useCustom = () => {
      if (!unchanged()) { host.info?.("The sheet's title block changed. Reopen Sheet templates and title blocks."); return false; }
      const {doc} = cmd, applied = cmd.edit(() => {
        if (!plain(doc.sheet)) doc.sheet = {};
        doc.sheet.titleBlock = "custom";
        doc.sheet.customTitleBlock = {width: doc.sheet.customTitleBlock?.width || 96, height: Math.max(16, Math.ceil(customFields.length / 2) * 8), fields: clone(customFields)};
      }, "Update custom title block", [{doc, items: [], fields: ["sheet"]}]);
      if (applied === false) return false;
      host.info?.("Updated custom title block on " + doc.name + ".");
    };
    return WaffleShell.dialog({
      title: "Sheet templates and title blocks", labelWidth: 120, body: [applySection, saveSection, fieldsSection],
      actions: [{label: "Use custom title block", run: useCustom}, {label: "Cancel", role: "dismiss"}, {label: "Apply template", role: "primary", run: applySelected}]
    });
  }

  globalThis.WaffleNavCommon?.ready(h => h.registerAction("sch-sheet-template", () => open(h)));
  return Object.freeze({BUILTIN, list, capture, saveUserTemplate, deleteUserTemplate, applyTemplate, applyToProject, open});
})();
