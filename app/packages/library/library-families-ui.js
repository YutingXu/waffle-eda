"use strict";
// Family membership and package choices operate on exact project definitions.
globalThis.WaffleLibraryFamiliesUI = (() => {
  const F = WaffleComponentFamilies, K = () => globalThis.WaffleUIKit;
  const compare = new Intl.Collator(undefined, {numeric: true}).compare;
  const projectOf = ctx => ctx.currentProject ? ctx.currentProject() : ctx.project;
  const packageOf = d => globalThis.WaffleCatalogue?.packageOf(d) || d.footprint?.name || "";
  const componentLabel = d => [d.name, packageOf(d) || (d.symbol ? "Symbol only" : "Footprint only")].filter((t, i, all) => all.indexOf(t) === i).join(" · ");
  // A failure about the whole action goes to the footer status; the dialog stays open.
  const fail = (d, e) => { d.update({status: K().statusLine(e.message, {tone: "danger"})}); return false; };

  // Entries that share a label told apart in words: by the first of value, description, part number, pins and the parts
  // that use them which differs between all of them (one may have none), else by their order in the library. -> Map of ID to words.
  function told(defs, labels, project) {
    const out = new Map(), groups = new Map(), pins = d => d.symbol?.pins?.length || d.footprint?.pads?.length;
    for (const d of defs) { const label = labels.get(d.id); if (!groups.has(label)) groups.set(label, []); groups.get(label).push(d); }
    const ways = [d => d.value, d => d.description, d => d.parameters?.MPN, d => pins(d) && WaffleI18n.plural(pins(d), "pin"), d => {
      const refs = [...new Set(WaffleLibrary.usage(project, d.id).map(u => u.item.ref).filter(Boolean))].sort(compare);
      return refs.length ? "used by " + refs.slice(0, 3).join(", ") + (refs.length > 3 ? " and " + (refs.length - 3) + " more" : "") : "not used";
    }];
    for (const twins of groups.values()) if (twins.length > 1) {
      const words = ways.map(way => twins.map(d => way(d) || "")).find(all => new Set(all).size === all.length) || twins.map((_, k) => k + 1 + " of " + twins.length);
      twins.forEach((d, k) => out.set(d.id, words[k]));
    }
    return out;
  }

  // A search by name or package over the eligible definitions, shown as a select (choose) or as a picker list of rows
  // (a press, Enter or Space picks, a double-click runs onPick). At most 80 are offered; the search narrows the rest.
  function picker(defs, {project, placeholder, label, prompt, list: rows = false, onSelect, onPick}) {
    const search = K().search({placeholder});
    // Over a list, the search spans the body, apart from the captioned fields under it.
    if (rows) search.dataset.uiFieldColumn = "picker search";
    const labels = new Map(defs.map(d => [d.id, componentLabel(d)]));
    const sorted = defs.slice().sort((a, b) => compare(labels.get(a.id), labels.get(b.id)));
    const byId = new Map(defs.map(d => [d.id, d]));
    const apart = told(defs, labels, project), optionLabel = id => [labels.get(id), apart.get(id)].filter(Boolean).join(" · ");
    const select = rows ? null : K().select([], {label});
    const list = rows ? K().list([], {label, fixed: true, onSelect: row => choose(row.dataset.key), search: search.input}) : null, none = rows ? K().empty({text: "No matching entries"}) : null;
    let chosen = "";
    const selected = () => byId.get(select ? select.value : chosen);
    const matches = (def, q) => !q || (globalThis.WaffleCatalogue?.matches(def, q) ?? WaffleLibrary.search([def], q).length > 0) || def.id === q;
    let eligible = () => true;
    function choose(id) {
      chosen = id;
      onSelect(selected());
    }
    // The name (with its package where the footprint's name does not say it) as the title, the footprint as the detail,
    // and what tells it apart where two rows would read alike.
    function row(def) {
      const pkg = packageOf(def), land = def.footprint?.name || "";
      const detail = (land || pkg || (def.symbol ? "Symbol only" : "Footprint only")) + (apart.get(def.id) ? " · " + apart.get(def.id) : "");
      const r = K().row({title: def.name + (pkg && pkg !== land ? " · " + pkg : ""), detail, icon: def.footprint ? "chip" : "schematic", selected: def.id === chosen});
      r.dataset.key = def.id;
      r.addEventListener("dblclick", () => onPick?.());
      return r;
    }
    function refresh(filter = eligible) {
      eligible = filter;
      const q = search.input.value.trim(), limit = 80;
      const options = sorted.filter(def => eligible(def) && matches(def, q)), shown = options.slice(0, limit);
      if (select) {
        const before = select.value;
        select.replaceChildren(new Option(options.length ? prompt : "No matching entries", ""));
        select.disabled = !options.length;
        for (const def of shown) select.add(new Option(optionLabel(def.id), def.id));
        if (options.length > limit) {
          const more = new Option("Search to see more entries", ""); more.disabled = true; select.add(more);
        }
        select.value = [...select.options].some(o => o.value === before) ? before : "";
      } else {
        if (!shown.some(def => def.id === chosen)) chosen = "";
        list.replaceChildren(...shown.map(row));
        if (options.length > limit) {
          const more = K().row({title: "Search to see more entries"}); more.setAttribute("aria-disabled", "true"); list.append(more);
        }
        list.hidden = !options.length; none.hidden = !!options.length;
      }
      onSelect(selected());
    }
    search.input.addEventListener("input", () => refresh());
    if (select) select.onchange = () => onSelect(selected());
    return {search, select, list, none, selected, refresh, optionLabel};
  }

  function manage(ctx, {initial, done} = {}) {
    // Save writes back the members of a family as it was opened on.
    const current = WaffleLibraryPanelUI.holdProject(ctx, project => project.componentFamilies);
    const owner = projectOf(ctx), defs = owner.library.filter(d => !d.mirrorOf && (d.symbol || d.footprint));
    const definitions = new Map(defs.map(d => [d.id, d])), membership = F.memberships(owner);
    const families = F.browse(owner, defs.filter(d => membership.has(d.id))).filter(row => row.kind === "family");
    const family = K().select([["", "New family…"], ...families.map(f => [f.id, f.name])], {label: "Family"});
    const name = K().field({label: "Family name"}), entries = K().el("tbody");
    name.autocomplete = "off";
    const drafts = new Map(families.map(f => [f.id, {name: f.name, members: new Map(f.parts.flatMap(p => p.options.map(v => [v.id, p.name])))}]));
    const fresh = {name: "", members: new Map()};
    const initialDef = definitions.get(initial);
    if (initialDef && !membership.has(initial)) fresh.members.set(initial, initialDef.name);
    drafts.set("", fresh);
    family.value = membership.get(initial)?.id || (initialDef ? "" : families[0]?.id || "");
    let draft = drafts.get(family.value), d = null;

    function save(dialog, ungroup) {
      try {
        if (!current()) throw Error("The component families changed. Reopen Component families.");
        const project = projectOf(ctx);
        const id = family.value;
        const members = [...draft.members].map(([defId, part]) => ({defId, part: part.trim()}));
        let changed = false;
        ctx.edit(() => {
          if (ungroup) F.ungroup(project, id);
          else if (id) F.update(project, id, name.value.trim(), members);
          else F.create(project, name.value.trim(), members);
          changed = true;
        }, ungroup ? "Ungroup component family" : "Save component family", [{fields: ["componentFamilies"]}]);
        if (!changed) return false;
        done?.(initialDef?.id || members[0]?.defId);
      } catch (e) { return fail(dialog, e); }
    }
    const ungroupAction = {label: "Ungroup family", role: "utility", run: dialog => save(dialog, true)};
    const saveAction = {label: "Save family", role: "primary", run: dialog => save(dialog, false)};
    const actions = () => [...family.value ? [ungroupAction] : [], {label: "Cancel", role: "dismiss"}, saveAction];
    // Save family waits for a name, a member and every member's chip model; the footer says which is missing.
    const validity = () => {
      const why = !name.value.trim() ? "Name the family to save it." : !draft.members.size ? "Add a member to save the family." :
        [...draft.members.values()].some(s => !s.trim()) ? "Enter the chip model of every member." : null;
      if (saveAction.button) saveAction.button.disabled = !!why;
      d?.update({status: why});
    };
    // The members: the component, its chip model in a field, and Remove on the row's end (shown on hover and focus).
    function memberRows() {
      entries.replaceChildren(...[...draft.members].map(([id, part]) => {
        const title = addPicker.optionLabel(id), input = K().field({value: part, label: "Chip model for " + title});
        input.autocomplete = "off";
        input.oninput = () => { draft.members.set(id, input.value); validity(); };
        const remove = K().iconButton("delete", "Remove " + title + " from this family", {size: "sm",
          run: () => { draft.members.delete(id); refresh(); addPicker.search.input.focus(); }});
        const tr = K().el("tr"), chip = K().el("td"), end = K().el("td"), actions = K().el("span", "ui-row-actions");
        actions.dataset.reveal = ""; actions.append(remove); chip.append(input); end.append(actions);
        tr.append(K().el("td", null, title), chip, end);
        return tr;
      }));
      members.hidden = !draft.members.size;
    }
    const add = K().button("Add", {size: "sm", run: () => {
      const def = addPicker.selected(); if (!def) return;
      draft.members.set(def.id, membership.get(def.id)?.part || def.name); refresh();
      entries.lastElementChild?.querySelector("input")?.focus();
    }});
    const addPicker = picker(defs, {project: owner, placeholder: "Filter components", label: "Component", prompt: "Choose a component", onSelect: def => { add.disabled = !def; }});
    // The component is the caption column, so the chip model fields stand on the dialog's value column.
    const table = K().el("table", "ui-table"), head = K().el("thead"), heads = K().el("tr");
    table.dataset.caption = "";
    for (const text of ["Component", "Chip model", ""]) { const th = K().el("th", null, text); th.scope = "col"; heads.append(th); }
    head.append(heads); table.append(head, entries);
    const members = K().section("Members", {}, table);
    function refresh() {
      memberRows();
      addPicker.refresh(d => !draft.members.has(d.id) && (!membership.has(d.id) || membership.get(d.id).id === family.value));
      validity();
    }
    family.onchange = () => {
      draft = drafts.get(family.value); name.value = draft.name;
      d?.update({actions: actions()}); refresh();
    };
    name.oninput = () => { draft.name = name.value; validity(); };
    name.value = draft.name;
    d = WaffleShell.dialog({title: "Component families", frame: "banded", labelWidth: 120, actions: actions(),
      initialFocus: () => family.value ? null : name,
      body: [K().propRow("Family", family), K().propRow("Family name", name), members,
        K().section("New member", {}, K().propRow("Find", addPicker.search), K().propRow("Component", K().fieldWith(addPicker.select, add)))]});
    refresh();
    return d;
  }

  function attach(ctx, def, {variant = false, done} = {}) {
    const owner = projectOf(ctx), current = WaffleLibraryPanelUI.holdProject(ctx), selectFootprint = !!def.symbol;
    const assets = owner.library.filter(d => d.id !== def.id && !d.mirrorOf && (selectFootprint ? d.footprint : d.symbol && !d.footprint));
    const noun = selectFootprint ? "footprint" : "symbol", action = variant ? "Add package" : "Attach " + noun;
    const preview = K().el("div"), name = K().field({label: "Component name"}), mpn = K().field({label: "Manufacturer part number", placeholder: "Optional"});
    let valid = false, problem = "", d = null;
    function save(dialog) {
      try {
        const asset = assetPicker.selected();
        if (!valid || !asset) return false;
        if (!current()) throw Error("Open the component in the current project.");
        const project = projectOf(ctx);
        let exact, replaced = null;
        ctx.edit(() => {
          if (variant) exact = F.addPackage(project, def.id, asset.id, {name: name.value.trim(), mpn: mpn.value.trim()});
          else {
            const symbolId = selectFootprint ? def.id : asset.id;
            replaced = project.library.find(d => d.id === symbolId);
            exact = F.bindFootprint(project, symbolId, selectFootprint ? asset.id : def.id);
          }
        }, action, () => [{fields: true}, {library: [replaced, exact].filter(Boolean)}]);   // the families, a hoisted 3D model (project.blobs) and the definition added, or replaced (old and new)
        if (!exact) return false;
        done?.(exact.id);
      } catch (e) { return fail(dialog, e); }
    }
    const commit = {label: action, role: "primary", disabled: true, run: save};
    // The primary waits for a pair that matches (and, for a package, its name); the footer says why, a pairing problem
    // in the danger tone.
    function validity() {
      const asset = assetPicker.selected(), unnamed = variant && !name.value.trim();
      const why = !asset ? "Choose a " + noun + (unnamed ? " and enter a component name." : ".") : problem || (unnamed ? "Enter a component name." : null);
      if (commit.button) commit.button.disabled = !valid || unnamed;
      d?.update({status: why && K().statusLine(why, {tone: problem ? "danger" : undefined})});
    }
    function inspect(asset) {
      preview.replaceChildren(); valid = false; problem = "";
      if (asset) {
        const symbol = selectFootprint ? def : asset, footprint = selectFootprint ? asset : def;
        const result = F.pairing(symbol, footprint);
        valid = result.ok;
        const numbers = vals => vals.slice(0, 10).map(n => n || "unnumbered").join(", ") + (vals.length > 10 ? "…" : "");
        if (!valid) problem = [
          result.missingPins.length ? "Missing pads for pins " + numbers(result.missingPins) + "." : "",
          result.extraPads.length ? "No matching pins for pads " + numbers(result.extraPads) + "." : ""
        ].filter(Boolean).join(" ") || "The symbol and footprint need numbered pins and pads.";
        globalThis.WaffleCatalogue?.preview(preview, {...symbol, footprint: footprint.footprint}, {title: false, params: false});
      }
      validity();
    }
    const assetPicker = picker(assets, {project: owner, placeholder: selectFootprint ? "Filter footprints" : "Filter symbols", label: selectFootprint ? "Footprints" : "Symbols",
      list: true, onSelect: inspect, onPick: () => commit.button?.click()});
    name.oninput = validity;
    assetPicker.refresh();
    d = WaffleShell.dialog({title: action + " to " + def.name, labelWidth: 120,
      body: [variant && K().el("p", null, "Uses the symbol and pin numbers from " + def.name + "."), assetPicker.search, assetPicker.list, assetPicker.none, preview,
        ...variant ? [K().propRow("Component name", name), K().propRow("Manufacturer part number", mpn)] : []],
      actions: [{label: "Cancel", role: "dismiss"}, commit]});
    validity();
    return d;
  }

  return Object.freeze({manage, attach});
})();
