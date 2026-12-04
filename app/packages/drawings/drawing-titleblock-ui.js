"use strict";
// WaffleDrawingTitleBlockUI: interactive Title Block Editor and Sheet Templates dialogs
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
    input.dispatchEvent(new Event("input", {bubbles: true}));
  }

  // Paint the live title block preview onto a crisp HiDPI canvas.
  function renderPreview(canvas, project, doc, draftTB, sheetIndex) {
    const DV = V(), DT = T(), D = DR();
    if (!canvas || !DV || !DT || !D) return null;
    const previewDoc = {...doc, drawing: {...doc.drawing, titleBlock: DT.normalizeTitleBlock(draftTB)}};
    const ctx = D.contextFor(project, previewDoc, {});
    const baseF = DV.titleFields(ctx, sheetIndex);
    const resolved = DT.resolveTitleBlock(ctx, sheetIndex, baseF);

    const dpr = Math.max(1, Math.min(2, globalThis.devicePixelRatio || 1));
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

  // ------------------------------------------------------------------ Title Block Editor dialog
  async function openTitleBlockEditor(host, opts = {}) {
    const K = await kit(), DT = T(), DV = V(), D = DR();
    if (!K || !DT || !DV || !D) return null;
    const doc = host?.doc?.();
    if (!doc || doc.kind !== "drawing") {
      host?.info?.("Open a drawing first: Project › Add New Drawing…");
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

    const targetDoc = document;
    const dialog = targetDoc.createElement("dialog");
    dialog.className = "work-dialog drawing-tb-dialog";
    dialog.setAttribute("aria-label", "Title Block Editor");

    const title = targetDoc.createElement("h2");
    title.textContent = "Title Block Editor";

    const body = targetDoc.createElement("div");
    body.className = "drawing-tb-body";

    // Live title block preview surface
    const previewWrap = targetDoc.createElement("div");
    previewWrap.className = "drawing-tb-preview-wrap";
    const previewCanvas = targetDoc.createElement("canvas");
    previewCanvas.className = "drawing-tb-preview";
    previewCanvas.setAttribute("aria-label", "Live title block preview");
    previewWrap.append(previewCanvas);

    const resolvedLine = K.statusLine("Tokens like =Title, =Revision, =BoardThickness resolve live.", {tone: "info"});
    let lastInput = null;

    const refresh = () => {
      const res = renderPreview(previewCanvas, project, doc, draft, sheetIndex);
      if (res) {
        const summary = [res.fields.title, res.fields.revision ? "Rev " + res.fields.revision : "", res.fields.sheet, res.tokens.boardthickness || ""].filter(Boolean).join(" · ");
        resolvedLine.textContent = "Resolved: " + summary;
      }
    };

    // Section 1: Style & live token chips
    const styleSel = K.select(DT.TITLE_BLOCK_STYLES.map(s => [s.id, s.label]), {
      value: draft.style,
      label: "Title block style",
      onChange: v => { draft.style = v; refresh(); }
    });
    const quickTokens = DT.TOKENS.slice(0, 14);
    const tokenChips = K.chips(quickTokens.map(t => {
      const chip = K.button(t.token, {
        variant: "quiet", size: "sm", title: t.desc + " (click to insert)",
        run: () => insertAtCursor(lastInput || fieldInputs.title, t.token)
      });
      return chip;
    }), "Insert live token");

    const layoutSec = K.section("Layout and live tokens", {quiet: true},
      K.propRow("Style", styleSel),
      K.propRow("Insert token", tokenChips, {stacked: true})
    );

    // Section 2: Standard fields
    const fieldGrid = targetDoc.createElement("div");
    fieldGrid.className = "drawing-tb-grid";
    const fieldInputs = {};
    const ctx0 = D.contextFor(project, doc, {});
    const base0 = DV.titleFields(ctx0, sheetIndex);

    for (const [key, label, defToken] of FIELD_SPEC) {
      const val = draft.fields[key] ?? "";
      const input = K.field({
        value: val,
        placeholder: base0[key] || defToken,
        label,
        onInput: v => {
          if (v.trim()) draft.fields[key] = v;
          else delete draft.fields[key];
          refresh();
        }
      });
      input.addEventListener("focus", () => { lastInput = input; });
      fieldInputs[key] = input;
      fieldGrid.append(K.propRow(label, input));
    }
    const fieldsSec = K.section("Fields", {quiet: true}, fieldGrid);

    // Section 3: Custom fields (add/edit/remove)
    const customList = targetDoc.createElement("div");
    customList.className = "drawing-tb-custom-list";

    const rebuildCustom = () => {
      customList.replaceChildren();
      if (!draft.customFields.length) {
        customList.append(K.statusLine("No custom fields. Add fields such as =BoardThickness or =LayerCount."));
        return;
      }
      draft.customFields.forEach((cf, idx) => {
        const row = targetDoc.createElement("div");
        row.className = "drawing-tb-custom-row";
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
        draft.customFields.push({id: "cf-" + Date.now().toString(36) + "-" + draft.customFields.length, label: "Thickness", value: "=BoardThickness"});
        rebuildCustom();
        refresh();
      }
    });
    const customSec = K.section("Custom fields", {actions: [addCustomBtn], quiet: true}, customList);
    rebuildCustom();

    body.append(previewWrap, resolvedLine, layoutSec, fieldsSec, customSec);

    // Footer actions: Reset (quiet), Cancel (secondary), Apply (primary)
    const actions = targetDoc.createElement("div");
    actions.className = "ui-dialog-actions";
    const resetBtn = K.button("Reset defaults", {
      variant: "quiet",
      run: () => {
        draft.style = "waffle";
        draft.fields = {};
        draft.customFields = [];
        styleSel.value = "waffle";
        for (const [k] of FIELD_SPEC) fieldInputs[k].value = "";
        rebuildCustom();
        refresh();
      }
    });
    const cancelBtn = K.button("Cancel", {variant: "secondary", run: () => dialog.close()});
    const applyBtn = K.button("Apply", {
      variant: "primary",
      run: () => {
        const clean = DT.normalizeTitleBlock(draft);
        // Sync plain non-token standard fields into drawing.parameters only when explicitly cleared/set? Keep titleBlock authoritative!
        const ops = [{op: "set_title_block", titleBlock: clean}];
        // If user entered plain literal text (no =Token) in company/drawn/etc. and no existing parameter, keep titleBlock clean
        host.edit(() => { D.apply(project, doc, ops); });
        host.info("Title block updated.");
        host.redraw?.();
        dialog.close();
      }
    });
    actions.append(resetBtn, cancelBtn, applyBtn);
    dialog.append(title, body, actions);

    globalThis.WaffleShell?.openDialog?.(dialog, {title, body, actions, initialFocus: fieldInputs.title});
    if (!dialog.open) { targetDoc.body.append(dialog); dialog.showModal(); }
    queueMicrotask(refresh);
    return dialog;
  }

  // ------------------------------------------------------------------ Drawing Templates Manager dialog
  async function openTemplatesDialog(host) {
    const K = await kit(), DT = T(), D = DR();
    if (!K || !DT || !D) return null;
    const project = host?.project?.();
    if (!project) return null;
    const doc = host.doc?.()?.kind === "drawing" ? host.doc() : null;

    const targetDoc = document;
    const dialog = targetDoc.createElement("dialog");
    dialog.className = "work-dialog drawing-tpl-dialog";
    dialog.setAttribute("aria-label", "Drawing Templates");

    const title = targetDoc.createElement("h2");
    title.textContent = "Drawing Templates";

    const body = targetDoc.createElement("div");
    body.className = "drawing-tpl-body";

    const status = K.statusLine("", {tone: "info"});
    let selectedId = "fabrication";

    const listEl = K.list([], {label: "Drawing templates"});
    listEl.classList.add("drawing-tpl-list");

    const detailLine = K.statusLine("", {});

    const renderList = () => {
      listEl.replaceChildren();
      const templates = DT.listTemplates(project);
      if (!templates.some(t => t.id === selectedId)) selectedId = templates[0]?.id || "";
      for (const tpl of templates) {
        const isSel = tpl.id === selectedId;
        const rowActions = [];
        if (!tpl.builtin) {
          rowActions.push(K.iconButton("delete", "Delete template " + tpl.name, {
            size: "sm",
            run: ev => {
              ev.stopPropagation();
              host.edit(() => { DT.deleteTemplate(project, tpl.id); });
              status.textContent = "Deleted template " + tpl.name + ".";
              renderList();
            }
          }));
        }
        const meta = tpl.size + " · " + (tpl.orientation === "portrait" ? "Portrait" : "Landscape") + (tpl.builtin ? "" : " · Custom");
        const row = K.row({
          title: tpl.name,
          detail: tpl.description || "",
          meta,
          icon: "drawing",
          selected: isSel,
          actions: rowActions,
          run: () => {
            selectedId = tpl.id;
            renderList();
          }
        });
        row.setAttribute("role", "option");
        listEl.append(row);
      }
      const cur = templates.find(t => t.id === selectedId);
      detailLine.textContent = cur ? (cur.description || cur.name) : "";
    };

    // Save current drawing as custom template controls
    const nameField = K.field({
      value: doc ? doc.name + " Template" : "Custom Fab Template",
      placeholder: "Template name",
      label: "New template name"
    });
    const saveBtn = K.button("Save current", {
      variant: "quiet", size: "sm", disabled: !doc,
      run: () => {
        if (!doc) return;
        try {
          const tpl = DT.captureTemplate(project, doc, {name: nameField.value.trim() || (doc.name + " Template")});
          let saved;
          host.edit(() => { saved = DT.saveTemplate(project, tpl, {scope: "project"}); });
          selectedId = saved.id;
          status.textContent = "Saved template “" + saved.name + "” to project.";
          renderList();
        } catch (e) { status.textContent = e.message || String(e); }
      }
    });

    const importJsonBtn = K.button("Import JSON…", {
      variant: "quiet", size: "sm",
      run: () => {
        const input = targetDoc.createElement("input");
        input.type = "file"; input.accept = ".json,application/json";
        input.onchange = async () => {
          const f = input.files?.[0];
          if (!f) return;
          try {
            const raw = await f.text();
            const tpl = DT.importTemplateJSON(raw);
            let saved;
            host.edit(() => { saved = DT.saveTemplate(project, tpl, {scope: "project"}); });
            selectedId = saved.id;
            status.textContent = "Imported template “" + saved.name + "”.";
            renderList();
          } catch (e) { status.textContent = e.message || String(e); }
        };
        input.click();
      }
    });

    const exportJsonBtn = K.button("Export JSON", {
      variant: "quiet", size: "sm",
      run: () => {
        const cur = DT.getTemplate(project, selectedId);
        if (!cur) return;
        const json = DT.exportTemplateJSON(cur);
        const blob = new Blob([json], {type: "application/json"});
        const url = URL.createObjectURL(blob);
        const a = targetDoc.createElement("a");
        a.href = url; a.download = (cur.id || "template") + ".waffle-template.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        status.textContent = "Exported “" + cur.name + "” JSON.";
      }
    });

    const replaceViewsCheck = doc ? K.checkbox("Replace views on active sheet", {checked: false}) : null;
    const listSec = K.section("Available templates", {actions: [importJsonBtn, exportJsonBtn]}, listEl, detailLine, ...(replaceViewsCheck ? [replaceViewsCheck] : []));
    const saveSec = doc ? K.section("Save current drawing as template", {actions: [saveBtn], quiet: true}, K.propRow("Name", nameField)) : null;

    body.append(listSec);
    if (saveSec) body.append(saveSec);
    body.append(status);

    const actions = targetDoc.createElement("div");
    actions.className = "ui-dialog-actions";
    const cancelBtn = K.button("Close", {variant: "secondary", run: () => dialog.close()});
    const newBtn = K.button("New Drawing from Template", {
      variant: doc ? "secondary" : "primary",
      run: () => {
        const cur = DT.getTemplate(project, selectedId);
        if (!cur) return;
        const created = D.create(project, {name: cur.name, template: cur, date: new Date()});
        host.edit(() => { project.documents.push(created); });
        host.selectDocument?.(created.id);
        host.info("Created drawing from template “" + cur.name + "”.");
        dialog.close();
      }
    });
    if (doc) {
      const applyBtn = K.button("Apply to Current", {
        variant: "primary",
        run: () => {
          const cur = DT.getTemplate(project, selectedId);
          if (!cur) return;
          const replaceViews = !!replaceViewsCheck?.querySelector?.("input")?.checked;
          host.edit(() => { D.apply(project, doc, [{op: "apply_template", template: cur, replaceViews}]); });
          host.info("Applied template “" + cur.name + "”.");
          host.redraw?.();
          dialog.close();
        }
      });
      actions.append(cancelBtn, newBtn, applyBtn);
    } else {
      actions.append(cancelBtn, newBtn);
    }

    dialog.append(title, body, actions);
    renderList();
    globalThis.WaffleShell?.openDialog?.(dialog, {title, body, actions});
    if (!dialog.open) { targetDoc.body.append(dialog); dialog.showModal(); }
    return dialog;
  }

  return Object.freeze({openTitleBlockEditor, openTemplatesDialog, renderPreview, FIELD_SPEC});
})();
