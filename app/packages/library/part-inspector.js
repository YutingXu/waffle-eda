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
  const selectRow = (parent, label, aria, opts, value, onChange) => {
    const l = el("label", null, "ui-prop-row"), sel = el("select", null, "ui-field");
    sel.setAttribute("aria-label", aria);
    for (const [text, val] of opts) sel.add(new Option(text, val));
    sel.value = value;
    sel.onchange = () => onChange(sel.value, sel);
    l.append(el("span", label), sel);
    parent.append(l);
    return sel;
  };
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
    const host = globalThis.WaffleNavHost, ui = ctx.ui || host?.ui;
    if (!section || part?.kind !== "part" || !ui) return;
    const row = ui.row, edit = fn => ctx.edit(() => fn(part), undefined, [part]), pcb = !!ctx.pcb, group = ctx.group || (() => section);
    const canEdit = typeof ctx.edit === "function";
    // What each row shows of the part, for the next part a kept form serves (Properties in editor.js, showForm).
    const next = [];
    // Immediately applied settings are switches. On a board they sit under "Show on board"; the names stay.
    const shown = group("Show on board"), grouped = shown !== section && shown !== group();
    const PA = globalThis.WafflePCBAppearance, docOf = () => ctx.doc || host?.doc?.();
    const fieldShown = (p, field) => pcb && PA?.labelVisible ? PA.labelVisible(docOf(), p, field) : p[field === "ref" ? "showRef" : "showValue"] !== false;
    const setFieldShown = (p, field, on) => {
      if (pcb && PA?.setLabelVisible) PA.setLabelVisible(docOf(), p, field, on);
      else { const prop = field === "ref" ? "showRef" : "showValue"; if (on) delete p[prop]; else p[prop] = false; }
    };
    const showRef = WaffleNavCommon.appendSwitchRow(grouped ? shown : section, grouped ? "Designator" : "Show designator", fieldShown(part, "ref"),
      on => edit(p => setFieldShown(p, "ref", on)), "Show designator");
    const showValue = WaffleNavCommon.appendSwitchRow(grouped ? shown : section, grouped ? "Comment" : "Show comment", fieldShown(part, "value"),
      on => edit(p => setFieldShown(p, "value", on)), "Show comment");
    next.push(() => { showRef.checked = fieldShown(part, "ref"); showValue.checked = fieldShown(part, "value"); });
    // The library component: where it comes from, its lifecycle state and the way to change it.
    const S = globalThis.WaffleLibraryStore;
    const lifeStates = S?.LIFECYCLE_STATES || ["draft", "review", "released", "deprecated", "obsolete"];
    const lifeLabels = S?.LIFECYCLE_LABELS || {draft: "Draft", review: "In review", released: "Released", deprecated: "Deprecated", obsolete: "Obsolete"};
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
      // One row says it: the choice where the part can be edited, the badge where it can only be read.
      if (typeof ctx.edit === "function") {
        sel = selectRow(section, "Lifecycle", "Lifecycle state", lifeStates.map(st => [lifeLabels[st] || st, st]), life, to => {
          try {
            const check = S?.canTransition ? S.canTransition(primary, to, {project: proj}) : {ok: true, warnings: []};
            if (!check.ok) { sel.value = life; ctx.info?.(check.errors[0]); return; }
            ctx.edit(() => { if (S?.setLifecycle) S.setLifecycle(primary, to, {project: proj}); else primary.state = to; }, "Change lifecycle state", [{library: [primary]}]);
            ctx.info?.((primary.name || primary.id) + " marked " + (lifeLabels[to] || to));
          } catch (e) { sel.value = life; ctx.info?.(e.message); }
        });
        lastRow = sel.parentNode;
      } else {
        lastRow = el("div", null, "ui-prop-row");
        badge = el("span", "", "ui-badge");
        lastRow.append(el("span", "Lifecycle"), badge);
        section.append(lastRow);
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
      if (badge) {
        badge.textContent = lifeLabels[life] || life;
        if (lifeTones[life]) badge.dataset.tone = lifeTones[life]; else delete badge.dataset.tone;
      }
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
      const gates = A?.unitCount ? (A.unitCount(def) || 1) : (Number.isInteger(def.symbol.parts) && def.symbol.parts > 1 ? def.symbol.parts : 1);
      if (gates > 1) {
        const curUnit = (A?.unitOf ? A.unitOf(part) : (part.unit || part.part)) || 1;
        const usedUnits = new Set();
        for (const d of proj?.documents || []) {
          if (d.kind !== "schematic") continue;
          for (const i of d.items) {
            if (i !== part && i.kind === "part" && i.def === part.def && i.ref === part.ref) {
              usedUnits.add((A?.unitOf ? A.unitOf(i) : (i.unit || i.part)) || 1);
            }
          }
        }
        const gateName = u => u <= 26 ? String.fromCharCode(64 + u) : "#" + u;
        const gateOpts = Array.from({length: gates}, (_, i) => {
          const u = i + 1;
          return ["Gate " + gateName(u) + (u !== curUnit && usedUnits.has(u) ? " (placed)" : ""), String(u)];
        });
        const sel = selectRow(section, "Gate", "Part gate", gateOpts, String(Math.min(curUnit, gates)), v => {
          const next = Math.max(1, Math.min(gates, parseInt(v, 10) || 1));
          if (next !== curUnit && canEdit) edit(p => { p.unit = next; delete p.part; });
        });
        sel.dataset.partGate = "1";
      }
      const modes = A?.displayModesOf ? A.displayModesOf(def.symbol) : globalThis.WaffleLibraryInspector?.displayModesOf ? WaffleLibraryInspector.displayModesOf(def.symbol) : (Array.isArray(def.symbol.displayModes) && def.symbol.displayModes.length ? def.symbol.displayModes : def.symbol.alternate ? ["Normal", "De Morgan"] : ["Normal"]);
      if (modes.length > 1) {
        const curMode = A?.partDisplayMode ? A.partDisplayMode(part) : (Number.isInteger(part.displayMode) && part.displayMode >= 0 ? part.displayMode : (part.alt ? 1 : 0));
        selectRow(section, "Display mode", "Display mode", modes.map((m, i) => [m, String(i)]), String(Math.min(curMode, modes.length - 1)), v => {
          if (!canEdit) return;
          const m = Math.max(0, parseInt(v, 10) || 0);
          edit(p => {
            if (m === 0) { delete p.displayMode; delete p.alt; }
            else if (m === 1) { p.displayMode = 1; p.alt = true; }
            else { p.displayMode = m; delete p.alt; }
          });
        });
      }
      if (A?.implicitPowerNet) {
        const activePins = A.pins ? A.pins(part, def, "schematic") : (def.symbol.pins || []);
        const implicit = activePins.map(pin => [pin.number, A.implicitPowerNet(pin)]).filter(([, net]) => net);
        if (implicit.length) {
          const summary = implicit.map(([num, net]) => num + "→" + net).join(", ");
          row(section, "Hidden power", summary).title = "Hidden power pins connect implicitly to these power nets when not explicitly wired.";
        }
      }
      // Compiled channel designator override when viewing a compiled channel tab.
      const docId = host?.currentId?.();
      const activeInstId = globalThis.WaffleChannelTabs?.activeInstance?.(host, docId) || globalThis.WaffleNavCommon?.paletteInstance?.(host, docId);
      const M = globalThis.WaffleMultichannel, H = globalThis.WaffleHierarchy;
      if (proj && docId && activeInstId && M && H) {
        const inst = H.instancesCached(proj).instances.find(i => i.id === activeInstId && i.doc.id === docId && i.suffix);
        if (inst) {
          const curOverride = M.overrideOf ? M.overrideOf(proj, inst, part) : "";
          const formulaRef = M.formulaDesignator ? M.formulaDesignator(proj, part, inst) : (inst.designator ? inst.designator(part) : part.ref + inst.suffix);
          const l = el("label", null, "ui-prop-row"), inp = el("input", null, "ui-field");
          inp.type = "text"; inp.autocomplete = "off"; inp.spellcheck = false;
          inp.value = curOverride || "";
          inp.placeholder = formulaRef;
          inp.setAttribute("aria-label", "Channel designator override");
          inp.title = "Board-level designator override for channel " + (inst.suffix.slice(1) || inst.label) + ". Leave blank to use " + formulaRef + ".";
          inp.onchange = () => {
            if (!canEdit) return;
            const v = inp.value.trim();
            ctx.edit(() => { M.setOverride(proj, inst, part, v || null); }, "Override channel designator", [{fields: ["multichannel"]}]);
          };
          l.append(el("span", "Channel ref"), inp);
          section.append(l);
        }
      }
    }
    if (!pcb && def) {
      const S = globalThis.WaffleLibraryStore;
      function captureEditor(revision = true) {
        const current = host?.project && globalThis.WaffleProjectSession.capture(host, {document: true, revision});
        return () => !current || current() && host.project() === proj;
      }
      const sp = S?.readSpiceModel ? S.readSpiceModel(def) : def.spiceModel;
      const ib = S?.readIbisModel ? S.readIbisModel(def) : def.ibisModel;
      if (sp) {
        const spName = typeof sp === "string" ? sp : (sp.name || sp.subckt || sp.file || "SPICE");
        const spKind = typeof sp === "object" && sp.kind ? " (" + sp.kind + ")" : "";
        row(section, "SPICE model", spName + spKind).title = "Library SPICE model binding";
      }
      if (canEdit) {
        const spAct = el("div", null, "ui-prop-row");
        const spBtn = WaffleUI.nativeButton(sp ? "Map / replace SPICE…" : "Import SPICE model…", null, null, null, {size: "sm", run: async () => {
          const cmd = globalThis.WaffleProjectSession.command(host, {edit: ctx.edit});
          if (!globalThis.WaffleSpiceImportUI && globalThis.WaffleLazy) await WaffleLazy.need("WaffleSpiceImportUI");
          if (!cmd.isCurrent() || !spBtn.isConnected) return;
          globalThis.WaffleSpiceImportUI?.open({get project() { return cmd.project; }, def, part, info: ctx.info, edit: cmd.edit});
        }});
        spAct.append(el("span", sp ? "" : "SPICE model"), spBtn);
        section.append(spAct);
      }
      if (ib) {
        const ibName = typeof ib === "string" ? ib : (ib.component || ib.model || ib.file || "IBIS");
        row(section, "IBIS model", ibName).title = "Library IBIS model binding";
      }
      // Persistent ranked part choices summary & quick editor on schematic parts.
      const ownChoices = part.partChoices?.length ? part.partChoices : (def.partChoices?.length ? def.partChoices : []);
      const choiceCount = globalThis.WafflePartChoices?.resolve ? WafflePartChoices.resolve(part, def).length : ownChoices.length || (() => {
        const norm = v => String(v ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        const mpn = norm(globalThis.Waffle?.partParameters?.fieldOf?.(Waffle.partParameters.parameters(part, def))?.mpn);
        return new Set([mpn, ...(def.related || []).filter(r => r?.kind === "alternate").map(r => norm(r.mpn))].filter(Boolean)).size;
      })();
      if (ownChoices.length) {
        const top = ownChoices.find(c => c.status !== "do-not-use") || ownChoices[0];
        row(section, "Part choices", "#" + (top.rank || 1) + " " + top.mpn + (ownChoices.length > 1 ? " (+" + (ownChoices.length - 1) + ")" : "")).title = ownChoices.map((c, idx) => "#" + (c.rank || idx + 1) + " " + c.mpn + (c.manufacturer ? " · " + c.manufacturer : "")).join("\n");
      }
      if (canEdit) {
        const pcSlot = el("div", null, "part-choices-inspector");
        ui.disclosure(pcSlot, "Part choices", async body => {
          const current = captureEditor();
          if (!globalThis.WafflePartChoices && globalThis.WaffleLazy) await WaffleLazy.need("WaffleBOM");
          const PC = globalThis.WafflePartChoices;
          if (!PC || !current()) return;
          const choices = PC.resolve(part, def), drawn = JSON.stringify(choices), same = captureEditor(false);
          const sum = pcSlot.querySelector("summary");
          if (sum) sum.textContent = "Part choices (" + choices.length + ")";
          const hasPartOverride = !!(part.partChoices?.length);
          PC.renderEditor(body, {
            choices, relatedAlternates: def.related || [], compact: true,
            onSave: (next, what) => {
              try {
                // (Another edit is none of these fields' business unless it changed the choices they add to.)
                if (!same() || JSON.stringify(PC.resolve(part, def)) !== drawn) throw Error("The component changed. Reopen Part choices.");
                const target = hasPartOverride ? part : primary;
                if (ctx.edit(() => PC.set(target, next, {syncPrimary: true}), "Update part choices: " + what, hasPartOverride ? [part] : [{library: true}]) === false) return false;
                ctx.info?.("Updated part choices (" + what + ")");
                return true;
              } catch (err) { ctx.info?.(err?.message || String(err)); return false; }
            }
          });
        });
        const sum = pcSlot.querySelector("summary");
        if (sum) sum.textContent = "Part choices (" + choiceCount + ")";
        section.append(pcSlot);
      }
    }
    const fps = globalThis.Waffle?.footprintsOf ? Waffle.footprintsOf(def) : (def?.footprint ? [def.footprint] : []);
    const activeFp = globalThis.Waffle?.resolveFootprint ? Waffle.resolveFootprint(def, part) : def?.footprint;
    // (The editor offers the choice itself on a board; this module offers it where the editor does not.)
    const ownFootprints = fps.length > 1 && !section.querySelector('select[data-part-footprint]');
    if (ownFootprints) {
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
        selectRow(section, "Footprint", "Footprint", fps.map(f => [f.name, f.name]), currentName, onChange).dataset.partFootprint = "1";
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
      const params = /** @type {HTMLElement & {_retitle?: (title: string) => void}} */ (slot.firstElementChild);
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
    // missing from the library, a footprint choice this module offers itself) keep forms of their own.
    if (generic(part, def)) return;
    if (pcb && typeof ctx.definition === "function" && !ownFootprints) ui.rebinds?.({free: "*",
      can: to => { const d = ctx.definition(to); return !!d === !!def && !generic(to, d); },
      to(to) { part = to; def = ctx.definition(to); for (const show of next) show(); }});
  }
  return {extend, bodyHeight, paramGrid};
})();
