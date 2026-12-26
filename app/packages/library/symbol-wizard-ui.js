"use strict";
if (!globalThis.WaffleSymbolEditor && typeof require === "function") try { require("./symbol-editor.js"); } catch {}
// The Symbol Wizard's dialog. The parser, layouts and headless entry point are symbol-wizard.js (WaffleSymbolWizard).
//   open(ctx), workflows["symbol-wizard"]
globalThis.WaffleSymbolWizardUI = (() => {
  const Lib = () => globalThis.WaffleLibrary;
  const {G, ROLES, ROLE_LABEL, UNIQUE, SAMPLES, detect, pinsOf, check, layout, symbolOf, kind, definition, readFile} = globalThis.WaffleSymbolWizard;


  // ------------------------------------------------------------------ dialog
  const footprintChoices = library => globalThis.WaffleSymbolEditor?.footprintChoices?.(library, {uniquePads: true}) || [];

  function open(ctx = {}) {
    const L = Lib(), P = globalThis.WaffleLibraryPanelUI, ui = P.ui, el = ui.el, K = globalThis.WaffleUIKit;
    if (!globalThis.WaffleCatalogue) globalThis.WaffleLazy?.need?.("WaffleCatalogue")?.catch?.(e => globalThis.WaffleNavHost?.info?.(e.message));
    const project = () => ctx.currentProject ? ctx.currentProject() : ctx.project;
    const library = () => ctx.library || project()?.library || [];
    const applying = typeof ctx.apply === "function";
    const st = {text: ctx.text || "", mode: "auto", header: undefined, roles: null, edits: {}, layout: "function", preset: "dual", pitch: G, length: 2 * G, power: "separate",
      activeLow: "overbar", smart: true, split: true, units: "mm", name: ctx.name || "", prefix: ctx.prefix || "U", value: "", description: "", footprint: "", gate: 1};
    let table, result = {pins: [], notes: []}, issues = [], model = null, drawing = null, preview = null, error = "", sourceError = "", d = null;

    // ---- rail: Pin table
    const ta = el("textarea", null, "ui-field sw-paste"); ta.rows = 7; ta.spellcheck = false; ta.value = st.text; ta.setAttribute("aria-label", "Pin table");
    ta.placeholder = "Paste a pin table from a datasheet or spreadsheet: tab, comma or space separated.\n1 VDD power\nPA0 / ADC_IN0 12 I/O\n3\tnRESET\tinput";
    const sample = K.select([["", "Sample"], ...Object.entries(SAMPLES).map(([k, s]) => [k, s.name + " (" + s.style + ")"])], {label: "Sample table"});
    sample.onchange = () => {
      const s = SAMPLES[sample.value];
      if (!s) return;
      st.prefix = s.prefix;
      sample.value = "";
      setText(s.text, s.name, st.mode);
    };
    const importBtn = K.button("Open file…", {variant: "quiet", size: "sm", run: () => importFile(),
      title: "CSV or TSV (also a spreadsheet saved as CSV), KiCad .kicad_sym, or the components of an Altium SchLib or SchDoc"});
    const modeSel = K.select([["auto", "Auto"], ["tab", "Tab"], ["csv", "Comma"], ["semicolon", "Semicolon"], ["columns", "Two or more spaces"], ["space", "Spaces (PDF text)"]], {label: "Split columns by"});
    modeSel.onchange = () => { st.mode = modeSel.value; st.roles = null; refreshSource(true); };
    const headRow = K.checkbox("First row is a header", {onChange: on => { st.header = on; st.roles = null; refreshSource(true); }}), headChk = headRow.querySelector("input");
    const libPick = K.select([], {label: "Symbol in the library file"}); libPick.hidden = true;
    for (const s of [sample, libPick]) s.classList.add("sw-pick");
    const detected = el("small"); detected.setAttribute("role", "status");
    const mapping = el("div"); mapping.setAttribute("role", "group"); mapping.setAttribute("aria-label", "Column roles");
    const flag = (text, key, title) => { const row = K.checkbox(text, {checked: st[key], onChange: on => { st[key] = on; refreshPins(); }}); row.title = title; return K.propRow("", row); };
    const pinTable = K.section("Pin table", {actions: [importBtn, sample, libPick]}, ta, detected, K.propRow("Columns", modeSel), K.propRow("", headRow),
      flag("Smart typing", "smart", "GND, VSS, VDD and VCC are power and NC is no-connect, whatever the type column says"),
      flag("Split “A / B” names", "split", "PA0 / ADC_IN0 becomes pin PA0 with alternate function ADC_IN0"), mapping);
    let sourceFrame = 0, fileRequest = 0;
    const queueSource = () => {
      fileRequest++;
      if (!sourceFrame) sourceFrame = requestAnimationFrame(() => {
        sourceFrame = 0;
        if (ta.value !== st.text) refreshSource(true);
      });
    };
    ta.oninput = e => { if (!e.isComposing) queueSource(); };
    ta.addEventListener("compositionstart", () => { fileRequest++; cancelSource(); });
    ta.addEventListener("compositionend", queueSource);
    function cancelSource() {
      if (sourceFrame) cancelAnimationFrame(sourceFrame);
      sourceFrame = 0;
    }
    async function importFile() {
      const pick = ctx.pickFile || globalThis.WaffleIO?.pickFile;
      if (!pick) { error = "This build has no file chooser."; renderIssues(); return; }
      const request = ++fileRequest;
      const current = () => d.open && request === fileRequest;
      try {
        const f = await pick([".csv", ".tsv", ".txt", ".kicad_sym", ".SchLib", ".schlib", ".SchDoc", ".schdoc"]);
        if (!f || !current()) return;
        const r = await readFile(f);
        if (!current()) return;
        libPick.hidden = true;
        if (r.kind === "table") { setText(r.text, String(f.name || "").replace(/\.[^.]+$/, "")); return; }
        const usable = r.symbols.filter(s => s.text);
        if (!usable.length) throw Error("The library has no symbols with pins.");
        libPick.replaceChildren(...usable.map((s, i) => new Option(s.name + " · " + WaffleI18n.plural(s.pins, "pin"), String(i))));
        libPick.hidden = usable.length < 2;
        libPick.onchange = () => { const s = usable[+libPick.value]; setText(s.text, s.name); };
        setText(usable[0].text, usable[0].name);
      } catch (e) { if (current()) { error = e.message; renderIssues(); } }
    }
    function setText(text, name, mode = "auto") {
      fileRequest++;
      ta.value = text;
      if (name) st.name = name;
      st.roles = null; st.edits = {}; st.header = undefined;
      st.mode = modeSel.value = mode;
      syncMeta();
      refreshSource(true);
    }

    // ---- rail: Layout and Symbol
    const relayout = () => { rebuildPreview(); repaintPreview(true); };
    const layoutBar = K.segmented([["function", "By function"], ["gates", "Gates by group"], ["package", "Package sides"]], {value: st.layout, label: "Layout", size: "sm",
      onChange: k => { st.layout = k; st.gate = 1; renderLayout(); relayout(); }});
    ["One body: power on top, ground at the bottom, inputs left, outputs right, ports grouped", "One gate per channel or port, a control gate and a power gate",
      "Pins around the body in pin-number order"].forEach((title, i) => { layoutBar.children[i].title = title; });
    const sel = (label, key, values, change, num) => K.propRow(label, K.select(values, {value: st[key], label, onChange: v => { st[key] = num ? +v : v; change(); }}));
    const presetRow = sel("Sides", "preset", [["dual", "Dual (DIP, SOIC)"], ["quad", "Quad (QFP, QFN)"], ["single", "Single, left"], ["single-right", "Single, right"]], relayout);
    const powerRow = sel("Power pins", "power", [["separate", "Own power gate"], ["shared", "On every gate"]], relayout);
    let pitchRow = el("div"), lengthRow = el("div");
    function gridSelects() {
      const f = v => st.units === "mil" ? Math.round(v / .0254) + " mil" : v.toFixed(2) + " mm";
      pitchRow.replaceWith(pitchRow = sel("Pin spacing", "pitch", [[2.54, f(2.54) + " grid"], [5.08, f(5.08)]], relayout, true));
      lengthRow.replaceWith(lengthRow = sel("Pin length", "length", [[2.54, f(2.54)], [5.08, f(5.08)], [7.62, f(7.62)]], relayout, true));
    }
    const lowRow = sel("Active-low names", "activeLow", [["overbar", "Overbar (R̅E̅S̅E̅T̅)"], ["altium", "Altium notation (R\\E\\S\\E\\T\\)"], ["keep", "Keep as typed"]], () => refreshPins(true));
    const layoutSection = K.section("Layout", {actions: [layoutBar]}, presetRow, powerRow, pitchRow, lengthRow, sel("Units", "units", [["mm", "mm"], ["mil", "mil"]], () => gridSelects()), lowRow);
    const input = (label, key, ph, short) => K.propRow(label, K.field({value: st[key], placeholder: ph, label, short, onInput: v => { st[key] = v; }}));
    const nameRow = input("Name", "name", "New component"), prefixRow = input("Prefix", "prefix", "U", true);
    function syncMeta() { nameRow.querySelector("input").value = st.name; prefixRow.querySelector("input").value = st.prefix; }
    for (const i of [nameRow, prefixRow].map(r => r.querySelector("input"))) i.spellcheck = false;
    const fpSel = K.select([], {label: "Footprint"});
    fpSel.onchange = () => {
      st.footprint = fpSel.value;
      renderFootprintNote(fpCount);
      refreshChecks();
      renderIssues();
      renderGrid();
    };
    const fpRow = K.propRow("Footprint", fpSel, {help: " "}), fpNote = fpRow.querySelector(".ui-prop-help");
    const symbolSection = K.section("Symbol", {}, nameRow, prefixRow, input("Value", "value"), input("Description", "description"), ...(applying ? [] : [fpRow]));
    const rail = el("div", null, "ui-workspace-controls");
    rail.append(pinTable, layoutSection, symbolSection);

    // ---- stage: Pins and Preview
    const gridWrap = el("div", null, "sw-pins"), grid = el("table", null, "ui-table ui-sheet-fields"); grid.dataset.tight = ""; gridWrap.append(grid);
    const head = el("tr"), thead = el("thead"), tbody = el("tbody");
    for (const t of ["", "Number", "Name", "Low", "Type", "Alternate functions", "Side", "Gate"]) head.append(el("th", t));
    thead.append(head);
    grid.append(thead, tbody);
    const hint = K.empty({text: "Paste a pin table, open a file, or try a sample."});
    const issueBox = el("div", null, "ui-list"); issueBox.setAttribute("aria-live", "polite");
    const pinCount = K.count(0), pinsSection = K.section("Pins", {actions: [pinCount]}, hint, gridWrap, issueBox);
    const gates = el("div", null, "ui-chips"); gates.setAttribute("role", "group"); gates.setAttribute("aria-label", "Gates");
    const canvas = el("canvas"); canvas.setAttribute("role", "img"); canvas.setAttribute("aria-label", "Symbol preview");
    const well = el("div", null, "ui-cad-well sw-well"), nothing = K.empty({title: "Nothing to preview", centred: true});
    well.dataset.face = "paper"; well.append(canvas); // in the dialog before the stage is made, so it closes with it
    const facts = el("p");
    const previewSection = K.section("Preview", {actions: [gates]}, well, facts);
    const stagePane = el("div", null, "ui-workspace-stage"), stageColumns = el("div", null, "sw-stage");
    stageColumns.append(pinsSection, previewSection); stagePane.append(stageColumns);
    canvas.tabIndex = 0;
    ui.shortcut(canvas, "Fit the symbol preview", "F", " or double-click");
    canvas.addEventListener("dblclick", () => stage.fit());
    // The preview refits when its box changes size, until the user zooms or pans it.
    let userView = false;
    canvas.addEventListener("wheel", () => { userView = true; }, {passive: true});
    canvas.addEventListener("pointerdown", e => { if (e.button !== 0) userView = true; }, {capture: true});
    canvas.addEventListener("keydown", e => { if (e.key === "f" || e.key === "F") { e.preventDefault(); stage.fit(); } });

    const body = el("div", null, "ui-split-workspace"); body.append(rail, stagePane);
    const primary = {label: applying ? "Apply to symbol" : "Create in symbol editor", role: "primary", run: () => finish(true)};
    const add = {label: "Add to library", run: () => finish(false)};
    d = WaffleShell.dialog({title: "Symbol wizard", className: "sw-dialog", size: "workspace", labelWidth: 120, body: [body], initialFocus: ta,
      actions: [...(applying ? [] : [add]), {label: "Cancel", role: "dismiss"}, primary]});
    ui.shortcut(primary.button, primary.label, "Mod+Enter");
    d.addEventListener("close", cancelSource, {once: true});
    const FG = globalThis.WaffleSymbolEditor?.filterGate || (s => s);
    const stage = ui.stage(canvas, {kind: "schematic", def: () => preview, item: () => ({part: st.gate, alt: false})});

    // ---- recompute
    const E = L.ELECTRICAL;
    function refreshSource(fit) {
      cancelSource();
      if (ta.value !== st.text) {
        const active = document.activeElement;
        if (active && tbody.contains(active)) active.blur();
        st.text = ta.value; st.edits = {};
      }
      sourceError = "";
      try { table = detect(st.text, {mode: st.mode, header: st.header}); }
      catch (e) { table = {mode: st.mode, header: false, headers: null, columns: 0, cells: [], roles: []}; sourceError = e.message; }
      if (st.roles && st.roles.length !== table.columns) st.roles = null;
      renderMapping();
      refreshPins(fit);
    }
    function refreshPins(fit) {
      result = pinsOf(table, st);
      renderDetected();
      renderFootprints();
      refreshChecks();
      rebuildPreview();
      renderGrid();
      repaintPreview(fit);
    }
    function selectedFootprint() {
      return st.footprint ? library().find(d => d.footprint && d.id === st.footprint) : null;
    }
    function refreshChecks() {
      issues = [...(st.text.trim() ? check(result.pins, {footprint: selectedFootprint()?.footprint}) : []), ...result.notes];
      issueOf.clear();
      for (const x of issues) for (const k of x.keys) {
        const cur = issueOf.get(k);
        if (!cur || rank(x.level) > rank(cur.level)) issueOf.set(k, x);
      }
    }
    function rebuildPreview() {
      model = drawing = null;
      error = sourceError;
      if (result.pins.some(p => p.include !== false)) {
        try { model = layout(result.pins, st); drawing = symbolOf(model); }
        catch (e) { error = e.message; }
      }
      if ((model?.parts || 1) < st.gate) st.gate = 1;
      if (well.firstChild !== (drawing ? canvas : nothing)) well.replaceChildren(drawing ? canvas : nothing);
      renderGates();
      renderFacts();
      renderIssues();
    }
    function repaintPreview(fit) {
      if (fit) userView = false;
      renderPreview(!userView);
    }
    function renderPreview(fit) {
      preview = drawing ? {...drawing, symbol: FG(drawing.symbol, st.gate, false)} : null;
      if (fit) stage.fit();
      else stage.render();
    }
    function renderDetected() {
      const modeName = {tab: "tab-separated", csv: "comma-separated", semicolon: "semicolon-separated", columns: "column-aligned text", space: "space-separated PDF text"}[table.mode] || table.mode;
      detected.textContent = st.text.trim() ? "Detected " + modeName + (table.header ? " with a header row" : "") + " · " + table.cells.length + " row" + (table.cells.length === 1 ? "" : "s") + " → " + result.pins.length + " pin" + (result.pins.length === 1 ? "" : "s") : "";
      detected.hidden = !detected.textContent;
    }
    function renderMapping() {
      headChk.checked = !!table.header;
      const roles = st.roles || table.roles;
      mapping.replaceChildren();
      if (!table.columns) return;
      const examples = new Map();
      for (const row of table.cells) row.forEach((cell, i) => { if (cell && !examples.has(i)) examples.set(i, cell); });
      for (let i = 0; i < table.columns; i++) {
        if (table.mode !== "space" && !table.headers?.[i] && !examples.has(i) && (!roles[i] || roles[i] === "ignore")) continue;
        const head = table.mode === "space" ? ["Number", "Name", "Type", "Alternates", "Description"][i] : table.headers?.[i] || "Column " + (i + 1);
        const first = examples.get(i);
        const s = K.select(ROLES.map(r => [r, ROLE_LABEL[r]]), {value: roles[i] || "ignore", label: "Role of " + head, onChange: value => {
          const next = roles.slice(); if (UNIQUE.has(value)) next.forEach((r, k) => { if (r === value && k !== i) next[k] = "ignore"; }); next[i] = value; st.roles = next; st.edits = {}; renderMapping(); refreshPins(true);
        }});
        const row = K.propRow(head, s); row.title = head + (first ? " · e.g. " + first : "");
        if (s.value === "ignore") row.setAttribute("aria-disabled", "true"); // an ignored column (its muted face waits on the library)
        mapping.append(row);
      }
    }
    const issueOf = new Map();
    const typeOptions = el("select"), sideOptions = el("select");
    for (const [i, type] of E.entries()) typeOptions.add(new Option(type, String(i)));
    typeOptions.add(new Option("No connect", "nc"));
    for (const [value, label] of [["auto", "Auto"], ["left", "Left"], ["right", "Right"], ["top", "Top"], ["bottom", "Bottom"]])
      sideOptions.add(new Option(label, value));
    const columns = ["include", "number", "name", "low", "type", "alternates", "side", "part"];
    const pinGrid = WaffleWindowedTable(gridWrap, tbody, () => columns.length, renderPin, {editable: true, rowHeight: 26});
    d.addEventListener("close", pinGrid.dispose, {once: true});
    function makePinControls(tr) {
      const include = el("input", null, "ui-checkbox"), number = el("input"), name = el("input"), low = el("input", null, "ui-checkbox");
      const alternates = el("input"), part = el("input");
      include.type = low.type = "checkbox";
      low.title = "Active low: drawn with an overbar";
      number.spellcheck = name.spellcheck = alternates.spellcheck = false;
      part.placeholder = "auto";
      const controls = [include, number, name, low, typeOptions.cloneNode(true), alternates, sideOptions.cloneNode(true), part];
      controls.forEach((control, i) => {
        control.dataset.field = columns[i];
        const td = el("td");
        td.append(control);
        tr.append(td);
      });
    }
    tbody.onchange = e => {
      const control = e.target, field = control.dataset.field, row = control.closest("tr");
      if (!field || !row || ta.value !== st.text) return;
      let value = control.type === "checkbox" ? control.checked : control.value;
      if (field === "part") {
        value = value.trim();
        value = value === "" ? undefined : /^[A-Z]$/i.test(value) ? value.toUpperCase().charCodeAt(0) - 64 : parseInt(value, 10);
      }
      (st.edits[row.dataset.key] ||= {})[field] = value;
      refreshPins();
    };
    tbody.onkeydown = e => {
      if (e.key !== "Tab" || e.altKey || e.ctrlKey || e.metaKey) return;
      const row = e.target.closest("tr[data-r]"), backwards = e.shiftKey;
      if (!row || e.target.dataset.field !== columns[backwards ? 0 : columns.length - 1]) return;
      const index = Number(row.dataset.r) + (backwards ? -1 : 1);
      if (index < 0 || index >= result.pins.length) return;
      const sibling = backwards ? row.previousElementSibling : row.nextElementSibling;
      if (sibling?.dataset.r === String(index)) return;
      e.preventDefault();
      focusPin(index, columns[backwards ? columns.length - 1 : 0]);
    };
    function renderPin(tr, pin, index) {
      if (!tr.firstChild) makePinControls(tr);
      tr.dataset.key = pin.key;
      tr.setAttribute("aria-rowindex", String(index + 2));
      const issue = issueOf.get(pin.key);
      // An error marks the row's first cell; the message is the row's tooltip.
      if (issue?.level === "error") tr.firstChild.dataset.state = "error"; else delete tr.firstChild.dataset.state;
      tr.title = issue?.message || "";
      // An excluded pin's row (its muted face waits on the library); its Include box still edits it.
      if (pin.include === false) tr.setAttribute("aria-disabled", "true"); else tr.removeAttribute("aria-disabled");
      const n = pin.number;
      const values = [pin.include !== false, n, pin.typed, pin.low, pin.nc ? "nc" : String(pin.electrical), pin.alternates.join(", "), pin.side || "auto", String(pin.part ?? "")];
      const labels = ["Include pin " + n, "Number of pin " + (pin.row + 1), "Name of pin " + n, "Active low pin " + n, "Type of pin " + n,
        "Alternate functions of pin " + n, "Side of pin " + n, "Gate of pin " + n];
      values.forEach((value, i) => {
        const control = tr.children[i].firstElementChild, prop = i === 0 || i === 3 ? "checked" : "value";
        if (control[prop] !== value && document.activeElement !== control) control[prop] = value;
        if (control.getAttribute("aria-label") !== labels[i]) control.setAttribute("aria-label", labels[i]);
      });
    }
    function renderGrid() {
      gridWrap.hidden = !result.pins.length;
      pinCount.textContent = String(result.pins.length);
      grid.setAttribute("aria-rowcount", String(result.pins.length + 1));
      pinGrid.refresh(result.pins);
    }
    function focusIssue(key) {
      if (!key) return;
      const index = result.pins.findIndex(p => p.key === key);
      if (index >= 0) focusPin(index, "number");
    }
    function focusPin(index, field) {
      pinGrid.scrollTo(index);
      tbody.querySelector('tr[data-r="' + index + '"] [data-field="' + field + '"]')?.focus();
    }
    const rank = l => l === "error" ? 3 : l === "warning" ? 2 : 1;
    const TONE = {error: "danger", warning: "warning", info: "info"};
    let shownIssues = [], shownStatus = "";
    function renderIssues() {
      const list = [...(error ? [{level: "error", code: "parse", message: error, keys: []}] : []), ...issues].sort((a, b) => rank(b.level) - rank(a.level));
      const errors = list.filter(x => x.level === "error").length, warnings = list.filter(x => x.level === "warning").length;
      const visible = list.slice(0, 40);
      hint.hidden = !!(list.length || result.pins.length);
      if (visible.length !== shownIssues.length || visible.some((x, i) => {
        const prev = shownIssues[i];
        return x.level !== prev.level || x.message !== prev.message || x.keys[0] !== prev.keys[0];
      })) {
        shownIssues = visible;
        issueBox.replaceChildren(...visible.map(x => K.row({title: x.message, icon: K.dot(TONE[x.level]), run: () => focusIssue(x.keys[0])})));
      }
      const blocked = !!errors || !drawing;
      const [text, tone] = errors ? [errors + " error" + (errors > 1 ? "s" : "") + " to fix", "danger"] : warnings ? [warnings + " warning" + (warnings > 1 ? "s" : ""), "warning"]
        : drawing ? ["Checks pass", "success"] : ["Add at least one pin to create the symbol."];
      if (text + tone !== shownStatus) { shownStatus = text + tone; d.update({status: K.statusLine(text, {tone})}); }
      primary.button.disabled = blocked;
      if (add.button) add.button.disabled = blocked;
    }
    function renderLayout() {
      presetRow.hidden = st.layout !== "package"; powerRow.hidden = st.layout !== "gates";
    }
    function renderGates() {
      const n = model?.parts > 1 ? model.parts : 0;
      while (gates.children.length > n) gates.lastChild.remove();
      for (let g = 1; g <= n; g++) {
        const label = model.gateLabels?.[g - 1];
        const text = String.fromCharCode(64 + g) + (label ? " · " + label : "");
        let b = gates.children[g - 1];
        if (!b) {
          b = K.chip(text, {onToggle: () => { st.gate = g; renderGates(); renderPreview(true); }});
          gates.append(b);
        } else if (b.textContent !== text) b.firstChild.textContent = text;
        b.setAttribute("aria-pressed", String(g === st.gate));
      }
    }
    function renderFacts() {
      if (!drawing) { facts.textContent = ""; return; }
      const types = {power: "power", ground: "power", input: "in", output: "out", io: "I/O", passive: "passive", nc: "NC"};
      const counts = {power: 0, in: 0, out: 0, "I/O": 0, passive: 0, NC: 0, "active low": 0};
      let n = 0;
      for (const p of result.pins) {
        if (!p.include) continue;
        n++;
        const label = types[kind(p)];
        if (label) counts[label]++;
        if (p.low) counts["active low"]++;
      }
      facts.textContent = WaffleI18n.plural(n, "pin") + " · " + model.parts + (model.parts === 1 ? " gate" : " gates") + " · " +
        Object.entries(counts).filter(([, count]) => count).map(([label, count]) => count + " " + label).join(", ");
    }
    let fpCount = -1, fpSource, fpSize = -1, fpCatalogue, fpChoices;
    function renderFootprints() {
      if (applying) return;
      const n = new Set(result.pins.filter(p => p.include).map(p => p.number)).size, source = library();
      const catalogue = globalThis.WaffleCatalogue;
      const changed = source !== fpSource || source.length !== fpSize || catalogue !== fpCatalogue;
      if (changed) {
        fpChoices = footprintChoices(source);
        fpSource = source;
        fpSize = source.length;
        fpCatalogue = catalogue;
      }
      if (n !== fpCount || changed) {
        fpCount = n;
        const keep = st.footprint;
        fpSel.replaceChildren(new Option("— none —", ""));
        const match = fpChoices.filter(x => x.pads === n), rest = fpChoices.filter(x => x.pads !== n);
        const group = (label, items) => { if (!items.length) return; const g = el("optgroup"); g.label = label; for (const x of items) g.append(new Option(x.label, x.id)); fpSel.append(g); };
        group(WaffleI18n.plural(n, "pad") + ", matching the pins", match); group(match.length ? "Other footprints" : "Footprints", rest);
        fpSel.value = fpChoices.some(x => x.id === keep) ? keep : "";
        st.footprint = fpSel.value;
      }
      renderFootprintNote(n);
    }
    function renderFootprintNote(n) {
      const d = selectedFootprint();
      fpNote.textContent = d ? "Linked to " + (d.footprint.name || d.name) + ". The symbol editor shows it under Footprint." : "Footprints with " + WaffleI18n.plural(n, "pad") + " are listed first. You can also choose one later in the symbol editor.";
    }
    let draftId;
    function makeDef() {
      if (!drawing) return null;
      draftId ||= globalThis.Waffle.id();
      return definition(drawing, {...st, id: draftId, footprint: selectedFootprint()?.footprint});
    }
    // The dialog closes before the symbol editor opens over the canvas or the definition is committed.
    function finish(edit) {
      if (ta.value !== st.text) refreshSource(true);
      const active = document.activeElement;
      if (active && tbody.contains(active)) active.blur(); // Commit a grid input before handling the shortcut.
      if (!drawing || sourceError || issues.some(x => x.level === "error")) return false;
      const def = makeDef();
      if (applying) { ctx.apply({pins: model.pins.map(({key, ...p}) => { void key; return p; }), shapes: model.shapes, parts: model.parts}, def); d.close(); return; }
      const v = L.validateDef(def, {footprintWarnings: false});
      if (!v.ok) { error = v.errors[0]; renderIssues(); return false; }
      d.close();
      if (edit) { if (P.openSymbolEditor) P.openSymbolEditor(ctx, def); else globalThis.WaffleSymbolEditor?.open({def, library: library(), info: ctx.info, commit: d => P.commitDef(ctx, d)}); }
      else P.commitDef(ctx, def);
    }
    d.addEventListener("keydown", e => { if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); finish(true); } });
    renderLayout();
    gridSelects();
    refreshSource(true);
    stage.observe(() => !userView);
    return {dialog: d, state: st, result: () => ({table, pins: result.pins, issues, def: makeDef()}), setText, recompute: refreshSource, finish};
  }

  const workflows = {"symbol-wizard": {open: ctx => open(ctx)}};
  return Object.freeze({open, workflows});
})();
