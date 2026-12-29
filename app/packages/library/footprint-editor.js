"use strict";
if (!globalThis.WafflePartBody && typeof require === "function") require("../mcad-dxf/part-body.js");
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
// Graphical footprint editor. It opens as a large modal work surface over the design
// rather than as a document tab: a footprint is a library def, not a project document,
// so it keeps its own undo history and is committed to the project as ONE undo step
// (with "Update parts" applied) when saved, and Cancel leaves the project untouched.
// The canvas is the board renderer itself (WaffleCanvas), so pads, silk and text look
// exactly as they will on a placed part.
//
// Headless helpers (no DOM):
//   WaffleFootprintEditor.padArray(template, spec) -> pads  (linear, circular, grid)
//   WaffleFootprintEditor.incrementNumber("A9") -> "A10";  nextNumber(pads)
//   WaffleFootprintEditor.renumber(pads, order, {start, step}) -> pads (in place)
//   WaffleFootprintEditor.layerShape(key) -> {style, layer, width, keepout?}
//   WaffleFootprintEditor.customPadFromPolygon(points, opts) -> pad
//   WaffleFootprintEditor.normalizePadStack(pad, mode, innerLayers) -> pad
//   WaffleFootprintEditor.setPadStackLayer(pad, layer, patch) -> pad
//   WaffleFootprintEditor.setPadSlot(pad, spec) -> pad; slotGeometry(pad)
//   WaffleFootprintEditor.generatePasteWindows(pad, spec); pasteWindowFromRect(pad, a, b)
//   WaffleFootprintEditor.arcFrom3Points(a, m, b); arcFromCenter(c, r, start, sweep); arcShape(arc, layer)
//   WaffleFootprintEditor.filledPolygonShape(points, layer)
//   WaffleFootprintEditor.createExtrudedBody(spec); createStepBody(spec); addBody3d/updateBody3d/removeBody3d/listBodies3d
//   WaffleFootprintEditor.build3DScene(fp, opts); project3DScene(scene, cam, vp); render3DPreview(ctx, fp, cam, vp)
globalThis.WaffleFootprintEditor = (() => {
  const A = globalThis.Waffle;
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const clone = v => JSON.parse(JSON.stringify(v));
  const mod = (v, n) => ((v % n) + n) % n;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  // ------------------------------------------------------------------ numbering
  function incrementNumber(n, step = 1) {
    const s = String(n ?? "");
    const m = /^(.*?)(\d+)$/.exec(s);
    if (m) { const v = Math.max(0, +m[2] + step); return m[1] + String(v).padStart(m[2].length > 1 && m[2][0] === "0" ? m[2].length : 0, "0"); }
    if (/^[A-Z]$/i.test(s)) return String.fromCharCode(s.charCodeAt(0) + step);
    return s ? s + "1" : "1";
  }
  function nextNumber(pads) {
    const nums = pads.filter(p => !p.thermalVia).map(p => String(p.number));
    if (!nums.length) return "1";
    const ints = nums.filter(n => /^\d+$/.test(n)).map(Number);
    if (ints.length === nums.length) return String(Math.max(...ints) + 1);
    let n = incrementNumber(nums.at(-1));
    const used = new Set(nums);
    while (used.has(n)) n = incrementNumber(n);
    return n;
  }
  function renumber(pads, order, o = {}) {
    let n = String(o.start ?? "1");
    for (const i of order) { if (pads[i]) pads[i].number = n; n = incrementNumber(n, o.step ?? 1); }
    return pads;
  }
  const ROWS = "ABCDEFGHJKLMNPRTUVWY";
  const rowName = i => globalThis.WaffleFootprintWizard?.rowName ? WaffleFootprintWizard.rowName(i) : (() => { let s = "", n = i; do { s = ROWS[n % ROWS.length] + s; n = Math.floor(n / ROWS.length) - 1; } while (n >= 0); return s; })();

  // ------------------------------------------------------------------ shared editor helpers (used with symbol-editor.js)
  const localPoint = (canvas, e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  function tracePath(c, pts, project, close = false) {
    c.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const q = project ? project(pts[i]) : pts[i];
      if (i) c.lineTo(q[0], q[1]); else c.moveTo(q[0], q[1]);
    }
    if (close) c.closePath();
  }
  function createHistory({snapshot, restore, refresh, dlg, name, save, reveal, cancelDrag}) {
    const undo = [], redo = [];
    let saved = snapshot();
    const {tryClose, settle, sync} = WaffleLeaveProject.editor(dlg, {name, save, reveal,
      state() { const s = snapshot(); return s === saved ? null : s; }});
    return {
      undo, redo,
      push(before) { undo.push(before); if (undo.length > 200) undo.shift(); redo.length = 0; },
      change(fn, onAfter) {
        const before = snapshot();
        fn();
        if (snapshot() !== before) { undo.push(before); if (undo.length > 200) undo.shift(); redo.length = 0; }
        onAfter?.();
        refresh();
      },
      doUndo(back = true) {
        const from = back ? undo : redo, to = back ? redo : undo;
        if (cancelDrag() || !from.length) return;
        to.push(snapshot());
        restore(from.pop());
      },
      refreshSaveButton(button) { button.textContent = sync() ? "Save •" : "Save"; },
      markSaved() { saved = snapshot(); },
      tryClose, settle
    };
  }
  const LIFE_STATES = ["draft", "review", "released", "deprecated", "obsolete"];
  const LIFE_LABELS = {draft: "Draft", review: "In review", released: "Released", deprecated: "Deprecated", obsolete: "Obsolete"};
  function lifecycleOptions() {
    const S = globalThis.WaffleLibraryStore;
    const states = S?.LIFECYCLE_STATES || LIFE_STATES, labels = S?.LIFECYCLE_LABELS || LIFE_LABELS;
    return states.map(st => [st, labels[st] || st]);
  }
  const isObsolete = def => {
    const S = globalThis.WaffleLibraryStore;
    return S?.isPlaceable ? !S.isPlaceable(def) : String(def?.state || "").trim().toLowerCase() === "obsolete";
  };
  function syncPlaceButton(btn, obsolete) {
    btn.disabled = obsolete;
    btn.title = obsolete ? "Obsolete components cannot be placed." : "";
  }
  function report(hint, message) {
    hint.textContent = message;
    hint.classList.add("bad");
    return false;
  }
  function reconcile(ctx, def, hint) {
    try { return ctx.reconcile ? ctx.reconcile(def) : def; }
    catch (e) { return report(hint, e.message); }
  }
  function saveEditor(ctx, def, place, hint) {
    def = reconcile(ctx, def, hint);
    if (!def) return false;
    const fail = msg => report(hint, msg);
    const v = WaffleLibrary.validateDef(def, {footprintWarnings: false}), S = globalThis.WaffleLibraryStore;
    if (!v.ok) return fail(v.errors[0]);
    if (def.state === "released" && S?.canTransition) {
      const chk = S.canTransition(def, "released");
      if (!chk.ok) return fail(chk.errors[0]);
    }
    if (place && isObsolete(def)) return fail(S?.obsoleteMessage ? S.obsoleteMessage(def) : "Obsolete components cannot be placed.");
    hint.classList.remove("bad");
    return ctx.commit?.(def, place) !== false;
  }
  const sameProp = (items, k) => items.every(p => JSON.stringify(p[k]) === JSON.stringify(items[0][k])) ? items[0][k] : undefined;
  const makeRowBox = (el, parent, cls = "fe-pair") => { const d = el("div", null, cls); parent.append(d); return d; };
  // An inspector section: the library section, its actions on the heading row.
  const inspectorSection = (parent, title, actions = []) => { const s = globalThis.WaffleUIKit.section(title, {actions}); parent.append(s); return s; };
  // The tool rail: the tools as the rows of a list, one to a line with its key at the end (the chosen one pressed),
  // then what the editor adds under them (layers, grid, gates).
  function buildToolbar(ui, el, tools, ariaLabel, setTool) {
    const K = globalThis.WaffleUIKit, bar = el("div", null, "ui-workspace-controls"), toolButtons = new Map(), letters = []; bar.dataset.drawingBar = "";
    const rows = tools.map(([id, label, key]) => {
      const meta = el("span", null, "ui-row-meta"), b = K.row({title: label, meta, selected: false, run: () => setTool(id)});
      letters.push([b, label, key, meta]); b.setAttribute("aria-label", label); b.dataset.tool = id; toolButtons.set(id, b);
      return b;
    });
    bar.append(K.list(rows, {role: "toolbar", label: ariaLabel}));
    const nameTools = taken => { for (const [b, label, key, meta] of letters) { const shown = taken(key) ? "" : key; meta.textContent = shown; ui.shortcut(b, label, shown); } };
    return {bar, toolButtons, nameTools};
  }
  // The editor's frame. As a dialog it is the builder's workspace dialog, titled "<editor> · <object>", its footer the key
  // hints, then Save and place · Cancel · Save. As a document tab (asTab) the tab names it, so it has no head, and its
  // footer has no Cancel: the tab's × closes it (createHistory asks first when it is dirty). Save reads "Save •" while
  // there are unsaved changes (the editor's refresh). Enter in a field commits the field, never Save. mount(body) puts
  // the editor in the frame, show() opens the tab; setTitle names the object.
  function editorFrame(ui, el, {asTab, tabId, icon, editor, className, rotateLabel, onSave, onSavePlace, onCancel}) {
    const keys = el("span", null, "fe-keys");
    const place = {label: "Save and place", run: () => { onSavePlace(); return false; }};
    const save = {label: "Save", role: "primary", default: false, run: () => { onSave(); return false; }};
    let dlg, title, mount;
    if (asTab) {
      dlg = ui.editorSurface(editor, className, {tabId, icon});
      title = dlg.heading.querySelector("h2");
      // The tab is the title (the Library reads the name from the detached head).
      dlg.heading.remove();
      const K = globalThis.WaffleUIKit, footer = el("footer", null, "ui-split-foot"), start = el("div", null, "ui-split-foot-start"), end = el("div", null, "ui-split-foot-end");
      place.button = K.button(place.label, {run: place.run}); save.button = K.button(save.label, {variant: "primary", run: save.run});
      start.append(keys); end.append(place.button, save.button); footer.append(start, end);
      mount = body => dlg.append(body, footer);
    } else {
      dlg = WaffleShell.dialog({title: editor, className, size: "workspace", status: keys, body: [],
        actions: [place, {label: "Cancel", role: "dismiss", run: () => { onCancel(); return false; }}, save]});
      title = dlg.querySelector(".ui-dialog-title");
      mount = body => dlg.update({body: [body]});
    }
    dlg.dataset.labelWidth = "96";
    const nameKeys = keyOf => {
      ui.shortcut(save.button, "Save", keyOf("save"));
      ui.editorKeys(keys, [["Save", keyOf("save")], ["Undo", keyOf("undo")], [rotateLabel, keyOf("rotate-ccw")], ["Fit", keyOf(["fit", "fit-document"])], ["Cancel tool", "Escape"]]);
    };
    return {dlg, mount, nameKeys, saveButton: save.button, placeButton: place.button, setTitle: name => { title.textContent = editor + " · " + name; },
      show: () => { if (asTab) ui.showSurface(dlg); }}; // the dialog is open already
  }
  // Puts back a drag that a lost pointer, Escape, Delete or Undo ends, with what was selected. False with none in the hand.
  function abortDrag(drag, clearDrag, restore, render) {
    if (!drag) return false;
    clearDrag();
    if (drag.moved) restore(drag.before, drag.selection); else render();
    return true;
  }
  function bindEditorKeys(dlg, o) {
    // Escape first puts back a drag, then leaves a field, then cancels the drawing, the tool and the selection; with nothing active it closes
    // (a dialog runs its Cancel, a tab asks). Taken before the dialog's own Escape, which is its Cancel; an open list or
    // menu keeps its own Escape.
    dlg.addEventListener("keydown", e => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.target.closest?.("[role=listbox],[role=menu]")) return;
      if (o.cancelDrag()) { e.preventDefault(); return; }
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) { e.target.blur(); o.canvas.focus(); }
      else if (o.getDrawing()) o.cancelDrawing();
      else if (o.getTool() !== "select") o.setTool("select");
      else if (o.hasSelection()) o.clearSelection();
      else if (dlg.matches(".shell-dialog")) return;
      else o.tryClose();
      e.preventDefault();
    }, true);
    const K = globalThis.WaffleKeymap, host = globalThis.WaffleNavHost, fit = () => o.stage.fit();
    // What the editor does for the key map's commands at this moment. One that it cannot do now leaves the key to the
    // editor's own letters.
    const able = () => {
      const own = o.commands();
      return {save: () => o.save(false), undo: () => o.doUndo(), redo: () => o.doUndo(false), "select-all": o.selectAll,
        delete: (o.dragging() || o.hasSelection()) && (() => { if (!o.cancelDrag()) o.onDelete(); }),
        fit, "fit-objects": fit, "fit-document": fit, "zoom-in": () => o.stage.zoom(1.25), "zoom-out": () => o.stage.zoom(.8), "zoom-at": by => o.stage.zoom(by, o.pointer() || undefined),
        "pan-hold": (_, e) => host?.holdPan(e), ...own, rotate: own["rotate-cw"]};
    };
    // The editor for the contexts of the key map, which knows the tools of a sheet.
    const facts = can => ({kind: "schematic", canvas: true, tool: o.placing() ? "place" : "select", held: o.placing() || o.dragging(), count: o.hasSelection() ? 1 : 0, rotatable: !!can.rotate, takesBack: !!can.delete});
    // A key alone: the sequences of a key set begin with letters that are tools here. In a field only Save has its key.
    function binding(e, state, can, field) {
      const accept = ({command: {action, reach}}) => !!can[action] && (!field || reach >= K.REACH.fields), n = K.nodeFor(K.table().root, e, state, !field, accept);
      return n && K.firstPass(n.bindings, state, !field, accept);
    }
    dlg.keyState = () => K.stateOf(facts(able())); // also for the keys of the palettes (paletteSurface)
    dlg.addEventListener("keydown", e => {
      if (e.defaultPrevented || e.isComposing || e.key === "Process" || o.ui.activationKey(e) || e.key === "Escape") return;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName), mod = e.metaKey || e.ctrlKey, k = e.key;
      const can = able(), state = K.stateOf(facts(can)), rec = binding(e, state, can, typing);
      if (rec) {
        const {action, param} = rec.command, run = () => { const act = able()[action]; if (act) act(param, e); };
        e.preventDefault();
        if (e.repeat && !rec.repeatable) return;
        // As on the board: at rest a key that also means Pan turns when it is let go; what is in the hand turns at once.
        if (action.startsWith("rotate") && !state.carrying && host && K.pansToo(e, state)) host.holdPan(e, run); else run();
        return;
      }
      if (typing) { o.onTypingKey?.(e, k); return; }
      if (k === "Tab" && e.target === o.canvas && (o.dragging() || o.getDrawing())) { e.preventDefault(); return; } // the keyboard stays until it is done
      if (k === "Enter") { if (o.onEnter()) e.preventDefault(); return; }
      if (k.startsWith("Arrow")) { e.preventDefault(); o.onArrow(k, e.shiftKey); return; }
      if (o.onExtra?.(e, k.toLowerCase(), mod) || mod || e.altKey) return;
      const letter = k.toUpperCase(), tool = o.tools.find(([, , key]) => key === letter)?.[0], act = tool ? () => o.setTool(tool) : can[o.letters?.[letter]];
      if (act) { e.preventDefault(); act(); }
    });
    // The keys that the chosen set has now, in the footer, on Save and beside the tools: a letter that the set always
    // takes (N for the grid, KiCad-like) names no tool.
    const keyOf = (ids, at) => [].concat(ids).map(id => K.hintKey(id, "schematic", at)).find(key => key && !key.includes(" ")) || "";
    const rest = {...facts({}), tool: "select", held: false, count: 0};
    const taken = letter => { const {delete: _, ...can} = able(); for (const id in can) if (/^(?:rotate|mirror)/.test(id)) delete can[id]; return !!binding({key: letter, code: "Key" + letter}, K.stateOf(rest), can); };
    const nameKeys = () => { o.frame.nameKeys(keyOf); o.nameTools(taken); o.onKeys?.(keyOf); };
    nameKeys();
    dlg.addEventListener("close", K.onChange(nameKeys), {once: true});
  }
  const undoCommands = (kind, detail, undo, redo, doUndo) => [
    ...(undo.length ? [{key: "cmd:" + kind + ":undo", kind: "command", label: "Undo", detail, run: () => doUndo()}] : []),
    ...(redo.length ? [{key: "cmd:" + kind + ":redo", kind: "command", label: "Redo", detail, run: () => doUndo(false)}] : [])
  ];
  // The Checks badge, one rule for both editors: "1 error · 2 warnings", only the counts there are, or "No problems".
  function checkSummary(items) {
    const n = level => items.filter(x => x.level === level).length, errors = n("error"), warnings = n("warning");
    const count = (c, word) => c ? [c + " " + word + (c === 1 ? "" : "s")] : [];
    return {summary: [...count(errors, "error"), ...count(warnings, "warning")].join(" · ") || "No problems", tone: errors ? "danger" : warnings ? "warning" : "success"};
  }
  function renderChecksSection(host, {items, summary, tone, stats, listLabel, actions = [], onSelect, ui, el}) {
    host.replaceChildren();
    const k = globalThis.WaffleUIKit;
    if (k) {
      const rows = items.map(x => k.row({title: x.message, icon: k.dot(x.level === "error" ? "danger" : "warning"), role: onSelect ? undefined : "listitem", ...(onSelect ? {run: () => onSelect(x)} : {})}));
      const listEl = rows.length ? k.list(rows, {role: "list", label: listLabel}) : null;
      const statusEl = k.statusLine(stats);
      host.append(k.section("Checks", {quiet: true, actions: [k.badge(summary, tone), ...actions]}, ...(listEl ? [listEl, statusEl] : [statusEl])));
    } else {
      const ul = el("ul");
      for (const x of items) {
        const li = el("li", onSelect ? null : x.message, "lvl-" + x.level);
        if (onSelect) li.append(ui.button(x.message, () => onSelect(x)));
        ul.append(li);
      }
      host.append(ul);
    }
  }

  // Pad arrays. Every pad copies the template (shape, size, drill, stack, expansions).
  //   linear:   {count, dx, dy}
  //   circular: {count, radius, startAngle, sweep (360 = full circle), rotate, cx, cy}
  //   grid:     {rows, cols, pitchX, pitchY, order: "rows"|"columns"|"snake"|"alpha"}
  // Numbers start at spec.start and step by spec.step; "alpha" names grid pads A1, A2…, B1…
  function padArray(template, spec) {
    const t = {...clone(template), number: undefined};
    delete t.number;
    const out = [], x0 = spec.x ?? template.x ?? 0, y0 = spec.y ?? template.y ?? 0;
    let n = String(spec.start ?? "1");
    const push = (x, y, extra = {}) => {
      const p = {...clone(t), number: n, x: r6(x), y: r6(y), ...extra};
      // Keep per-layer stack offsets relative to the new pad position when cloning a stacked template.
      if (p.padStack && Number.isFinite(template.x) && Number.isFinite(template.y)) {
        const dx = p.x - template.x, dy = p.y - template.y;
        for (const row of Object.values(p.padStack)) {
          if (!row) continue;
          if (Number.isFinite(row.x)) row.x = r6(row.x + dx);
          if (Number.isFinite(row.y)) row.y = r6(row.y + dy);
        }
      }
      out.push(p);
      n = incrementNumber(n, spec.step ?? 1);
    };
    const type = spec.type || "linear";
    if (type === "linear") {
      const count = Math.max(1, Math.min(1024, spec.count | 0));
      for (let i = 0; i < count; i++) push(x0 + i * (spec.dx ?? 0), y0 + i * (spec.dy ?? 0));
    } else if (type === "circular") {
      const count = Math.max(1, Math.min(1024, spec.count | 0)), sweep = spec.sweep ?? 360, R = spec.radius ?? 2;
      const cx = spec.cx ?? x0 - R, cy = spec.cy ?? y0, start = spec.startAngle ?? 180;
      const stepA = Math.abs(sweep) >= 360 ? sweep / count : sweep / Math.max(1, count - 1);
      for (let i = 0; i < count; i++) {
        const a = start + i * stepA, rad = a * Math.PI / 180;
        push(cx + R * Math.cos(rad), cy + R * Math.sin(rad), spec.rotate === false ? {} : {angle: r6(((t.angle || 0) + a - start) % 360)});
      }
    } else if (type === "grid") {
      const rows = Math.max(1, Math.min(128, spec.rows | 0)), cols = Math.max(1, Math.min(128, spec.cols | 0));
      const px = spec.pitchX ?? 1, py = spec.pitchY ?? px, order = spec.order || "rows";
      for (let a = 0; a < (order === "columns" ? cols : rows); a++) for (let b0 = 0; b0 < (order === "columns" ? rows : cols); b0++) {
        const b = order === "snake" && a % 2 ? (cols - 1 - b0) : b0;
        const r = order === "columns" ? b : a, c = order === "columns" ? a : b;
        if (order === "alpha") { n = rowName(r) + (c + 1); }
        push(x0 + c * px, y0 + r * py);
      }
    } else throw Error("Choose a linear, circular or grid array.");
    return out;
  }

  // ------------------------------------------------------------------ layers
  const LAYERS = {
    silk: {label: "Top silk", title: "Top overlay (silkscreen)", style: "silk", layer: undefined, vis: "Silk", width: .12},
    bottomSilk: {label: "Bottom silk", title: "Bottom overlay (silkscreen)", style: "silk", layer: "Bottom silk", vis: "Bottom silk", width: .12},
    copper: {label: "Top copper", title: "Top copper", style: undefined, layer: "Top", vis: "Top", width: .2},
    bottomCopper: {label: "Bottom copper", title: "Bottom copper", style: undefined, layer: "Bottom", vis: "Bottom", width: .2},
    inner1: {label: "Inner 1", title: "Inner 1 copper", style: undefined, layer: "Inner 1", vis: "Inner 1", width: .2},
    inner2: {label: "Inner 2", title: "Inner 2 copper", style: undefined, layer: "Inner 2", vis: "Inner 2", width: .2},
    topMask: {label: "Top mask", title: "Top solder mask", style: undefined, layer: "Top mask", vis: "Top mask", width: 0},
    bottomMask: {label: "Bottom mask", title: "Bottom solder mask", style: undefined, layer: "Bottom mask", vis: "Bottom mask", width: 0},
    topPaste: {label: "Top paste", title: "Top solder paste", style: undefined, layer: "Top paste", vis: "Top paste", width: 0},
    bottomPaste: {label: "Bottom paste", title: "Bottom solder paste", style: undefined, layer: "Bottom paste", vis: "Bottom paste", width: 0},
    courtyard: {label: "Courtyard", title: "Courtyard (Mechanical 15)", style: "courtyard", layer: "Mechanical 15", vis: "Mechanical 15", width: .05},
    assembly: {label: "Assembly", title: "Assembly outline (Mechanical 13)", style: "assembly", layer: "Mechanical 13", vis: "Mechanical 13", width: .1},
    body: {label: "3D body", title: "Component body outline used for the 3D view and STEP", style: "package", layer: undefined, vis: "Mechanical", width: .1},
    keepout: {label: "Keepout", title: "Keep-Out Layer", style: undefined, layer: "Keepout", vis: "Keepout", width: .1, keepout: true}
  };
  const VISIBILITY_LAYERS = Object.freeze([
    ["Top", "Top copper"],
    ["Bottom", "Bottom copper"],
    ["Inner 1", "Inner 1 copper"],
    ["Inner 2", "Inner 2 copper"],
    ["Silk", "Top silk"],
    ["Bottom silk", "Bottom silk"],
    ["Top mask", "Top solder mask"],
    ["Bottom mask", "Bottom solder mask"],
    ["Top paste", "Top paste"],
    ["Bottom paste", "Bottom paste"],
    ["Mechanical 15", "Courtyard"],
    ["Mechanical 13", "Assembly"],
    ["Mechanical", "3D body"],
    ["Keepout", "Keepout"]
  ]);
  function layerShape(key) {
    const innerMatch = /^inner\s*(\d+)$/i.exec(String(key || ""));
    if (innerMatch && !LAYERS[key]) return {width: .2, layer: "Inner " + innerMatch[1]};
    const l = LAYERS[key] || LAYERS.silk;
    const o = {width: l.width};
    if (l.style) o.style = l.style;
    if (l.layer) o.layer = l.layer;
    if (l.keepout) o.keepout = true;
    return o;
  }
  function layerKey(s) {
    if (!s) return "silk";
    const layer = String(s.layer || "");
    if (s.keepout || /^keep-?out/i.test(layer)) return "keepout";
    if (/court|crtyd/i.test(layer) || /^mechanical\s*15$/i.test(layer) || s.style === "courtyard") return "courtyard";
    if (s.style === "package" || /^mechanical$/i.test(layer)) return "body";
    if (/^mechanical\s*13$/i.test(layer) || s.style === "assembly" || /assembly|fab/i.test(layer)) return "assembly";
    if (/^top\s*mask$/i.test(layer)) return "topMask";
    if (/^bottom\s*mask$/i.test(layer)) return "bottomMask";
    if (/^top\s*paste$/i.test(layer)) return "topPaste";
    if (/^bottom\s*paste$/i.test(layer)) return "bottomPaste";
    if (/^bottom\s*(?:silk|overlay)/i.test(layer)) return "bottomSilk";
    if (s.style === "silk" || /silk|overlay/i.test(layer)) return "silk";
    if (/^bottom$/i.test(layer)) return "bottomCopper";
    const inner = /^inner\s*(\d+)$/i.exec(layer);
    if (inner) return LAYERS["inner" + inner[1]] ? "inner" + inner[1] : "Inner " + inner[1];
    if (/^top$/i.test(layer)) return "copper";
    return "silk";
  }
  function layerVisibilityName(keyOrShape) {
    if (typeof keyOrShape === "string") {
      if (LAYERS[keyOrShape]) return LAYERS[keyOrShape].vis;
      if (/^Inner \d+$/.test(keyOrShape)) return keyOrShape;
      return keyOrShape;
    }
    const k = layerKey(keyOrShape);
    return LAYERS[k]?.vis || keyOrShape?.layer || "Top";
  }
  function footprintLayerList(fp) {
    const out = VISIBILITY_LAYERS.map(pair => [...pair]);
    const seen = new Set(out.map(([k]) => k));
    const addInner = name => {
      if (/^Inner \d+$/.test(name) && !seen.has(name)) {
        seen.add(name);
        out.splice(out.findIndex(([k]) => k === "Silk"), 0, [name, name + " copper"]);
      }
    };
    for (const p of fp?.pads || []) {
      if (p.layer) addInner(p.layer);
      for (const k of Object.keys(p.padStack || {})) addInner(k);
    }
    for (const s of fp?.shapes || []) if (s.layer) addInner(s.layer);
    return out;
  }

  // ------------------------------------------------------------------ custom pads
  function polygonArea(pts) {
    let a = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1];
    return Math.abs(a) / 2;
  }
  function cleanPolygonPoints(points) {
    if (!Array.isArray(points)) return [];
    const pts = points.filter(p => Array.isArray(p) && p.length >= 2 && Number.isFinite(+p[0]) && Number.isFinite(+p[1]))
      .map(p => [r6(+p[0]), r6(+p[1])]);
    if (pts.length > 3 && Math.hypot(pts[0][0] - pts.at(-1)[0], pts[0][1] - pts.at(-1)[1]) < 1e-6) pts.pop();
    // Drop consecutive duplicates.
    const out = [];
    for (const p of pts) if (!out.length || Math.hypot(p[0] - out.at(-1)[0], p[1] - out.at(-1)[1]) >= 1e-6) out.push(p);
    if (out.length > 2 && Math.hypot(out[0][0] - out.at(-1)[0], out[0][1] - out.at(-1)[1]) < 1e-6) out.pop();
    return out;
  }
  function customPadFromPolygon(worldPoints, opts = {}) {
    const pts = cleanPolygonPoints(worldPoints);
    if (pts.length < 3) throw Error("A custom pad needs at least three vertices.");
    if (polygonArea(pts) < 1e-9) throw Error("Custom pad vertices cannot be collinear.");
    const b = A.bounds(pts);
    const hasAnchor = Array.isArray(opts.anchor) && opts.anchor.length >= 2 && Number.isFinite(opts.anchor[0]) && Number.isFinite(opts.anchor[1]);
    const cx = r6(hasAnchor ? opts.anchor[0] : (b[0] + b[2]) / 2);
    const cy = r6(hasAnchor ? opts.anchor[1] : (b[1] + b[3]) / 2);
    const poly = pts.map(([px, py]) => [r6(px - cx), r6(py - cy)]);
    const w = r6(Math.max(b[2] - b[0], 0.01));
    const h = r6(Math.max(b[3] - b[1], 0.01));
    const drill = Number.isFinite(opts.drill) && opts.drill > 0 ? r6(opts.drill) : 0;
    const pad = {
      number: String(opts.number ?? "1"),
      x: cx, y: cy, w, h,
      shape: "custom",
      poly,
      angle: r6(opts.angle || 0),
      drill
    };
    if (drill > 0) {
      pad.layer = "Multi";
      pad.plated = opts.plated !== false;
      if (Number.isFinite(opts.slotLength) && opts.slotLength > drill) {
        pad.slotLength = r6(opts.slotLength);
        if (Number.isFinite(opts.slotAngle) && opts.slotAngle !== 0) pad.slotAngle = r6(opts.slotAngle);
      }
    } else if (opts.layer && opts.layer !== "Top") {
      pad.layer = opts.layer;
    }
    if (Number.isFinite(opts.maskExpansion)) pad.maskExpansion = r6(opts.maskExpansion);
    if (Number.isFinite(opts.pasteExpansion) && !drill) pad.pasteExpansion = r6(opts.pasteExpansion);
    if (opts.thermal) pad.thermal = true;
    return pad;
  }
  // A pad stack row of size 0 is a layer without a land, and stays one until the row itself is given a size.
  const noLand = row => row.w === 0 || row.h === 0;
  function syncTopStack(pad) {
    const top = pad.padStack?.Top;
    if (!top || noLand(top)) return;
    top.w = pad.w; top.h = pad.h; top.shape = pad.shape;
    if (pad.shape === "custom" && Array.isArray(pad.poly)) top.poly = clone(pad.poly); else delete top.poly;
    if (pad.shape === "roundrect" && pad.roundrectRadiusRatio != null) top.roundrectRadiusRatio = pad.roundrectRadiusRatio;
    else if (pad.shape !== "roundrect") delete top.roundrectRadiusRatio;
  }
  function updateCustomPadPolygon(pad, localPoints) {
    const pts = cleanPolygonPoints(localPoints);
    if (pts.length < 3) throw Error("A custom pad needs at least three vertices.");
    if (polygonArea(pts) < 1e-9) throw Error("Custom pad vertices cannot be collinear.");
    const b = A.bounds(pts);
    pad.shape = "custom";
    pad.poly = pts;
    pad.w = r6(Math.max(b[2] - b[0], 0.01));
    pad.h = r6(Math.max(b[3] - b[1], 0.01));
    delete pad.roundrectRadiusRatio;
    syncTopStack(pad);
    return pad;
  }
  function recenterCustomPad(pad) {
    if (pad.shape !== "custom" || !Array.isArray(pad.poly) || pad.poly.length < 3) return pad;
    const b = A.bounds(pad.poly);
    const ox = r6((b[0] + b[2]) / 2), oy = r6((b[1] + b[3]) / 2);
    if (ox === 0 && oy === 0) return pad;
    const shift = A.rotate([ox, oy], pad.angle || 0);
    movePadWithStack(pad, shift[0], shift[1]);
    pad.poly = pad.poly.map(([px, py]) => [r6(px - ox), r6(py - oy)]);
    pad.w = r6(Math.max(b[2] - b[0], 0.01));
    pad.h = r6(Math.max(b[3] - b[1], 0.01));
    syncTopStack(pad);
    return pad;
  }

  // ------------------------------------------------------------------ padstack per layer
  const PAD_SHAPES = Object.freeze(["round", "rect", "roundrect", "oval", "octagon", "custom"]);
  const PADSTACK_MODES = Object.freeze(["simple", "tmb", "full"]);
  const PAD_SHAPE_OPTIONS = Object.freeze([
    ["round", "Round"],
    ["rect", "Rectangle"],
    ["roundrect", "Rounded rectangle"],
    ["oval", "Oval"],
    ["octagon", "Octagon"],
    ["custom", "Custom polygon"]
  ]);
  function normalizeShapeName(s) {
    const v = String(s || "round").toLowerCase();
    if (v === "circle") return "round";
    return PAD_SHAPES.includes(v) ? v : "round";
  }
  function defaultStackRow(pad) {
    const shape = normalizeShapeName(pad.shape);
    const row = {w: r6(pad.w || 1), h: r6(pad.h || 1), shape};
    if (shape === "roundrect" && Number.isFinite(pad.roundrectRadiusRatio)) row.roundrectRadiusRatio = r6(clamp(pad.roundrectRadiusRatio, 0, .5));
    if (shape === "custom" && Array.isArray(pad.poly) && pad.poly.length >= 3) row.poly = clone(pad.poly);
    return row;
  }
  // innerLayers: the inner copper layers of the boards the pad is for. Where none is known, those down to the pad's last
  // inner row, or two.
  function normalizePadStack(pad, mode = pad.stackMode || "simple", innerLayers) {
    const m = PADSTACK_MODES.includes(mode) ? mode : "simple";
    if (m === "simple") {
      delete pad.stackMode;
      delete pad.padStack;
      return pad;
    }
    const base = defaultStackRow(pad), prev = pad.padStack || {};
    const sizeOr = (v, own) => r6(Number.isFinite(v) && v >= 0 ? v : own);
    const copyRow = s => {
      const shape = normalizeShapeName(s.shape ?? base.shape);
      const row = {w: sizeOr(s.w, base.w), h: sizeOr(s.h, base.h), shape};
      if (shape === "roundrect" && Number.isFinite(s.roundrectRadiusRatio)) row.roundrectRadiusRatio = r6(clamp(s.roundrectRadiusRatio, 0, .5));
      if (shape === "custom" && Array.isArray(s.poly) && s.poly.length >= 3) row.poly = clone(s.poly);
      if (Number.isFinite(s.x)) row.x = r6(s.x);
      if (Number.isFinite(s.y)) row.y = r6(s.y);
      if (Number.isFinite(s.angle)) row.angle = r6(s.angle);
      return row;
    };
    pad.stackMode = m;
    const depth = k => +k.slice(6), rowed = Object.keys(prev).filter(k => /^Inner \d+$/.test(k)).sort((a, b) => depth(a) - depth(b));
    const layers = innerLayers?.length ? innerLayers : Array.from({length: rowed.length ? depth(rowed.at(-1)) : 2}, (_, i) => "Inner " + (i + 1));
    const inners = [...new Set([...layers, ...rowed])].sort((a, b) => depth(a) - depth(b));
    // What a layer reads now: its row, else Mid, else the pad's own land (WaffleResolvedLand.row).
    const rowOf = k => prev[k] || prev.Mid || base;
    const next = pad.padStack = {Top: copyRow(prev.Top || base)};
    if (m === "tmb") {
      // Mid takes the first middle land, of a layer with a row before one without.
      const mids = [...rowed, ...inners].map(rowOf);
      next.Mid = copyRow(mids.find(row => !noLand(row)) || mids[0]);
    } else for (const k of inners) next[k] = copyRow(rowOf(k));
    next.Bottom = copyRow(prev.Bottom || base);
    return pad;
  }
  function padStackLayers(pad) {
    if (!pad?.padStack || !pad.stackMode || pad.stackMode === "simple") return [];
    if (pad.stackMode === "tmb") return ["Top", "Mid", "Bottom"];
    const keys = Object.keys(pad.padStack);
    const inners = keys.filter(k => /^Inner \d+$/.test(k)).sort((a, b) => +a.slice(6) - +b.slice(6));
    const ordered = [];
    if (keys.includes("Top")) ordered.push("Top");
    ordered.push(...inners);
    if (keys.includes("Mid") && !inners.length) ordered.push("Mid");
    if (keys.includes("Bottom")) ordered.push("Bottom");
    for (const k of keys) if (!ordered.includes(k)) ordered.push(k);
    return ordered;
  }
  function padStackOffset(pad, layer) {
    const row = pad?.padStack?.[layer];
    if (!row) return [0, 0];
    return [
      Number.isFinite(row.x) ? r6(row.x - (pad.x || 0)) : 0,
      Number.isFinite(row.y) ? r6(row.y - (pad.y || 0)) : 0
    ];
  }
  function setPadStackLayer(pad, layer, patch = {}) {
    if (!pad.stackMode || pad.stackMode === "simple") normalizePadStack(pad, /^Inner \d+$/.test(layer) ? "full" : "tmb");
    const row = pad.padStack[layer] || (pad.padStack[layer] = defaultStackRow(pad));
    if (patch.shape != null) {
      row.shape = normalizeShapeName(patch.shape);
      if (row.shape === "custom" && (!Array.isArray(row.poly) || row.poly.length < 3)) {
        const hw = (row.w || pad.w) / 2, hh = (row.h || pad.h) / 2;
        row.poly = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(q => q.map(r6));
      }
      if (row.shape !== "custom") delete row.poly;
      if (row.shape !== "roundrect") delete row.roundrectRadiusRatio;
    }
    // The first size given to a layer without a land is its width and its height.
    for (const [k, other] of [["w", "h"], ["h", "w"]]) if (Number.isFinite(patch[k]) && patch[k] > 0) {
      row[k] = r6(patch[k]);
      if (row[other] === 0) row[other] = row[k];
    }
    if (patch.roundrectRadiusRatio !== undefined) {
      if (patch.roundrectRadiusRatio == null) delete row.roundrectRadiusRatio;
      else row.roundrectRadiusRatio = r6(clamp(patch.roundrectRadiusRatio, 0, .5));
    }
    if (Array.isArray(patch.poly) && patch.poly.length >= 3) {
      row.poly = cleanPolygonPoints(patch.poly);
      const b = A.bounds(row.poly);
      if (b) { row.w = r6(Math.max(b[2] - b[0], 0.01)); row.h = r6(Math.max(b[3] - b[1], 0.01)); }
    }
    if (patch.offsetX !== undefined) {
      const ox = Number(patch.offsetX) || 0;
      if (Math.abs(ox) < 1e-6) delete row.x; else row.x = r6((pad.x || 0) + ox);
    }
    if (patch.offsetY !== undefined) {
      const oy = Number(patch.offsetY) || 0;
      if (Math.abs(oy) < 1e-6) delete row.y; else row.y = r6((pad.y || 0) + oy);
    }
    if (layer === "Top" && !noLand(row)) {
      pad.w = row.w; pad.h = row.h; pad.shape = row.shape;
      if (row.shape === "roundrect" && row.roundrectRadiusRatio != null) pad.roundrectRadiusRatio = row.roundrectRadiusRatio;
      else if (row.shape !== "roundrect") delete pad.roundrectRadiusRatio;
      if (row.shape === "custom" && row.poly) pad.poly = clone(row.poly);
    }
    return pad;
  }
  function movePadWithStack(pad, dx, dy) {
    pad.x = r6((pad.x || 0) + dx);
    pad.y = r6((pad.y || 0) + dy);
    if (pad.padStack) {
      for (const row of Object.values(pad.padStack)) {
        if (!row) continue;
        if (Number.isFinite(row.x)) row.x = r6(row.x + dx);
        if (Number.isFinite(row.y)) row.y = r6(row.y + dy);
      }
    }
    return pad;
  }
  function placePadFromTemplate(template, at, extra = {}) {
    const p = {...clone(template), ...extra};
    movePadWithStack(p, at[0] - (template.x || 0), at[1] - (template.y || 0));
    p.x = r6(at[0]); p.y = r6(at[1]);
    return p;
  }
  function transformStackCoords(p, fn, ox, oy, onRow) {
    if (!p.padStack) return;
    for (const row of Object.values(p.padStack)) {
      if (!row) continue;
      if (Number.isFinite(row.x) || Number.isFinite(row.y)) {
        const [nx, ny] = fn([Number.isFinite(row.x) ? row.x : ox, Number.isFinite(row.y) ? row.y : oy]);
        if (Math.abs(nx - p.x) < 1e-6) delete row.x; else row.x = nx;
        if (Math.abs(ny - p.y) < 1e-6) delete row.y; else row.y = ny;
      }
      onRow?.(row);
    }
  }
  function rotatePadWithStack(p, rot, deg) {
    const ox = p.x, oy = p.y;
    [p.x, p.y] = rot([ox, oy]);
    p.angle = r6(mod((p.angle || 0) + deg, 360));
    transformStackCoords(p, rot, ox, oy, row => { if (Number.isFinite(row.angle)) row.angle = r6(mod(row.angle + deg, 360)); });
    return p;
  }
  function mirrorPadWithStack(p, f, axis) {
    const ox = p.x, oy = p.y, flipPoly = poly => poly.map(q => axis === 0 ? [-q[0], q[1]] : [q[0], -q[1]]);
    [p.x, p.y] = f([ox, oy]);
    if (p.angle) p.angle = r6(mod(360 - p.angle, 360));
    if (p.slotLength > p.drill && p.slotAngle) p.slotAngle = r6(-p.slotAngle);
    if (p.poly) p.poly = flipPoly(p.poly);
    if (Array.isArray(p.pasteApertures)) p.pasteApertures = p.pasteApertures.map(q => axis === 0 ? {...q, x: r6(-q.x)} : {...q, y: r6(-q.y)});
    transformStackCoords(p, f, ox, oy, row => {
      if (Number.isFinite(row.angle)) row.angle = r6(mod(360 - row.angle, 360));
      if (row.poly) row.poly = flipPoly(row.poly);
    });
    return p;
  }

  // ------------------------------------------------------------------ slots
  function setPadSlot(pad, spec = {}) {
    if (spec.enabled === false) {
      delete pad.slotLength;
      delete pad.slotAngle;
      if (spec.plated !== undefined) pad.plated = !!spec.plated;
      return pad;
    }
    const drill = Number.isFinite(spec.drill) ? r6(spec.drill) : r6(pad.drill || Math.min(pad.w || 1, pad.h || 1) * .5);
    if (!(drill > 0)) throw Error("Slot width (drill) must be greater than zero.");
    pad.drill = drill;
    pad.layer = "Multi";
    if (spec.plated !== undefined) pad.plated = !!spec.plated;
    else if (pad.plated === undefined) pad.plated = true;
    const len = Number.isFinite(spec.slotLength) ? r6(spec.slotLength) : r6(Math.max(drill, pad.slotLength || drill * 2));
    if (len < drill) throw Error("Slot length must be at least the drill diameter.");
    if (len > drill + 1e-6) {
      pad.slotLength = len;
      if (Number.isFinite(spec.slotAngle)) {
        const ang = r6(mod(spec.slotAngle, 360));
        if (ang === 0) delete pad.slotAngle; else pad.slotAngle = ang;
      }
    } else {
      delete pad.slotLength;
      delete pad.slotAngle;
    }
    delete pad.pasteExpansion;
    delete pad.pasteApertures;
    return pad;
  }
  function slotGeometry(pad) {
    if (!(pad?.drill > 0 && pad.slotLength > pad.drill)) return null;
    const core = A.drillCore(pad, [pad.x || 0, pad.y || 0], pad.angle || 0);
    if (core.length < 2) return null;
    const [a, b] = core, r = pad.drill / 2;
    const dir = Math.atan2(b[1] - a[1], b[0] - a[0]), segs = 12, outline = [];
    for (let i = 0; i <= segs; i++) {
      const ang = dir - Math.PI / 2 + Math.PI * i / segs;
      outline.push([r6(b[0] + r * Math.cos(ang)), r6(b[1] + r * Math.sin(ang))]);
    }
    for (let i = 0; i <= segs; i++) {
      const ang = dir + Math.PI / 2 + Math.PI * i / segs;
      outline.push([r6(a[0] + r * Math.cos(ang)), r6(a[1] + r * Math.sin(ang))]);
    }
    return {a, b, diameter: pad.drill, length: pad.slotLength, angle: pad.slotAngle || 0, plated: pad.plated !== false, outline};
  }

  // ------------------------------------------------------------------ paste windows & mask controls
  function generatePasteWindows(pad, spec = {}) {
    const w = pad?.w || 0, h = pad?.h || 0;
    if (!(w > 0 && h > 0)) throw Error("Pad must have positive width and height.");
    const margin = Math.max(0, Number.isFinite(spec.margin) ? spec.margin : 0);
    const uw = w - 2 * margin, uh = h - 2 * margin;
    if (!(uw > 0 && uh > 0)) throw Error("Paste margin exceeds pad size.");
    const cols = clamp(Math.round(spec.cols ?? Math.max(1, Math.round(uw / 1.4))), 1, 16);
    const rows = clamp(Math.round(spec.rows ?? Math.max(1, Math.round(uh / 1.4))), 1, 16);
    const coverage = clamp(Number.isFinite(spec.coverage) ? spec.coverage : .65, .05, 1);
    const cw = uw / cols, ch = uh / rows, k = Math.sqrt(coverage);
    const aw = r6(cw * k), ah = r6(ch * k);
    const apertures = [];
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        apertures.push({
          x: r6(-uw / 2 + cw * (i + .5)),
          y: r6(-uh / 2 + ch * (j + .5)),
          w: aw,
          h: ah
        });
      }
    }
    return {apertures, rows, cols, coverage: r6((aw * ah * apertures.length) / (w * h))};
  }
  function pasteWindowFromRect(pad, worldA, worldB) {
    const toLocal = p => A.rotate([p[0] - (pad.x || 0), p[1] - (pad.y || 0)], -(pad.angle || 0));
    const a = toLocal(worldA), b = toLocal(worldB);
    const w = r6(Math.abs(b[0] - a[0])), h = r6(Math.abs(b[1] - a[1]));
    if (!(w > 1e-4 && h > 1e-4)) return null;
    return {x: r6((a[0] + b[0]) / 2), y: r6((a[1] + b[1]) / 2), w, h};
  }
  function setPadMaskControl(pad, spec = {}) {
    if ("maskExpansion" in spec) {
      if (spec.maskExpansion == null || spec.maskExpansion === "") delete pad.maskExpansion;
      else if (Number.isFinite(+spec.maskExpansion)) pad.maskExpansion = r6(+spec.maskExpansion);
    }
    if ("pasteExpansion" in spec) {
      if (spec.pasteExpansion == null || spec.pasteExpansion === "") delete pad.pasteExpansion;
      else if (Number.isFinite(+spec.pasteExpansion)) pad.pasteExpansion = r6(+spec.pasteExpansion);
    }
    if ("noPaste" in spec) {
      if (spec.noPaste) pad.noPaste = true; else delete pad.noPaste;
    }
    if ("tent" in spec) {
      const t = spec.tent;
      if (!t || (!t.top && !t.bottom)) delete pad.tent;
      else pad.tent = {...(t.top ? {top: true} : {}), ...(t.bottom ? {bottom: true} : {})};
    }
    if ("pasteApertures" in spec) {
      const list = Array.isArray(spec.pasteApertures) ? spec.pasteApertures.filter(q => q?.w > 0 && q.h > 0 && Number.isFinite(q.x) && Number.isFinite(q.y))
        .map(q => ({x: r6(q.x), y: r6(q.y), w: r6(q.w), h: r6(q.h)})) : [];
      if (list.length) { pad.pasteApertures = list; delete pad.noPaste; }
      else delete pad.pasteApertures;
    }
    return pad;
  }

  // ------------------------------------------------------------------ arcs and filled polygons
  function circumcenter(a, b, c) {
    const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
    if (Math.abs(d) < 1e-10) return null;
    const A2 = a[0] ** 2 + a[1] ** 2, B2 = b[0] ** 2 + b[1] ** 2, C2 = c[0] ** 2 + c[1] ** 2;
    return [
      (A2 * (b[1] - c[1]) + B2 * (c[1] - a[1]) + C2 * (a[1] - b[1])) / d,
      (A2 * (c[0] - b[0]) + B2 * (a[0] - c[0]) + C2 * (b[0] - a[0])) / d
    ];
  }
  function arcFrom3Points(a, m, b) {
    const c = circumcenter(a, m, b);
    if (!c) return null;
    const r = Math.hypot(a[0] - c[0], a[1] - c[1]);
    if (!(r > 1e-6) || r > 1e6) return null;
    // Waffle pathArc uses Y-up CCW degrees: arcPoint = [c.x + r*cos(a), c.y - r*sin(a)].
    const ang = p => mod(Math.atan2(-(p[1] - c[1]), p[0] - c[0]) * 180 / Math.PI, 360);
    const start = ang(a), midA = ang(m), end = ang(b);
    const ccwSpan = mod(end - start, 360);
    const midSpan = mod(midA - start, 360);
    const ccw = midSpan < ccwSpan;
    return {kind: "arc", c: [r6(c[0]), r6(c[1])], r: r6(r), start: r6(start), end: r6(end), ccw};
  }
  function arcFromCenter(center, radius, startDeg, sweepDeg) {
    if (!Array.isArray(center) || center.length < 2 || !Number.isFinite(center[0]) || !Number.isFinite(center[1])) throw Error("Arc center must be a valid point.");
    if (!(radius > 0)) throw Error("Arc radius must be positive.");
    const ccw = sweepDeg >= 0;
    const start = r6(mod(startDeg, 360));
    const end = r6(mod(startDeg + sweepDeg, 360));
    return {kind: "arc", c: [r6(center[0]), r6(center[1])], r: r6(radius), start, end, ccw};
  }
  function arcShape(arc, layerKeyOrProps = "silk") {
    if (!arc || arc.kind !== "arc" || !(arc.r > 0)) throw Error("Invalid arc specification.");
    const props = typeof layerKeyOrProps === "string" ? layerShape(layerKeyOrProps) : {...layerKeyOrProps};
    const points = A.arcProjection(arc, 5);
    return {kind: "path", points, arc: {...arc, c: [...arc.c]}, ...props};
  }
  function filledPolygonShape(points, layerKeyOrProps = "copper") {
    const pts = cleanPolygonPoints(points);
    if (pts.length < 3) throw Error("A filled polygon needs at least three vertices.");
    if (polygonArea(pts) < 1e-9) throw Error("Polygon vertices cannot be collinear.");
    const props = typeof layerKeyOrProps === "string" ? layerShape(layerKeyOrProps) : {...layerKeyOrProps};
    if (props.style !== "silk") props.width = props.width > 0 ? props.width : 0;
    return {kind: "path", closed: true, fill: true, points: pts, ...props};
  }

  // ------------------------------------------------------------------ 3D bodies (multi-body + legacy model3d)
  function parseHexRgb(hex, fallback) {
    const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return fallback;
    const h = m[1].length === 3 ? m[1].replace(/./g, c => c + c) : m[1];
    return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
  }
  function hexToBgr(hex) {
    const rgb = parseHexRgb(hex, null);
    return rgb ? ((rgb[2] & 255) << 16) | ((rgb[1] & 255) << 8) | (rgb[0] & 255) : 0x473f3a;
  }
  function bgrToHex(bgr) {
    if (!Number.isInteger(bgr) || bgr < 0 || bgr > 0xffffff) return "#3a3f47";
    return "#" + [bgr & 255, (bgr >>> 8) & 255, (bgr >>> 16) & 255].map(v => v.toString(16).padStart(2, "0")).join("");
  }
  const hexToRgb = hex => parseHexRgb(hex, [136, 136, 136]);
  function rectRing(cx, cy, w, h) {
    const hw = Math.max(.05, w) / 2, hh = Math.max(.05, h) / 2;
    return [[cx - hw, cy - hh], [cx + hw, cy - hh], [cx + hw, cy + hh], [cx - hw, cy + hh]].map(p => p.map(r6));
  }
  function defaultEnvelopeRing(fp) {
    const pts = [];
    for (const p of fp?.pads || []) { const b = padRectOf(p); pts.push([b[0], b[1]], [b[2], b[3]]); }
    for (const s of fp?.shapes || []) { if (layerKey(s) !== "courtyard") { const b = shapeBox(s); if (b) pts.push([b[0], b[1]], [b[2], b[3]]); } }
    const box = A.bounds(pts);
    return box ? rectRing((box[0] + box[2]) / 2, (box[1] + box[3]) / 2, Math.max(.4, box[2] - box[0]), Math.max(.4, box[3] - box[1])) : rectRing(0, 0, 2, 2);
  }
  function makeBody3d(type, spec, {cx, cy, dz, minZ, maxZ, identifier, modelId, w, h, defaultHex}) {
    const rings = Array.isArray(spec.rings) && spec.rings.length ? spec.rings.map(cleanPolygonPoints).filter(r => r.length >= 3) : [];
    if (!rings.length) rings.push(rectRing(cx, cy, w, h));
    return {
      type, layer: String(spec.layer || "Mechanical 13"), side: spec.side === "Bottom" ? "Bottom" : "Top", ownerSide: "Top",
      sourceRecord: String(spec.sourceRecord || ("waffle/body/" + A.id())), identifier, modelId,
      at: [cx, cy], angle: r6(spec.angle || 0), dz, minZ, maxZ,
      rotation: [0, 1, 2].map(i => r6(spec.rotation?.[i] ?? 0)), rings,
      color: Number.isInteger(spec.color) ? clamp(spec.color, 0, 0xffffff) : hexToBgr(spec.hexColor || defaultHex),
      opacity: Number.isFinite(spec.opacity) ? r6(clamp(spec.opacity, 0, 1)) : 1
    };
  }
  function createExtrudedBody(spec = {}) {
    const cx = r6(spec.at?.[0] ?? spec.x ?? 0), cy = r6(spec.at?.[1] ?? spec.y ?? 0);
    const minZ = r6(Number.isFinite(spec.minZ) ? spec.minZ : (Number.isFinite(spec.standoff) ? spec.standoff : 0));
    const height = Number.isFinite(spec.height) ? Math.max(.01, spec.height) : 1.5;
    return makeBody3d("extruded", spec, {
      cx, cy, dz: r6(spec.dz || 0), minZ, maxZ: r6(Number.isFinite(spec.maxZ) && spec.maxZ > minZ ? spec.maxZ : minZ + height),
      identifier: String(spec.identifier || "Extruded body"), modelId: "",
      w: Math.max(.05, Number.isFinite(spec.w) ? spec.w : 2), h: Math.max(.05, Number.isFinite(spec.h) ? spec.h : 2), defaultHex: "#3a3f47"
    });
  }
  function createStepBody(spec = {}) {
    const file = String(spec.file || "model.step"), modelId = String(spec.modelId || A.id());
    const cx = r6(spec.at?.[0] ?? spec.offset?.[0] ?? spec.x ?? 0);
    const cy = r6(spec.at?.[1] ?? (spec.offset ? -(spec.offset[1] ?? 0) : undefined) ?? spec.y ?? 0);
    const dz = r6(spec.dz ?? spec.offset?.[2] ?? 0);
    const minZ = r6(Number.isFinite(spec.minZ) ? spec.minZ : dz);
    const body = makeBody3d("step", spec, {
      cx, cy, dz, minZ, maxZ: r6(Number.isFinite(spec.maxZ) && spec.maxZ > minZ ? spec.maxZ : minZ + (Number.isFinite(spec.height) ? Math.max(.1, spec.height) : 2)),
      identifier: String(spec.identifier || file.replace(/\.[^.]+$/, "") || "STEP body"),
      modelId: spec.stepText ? modelId : (spec.modelId || ""), w: spec.w || 2, h: spec.h || 2, defaultHex: "#5b6572"
    });
    const model = typeof spec.stepText === "string" && spec.stepText.length ? {id: modelId, file, stepText: spec.stepText} : undefined;
    return {body, model};
  }
  function bodyAssetOf(fp, body) {
    if (!body?.modelId) return null;
    const list = fp?.bodyModels || [];
    const direct = list.find(m => m.id === body.modelId);
    if (!direct) return null;
    return direct.assetId ? (list.find(m => m.id === direct.assetId) || direct) : direct;
  }
  // What a slot (model3d, or a row of bodyModels) holds of its file.
  const FILE_KEYS = ["stepText", "zlib", "sha256", "model", "link"];
  const fileOf = slot => Object.fromEntries(FILE_KEYS.filter(k => slot?.[k]).map(k => [k, slot[k]]));
  // The models of a footprint without bodies (part-body.js modelsOf), each as the body it becomes with the first edit. model: the
  // row for its file where it has none yet; one that KiCad finds in a folder of its own keeps its path.
  function modelBodies(fp) {
    return WafflePartBody.modelsOf(null, fp?.model3d, fp?.model3d, fp).map(({holder, ...m3}) => {
      const file = m3.file || "model.step", id = holder?.id || (Object.keys(fileOf(m3)).length || WafflePartBody.linkOf(m3) ? A.id() : "");
      const {body} = createStepBody({...m3, stepText: "", modelId: id, file, identifier: file.split("/").at(-1).replace(/\.[^.]+$/, ""), height: fp.height || 2, rings: [defaultEnvelopeRing(fp)], sourceRecord: "waffle/model3d"});
      return {body: {...body, ...(m3.scale && {scale: m3.scale}), ...(m3.hidden && {hidden: true})}, model: !holder && id ? {id, file, ...fileOf(m3)} : null};
    });
  }
  function listBodies3d(fp) {
    const legacy = !fp?.bodies3d?.length, rows = legacy ? modelBodies(fp) : fp.bodies3d.map(body => ({body}));
    return rows.map(({body, model}, index) => {
      const asset = model || bodyAssetOf(fp, body), box = body.rings?.[0] ? A.bounds(body.rings[0]) : null;
      return {
        index, body, asset, legacy,
        file: asset?.file || (index === 0 ? fp.model3d?.file : "") || "",
        stepText: asset?.stepText || (index === 0 ? fp.model3d?.stepText : null) || null,
        w: box ? r6(box[2] - box[0]) : 2,
        h: box ? r6(box[3] - box[1]) : 2
      };
    });
  }
  function ensureBodiesArray(fp) {
    if (fp.bodies3d?.length) return fp.bodies3d;
    const rows = modelBodies(fp), models = rows.map(r => r.model).filter(Boolean);
    fp.bodies3d = rows.map(r => r.body);
    if (models.length) fp.bodyModels = [...(fp.bodyModels || []), ...models];
    delete fp.model3d?.more;
    return fp.bodies3d;
  }
  function pruneBodyModels(fp) {
    if (!Array.isArray(fp.bodyModels)) return;
    const used = new Set((fp.bodies3d || []).map(b => b.modelId).filter(Boolean));
    for (const m of fp.bodyModels) if (used.has(m.id) && m.assetId) used.add(m.assetId);
    fp.bodyModels = fp.bodyModels.filter(m => used.has(m.id));
    if (!fp.bodyModels.length) delete fp.bodyModels;
  }
  function syncLegacyModel3d(fp) {
    // Keep fp.model3d in sync with the primary STEP body when present, preserving backwards compatibility.
    const bodies = fp.bodies3d || [];
    const firstStep = bodies.find(b => b.type === "step");
    if (!firstStep) return;
    const asset = bodyAssetOf(fp, firstStep);
    if (asset?.stepText || fp.model3d) {
      const {scale, hidden, ...old} = fp.model3d || {};
      if (asset) for (const k of FILE_KEYS) delete old[k];   // the file of another body, once the first one is gone
      fp.model3d = {
        ...old,
        file: asset?.file || old.file || (firstStep.identifier + ".step"),
        ...fileOf(asset), ...(firstStep.scale && {scale: firstStep.scale}), ...(firstStep.hidden && {hidden: true}),
        offset: [r6(firstStep.at[0]), r6(-firstStep.at[1]), r6(firstStep.dz)],
        rotation: [r6(firstStep.rotation[0]), r6(firstStep.rotation[1]), r6(firstStep.rotation[2])]
      };
    }
  }
  function addBody3d(fp, body, modelAsset = null) {
    const list = ensureBodiesArray(fp);
    const entry = clone(body);
    if (modelAsset) {
      fp.bodyModels = fp.bodyModels || [];
      if (!fp.bodyModels.some(m => m.id === modelAsset.id)) fp.bodyModels.push(clone(modelAsset));
      entry.modelId = modelAsset.id;
    }
    list.push(entry);
    if (entry.type === "step" && !fp.model3d) syncLegacyModel3d(fp);
    return list.length - 1;
  }
  function updateBody3d(fp, index, patch = {}) {
    const list = ensureBodiesArray(fp);
    const b = list[index];
    if (!b) return null;
    if (patch.identifier !== undefined) b.identifier = String(patch.identifier);
    if (patch.side === "Top" || patch.side === "Bottom") b.side = patch.side;
    if (patch.layer !== undefined) b.layer = String(patch.layer);
    const prevAt = [...b.at];
    let nextX = b.at[0], nextY = b.at[1];
    if (Array.isArray(patch.at)) {
      if (Number.isFinite(patch.at[0])) nextX = r6(patch.at[0]);
      if (Number.isFinite(patch.at[1])) nextY = r6(patch.at[1]);
    }
    if (Number.isFinite(patch.x)) nextX = r6(patch.x);
    if (Number.isFinite(patch.y)) nextY = r6(patch.y);
    if (nextX !== prevAt[0] || nextY !== prevAt[1]) {
      const dx = r6(nextX - prevAt[0]), dy = r6(nextY - prevAt[1]);
      b.at = [nextX, nextY];
      if (Array.isArray(b.rings)) {
        b.rings = b.rings.map(ring => ring.map(([px, py]) => [r6(px + dx), r6(py + dy)]));
      }
    }
    if (Number.isFinite(patch.w) || Number.isFinite(patch.h)) {
      const box = b.rings?.[0] ? A.bounds(b.rings[0]) : null;
      const cx = box ? (box[0] + box[2]) / 2 : b.at[0], cy = box ? (box[1] + box[3]) / 2 : b.at[1];
      const w = Number.isFinite(patch.w) ? Math.max(.05, patch.w) : (box ? box[2] - box[0] : 2);
      const h = Number.isFinite(patch.h) ? Math.max(.05, patch.h) : (box ? box[3] - box[1] : 2);
      b.rings = [rectRing(cx, cy, w, h)];
      b.at = [r6(cx), r6(cy)];
    }
    if (Array.isArray(patch.rings) && patch.rings.length) {
      const cleaned = patch.rings.map(r => cleanPolygonPoints(r)).filter(r => r.length >= 3);
      if (cleaned.length) b.rings = cleaned;
    }
    if (Number.isFinite(patch.dz)) { b.dz = r6(patch.dz); if (b.type === "step") { const span = Math.max(.1, b.maxZ - b.minZ); b.minZ = b.dz; b.maxZ = r6(b.dz + span); } }
    if (Number.isFinite(patch.minZ)) {
      const span = Math.max(.05, b.maxZ - b.minZ);
      b.minZ = r6(patch.minZ);
      if (b.maxZ <= b.minZ) b.maxZ = r6(b.minZ + span);
    }
    if (Number.isFinite(patch.maxZ)) b.maxZ = r6(Math.max(b.minZ + .01, patch.maxZ));
    if (Number.isFinite(patch.height)) b.maxZ = r6(b.minZ + Math.max(.01, patch.height));
    if (Number.isFinite(patch.angle)) b.angle = r6(patch.angle);
    if (Array.isArray(patch.rotation) && patch.rotation.length === 3) {
      b.rotation = patch.rotation.map((v, i) => Number.isFinite(v) ? r6(v) : b.rotation[i]);
    }
    if (typeof patch.hidden === "boolean") { if (patch.hidden) b.hidden = true; else delete b.hidden; }
    if (Array.isArray(patch.scale) && patch.scale.length === 3) {
      const s = patch.scale.map((v, i) => Number.isFinite(v) && v > 0 ? r6(v) : (b.scale?.[i] ?? 1));
      if (s.every(v => Math.abs(v - 1) < 1e-6)) delete b.scale; else b.scale = s;
    }
    if (Number.isInteger(patch.color)) b.color = clamp(patch.color, 0, 0xffffff);
    else if (typeof patch.hexColor === "string") b.color = hexToBgr(patch.hexColor);
    if (Number.isFinite(patch.opacity)) b.opacity = r6(clamp(patch.opacity, 0, 1));
    if (patch.modelAsset) {
      fp.bodyModels = fp.bodyModels || [];
      fp.bodyModels = fp.bodyModels.filter(m => m.id !== patch.modelAsset.id);
      fp.bodyModels.push(clone(patch.modelAsset));
      b.type = "step";
      b.modelId = patch.modelAsset.id;
      pruneBodyModels(fp);
    }
    if (b.type === "step") syncLegacyModel3d(fp);
    return b;
  }
  function removeBody3d(fp, index) {
    if (!(index >= 0 && index < listBodies3d(fp).length)) return false;
    ensureBodiesArray(fp);
    const [removed] = fp.bodies3d.splice(index, 1);
    pruneBodyModels(fp);
    if (!fp.bodies3d.length) {
      delete fp.bodies3d;
      delete fp.bodyModels;
      if (removed?.type === "step") delete fp.model3d;
    } else if (removed?.type === "step") {
      if (fp.bodies3d.some(b => b.type === "step")) syncLegacyModel3d(fp);
      else delete fp.model3d;
    }
    return true;
  }

  // ------------------------------------------------------------------ geometry helpers
  function pointInPolygon(q, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[j], b = poly[i];
      if ((a[1] > q[1]) !== (b[1] > q[1]) && q[0] < (b[0] - a[0]) * (q[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside;
  }
  function expandDrillBox(p, b) {
    const r = p.drill / 2, core = p.slotLength > p.drill ? A.drillCore(p, [p.x, p.y], p.angle || 0) : [[p.x, p.y]];
    let [x0, y0, x1, y1] = b || [Infinity, Infinity, -Infinity, -Infinity];
    for (const q of core) { x0 = Math.min(x0, q[0] - r); y0 = Math.min(y0, q[1] - r); x1 = Math.max(x1, q[0] + r); y1 = Math.max(y1, q[1] + r); }
    return [r6(x0), r6(y0), r6(x1), r6(y1)];
  }
  function padRectOf(p) {
    const land = WafflePCBAppearance.padGeometry(p, "Top");
    if (land?.holeOnly && p.drill > 0) return expandDrillBox(p);
    let b;
    if (p.shape === "custom" && Array.isArray(p.poly) && p.poly.length >= 3) {
      const frame = {x: p.x, y: p.y, angle: p.angle || 0};
      b = A.bounds(p.poly.map(q => A.world(q, frame)));
    }
    if (!b) {
      const ang = (p.angle || 0) * Math.PI / 180, hw = (p.w || 0) / 2, hh = (p.h || 0) / 2;
      const c = Math.abs(Math.cos(ang)), s = Math.abs(Math.sin(ang)), rx = hw * c + hh * s, ry = hw * s + hh * c;
      b = [r6(p.x - rx), r6(p.y - ry), r6(p.x + rx), r6(p.y + ry)];
    }
    return p.drill > 0 && p.slotLength > p.drill ? expandDrillBox(p, b) : b;
  }
  function padContains(p, q, tol = 0, layer = "Top") {
    const land = WafflePCBAppearance.padGeometry(p, layer);
    if (land && !land.holeOnly && WaffleResolvedLand.distance(land, q, [land.x, land.y]) <= tol) return true;
    if (p.drill > 0) {
      if (p.slotLength > p.drill) {
        const core = A.drillCore(p, [p.x, p.y], p.angle || 0);
        if (core.length === 2 && A.nearSegment(q, core[0], core[1]) - p.drill / 2 <= tol) return true;
      } else if (land?.holeOnly) {
        if (Math.hypot(q[0] - p.x, q[1] - p.y) - p.drill / 2 <= tol) return true;
      }
    }
    return false;
  }
  function shapeDistance(s, q, {fillDist = 0, textPad = .1, boxOpts} = {}) {
    if (s.kind === "circle") {
      const dist = Math.hypot(q[0] - s.x, q[1] - s.y);
      return s.fill && !boxOpts && dist <= s.r ? 0 : Math.abs(dist - s.r);
    }
    if (s.kind === "text") {
      const b = shapeBox(s, boxOpts);
      return q[0] >= b[0] - textPad && q[0] <= b[2] + textPad && q[1] >= b[1] - textPad && q[1] <= b[3] + textPad ? 0 : Infinity;
    }
    if (!s.points?.length) return Infinity;
    if (s.closed && s.fill && s.points.length >= 3 && pointInPolygon(q, s.points)) return fillDist;
    const pts = s.closed ? [...s.points, s.points[0]] : s.points;
    if (pts.length === 1) return Math.hypot(q[0] - pts[0][0], q[1] - pts[0][1]);
    let d = Infinity;
    for (let i = 1; i < pts.length; i++) d = Math.min(d, A.nearSegment(q, pts[i - 1], pts[i]));
    return d;
  }
  function shapeBox(s, {pcbText = true, textSize = .8, textRatio = .62} = {}) {
    if (s.kind === "circle") return [s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r];
    if (s.kind === "text") {
      if (pcbText) try { const b = globalThis.WafflePCBText?.hitBox(s); if (b?.length === 4 && b.every(Number.isFinite)) return b; } catch {}
      const sz = s.size || textSize, w = String(s.text || "").length * sz * textRatio;
      const x0 = s.align === "center" ? s.x - w / 2 : s.align === "right" ? s.x - w : s.x;
      return [x0, s.y - sz, x0 + w, s.y];
    }
    return A.bounds(s.points);
  }
  function moveShape(s, dx, dy) {
    if (s.points) {
      const move = ([x, y]) => [r6(x + dx), r6(y + dy)];
      if (s.arc?.kind === "arc") {
        s.arc = A.transformArc(s.arc, move);
        s.points = A.arcProjection(s.arc, 5);
      } else {
        s.points = s.points.map(move);
        if (s.arc && Number.isFinite(s.arc.x)) { s.arc.x = r6(s.arc.x + dx); s.arc.y = r6(s.arc.y + dy); }
        if (s.roundRect) { s.roundRect.x = r6(s.roundRect.x + dx); s.roundRect.y = r6(s.roundRect.y + dy); }
      }
    } else { s.x = r6(s.x + dx); s.y = r6(s.y + dy); }
  }

  // ------------------------------------------------------------------ live 3D preview engine (headless)
  function sampleArc(cx, cy, r, a0, sweep, segs) {
    return Array.from({length: segs + 1}, (_, i) => {
      const a = a0 + sweep * i / segs;
      return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
    });
  }
  function padOutline2D(p, layer = "Top") {
    const eff = WaffleResolvedLand.effective(p, layer);
    const w = eff.w ?? p.w ?? 1, h = eff.h ?? p.h ?? 1;
    const shape = normalizeShapeName(eff.shape ?? p.shape);
    const frame = {x: eff.x ?? p.x ?? 0, y: eff.y ?? p.y ?? 0, angle: eff.angle ?? p.angle ?? 0};
    const x = w / 2, y = h / 2;
    let local;
    if (shape === "custom" && Array.isArray(eff.poly) && eff.poly.length >= 3) {
      local = eff.poly;
    } else if (shape === "round" || shape === "oval") {
      if (Math.abs(w - h) < 1e-6) {
        local = sampleArc(0, 0, x, 0, 2 * Math.PI, 16).slice(0, 16);
      } else {
        const horiz = w >= h, r = Math.min(w, h) / 2, half = Math.abs(w - h) / 2;
        local = [
          ...sampleArc(horiz ? half : 0, horiz ? 0 : half, r, horiz ? -Math.PI / 2 : 0, Math.PI, 8),
          ...sampleArc(horiz ? -half : 0, horiz ? 0 : -half, r, horiz ? Math.PI / 2 : Math.PI, Math.PI, 8)
        ];
      }
    } else if (shape === "octagon") {
      const t = Math.min(w, h) * .25;
      local = [[-x + t, -y], [x - t, -y], [x, -y + t], [x, y - t], [x - t, y], [-x + t, y], [-x, y - t], [-x, -y + t]];
    } else if (shape === "roundrect") {
      const r = Math.min(w, h) * A.padCornerRatio(eff);
      local = r <= 1e-4 ? [[-x, -y], [x, -y], [x, y], [-x, y]] : [
        [x - r, -y + r, -Math.PI / 2], [x - r, y - r, 0], [-x + r, y - r, Math.PI / 2], [-x + r, -y + r, Math.PI]
      ].flatMap(([cx, cy, a0]) => sampleArc(cx, cy, r, a0, Math.PI / 2, 3));
    } else {
      local = [[-x, -y], [x, -y], [x, y], [-x, y]];
    }
    return local.map(q => A.world(q, frame));
  }
  function rotateEuler3D(pt, rotDeg = [0, 0, 0]) {
    let [x, y, z] = pt;
    const [rx, ry, rz] = rotDeg.map(a => (a || 0) * Math.PI / 180);
    if (rx) { const c = Math.cos(rx), s = Math.sin(rx); [y, z] = [y * c - z * s, y * s + z * c]; }
    if (ry) { const c = Math.cos(ry), s = Math.sin(ry); [x, z] = [x * c + z * s, -x * s + z * c]; }
    if (rz) { const c = Math.cos(rz), s = Math.sin(rz); [x, y] = [x * c - y * s, x * s + y * c]; }
    return [x, y, z];
  }
  function addPrismFaces(faces, ring2d, z0, z1, rgb, opacity, tag, xform = null) {
    if (!ring2d || ring2d.length < 3 || !(z1 > z0)) return;
    // Note: PCB 2D Y points down; 3D Y points up (-y).
    const to3 = (p, z) => {
      const v = [p[0], -p[1], z];
      return xform ? xform(v) : v;
    };
    const top = ring2d.map(p => to3(p, z1));
    const bot = [...ring2d].reverse().map(p => to3(p, z0));
    faces.push({verts: top, rgb, opacity, tag, edge: true});
    faces.push({verts: bot, rgb, opacity, tag, edge: true});
    const n = ring2d.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      faces.push({verts: [to3(ring2d[i], z0), to3(ring2d[j], z0), to3(ring2d[j], z1), to3(ring2d[i], z1)], rgb, opacity, tag, edge: true});
    }
  }
  function build3DScene(fp, opts = {}) {
    const boardThickness = Number.isFinite(opts.boardThickness) ? opts.boardThickness : 1.6;
    const faces = [], lines = [];
    const pts = [];
    for (const p of fp?.pads || []) {
      const b = padRectOf(p);
      pts.push([b[0], b[1]], [b[2], b[3]]);
    }
    for (const s of fp?.shapes || []) {
      const b = shapeBox(s);
      if (b) pts.push([b[0], b[1]], [b[2], b[3]]);
    }
    const bodies = listBodies3d(fp);
    for (const entry of bodies) {
      for (const ring of entry.body.rings || []) for (const q of ring) pts.push(q);
    }
    const box = A.bounds(pts) || [-2, -2, 2, 2];
    const padMargin = Math.max(1.2, Math.min(4, Math.max(box[2] - box[0], box[3] - box[1]) * .25));
    const boardRing = [
      [box[0] - padMargin, box[1] - padMargin],
      [box[2] + padMargin, box[1] - padMargin],
      [box[2] + padMargin, box[3] + padMargin],
      [box[0] - padMargin, box[3] + padMargin]
    ];
    // Board substrate (green solder mask top/bottom, FR4 core).
    addPrismFaces(faces, boardRing, -boardThickness, 0, [29, 98, 60], 1, "board");
    // Pads (Top and Bottom copper + drills/slots + paste apertures).
    const copperGold = [214, 173, 76], holeDark = [24, 28, 34], pasteSilver = [176, 184, 194];
    for (const p of fp?.pads || []) {
      const hasTop = p.drill > 0 || !p.layer || p.layer === "Top" || p.layer === "Multi";
      const hasBot = p.drill > 0 || p.layer === "Bottom" || p.layer === "Multi";
      if (hasTop && !p.holeOnly) {
        const ring = padOutline2D(p, "Top");
        faces.push({verts: ring.map(q => [q[0], -q[1], 0.03]), rgb: copperGold, opacity: 1, tag: "pad", edge: false});
      }
      if (hasBot && !p.holeOnly) {
        const ring = padOutline2D(p, "Bottom");
        faces.push({verts: [...ring].reverse().map(q => [q[0], -q[1], -boardThickness - 0.03]), rgb: copperGold, opacity: 1, tag: "pad", edge: false});
      }
      if (p.drill > 0) {
        const slot = slotGeometry(p);
        const holeRing = slot ? slot.outline : Array.from({length: 12}, (_, i) => [p.x + p.drill / 2 * Math.cos(2 * Math.PI * i / 12), p.y + p.drill / 2 * Math.sin(2 * Math.PI * i / 12)]);
        faces.push({verts: holeRing.map(q => [q[0], -q[1], 0.04]), rgb: holeDark, opacity: 1, tag: "hole", edge: p.plated !== false});
        faces.push({verts: [...holeRing].reverse().map(q => [q[0], -q[1], -boardThickness - 0.04]), rgb: holeDark, opacity: 1, tag: "hole", edge: p.plated !== false});
      }
      if (opts.showPaste !== false && !p.drill && !p.noPaste && Array.isArray(p.pasteApertures) && p.pasteApertures.length) {
        const frame = {x: p.x, y: p.y, angle: p.angle || 0};
        const z = p.layer === "Bottom" ? -boardThickness - 0.05 : 0.05;
        for (const ap of p.pasteApertures) {
          const hw = ap.w / 2, hh = ap.h / 2;
          const r = [[ap.x - hw, ap.y - hh], [ap.x + hw, ap.y - hh], [ap.x + hw, ap.y + hh], [ap.x - hw, ap.y + hh]].map(q => A.world(q, frame));
          faces.push({verts: r.map(q => [q[0], -q[1], z]), rgb: pasteSilver, opacity: .85, tag: "paste", edge: false});
        }
      }
    }
    // Shapes (silkscreen, copper polygons, courtyard).
    for (const s of fp?.shapes || []) {
      const k = layerKey(s);
      if (k === "body" && bodies.length) continue;
      const isBot = k === "bottomSilk" || k === "bottomCopper" || k === "bottomPaste" || k === "bottomMask";
      const z = isBot ? -boardThickness - 0.045 : 0.045;
      if (k === "silk" || k === "bottomSilk" || k === "assembly" || k === "courtyard") {
        const color = k === "courtyard" ? "#9ca3af" : k === "assembly" ? "#88c0d0" : "#f1f5f9";
        if (s.kind === "circle") {
          const pts3 = Array.from({length: 25}, (_, i) => {
            const a = 2 * Math.PI * i / 24;
            return [s.x + s.r * Math.cos(a), -(s.y + s.r * Math.sin(a)), z];
          });
          lines.push({verts: pts3, color, width: 1.1, tag: k});
        } else if (s.kind === "path" && s.points?.length >= 2) {
          const pts2 = s.closed ? [...s.points, s.points[0]] : s.points;
          lines.push({verts: pts2.map(q => [q[0], -q[1], z]), color, width: k === "courtyard" ? .8 : 1.2, tag: k});
        }
      } else if ((k === "copper" || k === "bottomCopper") && s.kind === "path" && s.closed && s.fill && s.points?.length >= 3) {
        const verts = s.points.map(q => [q[0], -q[1], isBot ? -boardThickness - 0.03 : 0.03]);
        faces.push({verts: isBot ? verts.reverse() : verts, rgb: copperGold, opacity: 1, tag: "copper", edge: false});
      }
    }
    // 3D bodies: explicit bodies3d / legacy model3d, or auto-generated body from outline + height.
    if (bodies.length) {
      for (const entry of bodies) {
        const b = entry.body;
        const rgb = hexToRgb(bgrToHex(b.color));
        const opacity = Number.isFinite(b.opacity) ? clamp(b.opacity, .1, 1) : 1;
        const isBot = b.side === "Bottom";
        const z0 = isBot ? -boardThickness - b.maxZ : b.minZ;
        const z1 = isBot ? -boardThickness - b.minZ : b.maxZ;
        const hasRot = b.rotation?.some(v => Math.abs(v) > 1e-4) || Math.abs(b.angle || 0) > 1e-4;
        const stepMesh = b.type === "step" && entry.stepText && globalThis.WaffleSTEPImport?.cached?.(entry.stepText);
        if (stepMesh?.bbox) {
          const bb = stepMesh.bbox;
          const r = [[bb[0], -bb[4]], [bb[3], -bb[4]], [bb[3], -bb[1]], [bb[0], -bb[1]]];
          const xform = v => {
            const p = rotateEuler3D(v, [b.rotation[0], b.rotation[1], (b.rotation[2] || 0) + (b.angle || 0)]);
            return [p[0] + b.at[0], p[1] - b.at[1], isBot ? -boardThickness - (p[2] + b.dz) : p[2] + b.dz];
          };
          addPrismFaces(faces, r, bb[2], bb[5], rgb, opacity, "body3d", xform);
        } else {
          const ring = b.rings?.[0] || rectRing(b.at[0], b.at[1], 2, 2);
          // Match step-export.js / Waffle3D: only STEP bodies apply Euler rotation; extruded prisms extrude their 2D rings directly.
          const xform = b.type === "step" && hasRot ? v => {
            const local = [v[0] - b.at[0], v[1] + b.at[1], v[2] - z0];
            const rot = rotateEuler3D(local, [b.rotation[0], b.rotation[1], (b.rotation[2] || 0) + (b.angle || 0)]);
            return [rot[0] + b.at[0], rot[1] - b.at[1], rot[2] + z0];
          } : null;
          addPrismFaces(faces, ring, z0, z1, rgb, opacity, "body3d", xform);
        }
      }
    } else {
      const bodyShapes = (fp?.shapes || []).filter(s => layerKey(s) === "body" && s.kind === "path" && s.points?.length >= 3);
      const height = fp?.height > 0 ? fp.height : (bodyShapes.length ? 1.2 : 0);
      if (height > 0) {
        const rings = bodyShapes.length ? bodyShapes.map(s => s.points) : [defaultEnvelopeRing(fp)];
        for (const ring of rings) addPrismFaces(faces, ring, 0.04, 0.04 + height, [62, 68, 78], .95, "generated");
      }
    }
    const maxZ = Math.max(1, fp?.height || 0, ...bodies.map(e => e.body.maxZ || 0));
    const cx = (box[0] + box[2]) / 2, cy = -(box[1] + box[3]) / 2, cz = maxZ / 4;
    const span = Math.max(2, Math.hypot(box[2] - box[0] + 2 * padMargin, box[3] - box[1] + 2 * padMargin, maxZ + boardThickness));
    return {faces, lines, center: [r6(cx), r6(cy), r6(cz)], span: r6(span), bodyCount: bodies.length};
  }
  function defaultCamera3D(fp) {
    const sc = build3DScene(fp);
    return {yaw: -38, pitch: 34, zoom: 1, panX: 0, panY: 0, target: sc.center};
  }
  function project3DPoint(pt, camera, viewport) {
    const [tx, ty, tz] = camera.target || [0, 0, 0];
    const dx = pt[0] - tx, dy = pt[1] - ty, dz = pt[2] - tz;
    const yaw = (camera.yaw ?? -38) * Math.PI / 180;
    const pitch = (camera.pitch ?? 34) * Math.PI / 180;
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    // Rotate around Z (yaw), then around X (pitch).
    const x1 = dx * cy - dy * sy;
    const y1 = dx * sy + dy * cy;
    const z1 = dz;
    const y2 = y1 * sp + z1 * cp;
    const depth = y1 * cp - z1 * sp;
    const scale = (viewport.scale || 20) * (camera.zoom || 1);
    const persp = viewport.perspDist ? viewport.perspDist / Math.max(1, viewport.perspDist - depth) : 1;
    const sx = viewport.width / 2 + (camera.panX || 0) + x1 * scale * persp;
    const syScreen = viewport.height / 2 + (camera.panY || 0) - y2 * scale * persp;
    return [sx, syScreen, depth];
  }
  function faceNormal(verts) {
    if (verts.length < 3) return [0, 0, 1];
    const a = verts[0], b = verts[1], c = verts[2];
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    return [nx / len, ny / len, nz / len];
  }
  function project3DScene(scene, camera, viewport) {
    const w = Math.max(1, viewport.width || 300), h = Math.max(1, viewport.height || 240);
    const baseScale = Math.min(w, h) * .72 / Math.max(1, scene.span || 6);
    const vp = {width: w, height: h, scale: baseScale, perspDist: (scene.span || 6) * 5};
    const cam = {...camera, target: camera.target || scene.center};
    const lightDir = [0.42, -0.55, 0.72];
    const projectedFaces = [];
    for (const f of scene.faces) {
      const pts = f.verts.map(v => project3DPoint(v, cam, vp));
      const depth = pts.reduce((s, p) => s + p[2], 0) / pts.length;
      const n = faceNormal(f.verts);
      const ndotl = Math.abs(n[0] * lightDir[0] + n[1] * lightDir[1] + n[2] * lightDir[2]);
      const shade = .42 + .58 * ndotl;
      const [r, g, b] = f.rgb;
      const fill = `rgba(${Math.round(r * shade)},${Math.round(g * shade)},${Math.round(b * shade)},${f.opacity ?? 1})`;
      projectedFaces.push({pts, depth, fill, edge: f.edge, tag: f.tag, opacity: f.opacity ?? 1});
    }
    // Painter's algorithm: draw farthest first, slight bias so pads/holes sit above board face.
    const bias = tag => tag === "hole" ? .08 : tag === "paste" ? .06 : tag === "pad" || tag === "copper" ? .04 : tag === "body3d" || tag === "generated" ? .05 : 0;
    projectedFaces.sort((a, b) => (a.depth + bias(a.tag)) - (b.depth + bias(b.tag)));
    const projectedLines = scene.lines.map(l => ({
      pts: l.verts.map(v => project3DPoint(v, cam, vp)),
      color: l.color,
      width: l.width || 1,
      tag: l.tag
    }));
    return {faces: projectedFaces, lines: projectedLines, scale: baseScale * (cam.zoom || 1)};
  }
  function render3DPreview(ctx, fp, camera, viewport, opts = {}) {
    const w = Math.max(1, viewport.width || 300), h = Math.max(1, viewport.height || 240);
    const scene = opts.scene || build3DScene(fp, opts);
    const proj = project3DScene(scene, camera, {width: w, height: h});
    ctx.save();
    ctx.clearRect(0, 0, w, h);
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, "#1d222b");
    bg.addColorStop(1, "#12161c");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    for (const f of proj.faces) {
      if (f.pts.length < 3) continue;
      tracePath(ctx, f.pts, null, true);
      ctx.fillStyle = f.fill; ctx.fill();
      if (f.edge) { ctx.strokeStyle = "rgba(10,14,20,0.35)"; ctx.lineWidth = .75; ctx.stroke(); }
    }
    for (const l of proj.lines) {
      if (l.pts.length < 2) continue;
      tracePath(ctx, l.pts);
      ctx.strokeStyle = l.color; ctx.lineWidth = l.width; ctx.stroke();
    }
    ctx.restore();
    return {scene, projected: proj};
  }

  // ------------------------------------------------------------------ editor
  function draftFrom(def, library = []) {
    if (def) return clone(def);
    const name = (globalThis.WaffleLibrary?.uniqueName ? WaffleLibrary.uniqueName({library}, "New footprint") : "New footprint");
    return {id: A.id(), name, prefix: "U", value: "", state: "draft", category: "Footprints", footprint: {name, pads: [], shapes: []}};
  }

  function open(ctx = {}) {
    const L = WaffleLibrary, ui = WaffleLibraryPanelUI.ui, el = ui.el;
    const draft = draftFrom(ctx.def, ctx.library);
    const tabId = "footprint-editor:" + draft.id, openTab = ui.showOpenTab(tabId, !!ctx.asTab);
    if (openTab) return openTab;
    const isNew = !ctx.def;
    if (!draft.footprint) draft.footprint = {name: draft.name, pads: [], shapes: []};
    if (Array.isArray(draft.footprints) && draft.footprint?.name && !draft.activeFootprint) draft.activeFootprint = draft.footprint.name;
    const fp = () => draft.footprint;
    const frame = editorFrame(ui, el, {asTab: !!ctx.asTab, tabId, icon: "chip", editor: "Footprint editor", className: "fe-dialog", rotateLabel: "Rotate",
      onSave: () => save(false), onSavePlace: () => save(true), onCancel: () => tryClose()});
    const {dlg, saveButton, placeButton} = frame;
    const shortcutText = text => WaffleNavCommon.shortcutParts(text, {enter: "Enter", escape: "Escape", shift: "Shift"});
    const endRenumber = " Press {enter} or {escape} to finish.";

    // ---------------- state
    let tool = "select", grid = .05, selection = {pads: new Set(), shapes: new Set()}, hover = null, pointer = [0, 0], screenPointer = null;
    let drawing = null, drag = null, measure = null, renumberState = null, arraySpec = null, guideSession = null, guideResult = null;
    let drawLayer = "silk", activeLayer = "Top", viewMode = "2d", issues = [], showIssues = true;
    let pasteTargetPad = -1, selectedBody = 0;
    const hidden = new Set();
    let template = {number: "1", x: 0, y: 0, w: 1.5, h: .6, shape: "roundrect", angle: 0, drill: 0};
    let cam3d = defaultCamera3D(fp()), cachedScene3d = null;
    const invalidate3D = () => { cachedScene3d = null; };
    const getScene3D = () => cachedScene3d || (cachedScene3d = build3DScene(fp(), {showPaste: !hidden.has("Top paste")}));
    const stepTexts = [];
    let stepTranslation = null, stepRequest = 0;
    const stepRef = v => { let k = stepTexts.indexOf(v); if (k < 0) { stepTexts.push(v); k = stepTexts.length - 1; } return "\u0000step:" + k; };
    const snapshot = () => JSON.stringify(draft, (k, v) => k === "stepText" && typeof v === "string" ? stepRef(v) : v);
    const thaw = text => JSON.parse(text, (k, v) => k === "stepText" && typeof v === "string" && v.startsWith("\u0000step:") ? stepTexts[+v.slice(6)] : v);
    const clearSelection = () => { selection = {pads: new Set(), shapes: new Set()}; hover = null; };
    const restore = (state, selected) => { const d = thaw(state); for (const k of Object.keys(draft)) delete draft[k]; Object.assign(draft, d); clearSelection(); if (selected) selection = selected; refresh(); };
    const hist = createHistory({snapshot, restore, refresh, dlg, name: () => fp().name || draft.name, save: () => save(false), cancelDrag: () => cancelDrag(),
      reveal: ctx.asTab ? () => globalThis.WaffleDocViews.show(tabId) : null});
    const change = (fn, keepSelection = true) => hist.change(fn, keepSelection ? null : clearSelection);
    const {undo, redo, doUndo, tryClose} = hist;
    const hasSelection = () => !!(selection.pads.size || selection.shapes.size);
    const selectedPads = () => [...selection.pads].map(i => fp().pads[i]).filter(Boolean);
    const selectedShapes = () => [...selection.shapes].map(i => fp().shapes[i]).filter(Boolean);

    // ---------------- layout
    const TOOLS = [
      ["select", "Select", "V"], ["pad", "Pad", "P"], ["customPad", "Custom pad", "U"], ["array", "Array", "A"],
      ["line", "Line", "L"], ["arc", "Arc", "E"], ["rect", "Rect", "R"], ["circle", "Circle", "C"],
      ["polygon", "Polygon", "O"], ["pasteWindow", "Paste window", "W"], ["text", "Text", "T"],
      ["renumber", "Renumber", "N"], ["measure", "Measure", "M"]
    ];
    const {bar, toolButtons, nameTools} = buildToolbar(ui, el, TOOLS, "Footprint tools", setTool);
    const layerSel = el("select", null, "ui-field"); layerSel.setAttribute("aria-label", "Drawing layer"); layerSel.title = "Layer for lines, arcs, rectangles, circles, polygons and text";
    for (const [k, l] of Object.entries(LAYERS)) layerSel.add(new Option(l.label, k));
    layerSel.onchange = () => { drawLayer = layerSel.value; };
    const activeSel = el("select", null, "ui-field"); activeSel.setAttribute("aria-label", "Active copper layer"); activeSel.title = "Copper layer shown for multi-layer pad stacks";
    function rebuildActiveLayers() {
      const copper = footprintLayerList(fp()).filter(([k]) => k === "Top" || k === "Bottom" || /^Inner \d+$/.test(k));
      activeSel.replaceChildren();
      for (const [val] of copper) activeSel.add(new Option(val, val));
      if (!copper.some(([val]) => val === activeLayer)) activeLayer = "Top";
      activeSel.value = activeLayer;
    }
    rebuildActiveLayers();
    activeSel.onchange = () => { activeLayer = activeSel.value; stage.render(); };
    const gridSel = el("select", null, "ui-field"); gridSel.setAttribute("aria-label", "Grid");
    const GRIDS = [.01, .025, .05, .1, .125, .25, .5, .635, 1, 1.27, 2.54];
    for (const g of GRIDS) gridSel.add(new Option(g + " mm", g));
    gridSel.value = grid; gridSel.onchange = () => { grid = +gridSel.value; };
    const viewFields = el("div");
    viewFields.append(ui.label("Draw layer", layerSel, "fe-inline"), ui.label("View layer", activeSel, "fe-inline"), ui.label("Grid", gridSel, "fe-inline"));
    bar.append(viewFields);

    // Layer visibility toggles with theme-safe colour swatches, in a closed section.
    const layersList = el("div", null, "fe-layers-list");
    const layersMenu = globalThis.WaffleUIKit.section("Layers", {collapsible: true, open: false}, layersList);
    function rebuildLayerToggles() {
      layersList.replaceChildren();
      for (const [layer, label] of footprintLayerList(fp())) {
        const c = el("input", null, "ui-checkbox"); c.type = "checkbox"; c.checked = !hidden.has(layer);
        c.onchange = () => { if (c.checked) hidden.delete(layer); else hidden.add(layer); invalidate3D(); stage.render(); paint3D(); };
        const sw = el("span", null, "fe-swatch");
        sw.style.setProperty("--swatch", WafflePCBAppearance.color(layer));
        const lab = el("label", null, "ui-checkbox-row");
        lab.append(c, sw, el("span", label));
        layersList.append(lab);
      }
    }
    rebuildLayerToggles();
    bar.append(layersMenu);

    // Centre stage: 2D canvas + live interactive 3D preview pane with 2D / Split / 3D switcher.
    const canvas = el("canvas", null, "fe-canvas"); canvas.tabIndex = 0; canvas.setAttribute("aria-label", "Footprint canvas");
    const canvas3d = el("canvas", null, "fe-canvas-3d"); canvas3d.tabIndex = 0; canvas3d.setAttribute("aria-label", "Footprint 3D preview");
    const pane3dBar = el("div", null, "fe-3d-bar"); pane3dBar.dataset.drawingBar = "";
    pane3dBar.append(el("span", "3D Preview", "fe-3d-title"));
    const presets3d = [
      ["Iso", () => { cam3d = {...defaultCamera3D(fp()), yaw: -38, pitch: 34}; paint3D(); }],
      ["Top", () => { cam3d = {...defaultCamera3D(fp()), yaw: 0, pitch: 89}; paint3D(); }],
      ["Bottom", () => { cam3d = {...defaultCamera3D(fp()), yaw: 0, pitch: -89}; paint3D(); }],
      ["Front", () => { cam3d = {...defaultCamera3D(fp()), yaw: 0, pitch: 8}; paint3D(); }]
    ];
    for (const [lbl, run] of presets3d) pane3dBar.append(ui.button(lbl, run, "lib-mini", "quiet"));
    const pane3d = el("div", null, "fe-3d-pane"); pane3d.hidden = true;
    pane3d.append(pane3dBar, canvas3d);

    const stageWrap = el("div", null, "fe-stage-wrap");
    stageWrap.dataset.view = viewMode;
    stageWrap.append(canvas, pane3d);

    const viewSwitch = el("div", null, "ui-segmented fe-view-switch");
    viewSwitch.setAttribute("role", "group"); viewSwitch.setAttribute("aria-label", "View mode");
    const viewBtns = new Map();
    function setViewMode(mode) {
      viewMode = ["2d", "split", "3d"].includes(mode) ? mode : "2d";
      const at = canvas.ownerDocument.activeElement;
      stageWrap.dataset.view = viewMode;
      canvas.hidden = viewMode === "3d";
      pane3d.hidden = viewMode === "2d";
      if (stageWrap.contains(at) && !at.getClientRects().length) (viewMode === "3d" ? canvas3d : canvas).focus({preventScroll: true}); // the drawing keeps the keyboard
      for (const [m, b] of viewBtns) b.setAttribute("aria-pressed", String(m === viewMode));
      if (viewMode !== "2d") {
        cam3d.target = getScene3D().center;
        requestAnimationFrame(() => paint3D());
      }
      if (viewMode !== "3d") requestAnimationFrame(() => stage.render());
    }
    for (const [m, lbl] of [["2d", "2D"], ["split", "Split 3D"], ["3d", "3D"]]) {
      const b = el("button", lbl, "ui-segment"); b.type = "button"; b.dataset.viewMode = m;
      b.setAttribute("aria-pressed", String(m === viewMode));
      b.onclick = () => setViewMode(m);
      viewBtns.set(m, b);
      viewSwitch.append(b);
    }

    const props = el("div", null, "ui-workspace-controls ed-props"), checks = el("div", null, "ui-workspace-controls ed-checks"), side = el("aside", null, "ed-inspector");
    side.setAttribute("aria-label", "Footprint properties and checks");
    side.append(props, checks);
    const statusLine = el("div", null, "fe-status"), coords = el("span", null, "fe-coords"), hint = el("span", null, "fe-hint");
    statusLine.dataset.drawingBar = ""; statusLine.append(coords, hint, viewSwitch);
    const centre = el("div", null, "fe-centre"); centre.append(stageWrap, statusLine);
    const body = el("div", null, "ui-split-workspace ed-frame"), layout = el("div", null, "ed-body"); layout.append(bar, centre, side); body.append(layout);
    frame.mount(body);

    // 3D preview interaction (orbit, pan, zoom) via WafflePointerDrag.follow (layer_lint compliant).
    function paint3D() {
      if (pane3d.hidden || !canvas3d.isConnected) return;
      const r = canvas3d.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return;
      const dpr = globalThis.devicePixelRatio || 1;
      const cw = Math.round(r.width * dpr), ch = Math.round(r.height * dpr);
      if (canvas3d.width !== cw || canvas3d.height !== ch) { canvas3d.width = cw; canvas3d.height = ch; }
      const c = canvas3d.getContext("2d");
      if (!c) return;
      c.save(); c.setTransform(dpr, 0, 0, dpr, 0, 0);
      render3DPreview(c, fp(), cam3d, {width: r.width, height: r.height}, {scene: getScene3D(), showPaste: !hidden.has("Top paste")});
      c.restore();
    }
    canvas3d.addEventListener("pointerdown", e => {
      if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
      e.preventDefault();
      const pan = e.button === 1 || e.button === 2 || e.shiftKey;
      let lx = e.clientX, ly = e.clientY;
      const onMove = ev => {
        const dx = ev.clientX - lx, dy = ev.clientY - ly;
        lx = ev.clientX; ly = ev.clientY;
        if (pan) { cam3d.panX += dx; cam3d.panY += dy; }
        else { cam3d.yaw = (cam3d.yaw + dx * .6) % 360; cam3d.pitch = clamp(cam3d.pitch + dy * .6, -89, 89); }
        paint3D();
      };
      if (globalThis.WafflePointerDrag) WafflePointerDrag.follow(canvas3d, e, {move: onMove});
      else {
        const win = canvas3d.ownerDocument?.defaultView || globalThis;
        const onEnd = () => {
          win.removeEventListener("pointermove", onMove);
          win.removeEventListener("pointerup", onEnd);
          win.removeEventListener("pointercancel", onEnd);
          dlg.removeEventListener("close", onEnd);
        };
        win.addEventListener("pointermove", onMove);
        win.addEventListener("pointerup", onEnd);
        win.addEventListener("pointercancel", onEnd);
        dlg.addEventListener("close", onEnd, {once: true});
      }
    });
    canvas3d.addEventListener("wheel", e => {
      e.preventDefault();
      cam3d.zoom = clamp((cam3d.zoom || 1) * Math.exp(-e.deltaY * .002), .25, 8);
      paint3D();
    }, {passive: false});
    canvas3d.addEventListener("contextmenu", e => e.preventDefault());

    const stage = ui.stage(canvas, {
      kind: "pcb", def: () => draft, layer: () => activeLayer, hidden: () => hidden, overlay: overlay,
      input: {
        tool: () => tool, undo: doUndo, precision: {
          point: p => drag?.aim || snap(p).at,
          grips(p, consider) {
            for (const i of selection.pads) {
              const pad = fp().pads[i];
              if (pad) consider([pad.x, pad.y], {type: "pad", index: i, id: "pad-" + i});
            }
            for (const i of selection.shapes) {
              const s = fp().shapes[i];
              if (s && !hiddenShape(s)) for (const at of s.points || [[s.x, s.y]]) consider(at, {type: "shape", index: i, id: "shape-" + i});
            }
          }
        },
        hit(q) {
          const h = hit(q); if (!h) return null;
          return {...h, id: h.type + "-" + h.index, box: h.type === "pad" ? padRectOf(fp().pads[h.index]) : shapeBox(fp().shapes[h.index])};
        },
        selected: h => !!selection[h.type === "pad" ? "pads" : "shapes"]?.has(h.index),
        inspect(h) { clearSelection(); selection[h.type === "pad" ? "pads" : "shapes"].add(h.index); renderProps(); stage.render(); }
      },
      options: () => ({guides: guideResult, measure: measure && measure.b ? {a: measure.a, b: measure.b, text: measureText()} : null})
    });

    // ---------------- hit testing and snapping
    const tol = () => 6 / stage.scale();
    function hit(q) {
      const pads = fp().pads;
      for (let i = pads.length - 1; i >= 0; i--) if (padContains(pads[i], q, tol() * .5, activeLayer)) return {type: "pad", index: i};
      let best = null, bd = tol();
      fp().shapes.forEach((s, i) => { if (hiddenShape(s)) return; const d = shapeDistance(s, q); if (d <= bd) { bd = d; best = {type: "shape", index: i}; } });
      return best;
    }
    function hiddenShape(s) {
      return hidden.has(layerVisibilityName(s));
    }
    const freeTouch = () => globalThis.WaffleCanvasInput?.ignoreSnap() || globalThis.WaffleTouchPrecision?.free(canvas);
    function snap(q, o = {}) {
      if (freeTouch()) return {at: q.map(r6), snapped: false};
      let best = null, bd = 8 / stage.scale();
      const consider = p => { const d = Math.hypot(p[0] - q[0], p[1] - q[1]); if (d < bd) { bd = d; best = p; } };
      if (o.objects !== false) {
        fp().pads.forEach((p, i) => {
          if (o.exclude?.has(i)) return;
          consider([p.x, p.y]);
          if (tool === "pad" || tool === "array") return;
          const b = padRectOf(p);
          for (const c of [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [p.x, b[1]], [p.x, b[3]], [b[0], p.y], [b[2], p.y]]) consider(c);
        });
        for (const s of fp().shapes) if (s.points) s.points.forEach(consider); else consider([s.x, s.y]);
      }
      if (best) return {at: best.map(r6), snapped: true};
      return {at: [A.snap(q[0], grid), A.snap(q[1], grid)].map(r6), snapped: false};
    }
    function measureText() {
      const dx = measure.b[0] - measure.a[0], dy = measure.b[1] - measure.a[1];
      return Math.hypot(dx, dy).toFixed(3) + " mm  (Δx " + dx.toFixed(3) + ", Δy " + dy.toFixed(3) + ")";
    }

    // ---------------- overlay (screen space)
    function overlay(c, s) {
      const S = s.toScreen;
      for (const p of fp().pads) {
        const slot = slotGeometry(p);
        if (slot) {
          c.save(); tracePath(c, slot.outline, S, true);
          c.fillStyle = WafflePCBAppearance.system.padHole; c.fill();
          c.strokeStyle = slot.plated ? WafflePCBAppearance.color("Multi") : WafflePCBAppearance.system.drillEdge;
          c.lineWidth = 1.2; c.stroke(); c.restore();
        }
        const padSide = p.layer === "Bottom" ? "Bottom" : "Top";
        if (!p.drill && !p.noPaste && Array.isArray(p.pasteApertures) && p.pasteApertures.length && !hidden.has(padSide + " paste")) {
          const frame = {x: p.x, y: p.y, angle: p.angle || 0};
          c.save(); c.fillStyle = "rgba(180,190,204,0.42)"; c.strokeStyle = WafflePCBAppearance.color(padSide + " paste"); c.lineWidth = 1;
          for (const ap of p.pasteApertures) {
            const hw = ap.w / 2, hh = ap.h / 2;
            tracePath(c, [[ap.x - hw, ap.y - hh], [ap.x + hw, ap.y - hh], [ap.x + hw, ap.y + hh], [ap.x - hw, ap.y + hh]].map(q => A.world(q, frame)), S, true);
            c.fill(); c.stroke();
          }
          c.restore();
        }
        if (Number.isFinite(p.maskExpansion) && !hidden.has(padSide + " mask")) {
          c.save(); c.strokeStyle = WafflePCBAppearance.color(padSide + " mask"); c.lineWidth = 1; c.setLineDash([3, 2]);
          outlinePad(c, p, S, p.maskExpansion * stage.scale()); c.restore();
        }
      }
      if (!hidden.has("Mechanical") && fp().bodies3d?.length) {
        c.save(); c.strokeStyle = WafflePCBAppearance.color("Mechanical"); c.lineWidth = 1; c.setLineDash([4, 2]);
        for (const b of fp().bodies3d) for (const ring of b.rings || []) if (ring.length >= 3) { tracePath(c, ring, S, true); c.stroke(); }
        c.restore();
      }
      c.lineWidth = 1.5;
      // Selection.
      c.strokeStyle = "#5ee8ff"; c.setLineDash([]);
      for (const p of selectedPads()) {
        outlinePad(c, p, S, 3);
        if (p.shape === "custom" && Array.isArray(p.poly)) {
          const frame = {x: p.x, y: p.y, angle: p.angle || 0};
          c.fillStyle = "#5ee8ff";
          for (const v of p.poly) { const q = S(A.world(v, frame)); c.fillRect(q[0] - 2.5, q[1] - 2.5, 5, 5); }
        }
      }
      for (const sh of selectedShapes()) {
        const b = shapeBox(sh); if (!b) continue;
        const a = S([b[0], b[1]]), z = S([b[2], b[3]]);
        c.strokeRect(a[0] - 3, a[1] - 3, z[0] - a[0] + 6, z[1] - a[1] + 6);
        if (sh.points) { c.fillStyle = "#5ee8ff"; for (const p of sh.points) { const q = S(p); c.fillRect(q[0] - 2.5, q[1] - 2.5, 5, 5); } }
      }
      // Hover.
      if (hover && (tool === "select" || tool === "renumber")) {
        c.strokeStyle = "rgba(255,255,255,.55)";
        const hp = hover.type === "pad" ? fp().pads[hover.index] : null;
        if (hp) outlinePad(c, hp, S, 2); else if (hover.type === "pad") hover = null;
      }
      // DRC markers.
      if (showIssues) for (const x of issues) {
        if (x.level === "info") continue;
        c.strokeStyle = x.level === "error" ? "#ff5b5b" : "#ffbf3c";
        for (const i of x.pads || []) { const p = fp().pads[i]; if (p) { c.setLineDash([3, 2]); outlinePad(c, p, S, 5); c.setLineDash([]); } }
      }
      // Renumber sequence.
      if (renumberState) {
        c.font = "600 11px " + ui.mono; c.textAlign = "center"; c.textBaseline = "middle";
        renumberState.order.forEach((i, k) => { const p = fp().pads[i]; if (!p) return; const q = S([p.x, p.y]); c.fillStyle = "#18c58f"; c.beginPath(); c.arc(q[0], q[1] - 14, 8, 0, Math.PI * 2); c.fill(); c.fillStyle = "#04140f"; c.fillText(String(k + 1), q[0], q[1] - 14); });
      }
      // Ghosts for pad placement and arrays.
      const ghosts = tool === "pad" && screenPointer ? [{...template, x: snap(pointer).at[0], y: snap(pointer).at[1]}] : tool === "array" && arraySpec ? previewArray() : [];
      c.strokeStyle = "#ffe08a"; c.setLineDash([4, 3]);
      for (const p of ghosts.slice(0, 600)) outlinePad(c, p, S, 0);
      c.setLineDash([]);
      if (tool === "array" && arraySpec) {
        c.font = "10px " + ui.mono; c.fillStyle = "#ffe08a"; c.textAlign = "center";
        for (const p of ghosts.slice(0, 200)) { const q = S([p.x, p.y]); c.fillText(p.number, q[0], q[1] + 3); }
      }
      // In-progress drawing.
      if (drawing) {
        const pts = [...drawing.points, snap(pointer).at];
        c.strokeStyle = "#ffe08a"; c.setLineDash([5, 3]);
        if ((drawing.kind === "rect" || drawing.kind === "pasteWindow") && pts.length >= 2) {
          const a = S(pts[0]), b = S(pts.at(-1));
          c.beginPath(); c.rect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
          if (drawing.kind === "pasteWindow") { c.fillStyle = "rgba(180,190,204,0.28)"; c.fill(); }
        } else if (drawing.kind === "circle" && pts.length >= 2) {
          const a = S(pts[0]), b = S(pts.at(-1)); c.beginPath(); c.arc(a[0], a[1], Math.hypot(b[0] - a[0], b[1] - a[1]), 0, Math.PI * 2);
        } else if (drawing.kind === "arc" && pts.length >= 3) {
          const arc = arcFrom3Points(pts[0], pts[1], pts[2]);
          tracePath(c, arc ? A.arcProjection(arc, 5) : pts, S);
        } else {
          const close = (drawing.kind === "polygon" || drawing.kind === "customPad") && pts.length >= 3;
          tracePath(c, pts, S, close);
          if (close) { c.fillStyle = drawing.kind === "customPad" ? "rgba(255,96,96,0.22)" : "rgba(255,224,138,0.18)"; c.fill(); }
        }
        c.stroke(); c.setLineDash([]);
        if (["line", "polygon", "customPad", "arc"].includes(drawing.kind)) {
          c.fillStyle = "#ffe08a";
          for (const p of drawing.points) { const q = S(p); c.fillRect(q[0] - 2.5, q[1] - 2.5, 5, 5); }
        }
      }
      if (drag?.marquee) {
        const a = S(drag.from), b = S(drag.to);
        c.fillStyle = "rgba(94,232,255,.08)"; c.strokeStyle = "#5ee8ff"; c.setLineDash(drag.to[0] < drag.from[0] ? [4, 3] : []);
        c.fillRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); c.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]); c.setLineDash([]);
      }
      if (measure && !measure.b && screenPointer) { tracePath(c, [measure.a, snap(pointer).at], S); c.strokeStyle = "#b3fff0"; c.stroke(); }
      if (screenPointer && tool !== "select") { const q = S(snap(pointer).at); c.strokeStyle = "#ffffff"; c.lineWidth = 1; c.beginPath(); c.moveTo(q[0] - 6, q[1]); c.lineTo(q[0] + 6, q[1]); c.moveTo(q[0], q[1] - 6); c.lineTo(q[0], q[1] + 6); c.stroke(); }
    }
    function outlinePad(c, p, S, grow) {
      const g = grow / stage.scale();
      const box = (deg, w, h) => {
        const a = deg * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
        tracePath(c, [[-w - g, -h - g], [w + g, -h - g], [w + g, h + g], [-w - g, h + g]].map(([x, y]) => [p.x + x * ca - y * sa, p.y + x * sa + y * ca]), S, true);
        c.stroke();
      };
      const isSlot = p.drill > 0 && p.slotLength > p.drill;
      const holeOnly = WafflePCBAppearance.padGeometry(p)?.holeOnly;
      if (isSlot && holeOnly) { box((p.angle || 0) + (p.slotAngle || 0), p.slotLength / 2, p.drill / 2); return; }
      if (holeOnly && p.drill > 0) { box(p.angle || 0, p.drill / 2, p.drill / 2); return; }
      if (p.shape === "custom" && Array.isArray(p.poly) && p.poly.length >= 3) {
        const frame = {x: p.x, y: p.y, angle: p.angle || 0};
        tracePath(c, p.poly.map(q => A.world(q, frame)), S, true); c.stroke();
      } else box(p.angle || 0, p.w / 2, p.h / 2);
      if (isSlot && p.slotLength > Math.min(p.w, p.h)) box((p.angle || 0) + (p.slotAngle || 0), p.slotLength / 2, p.drill / 2);
    }

    // ---------------- arrays
    function previewArray() {
      const t = selectedPads()[0] || template;
      try { return padArray(t, {...arraySpec, x: arraySpec.x ?? t.x, y: arraySpec.y ?? t.y}); } catch { return []; }
    }

    // ---------------- tools and pointer
    function setTool(id) {
      globalThis.WaffleCamera.stopWheel(stage.view);
      if (drawing && drawing.points.length > 1 && ["line", "polygon", "customPad"].includes(drawing.kind)) finishDrawing();
      tool = id; drawing = null; if (id !== "measure") measure = null;
      if (id === "renumber") renumberState = {order: [], start: renumberState?.start || "1"};
      else renumberState = null;
      if (id === "array") arraySpec = arraySpec || {type: "linear", count: 8, dx: 0, dy: 1.27, start: nextNumber(fp().pads), step: 1, rows: 4, cols: 4, pitchX: 1, pitchY: 1, order: "rows", radius: 2, startAngle: 180, sweep: 360, rotate: true};
      if (id === "pad" || id === "customPad") template.number = nextNumber(fp().pads);
      if (id === "pasteWindow") {
        const selIdx = [...selection.pads][0];
        pasteTargetPad = selIdx != null && !fp().pads[selIdx]?.drill ? selIdx : fp().pads.findIndex(p => !p.drill);
      }
      for (const [k, b] of toolButtons) b.setAttribute("aria-pressed", String(k === id));
      canvas.style.cursor = id === "select" ? "default" : "crosshair";
      const lead = {
        pad: "Click to place pad " + template.number,
        customPad: "Click vertices to draw custom pad " + template.number,
        renumber: "Click pads in order to number them from " + (renumberState?.start || "1")
      }[id] || "";
      const help = {
        select: "Click to select, drag to move (smart guides snap to pad centres), drag empty space to box-select.",
        pad: ". Edit the template on the right. Press {escape} to stop placing pads.",
        customPad: ". Double-click or press {enter} with 3+ vertices to create the pad. {shift} keeps 45°.",
        array: "Set the array on the right, then choose Create array or press {enter}. The selected pad is the template.",
        line: "Click points. Double-click or press {enter} to finish. {shift} keeps 45°.",
        arc: "Click start point, a point on the arc, then the end point.",
        rect: "Click two corners.",
        circle: "Click the centre, then the radius.",
        polygon: "Click vertices to draw a filled polygon on " + (LAYERS[drawLayer]?.label || drawLayer) + ". Double-click or press {enter} to finish.",
        pasteWindow: pasteTargetPad >= 0 ? "Click two corners to add a paste window to pad " + fp().pads[pasteTargetPad].number + "." : "Click two corners to draw a paste aperture shape on Top paste.",
        text: "Click to place text. .Designator and .Comment show the part's values.",
        renumber: "." + endRenumber,
        measure: "Click two points to measure."
      }[id] || "";
      hint.replaceChildren(lead, ...shortcutText(help));
      renderProps(); stage.render();
    }
    const local = e => localPoint(canvas, e);
    canvas.addEventListener("pointermove", e => {
      screenPointer = local(e); pointer = stage.toLocal(screenPointer);
      const at = snap(pointer).at;
      coords.textContent = "X " + at[0].toFixed(3) + "  Y " + at[1].toFixed(3) + " mm";
      if (drag?.move) moveDrag(e);
      else if (drag?.marquee) drag.to = pointer;
      else hover = hit(pointer);
      stage.render();
    });
    canvas.addEventListener("pointerleave", () => { screenPointer = null; hover = null; stage.render(); });
    canvas.addEventListener("pointerdown", e => {
      if (e.button !== 0) return;
      canvas.focus();
      screenPointer = local(e); pointer = stage.toLocal(screenPointer);
      const at = snap(pointer).at;
      if (tool === "select") {
        const h = hit(pointer);
        if (h) {
          const key = h.type === "pad" ? "pads" : "shapes";
          const copy = e.pointerType === "touch" && e.ctrlKey;
          if (e.shiftKey || e.metaKey || e.ctrlKey && !copy) { const set = selection[key]; if (set.has(h.index)) set.delete(h.index); else set.add(h.index); }
          else if (!selection[key].has(h.index)) { clearSelection(); selection[key].add(h.index); }
          beginMove(h); drag.copy = copy;
          if (!globalThis.WaffleCanvasInput?.isReplay(e)) canvas.setPointerCapture?.(e.pointerId);
        } else {
          if (!e.shiftKey) clearSelection();
          drag = {marquee: true, from: pointer, to: pointer, add: e.shiftKey};
          if (!globalThis.WaffleCanvasInput?.isReplay(e)) canvas.setPointerCapture?.(e.pointerId);
        }
        renderProps(); stage.render(); return;
      }
      placeAt(at, e);
    });
    function placeAt(at, e) {
      if (tool === "pad") { change(() => { fp().pads.push(placePadFromTemplate(template, at, {nativeId: A.id(), nativeIdOwner: draft.id})); }); template.number = incrementNumber(template.number); selection.pads = new Set([fp().pads.length - 1]); setTool("pad"); return; }
      if (tool === "renumber") {
        const h = hit(pointer); if (h?.type !== "pad") return;
        if (renumberState.order.includes(h.index)) return;
        renumberState.order.push(h.index);
        const num = renumberState.order.slice(0, -1).reduce(n => incrementNumber(n), renumberState.start);
        change(() => { fp().pads[h.index].number = num; });
        hint.replaceChildren("Pad set to " + num + ". Next: " + incrementNumber(num) + ".", ...shortcutText(endRenumber));
        return;
      }
      if (tool === "measure") { if (!measure || measure.b) measure = {a: at}; else measure.b = at; stage.render(); return; }
      if (tool === "text") {
        change(() => { fp().shapes.push({kind: "text", text: ".Designator", x: at[0], y: at[1], size: .8, align: "center", ...layerShape(drawLayer), ...(drawLayer === "silk" ? {layer: "Silk"} : {})}); });
        selection = {pads: new Set(), shapes: new Set([fp().shapes.length - 1])}; setTool("select"); return;
      }
      if (["line", "rect", "circle", "arc", "polygon", "customPad", "pasteWindow"].includes(tool)) {
        const q = e.shiftKey && drawing?.points.length && ["line", "polygon", "customPad"].includes(tool) ? constrain(drawing.points.at(-1), at) : at;
        if (!drawing) { drawing = {kind: tool, points: [q]}; stage.render(); return; }
        const multi = ["line", "polygon", "customPad"].includes(tool);
        if (e.detail > 1 && multi) { finishDrawing(); return; }
        // Clicking the starting vertex closes a polygon or custom pad.
        if ((tool === "polygon" || tool === "customPad") && drawing.points.length >= 3 && Math.hypot(q[0] - drawing.points[0][0], q[1] - drawing.points[0][1]) <= tol()) {
          finishDrawing(); return;
        }
        drawing.points.push(q);
        if (tool === "arc" && drawing.points.length >= 3) finishDrawing();
        else if (!multi && tool !== "arc") finishDrawing();
        stage.render();
      }
    }
    canvas.addEventListener("dblclick", () => { if (drawing && ["line", "polygon", "customPad"].includes(drawing.kind)) finishDrawing(); });
    const cancelDrag = () => abortDrag(drag, () => { drag = null; guideSession = null; guideResult = null; }, restore, () => stage.render());
    for (const type of ["pointercancel", "lostpointercapture"]) canvas.addEventListener(type, cancelDrag);
    canvas.addEventListener("pointerup", () => {
      if (drag?.move) { endMove(); }
      else if (drag?.marquee) {
        const b = [Math.min(drag.from[0], drag.to[0]), Math.min(drag.from[1], drag.to[1]), Math.max(drag.from[0], drag.to[0]), Math.max(drag.from[1], drag.to[1])];
        const crossing = drag.to[0] < drag.from[0];
        const within = r => crossing ? r[0] <= b[2] && r[2] >= b[0] && r[1] <= b[3] && r[3] >= b[1] : r[0] >= b[0] && r[2] <= b[2] && r[1] >= b[1] && r[3] <= b[3];
        if (Math.hypot(b[2] - b[0], b[3] - b[1]) * stage.scale() > 3) {
          fp().pads.forEach((p, i) => { if (within(padRectOf(p))) selection.pads.add(i); });
          fp().shapes.forEach((s, i) => { const r = shapeBox(s); if (r && !hiddenShape(s) && within(r)) selection.shapes.add(i); });
        }
        drag = null; renderProps();
      }
      stage.render();
    });
    function constrain(a, b) {
      const dx = b[0] - a[0], dy = b[1] - a[1], ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * Math.PI / 4, len = Math.hypot(dx, dy);
      return [r6(A.snap(a[0] + Math.cos(ang) * len, grid)), r6(A.snap(a[1] + Math.sin(ang) * len, grid))];
    }
    function finishDrawing() {
      const d = drawing; drawing = null;
      if (!d) return;
      const lprops = layerShape(drawLayer);
      if (d.kind === "customPad") {
        try {
          const pad = customPadFromPolygon(d.points, {
            number: template.number, drill: template.drill, plated: template.plated,
            layer: template.layer, maskExpansion: template.maskExpansion, pasteExpansion: template.pasteExpansion
          });
          pad.nativeId = A.id(); pad.nativeIdOwner = draft.id;
          change(() => { fp().pads.push(pad); });
          template.number = incrementNumber(template.number);
          selection = {pads: new Set([fp().pads.length - 1]), shapes: new Set()};
          refresh();
        } catch (err) { hint.textContent = err.message; }
        return;
      }
      if (d.kind === "pasteWindow" && d.points.length >= 2) {
        const [a, b] = d.points;
        const target = pasteTargetPad >= 0 ? fp().pads[pasteTargetPad] : null;
        if (target && !target.drill) {
          const win = pasteWindowFromRect(target, a, b);
          if (win) {
            change(() => {
              target.pasteApertures = [...(target.pasteApertures || []), win];
              delete target.noPaste;
            });
            selection = {pads: new Set([pasteTargetPad]), shapes: new Set()};
            refresh();
          }
        } else if (a[0] !== b[0] && a[1] !== b[1]) {
          change(() => {
            fp().shapes.push(filledPolygonShape([[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]], "topPaste"));
          });
          selection = {pads: new Set(), shapes: new Set([fp().shapes.length - 1])};
          refresh();
        }
        return;
      }
      change(() => {
        if (d.kind === "line" && d.points.length >= 2) fp().shapes.push({kind: "path", points: d.points, ...lprops});
        if (d.kind === "rect" && d.points.length >= 2) {
          const [a, b] = d.points;
          if (a[0] !== b[0] && a[1] !== b[1]) {
            const autoFill = ["body", "topMask", "bottomMask", "topPaste", "bottomPaste", "keepout"].includes(drawLayer);
            fp().shapes.push({kind: "path", closed: true, points: [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]], ...lprops, ...(autoFill ? {fill: true} : {})});
          }
        }
        if (d.kind === "circle" && d.points.length >= 2) {
          const [a, b] = d.points, r = r6(Math.hypot(b[0] - a[0], b[1] - a[1]));
          if (r > 0) fp().shapes.push({kind: "circle", x: a[0], y: a[1], r, ...lprops});
        }
        if (d.kind === "arc" && d.points.length >= 3) {
          const arc = arcFrom3Points(d.points[0], d.points[1], d.points[2]);
          if (arc) fp().shapes.push(arcShape(arc, lprops));
          else fp().shapes.push({kind: "path", points: [d.points[0], d.points[2]], ...lprops});
        }
        if (d.kind === "polygon" && d.points.length >= 3) {
          try { fp().shapes.push(filledPolygonShape(d.points, lprops)); } catch (err) { hint.textContent = err.message; }
        }
      });
      stage.render();
    }

    // Moving: grid snap, plus smart guides on pad centres (WaffleGuides) when available.
    function beginMove(h) {
      const pads = selectedPads(), anchor = h.type === "pad" ? [fp().pads[h.index].x, fp().pads[h.index].y] : (() => { const s = fp().shapes[h.index]; return s.points ? s.points[0] : [s.x, s.y]; })();
      drag = {move: true, hit: h, start: pointer, anchor, before: snapshot(), selection, moved: false};
      guideSession = null;
      if (globalThis.WaffleGuides && pads.length) {
        const items = fp().pads.map((p, i) => ({id: "p" + i, kind: "pad", x: p.x, y: p.y, w: p.w, h: p.h, angle: p.angle || 0}));
        try { guideSession = WaffleGuides.begin({kind: "pcb", items, outline: []}, new Map(), new Set([...selection.pads].map(i => "p" + i)), {}); } catch { guideSession = null; }
      }
      drag.origin = {pads: [...selection.pads].map(i => [i, clone(fp().pads[i])]), shapes: [...selection.shapes].map(i => [i, clone(fp().shapes[i])])};
    }
    function moveDrag(e) {
      const raw = [pointer[0] - drag.start[0], pointer[1] - drag.start[1]];
      let delta;
      if (freeTouch()) { delta = raw; guideResult = null; }
      else if (guideSession && !e.altKey) {
        const r = guideSession.snap(raw, {scale: stage.scale(), grid, anchor: drag.anchor});
        delta = r.delta; guideResult = r;
      } else { delta = [A.snap(drag.anchor[0] + raw[0], grid) - drag.anchor[0], A.snap(drag.anchor[1] + raw[1], grid) - drag.anchor[1]]; guideResult = null; }
      if (Math.hypot(...raw) * stage.scale() < 2 && !drag.moved) return;
      if (drag.copy && !drag.moved) {
        const pads = [], shapes = []; let number = nextNumber(fp().pads);
        for (const [i, orig] of drag.origin.pads) {
          const pad = {...clone(orig), nativeId: A.id(), nativeIdOwner: draft.id, number};
          delete pad.id;
          pads.push([fp().pads.push(pad) - 1, clone(pad)]); number = incrementNumber(number);
        }
        for (const [, s] of drag.origin.shapes) shapes.push([fp().shapes.push(clone(s)) - 1, s]);
        drag.origin = {pads, shapes}; selection = {pads: new Set(pads.map(a => a[0])), shapes: new Set(shapes.map(a => a[0]))};
      }
      drag.aim = delta.map((v, k) => drag.start[k] + v);
      drag.moved = true;
      for (const [i, orig] of drag.origin.pads) { const c = clone(orig); movePadWithStack(c, delta[0], delta[1]); fp().pads[i] = c; }
      for (const [i, s] of drag.origin.shapes) { const c = clone(s); moveShape(c, delta[0], delta[1]); fp().shapes[i] = c; }
      coords.textContent = "Δ " + delta[0].toFixed(3) + ", " + delta[1].toFixed(3) + " mm";
      invalidate3D();
      paint3D();
    }
    function endMove() {
      if (drag.moved) hist.push(drag.before);
      drag = null; guideSession = null; guideResult = null; refresh();
    }

    // ---------------- keyboard
    bindEditorKeys(dlg, {
      ui, canvas, frame, tools: TOOLS, nameTools, stage, doUndo, save, tryClose, cancelDrag,
      letters: {X: "mirror-x", Y: "mirror-y"}, // where nothing is in the hand too
      onKeys: keyOf => ui.shortcut(gridSel, "Cycle the snap grid", keyOf("grid-next"), " on the canvas"),
      placing: () => tool === "pad", dragging: () => !!drag, pointer: () => screenPointer,
      commands() {
        const some = hasSelection() && (!drag || drag.move), turn = deg => tool === "pad" ? () => { template.angle = ((template.angle || 0) + deg + 360) % 360; renderProps(); stage.render(); } : some && (() => rotateSelection(deg));
        return {"rotate-ccw": turn(-90), "rotate-cw": turn(90), "mirror-x": some && (() => mirrorSelection(0)), "mirror-y": some && (() => mirrorSelection(1)),
          "grid-next": by => { const n = GRIDS.length; grid = GRIDS[(GRIDS.indexOf(grid) + (by === -1 ? n - 1 : 1)) % n]; gridSel.value = grid; hint.textContent = "Grid " + grid + " mm"; }};
      },
      getTool: () => tool, setTool, getDrawing: () => drawing, cancelDrawing: () => { drawing = null; stage.render(); },
      hasSelection,
      clearSelection: () => { clearSelection(); renderProps(); stage.render(); },
      selectAll: () => { selection = {pads: new Set(fp().pads.keys()), shapes: new Set(fp().shapes.keys())}; renderProps(); stage.render(); },
      onTypingKey: (e, k) => { if (k === "Enter" && tool === "array" && e.target.closest(".ed-props")) { e.preventDefault(); createArray(); } },
      onEnter: () => {
        if (drawing) { finishDrawing(); return true; }
        if (tool === "renumber") { setTool("select"); return true; }
        if (tool === "array") { createArray(); return true; }
        return false;
      },
      onDelete: deleteSelection,
      onArrow: (k, shift) => {
        const s = grid * (shift ? 10 : 1), d = {ArrowLeft: [-s, 0], ArrowRight: [s, 0], ArrowUp: [0, -s], ArrowDown: [0, s]}[k];
        change(() => { for (const p of selectedPads()) movePadWithStack(p, d[0], d[1]); for (const sh of selectedShapes()) moveShape(sh, d[0], d[1]); });
      },
      onExtra: (e, k, mod) => {
        if (mod && k === "d") { e.preventDefault(); duplicateSelection(); return true; }
        if (mod || e.altKey) return false;
        if (k === "3") { e.preventDefault(); setViewMode(viewMode === "2d" ? "split" : viewMode === "split" ? "3d" : "2d"); return true; }
        return false;
      }
    });
    // A turn or a mirror is one step to undo. In the middle of a drag it is part of the drag, which goes on from there.
    function turned(fn) {
      if (!drag) { change(fn); return; }
      const {before, selection: was, hit: h} = drag;
      fn(); beginMove(h); Object.assign(drag, {before, selection: was, moved: true}); invalidate3D(); stage.render();
    }
    function selectionCentre() {
      const b = A.bounds([...selectedPads().map(p => [p.x, p.y]), ...selectedShapes().flatMap(s => { const r = shapeBox(s); return r ? [[r[0], r[1]], [r[2], r[3]]] : []; })]);
      return b ? [A.snap((b[0] + b[2]) / 2, grid), A.snap((b[1] + b[3]) / 2, grid)] : [0, 0];
    }
    function rotateSelection(deg) {
      const c = selectionCentre(), rot = p => { const q = A.rotate([p[0] - c[0], p[1] - c[1]], deg); return [r6(q[0] + c[0]), r6(q[1] + c[1])]; };
      turned(() => {
        for (const p of selectedPads()) rotatePadWithStack(p, rot, deg);
        for (const s of selectedShapes()) {
          if (s.points) {
            if (s.arc?.kind === "arc") { s.arc = A.transformArc(s.arc, rot, deg); s.points = A.arcProjection(s.arc, 5); }
            else s.points = s.points.map(rot);
          } else { [s.x, s.y] = rot([s.x, s.y]); if (s.kind === "text") s.angle = r6(((s.angle || 0) + deg + 360) % 360); }
        }
      });
    }
    function mirrorSelection(axis) {
      const c = selectionCentre(), f = p => axis === 0 ? [r6(2 * c[0] - p[0]), p[1]] : [p[0], r6(2 * c[1] - p[1])];
      turned(() => {
        for (const p of selectedPads()) mirrorPadWithStack(p, f, axis);
        for (const s of selectedShapes()) {
          if (s.points) {
            if (s.arc?.kind === "arc") { s.arc = A.transformArc(s.arc, f, axis === 0 ? 0 : 180, true); s.points = A.arcProjection(s.arc, 5); }
            else s.points = s.points.map(f);
          } else [s.x, s.y] = f([s.x, s.y]);
        }
      });
    }
    function duplicateSelection() {
      if (!selection.pads.size && !selection.shapes.size) return;
      const pads = selectedPads().map(clone), shapes = selectedShapes().map(clone), off = Math.max(grid * 4, .5);
      let n = nextNumber(fp().pads);
      change(() => {
        const p0 = fp().pads.length, s0 = fp().shapes.length;
        for (const p of pads) { movePadWithStack(p, off, off); p.number = n; n = incrementNumber(n); p.nativeId = A.id(); p.nativeIdOwner = draft.id; delete p.id; fp().pads.push(p); }
        for (const s of shapes) { moveShape(s, off, off); fp().shapes.push(s); }
        selection = {pads: new Set(pads.map((_, i) => p0 + i)), shapes: new Set(shapes.map((_, i) => s0 + i))};
      });
    }
    function deleteSelection() {
      if (!selection.pads.size && !selection.shapes.size) return;
      change(() => {
        fp().pads = fp().pads.filter((_, i) => !selection.pads.has(i));
        fp().shapes = fp().shapes.filter((_, i) => !selection.shapes.has(i));
      }, false);
    }
    function createArray() {
      const pads = previewArray();
      if (!pads.length) return;
      const replace = selection.pads.size === 1;
      change(() => {
        if (replace) fp().pads.splice([...selection.pads][0], 1);
        const p0 = fp().pads.length;
        for (const [i, pad] of pads.entries()) {
          if (i > 0 || !replace) { pad.nativeId = A.id(); pad.nativeIdOwner = draft.id; delete pad.id; }
          fp().pads.push(pad);
        }
        selection = {pads: new Set(pads.map((_, i) => p0 + i)), shapes: new Set()};
      });
      hint.textContent = WaffleI18n.plural(pads.length, "pad") + " created.";
      setTool("select");
    }

    // ---------------- properties panel
    const field = ui.propertyFields(() => grid), section = inspectorSection;
    const rowBox = (parent, cls = "fe-pair") => makeRowBox(el, parent, cls);
    function padFields(parent, pads, apply, {isTemplate = false} = {}) {
      const same = k => sameProp(pads, k);
      const set = (k, v) => apply(p => { if (v === undefined) delete p[k]; else p[k] = v; });
      if (pads.length === 1 && !isTemplate) field(parent, "Number", pads[0].number, v => set("number", String(v).trim()), {title: "Pad designator. Several pads may share a number (they join one net)."});
      const pos = rowBox(parent);
      field(pos, "X", same("x"), v => apply(p => movePadWithStack(p, v - (p.x || 0), 0)), {number: true});
      field(pos, "Y", same("y"), v => apply(p => movePadWithStack(p, 0, v - (p.y || 0))), {number: true});
      const size = rowBox(parent);
      const setSize = (k, v) => apply(p => { p[k] = v; const top = p.padStack?.Top; if (top && !noLand(top)) top[k] = v; });
      field(size, "Width", same("w"), v => setSize("w", v), {number: true, min: .001});
      field(size, "Height", same("h"), v => setSize("h", v), {number: true, min: .001});
      const hasHole = pads.every(p => p.drill > 0), smd = pads.every(p => !(p.drill > 0));
      const thPlated = hasHole && pads.every(p => p.plated !== false), npth = hasHole && pads.every(p => p.plated === false);
      field(parent, "Shape", same("shape") || "", v => v && apply(p => {
        p.shape = v;
        if (v === "custom" && (!Array.isArray(p.poly) || p.poly.length < 3))
          p.poly = [[-p.w / 2, -p.h / 2], [p.w / 2, -p.h / 2], [p.w / 2, p.h / 2], [-p.w / 4, p.h / 2], [-p.w / 2, p.h / 4]].map(q => q.map(r6));
        if (v !== "custom") delete p.poly;
        if (v !== "roundrect") delete p.roundrectRadiusRatio;
        syncTopStack(p);
      }), {values: [["", "—"], ...PAD_SHAPE_OPTIONS]});
      if (pads.every(p => p.shape === "roundrect")) {
        const curRatio = same("roundrectRadiusRatio");
        field(parent, "Corner radius %", curRatio != null ? r6(curRatio * 200) : r6(A.padCornerRatio(pads[0]) * 200),
          v => apply(p => { const r = r6(clamp(v / 200, 0, .5)); p.roundrectRadiusRatio = r; const top = p.padStack?.Top; if (top && !noLand(top)) top.roundrectRadiusRatio = r; }),
          {number: true, min: 0, unit: "%", title: "Corner radius as a percentage of half the shorter side (0–100%)."});
      }
      if (pads.length === 1 && pads[0].shape === "custom") {
        field(parent, "Polygon (x,y; …)", (pads[0].poly || []).map(q => q.join(",")).join("; "), v => {
          const pts = String(v).split(";").map(s => s.split(",").map(Number)).filter(q => q.length === 2 && q.every(Number.isFinite));
          if (pts.length < 3) { hint.textContent = "A custom pad needs at least three vertices."; return; }
          try { apply(p => updateCustomPadPolygon(p, pts)); }
          catch (err) { hint.textContent = err.message; }
        }, {title: "Pad outline relative to the pad centre, before rotation. Width and height bound it."});
        parent.append(ui.button("Recenter anchor", () => apply(p => recenterCustomPad(p)), "lib-mini", "quiet"));
      }
      field(parent, "Rotation °", same("angle") ?? (pads.length > 1 ? undefined : 0), v => set("angle", v), {number: true, unit: "deg"});
      field(parent, "Type", thPlated ? "th" : npth ? "npth" : smd ? "smd" : "", v => apply(p => {
        if (v === "th") { p.drill = p.drill > 0 ? p.drill : r6(Math.min(p.w, p.h) * .6); p.layer = "Multi"; p.plated = true; delete p.holeOnly; delete p.pasteExpansion; delete p.pasteApertures; }
        else if (v === "smd") { p.drill = 0; delete p.layer; delete p.plated; delete p.slotLength; delete p.slotAngle; delete p.holeOnly; delete p.stackMode; delete p.padStack; }
        else if (v === "npth") { p.drill = p.drill > 0 ? p.drill : r6(Math.min(p.w, p.h)); p.layer = "Multi"; p.plated = false; delete p.pasteExpansion; delete p.pasteApertures; }
      }), {values: [["", "—"], ["smd", "SMD"], ["th", "Through-hole (plated)"], ["npth", "Mounting hole / NPTH"]]});

      // Hole & Slot controls (plated and non-plated).
      if (hasHole) {
        field(parent, "Drill Ø", same("drill"), v => apply(p => {
          p.drill = v;
          if (p.slotLength != null && !(p.slotLength > v)) { delete p.slotLength; delete p.slotAngle; }
        }), {number: true, min: .01});
        const allPlated = pads.every(p => p.plated !== false), somePlated = pads.some(p => p.plated !== false);
        const platedBox = WaffleNavCommon.appendSwitchRow(parent, "Plated", allPlated, on => apply(p => {
          if (on) { p.plated = true; delete p.holeOnly; } else p.plated = false;
        }));
        platedBox.indeterminate = somePlated && !allPlated;
        parent.lastElementChild?.classList.add("fe-field");
        const allSlot = pads.every(p => p.slotLength > p.drill), allRound = pads.every(p => !(p.slotLength > p.drill));
        const shapeMode = allSlot ? "slot" : allRound ? "round" : "";
        const holeRow = el("div", null, "ui-prop-row fe-field"), seg = el("div", null, "ui-segmented");
        seg.setAttribute("role", "group"); seg.setAttribute("aria-label", "Hole shape");
        for (const [val, text] of [["round", "Round"], ["slot", "Slot"]]) {
          const b = el("button", text, "ui-segment"); b.type = "button"; b.value = val;
          b.setAttribute("aria-pressed", String(val === shapeMode));
          b.onclick = () => {
            if (val === shapeMode) return;
            const d = parent.ownerDocument || document;
            const scope = parent.closest?.(".ed-props, dialog") || parent.parentNode || d;
            const wasFocused = d.activeElement === b;
            apply(p => {
              if (val === "slot") {
                if (!(p.slotLength > p.drill)) setPadSlot(p, {enabled: true, drill: p.drill, slotLength: WafflePCBAppearance.defaultSlotLength(p), slotAngle: p.slotAngle || 0, plated: p.plated !== false});
              } else {
                setPadSlot(p, {enabled: false});
              }
            });
            if (wasFocused && !b.isConnected) {
              scope.querySelector?.(`[aria-label="Hole shape"] button[value="${val}"]`)?.focus?.({preventScroll: true});
            }
          };
          seg.append(b);
        }
        holeRow.append(el("span", "Hole shape"), seg);
        parent.append(holeRow);
        if (pads.some(p => p.slotLength > p.drill)) {
          const slotRow = rowBox(parent);
          const sameOf = fn => { const v = fn(pads[0]); return pads.every(p => fn(p) === v) ? v : undefined; };
          const slotLenOf = p => p.slotLength > p.drill ? p.slotLength : undefined;
          // Omit o.unit so propertyFields uses A.units.parse (accepting mm, mil, and in).
          field(slotRow, "Slot length", sameOf(slotLenOf), v => apply(p => {
            setPadSlot(p, v > p.drill ? {enabled: true, drill: p.drill, slotLength: v, slotAngle: p.slotAngle || 0, plated: p.plated !== false} : {enabled: false});
          }), {number: true, min: 0, title: "Total slot length (mm, mil, or in). Setting at or below drill diameter returns to a round hole."});
          const slotAngOf = p => p.slotLength > p.drill ? r6((((p.slotAngle || 0) % 360) + 360) % 360) : undefined;
          field(slotRow, "Slot angle °", sameOf(slotAngOf), v => apply(p => {
            if (p.slotLength > p.drill) setPadSlot(p, {enabled: true, drill: p.drill, slotLength: p.slotLength, slotAngle: v, plated: p.plated !== false});
          }), {number: true, unit: "deg", title: "Slot rotation relative to the pad (degrees clockwise)."});
        }
        // Full per-layer padstack editor (simple, tmb, full).
        const curMode = same("stackMode") || (pads.every(p => !p.stackMode) ? "simple" : "");
        const stackValues = [["simple", "Simple (same on all layers)"], ["tmb", "Top / Middle / Bottom"], ["full", "Full per-layer stack"]];
        field(parent, "Pad stack", curMode, v => v && apply(p => normalizePadStack(p, v, ctx.innerLayers?.())), {
          values: curMode === "" ? [["", "—"], ...stackValues] : stackValues,
          title: "Per-layer pad stack: shape, size, corner radius and offset per copper layer."
        });
        if (pads.length === 1 && pads[0].padStack && pads[0].stackMode && pads[0].stackMode !== "simple") {
          const p0 = pads[0], stackBox = rowBox(parent, "fe-stack-list");
          for (const lk of padStackLayers(p0)) {
            const st = p0.padStack[lk], [ox, oy] = padStackOffset(p0, lk);
            const grp = rowBox(stackBox, "fe-stack-item"), head = rowBox(grp, "fe-stack-head");
            head.append(el("span", lk, "fe-stack-name"));
            if (p0.stackMode === "full" && /^Inner \d+$/.test(lk))
              head.append(ui.button("Remove", () => apply(p => { delete p.padStack[lk]; }), "lib-mini", "quiet"));
            field(grp, "Shape", normalizeShapeName(st.shape), v => apply(p => setPadStackLayer(p, lk, {shape: v})), {values: PAD_SHAPE_OPTIONS});
            const wh = rowBox(grp);
            field(wh, "W", st.w, v => apply(p => setPadStackLayer(p, lk, {w: v})), {number: true, min: .01});
            field(wh, "H", st.h, v => apply(p => setPadStackLayer(p, lk, {h: v})), {number: true, min: .01});
            const off = rowBox(grp);
            field(off, "Off X", ox, v => apply(p => setPadStackLayer(p, lk, {offsetX: v})), {number: true});
            field(off, "Off Y", oy, v => apply(p => setPadStackLayer(p, lk, {offsetY: v})), {number: true});
            if (normalizeShapeName(st.shape) === "roundrect") {
              field(grp, "Corner %", r6((st.roundrectRadiusRatio ?? A.padCornerRatio(p0)) * 200),
                v => apply(p => setPadStackLayer(p, lk, {roundrectRadiusRatio: clamp(v / 200, 0, .5)})), {number: true, min: 0, unit: "%"});
            }
          }
          if (p0.stackMode === "full") {
            rowBox(parent, "fe-inline-actions").append(ui.button("+ Inner layer", () => apply(p => {
              const nums = Object.keys(p.padStack || {}).map(k => /^Inner (\d+)$/.exec(k)?.[1]).filter(Boolean).map(Number);
              setPadStackLayer(p, "Inner " + (nums.length ? Math.max(...nums) + 1 : 1), {w: p.w, h: p.h, shape: p.shape});
            }), "lib-mini", "quiet"));
          }
        }
      } else if (smd) {
        field(parent, "Layer", same("layer") || "Top", v => set("layer", v === "Top" ? undefined : v), {values: [["Top", "Top"], ["Bottom", "Bottom"]]});
      }

      // Solder mask & paste mask controls.
      const exp = rowBox(parent);
      field(exp, "Mask ±", same("maskExpansion"), v => set("maskExpansion", v), {number: true, optional: true, placeholder: "rule", title: "Solder mask expansion override. Blank uses the design rule."});
      if (!hasHole) field(exp, "Paste ±", same("pasteExpansion"), v => set("pasteExpansion", v), {number: true, optional: true, placeholder: "rule", title: "Paste mask expansion override (negative shrinks). Blank uses the design rule."});
      const tentRow = rowBox(parent);
      field(tentRow, "Tent top", pads.every(p => p.tent?.top === true), v => apply(p => setPadMaskControl(p, {tent: {top: v, bottom: !!p.tent?.bottom}})), {check: true});
      field(tentRow, "Tent bot", pads.every(p => p.tent?.bottom === true), v => apply(p => setPadMaskControl(p, {tent: {top: !!p.tent?.top, bottom: v}})), {check: true});
      if (!hasHole) field(parent, "Paste enabled", pads.every(p => !p.noPaste), v => apply(p => setPadMaskControl(p, {noPaste: !v})), {check: true});
      field(parent, "Thermal / exposed pad", pads.every(p => p.thermal), v => set("thermal", v ? true : undefined), {check: true, title: "Marks an exposed thermal pad: segmented paste and thermal vias are expected."});

      // Explicit paste window / aperture controls on single SMD pad.
      if (!isTemplate && pads.length === 1 && !hasHole) {
        const p0 = pads[0], aps = p0.pasteApertures || [];
        const ps = section(parent, "Paste windows (" + aps.length + ")");
        const gridState = {cols: Math.max(2, Math.round(p0.w / 1.4)), rows: Math.max(2, Math.round(p0.h / 1.4)), coverage: 65};
        const gp = rowBox(ps, "fe-pair");
        field(gp, "Cols", gridState.cols, v => { gridState.cols = Math.max(1, Math.round(v)); }, {number: true, min: 1, integer: true, unit: ""});
        field(gp, "Rows", gridState.rows, v => { gridState.rows = Math.max(1, Math.round(v)); }, {number: true, min: 1, integer: true, unit: ""});
        field(ps, "Area", gridState.coverage, v => { gridState.coverage = clamp(v, 5, 100); }, {number: true, min: 5, unit: "%"});
        const acts = rowBox(ps, "fe-inline-actions");
        acts.append(
          ui.button("Generate grid", () => apply(p => setPadMaskControl(p, {pasteApertures: generatePasteWindows(p, {cols: gridState.cols, rows: gridState.rows, coverage: gridState.coverage / 100}).apertures})), "lib-mini"),
          ui.button("Draw window", () => { pasteTargetPad = [...selection.pads][0]; setTool("pasteWindow"); }, "lib-mini", "quiet")
        );
        if (aps.length) {
          acts.append(ui.button("Clear", () => apply(p => setPadMaskControl(p, {pasteApertures: []})), "lib-mini", "quiet"));
          const list = rowBox(ps, "fe-paste-list");
          aps.slice(0, 16).forEach((ap, idx) => {
            rowBox(list, "fe-paste-row").append(
              el("span", `#${idx + 1} (${ap.x}, ${ap.y}) ${ap.w}×${ap.h}`, "fe-note"),
              ui.button("Remove", () => apply(p => { const next = [...(p.pasteApertures || [])]; next.splice(idx, 1); setPadMaskControl(p, {pasteApertures: next}); }), "lib-mini", "quiet")
            );
          });
          if (aps.length > 16) list.append(el("p", "+" + WaffleI18n.plural(aps.length - 16, "more window"), "fe-note"));
        }
      }
    }

    function renderProps() {
      props.replaceChildren();
      const pads = selectedPads(), shapes = selectedShapes();
      if (tool === "array") {
        const s = section(props, "Pad array");
        const a = arraySpec, up = () => stage.render();
        field(s, "Type", a.type, v => { a.type = v; renderProps(); up(); }, {values: [["linear", "Linear"], ["circular", "Circular"], ["grid", "Grid"]]});
        if (a.type === "linear") { field(s, "Count", a.count, v => { a.count = v; up(); }, {number: true, min: 1, unit: "ea", integer: true}); const pr = rowBox(s); field(pr, "Pitch X", a.dx, v => { a.dx = v; up(); }, {number: true}); field(pr, "Pitch Y", a.dy, v => { a.dy = v; up(); }, {number: true}); }
        if (a.type === "circular") { field(s, "Count", a.count, v => { a.count = v; up(); }, {number: true, min: 1, unit: "ea", integer: true}); field(s, "Radius", a.radius, v => { a.radius = v; up(); }, {number: true, min: .01}); const pr = rowBox(s); field(pr, "Start °", a.startAngle, v => { a.startAngle = v; up(); }, {number: true, unit: "deg"}); field(pr, "Sweep °", a.sweep, v => { a.sweep = v; up(); }, {number: true, unit: "deg"}); field(s, "Rotate pads", a.rotate, v => { a.rotate = v; up(); }, {check: true}); }
        if (a.type === "grid") {
          const pr = rowBox(s); field(pr, "Rows", a.rows, v => { a.rows = v; up(); }, {number: true, min: 1, unit: "ea", integer: true}); field(pr, "Columns", a.cols, v => { a.cols = v; up(); }, {number: true, min: 1, unit: "ea", integer: true});
          const pq = rowBox(s); field(pq, "Pitch X", a.pitchX, v => { a.pitchX = v; up(); }, {number: true}); field(pq, "Pitch Y", a.pitchY, v => { a.pitchY = v; up(); }, {number: true});
          field(s, "Numbering", a.order, v => { a.order = v; up(); }, {values: [["rows", "Across rows"], ["columns", "Down columns"], ["snake", "Snake (zig-zag)"], ["alpha", "BGA style (A1, A2… B1)"]]});
        }
        const pr = rowBox(s);
        field(pr, "First number", a.start, v => { a.start = String(v); up(); }); field(pr, "Step", a.step, v => { a.step = Math.round(v) || 1; up(); }, {number: true, unit: "", integer: true});
        const note = el("p", selectedPads()[0] ? "Template: pad " + selectedPads()[0].number + " (replaced by the array)." : "Template: the pad tool settings below.", "fe-note");
        note.append(...shortcutText(" Press {enter} to create.")); s.append(note);
        const go = ui.button("Create array", createArray, "lib-primary"); s.append(go);
        if (!selectedPads()[0]) { const t = section(props, "Pad template"); padFields(t, [template], fn => { fn(template); renderProps(); stage.render(); }, {isTemplate: true}); }
        return;
      }
      if (tool === "renumber") {
        const s = section(props, "Renumber by clicking");
        field(s, "Start at", renumberState.start, v => { renumberState.start = String(v); renumberState.order = []; setTool("renumber"); });
        s.append(el("p", "Click pads in the order you want them numbered. Already-clicked pads keep their new number; the checks below flag duplicates left behind.", "fe-note"));
        s.append(ui.button("Auto-number counter-clockwise from pin 1", () => change(() => autoNumber()), "lib-mini"));
        return;
      }
      if (tool === "pad" || tool === "customPad") {
        const s = section(props, tool === "customPad" ? "New custom pad" : "New pad");
        field(s, "Number", template.number, v => { template.number = String(v); });
        padFields(s, [template], fn => { fn(template); renderProps(); stage.render(); }, {isTemplate: true});
        return;
      }
      if (pads.length) {
        const s = section(props, pads.length === 1 ? "Pad " + pads[0].number : pads.length + " pads");
        padFields(s, pads, fn => change(() => pads.forEach(p => fn(p))));
        if (pads.length > 1) {
          const n = section(props, "Numbering");
          n.append(ui.button("Renumber selection in click order…", () => setTool("renumber"), "lib-mini"));
          n.append(ui.button("Number left→right, top→bottom", () => change(() => { const order = [...selection.pads].sort((i, j) => fp().pads[i].y - fp().pads[j].y || fp().pads[i].x - fp().pads[j].x); renumber(fp().pads, order, {start: fp().pads[order[0]].number}); }), "lib-mini"));
        }
      }
      const renderKeepoutRestrictions = (parent, list) => WaffleNavCommon.renderKeepoutRestrictions(
        parent,
        list,
        (key, on) => change(() => WafflePCBAppearance.toggleKeepoutBit(list, key, on)),
        {doc: parent.ownerDocument, rowClass: "fe-field"}
      );
      if (shapes.length === 1) {
        const sh = shapes[0], isArc = sh.arc?.kind === "arc";
        const s = section(props, isArc ? "Arc" : {path: sh.closed ? (sh.fill ? "Filled polygon" : "Polygon") : "Line", circle: "Circle", text: "Text"}[sh.kind] || "Shape");
        field(s, "Layer", layerKey(sh), v => change(() => {
          const keep = {kind: sh.kind};
          for (const k of ["style", "layer", "width", "keepout"]) delete sh[k];
          Object.assign(sh, layerShape(v), keep);
          if (sh.kind === "text" && v === "silk") sh.layer = "Silk";
        }), {values: Object.entries(LAYERS).map(([k, l]) => [k, l.title])});
        if (sh.kind !== "text") field(s, "Line width", sh.width ?? "", v => change(() => { sh.width = v; }), {number: true, min: 0});
        if (isArc) {
          const ac = rowBox(s);
          field(ac, "Centre X", sh.arc.c[0], v => change(() => { sh.arc.c[0] = v; sh.points = A.arcProjection(sh.arc, 5); }), {number: true});
          field(ac, "Centre Y", sh.arc.c[1], v => change(() => { sh.arc.c[1] = v; sh.points = A.arcProjection(sh.arc, 5); }), {number: true});
          field(s, "Radius", sh.arc.r, v => change(() => { sh.arc.r = v; sh.points = A.arcProjection(sh.arc, 5); }), {number: true, min: .001});
          const aa = rowBox(s);
          field(aa, "Start °", sh.arc.start, v => change(() => { sh.arc.start = v; sh.points = A.arcProjection(sh.arc, 5); }), {number: true, unit: "deg"});
          field(aa, "End °", sh.arc.end, v => change(() => { sh.arc.end = v; sh.points = A.arcProjection(sh.arc, 5); }), {number: true, unit: "deg"});
          field(s, "Counter-clockwise", !!sh.arc.ccw, v => change(() => { sh.arc.ccw = !!v; sh.points = A.arcProjection(sh.arc, 5); }), {check: true});
        }
        if (sh.kind === "circle") { field(s, "Radius", sh.r, v => change(() => { sh.r = v; }), {number: true, min: .001}); field(s, "Filled", sh.fill, v => change(() => { sh.fill = v || undefined; }), {check: true}); }
        if (sh.kind === "path" && !isArc) field(s, "Closed / filled", sh.closed ? (sh.fill ? "fill" : "closed") : "open", v => change(() => { sh.closed = v !== "open" || undefined; sh.fill = v === "fill" || undefined; }), {values: [["open", "Open polyline"], ["closed", "Closed outline"], ["fill", "Filled region"]]});
        if (sh.kind === "text") {
          const special = field(s, "Text", sh.text, v => change(() => { sh.text = v; }));
          special.setAttribute("list", "fe-special");
          const dl = el("datalist"); dl.id = "fe-special"; for (const v of [".Designator", ".Comment"]) dl.append(new Option(v, v)); s.append(dl);
          const pr = rowBox(s);
          field(pr, "Height", sh.size ?? .8, v => change(() => { sh.size = v; }), {number: true, min: .05}); field(pr, "Rotation °", sh.angle ?? 0, v => change(() => { sh.angle = v; }), {number: true, unit: "deg"});
          field(s, "Align", sh.align || "left", v => change(() => { sh.align = v; }), {values: ["left", "center", "right"]});
        }
        if (WaffleLayers.isKeepout(sh)) renderKeepoutRestrictions(s, [sh]);
      } else if (shapes.length > 1) {
        const s = section(props, shapes.length + " shapes");
        field(s, "Layer", "", v => v && change(() => shapes.forEach(sh => { for (const k of ["style", "layer", "width", "keepout"]) delete sh[k]; Object.assign(sh, layerShape(v)); })), {values: [["", "—"], ...Object.entries(LAYERS).map(([k, l]) => [k, l.title])]});
        if (shapes.every(WaffleLayers.isKeepout)) renderKeepoutRestrictions(s, shapes);
      }
      if (!pads.length && !shapes.length) footprintProps();
      else if (!pads.length) quickAddSection();
    }

    function autoNumber() {
      const pads = fp().pads.map((p, i) => [p, i]).filter(([p]) => !p.thermalVia && !p.thermal);
      if (!pads.length) return;
      const c = A.bounds(pads.map(([p]) => [p.x, p.y])), cx = (c[0] + c[2]) / 2, cy = (c[1] + c[3]) / 2;
      const ang = p => Math.atan2(-(p.y - cy), p.x - cx);
      const first = pads.reduce((b, q) => (q[0].x < b[0].x - 1e-6 || (Math.abs(q[0].x - b[0].x) < 1e-6 && q[0].y < b[0].y)) ? q : b);
      const a0 = ang(first[0]), rel = p => (ang(p) - a0 + 4 * Math.PI) % (2 * Math.PI);
      const order = pads.sort((a, b) => rel(a[0]) - rel(b[0])).map(([, i]) => i);
      renumber(fp().pads, order, {start: renumberState?.start || "1"});
    }

    function footprintProps() {
      const s = section(props, "Footprint");
      // A long name ends in an ellipsis in the 320 px inspector, its full text the tooltip.
      field(s, "Name", fp().name || draft.name, v => change(() => { fp().name = String(v).trim(); if (isNew || draft.name === "New footprint") draft.name = fp().name; heading(); })).title = fp().name || draft.name;
      field(s, "Component name", draft.name, v => change(() => { draft.name = String(v).trim(); }));
      field(s, "Prefix", draft.prefix || "U", v => change(() => { draft.prefix = String(v).trim(); }));
      field(s, "Value", draft.value || "", v => change(() => { draft.value = v; }));
      const S = globalThis.WaffleLibraryStore;
      field(s, "Lifecycle", S?.lifecycleOf ? S.lifecycleOf(draft) : (draft.state || "draft"), v => change(() => { draft.state = v; }), {values: lifecycleOptions()});

      // Multi-body 3D section (supports extruded + STEP bodies + legacy model3d).
      const bodies = listBodies3d(fp()), K = globalThis.WaffleUIKit;
      const addExtruded = () => {
        const ring = defaultEnvelopeRing(fp()), box = A.bounds(ring);
        const nb = createExtrudedBody({
          identifier: "Body " + (bodies.length + 1),
          at: [(box[0] + box[2]) / 2, (box[1] + box[3]) / 2],
          rings: [ring],
          height: fp().height || 1.5
        });
        change(() => { selectedBody = addBody3d(fp(), nb); });
      };
      const bSec = section(props, "3D bodies", [K.count(bodies.length), K.menuButton("Add", [
        {label: "Extruded body", run: addExtruded},
        {label: "STEP model…", run: () => { stepReplaceIndex = -1; stepInput.value = ""; stepInput.click(); }}
      ])]);
      field(bSec, "Default height", fp().height ?? "", v => change(() => { if (v == null) delete fp().height; else fp().height = v; }), {number: true, optional: true, min: 0, unit: "mm", title: "Used when no explicit 3D body is defined."});
      const stepInput = el("input"); stepInput.type = "file"; stepInput.accept = ".step,.stp,.STEP,.STP"; stepInput.hidden = true;
      let stepReplaceIndex = -1;
      const stepNote = el("p", null, "fe-note"); // reading a STEP model, or why it failed
      stepInput.onchange = async () => {
        const f = stepInput.files?.[0]; if (!f) return;
        if (f.size > 32 * 1048576) { stepNote.textContent = "That STEP model is larger than 32 MB."; return; }
        const request = ++stepRequest;
        try {
          stepNote.textContent = "Reading " + f.name + "…";
          const lazy = globalThis.WaffleLazy, client = await lazy.need("WaffleTranslatorClient");
          const r = await client.import([await client.open(f)], {translator: "step"});
          const reader = await lazy.need("WaffleSTEPImport");
          if (!dlg.open || request !== stepRequest) return;
          const text = new TextDecoder().decode(r.provenance.files[0].bytes);
          reader.remember(text, r.provenance.mechanical.mesh);
          stepTranslation = {text, result: r};
          const bbox = r.provenance.mechanical.mesh?.bbox;
          const ring = bbox ? [[bbox[0], -bbox[4]], [bbox[3], -bbox[4]], [bbox[3], -bbox[1]], [bbox[0], -bbox[1]]].map(q => q.map(r6)) : defaultEnvelopeRing(fp());
          change(() => {
            if (stepReplaceIndex >= 0 && stepReplaceIndex < listBodies3d(fp()).length) {
              updateBody3d(fp(), stepReplaceIndex, {modelAsset: {id: A.id(), file: f.name, stepText: text}, rings: [ring]});
              selectedBody = stepReplaceIndex;
            } else {
              const {body: nb, model} = createStepBody({file: f.name, stepText: text, rings: [ring], height: bbox ? Math.max(.1, bbox[5] - bbox[2]) : (fp().height || 2)});
              selectedBody = addBody3d(fp(), nb, model);
            }
          });
        } catch (e) { if (request === stepRequest) stepNote.textContent = e.message; }
      };
      bSec.append(stepInput, stepNote);
      if (!bodies.length) bSec.append(K.empty({title: "No 3D bodies yet", text: "Add an extruded body or embed one or more STEP models."}));

      if (bodies.length) {
        selectedBody = clamp(selectedBody, 0, bodies.length - 1);
        const projectId = ctx.project?.id || WaffleNavHost.project()?.id || "";
        const isScaled = body => Array.isArray(body.scale) && body.scale.some(v => Math.abs((+v || 1) - 1) > 1e-6);
        const linkOf = entry => WafflePartBody.linkOf(entry.asset);
        const unmapped = link => !!link && !WaffleKiCadModels.known(link, projectId);
        const listEl = rowBox(bSec, "ui-list fe-body-list");
        listEl.setAttribute("role", "listbox"); listEl.setAttribute("aria-label", "3D bodies");
        bodies.forEach((entry, idx) => {
          const row = el("button", null, "ui-row");
          row.type = "button"; row.setAttribute("role", "option"); row.setAttribute("aria-selected", String(idx === selectedBody));
          if (entry.body.hidden) row.dataset.hidden = "true";
          const sw = el("span", null, "fe-swatch"); sw.style.setProperty("--swatch", bgrToHex(entry.body.color));
          const txt = el("span", null, "ui-row-text"); txt.append(el("span", entry.body.identifier || ("Body " + (idx + 1)), "ui-row-title"));
          const meta = el("span", null, "ui-row-meta fe-body-meta");
          if (entry.body.hidden) meta.append(K.badge("Hidden"));
          if (isScaled(entry.body)) meta.append(K.badge("Scaled"));
          if (unmapped(linkOf(entry))) meta.append(K.badge("Folder not set", "warning"));
          meta.append(el("span", entry.body.type === "step" ? "STEP" : `${r6(entry.body.maxZ - entry.body.minZ)} mm`));
          row.append(sw, txt, meta);
          row.onclick = () => { selectedBody = idx; renderProps(); };
          listEl.append(row);
        });
        const cur = bodies[selectedBody];
        if (cur) {
          const b = cur.body, upd = patch => change(() => updateBody3d(fp(), selectedBody, patch));
          field(bSec, "Name", b.identifier, v => upd({identifier: v}));
          field(bSec, "Side", b.side, v => upd({side: v}), {values: [["Top", "Top"], ["Bottom", "Bottom"]]});
          if (b.type === "extruded") {
            const wh = rowBox(bSec);
            field(wh, "Width", cur.w, v => upd({w: v}), {number: true, min: .05});
            field(wh, "Depth", cur.h, v => upd({h: v}), {number: true, min: .05});
            const zRow = rowBox(bSec);
            field(zRow, "Standoff", b.minZ, v => upd({minZ: v}), {number: true});
            field(zRow, "Height", r6(b.maxZ - b.minZ), v => upd({height: v}), {number: true, min: .05});
            const off = rowBox(bSec);
            field(off, "Off X", b.at[0], v => upd({x: v}), {number: true});
            field(off, "Off Y", b.at[1], v => upd({y: v}), {number: true});
          } else {
            const link = linkOf(cur);
            bSec.append(el("p", (link || cur.file || "STEP") + (cur.stepText ? " · " + Math.round(cur.stepText.length / 1024) + " KB" : ""), "fe-note"));
            if (unmapped(link)) bSec.append(K.notice({tone: "warning", text: "No KiCad 3D model folder is set for this path.",
              actions: [K.button("Choose folder…", {variant: "quiet", size: "sm", run: async () => {
                const UI = await globalThis.WaffleLazy.need("WaffleLibrarySourcesUI");
                const md = await UI.modelFolders();
                md?.addEventListener?.("close", () => { if (dlg.open) renderProps(); }, {once: true});
              }})]}));
            bSec.append(K.propRow("Visible", K.switchRow("Visible", {checked: !b.hidden, hideLabel: true, onChange: on => upd({hidden: !on})})));
            field(bSec, "Off X", b.at[0], v => upd({x: v}), {number: true});
            field(bSec, "Off Y", b.at[1], v => upd({y: v}), {number: true});
            field(bSec, "Off Z", b.dz, v => upd({dz: v}), {number: true});
            ["X", "Y", "Z"].forEach((ax, i) => field(bSec, "Rot " + ax, b.rotation[i] ?? 0, v => {
              const next = [...b.rotation]; next[i] = v; upd({rotation: next});
            }, {number: true, unit: "°"}));
            if (isScaled(b)) ["X", "Y", "Z"].forEach((ax, i) => field(bSec, "Scale " + ax, b.scale[i] ?? 1, v => {
              const next = [...(b.scale || [1, 1, 1])]; next[i] = Math.max(.001, v); upd({scale: next});
            }, {number: true, min: .001}));
          }
          const colorInput = el("input", null, "ui-color-well");
          colorInput.type = "color"; colorInput.value = bgrToHex(b.color); colorInput.setAttribute("aria-label", "3D body colour");
          colorInput.onchange = () => upd({hexColor: colorInput.value});
          const colorRow = el("label", null, "ui-prop-row fe-field");
          colorRow.append(el("span", "Colour"), colorInput); bSec.append(colorRow);
          field(bSec, "Opacity", Math.round((b.opacity ?? 1) * 100), v => upd({opacity: clamp(v / 100, .1, 1)}), {number: true, min: 10, unit: "%"});
          const rowActs = rowBox(bSec, "fe-inline-actions");
          if (b.type === "step") rowActs.append(ui.button("Replace STEP…", () => { stepReplaceIndex = selectedBody; stepInput.value = ""; stepInput.click(); }, "lib-mini", "quiet"));
          rowActs.append(ui.button("Remove body", () => change(() => { removeBody3d(fp(), selectedBody); selectedBody = Math.max(0, selectedBody - 1); }), "lib-mini", "danger"));
        }
      }
      quickAddSection();
    }

    function quickAddSection() {
      const K = globalThis.WaffleUIKit, list = el("div", null, "ed-quick");
      section(props, "Quick add").append(list);
      const quick = (label, make) => { const b = K.button(label, {size: "sm", run: () => quickAdd(make)}); b.dataset.quickAdd = make.name; list.append(b); };
      quick("Courtyard from pads and body (+0.25 mm)", function courtyard() { return addCourtyard(.25); });
      quick("Silk outline around pads", function silk() { return addSilk(); });
      quick("Designator text on silk", function designator() { return addDesignator(); });
      if (fp().wizard && ctx.reopenWizard) list.append(K.button("Re-open in IPC wizard…", {size: "sm", run: async () => {
        if (!await hist.settle() || ctx.currentDraft?.() === false) return;
        // Discard uses the original definition. A clean or saved draft may
        // still need changes from the symbol editor before the wizard opens.
        const def = reconcile(ctx, dlg.unsaved() ? ctx.def : build(), hint);
        if (!def) return;
        dlg.close();
        ctx.reopenWizard(def);
      }}));
    }
    function quickAdd(make) {
      let added = [];
      change(() => { added = make() || []; });
      if (!added.length) { hint.textContent = "Add pads first."; return; }
      selection = {pads: new Set(), shapes: new Set(added.map(x => fp().shapes.indexOf(x)).filter(i => i >= 0))};
      refresh();
      reveal(added);
    }
    function reveal(shapes) {
      const corners = list => list.flatMap(x => { const r = shapeBox(x); return r ? [[r[0], r[1]], [r[2], r[3]]] : []; });
      const r = canvas.getBoundingClientRect(), seen = b => {
        const a = stage.toScreen([b[0], b[1]]), z = stage.toScreen([b[2], b[3]]);
        return Math.min(a[0], z[0]) >= 0 && Math.min(a[1], z[1]) >= 0 && Math.max(a[0], z[0]) <= r.width && Math.max(a[1], z[1]) <= r.height;
      };
      const mine = A.bounds(corners(shapes));
      if (!mine || !r.width || seen(mine)) return;
      const pads = fp().pads.map(padRectOf).flatMap(b => [[b[0], b[1]], [b[2], b[3]]]);
      const all = A.bounds([...pads, ...corners(fp().shapes)]);
      const a = stage.toScreen([all[0], all[1]]), z = stage.toScreen([all[2], all[3]]);
      const f = Math.min(1, .85 * r.width / Math.max(1, Math.abs(z[0] - a[0])), .85 * r.height / Math.max(1, Math.abs(z[1] - a[1])));
      stage.zoom(f, [(a[0] + z[0]) / 2, (a[1] + z[1]) / 2]);
      const p = stage.toScreen([(all[0] + all[2]) / 2, (all[1] + all[3]) / 2]);
      stage.pan(Math.round(r.width / 2 - p[0]), Math.round(r.height / 2 - p[1]));
    }
    function addDesignator() {
      const b = extents(), court = fp().shapes.filter(s => layerKey(s) === "courtyard").map(shapeBox).filter(Boolean);
      const top = Math.min(b[1], ...court.map(c => c[1])), size = r6(Math.max(.5, Math.min(1, (b[2] - b[0]) * .3)));
      const t = {kind: "text", text: ".Designator", x: r6((b[0] + b[2]) / 2), y: 0, size, align: "center", layer: "Silk"};
      let ink = null; try { ink = globalThis.WafflePCBText?.paintBox(t); } catch {}
      t.y = r6(top - .2 - (ink?.length === 4 && Number.isFinite(ink[3]) ? ink[3] : shapeBox(t)[3]));
      fp().shapes.push(t);
      return [t];
    }
    function extents() {
      const pts = [];
      for (const p of fp().pads) { const r = padRectOf(p); pts.push([r[0], r[1]], [r[2], r[3]]); }
      for (const s of fp().shapes) { if (layerKey(s) === "courtyard") continue; const r = shapeBox(s); if (r) pts.push([r[0], r[1]], [r[2], r[3]]); }
      return A.bounds(pts) || [-1, -1, 1, 1];
    }
    function addCourtyard(excess) {
      fp().shapes = fp().shapes.filter(s => layerKey(s) !== "courtyard");
      const b = extents(), up = v => Math.ceil(v / .05 - 1e-9) * .05;
      const c = [-up(-b[0] + excess), -up(-b[1] + excess), up(b[2] + excess), up(b[3] + excess)].map(r6);
      const s = {kind: "path", closed: true, points: [[c[0], c[1]], [c[2], c[1]], [c[2], c[3]], [c[0], c[3]]], ...layerShape("courtyard")};
      fp().shapes.push(s);
      return [s];
    }
    function addSilk() {
      const pads = fp().pads;
      if (!pads.length) return [];
      const bodyShapes = fp().shapes.filter(s => ["assembly", "body"].includes(layerKey(s)));
      const b = bodyShapes.length ? A.bounds(bodyShapes.flatMap(s => { const r = shapeBox(s); return r ? [[r[0], r[1]], [r[2], r[3]]] : []; })) : null;
      const W = WaffleFootprintWizard, grow = (W.SILK_GAP ?? .2) + (W.SILK_W ?? .18);
      const padBounds = () => { const r = pads.map(padRectOf); return [Math.min(...r.map(x => x[0])) - grow, Math.min(...r.map(x => x[1])) - grow, Math.max(...r.map(x => x[2])) + grow, Math.max(...r.map(x => x[3])) + grow].map(r6); };
      let out = W.silkOutline(b || padBounds(), pads, {});
      if (!out.length && b) out = W.silkOutline(padBounds(), pads, {});
      fp().shapes.push(...out);
      return out;
    }

    // ---------------- checks
    function renderChecks() {
      const k = globalThis.WaffleUIKit;
      const {summary, tone} = checkSummary(issues);
      const pads = fp().pads.filter(p => !p.thermalVia).length, bodiesCount = listBodies3d(fp()).length;
      const stats = WaffleI18n.plural(pads, "pad") + " · " + WaffleI18n.plural(fp().shapes.length, "shape") + (bodiesCount ? " · " + bodiesCount + " 3D " + (bodiesCount === 1 ? "body" : "bodies") : fp().height ? " · " + fp().height + " mm tall" : "");
      renderChecksSection(checks, {
        items: issues, summary, tone, stats, listLabel: "Footprint checks", ui, el,
        actions: k ? [k.button(showIssues ? "Hide markers" : "Show markers", {variant: "quiet", size: "sm", run: () => { showIssues = !showIssues; renderChecks(); stage.render(); }})] : [],
        onSelect: x => { if (x.pads?.length) { selection = {pads: new Set(x.pads), shapes: new Set()}; renderProps(); } stage.render(); }
      });
    }
    let checkTimer = 0;
    function runChecks() { checkTimer = 0; issues = WaffleLibrary.checkFootprint(fp()); renderChecks(); stage.render(); }
    const heading = () => frame.setTitle(fp().name || draft.name);
    function refresh() {
      clearTimeout(checkTimer);
      if (fp().pads.length < 300) issues = WaffleLibrary.checkFootprint(fp());
      else checkTimer = setTimeout(runChecks, 120);
      heading();
      hist.refreshSaveButton(saveButton);
      syncPlaceButton(placeButton, isObsolete(draft));
      invalidate3D();
      rebuildLayerToggles();
      rebuildActiveLayers();
      renderProps(); renderChecks(); stage.render(); paint3D();
    }
    function build() {
      const def = clone(draft);
      if (!def.footprint.name) def.footprint.name = def.name;
      def.footprint.pads = def.footprint.pads.map(p => { const q = {...p}; for (const k of Object.keys(q)) if (q[k] === undefined) delete q[k]; q.number = String(q.number ?? ""); return q; });
      globalThis.WaffleLibraryStore?.syncActiveFootprint?.(def);
      return def;
    }
    function save(place) {
      const def = build();
      if (!saveEditor(ctx, def, place, hint)) return false;
      hist.markSaved();
      dlg.close();
      if (stepTranslation && (def.footprint.model3d?.stepText === stepTranslation.text || def.footprint.bodyModels?.some(m => m.stepText === stepTranslation.text)))
        globalThis.WaffleNavHost?.showImportReport?.(stepTranslation.result, [], [def.footprint.model3d?.file || def.footprint.bodyModels?.at(-1)?.file || "model.step"]);
    }
    ui.paletteSurface(dlg, "footprint", canvas, stage, {
      pins: () => fp().pads,
      select: i => { clearSelection(); selection.pads.add(i); refresh(); },
      hitAt: point => hit(point),
      insert(id, point) {
        if (!dlg.open) return;
        canvas.focus(); setTool(id);
        placeAt(snap(point).at, {});
        if (id === "pad") setTool("select");
      },
      commands: () => [
        ...undoCommands("footprint", "Footprint Editor", undo, redo, doUndo),
        {key: "cmd:footprint:toggle-3d", kind: "command", label: "Toggle 3D Preview", detail: "Footprint Editor", run: () => setViewMode(viewMode === "2d" ? "split" : "2d")}
      ]
    });
    // ResizeObserver for live 3D canvas repaint.
    if (globalThis.ResizeObserver) {
      const ro3d = new ResizeObserver(() => paint3D());
      ro3d.observe(pane3d);
      dlg.addEventListener("close", () => ro3d.disconnect(), {once: true});
    }
    heading();
    frame.show();
    setTool("select");
    refresh();
    stage.observe();
    canvas.focus();
    return dlg.editor = {
      dialog: dlg, draft, stage, setTool, setViewMode,
      select: (pads = [], shapes = []) => { selection = {pads: new Set(pads), shapes: new Set(shapes)}; refresh(); },
      change, save, issues: () => (issues = WaffleLibrary.checkFootprint(fp())),
      camera3D: () => cam3d, paint3D
    };
  }
  return Object.freeze({
    open, padArray, incrementNumber, nextNumber, renumber,
    LAYERS, VISIBILITY_LAYERS, layerShape, layerKey, layerVisibilityName, footprintLayerList,
    padContains, padRectOf, shapeDistance, shapeBox, moveShape, pointInPolygon,
    customPadFromPolygon, updateCustomPadPolygon, recenterCustomPad,
    PAD_SHAPES, PADSTACK_MODES, normalizePadStack, padStackLayers, padStackOffset, setPadStackLayer, movePadWithStack, placePadFromTemplate, rotatePadWithStack, mirrorPadWithStack,
    setPadSlot, slotGeometry,
    generatePasteWindows, pasteWindowFromRect, setPadMaskControl,
    arcFrom3Points, arcFromCenter, arcShape, filledPolygonShape,
    hexToBgr, bgrToHex, createExtrudedBody, createStepBody, listBodies3d, addBody3d, updateBody3d, removeBody3d,
    defaultCamera3D, build3DScene, project3DPoint, project3DScene, render3DPreview,
    _shared: Object.freeze({localPoint, tracePath, createHistory, lifecycleOptions, isObsolete, syncPlaceButton, saveEditor, renderChecksSection, checkSummary, sameProp, makeRowBox, inspectorSection, buildToolbar, editorFrame, abortDrag, bindEditorKeys, undoCommands})
  });
})();
