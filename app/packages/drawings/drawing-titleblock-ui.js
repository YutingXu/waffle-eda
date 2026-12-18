"use strict";
// WaffleDrawingTitleBlockUI: the Title block editor and Drawing templates dialogs
// for drawing documents (drawing.js). Built strictly from WaffleUIKit and WaffleShell
// (docs/ui-library.md: compact rows, no boxes inside boxes, soft-fill buttons, one primary action).
globalThis.WaffleDrawingTitleBlockUI = (() => {
  const T = () => globalThis.WaffleDrawingTemplates;
  const V = () => globalThis.WaffleDrawingViews;
  const DR = () => globalThis.WaffleDrawing;
  const clone = v => v === undefined ? v : JSON.parse(JSON.stringify(v));

  async function kit() {
    if (globalThis.WaffleUIKit) return globalThis.WaffleUIKit;
    if (globalThis.WaffleLazy?.need) return await globalThis.WaffleLazy.need("WaffleUIKit");
    return null;
  }

  const FIELD_SPEC = [
    ["title", "Title", "=Title"],
    ["number", "Drawing number", "=DocumentNumber"],
    ["revision", "Revision", "=Revision"],
    ["date", "Date", "=Date"],
    ["drawn", "Drawn by / Author", "=DrawnBy"],
    ["checked", "Checked by", "=CheckedBy"],
    ["approved", "Approved by", "=ApprovedBy"],
    ["company", "Company", "=Company"],
    ["scale", "Scale", "=Scale"],
    ["sheet", "Sheet format", "=Sheet"],
    ["units", "Units", "=Units"]
  ];

  function insertAtCursor(input, token) {
    if (!input) return;
    const start = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length;
    const end = typeof input.selectionEnd === "number" ? input.selectionEnd : input.value.length;
    input.value = input.value.slice(0, start) + token + input.value.slice(end);
    input.focus();
    try { input.setSelectionRange(start + token.length, start + token.length); } catch { /* ignore */ }
    const Ev = input.ownerDocument?.defaultView?.Event || globalThis.Event;
    if (Ev) input.dispatchEvent(new Ev("input", {bubbles: true}));
  }

  function setStatus(el, msg) {
    if (!el) return;
    const inner = el.querySelector?.(".ui-status-text");
    if (inner) inner.textContent = msg;
    else el.textContent = msg;
  }

  function docForHost(host) {
    return host?.canvas?.()?.ownerDocument || host?.element?.ownerDocument || globalThis.document;
  }

  // Paint the live title block preview onto a crisp HiDPI canvas.
  function renderPreview(canvas, project, doc, draftTB, sheetIndex) {
    const DV = V(), DT = T(), D = DR();
    if (!canvas || !DV || !DT || !D) return null;
    const previewDoc = {...doc, drawing: {...doc.drawing, titleBlock: DT.normalizeTitleBlock(draftTB)}};
    const ctx = D.contextFor(project, previewDoc, {});
    const baseF = DV.titleFields(ctx, sheetIndex);
    const resolved = DT.resolveTitleBlock(ctx, sheetIndex, baseF);

    const win = canvas.ownerDocument?.defaultView || globalThis;
    const dpr = Math.max(1, Math.min(4, win.devicePixelRatio || 1));
    const cssW = Math.max(320, canvas.clientWidth || 500);
    const padMm = 3;
    const scale = cssW / (resolved.w + padMm * 2);
    const cssH = Math.round((resolved.h + padMm * 2) * scale);
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.max(60, Math.round(cssH * dpr));

    const c = canvas.getContext("2d");
    if (!c) return resolved;
    c.save();
    c.scale(dpr, dpr);
    c.fillStyle = "#ffffff";
    c.fillRect(0, 0, cssW, cssH);
    c.scale(scale, scale);
    DV.paintTitleBlock(c, resolved, padMm, padMm, {paper: "#ffffff", ink: "#000000", muted: "#4a4a4a", px: 1 / scale});
    c.restore();
    return resolved;
  }

  // ------------------------------------------------------------------ Title block editor dialog
  // Rail and stage (docs/ui-library.md › Panels and list-detail): the fields in the rail, the live preview and the
  // token chips on the stage, the resolved summary in the footer status.
  async function openTitleBlockEditor(host, opts = {}) {
    const K = await kit(), DT = T(), DV = V(), D = DR();
    if (!K || !DT || !DV || !D) return null;
    const doc = host?.doc?.();
    if (!doc || doc.kind !== "drawing") {
      host?.info?.("Open a drawing first: Project › Add drawing…");
      return null;
    }
    const project = host.project();
    const sheetIndex = Math.max(0, Math.min((doc.drawing?.sheets?.length || 1) - 1, opts.sheetIndex || 0));
    const existing = DT.normalizeTitleBlock(doc.drawing?.titleBlock) || {};
    const draft = {
      style: existing.style || "waffle",
      fields: {...(existing.fields || {})},
      customFields: clone(existing.customFields || [])
    };
    const targetDoc = docForHost(host);
    const previewCanvas = K.el("canvas");
    previewCanvas.setAttribute("aria-label", "Live title block preview");
    const well = K.el("div", "ui-cad-well");
    well.dataset.face = "paper";
    well.append(previewCanvas);
    const resolvedLine = K.statusLine("Tokens like =Title, =Revision, =BoardThickness resolve live.");
    let lastInput = null;

    const refresh = () => {
      const res = renderPreview(previewCanvas, project, doc, draft, sheetIndex);
      if (res) {
        const summary = [res.fields.title, res.fields.revision ? "Rev " + res.fields.revision : "", res.fields.sheet, res.tokens.boardthickness || ""].filter(Boolean).join(" · ");
        setStatus(resolvedLine, "Resolved: " + summary);
      }
    };

    const styleSel = K.select(DT.TITLE_BLOCK_STYLES.map(s => [s.id, s.label]), {
      value: draft.style,
      label: "Title block style",
      onChange: v => { draft.style = v; refresh(); }
    });
    const tokenChips = K.chips(DT.TOKENS.map(t => K.chip(t.token, {
      pressed: false,
      title: t.desc + " (click to insert)",
      onToggle: (_on, chipEl) => {
        chipEl?.setAttribute?.("aria-pressed", "false");
        const targetInput = (lastInput && lastInput.isConnected !== false) ? lastInput : fieldInputs.title;
        insertAtCursor(targetInput, t.token);
      }
    })), "Insert live token");

    const fieldInputs = {};
    const base0 = DV.titleFields(D.contextFor(project, doc, {}), sheetIndex);
    const fieldRows = FIELD_SPEC.map(([key, label, defToken]) => {
      const input = K.field({
        value: draft.fields[key] ?? "",
        placeholder: base0[key] || defToken,
        label,
        short: key === "revision",
        onInput: v => {
          if (v.trim()) draft.fields[key] = v;
          else delete draft.fields[key];
          refresh();
        }
      });
      input.addEventListener("focus", () => { lastInput = input; });
      fieldInputs[key] = input;
      return K.propRow(label, input);
    });

    // Custom fields: a label and a value per row, each removable.
    const customList = K.el("div", "drawing-tb-custom-list");
    const customInputs = new Set();
    const rebuildCustom = () => {
      if (lastInput && (customInputs.has(lastInput) || customList.contains?.(lastInput))) lastInput = null;
      customInputs.clear();
      customList.replaceChildren();
      if (lastInput && lastInput.isConnected === false) lastInput = null;
      if (!draft.customFields.length) {
        customList.append(K.empty({text: "No custom fields. Add fields such as =BoardThickness or =LayerCount."}));
        return;
      }
      draft.customFields.forEach((cf, idx) => {
        const row = K.el("div", "drawing-tb-custom-row");
        const labelIn = K.field({
          value: cf.label || "",
          placeholder: "Field label",
          label: "Custom field " + (idx + 1) + " label",
          onInput: v => { cf.label = v; refresh(); }
        });
        const valIn = K.field({
          value: cf.value || "",
          placeholder: "Value or =Token",
          label: "Custom field " + (idx + 1) + " value",
          onInput: v => { cf.value = v; refresh(); }
        });
        customInputs.add(labelIn);
        customInputs.add(valIn);
        labelIn.addEventListener("focus", () => { lastInput = labelIn; });
        valIn.addEventListener("focus", () => { lastInput = valIn; });
        const rm = K.iconButton("delete", "Remove custom field", {
          size: "sm",
          run: () => {
            draft.customFields.splice(idx, 1);
            rebuildCustom();
            refresh();
          }
        });
        row.append(labelIn, valIn, rm);
        customList.append(row);
      });
    };
    const addCustomBtn = K.button("Add field", {
      variant: "quiet", size: "sm",
      run: () => {
        if (draft.customFields.length >= 16) return;
        const cfId = globalThis.Waffle?.id?.() || ("cf-" + Date.now().toString(36) + "-" + draft.customFields.length);
        draft.customFields.push({id: cfId, label: "Thickness", value: "=BoardThickness"});
        rebuildCustom();
        refresh();
      }
    });
    rebuildCustom();

    // One block in the rail, so the sections keep the library's spacing between them and not the rail's gap as well.
    const sections = K.el("div");
    sections.append(K.section("Layout", {}, K.propRow("Style", styleSel)),
      K.section("Fields", {}, ...fieldRows),
      K.section("Custom fields", {actions: [addCustomBtn]}, customList));
    const rail = K.el("div", "ui-workspace-controls"), stage = K.el("div", "ui-workspace-stage"), split = K.el("div", "ui-split-workspace");
    rail.append(sections);
    stage.append(K.section("Preview", {}, well), K.section("Live tokens", {note: "Click a token to insert it in the last field you edited."}, tokenChips));
    split.append(rail, stage);

    const dialog = globalThis.WaffleShell.dialog({
      title: "Title block editor", size: "large", body: [split], status: resolvedLine, labelWidth: 120, doc: targetDoc,
      initialFocus: fieldInputs.title,
      actions: [
        {label: "Restore defaults", role: "utility", run: () => {
          draft.style = "waffle";
          draft.fields = {};
          draft.customFields = [];
          styleSel.value = "waffle";
          for (const [k] of FIELD_SPEC) fieldInputs[k].value = "";
          rebuildCustom();
          refresh();
          return false;
        }},
        {label: "Cancel", role: "dismiss"},
        {label: "Apply", role: "primary", run: () => {
          if (host.project() !== project || host.doc?.() !== doc) return;
          const ops = [{op: "set_title_block", titleBlock: DT.normalizeTitleBlock(draft)}];
          if (!host.edit(() => { D.apply(project, doc, ops); }, "Edit title block")) return false;
          host.info("Title block updated.");
          host.redraw?.();
        }}
      ],
      onClose: () => ro?.disconnect?.()
    });
    const win = targetDoc.defaultView || globalThis;
    const ro = typeof win.ResizeObserver === "function" ? new win.ResizeObserver(() => refresh()) : null;
    ro?.observe(well);
    queueMicrotask(refresh);
    return dialog;
  }

  // ------------------------------------------------------------------ Drawing templates dialog
  async function openTemplatesDialog(host) {
    const K = await kit(), DT = T(), D = DR();
    if (!K || !DT || !D) return null;
    const project = host?.project?.();
    if (!project) return null;
    const doc = host.doc?.()?.kind === "drawing" ? host.doc() : null;
    const targetDoc = docForHost(host);
    let dialog = null, selectedId = "fabrication";
    // Results and errors go to the footer status.
    const status = text => dialog?.update({status: text});

    const listEl = K.list([], {label: "Drawing templates"});
    let renderedRows = [];
    const selectTemplate = (id, focusRow = false) => {
      selectedId = id;
      renderList(focusRow);
    };
    const renderList = (focusSelected = false) => {
      listEl.replaceChildren();
      renderedRows = [];
      const templates = DT.listTemplates(project);
      if (!templates.some(t => t.id === selectedId)) selectedId = templates[0]?.id || "";
      templates.forEach((tpl, idx) => {
        const isSel = tpl.id === selectedId, shown = DT.labelOf(tpl);
        const rowActions = [];
        if (!tpl.builtin) {
          rowActions.push(K.iconButton("delete", "Delete template " + tpl.name, {
            size: "sm",
            run: ev => {
              ev.stopPropagation();
              if (tpl.scope === "user") {
                try {
                  DT.deleteTemplate(project, tpl.id, {scope: "user"});
                  status("Deleted user template “" + tpl.name + "”.");
                  renderList();
                } catch (e) { status(e.message || String(e)); }
              } else {
                if (host.project() !== project) { dialog.close(); return; }
                if (!host.edit(() => { DT.deleteTemplate(project, tpl.id, {scope: "project"}); }, "Delete drawing template")) return;
                status("Deleted template “" + tpl.name + "”.");
                renderList();
              }
            }
          }));
        }
        const scopeTag = tpl.builtin ? "" : (tpl.scope === "user" ? " · User" : " · Project");
        const meta = tpl.size + " · " + (tpl.orientation === "portrait" ? "Portrait" : "Landscape") + scopeTag;
        // No run on K.row: a div[role=option] row, so its delete button is never a button inside a button.
        const row = K.row({title: shown.name, detail: shown.description, meta, icon: "drawing", selected: isSel, actions: rowActions});
        row.tabIndex = isSel ? 0 : -1;
        row.dataset.templateId = tpl.id;
        row.addEventListener("click", ev => {
          if (ev.target?.closest?.("button")) return;
          selectTemplate(tpl.id);
        });
        row.addEventListener("keydown", ev => {
          if (ev.target?.closest?.("button")) return;
          const to = {ArrowDown: templates[Math.min(templates.length - 1, idx + 1)], ArrowUp: templates[Math.max(0, idx - 1)],
            Home: templates[0], End: templates.at(-1), Enter: tpl, " ": tpl}[ev.key];
          if (!to) return;
          ev.preventDefault();
          selectTemplate(to.id, true);
        });
        listEl.append(row);
        renderedRows.push(row);
      });
      if (focusSelected) renderedRows.find(r => r.dataset.templateId === selectedId)?.focus?.();
    };

    // Save the current drawing as a template (Project or User scope); the same scope receives an imported one.
    const nameField = K.field({
      value: doc ? doc.name + " Template" : "Custom Fab Template",
      placeholder: "Template name",
      label: "New template name"
    });
    const scopeSel = K.select([["project", "Project"], ["user", "User (all projects)"]], {
      value: "project",
      label: "Template scope"
    });
    const saveBtn = K.button("Save current", {
      variant: "quiet", size: "sm", disabled: !doc,
      run: () => {
        if (!doc) return;
        if (host.project() !== project || host.doc?.() !== doc) { dialog.close(); return; }
        try {
          const scope = scopeSel.value === "user" ? "user" : "project";
          const tpl = DT.captureTemplate(project, doc, {name: nameField.value.trim() || (doc.name + " Template")});
          let saved = null;
          if (scope === "user") {
            saved = DT.saveTemplate(project, tpl, {scope: "user"});
          } else {
            if (!host.edit(() => { saved = DT.saveTemplate(project, tpl, {scope: "project"}); }, "Save drawing template")) return;
          }
          if (!saved?.id) return;
          selectedId = saved.id;
          status("Saved template “" + saved.name + "” to " + scope + ".");
          renderList();
        } catch (e) { status(e.message || String(e)); }
      }
    });
    // Enter in the name saves the template, not the dialog's primary.
    nameField.addEventListener("keydown", e => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        saveBtn.click();
      }
    });

    const importJsonBtn = K.button("Import JSON…", {
      variant: "quiet", size: "sm",
      run: async () => {
        const pick = host?.pickFile || globalThis.WaffleIO?.pickFile;
        if (!pick) { status("File picker is unavailable."); return; }
        try {
          const f = await pick([".json", ".waffle-template.json"], {doc: targetDoc});
          if (!f) return;
          const limit = DT.MAX_TEMPLATE_BYTES || 512 * 1024;
          if (typeof f === "object" && typeof f.size === "number" && f.size > limit) {
            throw Error("Drawing template JSON exceeds the 512 KB size limit.");
          }
          const raw = typeof f === "string"
            ? f
            : typeof f.text === "function"
              ? await f.text()
              : typeof f.text === "string"
                ? f.text
                : f.arrayBuffer ? new TextDecoder().decode(await f.arrayBuffer()) : "";
          const tpl = DT.importTemplateJSON(raw);
          const scope = scopeSel.value === "user" ? "user" : "project";
          let saved = null;
          if (scope === "user") {
            saved = DT.saveTemplate(project, tpl, {scope: "user"});
          } else {
            if (host.project() !== project) { dialog.close(); return; }
            if (!host.edit(() => { saved = DT.saveTemplate(project, tpl, {scope: "project"}); }, "Import drawing template")) return;
          }
          if (!saved?.id) return;
          selectedId = saved.id;
          status("Imported template “" + saved.name + "”.");
          renderList();
        } catch (e) { status(e.message || String(e)); }
      }
    });
    const exportJsonBtn = K.button("Export JSON…", {
      variant: "quiet", size: "sm",
      run: async () => {
        const cur = DT.getTemplate(project, selectedId);
        if (!cur) return;
        const exporter = host?.exportFile || globalThis.WaffleIO?.exportFile;
        if (!exporter) { status("File export is unavailable."); return; }
        try {
          const json = DT.exportTemplateJSON(cur);
          const safeId = String(cur.id || "template").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-");
          const saved = await exporter(safeId + ".waffle-template.json", json);
          if (saved !== false) status("Exported “" + DT.labelOf(cur).name + "” JSON.");
        } catch (e) { status(e.message || String(e)); }
      }
    });

    const replaceViewsCheck = doc ? K.checkbox("Replace views on active sheet", {checked: false}) : null;
    const body = doc
      ? [listEl, replaceViewsCheck, K.section("Save current drawing as template", {actions: [saveBtn]}, K.propRow("Name", nameField), K.propRow("Scope", scopeSel))]
      : [listEl, K.propRow("Import scope", scopeSel)];
    renderList();

    const newDrawing = {label: "New drawing", role: doc ? "alternative" : "primary", run: () => {
      if (host.project() !== project) return;
      const cur = DT.getTemplate(project, selectedId);
      if (!cur) return false;
      const created = D.create(project, {name: cur.name, template: cur, date: new Date()});
      if (!host.edit(() => { project.documents.push(created); }, "New drawing from template")) return false;
      host.selectDocument?.(created.id);
      host.info("Created drawing from template “" + DT.labelOf(cur).name + "”.");
    }};
    const applyToCurrent = {label: "Apply to current", role: "primary", run: () => {
      if (host.project() !== project || host.doc?.() !== doc) return;
      const cur = DT.getTemplate(project, selectedId);
      if (!cur) return false;
      const replaceViews = !!replaceViewsCheck.querySelector("input").checked;
      if (!host.edit(() => { D.apply(project, doc, [{op: "apply_template", template: cur, replaceViews}]); }, "Apply drawing template")) return false;
      host.info("Applied template “" + DT.labelOf(cur).name + "”.");
      host.redraw?.();
    }};
    dialog = globalThis.WaffleShell.dialog({
      title: "Drawing templates", frame: "banded", headActions: [importJsonBtn, exportJsonBtn], body, labelWidth: 120, doc: targetDoc,
      initialFocus: () => renderedRows.find(r => r.dataset.templateId === selectedId) || renderedRows[0],
      actions: [{label: "Cancel", role: "dismiss"}, newDrawing, ...(doc ? [applyToCurrent] : [])]
    });
    return dialog;
  }

  return Object.freeze({openTitleBlockEditor, openTemplatesDialog, renderPreview, FIELD_SPEC});
})();
