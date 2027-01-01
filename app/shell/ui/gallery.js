"use strict";
// The UI library's living gallery (docs/ui-library.md): every component in every state that can be
// shown at rest, drawn by the real stylesheets and the real builders (shell/ui/kit.js), inside the real app
// so the icon bank, WaffleSelectPopup, tooltips and the native-behaviour policies all apply.
// Open app/index.html#ui-gallery (development) or run the "ui-gallery" action. Theme and keyboard-focus
// switches sit in its toolbar; touch density follows the device (tests/browser-ui-gallery.cjs emulates it).
// Each section's id matches its entry in docs/ui-library.md.
globalThis.WaffleUIGallery = (() => {
  const K = () => globalThis.WaffleUIKit, doc = globalThis.document;
  let root = null;

  const specimen = (label, ...nodes) => {
    const s = K().el("div", "ui-gallery-specimen"), cap = K().el("span", "ui-gallery-caption", label), box = K().el("div", "ui-gallery-stage");
    box.append(...nodes); s.append(cap, box); return s;
  };
  const family = (id, title, note, ...specimens) => {
    const s = K().section(title, {note, level: 2}, ...specimens);
    s.id = "ui-" + id; s.classList.add("ui-gallery-family"); s.dataset.family = id;
    return s;
  };
  const disabled = node => { (node.matches("button,input,select,textarea") ? node : node.querySelector("button,input,select,textarea")).disabled = true; return node; };
  const focusDemo = node => { node.dataset.galleryFocus = ""; return node; };
  // A specimen on a drawing-like backdrop, for parts that sit over artwork (floating notices, overlay labels).
  const onArtwork = (label, ...nodes) => { const s = specimen(label, ...nodes); s.lastChild.classList.add("ui-gallery-canvas"); return s; };

  function sections() {
    const k = K(), b = k.button, sc = globalThis.WaffleShortcut;
    const marks = WaffleNavCommon.elWithAttributes("div", null, null, {role:"radiogroup", "aria-label":"Alignment"});
    marks.append(WaffleNavCommon.elWithAttributes("button", null, "ui-choice ui-choice-tinted ui-choice-marker", {type:"button", role:"radio", "aria-label":"Center", "aria-checked":"true"}));
    const modifier = WaffleNavCommon.elWithAttributes("button", "Add", "ui-choice ui-choice-tinted", {type:"button", "data-size":"touch", "aria-pressed":"true"});
    const textarea = () => { const t = k.el("textarea", "ui-field"); t.rows = 2; t.value = "Pin 1 is VDD.\nPin 2 is GND."; t.setAttribute("aria-label", "Notes"); return t; };
    const keycap = (binding, variant) => sc.render(binding, {variant});
    // Shortcut editor faces (keymap-editor.js): a binding chip, a conflicting one and the recorder.
    const shortcutChip = (binding, conflict) => {
      const c = k.el("span", "ui-chip ui-shortcut-chip"), edit = k.el("button", "ui-shortcut-edit"), remove = k.el("button", "ui-chip-remove", "×");
      edit.type = "button"; remove.type = "button"; remove.setAttribute("aria-label", "Remove " + binding);
      edit.append(keycap(binding, "inline")); edit.title = (conflict ? conflict + "\n" : "") + "Click to record a new key.";
      if (conflict) c.dataset.invalid = "true";
      c.append(edit, remove); return c;
    };
    const recorder = () => {
      const r = k.el("span", "ui-shortcut-recorder"), help = k.el("small");
      help.append("Press keys · ", keycap("Enter", "keycap"), " to finish · ", keycap("Escape", "keycap"), " to cancel");
      r.append(keycap("Mod+K", "inline"), help); return r;
    };
    const menu = () => {
      const m = k.el("div", "nav-menu ui-gallery-static"); m.setAttribute("role", "menu"); m.setAttribute("aria-label", "Specimen menu");
      const item = (label, key, dis) => {
        const i = k.el("button", "nav-menu-item"); i.type = "button"; i.setAttribute("role", "menuitem"); i.tabIndex = -1;
        i.append(k.el("span", null, label)); if (key) i.append(keycap(key, "inline")); if (dis) i.disabled = true; return i;
      };
      m.append(item("Cut", "Mod+X"), item("Copy", "Mod+C"), item("Paste", "Mod+V", true), k.el("hr"), item("Properties…"));
      return m;
    };
    // A job that lasts eight seconds.
    const checksJob = () => {
      let finish = null, tell = () => {}, done = 0;
      const total = 8, timer = setInterval(() => { if (++done < total) tell(); else finish("Checks finished"); }, 1000), ended = new Promise(resolve => { finish = resolve; });
      ended.then(() => clearInterval(timer));
      return {done: ended, cancel: () => finish("Checks cancelled"), subscribe: fn => { tell = () => fn({done, total}); tell(); }};
    };
    // A long job in a surface's footer (K.jobProgress).
    const jobFooter = () => {
      const foot = k.el("div", "ui-split-foot"), start = k.el("div", "ui-split-foot-start"), end = k.el("div", "ui-split-foot-end"), status = k.statusLine("Ready to run"), run = b("Run checks", {run: () => {
        const job = checksJob(), back = k.jobProgress(status, job, () => "Checking nets", run);
        run.disabled = true;
        job.done.then(text => { run.disabled = false; status.querySelector(".ui-status-text").textContent = text; back(run); });
      }});
      start.append(status); end.append(run); foot.append(start, end); foot.style.inlineSize = "100%"; return foot;
    };
    // The same in the status bar (K.statusJob).
    const jobBar = () => {
      const bar = k.el("div", "statusbar"), said = k.el("span", null, "Ready");
      bar.append(said); bar.style.inlineSize = "100%";
      return [bar, b("Run in status bar", {run: () => k.statusJob(checksJob(), () => "Checking nets", said)})];
    };
    // The problem marker card (problem-hover.js): severity dot, title, one line, the objects and small actions.
    const problemCard = () => {
      const t = k.el("div", "ui-tooltip is-card ui-gallery-static"), head = k.el("div", "ui-tooltip-head"), dot = k.el("span", "ui-dot");
      dot.dataset.tone = "danger";
      head.append(dot, k.el("strong", null, "Clearance"), k.el("span", "ui-tooltip-meta", "Error"));
      const actions = k.el("div", "ui-tooltip-actions"), b = k.el("button", "ui-button", "Show in messages");
      b.type = "button"; b.dataset.size = "sm"; b.dataset.variant = "quiet"; actions.append(b);
      t.append(head, k.el("div", "ui-tooltip-detail", "Measured 0.186 mm · required ≥ 0.2 mm"), k.el("div", "ui-tooltip-detail ui-tooltip-objects", "R12.1, Track GND"), actions);
      return t;
    };
    const tooltip = card => {
      const t = k.el("div", "ui-tooltip ui-gallery-static" + (card ? " is-card" : ""));
      if (card) { t.append(k.el("div", null, "R12 · 10 kΩ"), k.el("div", "ui-tooltip-detail", "0402 · Net VREF")); }
      else { t.append("Rotate selection "); t.append(keycap("Space", "keycap")); } // as WaffleTooltip draws data-tooltip-shortcut
      return t;
    };
    const toast = kind => { const t = k.el("div", "ui-toast ui-gallery-static is-shown", kind === "ok" ? "Saved Sensor board" : kind === "warn" ? "3 nets have no copper" : "Copied 4 parts"); t.dataset.kind = kind; return t; };
    // A table as a dialog shows it (the library's table rows in a dialog, a popover or a tool).
    const inDialog = node => { const d = k.el("div", "ui-dialog ui-gallery-static ui-gallery-dialog"); d.setAttribute("role", "group"); d.setAttribute("aria-label", "Dialog specimen"); d.append(node); return d; };
    const staticDialog = (busy = false) => {
      const d = k.el("div", "ui-dialog ui-gallery-static ui-gallery-dialog"); d.setAttribute("role", "group"); d.setAttribute("aria-label", busy ? "Busy dialog specimen" : "Dialog specimen");
      const h = k.el("h2", "ui-dialog-title", "Rename net");
      const body = k.el("div", "ui-dialog-body");
      const label = k.el("label", "ui-field-row"); label.append(k.el("span", null, "Name"), k.field({value: "VREF_2V5"}));
      body.append(label);
      const actions = k.el("div", "ui-dialog-actions"), status = k.statusLine(busy ? "Renaming on 3 sheets…" : "Used on 3 sheets", {busy});
      status.classList.add("ui-dialog-status");
      const rename = b("Rename", {variant: "primary"});
      // A run holds the actions that have one; Cancel stays live.
      if (busy) { actions.setAttribute("aria-busy", "true"); rename.inert = true; }
      actions.append(status, b("Cancel"), rename);
      d.append(h, body, actions); return d;
    };
    const liveDialog = () => {
      const name = k.field({value: "VREF", label: "Name"});
      globalThis.WaffleShell?.dialog({title: "Rename net", body: [name], status: k.statusLine("Used on 3 sheets"), initialFocus: name,
        actions: [{label: "Cancel", role: "dismiss"}, {label: "Rename", role: "primary", run: (d, signal) => new Promise(resolve => {
          const timer = setTimeout(resolve, 600);
          signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); });
        })}]});
    };
    // form:true: one Enter after typing the number applies the dialog, as a hand-built <form> dialog did. A specimen,
    // like liveDialog, not a product dialog: the dialog inventory (docs/dialog-inventory.md) lists only those.
    const formDialog = () => {
      const width = k.field({type: "number", value: "0.25", unit: "mm", label: "Width"});
      const spec = {title: "Track width", form: true, body: [k.propRow("Width", width), k.propRow("Lock", k.checkbox("Lock", {hideLabel: true}))], initialFocus: width,
        actions: [{label: "Cancel", role: "dismiss"}, {label: "Apply", role: "primary"}]};
      globalThis.WaffleShell.dialog(spec);
    };
    const modelessDialog = () => {
      const spec = {modeless: true, title: "Output log", body: [k.codeBlock("Ready")],
        actions: [{label: "Clear", role: "utility", run: d => { d.update({title: "Output log · Empty", body: [k.codeBlock("")]}); return false; }},
          {label: "Close", role: "dismiss"}]};
      // Keep the modeless specimen on the gallery's layer and remove it with the gallery.
      root.append(globalThis.WaffleShell.dialog(spec));
    };
    const table = () => {
      const t = k.el("table", "ui-table"), head = k.el("thead"), body = k.el("tbody"), tr = k.el("tr");
      for (const [h, n] of [["Designator"], ["Value"], ["Qty", true]]) { const th = k.el("th", n ? "is-number" : null, h); tr.append(th); }
      head.append(tr);
      const rows = [["C1–C4", "100 nF", "4"], ["R12", "10 kΩ", "1", "selected"], ["U3", "LDO 2.5 V", "1"], ["J1", "#REF!", "1", "error"]];
      for (const [d, v, q, st] of rows) {
        const r = k.el("tr"); if (st === "selected") r.setAttribute("aria-selected", "true");
        const vd = k.el("td", null, v); if (st === "error") vd.dataset.state = "error";
        r.append(k.el("td", null, d), vd, k.el("td", "is-number", q)); body.append(r);
      }
      t.append(head, body); return t;
    };
    const calcInput = k.el("details");
    calcInput.append(k.el("summary", "ui-disclosure-card", "R1"), k.el("div", null, "1 kΩ · Sensor board"));
    const clipRow = k.row({title: "Track", detail: "PCB · Top layer", selected: true}), clipList = k.list([clipRow], {label: "Clipboard"});
    clipRow.classList.add("ui-card-row");
    clipList.dataset.layout = "flush"; clipList.dataset.selectOnFocus = ""; clipList.tabIndex = 0;
    const projectHeading = k.el("summary", "ui-project-row"), projectGroup = k.el("details");
    const projectIcon = k.icon("project"); projectIcon.classList.add("tree-icon");
    projectHeading.append(projectIcon, k.el("span", "tree-label", "Sensor project")); projectGroup.append(projectHeading);
    const stackedList = k.list([k.row({title: "Standard", detail: "Four-layer board", selected: true})], {label: "Fabrication presets"});
    stackedList.dataset.layout = "stacked";
    const flushList = k.list([k.row({title: "Working design", selected: true}), k.row({title: "Saved file"})], {label: "Revisions"});
    flushList.dataset.layout = "flush"; flushList.tabIndex = 0;
    const reportActions = k.el("div", "ui-toolbar-actions"); reportActions.append(k.el("button", null, "Locate"));
    const tableScope = k.select(["All objects", "Selected objects"], {label: "Rows"}); tableScope.className = "ui-compact-field";
    const tableToolbar = k.toolbar([k.el("h2", null, "PCB list"), tableScope], {label: "PCB list"}); tableToolbar.dataset.table = "";
    const editorTabs = k.tabs(["Sensor board", "Power"], {value: "Sensor board", label: "Pane tabs"}); editorTabs.classList.add("ui-editor-tab-strip"); editorTabs.dataset.tabStrip = "pane";
    // A dock group's strip (dock.js): one face for every group; closable tabs whose × takes no room (it shows over the
    // label's end on hover and on the selected tab), and the counted overflow button for tabs that do not fit.
    const dockStrip = (names, value, hidden) => {
      const strip = k.el("div", "ui-tabs ui-editor-tab-strip"); strip.dataset.tabStrip = "dock"; strip.setAttribute("role", "tablist"); strip.setAttribute("aria-label", "Dock tabs");
      for (const name of names) {
        const wrap = k.el("span", "ui-tab-wrap editor-chrome-tab"), tab = k.el("button", "ui-tab"), close = k.closeButton(() => {}, "Close " + name);
        tab.type = "button"; tab.setAttribute("role", "tab"); tab.setAttribute("aria-selected", String(name === value)); tab.tabIndex = name === value ? 0 : -1;
        tab.append(k.el("span", "ui-tab-label", name));
        close.className = "ui-tab-close ui-chrome-action ui-chrome-action-compact ui-dismiss-glyph"; close.tabIndex = -1;
        wrap.append(tab, close); strip.append(wrap);
      }
      if (hidden) { const more = k.overflowButton(hidden); more.style.marginInlineStart = "auto"; strip.append(more); }
      return strip;
    };
    const dockTabs = dockStrip(["Properties", "Components", "Comments"], "Components");
    const dockOverflow = dockStrip(["Properties", "Components"], "Properties", 2); dockOverflow.style.inlineSize = "240px";
    // More documents than fit: the end fades and ⋯ lists them all (shell/ui/tab-overflow.js watches the strip once it is shown).
    const overflowTabs = k.tabs(["Sensor board", "Power", "USB", "CAN", "Accelerometer", "Main board"], {value: "Sensor board", label: "Documents"});
    overflowTabs.classList.add("ui-editor-tab-strip"); overflowTabs.dataset.tabStrip = "documents";
    const overflowBar = k.el("div", "ui-gallery-tabbar"); overflowBar.append(overflowTabs);
    const copperLayer = k.el("button", "layer-tab copper ui-layer-action ui-chrome-action", "Top"); copperLayer.type = "button"; copperLayer.setAttribute("aria-pressed", "true");
    const tabDismiss = k.el("button", "ui-icon-button ui-chrome-action ui-dismiss-glyph");
    tabDismiss.type = "button"; tabDismiss.setAttribute("aria-label", "Close tab");
    const orbitTools = k.el("div", "ui-canvas-tools ui-gallery-static"); orbitTools.dataset.canvasTools = "right";
    orbitTools.append(k.el("button", null, "View"));
    const orbit = k.el("canvas", "ui-viewport ui-gallery-static ui-gallery-art");
    orbit.dataset.interaction = "orbit"; orbit.setAttribute("aria-label", "3D orbit surface");
    const gridEditor = k.field({value: "10 kΩ", label: "Edit value"}); gridEditor.dataset.gridEditing = "";
    const underlinedTabs = k.tabs([["pins", "Pins"], ["body", "Body"]], {value: "pins", label: "Symbol views"}); underlinedTabs.dataset.underline = "";
    // A lower-triangular clearance matrix: empty cells inherit the minimum clearance (faint placeholder).
    const matrixTable = (() => {
      const kinds = ["Track", "Pad", "Via"], cells = {"Pad|Track": ["authored", "0.25"], "Via|Pad": ["override", "0.30"]};
      const t = k.el("table", "ui-matrix"), head = k.el("tr");
      head.append(k.el("th"), ...kinds.map(kind => { const th = k.el("th", null, kind); th.scope = "col"; return th; }));
      t.append(k.el("thead"), k.el("tbody")); t.tHead.append(head);
      kinds.forEach((row, r) => {
        const tr = k.el("tr"), th = k.el("th", null, row); th.scope = "row"; tr.append(th);
        kinds.forEach((col, c) => {
          const td = k.el("td");
          if (c <= r) {
            const [source, value] = cells[row + "|" + col] || ["inherited", ""];
            td.append(WaffleNavCommon.elWithAttributes("input", null, "ui-field ui-field-number", {
              "data-value-source": source, "aria-label": "Clearance " + row + " to " + col, placeholder: "0.20", value}));
          }
          tr.append(td);
        });
        t.tBodies[0].append(tr);
      });
      return t;
    })();
    const severityCell = b("W", {title: "Warning"});
    severityCell.classList.add("ui-severity-cell"); severityCell.dataset.severity = "warning";
    const art = ratio => { const a = k.el("span", "ui-gallery-art"); a.style.aspectRatio = ratio; return a; };
    const pageArt = art("4 / 3"); pageArt.classList.add("ui-page-art");
    const pageZoom = k.el("div", "ui-page-zoom"); pageZoom.append(pageArt.cloneNode());
    pageArt.style.maxWidth = "120px"; pageZoom.style.width = "160px";
    const detailPane = () => {
      const p = k.panel({title: "R12", actions: [k.iconButton("close", "Close", {size: "sm"})]});
      const matrix = k.section("Clearance matrix", {note: "Empty cells use the minimum clearance. Bold is set on this rule; an accent line overrides it for this part."}, matrixTable); matrix.querySelector(".ui-section-head").dataset.bleed = "";
      p.body.append(underlinedTabs,
        k.section("Component", {quiet: true}, k.propRow("Designator", k.field({value: "R12", label: "Designator"})),
          k.propRow("Value", k.field({value: "10", unit: "kΩ", type: "number", label: "Value"})), k.propRow("Footprint", "0402")),
        matrix, calcInput,
        k.section("Links", {actions: [k.button("Add", {size: "sm", variant: "quiet"})]},
          k.row({title: "Datasheet p. 12", icon: "book", detail: "Rev C", meta: "PDF"}),
          k.row({title: "Removed note", icon: "comment", state: "broken", detail: "Target deleted"})));
      return p;
    };

    // A button with a leading icon paints at its size, as every button does.
    const iconLabel = (label, name, size) => { const n = b(label, {variant: "quiet", size}); n.prepend(k.icon(name)); return n; };
    const menuEntries = [{label: "Gerber", run: () => {}}, {label: "ODB++", run: () => {}}];
    const fixedList = k.list([
      k.row({title: "AP2112K-3.3", detail: "LDO regulator · SOT-23-5", selected: true}),
      ...["R1", "R2", "R3", "C1", "C2", "C3", "U2", "J1", "J2"].map(title => k.row({title, meta: "0402"}))], {label: "Parts", fixed: true});
    const actionTable = () => {
      const t = table(), del = name => { const a = k.el("span", "ui-row-actions"); a.dataset.reveal = ""; a.append(k.iconButton("delete", "Remove " + name, {size: "sm"})); return a; };
      for (const tr of t.tBodies[0].rows) { const td = k.el("td", "is-number"); td.append(del(tr.cells[0].textContent)); tr.append(td); }
      t.tHead.rows[0].append(k.el("th", "is-number"));
      return t;
    };
    const well = (face, empty) => { const w = k.el("div", "ui-cad-well"); if (face) w.dataset.face = face; w.append(empty); return w; };
    // The edges (settled 2026-12-17): sections with a heading action, a flush table with a row glyph, a report table with
    // a number column and a locate glyph, a list with worded and glyph actions. Text starts on one edge; what ends a row
    // (a filled box, a glyph's or quiet label's ink, a last number) ends on the other.
    const edgeTable = (head, rows, {flush, glyph} = {}) => {
      const t = k.el("table", "ui-table"), hr = k.el("tr");
      if (flush) t.dataset.flush = "";
      t.append(k.el("thead"), k.el("tbody")); t.tHead.append(hr);
      for (const [h, n] of head) hr.append(k.el("th", n ? "is-number" : null, h));
      if (glyph) hr.append(k.el("th"));
      rows.forEach((cells, i) => {
        const tr = k.el("tr");
        if (i === 1) tr.setAttribute("aria-selected", "true");
        cells.forEach((text, c) => tr.append(k.el("td", head[c][1] ? "is-number" : null, text)));
        if (glyph) { const td = k.el("td"), a = k.el("span", "ui-row-actions"); a.dataset.reveal = ""; a.append(k.iconButton(glyph, glyph === "locate" ? "Show via " + cells[0] + " on the board" : "Remove pad " + cells[0], {size: "sm"})); td.append(a); tr.append(td); }
        t.tBodies[0].append(tr);
      });
      return t;
    };
    const edgeParts = () => [
      k.section("Pads", {actions: [b("Add pin", {variant: "quiet", size: "sm"})]}, edgeTable([["Pad"], ["Shape"]], [["1", "Round"], ["2", "Round"], ["3", "Square"]], {flush: true, glyph: "delete"})),
      k.section("Vias", {actions: [k.iconButton("plus", "Add via", {size: "sm"})]}, edgeTable([["Via"], ["Net"], ["Residual", true]], [["1", "GND", "0 mm"], ["3", "GND", "0.02 mm"]], {glyph: "locate"})),
      k.section("Snapshots", {}, k.list([
        k.row({title: "09:29:54 AM", meta: "20 KB", actions: [b("Restore", {size: "sm"}), b("Delete", {size: "sm"})], reveal: false}),
        k.row({title: "Imported settings", meta: "12 parts", selected: true, actions: [k.iconButton("delete", "Remove imported settings", {size: "sm"})]}),
        k.row({title: "No actions here", meta: "7 parts"})], {label: "Snapshots"}))];
    // A manager's side list: a badge on the row that cannot be removed, counts and a remove glyph on the others, a long
    // name that ellipsises before the count. Counts, badge and glyphs keep one x each, at rest, hovered or selected.
    const variantsSide = () => {
      const side = k.el("div", "ui-manager-side ui-gallery-side"), list = k.list([
        k.row({title: "Base design", meta: k.badge("Active")}),
        k.row({title: "Low cost", meta: "5 fitted", selected: true, actions: [k.iconButton("delete", "Delete Low cost", {size: "sm"})]}),
        k.row({title: "Evaluation kit", meta: "7 fitted", actions: [k.iconButton("delete", "Delete Evaluation kit", {size: "sm"})]}),
        k.row({title: "Evaluation kit for the second sensor board", meta: "12 fitted", actions: [k.iconButton("delete", "Delete Evaluation kit for the second sensor board", {size: "sm"})]})], {label: "Variants"});
      list.classList.add("ui-manager-side-list");
      side.append(k.section("Variants", {quiet: true, actions: [k.iconButton("plus", "New variant", {size: "sm"})]}, list));
      return side;
    };
    const parts = () => k.list([k.row({title: "R12", detail: "10 kΩ", meta: "0402"}), k.row({title: "C4", detail: "100 nF", meta: "0603"})], {label: "Rows"});

    return [
      family("button", "Buttons", "One face per variant: soft-fill secondary, primary, quiet and danger. Sizes sm, md (default) and lg.",
        specimen("Variants", b("Secondary"), b("Primary", {variant: "primary"}), b("Quiet", {variant: "quiet"}), b("Delete", {variant: "danger"})),
        specimen("Sizes", b("Small", {size: "sm"}), b("Medium"), b("Large", {size: "lg"})),
        specimen("Quiet toggle (in a toolbar)", k.toolbar([b("Pin", {variant: "quiet", pressed: true}), b("Pin", {variant: "quiet"})], {label: "View"})),
        specimen("States", b("Pressed", {pressed: true}), b("Disabled", {disabled: true}), b("Primary disabled", {variant: "primary", disabled: true}), focusDemo(b("Keyboard focus"))),
        specimen("With an icon", iconLabel("Show history", "history", "sm"), iconLabel("Locate", "locate"), k.menuButton("Export", menuEntries))),
      family("icon-button", "Icon buttons", "A square button around one icon; its label is the tooltip and accessible name.",
        specimen("Sizes", k.iconButton("search", "Search", {size: "sm"}), k.iconButton("settings", "Settings"), k.iconButton("layers", "Layers", {size: "lg"})),
        specimen("States", k.iconButton("grid", "Grid", {pressed: true}), k.iconButton("delete", "Delete", {disabled: true}), focusDemo(k.iconButton("plus", "Add"))),
        specimen("Icon set", ...[...document.querySelectorAll("symbol[id^=i-]")].map(symbol => k.iconButton(symbol.id.slice(2), symbol.id.slice(2))))),
      family("close", "Close button", "Dialogs and panels close with the shared close icon.",
        specimen("Default", k.closeButton(null)), specimen("Tab dismiss", tabDismiss), specimen("Disabled", disabled(k.closeButton(null)))),
      family("field", "Text and number fields", "28 px, 8 px text inset; numbers use the 80 px width with the unit beside them.",
        specimen("Text", k.field({value: "Sensor board", label: "Name"}), k.field({placeholder: "Placeholder", label: "Empty"})),
        specimen("Number with unit", k.field({type: "number", value: "0.15", unit: "mm", label: "Clearance"}), k.field({type: "number", value: "25", unit: "°C", label: "Ambient"})),
        specimen("States", k.field({value: "1.2.3", invalid: true, label: "Invalid"}), k.field({value: "Disabled", disabled: true, label: "Disabled"}), k.field({value: "U3 · SOT-23-5", readOnly: true, label: "Read only"}), focusDemo(k.field({value: "Focused", label: "Focused"})), WaffleNavCommon.elWithAttributes("input", null, "ui-field", {value: "Invalid length", "aria-label": "Rejected edit", "data-edit-rejected": "ink"})),
        specimen("Multiline", textarea()),
        specimen("With a button", k.fieldWith(k.field({value: "Sensor board", label: "Project"}), k.iconButton("locate", "Show on board")),
          k.fieldWith(k.field({placeholder: "New set", label: "New set"}), b("New", {size: "sm"}))),
        specimen("Short", k.field({value: "B", short: true, label: "Revision"}))),
      family("stepper", "Steppers", "28 px numeric well with an optional inline unit and centred − / + icon buttons.",
        specimen("Default", k.stepper({value: "20", min: 1, max: 100, step: 1, label: "Recent files"}), k.stepper({value: "5", min: 1, max: 60, step: 1, unit: "min", label: "Autosave interval"})),
        specimen("With unit", k.stepper({value: "0.15", min: 0.05, max: 10, step: 0.05, unit: "mm", label: "Grid"}), k.stepper({value: "64", min: 8, max: 512, step: 8, unit: "MB", label: "Cache size"})),
        specimen("States", k.stepper({value: "0", min: 1, invalid: true, unit: "min", label: "Invalid"}), k.stepper({value: "5", unit: "min", disabled: true, label: "Disabled"}), k.stepper({value: "12", unit: "mm", readOnly: true, label: "Read only"}), focusDemo(k.stepper({value: "12", unit: "mm", label: "Focused"})))),
      family("select", "Selects", "A native single-line select; WaffleSelectPopup opens its list.",
        specimen("Default", k.select([["mm", "Millimetres"], ["mil", "Mils"], ["in", "Inches"]], {value: "mm", label: "Units"})),
        specimen("Disabled", k.select(["Top Layer"], {disabled: true, label: "Layer"})),
        specimen("Open list", (() => {
          const l = k.el("div", "ui-select-list ui-gallery-static"); l.setAttribute("role", "listbox"); l.setAttribute("aria-label", "Units");
          for (const [t, st] of [["Millimetres", "selected"], ["Mils", "active"], ["Inches"]]) {
            const o = k.el("div", "ui-select-option" + (st === "active" ? " active" : ""), t); o.setAttribute("role", "option");
            o.setAttribute("aria-selected", String(st === "selected")); l.append(o);
          }
          return l;
        })()),
        specimen("Completion list", (() => {
          const l = k.el("div", "ui-select-list ui-gallery-static"); l.setAttribute("role", "listbox"); l.setAttribute("aria-label", "Suggestions"); l.dataset.completion = "";
          for (const [t, on] of [["InNet('GND')", true], ["InNetClass('Power')"], ["InComponent('U3')"]]) {
            const o = k.el("div", "ui-select-option", t); o.setAttribute("role", "option"); o.setAttribute("aria-selected", String(!!on)); l.append(o);
          }
          return l;
        })())),
      family("switch", "Switches", "An immediate on/off setting. The knob slides over --motion-toggle.",
        specimen("Off and on", k.switchRow("Snap to grid"), k.switchRow("Show pad numbers", {checked: true})),
        specimen("Disabled", k.switchRow("Unavailable", {disabled: true}), k.switchRow("Unavailable on", {checked: true, disabled: true})),
        specimen("Locked", k.switchRow("Snap to board grid", {checked: true, locked: "Set by the board's design rules"}), k.switchRow("Auto-save", {locked: "Turned off by your organisation"}))),
      family("checkbox", "Checkboxes", "A choice that applies with the form, or one of several.",
        specimen("States", k.checkbox("Unchecked"), k.checkbox("Checked", {checked: true}), k.checkbox("Mixed", {indeterminate: true}), k.checkbox("Disabled", {disabled: true}), k.checkbox("Disabled on", {checked: true, disabled: true})),
        specimen("With a sentence", k.checkbox("Include assembly drawings", {checked: true, detail: "Adds the top and bottom assembly pages to the package.", meta: k.badge("PDF")}))),
      family("radio", "Radio buttons", "One of a few exclusive options, all visible.",
        specimen("Group", k.radioGroup([["top", "Top side"], ["bottom", "Bottom side"], ["both", "Both sides", true]], {value: "top", label: "Side"})),
        specimen("Nothing chosen", k.radioGroup([["keep", "Keep project copy"], ["update", "Update from library"]], {label: "Source"})),
        specimen("With a sentence", k.radioGroup([{value: "merge", label: "Merge", detail: "Keeps both histories; the board shows each change once."},
          {value: "replace", label: "Replace", detail: "Takes the incoming board as it is."}], {value: "merge", label: "Combine"})),
        specimen("Canvas choices", marks, modifier),
        specimen("Checked row", Object.assign(k.radioGroup([["saved", "Saved snapshot"]], {value: "saved"}).firstElementChild, {className: "ui-radio-row ui-choice ui-choice-tinted"}))),
      family("slider", "Sliders", "4 px track with a 14 px primary thumb; 44 px touch hit height.",
        specimen("Default", k.slider({value: 65, min: 0, max: 100, label: "Opacity"}), k.slider({value: 25, min: 0, max: 100, disabled: true, label: "Disabled"}), focusDemo(k.slider({value: 50, min: 0, max: 100, label: "Focused"}))),
        specimen("With its value", k.slider({value: 65, min: 0, max: 100, label: "Opacity", output: value => value + " %"}))),
      family("color-well", "Color wells", "Compact 28 px swatch picker matching field height and control radius.",
        specimen("Default", k.colorWell({value: "#2563eb", label: "Copper"}), k.colorWell({value: "#16a34a", label: "Solder mask"}), k.colorWell({value: "#94a3b8", disabled: true, label: "Disabled"}), focusDemo(k.colorWell({value: "#d97706", label: "Focused"}))),
        specimen("No colour", k.colorWell({empty: true, label: "Fill"}))),
      family("segmented", "Segmented controls", "Two to five exclusive modes in a soft track; the chosen segment is raised and may carry a status tone.",
        specimen("Default", k.segmented([["2d", "2D"], ["3d", "3D"], ["split", "Split"]], {value: "2d", label: "View"})),
        specimen("Fills the row", (() => { const box = k.el("div"), group = k.segmented(["All", "Selected"], {value: "All", label: "Scope"});
          box.style.inlineSize = "280px"; group.dataset.fill = ""; box.append(group); return box; })()),
        specimen("Wraps", (() => { const box = k.el("div"), group = k.segmented(["Simple", "Top-Mid-Bot", "Full stack"], {value: "Simple", label: "Pad stack"});
          box.style.inlineSize = "180px"; group.dataset.fill = ""; box.append(group); return box; })()),
        specimen("Small", k.segmented([["a", "All"], ["e", "Errors"], ["w", "Warnings"]], {value: "e", label: "Filter", size: "sm"})),
        specimen("Status tones",
          k.segmented([["off", "Off", "off"], ["warn", "Warn", "warning"], ["err", "Error", "danger"], ["fatal", "Fatal", {tone: "danger", strong: true}]], {value: "warn", label: "Warning level", size: "sm"}),
          k.segmented([["off", "Off", "off"], ["warn", "Warn", "warning"], ["err", "Error", "danger"], ["fatal", "Fatal", {tone: "danger", strong: true}]], {value: "err", label: "Error level", size: "sm"}),
          k.segmented([["off", "Off", "off"], ["warn", "Warn", "warning"], ["err", "Error", "danger"], ["fatal", "Fatal", {tone: "danger", strong: true}]], {value: "fatal", label: "Fatal level", size: "sm"}))),
      family("tabs", "Tabs", "Switch between views of the same thing; one 2 px accent indicator.",
        specimen("Default", k.tabs([["general", "General"], ["rules", "Rules"], ["history", "History"]], {value: "rules", label: "Sections"})),
        specimen("Editor strip", editorTabs),
        specimen("Overflowing strip", overflowBar),
        specimen("Boxed", k.tabs([["lines", "Lines"], ["optimise", "Optimise"]], {value: "lines", label: "BOM views", boxed: true})),
        specimen("Strip", k.tabs([["bom", "Bill of materials"], ["parts", "Parts"], ["check", "Check"]], {value: "bom", label: "Views", strip: true})),
        specimen("Dock strip", dockTabs),
        specimen("Dock strip overflowing", dockOverflow)),
      family("chip", "Chips", "22 px, control radius; hairline off, raised neutral fill on. Never a pill or an accent fill.",
        specimen("Toggle", k.chip("Parts", {onToggle: () => {}, pressed: true}), k.chip("Wires", {onToggle: () => {}}), k.chip("Labels", {onToggle: () => {}})),
        specimen("Token", k.chip("net:GND", {onRemove: () => {}}), k.chip("layer:Top", {onRemove: () => {}}), k.chip("bad:value", {invalid: true})),
        specimen("With icon or thumbnail",
          k.chip("@U3", {icon: "chip", onOpen: () => {}, onRemove: () => {}}),
          k.chip("Region snip", {icon: "snip", onRemove: () => {}}),
          k.chip("Board crop", {thumb: "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="2" fill="#2d6cdf"/><path d="M3 11 7 7l3 3 3-4" fill="none" stroke="#ffffff" stroke-width="1.5"/></svg>'), onRemove: () => {}})),
        specimen("States", disabled(k.chip("Disabled", {onToggle: () => {}})), focusDemo(k.chip("Focused", {onToggle: () => {}})))),
      family("badge", "Badges, counts and dots", "Status ink on its tint. Counts use tabular figures.",
        specimen("Badges", k.badge("Draft"), k.badge("Ready", "success"), k.badge("Stale", "warning"), k.badge("Failed", "danger"), k.badge("Beta", "info"), k.badge("Linked", "accent"), WaffleNavCommon.elWithAttributes("span", "Applied", "ui-badge", {"data-outline": ""})),
        specimen("Counts", k.count(3), k.count(128, {tone: "warning"}), k.count(2, {tone: "danger", strong: true})),
        specimen("Dots", k.dot("success", {label: "Connected"}), k.dot("warning", {label: "Partial"}), k.dot("danger", {label: "Offline"}), k.dot("accent", {pulse: true, label: "Live"}), k.dot("accent", {size: "sm", label: "Compact"}))),
      family("avatar", "Avatars", "Initials for a person, a monogram for an extension. The hue is an identity colour, not a status.",
        specimen("Presence", ...[0, 1, 2, 3, 4].map(hue => k.avatar("YX".slice(0, 1 + hue % 2), {hue, label: "Collaborator " + (hue + 1)})), k.avatar("+3")),
        specimen("States", k.avatar("A", {hue: 0, state: "active", label: "Editing"}), k.avatar("B", {hue: 1, state: "away", label: "Viewing"}), k.avatar("C", {hue: 2, state: "stale", label: "Stale lock"}),
          k.avatar("D", {hue: 3, size: "sm", state: "active", label: "Editing"}), k.avatar("E", {hue: 4, size: "sm", label: "Viewing"})),
        specimen("Monogram", k.avatar("GS", {hue: 0, size: "lg", shape: "square", label: "Gerber Studio"}), k.avatar("IP", {size: "lg", shape: "square", label: "IPC Tools"}))),
      family("overlay-label", "Overlay labels", "A short label on a solid surface over artwork, in its end corner.",
        onArtwork("On artwork", k.overlayLabel("4L + flex"), WaffleNavCommon.elWithAttributes("button", "×", "ui-close", {type: "button", "aria-label": "Hide minimap", "data-fill": "overlay"}))),
      family("search", "Search fields", "A magnifier, the query, an optional match count and a clear button.",
        specimen("Empty", k.search({placeholder: "Search parts"})), specimen("With matches", k.search({value: "net:GND", count: "12 of 40", label: "Find"}))),
      family("keycap", "Keycaps and shortcuts", "WaffleShortcut renders every binding from the key map: keycaps for keys, inline for menus and hints. Mac shows glyphs and \"esc\".",
        specimen("Keycaps", keycap("Mod+Shift+P", "keycap"), keycap("Escape", "keycap"), keycap("Delete", "keycap")),
        specimen("Sequence", keycap("Mod+K Mod+S", "keycap")),
        specimen("Inline", keycap("Mod+S", "inline"), keycap("Mod+Shift+Z", "inline")),
        specimen("In a sentence", (() => { const p = k.el("p", "ui-gallery-filler"); p.append("Press ", keycap("Mod+K", "inline-keycap"), " to search commands."); return p; })()),
        specimen("Menu and tooltip", menu(), tooltip(false)),
        specimen("Command palette", k.list([
          k.row({title: "Route interactively", detail: "PCB", icon: "route", meta: keycap("Mod+Shift+R", "keycap"), selected: true}),
          k.row({title: "Place via", detail: "PCB", icon: "via", meta: keycap("V", "keycap")})], {label: "Commands"})),
        specimen("Shortcut editor", shortcutChip("Mod+D"), shortcutChip("Mod+C", "Mod+C is also Copy here."),
          k.el("span", "ui-shortcut-none", "Not set"), recorder())),
      family("section", "Section headers", "A heading with its actions on the same row and a hairline under it; no boxes.",
        specimen("With actions", k.section("Net classes", {count: 3, actions: [k.iconButton("plus", "Add class", {size: "sm"}), k.iconButton("settings", "Class options", {size: "sm"})]}, k.el("p", "ui-gallery-filler", "Content follows the hairline."))),
        specimen("With note", k.section("Clearance", {note: "Applies to every copper object on the board."})),
        specimen("Disclosure marker", k.el("div", "ui-section-head ui-disclosure-marker", "Clearance")),
        specimen("Collapsible", k.section("Advanced", {collapsible: true}, k.el("p", "ui-gallery-filler", "Shown while the section is open.")), k.section("Output options", {collapsible: true, open: false})),
        specimen("Actions under a list", k.section("Parts", {foot: [b("Remove", {size: "sm"}), b("Move up", {size: "sm"})]}, parts()))),
      family("prop-row", "Property rows", "Caption and value side by side; Properties, inspectors and settings.",
        specimen("Help and error lines", (() => { const box = k.el("div"); box.style.cssText = "display:grid;gap:8px;inline-size:360px";
          const lone = k.field({value: "VREF", label: "Net name"});
          box.append(k.propRow("Description", k.field({value: "Power stage", label: "Description"}), {stacked: true, help: "Shown in the BOM."}),
            k.propRow("Origin", "Library part", {stacked: true, error: "The part is missing."}), lone, k.el("span", "ui-prop-help", "Letters, digits and _ only.")); return box; })()),
        specimen("Rows", k.propRow("Designator", k.field({value: "U3", label: "Designator"})), k.propRow("Width", k.field({type: "number", value: "0.2", unit: "mm", label: "Width"})),
          k.propRow("Locked", k.switchRow("", {checked: true})), k.propRow("Package", "SOT-23-5"), k.propRow("Value", WaffleNavCommon.elWithAttributes("input", null, "ui-field", {value:"1k2k", "aria-label":"Value", "data-edit-rejected":""}), {error: "Not a resistance"})),
        specimen("Unit inside the field", k.propRow("X", k.field({value: "18.5", unit: "mm", label: "X (mm)"})), k.propRow("Rotation", k.field({value: "90", unit: "°", label: "Rotation (°)"})),
          k.propRow("Height", k.field({placeholder: "Library", unit: "mm", label: "3D height (mm)"})), k.propRow("Width", k.field({value: "0", unit: "mm", invalid: true, label: "Width (mm)"})),
          k.propRow("Gap", k.field({value: "0.2", unit: "mm", disabled: true, label: "Gap (mm)"}))),
        specimen("Segmented", k.propRow("Side", k.segmented(["Top", "Bottom"], {value: "Top", label: "Side"})),
          k.propRow("Pad stack", k.segmented(["Simple", "Top-Mid-Bot", "Full stack"], {value: "Simple", label: "Pad stack"}))),
        specimen("Switch at column start", ...[["Designator", true], ["Comment", false]].map(([caption, checked]) => {
          const row = k.switchRow("Show " + caption.toLowerCase(), {checked, hideLabel: true});
          return k.propRow(caption, row);
        })),
        specimen("Truncated value", k.propRow("Library", "Waffle standard parts · passive components · thick-film chip resistors, 0402", {clip: true})),
        specimen("Help", k.propRow("Prefix", k.field({value: "TP", short: true, label: "Prefix"}), {help: "Added before each test point's number."}),
          k.propRow("Font type", k.segmented(["Stroke", "TrueType", "BarCode"], {value: "Stroke", label: "Font type"}), {help: "Each type keeps its own settings."}),
          k.propRow("Clearance", k.field({value: "0", unit: "mm", label: "Clearance"}), {error: "Must be more than 0 mm"})),
        specimen("Stacked value", k.propRow("Name", (() => { const v = k.el("div"); v.append(k.field({value: "VREF", label: "Name"}), k.checkbox("Rename its net labels too", {checked: true})); return v; })(), {top: true})),
        specimen("Headline and code", k.propRow("Impedance", "50.2 Ω", {headline: true}), k.propRow("Query", "InNet('GND') and OnLayer('Top')", {code: true}))),
      family("settings-row", "Settings rows", "Hairline-separated setting rows with caption, help, trailing control, modified dot and hover Reset.",
        specimen("Group", k.settingGroup("Electrical checks", {actions: [k.button("Reset checks", {variant: "quiet", size: "sm"})]},
          k.settingRow("Duplicate part designators", k.segmented([["off", "Off", "off"], ["warn", "Warn", "warning"], ["err", "Error", "danger"], ["fatal", "Fatal", {tone: "danger", strong: true}]], {value: "fatal", label: "Duplicate part designators", size: "sm"}), {help: "Two or more schematic components use the same designator.", modified: true, onReset: () => {}}),
          k.settingRow("Autosave interval", k.stepper({value: "5", min: 1, max: 60, unit: "min", label: "Autosave interval"}), {help: "Time between recovery drafts after the first draft."}),
          k.settingRow("Net identifier scope", k.select(["Global", "Automatic", "Flat", "Hierarchical"], {value: "Global", label: "Net identifier scope"}), {help: "Controls how net labels, ports and sheet entries connect across sheets."}))),
        specimen("Slots", k.settingGroup("Updates", {actions: [k.button("Check now", {variant: "quiet", size: "sm"}), k.button("Open log", {variant: "quiet", size: "sm"})]},
          k.settingRow("Check for updates", k.switchRow("Check for updates", {checked: true, hideLabel: true}), {help: "Looks once a day.", badge: ["Beta", "info"]}),
          k.settingRow("Include previews", k.switchRow("Include previews", {hideLabel: true}), {depends: true}),
          k.settingRow("Update server", [k.field({value: "https://updates.example", label: "Update server"}), b("Test", {size: "sm"})], {stack: true})))),
      family("row", "List and tree rows", "One row shape for lists and trees: icon, title, detail, meta, actions on hover.",
        specimen("List", k.list([
          k.row({title: "Sensor board", icon: "board", detail: "PCB · Saved 2 min ago", meta: "v12"}),
          k.row({title: "Power", icon: "schematic", detail: "Sheet 2", selected: true, actions: [k.iconButton("delete", "Remove", {size: "sm"})], reveal: false}),
          k.row({title: "Removed view", icon: "dview", state: "broken", detail: "Target deleted"}),
          k.row({title: "Loading revision…", icon: "open", state: "pending", meta: k.spinner({size: "sm", label: "Loading"})})], {label: "Documents"})),
        specimen("Leading checkbox and dot", (() => { const check = k.el("input", "ui-checkbox"); check.type = "checkbox"; check.checked = true; check.setAttribute("aria-label", "Fitted");
          const list = k.list([k.row({title: "R12", lead: check, meta: "0402"}), k.row({title: "Stale footprint", lead: k.dot("warning", {label: "Stale"}), meta: "U3"}), k.row({title: "C4", icon: "part", meta: "0603"})], {label: "Parts"}); list.style.inlineSize = "280px"; return list; })()),
        specimen("Picker (Up, Down, Enter)", (() => { const box = k.el("div"); box.style.inlineSize = "280px"; const search = k.search({label: "Find a variant"});
          box.append(search, k.list(["Base design", "Low cost", "Evaluation kit"].map((title, i) => k.row({title, selected: i === 1})), {label: "Variants", onSelect: () => {}, search: search.input})); return box; })()),
        specimen("Context menu", k.list([k.row({title: "Low cost", meta: "5 fitted", menu: () => [{label: "Rename…", run: () => {}}, {label: "Duplicate", run: () => {}}, "-", {label: "Delete", run: () => {}}]}),
          k.row({title: "Evaluation kit", meta: "12 fitted"})], {label: "Variants"})),
        specimen("Pressable rows", k.list([k.row({title: "Open the board", icon: "board", press: true, run: () => {}}), k.row({title: "Board.PcbDoc", detail: "Opened 2 min ago", icon: "board"})], {label: "Start"})),
        specimen("Fixed height", fixedList),
        specimen("Flush list", flushList),
        specimen("Clipboard cards", clipList),
        specimen("Stacked list", stackedList),
        specimen("Project tree row", projectGroup),
        specimen("Tree", k.list([
          k.row({title: "Project", icon: "project", depth: 0, expanded: true}),
          k.row({title: "Schematics", icon: "folder", depth: 1, expanded: false}),
          k.row({title: "Board.PcbDoc", icon: "board", depth: 1, expanded: undefined, selected: true, current: true}),
          k.row({title: "AP2112K-3.3", icon: (() => { const g = k.el("span", "ui-row-icons"); g.append(k.icon("schematic"), k.icon("chip")); return g; })(), detail: "SOT-23-5", depth: 1}),
          k.row({title: "Notes", icon: "comment", depth: 1})], {role: "tree", label: "Project"})),
        specimen("Choice", k.list([
          k.row({title: "Shortest path", detail: "Fewest vias", checked: true}),
          k.row({title: "Fanout first", detail: "Escape BGAs, then route", checked: false})], {role: "radiogroup", label: "Strategy"}))),
      family("table", "Tables", "Sticky muted header; in a dialog, popover or tool 28 px rows (36 px with a field), one line per cell; tabular numbers; errors mark the cell.",
        specimen("Data table in a dialog", inDialog(table())),
        specimen("Pin fields", (() => {
          const t = k.el("table", "ui-table ui-sheet-fields"); t.dataset.tight = ""; t.setAttribute("aria-label", "Pins");
          t.innerHTML = "<thead><tr><th>Pin</th><th>Name</th><th>Length</th></tr></thead><tbody><tr><td>1</td><td></td><td></td></tr></tbody>";
          t.rows[1].cells[1].append(k.field({label: "Pin name", value: "VDD"}));
          t.rows[1].cells[2].append(k.field({label: "Length", type: "number", unit: "mm", value: 2.54}));
          return inDialog(t);
        })()),
        specimen("Row actions in a dialog", inDialog(actionTable())),
        specimen("Rows not in effect", (() => { const t = k.el("table", "ui-table"); t.innerHTML = "<thead><tr><th>Column</th><th>Maps to</th></tr></thead><tbody><tr><td>Designator</td><td>Reference</td></tr><tr aria-disabled='true'><td>Notes</td><td>Ignored</td></tr></tbody>"; return t; })()),
        specimen("Caption column", (() => { const box = k.el("div"); box.style.cssText = "inline-size:360px;--ui-prop-label:120px";
          const t = k.el("table", "ui-table"); t.dataset.caption = ""; t.innerHTML = "<tbody><tr><td>Net</td><td>VREF_2V5</td></tr><tr><td>Layer</td><td>Top copper</td></tr></tbody>";
          box.append(k.propRow("Board", "Sensor board"), t); return box; })()),
        specimen("Cell editor", gridEditor),
        specimen("Severity cell", severityCell),
        specimen("Analysis results", k.analysisTable(["Net", "Status"], [["VREF", "OK"]], cells => {
          const row = k.el("tr");
          row.append(...cells.map(value => k.el("td", null, value)));
          return row;
        }, {tableClass: "analysis-table"}))),
      family("viewport", "Design viewport", "Orbit uses the grab cursor over artwork.", specimen("Orbit", orbit), specimen("Orbit tools", orbitTools)),
      family("toolbar", "Toolbars", "Icon buttons, separators, a spacer and a search field on one row.",
        specimen("Default", k.toolbar([k.iconButton("select", "Select", {pressed: true}), k.iconButton("route", "Route"), "|", k.iconButton("undo", "Undo"), k.iconButton("redo", "Redo"), "->", k.search({placeholder: "Filter"})], {label: "Specimen tools"})),
        specimen("Wrapping", (() => { const t = k.toolbar([k.segmented([["sch", "Schematic"], ["pcb", "PCB"], ["drawing", "Drawing"]], {value: "sch", label: "Document kind", size: "sm"}), "->",
          k.el("span", null, "13 of 24 buttons"), k.button("Add separator", {variant: "quiet", size: "sm"}), k.button("Reset", {variant: "quiet", size: "sm"})], {label: "Specimen wrapping", wrap: true});
          t.style.maxInlineSize = "320px"; return t; })()),
        specimen("Captioned field", k.toolbar([k.toolbarField("Before", k.select(["Working design", "Rev B"], {value: "Rev B", label: "Before"})), k.button("Swap", {variant: "quiet", size: "sm"}),
          k.toolbarField("After", k.select(["Working design", "Rev B"], {value: "Working design", label: "After"}))], {label: "Compare"})),
        specimen("Units in fields", (() => { const unit = () => k.field({type: "number", value: "0.15", unit: "mm", label: "Clearance"});
          const table = k.el("table", "ui-table"); table.innerHTML = "<tbody><tr><td>GND</td><td></td></tr></tbody>"; table.rows[0].cells[1].append(unit());
          const box = k.el("div"); box.style.cssText = "display:grid;gap:8px;inline-size:420px";
          box.append(k.toolbar([k.toolbarField("Clearance", unit())], {label: "Units"}), table, k.settingRow("Clearance", unit())); return box; })()),
        specimen("Table header", tableToolbar), specimen("Table actions", reportActions),
        specimen("Current copper layer", copperLayer),
        specimen("Floating", (() => { const t = k.toolbar([k.pager({index: 2, count: 12, unit: "slide"}), k.el("span", "ui-toolbar-title", "Power stage"), "|", k.button("Notes", {variant: "quiet", size: "sm", pressed: false}), k.button("End", {variant: "quiet", size: "sm"})], {label: "Specimen presentation", floating: true}); t.classList.add("ui-gallery-floating"); return t; })()),
        specimen("Note formatting", k.toolbar([k.select([["text","Text"]], {label:"Paragraph style", native:true}), WaffleNavCommon.elWithAttributes("button", "B", null, {type:"button","aria-pressed":"true","aria-label":"Bold"}), WaffleNavCommon.elWithAttributes("input", null, "ui-field", {type:"url","aria-label":"Link URL","data-field-face":"paper",placeholder:"https://"})], {label:"Note formatting",floating:"editing"}))),
      family("menu", "Menus", "Menus and context menus come from WaffleContextMenu (popup, dropdown); shortcuts sit at the end.",
        specimen("Menu", menu()), specimen("Entries that explain", k.menuButton("Export", [{label: "Report (HTML)", title: "Every change with its before and after.", run: () => {}},
          {label: "Patch", title: "Only the changed objects, to apply to another copy.", run: () => {}}])), specimen("Menu button", (() => {
          const t = k.menuButton("Options", [{label: "Rename", run: () => {}}, {label: "Duplicate", run: () => {}}]); return t;
        })()), specimen("Command picks", (() => { const group = k.el("details", "ui-menu-picks"); group.open = true; group.append(WaffleNavCommon.elWithAttributes("summary", "Resistors", "ui-chrome-action ui-chrome-action-compact", {"data-fill": "soft"}), k.el("button", "selected", "10 kΩ, 0402")); return group; })())),
      family("popover", "Popovers, tooltips and hover cards", "Tooltips and hover cards are WaffleTooltip: small, never in the way, gone on camera moves.",
        specimen("Tooltip", tooltip(false)), specimen("Hover card", tooltip(true)), specimen("Problem card", problemCard()),
        specimen("Popover", (() => { const p = k.el("div", "ui-popover ui-gallery-static ui-gallery-popover"); p.append(k.propRow("Grid", k.field({type: "number", value: "0.1", unit: "mm", label: "Grid"}))); return p; })()),
        specimen("With its head", k.popover({title: "Snap", onClose: () => {}, body: [k.checkbox("Snap to grid", {checked: true}), k.checkbox("Snap to objects")]})),
        specimen("With a head action", (() => { const p = k.popover({title: "Repeat as channels", badge: k.badge("Selection"), onClose: () => {}, headActions: [k.iconButton("fit", "Show all channels", {size: "sm"})],
          body: [k.propRow("Prefix", k.field({value: "CH", label: "Prefix"}))], footStart: [b("Preview")], actions: [b("Repeat", {variant: "primary"})]}); p.style.inlineSize = "300px"; return p; })()),
        specimen("That commits", (() => { const p = k.popover({title: "Rename net", onClose: () => {}, body: [k.field({value: "VREF", label: "Name"})], status: "Used on 3 sheets",
          actions: [b("Rename", {variant: "primary"})]}); p.style.inlineSize = "300px"; return p; })()),
        specimen("Table", k.popover({title: "Clearances", table: true, onClose: () => {}, body: [table()]})),
        specimen("Caption column (labelWidth 160)", k.popover({title: "Copper pour", labelWidth: 160, onClose: () => {},
          body: [k.propRow("Clearance to other nets", k.field({type: "number", value: "0.3", unit: "mm", label: "Clearance to other nets"})), k.propRow("Thermal spokes", "4")]}))),
      family("dialog", "Dialogs and sheets", "WaffleShell.dialog: compact, title, body, one action row; centred in the window's safe area.",
        specimen("Dialog", staticDialog()), specimen("Busy", staticDialog(true)), specimen("Open one", b("Open dialog…", {run: liveDialog})),
        specimen("Modeless", b("Open log…", {run: modelessDialog})),
        specimen("A form (Enter after a number applies)", b("Open form dialog…", {run: formDialog}))),
      family("edges", "Edges", "Text starts on one edge; what ends a row ends on the other: a filled control's box, a quiet control's ink.",
        specimen("In a popover", (() => { const p = k.popover({title: "Edge probe", table: true, onClose: () => {}, body: edgeParts(), status: "3 pads", actions: [b("Apply", {variant: "primary"})]}); p.classList.add("ui-gallery-static"); p.style.inlineSize = "480px"; return p; })()),
        specimen("Side list", variantsSide())),
      family("toast", "Toasts and status lines", "WaffleToast.show for a brief notice; a status line for state inside a surface.",
        specimen("Toasts", toast("info"), toast("ok"), toast("warn")),
        specimen("Status lines", k.statusLine("Saved 2 minutes ago"), k.statusLine("Counting matches…", {busy: true}), k.statusLine("3 links are broken", {tone: "danger"}))),
      family("notice", "Notices", "An inline note about a surface's state: stale, offline, read-only, partial.",
        specimen("Warnings", k.notice({tone: "warning", items: ["No board outline.", "No plated holes."]}), k.notice({tone: "warning", title: "2 footprints are not in the selected files.", details: ["OPA_DUAL → SOIC-8", "LDO → SOT-223"]})),
        specimen("Tones", k.notice({text: "This view shows the saved revision."}), k.notice({tone: "info", title: "Read-only.", text: "Opened from a Git revision."}),
          k.notice({tone: "warning", title: "Stale.", text: "The board changed after this preview.", actions: [b("Refresh", {size: "sm"})]}),
          k.notice({tone: "danger", title: "Offline.", text: "The datasheet source cannot be reached.", actions: [b("Try again", {size: "sm"})]})),
        onArtwork("Floating", k.notice({tone: "warning", floating: true, title: "Rev B", text: "Released · read-only.", actions: [b("New revision", {size: "sm", variant: "primary"}), b("Revisions…", {size: "sm"})]}))),
      family("empty", "Empty states", "Say what is missing and offer the one action that fills it.",
        specimen("In a list", k.empty({title: "No saved views", text: "Save the current camera, layers and filter to come back to it.", actions: [b("Save view")]})),
        specimen("Plain", k.empty({text: "No matches for “net:VREF”."})),
        specimen("Under a section head", (() => { const box = k.el("div"); box.style.inlineSize = "320px";
          box.append(k.section("Results", {}, k.empty({text: "No results yet. Click Run to check the board."})),
            k.section("Variants", {}, Object.assign(k.list([], {label: "Variants"}), {}))); box.lastChild.querySelector(".ui-list").append(k.empty({text: "No variants yet."})); return box; })()),
        specimen("In a preview well", well(null, k.empty({title: "No preview", text: "Pick a footprint to see it here.", centred: true})),
          well("paper", k.empty({title: "No symbol", text: "Pick a part to see its symbol.", centred: true}))),
        specimen("A drawing and its label", ...[null, "paper"].map(face => { const w = k.el("div", "ui-cad-well"); if (face) w.dataset.face = face; w.style.cssText = "inline-size:180px;block-size:110px";
          const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"); svg.setAttribute("viewBox", "0 0 40 24");
          svg.innerHTML = '<rect x="12" y="4" width="16" height="16" fill="none" stroke="var(--ink)" stroke-width=".8"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/><circle cx="8" cy="16" r="1.4" fill="currentColor"/><path d="M9.4 8H12M9.4 16H12" stroke="var(--ink)" stroke-width=".8"/>';
          w.append(svg, k.overlayLabel("U3")); return w; }))),
      family("progress", "Progress and spinners", "A bar when progress is measurable, a spinner for a short unmeasured wait.",
        specimen("Determinate", k.progress({value: .4, label: "Exporting ODB++"})), specimen("Indeterminate", k.progress({label: "Reading datasheet"})),
        specimen("A long job in a footer", jobFooter()), specimen("A long job in the status bar", ...jobBar()), specimen("Spinners", k.spinner(), k.spinner({size: "sm"})), specimen("Placeholder", (() => { const s = k.el("div", "ui-skeleton ui-gallery-skeleton"); return s; })())),
      family("thumb", "Thumbnails", "Pages, slides, history steps and views; current has the accent ring.",
        specimen("Tiles", k.el("div", "ui-thumbs ui-gallery-thumbs")),
        specimen("Printed pages", pageArt, pageZoom, k.thumb({label: "Sheet 1", face: "print", art: art("1.414 / 1")})),
        specimen("Strip", (() => { const t = k.el("div", "ui-thumbs ui-gallery-strip"); t.dataset.strip = "row"; return t; })())),
      family("pager", "Pagers", "One way to step pages, slides, views, matches and history: previous, position, next.",
        specimen("Pages", k.pager({index: 2, count: 48})), specimen("Editable", k.pager({index: 2, count: 300, editable: true})),
        specimen("Matches", k.pager({index: 0, count: 9, unit: "match"})),
        specimen("At the end", k.pager({index: 11, count: 12, unit: "slide"})), specimen("Nothing yet", k.pager({count: 0, unit: "slide"}))),
      family("commit-graph", "Commit graph", "Proposed (History). Lanes for branches and merges on one canvas beside a virtual list; uncommitted work is dashed. Lane colours are identity hues, never status tones.",
        specimen("Branches, a merge and uncommitted work", k.el("div", "ui-gallery-graph ui-list")),
        specimen("Icons (proposed)", k.iconButton("history", "History"), k.iconButton("branch", "Branch"), k.iconButton("more", "More actions"))),
      family("steps", "Steps", "An ordered list of work with each step's state (macros, jobs, agent tools).",
        specimen("Replay", k.steps([{title: "Select net GND", state: "done", result: "12 objects"}, {title: "Set width 0.3 mm", state: "running", result: "Applying"},
          {title: "Run DRC", state: "skipped", result: "Condition false"}, {title: "Export Gerber", state: "failed", result: "No outline"}, {title: "Save"}])),
        specimen("With detail", k.steps([
          {title: "Inspect component U3", state: "done", result: "14 pins", detail: "inspect_component({component_id: \"U3\"})\n→ STM32G474 (42.1, 18.4 mm)", open: true},
          {title: "Run DRC", state: "done", result: "0 errors", detail: "run_drc() → 0 violations"}]))),
      family("diff", "Before and after", "Proposed and previewed changes.",
        specimen("Values", k.diff("0.15 mm", "0.20 mm"), k.diff("10 kΩ", "12 kΩ")),
        specimen("New value", k.diff(null, "0.20 mm")),
        specimen("Removed value", k.diff("0.20 mm", null)),
        specimen("File extension", WaffleNavCommon.elWithAttributes("code", "GTL", "ui-code", {"data-plain": ""})),
        specimen("Code and logs", k.codeBlock(["DRC 3 errors, 1 warning", "  Clearance  R12.1 ↔ Track GND  0.186 mm < 0.2 mm", "  Unrouted   VREF (2 pins)"])),
        specimen("Error span", (() => { const p = k.el("span", "ui-code"); p.append("width > ", k.el("span", "ui-error-span", "3 apples")); return p; })())),
      family("mention", "Mentions", "Inline @reference jump chips and plain collaborator handles.",
        specimen("Design target", (() => {
          const b = k.el("button", "ui-mention", "@R1");
          b.type = "button";
          b.dataset.galleryFocus = "";
          return b;
        })()),
        specimen("Quiet, in an answer", (() => {
          const p = k.el("p"), text = k.el("div", "ui-prose"), name = n => { const b = k.el("button", "ui-mention", n); b.type = "button"; b.dataset.quiet = ""; return b; };
          p.append("The pole of ", name("R1"), " and ", name("C1"), " sets the corner."); text.append(p); return text;
        })()),
        specimen("Person or unresolved", k.el("span", "ui-mention", "@alice"))),
      family("transcript", "Transcript", "AI requests, answers with citations and tool evidence.",
        specimen("Turns", k.el("div", "ui-transcript ui-gallery-transcript")),
        specimen("Page", (() => {
          const log = k.el("div", "ui-transcript"), x = k.el("section", "ui-exchange"), look = k.el("details", "ui-activity"), head = k.el("summary", "ui-activity-head");
          const text = k.el("div", "ui-prose"), p = k.el("p"), sources = k.el("ol", "ui-sources"), li = k.el("li"), b = k.el("button", "ui-source");
          log.dataset.page = ""; look.open = true; b.type = "button";
          head.append(k.el("span", "ui-activity-text", "Looked at VREF, checked the design rules"), k.icon("chevron"));
          look.append(head, k.steps([{title: "Looked at VREF", state: "done", result: "3 rows"}, {title: "Checked the design rules", state: "done"}]));
          p.append("VREF, SENSE_N and NC_4 have no copper", k.cite(1), "."); text.append(p);
          b.append(k.el("span", "ui-source-n", "1"), "Design rules"); li.append(b); sources.append(li);
          x.append(k.turn("user", "Which nets have no copper?"), k.turn("tool", look), k.turn("assistant", text), sources); log.append(x); return log;
        })()),
        specimen("First page", (() => {
          const p = k.el("section", "ui-opening"), list = k.el("ul", "ui-prompts");
          for (const [icon, q] of [["board", "Walk me through this board"], ["chip", "Is every supply pin decoupled well?"]]) {
            const li = k.el("li"), b = k.el("button", "ui-prompt"); b.type = "button"; b.append(k.icon(icon), k.el("span", null, q)); li.append(b); list.append(li);
          }
          p.append(k.el("h2", "ui-opening-title", "Sensor board"), k.el("p", "ui-opening-text", "7 parts, 6 nets"), list);
          return p;
        })())),
      family("composer", "Composer", "One field that holds what is attached, the question and its controls.",
        specimen("Composer", (() => {
          const c = k.el("div", "ui-composer"), t = k.el("textarea", "ui-field"), foot = k.el("div", "ui-composer-foot"), end = k.el("div", "ui-composer-end"), chips = k.el("div", "ui-chips");
          t.setAttribute("aria-label", "Question"); t.placeholder = "Ask about Sensor board"; t.dataset.galleryFocus = "";
          chips.append(k.chip("U1", {icon: "chip", onRemove() {}}));
          end.append(k.button("Ask", {variant: "primary", size: "sm"}));
          foot.append(k.iconButton("plus", "Add context", {size: "sm"}), k.button("Review", {variant: "quiet", size: "sm"}), end);
          c.append(chips, t, foot); c.style.inlineSize = "340px";
          return c;
        })()),
        specimen("Line under it", (() => { const p = k.el("p", "ui-composer-note"), s = k.el("span", "ui-composer-status", "Changes apply by themselves."); s.dataset.tone = "warning"; p.append(s, "Shares Sensor board"); return p; })())),
      family("recording", "Recording indicator", "A dot with a halo while a macro records.", specimen("Recording", k.recording("Recording · 4 steps"), k.recording("Recording · 4 steps", {size: "sm"}))),
      family("splitter", "Splitters", "1 px divider, 4 px hit area (16 px on touch), lit on hover, drag and keyboard focus.",
        specimen("Vertical", (() => { const w = k.el("div", "ui-gallery-split"); w.append(k.el("div", null, "List"), k.splitter({label: "Resize list"}), k.el("div", null, "Detail")); return w; })()),
        specimen("Horizontal", (() => { const w = k.el("div", "ui-split ui-gallery-split"); w.dataset.orientation = "vertical"; w.append(k.el("div", null, "List"), k.splitter({orientation: "horizontal", label: "Resize detail"}), k.el("div", null, "Detail")); return w; })())),
      family("drag", "Drag handles and drop targets", "Handles keep the arrow cursor; targets say ready, over, denied or busy.",
        specimen("Handle", (() => { const r = k.row({title: "Step 2", detail: "Drag to reorder"}); r.prepend(k.dragHandle()); r.style.gridTemplateColumns = "auto auto minmax(0,1fr)"; return r; })()),
        specimen("Targets", ...["ready", "over", "denied", "busy"].map(state => k.dropState(k.el("div", "ui-gallery-drop", state), state))),
        specimen("Insertion line", k.el("div", "ui-drop-line")),
        specimen("Reorderable list", (() => {
          // K.reorderable: Alt+↑/↓ or a handle (mouse, pen, touch) moves a row; the caller redraws.
          const names = [["Select", "select"], ["Route track", "route"], ["Separator"], ["Measure distance", "measure"]];
          const list = k.list([], {label: "Reorderable rows"});
          const draw = () => list.replaceChildren(...names.map(([title, icon]) => k.row({title, icon,
            actions: [k.iconButton("close", "Remove " + title, {size: "sm"})]})));
          draw();
          return k.reorderable(list, {onMove: (from, to) => { names.splice(to, 0, ...names.splice(from, 1)); draw(); }});
        })())),
      family("panel", "Panels and list-detail", "A panel: heading with actions, scrolling body, footer. Detail panes reuse sections and property rows.",
        specimen("Inspector", detailPane()),
        specimen("Overlay drawers", ...["workspace", "sheet"].map(edge => Object.assign(k.el("aside", "ui-drawer ui-gallery-static", edge === "sheet" ? "Columns" : "Workspace"), {style: `--ui-drawer-shadow:var(--elev-${edge}-drawer);background:var(--surface);padding:var(--s-8)`}))),
        specimen("Manager rhythm", (() => {
          const split = k.el("div", "ui-split-manager ui-gallery-split-demo"), side = k.el("div", "ui-manager-side"), main = k.el("div", "ui-manager-main");
          const sideList = titles => { const l = k.list(titles.map(title => k.row({title, meta: "7"})), {label: "Variants", followFocus: true, onSelect: () => {}}); l.classList.add("ui-manager-side-list"); return l; };
          side.append(k.search({label: "Filter variants", placeholder: "Filter variants"}), k.section("Variants", {quiet: true, actions: [k.iconButton("plus", "New variant", {size: "sm"})]}, sideList(["Base design", "Low cost"])),
            k.section("Shared", {quiet: true, note: "Variants other boards use."}, sideList(["Evaluation kit"])));
          const bar = k.el("div", "ui-manager-bar"); bar.append(k.el("span", null, "Low cost"), b("Duplicate", {size: "sm"}));
          const detail = k.section("Fitted", {}, k.propRow("Parts", "54 of 62"));
          main.append(bar, detail); split.append(side, main); split.style.blockSize = "300px"; return split; })()),
        specimen("Master-detail manager", (() => {
          const split = k.el("div", "ui-split-manager ui-gallery-split-demo");
          split.style.setProperty("--ui-manager-side", "144px");
          const side = k.el("div", "ui-manager-side"), list = k.el("div", "ui-manager-side-list");
          list.setAttribute("role", "listbox"); list.setAttribute("aria-label", "Specimen groups");
          list.append(k.row({title: "Base", meta: "7"}), k.el("div", "ui-manager-side-sep"), k.row({title: "Low-cost", meta: "2", selected: true}));
          const foot = k.el("div", "ui-manager-side-foot");
          foot.append(k.field({placeholder: "New", label: "New group"}), b("New"));
          side.append(list, foot);
          const main = k.el("div", "ui-manager-main"), bar = k.el("div", "ui-manager-bar");
          bar.append(k.el("span", "ui-section-title", "Low-cost"), k.badge("Active", "accent"));
          const wrap = k.el("div", "ui-manager-table-wrap"), tbl = table();
          tbl.dataset.flush = ""; wrap.append(tbl);
          main.append(bar, wrap);
          split.append(side, main);
          return split;
        })()),
        specimen("Side list with a new item being named", (() => {
          // The + appends a row and names it in place (K.nameRow); this specimen shows the field before it is focused.
          const side = k.el("div", "ui-manager-side ui-gallery-side"), naming = k.row({title: ""});
          const list = k.list([k.row({title: "Base design", meta: k.badge("Active"), selected: true}), k.row({title: "Low cost", meta: "5 fitted"}), naming], {label: "Variants"});
          list.classList.add("ui-manager-side-list");
          side.append(k.section("Variants", {quiet: true, actions: [k.iconButton("plus", "New variant", {size: "sm"})]}, list));
          k.nameRow(naming, {value: "Variant 4", label: "New variant name"});
          return side;
        })()),
        specimen("Live PCB workspace", (() => {
          const split = k.el("div", "ui-split-workspace ui-gallery-split-demo");
          split.style.setProperty("--ui-workspace-side", "168px");
          const ctrl = k.el("div", "ui-workspace-controls"), sec = k.el("div", "ui-workspace-sec"), hd = k.el("div", "ui-workspace-sec-hd");
          hd.append(k.el("span", null, "Setup"));
          sec.append(hd, k.propRow("Pitch", k.field({type: "number", value: "1.0", unit: "mm", label: "Pitch"})));
          ctrl.append(sec);
          const stage = k.el("div", "ui-workspace-stage"), shd = k.el("div", "ui-workspace-stage-hd");
          shd.append(k.el("span", null, "Preview"), k.badge("28 vias", "success"));
          const well = k.el("div", "ui-cad-well ui-gallery-cad");
          const stats = k.el("div", "ui-stat-grid");
          for (const [l, v, tone] of [["Placed", "28 vias", "success"], ["Max gap", "1.00 mm", null]]) {
            const c = k.el("div", "ui-stat-cell"), val = k.el("span", "ui-stat-value", v);
            if (tone) val.dataset.tone = tone;
            c.append(k.el("span", "ui-stat-label", l), val); stats.append(c);
          }
          stage.append(shd, well, stats);
          split.append(ctrl, stage);
          return split;
        })())),
      family("tool-surface", "Tool surfaces", "Dockable and tearable CAD tools hosted in WaffleDock. The dock tab strip is a tool's title bar and carries its controls. Container queries adapt the layout at 719, 599 and 419 px of the tool's own width.",
        ...(() => {
          // The real component in each host state (WaffleToolSurface.specimen), not a copy of its DOM,
          // under a specimen of its dock group's tab strip: the strip is the tool's title bar and
          // takes its chrome the way WaffleDock's does (the two ui-tool-strip slots).
          const T = globalThis.WaffleToolSurface;
          const makeTool = (id, host, tabs, narrow) => {
            const frame = k.el("div", "ui-gallery-tool" + (narrow ? " ui-gallery-tool-narrow" : ""));
            let slots = null;
            if (tabs) {
              const strip = dockStrip(tabs, "Via fencing"), lead = k.el("span", "ui-tool-strip-lead"), end = k.el("span", "ui-tool-strip-end"), tail = k.el("span", "ui-gallery-strip-end");
              tail.append(end);
              if (host === "float") tail.append(k.el("button", "dock-float-dock ui-chrome-action ui-chrome-action-compact", "Dock"));
              const more = k.iconButton("more", "More panels", {size: "sm"});
              more.setAttribute("aria-label", "More panels, " + (host === "float" ? "floating window" : "right side bar"));
              tail.append(more);
              strip.append(lead, tail); frame.append(strip);
              slots = {lead: host === "float" ? lead : null, end};
            }
            frame.append(T.specimen({id: "gallery-" + id, title: "Via fencing", host, tabbed: !!tabs, slots,
              badge: k.badge("28 vias", "success"),
              actions: host === "float" ? k.button("Options", {size: "sm"}) : null,
              content: k.propRow("Pitch", k.field({type: "number", value: "1.2", unit: "mm", label: "Pitch"})),
              footer: b("Place", {variant: "primary"})}));
            return frame;
          };
          // A floating window (and the bottom bar) has one bar: tab, badge, header actions, Pop out,
          // Dock. A side bar keeps the badge in a row under its tabs. A torn-off window has no
          // strip: its header shows the badge and Dock back.
          return [
            specimen("Floating", makeTool("float", "float", ["Via fencing"], false)),
            specimen("Docked narrow", makeTool("docked", "right", ["Properties", "Via fencing"], true)),
            specimen("Torn-off window", makeTool("window", "window", null, false)),
            specimen("Caption column (labelWidth 160)", (() => { const frame = k.el("div", "ui-gallery-tool"), body = k.el("div");
              body.append(k.propRow("Clearance to other nets", k.field({type: "number", value: "0.3", unit: "mm", label: "Clearance to other nets"})), k.propRow("Thermal spokes", "4"));
              frame.append(T.specimen({id: "gallery-label-width", title: "Copper pour", host: "window", labelWidth: 160, content: body})); return frame; })())
          ];
        })()),
    ];
  }

  function fillLate(node) {
    const k = K();
    const overflowTabs = node.querySelector(".ui-gallery-tabbar > .ui-editor-tab-strip");
    if (overflowTabs) globalThis.WaffleLazy.need("WaffleTabOverflow").then(o => o.watch(overflowTabs), () => {});
    const tiles = node.querySelector(".ui-gallery-thumbs");
    tiles?.append(k.thumb({label: "1", art: art("1 / 1.414"), current: true}), k.thumb({label: "2", art: art("1 / 1.414")}), k.thumb({label: "3", state: "pending"}), k.thumb({label: "4", state: "failed", art: art("1 / 1.414")}));
    node.querySelector(".ui-gallery-strip")?.append(...["Overview", "Power stage", "Sensor", "Layout"].map((label, i) =>
      k.thumb({label: (i + 1) + "  " + label, art: art("16 / 9"), current: i === 1, state: i === 3 ? "pending" : undefined})));
    const t = node.querySelector(".ui-gallery-transcript");
    t?.append(k.turn("user", "Which nets have no copper?"),
      k.turn("tool", "query nets where copper = 0 · 3 results"),
      k.turn("assistant", ["VREF, SENSE_N and NC_4 have no copper ", k.cite(1), "."]));
    function art(ratio) { const a = k.el("span", "ui-gallery-art"); a.style.aspectRatio = ratio; return a; }
    const graph = node.querySelector(".ui-gallery-graph");
    if (graph) {
      globalThis.WaffleLazy.need("WaffleCommitGraph").then(CG => {
        const entries = [["working", "Working design", ["e1"], true], ["e1", "Rotate R2", ["c1"], true], ["c1", "Merge review", ["c2", "c4"]],
          ["c2", "Fab notes", ["c3"]], ["c4", "Check creepage", ["c5"]], ["c3", "Reroute supply", ["c5"]], ["c5", "Add sensor interface", []]];
        const rows = CG.lanes(entries.map(([revision, , parents, pseudo]) => ({revision, parents, pseudo})));
        const canvas = k.el("canvas"), width = CG.width(rows) + 4;
        canvas.setAttribute("aria-hidden", "true");
        graph.style.setProperty("--ui-graph-w", width + "px");
        graph.setAttribute("role", "listbox"); graph.setAttribute("aria-label", "Commit graph specimen");
        graph.append(canvas, ...entries.map(([, title], i) => k.row({title, selected: i === 2, depth: undefined})));
        const h = graph.querySelector(".ui-row").getBoundingClientRect().height || 24;
        CG.paint(canvas, {rows, first: 0, last: rows.length, top: 0, rowHeight: h, width, height: h * rows.length,
          nodes: i => i === 0 ? {kind: "working"} : i === 1 ? {kind: "step"} : {kind: i === 2 ? "merge" : "commit", solid: true, current: i === 2}});
      }).catch(() => {});
    }
  }

  function mount() {
    if (root?.isConnected) { root.focus(); return root; }
    const k = K();
    root = k.el("div", "ui-gallery ui-fullwindow pane-scroll");
    root.setAttribute("role", "region"); root.setAttribute("aria-label", "Component gallery"); root.tabIndex = -1;
    const html = doc.documentElement;
    const theme = k.segmented([["light", "Light"], ["dark", "Dark"]], {value: html.dataset.theme === "light" ? "light" : "dark", label: "Theme",
      onChange: v => { html.dataset.theme = v; html.style.colorScheme = v; }});
    const keys = k.switchRow("Keyboard focus", {onChange: on => {
      if (on) { html.dataset.focusNav = "keys"; for (const n of root.querySelectorAll("[data-gallery-focus]")) n.classList.add("ui-gallery-focus-on"); root.querySelector("[data-gallery-focus]")?.focus(); }
      else delete html.dataset.focusNav;
    }});
    const head = k.toolbar([k.el("h1", "ui-gallery-title", "Component gallery"), "->", theme, keys, k.button("Close", {run: unmount})], {label: "Gallery"});
    head.classList.add("ui-gallery-head", "ui-fullwindow-bar");
    const body = k.el("div", "ui-gallery-body");
    body.append(...sections());
    root.append(head, body);
    fillLate(root);
    // The Start page opens on launch; on the gallery page it would cover the specimens.
    const quiet = () => { for (const d of doc.querySelectorAll("dialog.sp-dialog[open]")) d.close(); };
    quiet();
    for (let i = 1; i <= 20; i++) setTimeout(quiet, i * 150);
    doc.body.append(root);
    root.addEventListener("keydown", event => { if (event.key === "Escape" && event.target === root) unmount(); });
    if (!WaffleNavHost.focusMoved()) root.focus({preventScroll: true});
    return root;
  }
  function unmount() {
    root?.remove(); root = null;
    if (globalThis.location?.hash === "#ui-gallery") globalThis.history?.replaceState?.(null, "", globalThis.location.pathname + globalThis.location.search);
  }
  globalThis.WaffleNavHost?.registerAction?.("ui-gallery", mount);
  return {mount, unmount, families: () => sections().map(s => s.dataset.family)};
})();
