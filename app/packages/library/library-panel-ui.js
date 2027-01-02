"use strict";
// The Library panel's dialogs and dock: the UI kit the library editors share (dialog shell, zoomable preview stage),
// the panel's mount, the library file dialogs and the commands that open the editors and the wizard.
// The library core is library-panel.js (WaffleLibrary), which loads first; the MCP server and workers load only the core.
globalThis.WaffleLibraryPanelUI = (() => {
  const A = globalThis.Waffle;
  const {r6, SOURCES, PRESERVED_DEF_FIELDS, sourceStore, writeSources, sameSource, changedSource, storeSources, sameLibrary, sourceEntry, linksEntry, addComponent, libraryStatus,
    diffDefs, cachedValidate, facts, usage, duplicate, remove, updateParts, similar, search, replaceDef, saveToLibrary} = globalThis.WaffleLibrary;
  // ------------------------------------------------------------------ UI kit
  const mono = 'ui-monospace, "SFMono-Regular", Menlo, monospace';
  const ui = {
    mono,
    el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); },
    button(text, fn, cls, variant = "") {
      const b = ui.el("button", text, cls);
      b.type = "button"; if (fn) b.onclick = fn;
      // Filter and gate toggles are library chips, not buttons (docs/ui-library.md › Chips).
      if (b.classList.contains("lib-chip")) { b.classList.add("ui-chip"); return b; }
      const size = b.classList.contains("lib-mini") ? "sm" : undefined;
      if (globalThis.WaffleUI) return WaffleUI.button(b, variant, size);
      b.classList.add("ui-button");
      if (size) b.dataset.size = size;
      if (variant) b.dataset.variant = variant;
      return b;
    },
    shortcut(control, text, key, suffix) { WaffleNavCommon.shortcutTitle(control, text, key, suffix); return control; },
    editorKeys(group, keys) {
      group.replaceChildren(...keys.filter(([, key]) => key).map(([text, key]) => {
        const pair = ui.el("span", text + " ");
        pair.append(WaffleShortcut.render(key));
        return pair;
      }));
    },
    activationKey(e) {
      return (e.key === "Enter" || e.key === " ") && !e.altKey && !e.ctrlKey && !e.metaKey &&
        e.target.matches?.("button, summary, a[href]");
    },
    pickFiles({accept, multiple = true, directory = false} = {}) {
      return new Promise(resolve => {
        const input = document.createElement("input");
        input.type = "file"; input.multiple = !!multiple; input.hidden = true;
        if (accept) input.accept = accept;
        if (directory) { input.webkitdirectory = true; input.setAttribute("webkitdirectory", ""); }
        const finish = files => { input.remove(); resolve(files); };
        input.onchange = () => finish([...(input.files || [])]);
        input.addEventListener("cancel", () => finish(null));
        document.body.append(input); input.click();
      });
    },
    label(text, control, cls = "lib-field") { const l = ui.el("label", null, cls); l.append(ui.el("span", text), control); if (!control.getAttribute("aria-label")) control.setAttribute("aria-label", text); return l; },
    rejectField(input, rejected) {
      if (rejected) input.dataset.editRejected = "ink";
      else delete input.dataset.editRejected;
    },
    propertyFields(grid) {
      return (parent, label, value, write, o = {}) => {
        let input;
        if (o.values) { input = ui.el("select", null, "ui-field"); for (const v of o.values) { const [val, text] = Array.isArray(v) ? v : [v, v]; input.add(new Option(text, val)); } input.value = value ?? ""; input.onchange = () => write(input.value); }
        else if (o.check) { input = ui.el("input", null, "ui-checkbox"); input.type = "checkbox"; input.checked = !!value; input.onchange = () => write(input.checked); }
        else {
          input = ui.el("input", null, "ui-field"); input.value = value ?? ""; input.spellcheck = false;
          if (o.placeholder) input.placeholder = o.placeholder;
          if (o.number && grid) {input.inputMode="decimal";globalThis.WaffleLazy?.numericField?.(input,
            {unit:o.unit ?? "mm",integer:!!o.integer,nanometres:o.unit==null,min:o.min,optional:o.optional});}
          input.onchange = () => {
            if (!o.number) { write(input.value); return; }
            if (grid && o.optional && input.value.trim() === "") { write(undefined); return; }
            const v = grid && o.unit != null ? Number(input.value) : A.units.parse(input.value, "mm");
            const rejected = !Number.isFinite(v) || (o.min != null && v < o.min);
            ui.rejectField(input, rejected);
            if (!rejected) write(r6(v));
          };
          if (grid) input.onkeydown = e => { if (o.number && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); const v = Number(input.value) || 0, st = grid() * (e.shiftKey ? 10 : 1); input.value = r6(v + (e.key === "ArrowUp" ? st : -st)); input.onchange(); } };
        }
        const row = ui.label(label, input, "ui-prop-row fe-field");
        if (o.title) row.title = o.title;
        if (grid && o.unit) {
          input.classList.add("ui-field-number");
          const measurement = ui.el("span", null, "ui-field-measure");
          input.replaceWith(measurement);
          measurement.append(input, ui.el("span", o.unit, "ui-field-unit"));
        }
        parent.append(row);
        return input;
      };
    },
    editorSection(parent, title) {
      const section = ui.el("section", null, "ui-section fe-section");
      const head = ui.el("div", null, "ui-section-head");
      head.dataset.quiet = "";
      head.append(ui.el("h3", title, "ui-section-title"));
      section.append(head);
      parent.append(section);
      return section;
    },
    // The frame of an editor in a shared WaffleDocViews editor tab (Design B).
    // The tab holds a non-modal <dialog open>, as the Rules editor's tab does (rules-editor.js), so code that looks
    // for the open library dialog (the canvas input, the palette, the camera) finds it.
    editorSurface(title, cls = "", {tabId, icon = "book"} = {}) {
      const wrap = ui.el("dialog", null, "ui-panel lib-editor-surface " + cls);
      wrap.setAttribute("aria-label", title);
      const head = ui.el("header", null, "lib-dialog-head");
      const h2 = ui.el("h2", title);
      head.append(h2);
      wrap.append(head);
      wrap.heading = head;
      wrap._tabId = tabId || ("lib-editor-" + A.id());
      wrap._tabIcon = icon;
      return wrap;
    },
    // An editor tab asked for (asTab) that is already open: shown, and its editor returned, so open() builds no
    // second editor. A modal open (the dock, the wizard's "Open in Footprint Editor" with a new draft) still builds.
    showOpenTab(tabId, asTab) {
      const V = globalThis.WaffleDocViews;
      if (!asTab || !V.isOpen(tabId)) return null;
      V.show(tabId);
      return document.getElementById("doc-view-" + tabId)?.querySelector(":scope > dialog")?.editor || {};
    },
    showSurface(surface) {
      const V = globalThis.WaffleDocViews, id = surface._tabId;
      // The editors ask showOpenTab first; an editor built anyway releases its canvas input (on "close").
      if (V.isOpen(id)) { surface.dispatchEvent(new Event("close")); V.show(id); return; }
      const title = surface.heading?.querySelector("h2")?.textContent || surface.getAttribute("aria-label") || "Editor";
      // createHistory registers the editor for a project switch or restart, with its live name.
      // Registering the same draft here would hide that name behind the tab's opening title.
      surface.addEventListener("close", () => { if (surface.isConnected) V.close(id); surface.remove(); }, {once: true});
      V.open(id, {
        title,
        icon: surface._tabIcon,
        mount: box => { box.replaceChildren(surface); },
        // The tab's ×, middle click and Delete ask the editor, which closes itself unless unsaved changes are kept.
        canClose: () => { if (!Object.hasOwn(surface, "requestClose")) return true; surface.requestClose(); return false; },
        onClose: () => { if (surface.open) surface.close(); }
      });
      if (!surface.open) surface.show();
    },
    // Each library editor has its own coordinates, draft and undo history.
    paletteSurface(dialog, kind, canvas, stage, actions) {
      let pointer = null;
      const toWorld = (x, y) => {
        const box = canvas.getBoundingClientRect();
        return stage.toLocal([x - box.left, y - box.top]);
      };
      for (const type of ["pointermove", "pointerdown"]) canvas.addEventListener(type, event => {
        pointer = toWorld(event.clientX, event.clientY);
      }, {passive: true});
      const surface = {
        kind, canvas, dialog, toWorld, units: "mm",
        point: () => pointer?.slice() || stage.toLocal([canvas.clientWidth / 2, canvas.clientHeight / 2]),
        centerOn(at) {
          const screen = stage.toScreen(at);
          stage.pan(canvas.clientWidth / 2 - screen[0], canvas.clientHeight / 2 - screen[1]);
          canvas.focus();
        },
        commands: () => [
          ...(actions.commands?.() || []),
          {key: "cmd:" + kind + ":fit", kind: "command", label: "Fit all objects", detail: "View", run: () => {stage.fit(); canvas.focus();}}
        ],
        objects: () => (actions.pins?.() || []).map((p, i) => ({
          key: kind + ":pin:" + i, kind: "pin", label: (kind === "symbol" ? "Pin " : "Pad ") + p.number + (p.name && p.name !== p.number ? " · " + p.name : ""),
          detail: kind === "symbol" ? "Symbol editor" : kind === "ipc" ? "Footprint wizard" : "Footprint editor",
          run: () => {actions.select?.(i); surface.centerOn([p.x, p.y]);}
        })),
        ...Object.fromEntries(Object.entries(actions).filter(([name]) => !["commands", "pins", "select"].includes(name)))
      };
      // The keys that the chosen set has for the palettes. Quick search is here the search of what can be placed.
      const palettes = {"command-palette": "command-palette", "insert-palette": "insert-palette", search: "insert-palette"};
      dialog.addEventListener("keydown", e => {
        if (e.isComposing || e.repeat || e.defaultPrevented) return;
        const field = e.target.isContentEditable || e.target.closest?.("input, textarea, select, [role=textbox]");
        const K = globalThis.WaffleKeymap, state = dialog.keyState?.() || K.stateOf({kind: "schematic", canvas: true});
        const rec = K.firstPass(K.nodeFor(K.table().root, e, state, !field)?.bindings || [], state, !field), palette = palettes[rec?.id];
        if (!palette || field && rec.command.reach < K.REACH.fields) {
          if (!field) globalThis.WaffleExtensionPalette?.surfaceShortcut(e, surface);
          return;
        }
        e.preventDefault(); e.stopPropagation();
        globalThis.WaffleNavCommon.openPaletteAction(palette, null, {target:e.target});
      }, true);
      const launcher = document.querySelector("#editor-panes > .palette-insert-launch").cloneNode(true);
      launcher.removeAttribute("title");
      canvas.after(launcher); // on the canvas's corner (nav.css), clear of the editor's footer
      dialog.paletteSurface = surface;
      return surface;
    },
    // A zoomable canvas showing one def exactly as the board or sheet draws a placed part.
    stage(canvas, o) {
      const view = WaffleCanvas.create(canvas), sch = o.kind === "schematic";
      const O = sch ? [190.5, 190.5] : [0, 0];
      const doc = {id: "library-stage", kind: o.kind, name: "Library", grid: o.grid || (sch ? 2.54 : .05), items: [], notes: [],
        outline: sch ? [] : [[-80, -80], [80, -80], [80, 80], [-80, 80]]};
      if (sch) doc.schDrawing = {width: 406.4, height: 406.4, grid: 2.54, frame: [], border: false};
      const part = {id: "library-stage-part", kind: "part", def: "library-stage-def", ref: "", value: "", x: O[0], y: O[1], angle: 0, pinNets: {}, showRef: false, showValue: false};
      doc.items.push(part);
      let defs = new Map(), observer = null, queued = 0, painted = null;
      const bounds = () => {
        if (!canvas.isConnected) return null;
        const r = canvas.getBoundingClientRect();
        return r.width && r.height ? r : null;
      };
      function paint(r) {
        view.render(doc, defs, {project: null, grid: o.grid !== false, layer: o.layer?.() || "Top", hidden: o.hidden?.() || new Set(), origin: !sch, ...(o.options?.() || {})}, r);
        painted = r;
        if (o.overlay) {
          const c = canvas.getContext("2d"), dpr = canvas.width / r.width || 1;
          c.save(); c.setTransform(dpr, 0, 0, dpr, 0, 0); o.overlay(c, s); c.restore();
        }
      }
      const owner = canvas.closest("dialog");
      function dispose() {
        observer?.disconnect();
        observer = null;
        if (queued) (globalThis.cancelAnimationFrame || clearTimeout)(queued);
        globalThis.WaffleCamera?.stopWheel?.(view);
        view.dispose();
      }
      owner?.addEventListener("close", dispose, {once: true});
      const s = {
        doc, part, view, O,
        toScreen: p => view.worldToScreen([p[0] + O[0], p[1] + O[1]]),
        toLocal: p => { const w = view.screenToWorld(p); return [w[0] - O[0], w[1] - O[1]]; },
        scale: () => view.scale(),
        defs: () => defs,
        sync() {
          const def = o.def() || {name: "", symbol: {pins: [], shapes: []}, footprint: {pads: [], shapes: []}};
          // Editors change the def's footprint and symbol in place, and the board renderer keys its
          // paint boxes and level-of-detail caches on their identity: a fresh shallow copy per frame
          // makes every edit (a quick-add courtyard, a moved pad) repaint instead of reusing them.
          defs = new Map([[part.def, {...def, id: part.def,
            ...(def.footprint ? {footprint: {...def.footprint}} : {}), ...(def.symbol ? {symbol: {...def.symbol}} : {})}]]);
          if (o.item) Object.assign(part, o.item());
          view.invalidate(doc);
        },
        render(r = bounds()) {
          if (!r) return;
          s.sync();
          paint(r);
        },
        schedule() { if (!queued) queued = (globalThis.requestAnimationFrame ? requestAnimationFrame : setTimeout)(() => { queued = 0; s.render(); }); },
        fit(r = bounds()) {
          if (!r) return;
          globalThis.WaffleCamera?.stopWheel?.(view);
          s.sync();
          const outline = doc.outline;
          doc.outline = [];
          try { view.fit(doc, defs, undefined, r); }
          finally { doc.outline = outline; }
          paint(r);
        },
        // Shows the whole drawing when the box just added to it is not all in view.
        reveal(box) {
          const r = bounds();
          if (!r || !box) return;
          const a = s.toScreen([box[0], box[1]]), z = s.toScreen([box[2], box[3]]), edge = 12;
          if (Math.min(a[0], z[0]) < edge || Math.min(a[1], z[1]) < edge || Math.max(a[0], z[0]) > r.width - edge || Math.max(a[1], z[1]) > r.height - edge) s.fit(r);
        },
        zoom(f, at) { globalThis.WaffleCamera?.stopWheel?.(view); view.zoom(f, at); s.render(); },
        pan(dx, dy) { globalThis.WaffleCamera?.stopWheel?.(view); view.pan(dx, dy); s.render(); },
        observe(refit) {
          if (observer) return;
          if (!owner) canvas.closest("dialog")?.addEventListener("close", dispose, {once: true});
          if (!globalThis.ResizeObserver) { if (!refit || !painted) s.fit(); return; }
          let first = !refit;
          observer = new ResizeObserver(() => {
            const r = bounds();
            if (!r || (!first && r.width === painted?.width && r.height === painted?.height)) return;
            if (first || refit?.()) s.fit(r);
            else s.render(r);
            first = false;
          });
          observer.observe(canvas);
        }
      };
      globalThis.WaffleCanvasInput?.library(canvas,s,o.input);
      // Preview handles the library stage locally; Labs handles it through the canvas capture.
      const stageWheel = e => e.shiftKey && !e.ctrlKey ? {pan:[-e.deltaY,0]} :
        {zoom:Math.exp(-e.deltaY*(e.ctrlKey ? .01 : .0018)),at:"pointer"};
      canvas.addEventListener("wheel", e => {
        e.preventDefault();
        const r = canvas.getBoundingClientRect(), at = [e.clientX - r.left, e.clientY - r.top];
        globalThis.WaffleCamera.wheel(e, view, at, canvas, s.schedule, stageWheel);
      }, {passive: false});
      let panFrom = null;
      canvas.addEventListener("pointerdown", e => {
        if (e.button === 1 || e.button === 2 || (e.button === 0 && globalThis.WaffleNavHost.panHeld())) { panFrom = [e.clientX, e.clientY]; canvas.setPointerCapture?.(e.pointerId); e.preventDefault(); e.stopImmediatePropagation(); }
      });
      canvas.addEventListener("pointermove", e => { if (!panFrom) return; s.pan(e.clientX - panFrom[0], e.clientY - panFrom[1]); panFrom = [e.clientX, e.clientY]; e.stopImmediatePropagation(); });
      canvas.addEventListener("pointerup", e => { if (panFrom) { panFrom = null; e.stopImmediatePropagation(); } });
      for (const type of ["pointercancel", "lostpointercapture"]) canvas.addEventListener(type, () => { panFrom = null; });
      canvas.addEventListener("contextmenu", e => e.preventDefault());
      return s;
    }
  };

  // ------------------------------------------------------------------ panel
  let panel = null;
  function panelApi() {
    return {
      SOURCES, STATE_MARK, STATE_TONE, ui, sourceStore,
      sameLibrary, sourceEntry, linksEntry, addComponent, libraryStatus, stateText, stateLabel, diffDefs,
      cachedValidate, facts, usage, duplicate, remove, updateParts, similar, search,
      togglePanel, openLibraryFile, manageLibraries, checkLibrary, saveToLibraryDialog, addAlternateFootprintDialog, replaceDef,
      openSymbolEditor, openFootprintEditor, openWizard, chooseCopies, groupUI, folderUI, restoreGroups
    };
  }
  function mountPanel(ctx) {
    if (panel?.node?.isConnected) { if (ctx) panel.ctx = ctx; return panel; }
    panel?.dispose();
    if (!globalThis.WaffleLibraryDockUI) throw Error("Library panel UI module is not loaded.");
    // mounted() runs before the first show, which can subscribe to folder and group changes through `panel`.
    return WaffleLibraryDockUI.mount(ctx, {...panelApi(), mounted: P => { panel = P; }});
  }
  // info: says what went wrong where it was asked for; the panel otherwise.
  const panelInfo = text => panel?.ctx?.info?.(text);
  function groupUI(fn, info = panelInfo) {
    const ready = globalThis.WaffleGroupLibraryUI ? Promise.resolve(globalThis.WaffleGroupLibraryUI) : globalThis.WaffleLazy?.need("WaffleGroupLibraryUI");
    ready?.then(u => {
      if (panel && !panel.groupSub) panel.groupSub = globalThis.WaffleGroupLocal.onChange((_id, _added, _from, installed) => { if (installed !== false) panel?.render?.(); });
      return fn(u);
    }).catch(e => info(e.message));
  }
  // Group libraries kept on this computer, restored when the dock or the Library tab first shows (fn: before restore).
  function restoreGroups(fn, info) {
    try { if (globalThis.localStorage?.getItem("atrium.group-library.v1")) groupUI(u => { fn?.(); return u.restore(); }, info); } catch { /* opened explicitly when storage is unavailable */ }
  }
  // Folder libraries and KiCad import (library-sources.js, library-sources-ui.js): loaded on first use, or at
  // panel start when folders are registered (onlyIfUsed).
  function folderUI(fn, onlyIfUsed = false, info = panelInfo) {
    if (onlyIfUsed) { let used = false; try { used = (globalThis.localStorage?.getItem("atrium.library-folders.v1") || "[]") !== "[]"; } catch { /* storage blocked */ } if (!used) return; }
    const go = () => {
      // Scans and removals re-render the panel (it defers while hidden).
      if (panel && !panel.folderSub) panel.folderSub = globalThis.WaffleLibrarySources.onChange((kind, id) =>
        kind === "progress" ? panel?.folderProgress?.(id) : panel?.render?.());
      try { fn(globalThis.WaffleLibrarySourcesUI); } catch (e) { info(e.message); }
    };
    if (globalThis.WaffleLibrarySourcesUI) go();
    else if (globalThis.WaffleLazy) WaffleLazy.need("WaffleLibrarySourcesUI").then(go, e => info(e.message));
    else info("Library folders are unavailable in this build.");
  }
  const count = (k, one, many = one + "s") => k + " " + (k === 1 ? one : many);
  // Older copies linked by provenance; none is retargeted unless ticked.
  function chooseCopies(def, older, done) {
    const K = WaffleUIKit, picks = older.map(o => [o, K.checkbox(o.name + (o.value ? " · " + o.value : "") + (o.libraryRef ? " (from " + (o.libraryRef.name || "library") + ")" : o.sourceName ? " (" + o.sourceName + ")" : ""))]);
    WaffleShell.dialog({title: "Update parts from " + def.name,
      body: [ui.el("p", "Placed parts of " + def.name + " are re-synced. Parts placed from these linked copies can also be moved to " + def.name + ":"), ...picks.map(([, box]) => box)],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Update", role: "primary", run: () => { done(picks.filter(([, box]) => box.querySelector("input").checked).map(([o]) => o.id)); }}]});
  }
  // ------------------------------------------------------------------ status and health
  const STATE_MARK = {update: "●", edited: "✎", diverged: "◆", missing: "○"};
  const STATE_TONE = {update: "accent", diverged: "warning"};
  function stateText(s) {
    const revs = "rev " + s.fromRev + (s.toRev !== s.fromRev ? " → rev " + s.toRev : "");
    if (s.state === "missing" || s.missing) return "Library " + (s.ref?.name || "source") + " is not registered on this computer. The project copy still works.";
    if (s.pending) return (s.lib?.name || "The library") + " is not read yet, so this copy is not compared with it.";
    if (s.state === "update") return "Update available from " + s.lib.name + " (" + revs + ")";
    if (s.state === "edited") return "Edited in this project since it came from " + s.lib.name + " (" + revs + ")";
    if (s.state === "diverged") return "Changed here and in " + s.lib.name + " (" + revs + ")";
    return "Same as " + s.lib.name;
  }
  // The short badge for a libraryStatus() state; stateText() is its sentence (the badge's tooltip).
  const STATE_LABEL = {current: "Current", update: "Update", edited: "Edited", diverged: "Diverged", missing: "Missing", pending: "Not read"};
  const stateLabel = s => STATE_LABEL[s?.missing ? "missing" : s?.state] || "";
  // Library › Check: health checks of the project library or a library source (WaffleLibraryStore.health), in one
  // banded dialog: a folder library's unloaded entries load first under a progress row, which the result replaces.
  const projectOf = ctx => ctx.currentProject?.() || ctx.project;
  // Whether a dialog of ctx still works on its project: the one in front by its id and draft (a second window replaces
  // its objects), another by its object. read(project): what the dialog writes back, which must be as it was opened on.
  function holdProject(ctx, read = () => null, options = {}) {
    const host = globalThis.WaffleNavHost, owner = projectOf(ctx);
    const held = host?.project?.() === owner ? WaffleProjectSession.capture(host, {object: false, ...options}) : () => projectOf(ctx) === owner;
    const same = WaffleProjectSession.holdValue(() => read(projectOf(ctx)));
    return () => held() && same();
  }
  // o.current: whether the host that asked still shows `lib` (default: the dock); o.reveal(id): show a project def.
  const LEVEL = {error: ["Error", "danger"], warning: ["Warning", "warning"], info: ["Note", "info"]};
  function checkLibrary(ctx, lib, checked, o = {}) {
    const S = globalThis.WaffleLibraryStore;
    if (!S) { ctx.info?.("Library checks are unavailable in this build."); return null; }
    const K = WaffleUIKit, project = projectOf(ctx), held = holdProject(ctx);
    const title = "Check " + (lib ? lib.name : "project library");
    if (lib?.kind === "folder" && !checked && lib.defs.some(d => d.stub)) {
      const rows = lib.defs, bar = K.progress({value: 0, max: rows.length, label: "Checking components", detail: "0 of " + rows.length});
      const d = WaffleShell.dialog({title, frame: "banded", body: [bar], actions: [{label: "Cancel", role: "dismiss", variant: "secondary"}]});
      const source = globalThis.WaffleLibrarySources;
      const shown = o.current || (() => !panel || panel.lib === lib && !panel.node.hidden);
      const current = () => d.open && held() && shown() && source.library(lib.folder) === lib;
      const found = new Map();
      // A duplicate-name check needs a content hash only for a repeated name/package.
      const seen = new Set(), repeated = new Set(), key = row => JSON.stringify([row.name?.trim().toLowerCase(), row.footprint?.name || row.package || ""]);
      for (const row of rows) { const k = key(row); if (seen.has(k)) repeated.add(k); seen.add(k); }
      (async () => {
        let last = -Infinity;
        for (let i = 0; i < rows.length && current(); i++) {
          if (performance.now() - last > 12) {
            bar.set(i, i + " of " + rows.length);
            await new Promise(resolve => setTimeout(resolve, 0)); last = performance.now();
          }
          if (!current()) break;
          const row = rows[i];
          try {
            const full = await source.load(lib, row.id);
            found.set(row.id, {issues: S.health([full]).issues, hash: repeated.has(key(row)) ? S.contentHash(full) : null});
          } catch (e) {
            found.set(row.id, {issues: [{level: "error", code: "unavailable", def: row.id, name: row.name, message: e.message}]});
          }
        }
        if (current()) d.update(checkResult(ctx, () => d, K, lib, project, S.health(lib.defs, {checked: found}), o));
        else if (d.open) d.close();
      })().catch(e => { if (d.open) d.close(); ctx.info?.(e.message); });
      return d;
    }
    let d = null;
    const result = checkResult(ctx, () => d, K, lib, project, S.health(lib ? lib.defs : project.library, lib ? {checked} : {project}), o);
    return d = WaffleShell.dialog({title, frame: "banded", ...result});
  }
  // The result's body, status and actions: one list row per issue, the component with the problem under it and its
  // severity at the end; a project component's row shows it in the library (a press, Enter or Space on the row, or its
  // book button). The counts are the status line; Close, the primary, has the focus (STANDARD: Initial focus).
  function checkResult(ctx, dialog, K, lib, project, r, o) {
    const S = globalThis.WaffleLibraryStore, reveal = x => { dialog().close(); if (o.reveal) o.reveal(x.def); else if (panel) { panel.source = "project"; panel.selected = x.def; panel.render?.(); } };
    const shows = x => x.def && !lib;
    const rows = r.issues.slice(0, 500).map(x => {
      const [word, tone] = LEVEL[x.level] || [x.level, null];
      // The book's press reaches the row, whose click shows the component.
      const row = K.row({title: x.name, detail: x.message, meta: K.badge(word, tone), reveal: false,
        actions: shows(x) ? [K.iconButton("book", "Show " + x.name + " in the library", {size: "sm"})] : []});
      if (shows(x)) row.addEventListener("click", () => reveal(x));
      return row;
    });
    const total = (lib ? lib.defs : project.library).filter(x => !x.mirrorOf).length;
    const counts = [["error", "error"], ["warning", "warning"], ["info", "note"]].filter(([k]) => r.counts[k]).map(([k, word]) => count(r.counts[k], word));
    const store = !lib && r.issues.some(x => x.code === "inline-3d" || x.code === "unused-3d") && S.hoistAll ? [{label: "Store 3D models once", role: "utility", run: () => {
      let out;
      try {
        if (ctx.edit(() => {
          const project = projectOf(ctx);
          out = S.hoistAll(project);
          out.pruned = S.pruneBlobs(project);
        }, "Store 3D models once", () => [{library: out.defs}, {fields: ["blobs"]}]) === false) return false;
      } catch (e) { ctx.info?.(e.message); return false; }
      ctx.info?.(count(out.models, "3D model") + " now stored once" + (out.saved ? " · " + Math.round(out.saved / 1024) + " KB of duplicates removed" : "") + (out.pruned ? " · " + out.pruned + " unused removed" : ""));
    }}] : [];
    return {body: [rows.length ? K.list(rows, {label: "Issues"}) : K.empty({text: "No issues found."})],
      status: (counts.length ? counts.join(" · ") + " in " : "") + count(total, "component"),
      actions: [...store, {label: "Close", role: "dismiss", focus: true}]};
  }
  // ------------------------------------------------------------------ library file dialogs
  async function readPortable(f,{signal}={}) {
    const client = globalThis.WaffleTranslatorClient || await WaffleLazy.need("WaffleTranslatorClient");
    const {name,bytes,again} = await client.open(f);
    const r = await client.import([{name,bytes,again}],{translator:"waffle-library",signal});
    const projection = globalThis.WaffleTranslatorProvenance || await WaffleLazy.need("WaffleTranslatorProvenance");
    // Registered portable files retain their draft metadata and per-asset licence notices.
    const model = projection.toLegacy(r.model,r.provenance);
    return {result:r,read:{...r.provenance.portableLibrary,defs:model.library,componentFamilies:model.componentFamilies}};
  }
  // Open and reload share this registry projection. Each caller passes its own path.
  function projectOpenedRegistry(lib, read, path) {
    Object.assign(lib, {name: read.name, description: read.description, defs: read.defs, path, modified: false});
    if (read.componentFamilies) lib.componentFamilies = read.componentFamilies; else delete lib.componentFamilies;
    if (read.tombstones) lib.tombstones = read.tombstones; else delete lib.tombstones;
  }
  function reportCurrentSession(session, result, fileName) {
    if (session === globalThis.WaffleNavHost?.fileSession?.()) return globalThis.WaffleNavHost?.showImportReport?.(result,[],[fileName],{adopt:false});
  }
  async function openPortableFiles(files, options) {
    if (files.length !== 1) throw Error("Open one portable library at a time.");
    return await openLibraryFile(globalThis.WaffleNavHost || {},files[0],options);
  }
  // signal: a cancel, until the library is stored. It is thrown, for the caller to say.
  async function openLibraryFile(ctx, selected, {signal} = {}) {
    try {
      const session = globalThis.WaffleNavHost?.fileSession?.(), before = sourceStore.sources();
      const f = selected || await (ctx.pickFile || (() => Promise.resolve(null)))([".atrlib", ".json"]);
      if (!f) return null;
      const {result,read} = await readPortable(f, {signal});
      const match = l => read.id ? l.id === read.id : l.path === (f.path || f.name);
      const opened = await writeSources(list => {
        signal?.throwIfAborted();
        const existing = list.find(match);
        if (!sameSource(existing, before.find(match))) throw changedSource();
        const lib = existing || {id: read.id || A.id(), added: new Date().toISOString()};
        projectOpenedRegistry(lib, read, f.path || f.name);
        if (!existing) list.push(lib);
        storeSources(list);
        ctx.info?.("Opened " + lib.name + ": " + count(read.defs.length, "component") + (read.warnings.length ? " · " + read.warnings[0] : ""));
        return lib;
      });
      await reportCurrentSession(session, result, f.name);
      return opened;
    } catch (e) { if (signal && e.name === "AbortError") throw e; ctx.info?.(e.message); return null; }
  }
  // native-library-reload: desktop builds re-read a library file the user opened before (WaffleHost.readFile).
  // Absolute paths only: /… on macOS and Linux; C:\… or \\server\share\… on Windows.
  const canReload = lib => typeof globalThis.WaffleHost?.readFile === "function" && /^(?:\/|[A-Za-z]:\\|\\\\[^\\?.])/.test(String(lib?.path || ""));
  async function reloadLibraryFile(ctx, lib) {
    const session = globalThis.WaffleNavHost?.fileSession?.();
    try {
      if (!canReload(lib)) throw Error("Open the library file again to refresh it.");
      if (lib.modified && !await WaffleShell.confirm("Unsaved changes to this library are lost.", {title: "Reload " + lib.name + " from disk?", confirmLabel: "Reload", danger: true})) return null;
      const f = await globalThis.WaffleHost.readFile(lib.path);
      const {result,read} = await readPortable(f);
      const opened = await writeSources(list => {
        const l = list.find(x => x.id === lib.id);
        if (!sameSource(l, lib)) throw changedSource();
        if (read.id && read.id !== l.id) throw Error("This path now contains a different library. Open it as a separate source.");
        projectOpenedRegistry(l, read, f.path || l.path);
        storeSources(list);
        ctx.info?.("Reloaded " + l.name + ": " + count(read.defs.length, "component") + (read.warnings.length ? " · " + read.warnings[0] : ""));
        return l;
      });
      await reportCurrentSession(session, result, f.name);
      return opened;
    } catch (e) { ctx.info?.(e.message); return null; }
  }
  async function exportLibrary(ctx, lib) {
    try {
      const {name,id,description,tombstones} = lib, model = A.project(name);
      model.documents = []; model.library = lib.defs;
      if (lib.componentFamilies) model.componentFamilies = lib.componentFamilies;
      const fileName = String(lib.path || name).split(/[\\/]/).pop();
      const snapshot = JSON.stringify(lib);
      const client = globalThis.WaffleTranslatorClient || await WaffleLazy.need("WaffleTranslatorClient");
      const r = await client.export("waffle-library",model,{library:{id,name,description,tombstones,fileName}});
      const f = r.files[0], removed = r.details.removed;
      const ok = !!(await ctx.exportFile?.(f.name,f.text));
      if (ok) await writeSources(list => {
        const entry = list.find(l => l.id === id);
        if (entry?.modified && JSON.stringify(entry) === snapshot) { entry.modified = false; storeSources(list); }
      }).catch(e => ctx.info?.(e.message));
      ctx.info?.(ok ? "Saved " + f.name + (removed.length ? " · left out credential-like fields " + removed.join(", ") : "") : "The library was not saved.");
      return ok;
    } catch (e) { ctx.info?.(e.message); return false; }
  }
  async function saveToLibraryDialog(ctx, def, done) {
    const inLibrary = project => project.library.find(d => d.id === def.id), current = holdProject(ctx, inLibrary);
    const provenance = globalThis.WaffleImportReports?.provenance();
    let portable = def;
    if (provenance?.length) {
      try {
        const projection = globalThis.WaffleTranslatorProvenance || await WaffleLazy.need("WaffleTranslatorProvenance");
        if (!current()) return;
        portable = projection.toLegacy({documents:[],library:[def]},provenance).library[0];
      } catch (e) { ctx.info?.(e.message); return; }
    }
    const list = sourceStore.list(), K = WaffleUIKit;
    const sel = K.select([...list.map(l => [l.id, l.name + " (" + l.defs.length + ")"]), ["@new", "New library"]], {label: "Target library"});
    if (def.libraryRef && list.some(l => l.id === def.libraryRef.library)) sel.value = def.libraryRef.library;
    const name = K.field({value: "My parts", label: "New library name"}), rows = [K.propRow("Library", sel), K.propRow("Library name", name)];
    let reviewed;
    const target = () => sel.value === "@new" ? null : sourceStore.sources().find(l => l.id === sel.value);
    // The body for the chosen library: a new entry is one sentence; a library's own copy lists what saving changes in it.
    function body() {
      rows[1].hidden = sel.value !== "@new";
      const lib = target(), ref = def.libraryRef, old = lib?.defs.find(x => x.id === (sameLibrary(lib, ref) ? ref.id : def.id));
      reviewed = lib;
      return [...rows, old ? K.section("Changes to the library's copy", {quiet: true}, K.list(diffDefs(old, A.pcbMirror.libraryDrawings(projectOf(ctx))(portable)).slice(0, 300).map(c => K.row({title: c, role: "listitem"})), {role: "list", label: "Changes"}))
        : ui.el("p", "Adds " + def.name + " to " + (lib ? lib.name : "a new library") + ".")];
    }
    const show = () => d.update({body: body()});
    sel.addEventListener("change", show);
    const d = WaffleShell.dialog({title: "Save " + def.name + " to a library", labelWidth: 120, body: body(),
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Save and export…", role: "primary", run: async () => {
        try {
          const lib = await writeSources(all => {
            if (!d.open || !current()) throw Error("The project changed. Reopen Save to library for the current component.");
            const create = sel.value === "@new";
            let lib = create ? null : all.find(l => l.id === sel.value);
            if (!create && (!lib || !sameSource(lib, reviewed))) { show(); throw changedSource(); }
            if (create) { lib = {id: A.id(), name: name.value.trim() || "Library", description: "", defs: [], path: "", added: new Date().toISOString()}; all.push(lib); }
            const project = projectOf(ctx), live = inLibrary(project);
            let saved = false;
            ctx.edit(() => {
              saveToLibrary(lib, live, project, portable);
              lib.modified = true; storeSources(all); saved = true;
            }, undefined, [{library: [live]}]);   // the project's copy records the library entry it now follows
            return saved ? lib : null;
          });
          if (!lib) return false;
          d.close(); await exportLibrary(ctx, lib); done?.();
        } catch (e) { d.update({status: K.statusLine(e.message, {tone: "danger"})}); return false; }
      }}]});
  }
  // Settings → Library sources: the library files this browser knows, with their paths.
  function manageLibraries(ctx, done) {
    const K = WaffleUIKit, files = ui.el("div");
    const onlyCopy = l => l.modified || !l.path; // no file holds what this browser has
    // After a change the focus stays in the list: on the row at `at`, or on Open library file… when none is left.
    function render(at) {
      const list = sourceStore.list();
      const rows = list.map(l => K.row({title: l.name + (l.modified ? " •" : ""), detail: l.path || "Not saved", meta: count(l.defs.length, "part"), actions: [
        ...(canReload(l) ? [K.button("Reload", {size: "sm", run: () => reloadLibraryFile(ctx, l).then(() => { render(list.indexOf(l)); done?.(); })})] : []), // native-library-reload-button
        K.button("Save…", {size: "sm", run: () => exportLibrary(ctx, l).then(() => render(list.indexOf(l)))}),
        K.button(onlyCopy(l) ? "Remove…" : "Remove", {size: "sm", run: async () => {
          if (onlyCopy(l) && !await WaffleShell.confirm((l.path ? "Its unsaved changes are" : "It is not saved in a file, so it is") + " deleted. This cannot be undone.",
            {title: "Remove the library " + l.name + "?", scope: "app", confirmLabel: "Remove", danger: true})) return;
          await writeSources(all => {
            const i = all.findIndex(x => x.id === l.id);
            if (!sameSource(all[i], l)) throw changedSource();
            all.splice(i, 1); storeSources(all); render(i); done?.();
          }).catch(e => ctx.info?.(e.message));
        }})]}));
      files.replaceChildren(rows.length ? K.list(rows, {label: "Library files"}) : K.empty({text: "No library files yet. Open a .atrlib file, or use Save to library on a project component."}));
      if (at != null) queueMicrotask(() => (rows[Math.min(at, rows.length - 1)] || open).focus());
    }
    const open = K.button("Open library file…", {variant: "quiet", size: "sm", run: () => openLibraryFile(ctx).then(() => { render(); done?.(); })});
    const create = K.button("New empty library", {variant: "quiet", size: "sm", run: () => writeSources(list => {
      list.push({id: A.id(), name: WaffleLibrary.uniqueName({library: list}, "New library"), defs: [], path: "", added: new Date().toISOString(), modified: true});
      storeSources(list); render(list.length - 1); done?.();
    }).catch(e => ctx.info?.(e.message))});
    render();
    WaffleShell.dialog({scope: "app", title: "Library sources", frame: "banded",
      body: [K.section("Library files", {actions: [open, create]}, files),
        ui.el("p", "Each source keeps its file name or path and a copy of its components in this browser. Re-open a file to refresh it after it changes on disk. Library files never store API keys, tokens or passwords.")],
      actions: [...(globalThis.WaffleHost?.chooseLibraryFolder || globalThis.showDirectoryPicker ? [{label: "KiCad 3D model folders…", role: "utility", run: () => { folderUI(u => u.modelFolders()); return false; }}] : []),
        {label: "Close", role: "dismiss", focus: true}]}); // STANDARD: Initial focus, the primary
  }
  function focusPanel(ctx) {
    const p = togglePanel(ctx, true);
    globalThis.WaffleDock?.reveal?.("library");
    p.focusSearch();
    return p;
  }
  function togglePanel(ctx, show) {
    const fresh = !panel?.node?.isConnected, p = mountPanel(ctx);
    const visible = show ?? (fresh || p.node.hidden);
    p.node.hidden = !visible;
    document.body.classList.toggle("library-panel-open", visible);
    if (visible && !globalThis.WaffleDock) document.body.classList.remove("hide-right");
    p.toggled(visible);
    return p;
  }
  // Commit helpers shared by the editors and the wizard.
  function commitDef(ctx, def, o = {}) {
    return commitDefs(ctx, [def], o)?.[0] || null;
  }
  function commitDefs(ctx, defs, o = {}) {
    let reports;
    const project = ctx.currentProject ? ctx.currentProject() : ctx.project;
    const touched = [];
    try {
      if (ctx.edit(() => { reports = defs.map(def => replaceDef(project, def, {...o, touched})); }, undefined, () => touched) === false) return null;
    } catch (e) { ctx.info?.(e.message); return null; }
    if (!reports) return null;
    const [report] = reports;
    ctx.info?.(defs.length === 1 ? updateMessage(defs[0], report) + (report.warnings.length ? " · " + report.warnings[0] : "") :
      defs.length + " footprints added to the library");
    panel?.render?.();
    return reports;
  }
  // What a save did to placed parts, including connections it could not keep.
  function updateMessage(def, r) {
    if (r.added) return def.name + " added to the library";
    let m = def.name + " saved";
    if (r.parts) m += " · " + count(r.parts, "placed part") + " updated" + (r.rewired ? ", " + count(r.rewired, "wire end") + " followed" : "") + (r.stubs ? ", " + count(r.stubs, "wire stub") + " added to keep connections" : "");
    if (r.disconnected?.length) m += " · ⚠ now unconnected: " + r.disconnected.slice(0, 8).join(", ") + (r.disconnected.length > 8 ? "…" : "");
    if (r.bodies?.length) m += " · " + WaffleBoardEdit.lostBodies(r.bodies);
    return m;
  }
  function addAlternateFootprintDialog(ctx, def, done) {
    const library = () => projectOf(ctx).library || [];
    const S = globalThis.WaffleLibraryStore;
    if (!S || !def) return;
    const existingNames = new Set(S.footprintsOf(def).map(f => String(f.name || "").trim().toUpperCase()));
    const choices = [];
    const seen = new Set();
    for (const d of library()) {
      if (!d || d.mirrorOf) continue;
      for (const fp of S.footprintsOf(d)) {
        const name = String(fp?.name || d.name || "").trim();
        if (!name) continue;
        const key = name.toUpperCase() + "|" + (fp.pads || []).length;
        if (existingNames.has(name.toUpperCase()) || seen.has(key)) continue;
        seen.add(key);
        const pads = (fp.pads || []).filter(p => !p.thermalVia).length;
        choices.push({id: d.id + "::" + name, fp, name, label: name + " · " + pads + (pads === 1 ? " pad" : " pads") + (d.id !== def.id && d.name !== name ? " (" + d.name + ")" : "")});
      }
    }
    choices.sort((a, b) => a.label.localeCompare(b.label, "en", {numeric: true, sensitivity: "base"}));
    if (!choices.length) { ctx.info?.("No other footprints are available in the project library to attach."); return; }
    const K = WaffleUIKit;
    const sel = K.select(choices.map(c => [c.id, c.label]), {value: choices[0].id, label: "Footprint"});
    const makeActive = K.checkbox("Set as default footprint", {checked: false});
    const d = WaffleShell.dialog({title: "Add alternate footprint to " + def.name, labelWidth: 120,
      body: [K.propRow("Footprint", sel), K.propRow("", makeActive)],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Add footprint", role: "primary", run: () => {
        const pick = choices.find(c => c.id === sel.value);
        try {
          const live = library().find(x => x.id === def.id);
          if (!live) throw Error("This component is no longer in the project library.");
          const next = JSON.parse(JSON.stringify(live));
          S.addFootprint(next, pick.fp, {activate: makeActive.querySelector("input").checked});
          if (!commitDef(ctx, next)) return false;
        } catch (e) { d.update({status: K.statusLine(e.message, {tone: "danger"})}); return false; }
        done?.();
      }}]});
  }
  const finishEditorCommit = (ctx, kind) => (made, place) => {
    if (!commitDef(ctx, made)) return false;
    if (panel) panel.selected = made.id;
    if (place) ctx.placeDef?.(made, kind);
    return true;
  };
  function openWizard(ctx, def) {
    const commit = finishEditorCommit(ctx, "pcb");
    // The wizard writes back the whole component it was opened on.
    const current = holdProject(ctx, project => def && project.library.find(d => d.id === def.id), {document: true});
    function commitBatch(defs) {
      if (!current()) return false;
      // Batch rows always create new components, even when started from an existing footprint.
      for (const row of defs) {
        if (row.footprint.wizard.id != null) { delete row.footprint.wizard.id; row.id = A.id(); }
        row.state = "draft";
      }
      return !!commitDefs(ctx, defs);
    }
    return WaffleFootprintWizardUI.open({commitBatch, spec: def?.footprint?.wizard ? {...def.footprint.wizard, id: def.id} : undefined, info: ctx.info, commit: (made, place, edit) => {
      if (!current()) { ctx.info?.("Return to the original project and document to save the footprint."); return false; }
      if (def) {
        made.id = def.id;
        if (def.symbol) {
          made.symbol = def.symbol;
          if (def.schDrawing) made.schDrawing = def.schDrawing; else delete made.schDrawing;
          if (def.sourceSymbolShapes) made.sourceSymbolShapes = JSON.parse(JSON.stringify(def.sourceSymbolShapes)); else delete made.sourceSymbolShapes;
        }
        made.name = def.name === def.footprint?.name ? made.name : def.name;
        for (const k of [...PRESERVED_DEF_FIELDS, "state", "verified", "releaseNote"]) if (def[k] != null && !((k === "package" || k === "height") && made[k] != null)) made[k] = typeof def[k] === "object" ? JSON.parse(JSON.stringify(def[k])) : def[k];
        WafflePartBody.cloneModels(def, made);
        if (Array.isArray(made.footprints) && def.footprint?.name && !made.activeFootprint) made.activeFootprint = def.footprint.name;
        globalThis.WaffleLibraryStore?.syncActiveFootprint?.(made);
      } else {
        made.state = "draft";
      }
      // "Open in Footprint Editor" commits nothing yet: the editor's Save does, Cancel leaves the library alone.
      return edit ? (openFootprintEditor(ctx, made), true) : commit(made, place);
    }});
  }
  // Symbol and Footprint tabs edit copies of the same component. Apply just this
  // editor's changes to the live copy, keeping each geometry or list atomic.
  function editorContext(ctx, def, opts, kind) {
    const project = () => ctx.currentProject ? ctx.currentProject() : ctx.project;
    const owner = project(), S = WaffleLibraryStore, host = globalThis.WaffleNavHost;
    const held = host?.project?.() === owner && WaffleProjectSession.holdDraft(host);
    const currentDraft = () => held ? held()?.id === host.activeProjectId() && host.project() === project() : project() === owner;
    // Compare inline STEP data and stored model references by the same digest.
    const fields = d => new Map(Object.entries(S.normalised(d))
      .filter(([, v]) => v !== undefined).map(([k, v]) => [k, S.canonical(v)]));
    const original = def && owner.library.find(d => d.id === def.id);
    const base = original && fields(original);
    function reconcile(draft) {
      if (!currentDraft()) throw Error("Return to the original project and board revision to save this draft.");
      if (!base) return draft;
      const current = project().library.find(d => d.id === draft.id);
      if (!current) throw Error("This component was removed from the library. Your draft is still open.");
      const saved = fields(current), edits = fields(draft), merged = A.clone(current);
      for (const k of new Set([...base.keys(), ...edits.keys()])) {
        if (edits.get(k) === base.get(k)) continue;
        if (saved.get(k) !== base.get(k) && saved.get(k) !== edits.get(k))
          throw Error("“" + k + "” changed elsewhere. Undo your change to this field or match the saved value, then save again.");
        if (edits.has(k)) merged[k] = draft[k];
        else delete merged[k];
      }
      return merged;
    }
    if (kind === "pcb" && def && S.hoisted(def)) def = S.inflate(owner, def);
    return {def, asTab: !!opts?.asTab, info: ctx.info, library: owner.library, reconcile, commit: finishEditorCommit(ctx, kind), currentDraft};
  }
  // The inner copper layers of a project's boards.
  function innerLayers(project) {
    if (!project) return [];
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    return [...new Set((project.documents || []).filter(d => d.kind === "pcb").flatMap(d => WaffleStackup.copperLayers(d, defs).slice(1, -1)))];
  }
  function openFootprintEditor(ctx, def, opts) {
    return WaffleFootprintEditor.open({...editorContext(ctx, def, opts, "pcb"), innerLayers: () => innerLayers(projectOf(ctx)), reopenWizard: d => openWizard(ctx, d)});
  }
  function openSymbolEditor(ctx, def, opts) {
    return WaffleSymbolEditor.open(editorContext(ctx, def, opts, "schematic"));
  }
  // editor.js workflow() modules: the editor passes its context to open(ctx).
  const workflows = {
    "library-panel": {open: ctx => togglePanel(ctx)},
    // Place › Component (P P, P C): the Library panel comes to the front with its search focused, as Altium's Components panel.
    "library-place": {open: ctx => focusPanel(ctx)},
    "library-sources": {open: ctx => manageLibraries(ctx, () => panel?.render?.())},
    "footprint-wizard": {open: ctx => openWizard(ctx)},
    "footprint-editor": {open: ctx => { const sel = selectedDef(ctx); openFootprintEditor(ctx, sel?.footprint ? sel : null); }},
    "symbol-editor": {open: ctx => { const sel = selectedDef(ctx); openSymbolEditor(ctx, sel?.symbol ? sel : null); }},
    "edit-footprint": {open: ctx => { const sel = selectedDef(ctx); if (sel?.footprint) openFootprintEditor(ctx, sel); else ctx.info?.("Select a placed part to edit its footprint."); }},
    "edit-symbol": {open: ctx => { const sel = selectedDef(ctx); if (sel?.symbol) openSymbolEditor(ctx, sel); else ctx.info?.("Select a placed part to edit its symbol."); }}
  };
  function selectedDef(ctx) {
    const p = ctx.currentProject ? ctx.currentProject() : ctx.project, ids = ctx.selection?.() || [];
    for (const d of p.documents) for (const i of d.items) if (ids.includes(i.id) && i.kind === "part") return p.library.find(x => x.id === i.def);
    if (panel?.selected && panel.source === "project" && panel.node && !panel.node.hidden) return p.library.find(x => x.id === panel.selected) || null;
    return null;
  }
  if (globalThis.WaffleLazy?.register) {
    WaffleLazy.register("WaffleLibraryView", {
      scripts: ["packages/library/library-workspace.js"],
      css: ["packages/library/library-workspace.css"],
      deps: ["WaffleDocViews", "WaffleWindowedTable", "WaffleCatalogue"]
    });
  }
  globalThis.WaffleNavCommon?.ready?.(host => {
    host.registerAction("library-workspace", () => WaffleLibraryDockUI.openWorkspace());
  });

  return Object.freeze({ui, holdProject, workflows, panelApi, mountPanel, togglePanel, focusPanel, reveal: (def, source) => panel?.reveal(def, source), commitDef, checkLibrary, stateText, openLibraryFile, openPortableFiles, readPortable, exportLibrary, manageLibraries, addAlternateFootprintDialog, openWizard, openFootprintEditor, openSymbolEditor});
})();
