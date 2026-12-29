"use strict";
// Placeholder components in the editor (lazy, with WaffleGenericPartsUI): Place › Generic component › Placeholder…, the
// Placeholder section of the Properties panel and Resolve…, which browses family › chip › package
// candidates and shows the placeholder's pins beside the real part's with lines joining matched pins.
// The model work is in placeholder-parts.js.
globalThis.WafflePlaceholderUI = (() => {
  const PH = () => globalThis.WafflePlaceholders, GP = () => globalThis.WaffleGenericParts, GPUI = () => globalThis.WaffleGenericPartsUI, L = () => globalThis.WaffleLibrary;
  const U = () => GPUI()._ui;
  const el = (tag, text, cls) => U().el(tag, text, cls);
  const select = (options, value, label) => U().select(options, value != null ? String(value) : value, label);
  const field = (parent, label, control, cls) => U().field(parent, label, control, cls);
  const K = () => globalThis.WaffleUIKit;
  // A refused action says why in the dialog's footer status; the dialog stays open.
  const fail = (d, e) => { d.update({status: K().statusLine(e.message, {tone: "danger"})}); return false; };
  // The parameters each family's form offers: [key, label, choices | "int" | "bool", min, max].
  const FORM = {
    opamp: [["units", "Units", [[1, "1"], [2, "2 (dual)"], [4, "4 (quad)"]]], ["power", "Power pins", [["shared", "On each unit"], ["separate", "Separate power unit"]]], ["shutdown", "Shutdown pin", "bool"]],
    comparator: [["units", "Units", [[1, "1"], [2, "2 (dual)"], [4, "4 (quad)"]]], ["power", "Power pins", [["shared", "On each unit"], ["separate", "Separate power unit"]]],
      ["output", "Output", [["push-pull", "Push-pull"], ["open-drain", "Open drain"]]]],
    bjt: [["polarity", "Polarity", [["npn", "NPN"], ["pnp", "PNP"]]]],
    mosfet: [["polarity", "Channel", [["n", "N-channel"], ["p", "P-channel"]]]],
    ldo: [["en", "Enable (EN)", "bool"], ["pg", "Power good (PG)", "bool"], ["fb", "Adjustable (FB/ADJ)", "bool"], ["nr", "Noise reduction (NR)", "bool"]],
    logic: [["function", "Function", ["and", "nand", "or", "nor", "xor", "xnor", "not", "buffer", "tristate"].map(f => [f, f === "tristate" ? "Tri-state buffer" : f.toUpperCase()])],
      ["inputs", "Inputs", "int", 2, 4], ["units", "Units", "int", 1, 6], ["schmitt", "Schmitt trigger", "bool"]],
    memory: [["type", "Type", [["sram", "SRAM"], ["dram", "DRAM"], ["nor", "NOR flash"], ["nand", "NAND flash"], ["eeprom", "EEPROM"], ["fram", "FRAM"]]],
      ["bus", "Interface", [["parallel", "Parallel"], ["spi", "SPI"], ["qspi", "Quad SPI"]]], ["address", "Address bits", "int", 1, 32], ["data", "Data bits", "int", 1, 32]],
    mcu: [["gpio", "GPIO pins", "int", 0, 64], ["spi", "SPI buses", "int", 0, 3], ["i2c", "I²C buses", "int", 0, 3], ["uart", "UARTs", "int", 0, 4], ["usb", "USB", "bool"], ["swd", "SWD debug", "bool"]],
    switch: [["type", "Type", [["spst", "SPST"], ["spdt", "SPDT"], ["tactile", "Tactile (4 pins)"]]]]
  };
  // One row per parameter: a yes/no as a checkbox at the start of the value column, a count as a stepper (in a
  // dialog), a choice as a select. The Properties panel passes its own row class (cls).
  function paramForm(parent, family, params, change, cls) {
    for (const [k, label, kind, min, max] of FORM[family] || []) {
      if (family === "memory" && (k === "address" || k === "data") && params.bus !== "parallel") continue;
      if (family === "logic" && k === "inputs" && ["not", "buffer", "tristate"].includes(params.function)) continue;
      let c;
      if (kind === "bool") { c = el("input", null, cls ? null : "ui-checkbox"); c.type = "checkbox"; c.checked = !!params[k]; c.onchange = () => change({[k]: c.checked}); }
      else if (kind === "int" && !cls) { field(parent, label, K().stepper({value: params[k], min, max, label, onChange: v => change({[k]: Number(v)})})); continue; }
      else if (kind === "int") { c = el("input"); c.type = "number"; c.min = min; c.max = max; c.value = params[k]; c.onchange = () => change({[k]: Number(c.value)}); }
      else { c = select(kind, params[k], label); c.onchange = () => change({[k]: /^\d+$/.test(c.value) ? Number(c.value) : c.value}); }
      field(parent, label, c, cls);
    }
  }
  const packageChoices = (family, params) => [["", "None (symbol only)"], ...PH().FAMILIES[family].packages(PH().FAMILIES[family].params(params)).map(p => [p, p + " (provisional)"])];

  // ------------------------------------------------------------------ Place › Generic component › Placeholder…
  function placeDialog(host) {
    let family = "opamp", params = {}, pkg = undefined, def = null, views = null;
    const {d, list, form, preview, status} = U().createPickerDialog("Place placeholder", {
      groupLabel: "Placeholder family",
      onPlace: dialog => { if (!def) return false; dialog.close(); GPUI().startPlace(host, {family, params, package: pkg}); }
    });
    function make() {
      try { def = GP().make({family, params, package: pkg}, host.project()); status(WaffleI18n.plural(def.symbol.pins.length, "pin") + (def.symbol.parts > 1 ? " in " + def.symbol.parts + " units" : "") + (def.footprint ? " · provisional " + def.package : " · no footprint")); }
      catch (e) { def = null; status(e.message, true); }
    }
    const tiles = () => U().familyRows(list, PH().ORDER, f => PH().FAMILIES[f].title, family, f => { family = f; params = {}; pkg = undefined; tiles(); build(); });
    function build() {
      const F = PH().FAMILIES[family];
      params = F.params(params);
      const rows = K().section(F.title + " placeholder", {quiet: true, note: "A placeholder never carries a manufacturer part number. Resolve… replaces it with a library component later; nets stay connected."});
      form.replaceChildren(rows);
      paramForm(rows, family, params, change => { params = {...params, ...change}; pkg = undefined; build(); });
      const choices = packageChoices(family, params);
      if (pkg === undefined) pkg = choices[1]?.[0] ?? "";
      field(rows, "Footprint", select(choices, pkg, "Footprint")).onchange = e => { pkg = e.target.value; refresh(); };
      refresh();
    }
    function refresh() { make(); if (GPUI()?.stages) { if (!views) views = GPUI().stages(preview, () => def); views.refresh(); } }
    tiles(); build();
    return d;
  }

  // ------------------------------------------------------------------ Properties panel
  function inspect(section, part, def, ctx) {
    const host = globalThis.WaffleNavHost, g = def.generic, F = PH().FAMILIES[g.family];
    const box = el("div", null, "gp-inspector"); box.setAttribute("aria-label", "Placeholder");
    const head = el("p", null, "gp-inspector-head");
    head.append(el("strong", F ? F.title : g.family), el("span", " · placeholder" + (def.footprint ? " · provisional " + (g.package || def.footprint.name) : " · no footprint")));
    box.append(head);
    const apply = change => U().editPart(ctx, host, part, "Edit placeholder", p => {
      const r = GP().edit(p, part, change);
      if (r.refused) throw Error(r.message);
      return r;
    });
    if (F) {
      paramForm(box, g.family, g.params, change => apply({params: {...g.params, ...change}, package: PH().FAMILIES[g.family].packages(F.params({...g.params, ...change})).includes(g.package) ? g.package : ""}), "gp-field");
      field(box, "Footprint", select(packageChoices(g.family, g.params), g.package || "", "Footprint"), "field-row").onchange = e => apply({package: e.target.value});
      for (const [k, label] of F.fields) {
        const c = Object.assign(el("input"), {type: "text", value: part.parameters?.[k] || ""});
        field(box, label, c, "field-row").onchange = () => apply({parameters: {[k]: c.value}});
      }
    }
    const actions = el("div", null, "gp-actions");
    actions.append(WaffleNavCommon.actionButton("Resolve…", () => resolveDialog(host, part)));
    box.append(actions);
    section.append(box);
  }
  // A resolved part: where it came from, and the way back.
  function resolvedSection(section, part, def, ctx) {
    const r = part.resolvedFrom, host = globalThis.WaffleNavHost;
    const box = el("div", null, "gp-inspector");
    box.append(el("p", "Resolved from a " + (PH().FAMILIES[r.family]?.label(r.params) || r.family) + " placeholder · " + WaffleI18n.plural(Object.keys(r.map || {}).length, "pin") + " mapped", "gp-note"));
    const actions = el("div", null, "gp-actions");
    actions.append(WaffleNavCommon.actionButton("Revert to placeholder", () => {
      const touched = GP().touching(host.project(), part);
      let r;
      try { ctx.edit(() => { r = PH().revert(host.project(), part); }, "Revert " + part.ref + " to placeholder", () => touched(false, r.library)); } catch (e) { ctx.info?.(e.message); }
    }));
    box.append(actions); section.append(box);
  }

  // ------------------------------------------------------------------ Resolve…
  const MAP_W = 520;
  // Two columns: the placeholder's function pins and the candidate's pins, a line per matched pair.
  function mapSVG(ph, def, m) {
    const left = (ph.symbol?.pins || []).filter(p => p.fn), right = def.symbol?.pins || [], rowH = 16, h = Math.max(left.length, right.length) * rowH + 8;
    const ly = new Map(left.map((p, i) => [String(p.number), 12 + i * rowH])), ry = new Map(right.map((p, i) => [String(p.number), 12 + i * rowH]));
    const conn = new Set(m.connected), esc = s => String(s).replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]));
    let s = '<svg xmlns="http://www.w3.org/2000/svg" class="ph-map" viewBox="0 0 ' + MAP_W + " " + h + '" role="img" aria-label="Pin mapping">';
    for (const p of left) {
      const y = ly.get(String(p.number)), to = m.map[String(p.number)], bad = conn.has(String(p.number)) && !to;
      s += '<text x="8" y="' + (y + 4) + '" class="' + (bad ? "ph-bad" : conn.has(String(p.number)) ? "ph-used" : "ph-idle") + '">' + esc(p.fn + (p.part ? " ·" + "ABCDEF"[p.part - 1] : "") + " (" + p.number + ")") + "</text>";
      if (to && ry.has(to)) s += '<line x1="150" y1="' + y + '" x2="' + (MAP_W - 190) + '" y2="' + ry.get(to) + '" class="' + (m.inferred.includes(String(p.number)) ? "ph-line ph-inferred" : "ph-line") + '"/>';
    }
    const taken = new Set(Object.values(m.map));
    right.forEach(p => { s += '<text x="' + (MAP_W - 182) + '" y="' + (ry.get(String(p.number)) + 4) + '" class="' + (taken.has(String(p.number)) ? "ph-used" : "ph-idle") + '">' + esc(p.number + " " + (p.name || "") + (p.part ? " ·" + "ABCDEF"[p.part - 1] : "")) + "</text>"; });
    return s + "</svg>";
  }
  // The candidates grouped by family in the side list; the chosen one's pin map, in the sheet's ink on a paper well,
  // and its mapping as property rows beside them; the mapping's state in the footer.
  function resolveDialog(host, part) {
    const F = globalThis.WaffleComponentFamilies, project = () => host.project();
    const ph = project().library.find(d => d.id === part?.def);
    if (!PH().isPlaceholder(ph)) { host.info?.("Select a placeholder part on the schematic."); return null; }
    const kind = PH().FAMILIES[ph.generic.family]?.label(ph.generic.params) || "placeholder";
    const side = el("div", null, "ui-manager-side"), view = el("div", null, "ui-manager-main ui-manager-detail"), split = el("div", null, "ui-split-manager");
    split.append(side, view);
    const all = PH().candidates(project(), part, {complete: false}), plural = (n, one) => n + " " + one + (n === 1 ? "" : "s");
    let chosen = null, manual = {}, d = null;
    // Family › chip › package: the candidate's family membership, else its name, then the footprint.
    const memberships = new Map();
    const memberOf = c => { const owner = c.lib || project(); if (!memberships.has(owner)) memberships.set(owner, F?.memberships?.(owner) || new Map()); return memberships.get(owner).get(c.def_id); };
    function renderList() {
      if (!all.length) { side.replaceChildren(K().empty({text: "No library component covers this placeholder's functions. Add one to the project or a library source (symbol wizard, import), then try again. Waffle does not invent part numbers."})); return; }
      const groups = new Map();
      for (const c of all) { const m = memberOf(c), fam = m?.name || c.name; if (!groups.has(fam)) groups.set(fam, []); groups.get(fam).push({c, chip: m?.part || c.name}); }
      side.replaceChildren(...[...groups].map(([fam, rows]) => {
        // A row: the chip (unless the head already names it) and the package; its source and coverage as the detail.
        const list = K().list(rows.map(({c, chip}, i) => {
          const row = K().row({title: (chip === fam ? "" : chip + " › ") + (c.footprint || "No footprint"), selected: chosen === c,
            detail: c.source + (c.missing.length ? " · " + plural(c.missing.length, "connected pin") + " unmatched" : " · covers every connected function") + (c.unused ? " · " + c.unused + " spare" : "")});
          row.dataset.key = String(i);
          return row;
        }), {label: fam, onSelect: row => {
          // One choice across the families' lists: the list moves its own selection, the others drop theirs.
          for (const other of side.querySelectorAll('[role="option"][aria-selected="true"]')) if (other !== row) other.setAttribute("aria-selected", "false");
          pick(rows[Number(row.dataset.key)].c);
        }});
        list.classList.add("ui-manager-side-list");
        return K().section(fam, {quiet: true}, list);
      }));
    }
    function pick(c) { chosen = c; manual = {}; renderView(); }
    function current() { return chosen ? PH().mapping(project(), part, chosen.def, {manual}) : null; }
    const apply = {label: "Apply", role: "primary", disabled: true, run: dialog => go(dialog)};
    function renderView() {
      if (!chosen) {
        view.replaceChildren(K().empty({text: "Choose a candidate to see how its pins map."}));
        if (apply.button) apply.button.disabled = true;
        d?.update({status: all.length ? "Choose a candidate to see how its pins map." : null});
        return;
      }
      if (chosen.lib) WaffleLazy.forPart(project(), "schematic", chosen.def); // what follows it is there by Apply
      const m = current(), draw = el("div", null, "ui-cad-well ph-draw");
      draw.dataset.face = "paper";
      draw.innerHTML = mapSVG(ph, chosen.def, m);
      const parts = [el("h3", chosen.name, "ui-section-title"), draw];
      if (m.inferred.length) parts.push(el("p", "Functions of " + plural(m.inferred.length, "pin") + " were inferred from the library part's pin names (dashed lines)."));
      // Map by hand: one row per function pin; a connected pin says so under its pin, an error while it has none.
      const options = [["", "—"], ...chosen.def.symbol.pins.map(q => [String(q.number), q.number + " " + (q.name || "")])];
      const rows = ph.symbol.pins.filter(q => q.fn).map(p => {
        const n = String(p.number), connected = m.connected.includes(n), s = select(options, m.map[n] || "", "Pin for " + p.fn);
        s.onchange = () => { manual[n] = s.value; renderView(); };
        return K().propRow(p.fn + (p.part ? " (unit " + p.part + ")" : ""), s, connected ? (m.map[n] ? {help: "Connected"} : {error: "Connected"}) : {});
      });
      parts.push(K().section("Pin mapping", {}, ...rows));
      const spare = m.unused.filter(q => !/^(NC|N\/C|DNC)$/i.test(q.name));
      if (spare.length) parts.push(el("p", "Unused on " + chosen.name + ": " + spare.slice(0, 16).map(q => q.number + (q.name ? " " + q.name : "")).join(", ") + (spare.length > 16 ? "…" : "") + ". Tie off spare inputs and enables (Design insights lists floating inputs)."));
      view.replaceChildren(...parts);
      if (apply.button) apply.button.disabled = m.missing.length > 0;
      d?.update({status: m.missing.length ? "Map connected pins " + m.missing.join(", ") + " to continue." : plural(Object.keys(m.map).length, "pin") + " mapped"});
    }
    function go(dialog) {
      if (!chosen) return false;
      let r, said = "";
      const touched = GP().touching(project(), part);
      try {
        const accepted = host.edit(() => {
          let id = chosen.def_id, added = null;
          if (chosen.lib) { ({def: added, said} = L().addComponent(chosen.lib, chosen.def, project())); id = added.id; }
          r = PH().resolve(project(), part, id, {mapping: manual});
          if (r.refused) throw Error(r.message);
          if (added) r.library.push(added);
        // A component taken from a library source brings its families and its 3D model, stored once in the project.
        }, "Resolve " + part.ref + " to " + chosen.name, () => [...touched(false, r.library), {fields: ["blobs", "componentFamilies"]}]);
        if (accepted === false) return false;
      } catch (e) { return fail(dialog, e); }
      host.info?.(part.ref + " resolved to " + chosen.name + " · " + WaffleI18n.plural(r.mapped, "pin") + " mapped" + (r.labelled ? " · " + WaffleI18n.plural(r.labelled, "net label pair") + " kept connections" : "") + (said ? ". " + said : ""));
    }
    if (all[0] && !all[0].missing.length) chosen = all[0];
    renderList(); renderView();
    d = WaffleShell.dialog({title: "Resolve " + part.ref + " · " + kind.charAt(0).toUpperCase() + kind.slice(1), size: "large", labelWidth: 120, body: [split],
      actions: [{label: "Cancel", role: "dismiss"}, apply]});
    renderView();
    return d;
  }
  function selected(host) {
    const p = host.project(), sel = new Set(host.selection?.() || []);
    for (const d of p.documents) for (const i of d.items || []) if (sel.has(i.id) && i.kind === "part" && PH().isPlaceholder(p.library.find(x => x.id === i.def))) return i;
    return PH().unresolved(p)[0]?.part || null;
  }
  function install(host) {
    host.registerAction("generic-placeholder", () => placeDialog(host));
    host.registerAction("placeholder-resolve", () => { const part = selected(host); if (part) resolveDialog(host, part); else noneDialog(); });
  }
  function noneDialog() {
    return WaffleShell.dialog({title: "Resolve placeholder", body: [K().empty({title: "No unresolved placeholders in this design",
      text: "Place one with Place › Generic component › Placeholder…, then resolve it here, from its Properties or from Design insights."})]});
  }
  const boot = () => globalThis.WaffleNavCommon?.ready?.(install);
  if (globalThis.WaffleNavCommon) boot(); else if (globalThis.document?.addEventListener) document.addEventListener("DOMContentLoaded", boot, {once: true});
  return Object.freeze({install, placeDialog, inspect, resolvedSection, resolveDialog, mapSVG});
})();
