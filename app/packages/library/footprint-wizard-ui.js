"use strict";
// The IPC-7351B footprint wizard's dialog and its Batch footprints dialog. The land-pattern core is
// footprint-wizard.js (WaffleFootprintWizard), which loads first.
globalThis.WaffleFootprintWizardUI = (() => {
  const {r6, squash, EXT, FAMILIES, FIELDS, setPath, defaults, tol, roundOffOf, generate, batch} = globalThis.WaffleFootprintWizard;

  const getPath = (o, k) => k.split(".").reduce((v, p) => v?.[p], o);

  // ctx: {commit(def, andPlace, edit), commitBatch(defs), info?, spec?}.
  function open(ctx = {}) {
    const L = globalThis.WaffleLibrary, ui = globalThis.WaffleLibraryPanelUI.ui, el = ui.el, K = globalThis.WaffleUIKit;
    globalThis.WaffleI18n?.scope?.(".fw-dialog", ["fpwizard"]);
    let spec = ctx.spec ? JSON.parse(JSON.stringify(ctx.spec)) : defaults("gullwing", "SOIC-8");
    if (!FAMILIES.some(f => f.id === spec.family)) spec = defaults("gullwing", "SOIC-8");
    let result = null, stage = null;
    const presetSel = el("select", null, "ui-field"), dimensions = K.section("Dimensions");
    const preview = el("canvas"), well = el("div", null, "ui-cad-well fw-well"), summary = el("div");
    const name = el("span"), stageHead = el("div", null, "ui-workspace-stage-hd");
    stageHead.append(name, K.button("Copy", {variant: "quiet", size: "sm", run: () => globalThis.navigator?.clipboard?.writeText(result?.footprint.name || "")}));
    well.append(preview);
    presetSel.setAttribute("aria-label", "Preset");
    // Family picker: a searchable combobox grouped SMD / THT / Mechanical. Typing also finds presets
    // ("soic-16", "to-220", "0603"); arrows move, Enter picks, Escape closes the list.
    const famBox = el("div", null, "fw-family"), famIn = el("input"), famList = el("div", null, "ui-select-list"); // a library completion list
    famList.dataset.completion = "";
    const listId = "fw-list-" + Math.random().toString(36).slice(2, 8);
    famList.id = listId; famList.setAttribute("role", "listbox"); famList.setAttribute("aria-label", "Package families"); famList.hidden = true;
    famIn.type = "search"; famIn.placeholder = "Search: SOIC, QFN, TO-220, 0603…"; famIn.spellcheck = false; famIn.autocomplete = "off";
    for (const [k, v] of [["role", "combobox"], ["aria-label", "Package family"], ["aria-controls", listId], ["aria-expanded", "false"], ["aria-autocomplete", "list"]]) famIn.setAttribute(k, v);
    famBox.append(WaffleUI.searchField(famIn), famList);
    const GROUPS = [["SMD", "Surface mount"], ["THT", "Through-hole"], ["Mechanical", "Mechanical"]];
    let options = [], active = -1, typed = false;
    function fillList() {
      const words = typed ? famIn.value.toLowerCase().split(/\s+/).filter(Boolean) : [];
      const hit = text => words.every(w => text.toLowerCase().includes(w) || squash(text).includes(squash(w)));
      famList.replaceChildren(); options = [];
      let presetRows = 0;
      for (const [g, label] of GROUPS) {
        const rows = [];
        for (const f of FAMILIES.filter(x => (x.group || "SMD") === g)) {
          const base = f.title + " " + f.id + " " + (f.keywords || "") + " " + g;
          if (!words.length || hit(base)) rows.push({f, preset: null});
          if (words.length) for (const p of f.presets) if (presetRows < 60 && words.some(w => squash(p).includes(squash(w))) && hit(p + " " + base)) { rows.push({f, preset: p}); presetRows++; }
        }
        if (!rows.length) continue;
        const head = el("div", label, "ui-select-group"); head.setAttribute("role", "presentation"); famList.append(head);
        for (const r of rows) {
          const o = el("div", null, "ui-select-option"); o.id = listId + "-" + options.length; o.setAttribute("role", "option"); o.setAttribute("aria-selected", "false");
          o.append(el("span", r.preset || r.f.title)); if (r.preset) o.append(el("small", r.f.title));
          o.onmousedown = e => { e.preventDefault(); choose(r); };
          famList.append(o); options.push({...r, node: o});
        }
      }
      if (!options.length) famList.append(K.empty({text: "No package matches."}));
      setActive(words.length ? 0 : Math.max(0, options.findIndex(o => o.f.id === spec.family && !o.preset)));
    }
    function setActive(i) {
      active = options.length ? Math.max(0, Math.min(options.length - 1, i)) : -1;
      options.forEach((o, k) => o.node.setAttribute("aria-selected", String(k === active)));
      if (active >= 0) { famIn.setAttribute("aria-activedescendant", options[active].node.id); options[active].node.scrollIntoView?.({block: "nearest"}); }
      else famIn.removeAttribute("aria-activedescendant");
    }
    function openList() { if (famList.hidden) { famList.hidden = false; famIn.setAttribute("aria-expanded", "true"); fillList(); } }
    function closeList() { famList.hidden = true; famIn.setAttribute("aria-expanded", "false"); famIn.removeAttribute("aria-activedescendant"); typed = false; showFamily(); }
    function showFamily() { famIn.value = FAMILIES.find(f => f.id === spec.family)?.title || spec.family; }
    function choose(r) {
      spec = {...defaults(r.f.id, r.preset || undefined), density: spec.density, ...(spec.roundOff != null ? {roundOff: spec.roundOff} : {})};
      closeList(); buildPresets(); buildFields(); recompute(true); needModule(r.f);
    }
    // Families built by another lazy module (the connector generator) load it, then regenerate.
    function needModule(f) {
      const ext = EXT[f?.id];
      if (ext?.needs && !globalThis.WaffleConnectorGen && globalThis.WaffleLazy?.need) WaffleLazy.need(ext.needs).then(() => recompute(true), () => {});
    }
    famIn.onclick = () => openList();
    famIn.oninput = () => { typed = true; famList.hidden = false; famIn.setAttribute("aria-expanded", "true"); fillList(); };
    famIn.onfocus = () => famIn.select();
    famIn.onblur = () => { if (!famList.hidden) closeList(); };
    famIn.onkeydown = e => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (famList.hidden) openList(); else setActive(active + (e.key === "ArrowDown" ? 1 : -1)); }
      else if (e.key === "Home" && !famList.hidden && !typed) { e.preventDefault(); setActive(0); }
      else if (e.key === "End" && !famList.hidden && !typed) { e.preventDefault(); setActive(options.length - 1); }
      else if (e.key === "Enter" && !famList.hidden) { e.preventDefault(); e.stopPropagation(); if (active >= 0) choose(options[active]); }
      else if (e.key === "Escape" && !famList.hidden) { e.preventDefault(); e.stopPropagation(); closeList(); }
    };
    const levels = K.segmented([["A", "A · Most"], ["B", "B · Nominal"], ["C", "C · Least"]], {label: "Density level", onChange: k => { spec.density = k; recompute(true); }});
    ["Density level A (Most): wave solder, rework, low density", "Density level B (Nominal): typical reflow", "Density level C (Least): high density"].forEach((title, i) => { levels.children[i].title = title; });
    // Round-off (house style), kept with the spec (fp.wizard) and remembered for the next wizard run.
    const ROUND_KEY = "atrium.footprintWizard.roundOff";
    const makeSel = (items, value, label, onChange) => {
      const s = el("select", null, "ui-field"); s.setAttribute("aria-label", label);
      for (const item of items) { const [v, t] = Array.isArray(item) ? item : [item, item]; s.add(new Option(t, v)); }
      if (value != null) s.value = String(value);
      s.onchange = () => onChange(s.value);
      return s;
    };
    const roundSel = makeSel([["0.05", "Round 0.05 (IPC)"], ["0.025", "Round 0.025"], ["0.01", "Round 0.01"], ["kicad", "Round as KiCad"]], null, "Round-off", v => {
      spec.roundOff = v === "kicad" ? "kicad" : +v; try { globalThis.localStorage?.setItem(ROUND_KEY, v); } catch {} recompute();
    });
    roundSel.title = "Round-off of the land dimensions Z, G and X";
    if (spec.roundOff == null) { try { const v = globalThis.localStorage?.getItem(ROUND_KEY); if (v) spec.roundOff = v === "kicad" ? v : +v; } catch {} }
    presetSel.onchange = () => { spec = {...defaults(spec.family, presetSel.value), density: spec.density, ...(spec.roundOff != null ? {roundOff: spec.roundOff} : {})}; buildFields(); recompute(true); };
    function buildPresets() {
      presetSel.replaceChildren(new Option("Custom", ""));
      for (const p of FAMILIES.find(f => f.id === spec.family).presets) presetSel.add(new Option(p, p));
      presetSel.value = spec.preset || "";
    }
    function numberInput(value, label, write, unit = "mm") {
      const i = el("input", null, "ui-field ui-field-number"); i.type = "text"; i.inputMode = "decimal"; i.value = value ?? ""; i.setAttribute("aria-label", label); i.spellcheck = false;
      globalThis.WaffleLazy?.numericField?.(i, {unit: unit ?? "", integer: unit === "ea", nanometres: unit === "mm"});
      i.oninput = () => { const v = unit === "mm" && globalThis.Waffle ? Waffle.units.parse(i.value, unit) : Number(i.value); ui.rejectField(i, !Number.isFinite(v)); if (Number.isFinite(v)) { write(v); presetSel.value = ""; spec.preset = ""; recompute(); } };
      i.onkeydown = e => { if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); const v = Number(i.value) || 0, step = e.shiftKey ? .1 : .01; i.value = r6(v + (e.key === "ArrowUp" ? step : -step)); i.oninput(); } };
      return i;
    }
    // A number with its unit inside the field's box (the library's measure markup).
    const measure = (input, unit) => { const m = el("span", null, "ui-field-measure"); m.append(input, el("span", unit, "ui-field-unit")); return m; };
    const wideNumber = (value, label, write, unit, count = false) => {
      const input = numberInput(value, label, write, count ? "ea" : unit);
      return unit ? measure(input, unit) : input;
    };
    // Min, nom and max share the value column in three equal fields under one head.
    const tolHead = () => { const h = el("div", null, "fw-tol fw-tol-head"); h.append(el("span", "Min"), el("span", "Nom"), el("span", "Max")); const row = K.propRow("", h); row.setAttribute("aria-hidden", "true"); return row; };
    function buildFields() {
      dimensions.replaceChildren(dimensions.firstChild);
      let head = false;
      for (const [key, label, kind] of FIELDS[spec.family]) {
        const v = getPath(spec, key);
        if (Array.isArray(kind)) {
          dimensions.append(K.propRow(label, makeSel(kind, v ?? kind[0][0], label, val => { const num = Number(val); setPath(spec, key, String(num) === val ? num : val); recompute(); })));
        } else if (kind === "tol") {
          if (!head) { dimensions.append(tolHead()); head = true; }
          let t; try { t = tol(v ?? 0); } catch { t = {min: 0, nom: 0, max: 0}; }
          const cur = {min: t.min, nom: t.nom, max: t.max}, group = el("div", null, "fw-tol"), ins = [];
          for (const part of ["min", "nom", "max"]) {
            ins.push(numberInput(r6(cur[part]), label + " " + part, x => {
              cur[part] = x;
              if (part === "nom") { const h = (cur.max - cur.min) / 2; cur.min = r6(x - h); cur.max = r6(x + h); ins[0].value = cur.min; ins[2].value = cur.max; }
              setPath(spec, key, {min: cur.min, max: cur.max, nom: part === "nom" ? x : r6((cur.min + cur.max) / 2)});
              if (part !== "nom") ins[1].value = r6((cur.min + cur.max) / 2);
            }));
            group.append(measure(ins.at(-1), "mm"));
          }
          dimensions.append(K.propRow(label, group));
        } else if (kind === "text") {
          const text = Array.isArray(v) ? v.map(o => o && typeof o === "object" ? [o.n, o.x, o.y, o.l, o.w, o.toe || "none"].join(" ") : o).join(v.some(o => o && typeof o === "object") ? "; " : ", ") : v;
          const i = K.field({value: text ?? "", label, onInput: value => { setPath(spec, key, value); recompute(); }}); i.spellcheck = false;
          dimensions.append(K.propRow(label, i));
        } else {
          dimensions.append(K.propRow(label, wideNumber(v, label, x => setPath(spec, key, kind === "int" ? Math.round(x) : x), kind === "num" && key !== "pasteCoverage" ? "mm" : null, kind === "int")));
        }
      }
      const rows = [["fab", "Fabrication tolerance F"], ["place", "Placement tolerance P"]].map(([key, label]) => K.propRow(label, wideNumber(spec[key], label, x => { spec[key] = x; }, "mm")));
      rows.push(K.propRow("Pad shape", makeSel(["roundrect", "rect", "round", "oval"], spec.padShape || "roundrect", "Pad shape", v => { spec.padShape = v; recompute(); })));
      rows.push(K.checkbox("Also create a schematic symbol", {checked: spec.symbol !== false, onChange: on => { spec.symbol = on; recompute(); }}));
      tolerances.replaceWith(tolerances = K.section("Tolerances and outputs", {collapsible: true, open: false}, ...rows));
    }
    let tolerances = el("div");
    function sync() { levels.select(spec.density || "B"); roundSel.value = String(roundOffOf(spec)); if (famList.hidden) showFamily(); }
    let frame = 0;
    let summaryTimer = 0;
    function recompute(fit) {
      let error = "";
      try { result = generate(spec); } catch (e) { result = null; error = e.message; }
      // Validation decides whether the result may be added; the detailed summary is debounced.
      const v = result ? L.validateDef(result, {footprintWarnings: false}) : {ok: false, errors: []};
      if (result && !v.ok) error = v.errors[0];
      d.update({status: error && K.statusLine(error, {tone: "danger"})});
      for (const a of commits) a.button.disabled = !v.ok;
      clearTimeout(summaryTimer); summaryTimer = setTimeout(renderSummary, fit ? 0 : 120);
      if (fit) stage.fit();
      if (!frame) frame = setTimeout(() => { frame = 0; stage.render(); }, 0);
    }
    function renderSummary() {
      summary.replaceChildren();
      name.textContent = result?.footprint.name || "";
      stageHead.hidden = !result;
      if (!result) return;
      const fp = result.footprint, i = fp.ipc;
      const grid = el("div", null, "ui-stat-grid");
      const add = (k, v) => { const c = el("div", null, "ui-stat-cell"); c.append(el("span", k, "ui-stat-label"), el("span", v, "ui-stat-value")); grid.append(c); };
      if (i.Z != null) { add("Z (toe span)", i.Z.toFixed(2) + " mm"); add("G (heel gap)", i.G.toFixed(2) + " mm"); add("X (land width)", i.X.toFixed(2) + " mm"); add("Land", i.padLength.toFixed(2) + " × " + i.X.toFixed(2) + " mm"); add("Land centre", "±" + i.padCentre.toFixed(3) + " mm"); }
      if (i.goal?.toe != null) add("Goals JT/JH/JS", [i.goal.toe, i.goal.heel, i.goal.side].map(v => v.toFixed(2)).join(" / ") + " mm");
      if (i.roundOff != null) add("Round-off", i.roundOff === "kicad" ? "KiCad" : i.roundOff + " mm");
      if (i.land != null) add("Land Ø", i.land.toFixed(2) + " mm");
      if (i.hole != null) add("Hole Ø", i.hole.toFixed(2) + " mm");
      if (i.balls != null) add("Balls", String(i.balls));
      if (i.paste) add("EP paste", Math.round(i.paste.coverage * 100) + " % · " + WaffleI18n.plural(i.paste.windows, "window"));
      if (i.thermalVias) add("Thermal vias", String(i.thermalVias));
      add("Courtyard", fp.courtyard ? (fp.courtyard[2] - fp.courtyard[0]).toFixed(2) + " × " + (fp.courtyard[3] - fp.courtyard[1]).toFixed(2) + " mm" : "—");
      if (fp.height) add("Height", fp.height.toFixed(2) + " mm");
      add("Pads", String(fp.pads.filter(p => !p.thermalVia).length));
      if (grid.children.length % 2) grid.append(el("div", null, "ui-stat-cell")); // the last row's empty half
      summary.append(grid);
      for (const s of i.sources || []) summary.append(el("p", s));
      for (const f of i.flagged || []) summary.append(K.statusLine("⚑ " + f, {tone: "warning"}));
      for (const x of L.checkFootprint(fp).filter(x => x.level !== "info").slice(0, 6)) summary.append(K.statusLine(x.message, {tone: "warning"}));
    }
    // Dimension call-outs for Z and G on the preview, in screen space.
    function drawDims(c, s) {
      const i = result?.footprint?.ipc; if (!i || i.Z == null) return;
      const y = (result.footprint.courtyard?.[3] ?? i.Z / 2) + .6, top = (result.footprint.courtyard?.[1] ?? -i.Z / 2) - .6;
      const line = (x0, x1, yy, label) => {
        const a = s.toScreen([x0, yy]), b = s.toScreen([x1, yy]);
        c.beginPath(); c.moveTo(a[0], a[1]); c.lineTo(b[0], b[1]);
        for (const p of [a, b]) { c.moveTo(p[0], p[1] - 4); c.lineTo(p[0], p[1] + 4); }
        c.stroke(); c.fillText(label, (a[0] + b[0]) / 2, a[1] - 4);
      };
      c.save(); c.strokeStyle = "#8fd8ff"; c.fillStyle = "#8fd8ff"; c.lineWidth = 1; c.font = "11px " + ui.mono; c.textAlign = "center";
      line(-i.Z / 2, i.Z / 2, y, "Z " + i.Z.toFixed(2)); line(-i.G / 2, i.G / 2, top, "G " + i.G.toFixed(2));
      c.restore();
    }
    const rail = el("div", null, "ui-workspace-controls"), stagePane = el("div", null, "ui-workspace-stage"), body = el("div", null, "ui-split-workspace");
    rail.append(K.section("Package", {}, K.propRow("Family", famBox, {stacked: true}), K.propRow("Preset", presetSel), K.propRow("Density", levels), K.propRow("Round-off", roundSel)), dimensions, tolerances);
    stagePane.append(stageHead, well, summary);
    body.append(rail, stagePane);
    const save = async (place, edit) => {
      const fields=globalThis.WaffleNumericFields;
      if (fields?.pending(d) && !await fields.flush(d)) return false;
      if (!d.open) return false;
      let def, error = "";
      try { def = generate(spec); } catch (e) { error = e.message; }
      const v = def && L.validateDef(def, {footprintWarnings: false});
      if (v && !v.ok) error = v.errors[0];
      if (error) { d.update({status: K.statusLine(error, {tone: "danger"})}); return false; }
      // The dialog stays open if the commit is refused, so nothing typed is lost.
      if (ctx.commit?.(def, place, edit) === false) return false;
    };
    const commits = [
      {label: "Open in footprint editor", role: "utility", run: () => save(false, true)},
      {label: "Add to library", run: () => save(false)},
      {label: "Add and place", role: "primary", run: () => save(true)}
    ];
    const d = WaffleShell.dialog({title: "IPC-7351B footprint wizard", className: "fw-dialog", size: "large", labelWidth: 120, body: [body],
      actions: [{label: "Batch…", role: "utility", run: () => { openBatch(ctx, () => d.update({status: ""})); return false; }}, commits[0], commits[1], {label: "Cancel", role: "dismiss"}, commits[2]]});
    ui.shortcut(commits[1].button, "Add to library", "Mod+Enter");
    d.addEventListener("keydown", e => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); commits[1].button.click(); } });
    stage = ui.stage(preview, {kind: "pcb", def: () => result || {name: "", footprint: {pads: [], shapes: []}}, overlay: (c, s) => drawDims(c, s)});
    // The Z and G call-outs sit outside the courtyard: every fit, the first one included, leaves them room.
    const fitPattern = stage.fit;
    stage.fit = r => { fitPattern(r); stage.zoom(.72); };
    preview.tabIndex = 0;
    preview.setAttribute("aria-label", "IPC footprint preview");
    ui.paletteSurface(d, "ipc", preview, stage, {
      pins: () => result?.footprint?.pads || [],
      hitAt: point => result?.footprint?.pads.find(pad => globalThis.WaffleFootprintEditor?.padContains(pad, point)),
      families: () => FAMILIES,
      chooseFamily: (id, preset) => { const f = FAMILIES.find(row => row.id === id); if (d.open && f) choose({f, preset}); },
      commands: () => result ? [
        {key:"cmd:ipc:library", kind:"command", label:"Add to library", detail:"IPC-7351B footprint wizard", run:() => commits[1].button.click()},
        {key:"cmd:ipc:edit", kind:"command", label:"Open in footprint editor", detail:"IPC-7351B footprint wizard", run:() => commits[0].button.click()}
      ] : []
    });
    buildPresets(); buildFields(); sync(); recompute(true); needModule({id: spec.family});
    stage.observe();
    return {dialog: d, spec: () => spec, result: () => result};
  }

  // Batch dialog: CSV or TSV specs, a result per row, then add every good footprint to the library.
  const BATCH_EXAMPLE = "family,preset,density,pins,pitch\nsop,SOIC-16,B\nqfn,QFN-20 4×4 0.5,B\nchip,0805,C\ndip,DIP-16,B\ngullwing,,B,24,0.65\n";
  function openBatch(ctx, added) {
    const K = globalThis.WaffleUIKit, el = globalThis.WaffleLibraryPanelUI.ui.el;
    const help = el("p", "One footprint per line. Columns: family, preset, density, then any dimension (L, W, T, pins, pitch, EP.D…). Ranges: 5.8..6.2 or 6±0.2.");
    const ta = el("textarea", null, "ui-field fw-specs"); ta.rows = 9; ta.spellcheck = false; ta.value = BATCH_EXAMPLE; ta.setAttribute("aria-label", "Footprint specs (CSV)");
    const results = el("div");
    let rows = [];
    const generate = () => {
      let error = "";
      try { rows = batch(ta.value); } catch (e) { rows = []; error = e.message; }
      const table = K.analysisTable(["Line", "Footprint", "Status"], error ? null : rows, r => {
        const tr = el("tr"), line = el("td", String(r.row), "is-number");
        tr.append(line, el("td", r.ok ? r.name : r.error), el("td"));
        tr.lastChild.append(r.ok ? K.badge("Ready", "success") : K.badge("Error", "danger"));
        return tr;
      }, {tableClass: "ui-table"});
      table.querySelector("th").classList.add("is-number");
      const section = K.section("Results", {count: rows.length}, table);
      results.replaceChildren(section, ...(error ? [K.statusLine(error, {tone: "danger"})] : []));
      addAll.button.disabled = !rows.some(r => r.ok);
      return false;
    };
    const addAll = {label: "Add all to library", role: "primary", disabled: true, run: () => {
      const defs = rows.filter(r => r.ok).map(r => r.def);
      if (!defs.length || !ctx.commitBatch?.(defs)) {
        d.update({status: K.statusLine("Could not add the footprints. Check the project and try again.", {tone: "danger"})});
        return false;
      }
      added();
    }};
    const d = WaffleShell.dialog({title: "Batch footprints", className: "fw-dialog", size: "large", body: [help, ta, results],
      actions: [{label: "Generate", role: "utility", run: generate}, {label: "Cancel", role: "dismiss"}, addAll]});
    generate();
    return d;
  }

  return Object.freeze({open});
})();
