"use strict";
// Vendor SPICE model import & visual pin mapper dialog (Item 17, docs/design/spice-models.md §7, §8).
// Reuses WaffleSpiceVendor and WaffleLibraryStore; every control uses the UI library (app/shell/ui/).
globalThis.WaffleSpiceImportUI = (() => {
  const el = (tag, text, cls, attrs) => WaffleNavCommon.elWithAttributes(tag, text, cls, attrs);
  const SVG_NS = "http://www.w3.org/2000/svg";
  const plural = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
  const MODEL_PORTS = {D: ["A", "K"], NPN: ["C", "B", "E"], PNP: ["C", "B", "E"], NMOS: ["D", "G", "S", "B"], PMOS: ["D", "G", "S", "B"], VDMOS: ["D", "G", "S", "B"], NJF: ["D", "G", "S"], PJF: ["D", "G", "S"]};
  const uniqueSymbolPins = def => (globalThis.WaffleLibraryStore || globalThis.WaffleSpiceVendor).uniqueSymbolPins(def?.symbol?.pins || []);
  const cleanMap = obj => Object.fromEntries(Object.entries(obj || {}).map(([k, v]) => [String(k ?? "").trim(), String(v ?? "").trim()]).filter(([k, v]) => k && v));
  const svgEl = (doc, tag, attrs, text) => {
    const n = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null) n.setAttribute(k, v);
    if (text != null) n.textContent = text;
    return n;
  };
  const makeSelect = (opts, value, attrs, onChange) => {
    const sel = el("select", null, "ui-field", attrs);
    for (const [label, val] of opts) sel.add(new Option(label, val));
    sel.value = value;
    sel.onchange = onChange;
    return sel;
  };

  // Pure DOM-free apply helper: attaches normalized vendor model onto `def` and optionally embeds in project.
  function applyImport(project, def, plan, touched) {
    if (!def || typeof def !== "object") throw Error("Select a library component to attach the SPICE model.");
    if (!plan?.parsed?.ok) throw Error(plan?.parsed?.error || "Import a valid SPICE model first.");
    const S = globalThis.WaffleLibraryStore, p = plan.parsed;
    const kind = plan.kind || (plan.subckt ? "subckt" : "model");
    const name = plan.name || plan.subckt || p.firstSubckt?.name || p.firstModel?.name || def.name || "SPICE";
    const subckt = kind === "subckt" ? (plan.subckt || name) : "";
    const pinMap = cleanMap(plan.pinMap), pinTies = cleanMap(plan.pinTies);
    const embed = !!(plan.embedInProject && plan.allowEmbed !== false && project);
    let modelRef = "";
    if (embed) {
      if (!plan.shareAck) throw Error("Confirm that you are allowed to share this model with the project.");
      project.simulation = project.simulation && typeof project.simulation === "object" ? project.simulation : {version: 2};
      project.simulation.models = project.simulation.models && typeof project.simulation.models === "object" ? project.simulation.models : {};
      const today = new Date().toISOString().slice(0, 10), key = "spice-" + p.sha256.slice(0, 12);
      project.simulation.models[key] = {kind: "spice", name: plan.file || name, text: p.text, sha256: p.sha256, dialect: p.dialect, added: today, ack: {shared: true, date: today}};
      modelRef = key;
      if (Array.isArray(touched)) touched.push({fields: ["simulation"]});
    }
    const spec = {
      name, kind, subckt, modelText: embed ? "" : p.text, file: plan.file || "", pinMap,
      ...(Object.keys(pinTies).length ? {pinTies} : {}), dialect: p.dialect, sha256: p.sha256,
      ...(modelRef ? {modelRef} : {}), ...(plan.units === "whole-part" ? {units: "whole-part"} : {})
    };
    if (S?.setSpiceModel) S.setSpiceModel(def, spec); else def.spiceModel = spec;
    if (Array.isArray(touched)) touched.push({library: true});
    return spec;
  }

  function renderSymbolSvg(def, pins, mappedPins, doc) {
    const pts = pins.map(p => [p.x, p.y]), shapes = def?.symbol?.shapes || [];
    for (const s of shapes) {
      if (s.kind === "rect") pts.push([s.x, s.y], [s.x + s.w, s.y + s.h]);
      else if (s.kind === "circle") pts.push([s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]);
      else if (Array.isArray(s.points)) pts.push(...s.points);
    }
    if (!pts.length) pts.push([-10, -10], [10, 10]);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    const pad = Math.max(4, Math.max(x1 - x0, y1 - y0) * 0.25), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const svg = svgEl(doc, "svg", {class: "spice-import-svg", role: "img", "aria-label": (def?.name || "Symbol") + " pin preview", viewBox: [x0 - pad, y0 - pad, (x1 - x0) + pad * 2, (y1 - y0) + pad * 2].join(" ")});
    for (const s of shapes) {
      if (s.kind === "rect") svg.append(svgEl(doc, "rect", {x: s.x, y: s.y, width: s.w, height: s.h}));
      else if (s.kind === "circle") svg.append(svgEl(doc, "circle", {cx: s.x, cy: s.y, r: s.r}));
      else if (Array.isArray(s.points) && s.points.length >= 2) svg.append(svgEl(doc, "polyline", {points: s.points.map(q => q[0] + "," + q[1]).join(" ")}));
    }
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
    const doc = ctx.doc || document, host = globalThis.WaffleNavHost, project = () => ctx.project || host?.project?.();
    if (!project()) throw Error("Open a project before importing a SPICE model.");
    const defs = (project().library || []).filter(d => d?.symbol);
    if (!defs.length) throw Error("The project library has no schematic symbols.");
    const selectedItem = ctx.part || host?.selectedItems?.()?.find(i => i?.kind === "part");
    const allowEmbed = ctx.allowEmbed !== false;

    doc.querySelector("dialog.spice-import-dialog[open]")?.close();
    const state = {
      def: ctx.def || defs.find(x => x.id === selectedItem?.def) || defs[0],
      file: "", rawText: "", parsed: null, kind: "subckt", selectedModel: "",
      pinMap: {}, pinTies: {}, units: "per-unit", embedInProject: false, shareAck: false
    };

    const activeSubckt = () => state.parsed?.subckts?.find(s => s.name === state.selectedModel) || state.parsed?.firstSubckt || null;
    const activePorts = () => state.kind === "subckt" ? (activeSubckt()?.ports || [])
      : (MODEL_PORTS[(state.parsed?.models?.find(x => x.name === state.selectedModel) || state.parsed?.firstModel)?.type] || []);

    const runVendor = async (method, cmd, ...args) => {
      if (globalThis.WaffleSpiceVendor?.[method]) return WaffleSpiceVendor[method](...args);
      if (!globalThis.WaffleExtensions && globalThis.WaffleLazy) await WaffleLazy.need("WaffleExtensions").catch(() => null);
      try { return await globalThis.WaffleExtensions?.execute?.(cmd, ...args); } catch { return null; }
    };
    const parseVendorText = async (text, file) => {
      const res = await runVendor("importText", "spice.parseVendor", text, {file});
      if (!res) return {ok: false, error: "Enable the SPICE Simulation extension to import vendor models."};
      if (res.ok && !res.sha256 && globalThis.WaffleSHA256?.text) res.sha256 = WaffleSHA256.text(text);
      return res;
    };
    const autoMapNow = async () => {
      const pins = uniqueSymbolPins(state.def), ports = activePorts(), hints = state.kind === "subckt" ? (activeSubckt()?.commentHints || {}) : {};
      if (!ports.length) return;
      const res = await runVendor("suggestPinMap", "spice.suggestPins", pins, ports, hints);
      if (res?.pinMap) state.pinMap = res.pinMap;
      else if (globalThis.WaffleLibraryStore?.autoMapSpicePins) state.pinMap = WaffleLibraryStore.autoMapSpicePins(pins, ports, hints);
    };
    const parseCurrent = async (autoMap = true) => {
      if (!state.rawText.trim()) { state.parsed = null; return; }
      state.parsed = await parseVendorText(state.rawText, state.file);
      if (!state.parsed?.ok) return;
      const {subckts: subs, models: mods} = state.parsed;
      const keepModel = state.kind === "model" && mods.some(m => m.name === state.selectedModel);
      if (!keepModel && subs.length) { state.kind = "subckt"; if (!subs.some(s => s.name === state.selectedModel)) state.selectedModel = subs[0].name; }
      else if (mods.length) { state.kind = "model"; if (!mods.some(m => m.name === state.selectedModel)) state.selectedModel = mods[0].name; }
      if (autoMap) await autoMapNow();
    };
    // Save writes the component of the project shown then, which must still be as it was loaded here.
    let unchanged;
    const component = () => project().library.find(d => d.id === state.def.id);
    const loadFromDef = async def => {
      state.def = def; unchanged = WaffleProjectSession.holdValue(component);
      const existing = globalThis.WaffleLibraryStore?.readSpiceModel?.(def) || def?.spiceModel;
      state.file = existing?.file || "";
      state.kind = existing?.kind === "model" ? "model" : "subckt";
      state.selectedModel = existing?.subckt || existing?.name || "";
      state.rawText = existing?.modelText || (existing?.modelRef ? project().simulation?.models?.[existing.modelRef]?.text || "" : "");
      state.pinMap = {...(existing?.pinMap || {})}; state.pinTies = {...(existing?.pinTies || {})};
      state.units = existing?.units === "whole-part" ? "whole-part" : "per-unit";
      state.embedInProject = state.shareAck = allowEmbed && !!existing?.modelRef;
      await parseCurrent(false);
    };

    const K = globalThis.WaffleUIKit;
    const makeNotice = (tone, text, actions = []) => K.notice({tone, text, actions, doc});
    const badge = (text, tone) => { const b = el("span", text, "ui-badge"); if (tone) b.dataset.tone = tone; return b; };

    const compSel = makeSelect(defs.map(x => [x.name || x.id, x.id]), state.def.id, {"aria-label": "Target library component"}, async () => {
      const next = defs.find(x => x.id === compSel.value);
      if (next) { await loadFromDef(next); textarea.value = state.rawText; render(); }
    });
    const fileInput = el("input", null, null, {type: "file", accept: ".lib,.mod,.sub,.cir,.ckt,.mdl,.sp,.txt", hidden: "true"});
    fileInput.onchange = async () => {
      const f = fileInput.files?.[0]; fileInput.value = "";
      if (!f) return;
      const maxBytes = globalThis.WaffleSpiceVendor?.LIMITS?.bytes || 4 * 1024 * 1024;
      if (f.size > maxBytes) { state.file = f.name; state.parsed = {ok: false, error: "SPICE model file exceeds the 4 MB limit."}; render(); return; }
      state.file = f.name; state.rawText = await f.text(); textarea.value = state.rawText;
      await parseCurrent(true); render();
    };
    const textarea = el("textarea", null, "ui-field spice-import-source", {
      placeholder: "Paste .SUBCKT or .MODEL vendor SPICE text, or open a .lib / .mod / .sub / .ckt file",
      spellcheck: "false", "aria-label": "Vendor SPICE model text", rows: "6"
    });
    textarea.onchange = async () => { state.rawText = textarea.value; await parseCurrent(true); render(); };
    const quiet = (label, run) => K.button(label, {variant: "quiet", size: "sm", run});
    const source = K.section("Source", {quiet: true, actions: [quiet("Open file…", () => fileInput.click()), quiet("Auto-map pins", async () => { await autoMapNow(); render(); }), fileInput]}, textarea);

    const reportArea = el("div", null, "spice-import-body"), mapperArea = el("div", null, "spice-import-body"), storageArea = el("div", null, "spice-import-body");
    // The footer's status: a save that failed, else the file the model came from.
    let failure = "";
    const say = text => { failure = text; statusText.textContent = failure || state.file || (state.rawText.trim() ? "Pasted text" : "No file loaded"); };
    const save = {label: "Save SPICE model", role: "primary", disabled: true, run: () => {
      try {
        if (!unchanged()) throw Error("The component changed. Reopen the SPICE importer.");
        const touched = [], def = component();
        const doSave = () => applyImport(project(), def, {
          parsed: state.parsed, kind: state.kind, name: state.selectedModel, subckt: state.kind === "subckt" ? state.selectedModel : "",
          file: state.file, pinMap: state.pinMap, pinTies: state.pinTies, units: state.units,
          embedInProject: allowEmbed && state.embedInProject, allowEmbed, shareAck: state.shareAck
        }, touched);
        const edit = typeof ctx.edit === "function" ? ctx.edit : host?.edit;
        if (!edit) doSave();
        else if (edit(doSave, "Import vendor SPICE model", () => touched) === false) return false;
        ctx.onSaved?.(def);
        (ctx.info || host?.info)?.("Saved SPICE model " + state.selectedModel + " to " + (def.name || def.id) + ".");
      } catch (e) { say(e.message || String(e)); return false; }
    }};
    const d = WaffleShell.dialog({title: "Import vendor SPICE model", size: "large", frame: "banded", labelWidth: 120, className: "spice-import-dialog", doc,
      body: [K.propRow("Component", compSel), source, reportArea, K.section("Pin mapping", {quiet: true}, mapperArea), storageArea], status: "No file loaded",
      actions: [{label: "Cancel", role: "dismiss"}, save]});
    const statusText = d.querySelector(".ui-dialog-status .ui-status-text"), applyBtn = save.button;

    function render(focusKey) {
      const restoreKey = focusKey || doc.activeElement?.dataset?.focusKey || null;
      const prevScrollTop = mapperArea.querySelector?.(".spice-import-map-wrap")?.scrollTop || 0;
      say("");
      reportArea.replaceChildren(); mapperArea.replaceChildren(); storageArea.replaceChildren();
      applyBtn.disabled = true;

      if (!state.parsed) { mapperArea.append(K.empty({text: "Open or paste a vendor SPICE file to detect its dialect, ports, and pin mapping."})); return; }
      if (state.parsed.encrypted) {
        reportArea.append(makeNotice("warning", state.parsed.error, [K.button("Open generic model wizard…", {run: () => { d.close(); globalThis.WaffleExtensions?.execute?.("spice.modelWizard", selectedItem?.ref || null); }})]));
        return;
      }
      if (!state.parsed.ok) { reportArea.append(makeNotice("danger", state.parsed.error)); return; }

      const meta = el("div", null, "spice-import-meta");
      meta.append(badge("Dialect: " + state.parsed.dialect.toUpperCase(), "info"), badge("Engine: " + (state.parsed.engine === "ngspice-wasm" ? "ngspice" : "Built-in")), badge("SHA-256 " + state.parsed.sha256.slice(0, 10)));
      if (state.parsed.stripped.length) meta.append(badge(plural(state.parsed.stripped.length, "unsafe card") + " stripped", "warning"));
      reportArea.append(meta);
      if (state.parsed.rewrites.length) {
        const ul = el("ul", null, "spice-import-rewrites");
        for (const rw of state.parsed.rewrites.slice(0, 12)) ul.append(el("li", "Line " + rw.line + ": " + rw.note + " (" + rw.from + " → " + rw.to + ")"));
        reportArea.append(ul);
      }

      const entries = [
        ...state.parsed.subckts.map(s => [".SUBCKT " + s.name + " (" + plural(s.ports.length, "port") + ")", "subckt:" + s.name]),
        ...state.parsed.models.map(m => [".MODEL " + m.name + " (" + m.type + ")", "model:" + m.name])
      ];
      if (!entries.length) { reportArea.append(makeNotice("warning", "No .SUBCKT or .MODEL definition was found in this text.")); return; }
      const modSel = makeSelect(entries, state.kind + ":" + state.selectedModel, {"aria-label": "SPICE model or subcircuit", "data-focus-key": "model"}, async () => {
        const [k, ...rest] = modSel.value.split(":"); state.kind = k; state.selectedModel = rest.join(":");
        await autoMapNow(); render("model");
      });
      reportArea.append(K.propRow("Model", modSel));

      const pins = uniqueSymbolPins(state.def), ports = activePorts(), hints = state.kind === "subckt" ? (activeSubckt()?.commentHints || {}) : {};
      const mappedPinSet = new Set(Object.keys(state.pinMap));
      const split = el("div", null, "spice-import-split"), preview = el("div", null, "spice-import-preview"), mapWrap = el("div", null, "spice-import-map-wrap");
      preview.append(renderSymbolSvg(state.def, pins, mappedPinSet, doc), el("span", plural(pins.length, "symbol pin") + " · " + plural(ports.length, "SPICE port"), "spice-import-hint"));

      const tbl = el("table", null, "ui-table"); tbl.dataset.flush = "";
      const thead = el("thead"), htr = el("tr"), tbody = el("tbody");
      for (const h of ["SPICE port", "Hint", "Symbol pin"]) htr.append(el("th", h, null, {scope: "col"}));
      thead.append(htr);
      const pinOpts = [["— unmapped —", ""], ...pins.map(p => [p.number + (p.name ? " · " + p.name : ""), p.number])];
      const pinForPort = port => Object.entries(state.pinMap).find(([, v]) => String(v).toUpperCase() === String(port).toUpperCase())?.[0] || "";
      for (const port of ports) {
        const tr = el("tr"), fKey = "port:" + port;
        const sel = makeSelect(pinOpts, pinForPort(port), {"aria-label": "Symbol pin for port " + port, "data-focus-key": fKey}, () => {
          for (const [k, v] of Object.entries(state.pinMap)) if (String(v).toUpperCase() === String(port).toUpperCase()) delete state.pinMap[k];
          if (sel.value) { state.pinMap[sel.value] = port; delete state.pinTies[port]; }
          render(fKey);
        });
        tr.append(el("td", port), el("td", hints[port] || "—", "spice-import-hint"), el("td"));
        tr.lastChild.append(sel); tbody.append(tr);
      }
      tbl.append(thead, tbody); mapWrap.append(tbl);

      const addTieRow = (key, label, aria, fKey, emptyLabel, excludePin) => {
        const opts = [[emptyLabel, ""], ["Tie to GND (0)", "0"], ...pins.filter(o => o.number !== excludePin).map(o => ["Tie to pin " + o.number + (o.name ? " (" + o.name + ")" : ""), o.number])];
        const tieSel = makeSelect(opts, state.pinTies[key] || "", {"aria-label": aria, "data-focus-key": fKey}, () => {
          if (tieSel.value) state.pinTies[key] = tieSel.value; else delete state.pinTies[key];
          render(fKey);
        });
        mapWrap.append(K.propRow(label, tieSel));
      };
      for (const port of ports.filter(p => !pinForPort(p))) addTieRow(port, "Port " + port + " tie", "Unmapped SPICE port " + port + " tie", "tie:" + port, "Unmapped (required)");
      if (ports.length) for (const mp of pins.filter(p => mappedPinSet.has(p.number) && !p.noConnect && state.pinTies[p.number]))
        addTieRow(mp.number, "Pin " + mp.number + " fallback", "Floating pin " + mp.number + " tie", "ftie:" + mp.number, "Leave floating", mp.number);

      split.append(preview, mapWrap); mapperArea.append(split);
      if (prevScrollTop) mapWrap.scrollTop = prevScrollTop;

      const S = globalThis.WaffleLibraryStore;
      let validOk = true;
      if (S?.validateModelPinMap) {
        const v = S.validateModelPinMap({...state.def, spiceModel: {name: state.selectedModel, kind: state.kind, subckt: state.kind === "subckt" ? state.selectedModel : "", modelText: state.parsed.text, pinMap: state.pinMap, pinTies: state.pinTies}}, "spice");
        validOk = v.ok;
        mapperArea.append(makeNotice(v.errors.length ? "danger" : v.warnings.length ? "warning" : "success", v.errors[0] || v.warnings[0] || ("All " + plural(ports.length, "port") + " mapped cleanly.")));
      }

      const addCheck = (prop, focusKey, text) => {
        const cb = el("input", null, "ui-checkbox", {type: "checkbox", "data-focus-key": focusKey});
        cb.checked = state[prop]; cb.onchange = () => { state[prop] = cb.checked; render(focusKey); };
        const row = el("label", null, "ui-checkbox-row"); row.append(cb, el("span", text)); storageArea.append(row);
      };
      if (allowEmbed) {
        addCheck("embedInProject", "embed", "Embed model in this project file");
        if (state.embedInProject) addCheck("shareAck", "ack", "I may share this vendor SPICE model with everyone who receives this project.");
      }
      applyBtn.disabled = !validOk || (allowEmbed && state.embedInProject && !state.shareAck);
      if (restoreKey) for (const node of d.querySelectorAll?.("[data-focus-key]") || []) if (node.dataset?.focusKey === restoreKey) { node.focus?.(); break; }
    }

    loadFromDef(state.def).then(() => { textarea.value = state.rawText; render(); });
    return d;
  }

  globalThis.WaffleNavCommon?.ready?.(h => h.registerAction?.("import-spice-model", () => {
    const cmd = WaffleProjectSession.command(h, {document: false});
    try { open({get project() { return cmd.project; }, edit: cmd.edit, info: h.info}); } catch (e) { h.info?.(e.message); }
  }));

  return Object.freeze({open, applyImport, uniqueSymbolPins});
})();
