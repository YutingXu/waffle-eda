"use strict";
// Vendor SPICE model import & visual pin mapper dialog (Item 17, docs/design/spice-models.md §7, §8).
// Reuses WaffleSpiceVendor (dialect normaliser / security parser) and WaffleLibraryStore (setSpiceModel,
// validateModelPinMap, autoMapSpicePins). Every control uses the UI library (app/shell/ui/).
globalThis.WaffleSpiceImportUI = (() => {
  const el = (tag, text, cls, attrs) => WaffleNavCommon.elWithAttributes(tag, text, cls, attrs);
  const SVG_NS = "http://www.w3.org/2000/svg";

  const plural = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
  const MODEL_PORTS = {D: ["A", "K"], NPN: ["C", "B", "E"], PNP: ["C", "B", "E"], NMOS: ["D", "G", "S", "B"], PMOS: ["D", "G", "S", "B"], VDMOS: ["D", "G", "S", "B"], NJF: ["D", "G", "S"], PJF: ["D", "G", "S"]};
  const uniqueSymbolPins = def => (globalThis.WaffleLibraryStore || globalThis.WaffleSpiceVendor).uniqueSymbolPins(def?.symbol?.pins || []);
  const cleanMap = obj => {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) { const kk = String(k ?? "").trim(), vv = String(v ?? "").trim(); if (kk && vv) out[kk] = vv; }
    return out;
  };
  const svgEl = (doc, tag, attrs, text) => {
    const n = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, v);
    if (text != null) n.textContent = text;
    return n;
  };

  // Pure DOM-free apply helper: writes normalized vendor model binding onto `def` and optionally embeds
  // the raw/normalised model text in `project.simulation.models` (SHA-256 keyed) with share acknowledgement.
  function applyImport(project, def, plan, touched) {
    if (!def || typeof def !== "object") throw Error("Select a library component to attach the SPICE model.");
    if (!plan || !plan.parsed?.ok) throw Error(plan?.parsed?.error || "Import a valid SPICE model first.");
    const S = globalThis.WaffleLibraryStore;
    const p = plan.parsed;
    const kind = plan.kind || (plan.subckt ? "subckt" : "model");
    const name = plan.name || plan.subckt || p.firstSubckt?.name || p.firstModel?.name || def.name || "SPICE";
    const subckt = kind === "subckt" ? (plan.subckt || name) : "";
    const pinMap = cleanMap(plan.pinMap), pinTies = cleanMap(plan.pinTies);
    const embed = !!(plan.embedInProject && plan.allowEmbed !== false && project);
    let modelRef = "";
    if (embed) {
      if (!plan.shareAck) throw Error("Confirm that you are allowed to share this model with the project.");
      if (!project.simulation || typeof project.simulation !== "object") project.simulation = {version: 2};
      if (!project.simulation.models || typeof project.simulation.models !== "object") project.simulation.models = {};
      const key = "spice-" + p.sha256.slice(0, 12);
      project.simulation.models[key] = {
        kind: "spice",
        name: plan.file || name,
        text: p.text,
        sha256: p.sha256,
        dialect: p.dialect,
        added: new Date().toISOString().slice(0, 10),
        ack: {shared: true, date: new Date().toISOString().slice(0, 10)}
      };
      modelRef = key;
      if (Array.isArray(touched)) touched.push({fields: ["simulation"]});
    }
    const spec = {
      name,
      kind,
      subckt,
      modelText: embed ? "" : p.text,
      file: plan.file || "",
      pinMap,
      ...(Object.keys(pinTies).length ? {pinTies} : {}),
      dialect: p.dialect,
      sha256: p.sha256,
      ...(modelRef ? {modelRef} : {}),
      ...(plan.units === "whole-part" ? {units: "whole-part"} : {})
    };
    if (S?.setSpiceModel) S.setSpiceModel(def, spec);
    else def.spiceModel = spec;
    if (Array.isArray(touched)) touched.push({library: true});
    return spec;
  }

  function renderSymbolSvg(def, pins, mappedPins, doc) {
    const pts = pins.map(p => [p.x, p.y]);
    for (const s of def?.symbol?.shapes || []) {
      if (s.kind === "rect") pts.push([s.x, s.y], [s.x + s.w, s.y + s.h]);
      else if (s.kind === "circle") pts.push([s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]);
      else if (Array.isArray(s.points)) pts.push(...s.points);
    }
    if (!pts.length) pts.push([-10, -10], [10, 10]);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    const pad = Math.max(4, Math.max(x1 - x0, y1 - y0) * 0.25);
    const svg = svgEl(doc, "svg", {class: "spice-import-svg", role: "img", "aria-label": (def?.name || "Symbol") + " pin preview", viewBox: [x0 - pad, y0 - pad, (x1 - x0) + pad * 2, (y1 - y0) + pad * 2].join(" ")});
    for (const s of def?.symbol?.shapes || []) {
      if (s.kind === "rect") svg.append(svgEl(doc, "rect", {x: s.x, y: s.y, width: s.w, height: s.h}));
      else if (s.kind === "circle") svg.append(svgEl(doc, "circle", {cx: s.x, cy: s.y, r: s.r}));
      else if (Array.isArray(s.points) && s.points.length >= 2) svg.append(svgEl(doc, "polyline", {points: s.points.map(q => q[0] + "," + q[1]).join(" ")}));
    }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    for (const p of pins) {
      const mapped = mappedPins.has(p.number), dx = p.x >= cx ? pad * 0.22 : -pad * 0.22;
      svg.append(
        svgEl(doc, "circle", {cx: p.x, cy: p.y, r: Math.max(0.6, pad * 0.14), class: mapped ? "si-pin-mapped" : null}),
        svgEl(doc, "text", {x: p.x + dx, y: p.y + (p.y >= cy ? 1.5 : -0.5), "text-anchor": p.x >= cx ? "start" : "end", class: mapped ? "si-pin-label-mapped" : null}, p.number + (p.name ? " " + p.name : ""))
      );
    }
    return svg;
  }

  function open(ctx = {}) {
    const doc = ctx.doc || document;
    const host = globalThis.WaffleNavHost;
    const project = ctx.project || host?.project?.();
    if (!project) throw Error("Open a project before importing a SPICE model.");
    const defs = (project.library || []).filter(d => d?.symbol);
    if (!defs.length) throw Error("The project library has no schematic symbols.");
    const selectedItem = ctx.part || host?.selectedItems?.()?.find(i => i?.kind === "part");
    let currentDef = ctx.def || defs.find(d => d.id === selectedItem?.def) || defs[0];

    const allowEmbed = ctx.allowEmbed !== false;
    doc.querySelector("dialog.spice-import-dialog[open]")?.close();
    const d = el("dialog", null, "ui-dialog spice-import-dialog", {"aria-label": "Import vendor SPICE model"});
    const heading = el("h2", "Import vendor SPICE model", "ui-dialog-title");
    const body = el("div", null, "spice-import-body");

    const state = {
      def: currentDef,
      file: "",
      rawText: "",
      parsed: null,
      kind: "subckt",
      selectedModel: "",
      pinMap: {},
      pinTies: {},
      units: "per-unit",
      embedInProject: false,
      shareAck: false
    };

    const loadFromDef = async def => {
      state.def = def;
      const existing = globalThis.WaffleLibraryStore?.readSpiceModel?.(def) || def?.spiceModel;
      state.file = existing?.file || "";
      state.rawText = existing?.modelText || (existing?.modelRef ? project.simulation?.models?.[existing.modelRef]?.text || "" : "");
      state.pinMap = {...(existing?.pinMap || {})};
      state.pinTies = {...(existing?.pinTies || {})};
      state.units = existing?.units === "whole-part" ? "whole-part" : "per-unit";
      state.embedInProject = allowEmbed && !!existing?.modelRef;
      state.shareAck = allowEmbed && !!existing?.modelRef;
      await parseCurrent(false);
    };

    const parseVendorText = async (text, file) => {
      let res = null;
      if (globalThis.WaffleSpiceVendor?.importText) res = WaffleSpiceVendor.importText(text, {file});
      else {
        const L = globalThis.WaffleLazy;
        if (!globalThis.WaffleExtensions && L) await L.need("WaffleExtensions").catch(() => null);
        if (globalThis.WaffleExtensions?.execute) {
          try { res = await WaffleExtensions.execute("spice.parseVendor", text, {file}); } catch {}
        }
      }
      if (!res) return {ok: false, error: "Enable the SPICE Simulation extension to import vendor models."};
      if (res.ok && !res.sha256 && globalThis.WaffleSHA256?.text) res.sha256 = WaffleSHA256.text(text);
      return res;
    };

    const parseCurrent = async (autoMap = true) => {
      if (!state.rawText.trim()) { state.parsed = null; return; }
      state.parsed = await parseVendorText(state.rawText, state.file);
      if (state.parsed?.ok) {
        const subs = state.parsed.subckts, mods = state.parsed.models;
        if (subs.length) {
          state.kind = "subckt";
          if (!subs.some(s => s.name === state.selectedModel)) state.selectedModel = subs[0].name;
        } else if (mods.length) {
          state.kind = "model";
          if (!mods.some(m => m.name === state.selectedModel)) state.selectedModel = mods[0].name;
        }
        if (autoMap) await autoMapNow();
      }
    };

    const activeSubckt = () => state.parsed?.subckts?.find(s => s.name === state.selectedModel) || state.parsed?.firstSubckt || null;
    const activePorts = () => state.kind === "subckt" ? (activeSubckt()?.ports || [])
      : (MODEL_PORTS[(state.parsed?.models?.find(x => x.name === state.selectedModel) || state.parsed?.firstModel)?.type] || []);

    const autoMapNow = async () => {
      const pins = uniqueSymbolPins(state.def);
      const ports = activePorts();
      const hints = state.kind === "subckt" ? (activeSubckt()?.commentHints || {}) : {};
      if (!ports.length) return;
      if (globalThis.WaffleSpiceVendor?.suggestPinMap) {
        state.pinMap = WaffleSpiceVendor.suggestPinMap(pins, ports, hints).pinMap; return;
      }
      if (globalThis.WaffleExtensions?.execute) {
        try {
          const res = await WaffleExtensions.execute("spice.suggestPins", pins, ports, hints);
          if (res?.pinMap) { state.pinMap = res.pinMap; return; }
        } catch {}
      }
      if (globalThis.WaffleLibraryStore?.autoMapSpicePins) {
        state.pinMap = WaffleLibraryStore.autoMapSpicePins(pins, ports, hints);
      }
    };

    const K = globalThis.WaffleUIKit;
    const makeBtn = (label, run, variant, size) => K.button(label, {variant: variant || "secondary", size, run});
    const makeNotice = (tone, text, actions = []) => K.notice({tone, text, actions, doc});
    const badge = (text, tone) => { const b = el("span", text, "ui-badge"); if (tone) b.dataset.tone = tone; return b; };

    // Component picker row
    const compSel = el("select", null, "ui-field", {"aria-label": "Target library component"});
    for (const def of defs) compSel.add(new Option(def.name || def.id, def.id));
    compSel.value = state.def.id;
    compSel.onchange = async () => {
      const next = defs.find(x => x.id === compSel.value);
      if (next) { await loadFromDef(next); textarea.value = state.rawText; render(); }
    };
    const compRow = el("label", null, "ui-prop-row");
    compRow.append(el("span", "Component"), compSel);

    // File load & source textarea
    const fileInput = el("input", null, null, {type: "file", accept: ".lib,.mod,.sub,.cir,.ckt,.mdl,.sp,.txt", hidden: "true"});
    fileInput.onchange = async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      state.file = f.name;
      state.rawText = await f.text();
      textarea.value = state.rawText;
      await parseCurrent(true);
      render();
    };
    const loadRow = el("div", null, "spice-import-row");
    const fileNameSpan = el("span", "No file loaded", "spice-import-hint");
    loadRow.append(
      makeBtn("Choose SPICE file…", () => fileInput.click()),
      makeBtn("Auto-map pins", async () => { await autoMapNow(); render(); }),
      fileNameSpan,
      fileInput
    );

    const textarea = el("textarea", null, "ui-field spice-import-source", {
      placeholder: "Paste .SUBCKT or .MODEL vendor SPICE text, or choose a .lib / .mod / .sub / .ckt file…",
      spellcheck: "false",
      "aria-label": "Vendor SPICE model text"
    });
    textarea.onchange = async () => { state.rawText = textarea.value; await parseCurrent(true); render(); };

    const reportArea = el("div", null, "spice-import-body");
    const mapperArea = el("div", null, "spice-import-body");
    const storageArea = el("div", null, "spice-import-body");
    const status = el("p", "", "spice-import-status", {role: "status", "aria-live": "polite"});

    const foot = el("div", null, "work-actions");
    const cancelBtn = makeBtn("Cancel", () => d.close());
    const applyBtn = makeBtn("Save SPICE model", () => {
      try {
        const touched = [];
        const doSave = () => applyImport(project, state.def, {
          parsed: state.parsed,
          kind: state.kind,
          name: state.selectedModel,
          subckt: state.kind === "subckt" ? state.selectedModel : "",
          file: state.file,
          pinMap: state.pinMap,
          pinTies: state.pinTies,
          units: state.units,
          embedInProject: allowEmbed && state.embedInProject,
          allowEmbed,
          shareAck: state.shareAck
        }, touched);
        if (typeof ctx.edit === "function") ctx.edit(doSave, "Import vendor SPICE model", () => touched);
        else if (host?.edit) host.edit(doSave, "Import vendor SPICE model", () => touched);
        else doSave();
        ctx.onSaved?.(state.def);
        (ctx.info || host?.info)?.("Saved SPICE model " + state.selectedModel + " to " + (state.def.name || state.def.id) + ".");
        d.close();
      } catch (e) {
        status.textContent = e.message || String(e);
      }
    }, "primary");
    foot.append(cancelBtn, applyBtn);

    function render(focusKey) {
      const restoreKey = focusKey || doc.activeElement?.dataset?.focusKey || null;
      const prevMapWrap = mapperArea.querySelector?.(".spice-import-map-wrap");
      const prevScrollTop = prevMapWrap ? prevMapWrap.scrollTop : 0;
      fileNameSpan.textContent = state.file ? state.file : (state.rawText.trim() ? "Pasted text" : "No file loaded");
      reportArea.replaceChildren();
      mapperArea.replaceChildren();
      storageArea.replaceChildren();
      applyBtn.disabled = true;

      if (!state.parsed) {
        mapperArea.append(el("p", "Choose or paste a vendor SPICE file to detect its dialect, ports, and pin mapping.", "ui-empty"));
        return;
      }
      if (state.parsed.encrypted) {
        const gen = makeBtn("Open generic model wizard…", () => {
          d.close();
          globalThis.WaffleExtensions?.execute?.("spice.modelWizard", selectedItem?.ref || null);
        }, "secondary");
        reportArea.append(makeNotice("warning", state.parsed.error, [gen]));
        return;
      }
      if (!state.parsed.ok) {
        reportArea.append(makeNotice("danger", state.parsed.error));
        return;
      }

      // Dialect & security summary
      const meta = el("div", null, "spice-import-meta");
      meta.append(
        badge("Dialect: " + state.parsed.dialect.toUpperCase(), "info"),
        badge("Engine: " + (state.parsed.engine === "ngspice-wasm" ? "ngspice" : "Built-in")),
        badge("SHA-256 " + state.parsed.sha256.slice(0, 10))
      );
      if (state.parsed.stripped.length) meta.append(badge(plural(state.parsed.stripped.length, "unsafe card") + " stripped", "warning"));
      reportArea.append(meta);

      if (state.parsed.rewrites.length) {
        const ul = el("ul", null, "spice-import-rewrites");
        for (const rw of state.parsed.rewrites.slice(0, 12)) {
          ul.append(el("li", "Line " + rw.line + ": " + rw.note + " (" + rw.from + " → " + rw.to + ")"));
        }
        reportArea.append(ul);
      }

      // Subckt / model selector
      const entries = [
        ...state.parsed.subckts.map(s => ({kind: "subckt", name: s.name, label: ".SUBCKT " + s.name + " (" + plural(s.ports.length, "port") + ")"})),
        ...state.parsed.models.map(m => ({kind: "model", name: m.name, label: ".MODEL " + m.name + " (" + m.type + ")"}))
      ];
      if (!entries.length) {
        reportArea.append(makeNotice("warning", "No .SUBCKT or .MODEL definition was found in this text."));
        return;
      }
      const modSel = el("select", null, "ui-field", {"aria-label": "SPICE model or subcircuit", "data-focus-key": "model"});
      for (const e of entries) modSel.add(new Option(e.label, e.kind + ":" + e.name));
      modSel.value = state.kind + ":" + state.selectedModel;
      modSel.onchange = async () => {
        const [k, ...rest] = modSel.value.split(":");
        state.kind = k;
        state.selectedModel = rest.join(":");
        await autoMapNow();
        render("model");
      };
      const modRow = el("label", null, "ui-prop-row");
      modRow.append(el("span", "Model"), modSel);
      reportArea.append(modRow);

      // Visual two-column pin mapper
      const pins = uniqueSymbolPins(state.def);
      const ports = activePorts();
      const hints = state.kind === "subckt" ? (activeSubckt()?.commentHints || {}) : {};
      const mappedPinSet = new Set(Object.keys(state.pinMap));

      const split = el("div", null, "spice-import-split");
      const preview = el("div", null, "spice-import-preview");
      preview.append(renderSymbolSvg(state.def, pins, mappedPinSet, doc));
      preview.append(el("span", plural(pins.length, "symbol pin") + " · " + plural(ports.length, "SPICE port"), "spice-import-hint"));

      const mapWrap = el("div", null, "spice-import-map-wrap");
      const tbl = el("table", null, "ui-table");
      tbl.dataset.flush = "";
      const thead = el("thead"), htr = el("tr");
      for (const h of ["SPICE port", "Hint", "Symbol pin"]) htr.append(el("th", h, null, {scope: "col"}));
      thead.append(htr);
      const tbody = el("tbody");

      // Invert pinMap (symbolPin -> spicePort) to look up which symbol pin currently drives each port.
      const pinForPort = port => Object.entries(state.pinMap).find(([, v]) => String(v).toUpperCase() === String(port).toUpperCase())?.[0] || "";
      for (const port of ports) {
        const tr = el("tr");
        const fKey = "port:" + port;
        const sel = el("select", null, "ui-field", {"aria-label": "Symbol pin for port " + port, "data-focus-key": fKey});
        sel.add(new Option("— unmapped —", ""));
        for (const p of pins) sel.add(new Option(p.number + (p.name ? " · " + p.name : ""), p.number));
        sel.value = pinForPort(port);
        sel.onchange = () => {
          // Clear any existing mapping to this port or from the newly chosen pin.
          for (const [k, v] of Object.entries(state.pinMap)) {
            if (String(v).toUpperCase() === String(port).toUpperCase()) delete state.pinMap[k];
          }
          if (sel.value) {
            state.pinMap[sel.value] = port;
            delete state.pinTies[port];
          }
          render(fKey);
        };
        tr.append(el("td", port), el("td", hints[port] || "—", "spice-import-hint"), el("td"));
        tr.lastChild.append(sel);
        tbody.append(tr);
      }
      tbl.append(thead, tbody);
      mapWrap.append(tbl);

      // Unmapped SPICE ports and floating mapped symbol pins: tie to GND (0) or another symbol pin
      const addTieRow = (key, label, aria, fKey, emptyLabel, excludePin) => {
        const tieRow = el("label", null, "ui-prop-row");
        const tieSel = el("select", null, "ui-field", {"aria-label": aria, "data-focus-key": fKey});
        tieSel.add(new Option(emptyLabel, ""));
        tieSel.add(new Option("Tie to GND (0)", "0"));
        for (const other of pins) if (other.number !== excludePin) tieSel.add(new Option("Tie to pin " + other.number + (other.name ? " (" + other.name + ")" : ""), other.number));
        tieSel.value = state.pinTies[key] || "";
        tieSel.onchange = () => { if (tieSel.value) state.pinTies[key] = tieSel.value; else delete state.pinTies[key]; render(fKey); };
        tieRow.append(el("span", label), tieSel);
        mapWrap.append(tieRow);
      };
      for (const port of ports.filter(p => !pinForPort(p)))
        addTieRow(port, "Port " + port + " tie", "Unmapped SPICE port " + port + " tie", "tie:" + port, "Unmapped (required)");
      if (ports.length) for (const mp of pins.filter(p => mappedPinSet.has(p.number) && !p.noConnect && state.pinTies[p.number]))
        addTieRow(mp.number, "Pin " + mp.number + " fallback", "Floating pin " + mp.number + " tie", "ftie:" + mp.number, "Leave floating", mp.number);

      split.append(preview, mapWrap);
      mapperArea.append(split);
      if (prevScrollTop) mapWrap.scrollTop = prevScrollTop;

      // Validation status line
      const S = globalThis.WaffleLibraryStore;
      let validOk = true;
      if (S?.validateModelPinMap) {
        const probeDef = {...state.def, spiceModel: {name: state.selectedModel, kind: state.kind, subckt: state.kind === "subckt" ? state.selectedModel : "", modelText: state.parsed.text, pinMap: state.pinMap, pinTies: state.pinTies}};
        const v = S.validateModelPinMap(probeDef, "spice");
        validOk = v.ok;
        const msg = v.errors[0] || v.warnings[0] || ("All " + plural(ports.length, "port") + " mapped cleanly.");
        mapperArea.append(makeNotice(v.errors.length ? "danger" : v.warnings.length ? "warning" : "success", msg));
      }

      // Storage options: component-inline vs project file (hidden when editing standalone symbols)
      const addCheck = (prop, focusKey, text) => {
        const cb = el("input", null, "ui-checkbox", {type: "checkbox", "data-focus-key": focusKey});
        cb.checked = state[prop];
        cb.onchange = () => { state[prop] = cb.checked; render(focusKey); };
        const row = el("label", null, "ui-checkbox-row");
        row.append(cb, el("span", text));
        storageArea.append(row);
      };
      if (allowEmbed) {
        addCheck("embedInProject", "embed", "Embed model in this project file");
        if (state.embedInProject) addCheck("shareAck", "ack", "I may share this vendor SPICE model with everyone who receives this project.");
      }

      applyBtn.disabled = !validOk || (allowEmbed && state.embedInProject && !state.shareAck);

      if (restoreKey) {
        for (const node of d.querySelectorAll?.("[data-focus-key]") || []) {
          if (node.dataset?.focusKey === restoreKey) { node.focus?.(); break; }
        }
      }
    }

    body.append(compRow, loadRow, textarea, reportArea, mapperArea, storageArea, status);
    d.append(heading, body, foot);
    WaffleShell.openDialog(d, {title: heading, body: [body], actions: foot});
    loadFromDef(state.def).then(() => { textarea.value = state.rawText; render(); });
    return d;
  }

  function attach(h) {
    h.registerAction?.("import-spice-model", () => {
      try { open({project: h.project?.(), edit: h.edit, info: h.info}); }
      catch (e) { h.info?.(e.message); }
    });
  }
  globalThis.WaffleNavCommon?.ready?.(attach);

  return Object.freeze({open, applyImport, uniqueSymbolPins});
})();
