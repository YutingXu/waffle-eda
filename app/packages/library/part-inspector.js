"use strict";

// Part inspector additions (PARITY §3.2 #10). editor.js inspect() builds the part's
// section (footprint, designator, value, position; pcb-edit adds side and lock; the
// schematic Parameters panel comes from sch-objects). This module fills the gaps that an
// Altium user expects in the same section: designator and comment visibility, the
// library link, pad count, 3D body height and, on boards, the component's parameters.
// Rows and the Parameters disclosure come from the Properties panel's helpers (WaffleNavHost.ui),
// so labels and values share one column and the disclosure remembers whether it was open.
globalThis.WafflePartInspector = (() => {
  const LENGTH = /^(?:\d+\.?\d*|\.\d+)\s*(?:mm|mils?|thou|th|in|inch(?:es)?|"|µm|μm|um|cm)?$/i;
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  // 3D body height, as step-export reads it: part.height, then the definition's.
  function bodyHeight(part, def) {
    const fp = globalThis.Waffle?.resolveFootprint ? Waffle.resolveFootprint(def, part) : def?.footprint;
    for (const v of [part.height, part.model3d?.height, def?.height, fp?.height]) {
      const n = typeof v === "number" ? v : parseFloat(v);
      if (Number.isFinite(n) && n > 0) return {mm: n, own: v === part.height};
    }
    return null;
  }
  // A length row with its unit inside the field; name is the field's accessible name.
  function lengthField(parent, label, name, mm, ctx, update, placeholder, target, library) {
    const U = globalThis.Waffle?.units, unit = ctx.unit || "mm";
    const l = el("label", null, "ui-prop-row"), f = el("input", null, "ui-field");
    f.type = "text"; f.inputMode = "decimal"; f.autocomplete = "off"; f.spellcheck = false; f.dataset.unit = unit;
    // The value shown, where an entry is stored and the library's value in the tooltip: set now, and again
    // when the field is given another part's (f._to).
    const show = () => {
      globalThis.WaffleLazy?.numericField?.(f,{unit,storageUnit:"mm",nanometres:true,min:1e-6,max:1000,optional:true,target});
      f.value = mm == null ? "" : String(U ? U.value(mm, unit) : mm);
      const tip = (library ? "Library value " + library + " " + unit + ". " : "") + "Value in " + unit + ". Suffixes such as mil, mm or in are accepted. Leave empty to use the library value.";
      if (tip !== said) f.title = said = tip;
    };
    let said = null;
    show();
    f._to = (value, at, lib) => { mm = value; target = at; library = lib; show(); };
    if (placeholder) f.placeholder = placeholder;
    f.setAttribute("aria-label", name);
    f.onchange = () => {
      const text = f.value.trim();
      if (!text) { update(null); return; }
      const v = U ? U.parse(text, unit) : Number(text);
      if (!LENGTH.test(text) || !Number.isFinite(v) || v <= 0 || v > 1000) {
        f.value = mm == null ? "" : String(U ? U.value(mm, unit) : mm);
        ctx.info?.("Enter a height such as 1.2mm or 50mil, or leave it empty to use the library value.");
        return;
      }
      update(v);
    };
    l.append(el("span", label), WaffleNavCommon.measure(f, unit)); parent.append(l); return f;
  }
  const paramNames = (part, def) => [...new Set([...Object.keys(def?.parameters || {}), ...Object.keys(part.parameters || {})])].filter(k => !/^(DESIGNATOR|COMMENT)$/i.test(k));
  // The schematic's Parameters grid (sch-object-inspector.js), read-only: Show, Name, Value.
  function paramGrid(body, part, def, ctx) {
    const names = paramNames(part, def), own = part.parameters || {}, lib = def?.parameters || {};
    if (names.length) {
      const table = el("div", null, "sch-param-grid sch-param-readonly");
      table.append(el("span", "Show", "sch-param-head"), el("span", "Name", "sch-param-head"), el("span", "Value", "sch-param-head"), el("span", ""));
      for (const k of names) {
        const show = el("input"), value = el("input");
        show.className = "ui-checkbox"; show.type = "checkbox"; show.checked = part.paramShow?.[k] === true; show.disabled = true; show.setAttribute("aria-label", "Show " + k + " on the sheet");
        value.value = String(Object.hasOwn(own, k) ? own[k] : lib[k] ?? ""); value.readOnly = true; value.setAttribute("aria-label", k + " value");
        if (!Object.hasOwn(own, k)) value.classList.add("sch-param-inherited");
        table.append(show, el("span", k, "sch-param-name"), value, el("span", ""));
      }
      body.append(table);
    } else body.append(el("p", "No parameters yet. Add MPN, manufacturer and other BOM fields from the component on the schematic.", "empty-state"));
    const go = el("button", "Edit on Sheet ↗"); go.type = "button";
    globalThis.WaffleUI?.button(go, "secondary");
    go.title = "Cross-probe to this component on the schematic, where its parameters are edited";
    go.onclick = () => (ctx.act || globalThis.WaffleNavHost?.act)?.("cross-probe");
    body.append(go);
    return body;
  }
  // section: where the part's own rows go (the editor reserves their place, however late this module loads).
  // ctx.group(key) gives a named group on a board (Show on board, 3D body, Parameters); otherwise the part's section.
  function extend(section, part, def, ctx) {
    const ui = ctx.ui || globalThis.WaffleNavHost?.ui;
    if (!section || part?.kind !== "part" || !ui) return;
    const row = ui.row, edit = fn => ctx.edit(() => fn(part), undefined, [part]), pcb = !!ctx.pcb, group = ctx.group || (() => section);
    // What each row shows of the part, for the next part a kept form serves (Properties in editor.js, showForm).
    const next = [];
    // Immediately applied settings are switches. On a board they sit under "Show on board"; the names stay.
    const shown = group("Show on board"), grouped = shown !== section && shown !== group();
    const showRef = WaffleNavCommon.appendSwitchRow(grouped ? shown : section, grouped ? "Designator" : "Show designator", part.showRef !== false,
      on => edit(p => { if (on) delete p.showRef; else p.showRef = false; }), "Show designator");
    const showValue = WaffleNavCommon.appendSwitchRow(grouped ? shown : section, grouped ? "Comment" : "Show comment", part.showValue !== false,
      on => edit(p => { if (on) delete p.showValue; else p.showValue = false; }), "Show comment");
    next.push(() => { showRef.checked = part.showRef !== false; showValue.checked = part.showValue !== false; });
    // The library component: where it comes from, its lifecycle state and the way to change it.
    const S = globalThis.WaffleLibraryStore;
    const lifeStates = S?.LIFECYCLE_STATES || ["draft", "review", "released", "deprecated", "obsolete"];
    const lifeLabels = S?.LIFECYCLE_LABELS || {draft: "Draft", review: "In Review", released: "Released", deprecated: "Deprecated", obsolete: "Obsolete"};
    const lifeTones = S?.LIFECYCLE_TONES || {draft: "", review: "info", released: "success", deprecated: "warning", obsolete: "danger"};
    const libraryText = () => {
      const lib = def ? (def.library || def.source || def.libraryName || (def.builtin || def.id?.startsWith?.("std-") ? "Waffle standard parts" : "Project library")) : "Missing from the library";
      return typeof lib === "string" ? lib : "Project library";
    };
    // The row is made with its text: the value it shows is changed only when another part's differs.
    let libText = libraryText();
    const libRow = row(section, "Library", libText);
    let primary = null, proj = null, life = "", shownLife = null, libTip = null, badge = null, sel = null, lastRow = libRow, notice = null, built = false;
    if (def) {
      const badgeRow = el("div", null, "ui-prop-row");
      badge = el("span", "", "ui-badge");
      badgeRow.append(el("span", "Status"), badge);
      section.append(badgeRow); lastRow = badgeRow;
      if (typeof ctx.edit === "function") {
        const lRow = el("label", null, "ui-prop-row");
        sel = el("select", null, "ui-field");
        sel.setAttribute("aria-label", "Lifecycle state");
        for (const st of lifeStates) sel.add(new Option(lifeLabels[st] || st, st));
        sel.onchange = () => {
          const to = sel.value;
          try {
            const check = S?.canTransition ? S.canTransition(primary, to, {project: proj}) : {ok: true, warnings: []};
            if (!check.ok) { sel.value = life; ctx.info?.(check.errors[0]); return; }
            ctx.edit(() => { if (S?.setLifecycle) S.setLifecycle(primary, to, {project: proj}); else primary.state = to; }, "Change lifecycle state", [{library: [primary]}]);
            ctx.info?.((primary.name || primary.id) + " marked " + (lifeLabels[to] || to));
          } catch (e) { sel.value = life; ctx.info?.(e.message); }
        };
        lRow.append(el("span", "Lifecycle"), sel);
        section.append(lRow); lastRow = lRow;
      }
    }
    const library = () => {
      const text = libraryText();
      const tip = def ? text + " · library component " + def.name : "This part's library component is missing.";
      if (text !== libText) libRow.lastChild.textContent = libText = text;
      if (tip !== libTip) libRow.title = libTip = tip;
      if (!def) return;
      const defsMap = typeof ctx.defs === "function" ? ctx.defs() : null;
      proj = typeof ctx.project === "function" ? ctx.project() : globalThis.WaffleNavHost?.project?.();
      primary = def.mirrorOf
        ? (defsMap?.get?.(def.mirrorOf) || proj?.library?.find?.(d => d.id === def.mirrorOf) || def)
        : def;
      life = S?.lifecycleOf ? S.lifecycleOf(primary) : (typeof primary.state === "string" && lifeStates.includes(primary.state.trim().toLowerCase()) ? primary.state.trim().toLowerCase() : "draft");
      if (sel && sel.value !== life) sel.value = life;
      if (life === shownLife) return;
      shownLife = life;
      badge.textContent = lifeLabels[life] || life;
      if (lifeTones[life]) badge.dataset.tone = lifeTones[life]; else delete badge.dataset.tone;
      badge.title = "Lifecycle: " + (lifeLabels[life] || life);
      if (life === "obsolete" || life === "deprecated") {
        notice ||= el("div", null, "ui-notice");
        notice.dataset.tone = life === "obsolete" ? "danger" : "warning";
        notice.textContent = life === "obsolete"
          ? "Obsolete component: already placed on this design, but new placements are blocked. Replace it or change its lifecycle state."
          : "Deprecated component: prefer a newer replacement for new designs.";
        // Built now, the notice ends the section; shown for a later part, it follows the library rows.
        if (!built) section.append(notice);
        else if (!notice.isConnected) lastRow.after(notice);
      } else if (notice) { notice.remove(); notice = null; }
    };
    library(); built = true; next.push(library);
    if (!pcb && def?.symbol) {
      const A = globalThis.Waffle;
      const modes = A?.displayModesOf ? A.displayModesOf(def.symbol) : (Array.isArray(def.symbol.displayModes) && def.symbol.displayModes.length ? def.symbol.displayModes : def.symbol.alternate ? ["Normal", "De Morgan"] : ["Normal"]);
      if (modes.length > 1) {
        const curMode = A?.partDisplayMode ? A.partDisplayMode(part) : (Number.isInteger(part.displayMode) && part.displayMode >= 0 ? part.displayMode : (part.alt ? 1 : 0));
        const l = el("label", null, "ui-prop-row"), sel = el("select", null, "ui-field");
        sel.setAttribute("aria-label", "Display mode");
        modes.forEach((m, i) => sel.add(new Option(m, String(i))));
        sel.value = String(Math.min(curMode, modes.length - 1));
        sel.onchange = () => {
          const m = Math.max(0, parseInt(sel.value, 10) || 0);
          edit(p => {
            if (m === 0) { delete p.displayMode; delete p.alt; }
            else if (m === 1) { p.displayMode = 1; p.alt = true; }
            else { p.displayMode = m; delete p.alt; }
          });
        };
        l.append(el("span", "Display mode"), sel);
        section.append(l);
      }
    }
    if (!pcb && def) {
      const S = globalThis.WaffleLibraryStore;
      const sp = S?.readSpiceModel ? S.readSpiceModel(def) : def.spiceModel;
      const ib = S?.readIbisModel ? S.readIbisModel(def) : def.ibisModel;
      if (sp) {
        const spName = typeof sp === "string" ? sp : (sp.name || sp.subckt || sp.file || "SPICE");
        const spKind = typeof sp === "object" && sp.kind ? " (" + sp.kind + ")" : "";
        row(section, "SPICE model", spName + spKind).title = "Library SPICE model binding";
      }
      if (ib) {
        const ibName = typeof ib === "string" ? ib : (ib.component || ib.model || ib.file || "IBIS");
        row(section, "IBIS model", ibName).title = "Library IBIS model binding";
      }
    }
    const fps = globalThis.Waffle?.footprintsOf ? Waffle.footprintsOf(def) : (def?.footprint ? [def.footprint] : []);
    const activeFp = globalThis.Waffle?.resolveFootprint ? Waffle.resolveFootprint(def, part) : def?.footprint;
    if (fps.length > 1 && !section.querySelector('select[data-part-footprint]')) {
      const currentName = activeFp?.name || fps[0].name || "";
      const onChange = nextName => edit(p => {
        const isDef = def?.footprint && String(def.footprint.name || "").trim().toUpperCase() === String(nextName).trim().toUpperCase();
        if (isDef) delete p.footprintName;
        else p.footprintName = nextName;
        if (pcb && p.pinNets) {
          const nextFp = globalThis.Waffle?.resolveFootprint ? Waffle.resolveFootprint(def, p) : null;
          if (nextFp) {
            const keep = new Set((nextFp.pads || []).map(pad => String(pad.number)));
            p.pinNets = Object.fromEntries(Object.entries(p.pinNets).filter(([k]) => keep.has(k)));
          }
        }
      });
      const K = globalThis.WaffleUIKit;
      if (K?.select && K?.propRow) {
        const sel = K.select(fps.map(f => [f.name, f.name]), {value: currentName, label: "Footprint", onChange});
        sel.dataset.partFootprint = "1";
        section.append(K.propRow("Footprint", sel));
      } else {
        const wrap = el("label", null, "ui-prop-row"), sel = el("select", null, "ui-field");
        sel.setAttribute("aria-label", "Footprint");
        sel.dataset.partFootprint = "1";
        for (const f of fps) sel.add(new Option(f.name, f.name));
        sel.value = currentName;
        sel.onchange = () => onChange(sel.value);
        wrap.append(el("span", "Footprint"), sel);
        section.append(wrap);
      }
    }
    if (pcb) {
      const padRow = row(section, "Pads", String(activeFp?.pads?.length || 0));
      const U = globalThis.Waffle?.units, unit = ctx.unit || "mm";
      const target = () => ({scope:"item",documentId:globalThis.WaffleNavHost?.currentId?.(),itemId:part.id,path:["height"]});
      // The placeholder "Library" marks a height that follows the library; its value is in the tooltip.
      const body = () => { const h = bodyHeight(part, def); return [h?.own ? h.mm : null, target(), h && !h.own ? String(U ? U.value(h.mm, unit) : h.mm) : ""]; };
      const [own, at, lib] = body();
      const height = lengthField(group("3D body"), "Height", "3D height (" + unit + ")", own, ctx,
        v => edit(p => { if (v == null) delete p.height; else p.height = v; }), "Library", at, lib);
      // Parameters are edited on the schematic (its Parameters grid); the board shows the same
      // grid read-only, so BOM fields are visible while placing, and Edit on Sheet cross-probes.
      const slot = document.createDocumentFragment(), titled = () => "Parameters (" + paramNames(part, def).length + ")";
      ui.disclosure(slot, titled(), body => paramGrid(body, part, def, ctx));
      const params = slot.firstElementChild;
      params.classList.add("part-params");
      if (group("Parameters", params) !== params) section.append(params);
      next.push(() => {
        const pads = String((globalThis.Waffle?.resolveFootprint ? Waffle.resolveFootprint(def, part) : def?.footprint)?.pads?.length || 0);
        WaffleNavCommon.setPropertyRow(padRow, pads);
        height._to(...body());
        params._retitle?.(titled());
      });
    }
    // Generic parts and placeholders: their rows take a reserved place at the end of the part's section.
    const generic = (p, d) => !!(d?.generic || p.resolvedFrom);
    if (generic(part, def)) globalThis.WaffleLazy?.appendOnLoad("WaffleGenericPartsUI", section, (U, target) => U.inspect(target, part, def, ctx));
    // A form built for one part of a board serves the next (Properties in editor.js, showForm): the rows above
    // are given the next part and its library component. Parts with rows of their own (a generic part, a part
    // missing from the library) keep forms of their own.
    else if (pcb && typeof ctx.definition === "function") ui.rebinds?.({free: "*",
      can: to => { const d = ctx.definition(to); return !!d === !!def && !generic(to, d); },
      to(to) { part = to; def = ctx.definition(to); for (const show of next) show(); }});
  }
  return {extend, bodyHeight, paramGrid};
})();
