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
  const openPartChoices = new Set();

  function resolvedChoicesCount(part, def) {
    const PC = globalThis.WafflePartChoices;
    if (PC?.resolve) return PC.resolve(part, def).length;
    if (Array.isArray(part?.partChoices) && part.partChoices.length) return part.partChoices.length;
    if (Array.isArray(def?.partChoices) && def.partChoices.length) return def.partChoices.length;
    const seen = new Set();
    const norm = v => String(v ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    const pp = globalThis.Waffle?.partParameters;
    const mpn = pp?.fieldOf ? pp.fieldOf(pp.parameters(part, def)).mpn : (part?.parameters?.MPN || def?.parameters?.MPN || "");
    if (norm(mpn)) seen.add(norm(mpn));
    for (const rel of def?.related || []) {
      if (rel?.kind === "alternate" && norm(rel.mpn)) seen.add(norm(rel.mpn));
    }
    return seen.size;
  }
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
    globalThis.WaffleLazy?.numericField?.(f,{unit,storageUnit:"mm",nanometres:true,min:1e-6,max:1000,optional:true,target});
    f.value = mm == null ? "" : String(U ? U.value(mm, unit) : mm);
    if (placeholder) f.placeholder = placeholder;
    f.title = (library ? "Library value " + library + " " + unit + ". " : "") + "Value in " + unit + ". Suffixes such as mil, mm or in are accepted. Leave empty to use the library value.";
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
    const row = ui.row, edit = fn => ctx.edit(() => fn(part)), pcb = !!ctx.pcb, group = ctx.group || (() => section);
    // Immediately applied settings are switches. On a board they sit under "Show on board"; the names stay.
    const shown = group("Show on board"), grouped = shown !== section && shown !== group();
    WaffleNavCommon.appendSwitchRow(grouped ? shown : section, grouped ? "Designator" : "Show designator", part.showRef !== false,
      on => edit(p => { if (on) delete p.showRef; else p.showRef = false; }), "Show designator");
    WaffleNavCommon.appendSwitchRow(grouped ? shown : section, grouped ? "Comment" : "Show comment", part.showValue !== false,
      on => edit(p => { if (on) delete p.showValue; else p.showValue = false; }), "Show comment");
    const lib = def ? (def.library || def.source || def.libraryName || (def.builtin || def.id?.startsWith?.("std-") ? "Waffle standard parts" : "Project library")) : "Missing from the library";
    const text = typeof lib === "string" ? lib : "Project library";
    row(section, "Library", text).title = def ? text + " · library component " + def.name : "This part's library component is missing.";
    if (def) {
      const S = globalThis.WaffleLibraryStore;
      const defsMap = typeof ctx.defs === "function" ? ctx.defs() : null;
      const proj = typeof ctx.project === "function" ? ctx.project() : globalThis.WaffleNavHost?.project?.();
      const primary = def.mirrorOf
        ? (defsMap?.get?.(def.mirrorOf) || proj?.library?.find?.(d => d.id === def.mirrorOf) || def)
        : def;
      const lifeStates = S?.LIFECYCLE_STATES || ["draft", "review", "released", "deprecated", "obsolete"];
      const lifeLabels = S?.LIFECYCLE_LABELS || {draft: "Draft", review: "In Review", released: "Released", deprecated: "Deprecated", obsolete: "Obsolete"};
      const lifeTones = S?.LIFECYCLE_TONES || {draft: "", review: "info", released: "success", deprecated: "warning", obsolete: "danger"};
      const life = S?.lifecycleOf ? S.lifecycleOf(primary) : (typeof primary.state === "string" && lifeStates.includes(primary.state.trim().toLowerCase()) ? primary.state.trim().toLowerCase() : "draft");
      const badgeRow = el("div", null, "ui-prop-row");
      const badge = el("span", lifeLabels[life] || life, "ui-badge");
      if (lifeTones[life]) badge.dataset.tone = lifeTones[life];
      badge.title = "Lifecycle: " + (lifeLabels[life] || life);
      badgeRow.append(el("span", "Status"), badge);
      section.append(badgeRow);
      if (typeof ctx.edit === "function") {
        const lRow = el("label", null, "ui-prop-row");
        const sel = el("select", null, "ui-field");
        sel.setAttribute("aria-label", "Lifecycle state");
        for (const st of lifeStates) sel.add(new Option(lifeLabels[st] || st, st));
        sel.value = life;
        sel.onchange = () => {
          const next = sel.value;
          try {
            const check = S?.canTransition ? S.canTransition(primary, next, {project: proj}) : {ok: true, warnings: []};
            if (!check.ok) { sel.value = life; ctx.info?.(check.errors[0]); return; }
            ctx.edit(() => { if (S?.setLifecycle) S.setLifecycle(primary, next, {project: proj}); else primary.state = next; }, "Change lifecycle state", [{library: true}]);
            ctx.info?.((primary.name || primary.id) + " marked " + (lifeLabels[next] || next));
          } catch (e) { sel.value = life; ctx.info?.(e.message); }
        };
        lRow.append(el("span", "Lifecycle"), sel);
        section.append(lRow);
      }
      if (life === "obsolete" || life === "deprecated") {
        const notice = el("div", null, "ui-notice");
        notice.dataset.tone = life === "obsolete" ? "danger" : "warning";
        notice.textContent = life === "obsolete"
          ? "Obsolete component: already placed on this design, but new placements are blocked. Replace it or change its lifecycle state."
          : "Deprecated component: prefer a newer replacement for new designs.";
        section.append(notice);
      }
    }
    if (!pcb && def?.symbol) {
      const A = globalThis.Waffle;
      const gates = A?.unitCount ? (A.unitCount(def) || 1) : (Number.isInteger(def.symbol.parts) && def.symbol.parts > 1 ? def.symbol.parts : 1);
      if (gates > 1) {
        const curUnit = (A?.unitOf ? A.unitOf(part) : (part.unit || part.part)) || 1;
        const proj = typeof ctx.project === "function" ? ctx.project() : globalThis.WaffleNavHost?.project?.();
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
        const l = el("label", null, "ui-prop-row"), sel = el("select", null, "ui-field");
        sel.setAttribute("aria-label", "Part gate");
        sel.dataset.partGate = "1";
        for (let u = 1; u <= gates; u++) {
          const suffix = u !== curUnit && usedUnits.has(u) ? " (placed)" : "";
          sel.add(new Option("Gate " + gateName(u) + suffix, String(u)));
        }
        sel.value = String(Math.min(curUnit, gates));
        sel.onchange = () => {
          const next = Math.max(1, Math.min(gates, parseInt(sel.value, 10) || 1));
          if (next === curUnit) return;
          edit(p => { p.unit = next; delete p.part; });
        };
        l.append(el("span", "Gate"), sel);
        section.append(l);
      }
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
      if (A?.implicitPowerNet) {
        const activePins = A.pins ? A.pins(part, def, "schematic") : (def.symbol.pins || []);
        const implicit = activePins.map(pin => [pin.number, A.implicitPowerNet(pin)]).filter(([, net]) => net);
        if (implicit.length) {
          const summary = implicit.map(([num, net]) => num + "→" + net).join(", ");
          row(section, "Hidden power", summary).title = "Hidden power pins connect implicitly to these power nets when not explicitly wired.";
        }
      }
      // Compiled channel designator override when viewing a compiled channel tab.
      const host = globalThis.WaffleNavHost, proj = typeof ctx.project === "function" ? ctx.project() : host?.project?.();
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
      const sp = S?.readSpiceModel ? S.readSpiceModel(def) : def.spiceModel;
      const ib = S?.readIbisModel ? S.readIbisModel(def) : def.ibisModel;
      if (sp) {
        const spName = typeof sp === "string" ? sp : (sp.name || sp.subckt || sp.file || "SPICE");
        const spKind = typeof sp === "object" && sp.kind ? " (" + sp.kind + ")" : "";
        row(section, "SPICE model", spName + spKind).title = "Library SPICE model binding";
      }
      if (typeof ctx.edit === "function") {
        const spAct = el("div", null, "ui-prop-row");
        const spBtn = el("button", sp ? "Map / replace SPICE…" : "Import SPICE model…", "ui-button");
        spBtn.type = "button";
        spBtn.dataset.variant = "quiet";
        spBtn.dataset.size = "sm";
        spBtn.onclick = async () => {
          const L = globalThis.WaffleLazy;
          if (!globalThis.WaffleSpiceImportUI && L) await L.need("WaffleSpiceImportUI");
          const proj = typeof ctx.project === "function" ? ctx.project() : globalThis.WaffleNavHost?.project?.();
          globalThis.WaffleSpiceImportUI?.open({project: proj, def, part, edit: ctx.edit, info: ctx.info});
        };
        spAct.append(el("span", sp ? "" : "SPICE model"), spBtn);
        section.append(spAct);
      }
      if (ib) {
        const ibName = typeof ib === "string" ? ib : (ib.component || ib.model || ib.file || "IBIS");
        row(section, "IBIS model", ibName).title = "Library IBIS model binding";
      }
      // Persistent ranked part choices summary & quick editor on schematic parts.
      const ownChoices = Array.isArray(part.partChoices) && part.partChoices.length ? part.partChoices : (Array.isArray(def.partChoices) && def.partChoices.length ? def.partChoices : []);
      const choiceCount = resolvedChoicesCount(part, def);
      if (ownChoices.length) {
        const top = ownChoices.find(c => c.status !== "do-not-use") || ownChoices[0];
        row(section, "Part choices", "#" + (top.rank || 1) + " " + top.mpn + (ownChoices.length > 1 ? " (+" + (ownChoices.length - 1) + ")" : "")).title = ownChoices.map((c, idx) => "#" + (c.rank || idx + 1) + " " + c.mpn + (c.manufacturer ? " · " + c.manufacturer : "")).join("\n");
      }
      if (typeof ctx.edit === "function") {
        const pcSlot = el("div", null, "part-choices-inspector");
        let mountEditor = null;
        ui.disclosure(pcSlot, "Part choices", body => {
          const mount = async () => {
            const L = globalThis.WaffleLazy;
            if (!globalThis.WafflePartChoices && L) await L.need("WaffleBOM");
            const PC = globalThis.WafflePartChoices;
            if (!PC) return;
            const choices = PC.resolve(part, def);
            const sum = pcSlot.querySelector("summary");
            if (sum) sum.textContent = "Part choices (" + choices.length + ")";
            const hasPartOverride = Array.isArray(part.partChoices) && part.partChoices.length > 0;
            PC.renderEditor(body, {
              choices,
              relatedAlternates: def.related || [],
              compact: true,
              onSave: (next, what) => {
                try {
                  openPartChoices.add(part.id);
                  if (hasPartOverride) {
                    ctx.edit(() => { PC.set(part, next, {syncPrimary: true}); }, "Update part choices: " + what, [part]);
                  } else {
                    ctx.edit(() => { PC.set(def, next, {syncPrimary: true}); }, "Update part choices: " + what, [{library: true}]);
                  }
                  ctx.info?.("Updated part choices (" + what + ")");
                  mount();
                } catch (err) {
                  ctx.info?.(err?.message || String(err));
                }
              }
            });
          };
          mountEditor = mount;
          mount();
        });
        const det = pcSlot.querySelector("details");
        const sum = pcSlot.querySelector("summary");
        if (sum) sum.textContent = "Part choices (" + choiceCount + ")";
        if (det) {
          det.addEventListener("toggle", () => {
            if (!det.isConnected) return;
            if (det.open) openPartChoices.add(part.id);
            else openPartChoices.delete(part.id);
          });
          if (openPartChoices.has(part.id) && !det.open) {
            det.open = true;
            mountEditor?.();
          }
        }
        section.append(pcSlot);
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
      const pads = activeFp?.pads?.length || 0;
      row(section, "Pads", String(pads));
      const h = bodyHeight(part, def), U = globalThis.Waffle?.units;
      // The placeholder "Library" marks a height that follows the library; its value is in the tooltip.
      lengthField(group("3D body"), "Height", "3D height (" + (ctx.unit || "mm") + ")", h?.own ? h.mm : null, ctx,
        v => edit(p => { if (v == null) delete p.height; else p.height = v; }), "Library",
        {scope:"item",documentId:globalThis.WaffleNavHost?.currentId?.(),itemId:part.id,path:["height"]},
        h && !h.own ? String(U ? U.value(h.mm, ctx.unit || "mm") : h.mm) : "");
      // Parameters are edited on the schematic (its Parameters grid); the board shows the same
      // grid read-only, so BOM fields are visible while placing, and Edit on Sheet cross-probes.
      const slot = document.createDocumentFragment();
      ui.disclosure(slot, "Parameters (" + paramNames(part, def).length + ")", body => paramGrid(body, part, def, ctx));
      const params = slot.firstElementChild;
      params.classList.add("part-params");
      if (group("Parameters", params) !== params) section.append(params);
    }
    // Generic parts and placeholders: their rows take a reserved place at the end of the part's section.
    if (def?.generic || part.resolvedFrom) globalThis.WaffleLazy?.appendOnLoad("WaffleGenericPartsUI", section, (U, target) => U.inspect(target, part, def, ctx));
  }
  return {extend, bodyHeight, paramGrid};
})();
