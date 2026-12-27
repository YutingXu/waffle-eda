"use strict";
// Generic parts in the editor (lazy, WaffleGenericPartsUI): Place › Generic part, the palette's
// "Place resistor" and friends, the Generic Part and Connector / Header dialogs with live previews,
// the Generic section of the Properties panel (value with engineering notation and E-series hints,
// ratings, package, symbol style), Bind to Manufacturer Part, and the dynamic connector's Finalise
// and Add Part commands. The model work is in generic-parts.js and connector-gen.js.
globalThis.WaffleGenericPartsUI = (() => {
  const GP = () => globalThis.WaffleGenericParts, CG = () => globalThis.WaffleConnectorGen, L = () => globalThis.WaffleLibrary;
  const H = () => globalThis.WaffleNavHost;
  const KEY = "atrium.genericParts.v1";
  const FAMILY_ACTIONS = ["resistor", "capacitor", "polarised", "electrolytic", "inductor", "ferrite", "diode", "led", "crystal", "fuse", "testpoint", "jumper"];

  // ------------------------------------------------------------------ remembered choices (per viewer)
  function memory() { try { const v = JSON.parse(globalThis.localStorage?.getItem(KEY) || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; } }
  function remember(change) { try { globalThis.localStorage?.setItem(KEY, JSON.stringify({...memory(), ...change})); } catch { /* private window */ } }
  function lastSpec(family) {
    const m = memory().families?.[family] || {}, f = GP().FAMILIES[family];
    return {family, package: f.packages.includes(m.package) ? m.package : f.pkg, style: m.style, subtype: m.subtype, value: m.value ?? f.value, parameters: m.parameters || null};
  }
  function rememberSpec(spec) {
    const all = memory().families || {};
    all[spec.family] = {package: spec.package, style: spec.style, subtype: spec.subtype, value: spec.value, parameters: spec.parameters || null};
    remember({families: all, lastFamily: spec.family});
  }
  const seriesPref = () => memory().series || "auto";

  // ------------------------------------------------------------------ DOM helpers
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const K = () => globalThis.WaffleUIKit;
  const button = (text, fn, cls) => { const b = el("button", text, cls); b.type = "button"; if (fn) b.onclick = fn; return b; };
  function select(options, value, label) {
    const s = el("select"); s.setAttribute("aria-label", label);
    for (const o of options) { const [v, t] = Array.isArray(o) ? o : [o, o]; s.add(new Option(t, v)); }
    if (value != null) s.value = value;
    return s;
  }
  // Radio groups: one tab stop (the checked option), arrow keys pick the next one, and focus stays on the chosen
  // option when choosing rebuilds the options (WAI-ARIA radio group).
  function radios(group) {
    const all = root => [...root.querySelectorAll('[role="radio"]')], again = t => { const d = group.closest("dialog") || document, x = all(d).find(r => r.textContent === t || globalThis.WaffleI18nDOM?.translate(r.textContent, ["generic"]) === t); x?.focus(); };
    for (const r of all(group)) r.tabIndex = r.getAttribute("aria-checked") === "true" ? 0 : -1;
    group.onclick = e => { const r = e.target.closest?.('[role="radio"]'); if (r && e.detail === 0) again(r.textContent); };
    group.onkeydown = e => {
      const k = {ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1}[e.key], list = all(group), i = list.indexOf(e.target.closest?.('[role="radio"]'));
      if (!k || i < 0) return;
      e.preventDefault(); const n = list[(i + k + list.length) % list.length], t = n.textContent; n.click(); again(t);
    };
  }
  // A caption and its control: a property row in the dialogs; the Properties panel passes its own row class.
  function field(parent, label, control, cls) {
    if (!control.getAttribute("aria-label")) control.setAttribute("aria-label", label);
    if (!cls) { parent.append(K().propRow(label, control)); return control; }
    const l = el("label", null, cls); l.append(el("span", label), control); parent.append(l); return control;
  }
  function ensureCss() {
    if (typeof document === "undefined" || document.querySelector('link[href="packages/library/generic-parts.css"]')) return;
    const l = document.createElement("link"); l.rel = "stylesheet"; l.href = "packages/library/generic-parts.css"; document.head.append(l);
  }
  // Cross-fade a preview after a change (motion.js; nothing moves with Animations off or reduced motion).
  function fade(node) {
    const M = globalThis.WaffleMotion;
    if (!M?.animate || !node || M.level?.() === "off") return;
    M.animate({duration: "fast", ease: "decelerate", step: t => { node.style.opacity = String(.55 + .45 * t); }, done: () => { node.style.opacity = ""; }});
  }
  // The footer status of a dialog: one line, in the danger tone for an error.
  const statusOf = (text, error) => text ? K().statusLine(text, {tone: error ? "danger" : undefined}) : null;
  // A failure about the whole action: the footer status says why and the dialog stays open.
  const fail = (d, e) => { d.update({status: statusOf(e.message, true)}); return false; };

  // ------------------------------------------------------------------ the value field (shared)
  // An input that reads engineering notation and shows what it understood plus E-series neighbours. In a dialog the
  // value is a property row with that reading as its help line, the E-series choice in the row under it; the
  // Properties panel (o.cls) keeps its own rows.
  function valueInput(parent, family, get, o = {}) {
    // The E-series neighbours as small buttons: a row of the library's in a dialog, the panel's own row in Properties.
    const input = el("input"), snaps = o.cls ? el("div", null, "gp-snaps") : K().toolbar([], {label: "E-series values"});
    input.type = "text"; input.autocomplete = "off"; input.spellcheck = false; input.value = get(); input.setAttribute("aria-label", "Value");
    const F = GP().FAMILIES[family];
    if (F?.colours) {
      const s = field(parent, "Colour", select(F.colours.includes(get()) ? F.colours : [get(), ...F.colours], get(), "Colour"), o.cls);
      s.onchange = () => o.apply?.(s.value);
      return {input: s, refresh() { s.value = get(); }};
    }
    const seriesSel = select([["auto", "E-series: by tolerance"], ["E6", "E6 (20 %)"], ["E12", "E12 (10 %)"], ["E24", "E24 (5 %)"], ["E48", "E48 (2 %)"], ["E96", "E96 (1 %)"], ["none", "No E-series hint"]], seriesPref(), "E-series");
    const series = GP().UNIT[family] && !["crystal", "fuse", "ferrite"].includes(family);
    let note, snapsRow;
    if (o.cls) {
      const wrap = el("div", null, "gp-value"), row = el("div", null, "gp-value-row"), label = el("div", null, "gp-field gp-field-value");
      note = el("p", null, "gp-hint"); row.append(input); wrap.append(row, note, snaps);
      if (series) wrap.append(seriesSel);
      label.append(el("span", "Value"), wrap); parent.append(label);
    } else {
      input.classList.add("ui-field");
      const row = K().propRow("Value", input, {help: " "});
      note = row.lastChild; snapsRow = K().propRow("", snaps);
      parent.append(row, snapsRow);
      if (series) parent.append(K().propRow("", seriesSel));
    }
    note.setAttribute("role", "status"); note.setAttribute("aria-live", "polite");
    function show() {
      const h = GP().hint(input.value, family, {tolerance: o.tolerance?.(), series: seriesSel.value === "auto" ? null : seriesSel.value});
      note.textContent = h.message;
      if (o.cls) { note.classList.toggle("is-error", !h.ok); note.classList.toggle("is-warning", !!h.offSeries); }
      else note.className = h.ok ? "ui-prop-help" : "ui-prop-error";
      snaps.replaceChildren(...(h.snap || []).map(s => o.cls ? button("Use " + s.text, use(s), "gp-snap") : K().button("Use " + s.text, {size: "sm", run: use(s)})));
      if (snapsRow) snapsRow.hidden = !snaps.childElementCount;
      return h;
    }
    const use = s => () => { input.value = s.text; show(); o.apply?.(s.text); };
    input.addEventListener("input", show);
    input.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); input.dispatchEvent(new Event("change")); } });
    input.addEventListener("change", () => { const h = show(); if (h.ok) { input.value = GP().UNIT[family] ? (family === "ferrite" ? h.text + " @ 100 MHz" : h.text) : input.value.trim(); o.apply?.(input.value); } });
    seriesSel.onchange = () => { remember({series: seriesSel.value}); show(); };
    show();
    return {input, refresh() { input.value = get(); show(); }, show};
  }

  // ------------------------------------------------------------------ previews
  // The symbol on the paper face and the footprint on the CAD face, each named by an overlay label, or (heads) by a
  // section head whose actions symbolActions fills.
  function stages(box, def, {heads = false, symbolActions = []} = {}) {
    const ui = globalThis.WaffleLibraryPanelUI.ui, sym = el("canvas"), foot = el("canvas");
    sym.setAttribute("aria-label", "Symbol preview"); foot.setAttribute("aria-label", "Footprint preview");
    const well = (title, canvas, actions) => {
      const w = K().el("div", "ui-cad-well gp-well");
      if (canvas === sym) w.dataset.face = "paper";
      w.append(canvas);
      if (!heads) { w.append(K().overlayLabel(title)); return w; }
      return K().section(title, {actions}, w);
    };
    box.append(well("Symbol", sym, symbolActions), well("Footprint", foot));
    let gate = 1;
    const s1 = ui.stage(sym, {kind: "schematic", def: () => { const d = def(); return d ? {...d, symbol: globalThis.Waffle.gate(d.symbol, {part: gate})} : null; }, item: () => ({part: gate})});
    // The footprint preview leaves out ".Designator"-style placeholders: fitted to a small part they covered the pads.
    const s2 = ui.stage(foot, {kind: "pcb", def: () => { const d = def(); return d?.footprint ? {...d, footprint: {...d.footprint, shapes: (d.footprint.shapes || []).filter(x => !(x.kind === "text" && /^\./.test(x.text || "")))}} : d; }});
    s1.observe(); s2.observe();
    return {refresh() { s1.fit(); s2.fit(); }, setGate(g) { gate = g; s1.fit(); }, sym, foot};
  }

  // ------------------------------------------------------------------ placing
  function needSheet(host) {
    if (host.doc()?.kind === "schematic") return true;
    const sheet = host.project().documents.find(d => d.kind === "schematic");
    if (!sheet) { host.info("Add a schematic sheet first."); return false; }
    host.selectDocument(sheet.id);
    return true;
  }
  // Add the definition (no undo step of its own: an unused generic definition is pruned on the next
  // generic edit) and start Place Component with the value and ratings as the placement template.
  // A definition added here and still unused when placement ends (Escape) is taken out again.
  function startPlace(host, spec) {
    if (!needSheet(host)) return;
    let def, added = false;
    const project = host.project(), unused = () => !project.documents.some(d => (d.items || []).some(i => i.kind === "part" && i.def === def.id));
    const made = [];
    const drop = () => { if (added && host.project() === project && unused()) host.derive(() => { project.library = project.library.filter(d => d !== def); }, {touched: [{library: [def]}]}); };
    try { host.derive(() => { def = GP().ensure(project, spec, made); added = made.length > 0; }, {touched: [{library: made}]}); } catch (e) { host.info(e.message); return; }
    const value = spec.value != null ? (GP().valueText(def.generic.family, spec.value) ?? def.value) : def.value;
    const params = {...GP().defaults(def.generic), ...(spec.parameters || {})};
    const probe = {parameters: {}, value};
    GP().applyValues(probe, def, value, params);
    if (!host.placeDef(def, "schematic")) { drop(); return; }
    if (added) { const watch = () => host.tool?.() === "place" ? setTimeout(watch, 400) : drop(); setTimeout(watch, 400); }
    // Schematic placement (sch-place.js) carries the value and ratings onto each placed copy.
    const template = () => globalThis.WaffleSchPlace?.setTemplate?.({value, parameters: probe.parameters});
    if (globalThis.WaffleSchPlace) template();
    else { try { Promise.resolve(globalThis.WaffleLazy?.need?.("WaffleSchPlace")).then(template, () => {}); } catch { /* not a lazy module in this build */ } }
    rememberSpec({...spec, family: def.generic.family, package: def.generic.package, style: def.generic.style, subtype: def.generic.subtype, value});
    host.info("Click to place a " + (GP().FAMILIES[def.generic.family]?.short || GP().FAMILIES[def.generic.family]?.title.toLowerCase() || (def.generic.role === "placeholder" ? def.name : "connector")) + " (" + value + ", " + (def.generic.package || def.footprint?.name) + ").[ {tool-properties} edits the value.] Escape ends.");
  }
  const quickPlace = (host, family) => startPlace(host, lastSpec(family));

  function editPart(ctx, host, part, label, fn) {
    const touched = GP().touching(host.project(), part);
    let r = null;
    try { ctx.edit(() => { r = fn(host.project()); }, label, () => touched(r === true || !!r && !r.regenerated, r?.library)); } catch (e) { ctx.info?.(e.message); }
    if (r?.bodies?.length) ctx.info?.(WaffleBoardEdit.lostBodies(r.bodies));
    return r;
  }
  // Place Generic Component and Place Placeholder: the families as radio rows in the side list, the chosen family's
  // form beside its symbol and footprint, the status line in the footer. One size whichever family is chosen.
  function createPickerDialog(title, {groupLabel, onPlace, shortcutLabel, utilities = []} = {}) {
    ensureCss();
    const list = K().list([], {label: groupLabel, role: "radiogroup"}), form = el("div", null, "gp-form"), preview = el("div", null, "gp-preview");
    list.classList.add("ui-manager-side-list");
    const side = el("div", null, "ui-manager-side"), main = el("div", null, "ui-manager-main ui-manager-detail gp-main"), split = el("div", null, "ui-split-manager");
    side.append(list); main.append(form, preview); split.append(side, main);
    const place = {label: "Place", role: "primary", run: onPlace};
    const d = WaffleShell.dialog({title, size: "large", height: 470, labelWidth: 120, className: "gp-generic", body: [split],
      actions: [...utilities.map(([label, run]) => ({label, role: "utility", run})), {label: "Cancel", role: "dismiss"}, place]});
    if (shortcutLabel) globalThis.WaffleNavCommon?.shortcutTitle(place.button, globalThis.WaffleI18n?.text(shortcutLabel, "generic") || shortcutLabel, "Enter");
    // Enter places from anywhere in the dialog but a button or a list; with Command or Ctrl, from a button too.
    d.addEventListener("keydown", e => { if (e.key === "Enter" && !e.defaultPrevented && (e.metaKey || e.ctrlKey || e.target?.tagName !== "BUTTON") && e.target?.tagName !== "SELECT") { e.preventDefault(); place.button.click(); } });
    return {d, list, form, preview, status: (text, error) => d.update({status: statusOf(text, error)})};
  }
  // The families as radio rows; choosing one rebuilds them and the form.
  function familyRows(list, order, title, current, pick) {
    list.replaceChildren(...order.map(f => K().row({title: title(f), checked: f === current, run: () => pick(f)})));
    radios(list);
  }

  // ------------------------------------------------------------------ Generic Part dialog
  function partDialog(host, family0) {
    let family = family0 || memory().lastFamily || "resistor";
    if (!GP().FAMILIES[family]) family = "resistor"; // the last placement was a placeholder or connector
    let spec = lastSpec(family), def = null, views = null;
    const {d, list, form, preview, status} = createPickerDialog("Place generic component", {
      groupLabel: "Part family", shortcutLabel: "Place on the schematic",
      onPlace: dialog => { if (!def) return false; dialog.close(); startPlace(host, spec); },
      utilities: [["Connector / header…", () => { d.close(); connectorDialog(host); }],
        ...globalThis.WafflePlaceholderUI ? [["Placeholder…", () => { d.close(); WafflePlaceholderUI.placeDialog(host); }]] : []]
    });
    function make() {
      try { def = GP().make(spec, host.project()); status(def.footprint.name + " · " + def.footprint.pads.length + " pad" + (def.footprint.pads.length === 1 ? "" : "s") + (def.footprint.height ? " · " + def.footprint.height + " mm tall" : "")); }
      catch (e) { def = null; status(e.message, true); }
    }
    const tiles = () => familyRows(list, GP().ORDER, f => GP().FAMILIES[f].title, family, f => { family = f; spec = lastSpec(f); tiles(); build(); });
    function build() {
      const F = GP().FAMILIES[family];
      const rows = K().section(F.title, {quiet: true});
      form.replaceChildren(rows);
      const pkg = field(rows, "Package", select(groupedPackages(F), spec.package, "Package"));
      pkg.onchange = () => { const was = GP().defaults({family, package: spec.package}); spec.package = pkg.value;
        const now = GP().defaults({family, package: spec.package}); spec.parameters = {...(spec.parameters || {})};
        for (const k of Object.keys(now)) if (!spec.parameters[k] || spec.parameters[k] === was[k]) spec.parameters[k] = now[k];
        build(); };
      if (F.subtypes) { const st = field(rows, "Type", select(F.subtypes, spec.subtype || F.subtypes[0][0], "Diode type")); st.onchange = () => { spec.subtype = st.value; refresh(); }; }
      if (F.styled) {
        const style = field(rows, "Symbol style", select([["iec", "IEC (rectangle)"], ["ansi", "ANSI (zigzag / curved)"]], spec.style || (host.project().symbolPreferences?.resistor === "ansi" ? "ansi" : "iec"), "Symbol style"));
        style.onchange = () => { spec.style = style.value; refresh(); };
      }
      const params = {...GP().defaults({family, package: spec.package}), ...(spec.parameters || {})};
      spec.parameters = params;
      valueInput(rows, family, () => spec.value ?? F.value, {tolerance: () => params.Tolerance, apply: v => { spec.value = v; }});
      for (const [k, label, options] of F.fields) {
        const c = options ? select(["", ...options].map(o => [o, o || "—"]), params[k] || "", label) : Object.assign(el("input"), {type: "text", value: params[k] || ""});
        field(rows, label, c).onchange = () => { params[k] = c.value; };
        if (!options) c.oninput = () => { params[k] = c.value; };
      }
      refresh();
    }
    function refresh() { make(); if (!views) views = stages(preview, () => def); views.refresh(); fade(preview); }
    tiles(); build();
    list.querySelector('[aria-checked="true"]')?.focus();
    return d;
  }
  function groupedPackages(F) {
    return F.packages.map(p => [p, GP().PACKAGES[p]?.title || p]);
  }

  // ------------------------------------------------------------------ Connector / Header dialog
  // mode: place (a new connector) or edit (the selected generic connector: Apply regenerates it). The parameters on
  // the rail, the symbol and footprint on the stage, the part's summary (and what an edit would lose) in the footer.
  function connectorDialog(host, o = {}) {
    ensureCss();
    const C = CG(), editing = o.part && GP().isGeneric(o.def);
    let spec = editing ? {...o.def.generic} : {...C.defaults(memory().connector?.type || "header"), ...(memory().connector || {})};
    for (const k of ["digest", "fields", "v"]) delete spec[k];
    const form = el("div", null, "ui-workspace-controls"), preview = el("div", null, "ui-workspace-stage gp-preview"), gates = el("span");
    const body = el("div", null, "ui-split-workspace"); body.append(form, preview);
    let def = null, views = null, gate = 1, d = null;
    function make() {
      try { spec = C.normalise(spec); def = GP().make(spec, host.project()); }
      catch (e) { def = null; d.update({status: statusOf(e.message, true)}); return; }
      const fp = def.footprint, n = def.symbol.pins.length;
      const notes = [fp.name + " · " + n + " pin" + (n === 1 ? "" : "s") + " · " + fp.pads.length + " pads · " + (fp.height > .1 ? fp.height + " mm tall" : "board edge") + (def.symbol.parts > 1 ? " · " + def.symbol.parts + " parts" : "")];
      let tone;
      if (editing) {
        const loss = GP().losses(host.project(), o.part, def);
        if (loss.lost.length) { notes.push("Removes pin" + (loss.lost.length === 1 ? " " : "s ") + compact(loss.lost) + (loss.connected.length ? ". Connected and would be disconnected: " + compact(loss.connected) + "." : ". None of them is connected.")); tone = loss.connected.length ? "danger" : "warning"; }
        if (loss.gates.length) { notes.push("Removes part" + (loss.gates.length === 1 ? " " : "s ") + loss.gates.join(", ") + " from the schematic."); tone = "danger"; }
        if (!loss.lost.length && !loss.gates.length) notes.push("Every pin keeps its connections (matched by pin number).");
      }
      d.update({status: K().statusLine(notes.join(" · "), {tone})});
      const parts = def.symbol.parts || 1;
      if (gate > parts) gate = 1;
      gates.replaceChildren(...parts > 1 ? [K().segmented([...Array(parts)].map((_, i) => [String(i + 1), "Part " + String.fromCharCode(65 + i)]),
        {value: String(gate), label: "Symbol part", size: "sm", onChange: v => { gate = Number(v); views?.setGate(gate); make(); }})] : []);
    }
    function refresh() { make(); if (!views) views = stages(preview, () => def, {heads: true, symbolActions: [gates]}); views.setGate(gate); views.refresh(); fade(preview); }
    const set = (k, v) => { spec[k] = v; if (k === "type") { spec = {...C.defaults(v), cols: spec.cols}; build(); return; } refresh(); };
    function build() {
      const t = C.TYPES[spec.type];
      const connector = K().section("Connector"), symbol = K().section("Symbol"), options = K().section("Options");
      field(connector, "Type", select(Object.entries(C.TYPES).map(([k, x]) => [k, x.title]), spec.type, "Connector type")).onchange = e => set("type", e.target.value);
      const pitchSel = select([...C.PITCHES.map(p => [String(p), p + " mm"]), ["custom", "Custom…"]], C.PITCHES.includes(Number(spec.pitch)) ? String(spec.pitch) : "custom", "Pitch");
      const custom = K().field({type: "text", value: String(spec.pitch), unit: "mm", label: "Custom pitch in mm"}), customRow = K().propRow("", custom);
      const customInput = custom.querySelector("input");
      customInput.inputMode = "decimal"; customRow.hidden = pitchSel.value !== "custom";
      pitchSel.onchange = () => { customRow.hidden = pitchSel.value !== "custom"; if (pitchSel.value !== "custom") set("pitch", Number(pitchSel.value)); else customInput.focus(); };
      customInput.onchange = () => { const v = globalThis.Waffle.units.parse(customInput.value, "mm"); if (Number.isFinite(v)) set("pitch", v); };
      field(connector, "Pitch", pitchSel); connector.append(customRow);
      // The counts are steppers, their numbers end-aligned: a column of their own beside the selects' text.
      const counts = [K().propRow("Rows", K().stepper({value: spec.rows, min: t.rows[0], max: t.rows[1], label: "Rows", disabled: t.rows[0] === t.rows[1], onChange: v => set("rows", Number(v))})),
        K().propRow("Pins per row", K().stepper({value: spec.cols, min: 1, max: 100, label: "Pins per row", onInput: v => { if (v) set("cols", Number(v)); }}))];
      for (const row of counts) row.dataset.uiFieldColumn = "connector counts";
      connector.append(...counts);
      field(connector, "Numbering", select(C.NUMBERING, spec.numbering, "Numbering")).onchange = e => set("numbering", e.target.value);
      field(connector, "Gender", select([["male", "Male (pins)"], ["female", "Female (socket)"]], spec.gender, "Gender")).onchange = e => set("gender", e.target.value);
      field(connector, "Orientation", select([["vertical", "Vertical"], ["right-angle", "Right-angle"]], spec.orientation, "Orientation")).onchange = e => set("orientation", e.target.value);
      field(connector, "Mount", select([["tht", "Through-hole"], ["smd", "SMD"]], spec.mount, "Mount")).onchange = e => set("mount", e.target.value);
      field(symbol, "Split symbol", select([["0", "One part"], ["10", "Parts of 10 pins"], ["16", "Parts of 16 pins"], ["20", "Parts of 20 pins"], ["32", "Parts of 32 pins"], ["40", "Parts of 40 pins"], ["50", "Parts of 50 pins"]], String(spec.split || 0), "Split symbol")).onchange = e => set("split", Number(e.target.value));
      for (const [k, label] of [["shrouded", "Shrouded"], ["key", "Polarisation key"], ["pegs", "Mounting pegs"]])
        options.append(K().propRow("", K().checkbox(label, {checked: !!spec[k], onChange: on => set(k, on)})));
      form.replaceChildren(connector, symbol, options);
      refresh();
    }
    const go = dialog => {
      if (!def) return false;
      if (editing) {
        const loss = GP().losses(host.project(), o.part, def);
        if ((loss.connected.length || loss.gates.length) && !globalThis.confirm?.("Pins " + compact(loss.connected) + " of " + o.part.ref + " are connected and will be removed" + (loss.gates.length ? ", with parts " + loss.gates.join(", ") : "") + ". Apply?")) return false;
        let r = null;
        const touched = GP().touching(host.project(), o.part);
        try { if (host.edit(() => { r = GP().edit(host.project(), o.part, {...spec, force: true}); }, "Edit connector", () => touched(r && !r.regenerated, r?.library)) === false) return false; } catch (e) { return fail(dialog, e); }
        host.select([o.part.id], o.part.id);
        host.info(o.part.ref + " regenerated" + (r?.rewired ? ", " + r.rewired + " wire end(s) followed" : "") + (r?.disconnected_pins?.length ? " · disconnected: " + compact(r.disconnected_pins) : "") + ".");
        return;
      }
      remember({connector: spec});
      dialog.close();
      startPlace(host, {...spec, value: def.value});
    };
    d = WaffleShell.dialog({title: editing ? "Edit connector " + o.part.ref : "Connector and header generator", size: "large", labelWidth: 120, className: "gp-generic", body: [body],
      actions: [{label: "Cancel", role: "dismiss"}, {label: editing ? "Apply" : "Place", role: "primary", run: go}]});
    build();
    return d;
  }
  function compact(list) {
    const nums = list.map(Number);
    if (!nums.every(Number.isInteger)) return list.join(", ");
    const out = [];
    for (let i = 0; i < nums.length;) { let j = i; while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++; out.push(j - i >= 2 ? nums[i] + "–" + nums[j] : nums.slice(i, j + 1).join(", ")); i = j + 1; }
    return out.join(", ");
  }

  // ------------------------------------------------------------------ Properties panel section
  function inspect(section, part, def, ctx) {
    // Placeholders (placeholder-ui.js): their own section; a part resolved from one offers the way back.
    if (section && part?.resolvedFrom && !GP()?.isGeneric(def) && globalThis.WafflePlaceholderUI) { WafflePlaceholderUI.resolvedSection(section, part, def, ctx); return; }
    if (!section || !GP()?.isGeneric(def)) return;
    if (def.generic.role === "placeholder" && globalThis.WafflePlaceholderUI) { ensureCss(); WafflePlaceholderUI.inspect(section, part, def, ctx); return; }
    ensureCss();
    const host = H(), g = def.generic, F = GP().FAMILIES[g.family];
    const box = el("div", null, "gp-inspector"); box.setAttribute("aria-label", "Generic part");
    const head = el("p", null, "gp-inspector-head");
    head.append(el("strong", g.family === "connector" ? def.name : (F?.title || g.family)), el("span", " · generic" + (GP().customised(def) ? " · edited by hand" : "")));
    box.append(head);
    // fn returns true when only the component's own parts changed, or GP().edit's report: its regenerated
    // and library say what else changed (GP().touching).
    const edit = (fn, label) => editPart(ctx, host, part, label, fn);
    const apply = change => edit(p => {
      const r = GP().edit(p, part, change);
      if (r.refused) throw Error(r.message);
      return r;
    }, "Edit generic part");
    if (g.family === "connector") {
      const s = g;
      box.append(el("p", s.rows + "×" + s.cols + " · " + s.pitch + " mm · " + CG().NUMBERING.find(n => n[0] === s.numbering)?.[1] + " · " + (s.orientation === "right-angle" ? "right-angle" : "vertical") + ", " + (s.mount === "smd" ? "SMD" : "through-hole"), "gp-note"));
      const cols = Object.assign(el("input"), {type: "number", min: 1, max: 100, value: s.cols});
      field(box, "Pins per row", cols, "field-row").onchange = () => {
        const next = Number(cols.value);
        let made; try { made = GP().make({...s, cols: next}, host.project()); } catch (e) { ctx.info?.(e.message); cols.value = s.cols; return; }
        const loss = GP().losses(host.project(), part, made);
        if (loss.connected.length && !globalThis.confirm?.("Pins " + compact(loss.connected) + " of " + part.ref + " are connected and will be removed. Apply?")) { cols.value = s.cols; return; }
        edit(p => GP().edit(p, part, {cols: next, force: true}), "Edit connector");
      };
      box.append(WaffleNavCommon.actionButton("Edit Connector…", () => connectorDialog(host, {part, def})));
    } else {
      if (!F.colours) valueInput(box, g.family, () => part.value, {cls: "gp-field", tolerance: () => part.parameters?.Tolerance, apply: v => { if (v !== part.value) apply({value: v}); }});
      else field(box, "Colour", select(F.colours.includes(part.value) ? F.colours : [part.value, ...F.colours], part.value, "Colour"), "field-row").onchange = e => apply({value: e.target.value});
      field(box, "Package", select(groupedPackages(F), g.package, "Package"), "field-row").onchange = e => apply({package: e.target.value});
      if (F.subtypes) field(box, "Type", select(F.subtypes, g.subtype, "Diode type"), "field-row").onchange = e => apply({subtype: e.target.value});
      if (F.styled) field(box, "Symbol style", select([["iec", "IEC"], ["ansi", "ANSI"]], g.style, "Symbol style"), "field-row").onchange = e => apply({style: e.target.value});
      for (const [k, label, options] of F.fields) {
        const v = part.parameters?.[k] || "";
        const c = options ? select(["", ...(options.includes(v) || !v ? options : [v, ...options])].map(o => [o, o || "—"]), v, label) : Object.assign(el("input"), {type: "text", value: v});
        field(box, label, c, "field-row").onchange = () => apply({parameters: {[k]: c.value}});
      }
    }
    const bound = part.boundTo ? Object.entries(part.parameters || {}).find(([k]) => /^(mpn|manufacturer part)/i.test(k))?.[1] : null;
    const actions = el("div", null, "gp-actions");
    if (bound) { box.append(el("p", "Bound to " + bound + " (" + (part.boundTo.source || "library") + ")", "gp-note")); actions.append(WaffleNavCommon.actionButton("Unbind", () => edit(p => { GP().unbind(p, part); return true; }, "Unbind manufacturer part"))); }
    actions.append(WaffleNavCommon.actionButton(bound ? "Bind to Another Part…" : "Bind to Manufacturer Part…", () => bindDialog(host, part)));
    if (GP().customised(def)) actions.append(WaffleNavCommon.actionButton("Regenerate", () => {
      const touched = [];
      try { ctx.edit(() => GP().regenerate(host.project(), def.id, touched), "Regenerate generic part", () => touched); } catch (e) { ctx.info?.(e.message); }
    }));
    box.append(actions);
    section.append(box);
  }

  // ------------------------------------------------------------------ Bind to Manufacturer Part
  function selectedGeneric(host) {
    const p = host.project(), sel = new Set(host.selection());
    for (const d of p.documents) for (const i of d.items || []) if (sel.has(i.id) && i.kind === "part" && GP().isGeneric(p.library.find(x => x.id === i.def))) return i;
    return null;
  }
  function bindDialog(host, part) {
    part ||= selectedGeneric(host);
    if (!part) { host.info("Select a generic component (placed from Place › Generic component) first."); return null; }
    ensureCss();
    let list = [];
    try { list = GP().candidates(host.project(), part); } catch (e) { host.info(e.message); return null; }
    let chosen = list[0] || null;
    const bind = {label: "Bind", role: "primary", disabled: !chosen, run: () => {
      let r = null;
      const touched = GP().touching(host.project(), part);
      try { if (host.edit(() => { r = GP().bind(host.project(), part, chosen.def_id); }, "Bind manufacturer part", () => touched(true)) === false) return false; } catch (e) { host.info(e.message); return false; }
      host.select([part.id], part.id); host.info(part.ref + " bound to " + r.mpn + (r.manufacturer ? " (" + r.manufacturer + ")" : "") + ".");
    }};
    // A press, Enter or Space picks a part; Bind or a double-click binds it.
    const rows = list.map((c, i) => {
      const row = K().row({title: c.mpn + " · " + (c.manufacturer || "—"), detail: c.source + " · " + c.name, meta: c.value || "", icon: "chip", selected: c === chosen});
      row.dataset.key = String(i);
      row.addEventListener("dblclick", () => bind.button.click());
      return row;
    });
    const candidates = K().list(rows, {label: "Matching parts", fixed: true, onSelect: row => { chosen = list[Number(row.dataset.key)]; bind.button.disabled = false; }});
    const family = GP().UNIT[host.project().library.find(x => x.id === part.def)?.generic?.family];
    return WaffleShell.dialog({title: "Bind " + part.ref + " to a manufacturer part", labelWidth: 120, className: "gp-generic",
      body: [el("p", "Parts from the project library and your library sources with a manufacturer part number, the same package" + (family ? " and value (" + part.value + ")" : "") + "."),
        list.length ? candidates : K().empty({text: "No library part matches. Add one with an MPN (Library panel or a library source), or assign part numbers from Reports › Bill of materials › Optimise › Suppliers."}),
        el("p", part.ref + " stays generic; its Manufacturer and MPN fields are copied from the part you choose.")],
      actions: [{label: "Cancel", role: "dismiss"}, bind]});
  }

  // ------------------------------------------------------------------ dynamic connector: Finalise, Add Part
  function selectedDynamic(host) {
    const DS = globalThis.WaffleDynamicSymbol, p = host.project(), sel = new Set(host.selection());
    for (const i of host.doc().items) if (sel.has(i.id) && i.kind === "part" && DS?.isDynamic(p.library.find(d => d.id === i.def))) return i;
    return null;
  }
  function finaliseDialog(host) {
    const part = selectedDynamic(host);
    if (!part) { host.info("Select a dynamic connector on the schematic first."); return null; }
    ensureCss();
    const DS = globalThis.WaffleDynamicSymbol, def = host.project().library.find(x => x.id === part.def);
    const n = def.dynamic.pins.length, libs = L().sourceStore?.list?.() || [];
    const name = K().field({value: def.name === "Dynamic Connector" ? "Connector " + n + " pins" : def.name, label: "Name"});
    const save = K().checkbox("Also save it to a library"), saving = save.querySelector("input");
    const which = select([...libs.map(l => [l.id, l.name + " (" + l.defs.length + ")"]), ["@new", "New library"]], libs[0]?.id || "@new", "Library");
    const libName = K().field({value: "My parts", label: "Library name"});
    // The library rows show while the component is also saved; its name only for a new library.
    const library = K().propRow("Library", which), named = K().propRow("Library name", libName);
    const sync = () => { library.hidden = !saving.checked; named.hidden = !saving.checked || which.value !== "@new"; };
    saving.addEventListener("change", sync); which.onchange = sync; sync();
    const go = dialog => {
      if (!n) return fail(dialog, Error("Wire at least one pin before finalising the connector."));
      let frozen = null;
      const touched = [];
      try { if (host.edit(() => { frozen = DS.freeze(host.project(), part.def, {name: name.value.trim() || undefined, touched}); }, "Finalise dynamic connector", () => touched) === false) return false; } catch (e) { return fail(dialog, e); }
      let saved = "";
      if (saving.checked) {
        const all = L().sourceStore.list();
        let lib = all.find(l => l.id === which.value);
        if (!lib) { lib = {id: globalThis.Waffle.id(), name: libName.value.trim() || "My parts", description: "", defs: [], path: "", added: new Date().toISOString()}; all.push(lib); }
        let savedDef;
        host.edit(() => { const project = host.project(); savedDef = project.library.find(x => x.id === frozen.id); L().saveToLibrary(lib, savedDef, project); }, "Save to library", () => [{library: [savedDef]}]);
        saved = L().sourceStore.save(all) ? " and saved to " + lib.name : " (the library could not be saved in this browser)";
      }
      host.select([part.id], part.id);
      host.info(frozen.name + " is now a normal component" + saved + ".");
    };
    return WaffleShell.dialog({title: "Finalise " + part.ref, labelWidth: 120, className: "gp-generic",
      body: [el("p", "Freezes the " + n + "-pin dynamic connector into a normal component. Wires stay connected; new wires no longer add pins."),
        K().propRow("Name", name), K().propRow("", save), library, named],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Finalise", role: "primary", run: go}]});
  }
  function addPartDialog(host) {
    const part = selectedDynamic(host);
    if (!part) { host.info("Select a dynamic connector on the schematic first."); return null; }
    ensureCss();
    const DS = globalThis.WaffleDynamicSymbol, sheets = host.project().documents.filter(x => x.kind === "schematic");
    const sheet = select(sheets.map(s => [s.id, s.name]), sheets.find(s => s.id !== host.doc().id)?.id || host.doc().id, "Sheet");
    const go = dialog => {
      let made = null;
      const target = host.project().documents.find(x => x.id === sheet.value);
      const touched = [];
      try { if (host.edit(() => { made = DS.addPart(host.project(), part.def, target, [part.x, part.y], touched); }, "Add dynamic connector part", () => touched) === false) return false; } catch (e) { return fail(dialog, e); }
      dialog.close();
      if (target.id !== host.doc().id) host.selectDocument(target.id);
      host.select([made.id], made.id);
      host.info("Added " + made.ref + String.fromCharCode(64 + made.unit) + " on " + target.name + ". Draw wires to its edge to add pins.");
    };
    return WaffleShell.dialog({title: "Add a part of " + part.ref, labelWidth: 120, className: "gp-generic",
      body: [el("p", "Adds part " + String.fromCharCode(65 + Math.max(1, host.project().library.find(x => x.id === part.def).dynamic.parts || 1)) + " of " + part.ref + " to a sheet. Wire to its edge there to add pins; they are numbered on from the other parts."),
        K().propRow("Sheet", sheet)],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Add part", role: "primary", run: go}]});
  }

  // ------------------------------------------------------------------ install
  let installed = false;
  function install(host) {
    // Literal ids, so scripts/headless-inventory.py finds each action.
    const quick = {"generic-resistor": "resistor", "generic-capacitor": "capacitor", "generic-polarised": "polarised", "generic-electrolytic": "electrolytic",
      "generic-inductor": "inductor", "generic-ferrite": "ferrite", "generic-diode": "diode", "generic-led": "led", "generic-crystal": "crystal", "generic-fuse": "fuse",
      "generic-testpoint": "testpoint", "generic-jumper": "jumper"};
    for (const [id, f] of Object.entries(quick)) host.registerAction(id, () => quickPlace(host, f));
    host.registerAction("generic-part", () => partDialog(host));
    host.registerAction("generic-connector", () => connectorDialog(host));
    host.registerAction("generic-bind", () => bindDialog(host));
    host.registerAction("dynamic-connector-finalise", () => finaliseDialog(host));
    host.registerAction("dynamic-connector-add-part", () => addPartDialog(host));
    if (installed) return;
    installed = true;
    // Properties: a part shown before this module loaded gets its Generic section now.
    if (host.selection().length) host.select(host.selection());
  }
  const boot = () => globalThis.WaffleNavCommon?.ready?.(install);
  if (globalThis.WaffleNavCommon) boot(); else if (globalThis.document?.addEventListener) document.addEventListener("DOMContentLoaded", boot, {once: true});
  return Object.freeze({install, inspect, partDialog, connectorDialog, bindDialog, finaliseDialog, addPartDialog, quickPlace, startPlace, valueInput, stages, FAMILY_ACTIONS, _ui: Object.freeze({el, button, select, field, familyRows, editPart, createPickerDialog})});
})();
