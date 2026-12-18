"use strict";
// WafflePrefs: application preferences and the Preferences dialog (File › Preferences…, Mod+,).
//
//   WafflePrefs.get("pcb.smartGuides")      -> value (or the default)
//   WafflePrefs.get()                       -> every value
//   WafflePrefs.set("pcb.hud", true)        WafflePrefs.set({"general.units": "mil", ...})
//   WafflePrefs.on(fn)                      fn({key, value, old}) after each change; returns off()
//   WafflePrefs.on("pcb.", fn)              only keys starting with "pcb."
//   WafflePrefs.exportJSON() / importJSON(text)   WafflePrefs.reset(keys?)
//   WafflePrefs.registerPage({id, title, order, keywords, render(container, api)})
//     render may return a cleanup, run when its body is discarded; a search renders into a detached one
//   WafflePrefs.open(pageId?)               WafflePrefs.openStartPage()
//
// Storage: one versioned object in localStorage ("atrium.prefs"):
//   {format:"atrium-prefs", version:1, values:{key: value}} holding only values that differ from
//   the defaults. The first load migrates the older scattered keys it replaces (object snap,
//   "atrium.snap.v1"); those keys are left in place for the modules that still read them.
// Secrets never enter prefs: keys that look like credentials are refused by set() and dropped
// from exports and imports (AI and supplier keys stay with their own modules).
// Appearance is WaffleTheme's own versioned store; the dialog shows its page and an export
// includes it under "appearance".
if (!globalThis.WafflePref && typeof require === "function") require("./theme.js");
globalThis.WafflePrefs = (() => {
  const STORE = "atrium.prefs", FORMAT = "atrium-prefs", VERSION = 1, SCH_PLACE = "atrium-sch-place";
  const SECRET = /(api.?key|token|secret|password|passwd|credential|auth(?!or))/i; // "author" is not a secret
  // Security-relevant switches (security review F8): an imported file never turns these on by itself.
  // They are held, listed with unticked boxes, and applied only when the user ticks them.
  const GUARDED = Object.freeze({"extensions.developerMode": "Developer mode: load unpacked extensions from a folder",
    "general.updateCheck": "Check for updates (contacts github.com)"});
  const heldBack = (k, v, allow) => k in GUARDED && (v === true || v === "true" || v === 1) && get(k) !== true && !(allow || []).includes(k);
  const DEFAULTS = Object.freeze({
    "general.language": "system", "general.units": "mm", "general.autosave": true, "general.autosaveMinutes": 5, "general.autoIncrement": true, "general.startPage": "auto",
    "schematic.grid": 1.27, "schematic.visibleGrid": 0, "schematic.visibleGridStyle": "lines", "schematic.electricalGrid": 1.016, "schematic.electricalGridOn": true, "schematic.autoJunctions": true, "schematic.autoSplitWire": true, "schematic.hopOvers": false, "schematic.convertSpecialStrings": true, "schematic.sheetSize": "Altium A4", "schematic.orientation": "landscape", "schematic.titleBlock": "standard",
    "schematic.afterUpdatePcb": "show", "schematic.singleNegation": true,
    "pcb.grid": .25, "pcb.snapGrid": true, "pcb.snapObjects": true, "pcb.snapRadius": 8, "pcb.rerouteOnDrag": true, "pcb.smartGuides": true, "pcb.hud": false, "pcb.showRatsnest": true,
    "pcb.designatorsFollow": false, "pcb.trackWidth": .25, "pcb.viaDiameter": .6, "pcb.viaDrill": .3, "pcb.importRules": "use",
    "pcb.livePours": "live", "pcb.livePourDrag": "live",
    "routing.spaceCyclesCorner": false, "routing.padEntry": "centre", "routing.snapLabels": true, "routing.cornerGlyph": true,
    "routing.cornerStyle": "last", "routing.conflictMode": "last", "routing.glossEffort": "weak", "routing.pushVias": true,
    "routing.neckDown": true, "routing.jitterTolerance": 100, "routing.liveReturnPath": true,
    "routing.dragReroute": "on", "routing.dragRerouteCap": 32, "routing.dragRerouteDepth": 2,
    "checks.courtyard": false, "library.starterInNewProjects": true, "general.layoutByKind": false, "keyboard.peekCheatsheet": false,
    "adaptive.enabled": true, "adaptive.timing": true, "adaptive.prewarm": true, "adaptive.suppression": true, "adaptive.namingPrior": true, "adaptive.contextualSearch": true
  });
  // Butter features ("butter.<feature>") start off; GRADUATED entries default to true (mirrored by GRADUATED_BUTTER in mcp/server.py).
  const GRADUATED = Object.freeze(["links", "query", "tables", "slides", "datasheets", "drop", "odb"]);
  const CHOICES = {"general.units": ["mm", "mil"], "general.startPage": ["auto", "always", "never"], "schematic.orientation": ["landscape", "portrait"],
    "schematic.titleBlock": ["standard", "ansi", "iso", "none"], "schematic.visibleGridStyle": ["lines", "dots"], "schematic.afterUpdatePcb": ["show", "stay"],
    "pcb.importRules": ["ask", "use", "keep"], "pcb.livePours": ["live", "manual"], "pcb.livePourDrag": ["live", "drop"], "routing.padEntry": ["centre", "edge", "any"], "routing.dragReroute": ["on", "off", "shift"],
    "routing.cornerStyle": ["last", "45", "45arc", "90", "90arc", "any"],
    "routing.conflictMode": ["last", "walkaround", "hug", "push", "stop", "ignore"],
    "routing.glossEffort": ["weak", "strong", "off"]};
  const RANGES = {"general.autosaveMinutes": [1, 120], "schematic.grid": [.0254, 25.4], "schematic.visibleGrid": [.0254, 50.8], "schematic.electricalGrid": [.0254, 12.7], "pcb.grid": [.001, 10], "pcb.snapRadius": [2, 40],
    "pcb.trackWidth": [.01, 20], "pcb.viaDiameter": [.05, 20], "pcb.viaDrill": [.02, 10], "routing.dragRerouteCap": [0, 256], "routing.dragRerouteDepth": [.1, 50], "routing.jitterTolerance": [0, 300]};
  const storage = (() => { try { return globalThis.localStorage || null; } catch { return null; } })();
  const listeners = new Set();
  let values = {};
  // Values a newer build stored (new choices): unused, kept on save.
  let foreign = {};

  // ------------------------------------------------------------------ values
  function clean(key, v) {
    if (SECRET.test(key)) throw Error("Preferences never store secrets (" + key + ").");
    if (key.startsWith("butter.")) {
      if (!/^butter\.[a-z][A-Za-z0-9]*$/.test(key) || typeof v !== "boolean") throw Error("Butter preferences need a feature key and a boolean.");
      return v;
    }
    if (!(key in DEFAULTS)) return v; // Keys other modules add are stored as given (JSON values).
    const d = DEFAULTS[key];
    if (typeof d === "boolean") return v === true || v === "true" || v === 1;
    if (typeof d === "number") {
      const n = Number(v), [lo, hi] = RANGES[key] || [-Infinity, Infinity];
      if (!Number.isFinite(n)) throw Error("Enter a number for " + key + ".");
      if (key === "schematic.visibleGrid" && n <= 0) return 0;
      return Math.min(hi, Math.max(lo, n));
    }
    const s = String(v ?? "");
    if (CHOICES[key] && !CHOICES[key].includes(s)) throw Error(key + " must be one of " + CHOICES[key].join(", ") + ".");
    return s;
  }
  const json = v => { try { return JSON.parse(JSON.stringify(v)); } catch { return undefined; } };
  function get(key) {
    if (key == null) return {...DEFAULTS, ...values};
    return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : key.startsWith("butter.") ? GRADUATED.includes(key.slice(7)) : DEFAULTS[key];
  }
  const changed = () => ({...values});
  function persist() {
    if (!Object.keys(values).length && !Object.keys(foreign).length) storage?.removeItem?.(STORE);
    else storage?.setItem(STORE, JSON.stringify({format: FORMAT, version: VERSION, values: {...foreign, ...values}}));
  }
  function save() {
    const span = storage && globalThis.WaffleDiagnostics?.performance?.begin("settings","save");
    try { if (span) span.run(persist); else persist(); } catch {}
  }
  function emit(key, value, old) { for (const l of [...listeners]) if (!l.prefix || key.startsWith(l.prefix)) try { l.fn({key, value, old}); } catch (e) { globalThis.console?.warn?.(e); } }
  function set(key, value) {
    if (key && typeof key === "object") { for (const [k, v] of Object.entries(key)) set(k, v); return get(); }
    if (typeof key !== "string" || !key) throw Error("A preference needs a key.");
    const v = clean(key, json(value)), old = get(key);
    if (JSON.stringify(v) === JSON.stringify(old) && !(key in foreign)) return v;
    delete foreign[key];
    if (key in DEFAULTS && JSON.stringify(v) === JSON.stringify(DEFAULTS[key])) delete values[key]; else values[key] = v;
    save(); emit(key, v, old);
    return v;
  }
  function reset(keys) {
    for (const k of keys || Object.keys(values)) if (k in values) { const old = values[k]; delete values[k]; save(); emit(k, get(k), old); }
  }
  function on(prefix, fn) {
    const l = typeof prefix === "function" ? {fn: prefix, prefix: ""} : {fn, prefix: String(prefix || "")};
    listeners.add(l);
    return () => listeners.delete(l);
  }
  // Older keys this object replaces. Read once, when no prefs object exists yet.
  function migrate() {
    const out = {};
    try {
      const snap = JSON.parse(storage?.getItem("atrium.snap.v1") || "null");
      if (snap && typeof snap === "object") {
        if (typeof snap.grid === "boolean") out["pcb.snapGrid"] = snap.grid;
        if (typeof snap.objects === "boolean") out["pcb.snapObjects"] = snap.objects;
        if (typeof snap.radius === "number") out["pcb.snapRadius"] = snap.radius;
      }
    } catch {}
    return out;
  }
  function load() {
    const raw = globalThis.WafflePref.envelope(storage);
    const own = raw?.format === FORMAT && raw.values && typeof raw.values === "object";
    // A store WafflePref (theme.js) wrote before this file loaded still takes the migration.
    const input = own ? (raw.migrate ? {...migrate(), ...raw.values} : raw.values) : raw ? {} : migrate();
    values = {}; foreign = {};
    for (const [k, v] of Object.entries(input)) try { if (SECRET.test(k)) continue; const c = clean(k, v); if (!(k in DEFAULTS) || JSON.stringify(c) !== JSON.stringify(DEFAULTS[k])) values[k] = c; } catch { if (own) foreign[k] = v; }
    // Schematic placement kept auto-increment in its own key ("atrium-sch-place"); it moves here
    // once (the key keeps the increment step).
    let moved = false;
    try {
      const sp = JSON.parse(storage?.getItem(SCH_PLACE) || "null");
      if (sp && typeof sp.autoIncrement === "boolean") {
        if (!("general.autoIncrement" in values) && sp.autoIncrement !== DEFAULTS["general.autoIncrement"]) values["general.autoIncrement"] = sp.autoIncrement;
        delete sp.autoIncrement; storage.setItem(SCH_PLACE, JSON.stringify(sp)); moved = true;
      }
    } catch {}
    if ((!raw || raw.migrate || moved) && (Object.keys(values).length || raw)) save();
  }
  function exportJSON() {
    const out = {format: FORMAT, version: VERSION, values: {}};
    for (const [k, v] of Object.entries(values)) if (!SECRET.test(k)) out.values[k] = v;
    try { const t = globalThis.WaffleTheme?.get?.(); if (t) out.appearance = t; } catch {}
    return JSON.stringify(out, null, 2);
  }
  function importJSON(text, {allow = []} = {}) {
    let data;
    try { data = typeof text === "string" ? JSON.parse(text) : text; } catch { throw Error("This file is not valid JSON."); }
    if (!data || data.format !== FORMAT || typeof data.values !== "object") throw Error("This is not a Waffle preferences file.");
    if (data.version > VERSION) throw Error("These preferences come from a newer Waffle.");
    const skipped = [], held = [];
    for (const [k, v] of Object.entries(data.values)) { if (SECRET.test(k)) { skipped.push(k); continue; } if (heldBack(k, v, allow)) { held.push(k); continue; } try { set(k, v); } catch { skipped.push(k); } }
    if (data.appearance && globalThis.WaffleTheme?.importJSON) try { WaffleTheme.importJSON(JSON.stringify(data.appearance)); } catch { skipped.push("appearance"); }
    return {skipped, held};
  }
  // Defaults for a sheet the user adds (editor Add schematic sheet / Add PCB layout) or a template
  // builds; `prefs` is a changed() snapshot (WaffleTemplates ctx.prefs), else the live preferences.
  function sheetDefaults(doc, prefs = values) {
    if (!doc) return doc;
    if (doc.kind === "pcb") { if (prefs["pcb.grid"]) doc.grid = prefs["pcb.grid"]; return doc; }
    if (prefs["schematic.grid"]) doc.grid = prefs["schematic.grid"];
    if (prefs["schematic.visibleGrid"] > 0) doc.visibleGrid = prefs["schematic.visibleGrid"];
    if (prefs["schematic.visibleGridStyle"] === "dots") doc.visibleGridStyle = "dots";
    if (prefs["schematic.electricalGrid"]) doc.electricalGrid = prefs["schematic.electricalGrid"];
    if (prefs["schematic.electricalGridOn"] === false) doc.electricalGridOn = false;
    const s = {};
    if (prefs["schematic.sheetSize"]) s.size = prefs["schematic.sheetSize"];
    if (prefs["schematic.orientation"] === "portrait") s.orientation = "portrait";
    if (prefs["schematic.titleBlock"]) s.titleBlock = prefs["schematic.titleBlock"];
    if (prefs["schematic.hopOvers"] && doc.kind === "schematic") doc.hopOvers = true;
    if (Object.keys(s).length) doc.sheet = {...(doc.sheet || {}), ...s};
    return doc;
  }

  // ------------------------------------------------------------------ live settings
  const host = () => globalThis.WaffleNavHost;
  const SNAP = {"pcb.snapGrid": "grid", "pcb.snapObjects": "objects", "pcb.snapRadius": "radius"};
  function apply(key, value) {
    if (key === "general.autosave" || key === "general.autosaveMinutes") {
      const active = host();
      active?.folderProject?.()?.configureDrafts?.();
      globalThis.WaffleForeignDrafts?.configure(active);
    }
    if (SNAP[key]) { try { globalThis.WafflePCBEdit?.setSnap?.(SNAP[key], value); host()?.redraw?.(); } catch {} return; }
    if (LIVE.test(key)) host()?.setPref?.(key, value);
    if (key === "schematic.singleNegation") globalThis.WaffleSchAppearance?.singleNegation?.(value, true); // redraws
    if (key === "schematic.convertSpecialStrings") { globalThis.WaffleSchAppearance?.convertSpecialStrings?.(value); globalThis.WaffleNavHost?.redraw?.(true); }
  }
  // Editor state a preference drives directly (WaffleNavHost.setPref); the menu toggles for the
  // same state write back through WafflePref.set, so both stay in step.
  const LIVE = /^(pcb\.(rerouteOnDrag|smartGuides|hud|designatorsFollow|trackWidth|showRatsnest)|schematic\.hopOvers|routing\.liveReturnPath)$/;
  // Where each preference is read. tests/prefs-wiring.cjs checks every key a page shows is listed
  // here and that each file named reads that key; "prefs.js" readers are checked by behaviour.
  const RP = "shell/prefs-theme-i18n/prefs.js", RF = "packages/pcb-routing/route-feel.js", RA = Object.freeze(["kernel/runtime/adaptive.js"]);
  const READERS = Object.freeze({
    "general.units": ["shell/workbench/editor.js", "packages/editor-tools/templates.js"], "general.autosave": ["shell/project-io-staging/autosave.js", "shell/project-io-staging/folder-drafts.js"], "general.autosaveMinutes": ["shell/project-io-staging/folder-drafts.js"],
    "general.autoIncrement": ["packages/schematic-authoring/sch-place.js", "shell/workbench/editor.js"], "general.startPage": [RP], "general.language": ["shell/prefs-theme-i18n/i18n.js"],
    "schematic.grid": [RP], "schematic.visibleGrid": [RP], "schematic.visibleGridStyle": [RP], "schematic.electricalGrid": [RP], "schematic.electricalGridOn": [RP], "schematic.autoJunctions": [RP, "packages/schematic-authoring/wire-edit.js"], "schematic.autoSplitWire": ["packages/schematic-authoring/wire-edit.js"], "schematic.hopOvers": [RP, "shell/workbench/editor.js"], "schematic.convertSpecialStrings": ["packages/schematic-authoring/sch-appearance.js"],
    "schematic.sheetSize": [RP], "schematic.orientation": [RP], "schematic.titleBlock": [RP],
    "schematic.afterUpdatePcb": ["packages/eco-netlist/eco.js"], "schematic.singleNegation": ["packages/schematic-authoring/sch-appearance.js"],
    "pcb.grid": [RP], "pcb.snapGrid": [RP], "pcb.snapObjects": [RP, "packages/pcb-editing/pcb-edit.js"], "pcb.snapRadius": [RP],
    "pcb.rerouteOnDrag": ["shell/workbench/editor.js"], "pcb.smartGuides": ["shell/workbench/editor.js"], "pcb.hud": ["shell/workbench/editor.js"], "pcb.showRatsnest": ["shell/workbench/editor.js"], "pcb.designatorsFollow": ["shell/workbench/editor.js"],
    "pcb.trackWidth": ["packages/pcb-routing/router.js", "shell/workbench/editor.js"], "pcb.viaDiameter": ["packages/pcb-routing/router.js"], "pcb.viaDrill": ["packages/pcb-routing/router.js"], "pcb.importRules": ["packages/translator-worker/import-rules.js"],
    "pcb.livePours": ["packages/pcb-pours/polygon-pour.js"], "pcb.livePourDrag": ["packages/pcb-pours/polygon-pour.js"],
    "routing.spaceCyclesCorner": [RF], "routing.padEntry": [RF], "routing.snapLabels": [RF], "routing.cornerGlyph": [RF],
    "routing.cornerStyle": [RF], "routing.conflictMode": [RF], "routing.glossEffort": [RF], "routing.pushVias": [RF], "routing.neckDown": [RF], "routing.jitterTolerance": [RF], "routing.liveReturnPath": [RF, "packages/si/return-path.js"],
    "routing.dragReroute": ["packages/pcb-routing/drag-reroute.js"], "routing.dragRerouteCap": ["packages/pcb-routing/drag-reroute.js"], "routing.dragRerouteDepth": ["packages/pcb-routing/drag-reroute.js"],
    "checks.courtyard": ["packages/drc/rules.js"], "library.starterInNewProjects": ["shell/workbench/start-page.js"], "general.layoutByKind": ["shell/workbench/dock.js"], "keyboard.peekCheatsheet": ["packages/onboarding-compat/vscode-keys.js"],
    "adaptive.enabled": RA, "adaptive.timing": RA, "adaptive.prewarm": RA, "adaptive.suppression": RA, "adaptive.namingPrior": RA, "adaptive.contextualSearch": RA
  });
  // Auto-junctions: delegates to the single WaffleWireEdit owner.
  function junctions(doc, wire, opts = {}) {
    if (!get("schematic.autoJunctions") && !opts.force) return [];
    return globalThis.WaffleWireEdit?.autoJunctions ? WaffleWireEdit.autoJunctions(doc, wire, {...opts, force: true}) : [];
  }
  on(e => apply(e.key, e.value));
  // Dynamic re-route on drag: Off here and the PCB page's (and the menu's) re-route toggle are the same switch.
  on("routing.dragReroute", e => { const v = e.value !== "off"; if (get("pcb.rerouteOnDrag") !== v) set("pcb.rerouteOnDrag", v); });
  on("pcb.rerouteOnDrag", e => { const m = get("routing.dragReroute"); if (!e.value && m !== "off") set("routing.dragReroute", "off"); else if (e.value && m === "off") set("routing.dragReroute", "on"); });
  // i18n: switch the locale live; text already on screen in other modules follows on its next render.
  on("general.language", e => { globalThis.WaffleI18n?.setLocale?.(e.value).then(() => { if (dialog?.open) status("Language changed. Some text changes the next time it is shown; restart Waffle to switch everything."); }, err => { if (dialog?.open) status(err.message, true); }); });

  // ------------------------------------------------------------------ pages
  const pages = [];
  // Older routes lead to their section on the parent page.
  const parents = {search:"keyboard", "route-suggestions":"routing", clipboard:"general", history:"general",
    energy:"display", "external-tools":"extensions", "extension-dev":"extensions"};
  const childPages = id => pages.filter(p => parents[p.id] === id);
  const catalog = () => pages.filter(p => !Object.hasOwn(parents, p.id));
  const titleText = p => (p.title + " " + p.keywords).toLowerCase();
  const sections = [
    ["App", {general:"settings", appearance:"layers", display:"drawing", keyboard:"command", mouse:"pan", toolbars:"select"}],
    ["Design", {schematic:"schematic", pcb:"board", routing:"route", checks:"select", insights:"chip", library:"book"}],
    ["Connect", {extensions:"chip", collaboration:"comment"}],
    ["Advanced", {}]
  ];
  function registerPage(spec) {
    if (!spec?.id || typeof spec.render !== "function") throw Error("A preferences page needs an id and render().");
    const i = pages.findIndex(p => p.id === spec.id), page = {order: 100, keywords: "", ...spec};
    if (i >= 0) pages[i] = page; else pages.push(page);
    pages.sort((a, b) => a.order - b.order);
    return {dispose() { const k = pages.indexOf(page); if (k >= 0) pages.splice(k, 1); }};
  }
  function resetPage(page) {
    if (!page) return;
    const parts = [page, ...childPages(page.id)];
    reset(Object.keys(values).filter(key => {
      if (key === "general.efficiency") return page.id === "display";
      return parts.some(p => p.resetKeys?.includes(key) ?? key.startsWith(p.id + "."));
    }));
    if (page.id === "appearance") globalThis.WaffleTheme?.reset?.();
    if (page.id === "keyboard") globalThis.WaffleKeymap?.setPreset?.("altium");
  }
  const doc = globalThis.document;
  function el(tag, cls, text) { return WaffleNavCommon.classedElement(doc, tag, cls, text); }
  function button(text, fn, cls, title, variant) { const b = el("button", cls ? "ui-button " + cls : "ui-button", text); b.type = "button"; b.onclick = fn; if (title) b.title = title; if (variant) b.dataset.variant = variant; return b; }
  const act = a => { close(); setTimeout(() => host()?.act?.(a), 0); };
  const icon = name => WaffleNavCommon.icon(name);
  // Rows and groups are the library's settings parts (docs/ui-library.md › Settings rows). The kit is loaded before
  // the window opens (open()), so pages build with it synchronously.
  const kit = () => globalThis.WaffleUIKit;
  let uid = 0;
  // One settings row a page builds: caption, help and control, found by the search; o passes K.settingRow's options.
  /** @param {{help?:string, search?:string, id?:string, [option:string]:any}} [options] */
  function setting(container, caption, control, options = {}) {
    const {help, search, id, ...o} = options;
    const r = kit().settingRow(caption, control, {id, help, ...o});
    // The .prf-* names mark Preferences rows for the search, the tests and the caption's cap-height rule (controls.css),
    // as rows other modules still build by hand carry them.
    r.classList.add("prf-row");
    for (const part of ["label", "help", "control"]) r.querySelector(".ui-settings-" + part)?.classList.add("prf-" + part);
    r.dataset.search = (search ?? caption + " " + (help || "")).toLowerCase();
    const h = help && r.querySelector(".ui-settings-help");
    if (h) { h.id = (id || "prf-row-" + ++uid) + "-help"; r.querySelector(".ui-settings-control :is(input,select,button)")?.setAttribute("aria-describedby", h.id); }
    container.append(r);
    return r;
  }
  // A row whose one control is a button. A button whose label does not name its object (Open, Import…) is named with
  // the row's caption too ("Open Extensions"), as several sit on one page.
  /** @param {{help?:string, search?:string, named?:boolean}} [options] */
  function actionRow(container, caption, label, run, options = {}) {
    const {help, search, named} = options, b = kit().button(label, {run}), r = setting(container, caption, b, {help, search});
    if (named) {
      const name = r.querySelector(".ui-settings-label");
      b.id = "prf-action-" + ++uid; name.id = b.id + "-caption";
      b.setAttribute("aria-labelledby", b.id + " " + name.id);
    }
    return r;
  }
  // Preference rows: [key, label, help?, {options, unit, step, keywords}]; returns the input.
  function row(container, key, label, help, o = {}) {
    const K = kit(), d = DEFAULTS[key], id = "prf-" + key.replace(/\W/g, "-");
    let input, control;
    if (typeof d === "boolean") {
      control = K.switchRow(label, {checked: !!get(key), hideLabel: true});
      input = control.querySelector("input");
      input.addEventListener("change", () => { commit(key, input.checked, input); input.checked = !!get(key); });
    } else if (o.options) {
      input = control = K.select(o.options, {value: get(key)});
      input.addEventListener("change", () => commit(key, typeof d === "number" ? +input.value : input.value, input));
    } else {
      // A plain number field: the shown page adopts it as a stepper with its unit inside (prefs-controls.js).
      input = el("input", "ui-field"); input.type = "number"; input.step = String(o.step || "any"); const r = RANGES[key]; if (r) { input.min = String(r[0]); input.max = String(r[1]); }
      if (o.unit === "mm" || o.unit === "%") input.dataset.numericUnit = o.unit;
      input.dataset.increment = String(o.unit === "mm" ? .01 : 1); input.dataset.defaultValue = String(d);
      input.value = String(get(key));
      input.addEventListener("change", () => { commit(key, input.value, input); input.value = String(get(key)); });
      control = o.unit ? [input, el("span", "ui-field-unit prf-unit", o.unit)] : input;
    }
    input.id = id;
    const r = setting(container, label, control, {id, help, search: label + " " + (help || "") + " " + key + " " + (o.keywords || ""),
      modified: get(key) !== d, onReset() {
        reset([key]);
        if (input.type === "checkbox") input.checked = !!get(key); else input.value = String(get(key));
        r.setModified(false); input.focus();
      }});
    r.querySelector(".ui-settings-reset").setAttribute("aria-label", "Reset " + label + " to default");
    input.addEventListener("change", () => r.setModified(get(key) !== d));
    return input;
  }
  function commit(key, value, input) {
    try { set(key, value); status(""); delete input.dataset.editRejected; } catch (e) { status(e.message, true); input.dataset.editRejected = ""; }
  }
  // A group: its heading names the section; actions are quiet small buttons on the heading row, note its intro.
  // A group without a title is the only one under a heading that already names it (a tab).
  /** @param {{actions?:HTMLElement[], note?:string}} [options] */
  function group(container, title, options = {}) {
    const {actions, note} = options, section = kit().settingGroup(title || "", {actions, note}), heading = section.querySelector(".ui-settings-group-title");
    if (title) { heading.id = "prf-group-" + ++uid; section.setAttribute("aria-labelledby", heading.id); }
    else heading.remove();
    container.append(section);
    return section;
  }
  // A heading-row action: a quiet small button.
  const headAction = (label, run, title) => kit().button(label, {variant: "quiet", size: "sm", run, title});
  // Destinations: one row each, its caption naming the window and an Open button.
  function links(container, items) {
    for (const [caption, action, help] of items) actionRow(container, caption, "Open", () => act(action), {help, named: true});
  }

  registerPage({id: "general", title: "General", order: 0, keywords: "units startup autosave increment start page", render(c) {
    const g = group(c, "Startup and units");
    // i18n: Language (WaffleI18n.available() lists app/locales; "system" follows the OS languages).
    const langs = (globalThis.WaffleI18n?.available?.() || [{id: "en", name: "English", native: "English"}]).map(l => [l.id, l.native && l.native !== l.name ? l.native + " – " + l.name : l.name]);
    row(g, "general.language", "Language", "Restart Waffle to apply the language everywhere.", {options: [["system", "System default"], ...langs], keywords: "language locale translation i18n"});
    row(g, "general.startPage", "Show the start page", "Auto opens it when no project is open.", {options: [["auto", "Auto: when no project is open"], ["always", "Always at launch"], ["never", "Never"]]});
    row(g, "general.units", "Units for new projects", "Switch units on the canvas.", {options: [["mm", "Millimetres (mm)"], ["mil", "Mils (mil)"]]});
    const e = group(c, "Editing");
    row(e, "general.autoIncrement", "Auto-increment designators and labels when placing repeatedly");
    row(e, "general.autosave", "Autosave recovery snapshots while editing", "Keep a private recovery draft between saves.");
    row(e, "general.autosaveMinutes", "Autosave interval", "Time between recovery drafts after the first draft.", {unit: "min", step: 1});
    const w = group(c, "Workspace");
    row(w, "general.layoutByKind", "Switch the workspace layout by document kind", "Keep separate panel layouts for sheets and boards.");
    const file = el("input"); file.type = "file"; file.accept = "application/json,.json"; file.hidden = true;
    file.onchange = () => {
      const f = file.files?.[0]; file.value = "";
      if (f) importSettingsFile(f, message => { render(); status(message); })
        .then(keys => { if (keys.length) render(); }).catch(e => status(e.message, true));
    };
    const s = group(c, "Settings sync", {note: "Transfer preferences, shortcuts and layouts without secrets.",
      actions: [headAction("Export all settings…", exportAll), headAction("Import all settings…", () => file.click())]});
    s.id = "prf-settings-sync"; s.dataset.search = "settings sync export import bundle all theme keymap layout backup transfer preferences shortcuts layouts without secrets";
    s.append(file);
    for (const x of extras.values()) x.render(s, api);
  }});
  registerPage({id: "schematic", title: "Schematic", order: 1, keywords: "grid junction sheet size template title block update pcb eco negation overline", render(c) {
    const general = group(c, "General");
    row(general, "schematic.singleNegation", "Single “\\” negation", "Draw \\RESET overlined without renaming the net.", {keywords: "overline active low bar backslash"});
    row(general, "schematic.convertSpecialStrings", "Convert special strings on canvas", "Display =Title, =Revision and sheet parameters live on the schematic.", {keywords: "special strings parameters title block"});
    const g = group(c, "New sheets");
    const milOpts = (list, key) => {
      const a = list.slice(), cur = key ? +get(key) : 0;
      if (cur > 0 && !a.some(v => Math.abs(v - cur) < 1e-9)) a.push(cur);
      return a.sort((x, y) => x - y).map(v => [v, Math.round(v / .0254 * 100) / 100 + " mil (" + +v.toFixed(3) + " mm)"]);
    };
    row(g, "schematic.grid", "Snap grid", null, {options: milOpts(globalThis.Waffle?.units?.presets?.("mil", "schematic") || [.254, 1.27, 2.54], "schematic.grid")});
    row(g, "schematic.visibleGrid", "Visible grid", null, {options: [[0, "Match snap grid"], ...milOpts([1.27, 2.54, 5.08], "schematic.visibleGrid")]});
    row(g, "schematic.visibleGridStyle", "Visible grid style", null, {options: [["lines", "Lines"], ["dots", "Dots"]]});
    row(g, "schematic.electricalGridOn", "Electrical grid", "Magnetically snap to pins and wire hotspots within the capture range.");
    row(g, "schematic.electricalGrid", "Electrical grid range", null, {options: milOpts([.508, 1.016, 2.032])});
    const sizes = globalThis.WaffleSchAppearance?.sheetSizes || [{name: "Altium A4"}, {name: "A4"}, {name: "A3"}, {name: "ANSI A"}, {name: "ANSI B"}];
    row(g, "schematic.sheetSize", "Sheet size", null, {options: sizes.map(s => [s.name, s.family && s.label && s.name.startsWith(s.family + " ") ? s.label + " (" + s.family + "® legacy size)" : s.name])});
    row(g, "schematic.orientation", "Orientation", null, {options: [["landscape", "Landscape"], ["portrait", "Portrait"]]});
    row(g, "schematic.titleBlock", "Title block template", null, {options: [["standard", "Standard"], ["ansi", "ANSI"], ["iso", "ISO 7200"], ["none", "None"]]});
    const w = group(c, "Wiring");
    row(w, "schematic.autoJunctions", "Place junctions automatically where wires form a T");
    row(w, "schematic.autoSplitWire", "Split wire when dropping a two-pin component on it");
    row(w, "schematic.hopOvers", "Hop-overs at unjoined wire crossings", "Applies to the open sheet and new sheets.");
    const u = group(c, "Update PCB");
    row(u, "schematic.afterUpdatePcb", "After update PCB", "Fit the board in view after updating it.", {options: [["show", "Show the board"], ["stay", "Stay on the schematic"]], keywords: "eco engineering change order update pcb document"});
  }});
  registerPage({id: "pcb", title: "PCB", order: 2, keywords: "grid snap reroute drag smart guides hud designators via track width import rules", render(c) {
    const g = group(c, "Grid and snap");
    row(g, "pcb.grid", "Snap grid for new boards", null, {unit: "mm", step: .005});
    row(g, "pcb.snapGrid", "Snap to grid");
    row(g, "pcb.snapObjects", "Snap to objects (pads, vias, track ends, outline)");
    row(g, "pcb.snapRadius", "Object snap distance", null, {unit: "px", step: 1});
    const m = group(c, "Interactive editing");
    row(m, "pcb.rerouteOnDrag", "Re-route connected tracks when dragging a component");
    row(m, "pcb.smartGuides", "Smart guides (alignment and spacing hints while moving)");
    row(m, "pcb.hud", "Heads-up display at the cursor");
    row(m, "pcb.showRatsnest", "Show connection lines (ratsnest)", "Toggle on the board."); // key help: prefs-controls.js
    row(m, "pcb.designatorsFollow", "Designators follow moved and rotated parts");
    row(m, "pcb.livePours", "Repour polygons after each edit", "Repour the affected copper after each edit.",
      {options: [["live", "Automatically (live pours)"], ["manual", "Only with Repour"]], keywords: "polygon pour repour live copper fill plane dynamic shape"});
    row(m, "pcb.livePourDrag", "Polygon pours while dragging", "Large pours update when you drop the part.",
      {options: [["live", "Follow the part"], ["drop", "Repour on drop"]], keywords: "polygon pour drag realtime preview copper"});
    const r = group(c, "Routing defaults");
    row(r, "pcb.trackWidth", "Track width", "Used when no width rule applies.", {unit: "mm", step: .01});
    row(r, "pcb.viaDiameter", "Via diameter", null, {unit: "mm", step: .01});
    row(r, "pcb.viaDrill", "Via drill", null, {unit: "mm", step: .01});
    const i = group(c, "Imported boards");
    row(i, "pcb.importRules", "When importing a board with its own design rules", "Ask shows the rule choice in Messages after import.",
      {options: [["use", "Use the board's rules"], ["ask", "Ask"], ["keep", "Keep Waffle defaults"]], keywords: "import altium rules design rules source rules drc clearance"});
  }});
  registerPage({id: "routing", title: "Routing", order: 2.5, keywords: "route routing interactive corner style 45 90 arc any angle space shift+space altium pad entry snap glyph push shove drag reroute dynamic component", render: (c, api) => globalThis.WaffleRoutingPrefs(c, api)});
  registerPage({id: "appearance", title: "Appearance", order: 3, keywords: "theme dark light accent density font motion canvas colour color", render(c) {
    const T = globalThis.WaffleTheme, page = T?.appearancePage?.();
    if (page) {
      page.classList.add("prf-appearance"); c.append(page);
      // The gallery (theme-picker.js) has Import/Export theme, Customize… and the Color Theme picker.
      const bar = el("div", "prf-inline-actions");
      bar.append(button("Reset appearance", () => { T.reset(); status("Restored the default appearance."); }, null, "The Dark theme, theme accent, default density, font size, motion and canvas"));
      const vs = el("div", "prf-inline-actions"); vs.dataset.search = "vs code vscode theme import color theme json vsix";
      vs.append(button("Import VS Code theme…", () => vscode("themeDialog"), null, "Paste or open a VS Code colour theme (.json or .vsix), or try a built-in example"));
      c.append(bar, vs);
    }
  }});
  registerPage({id: "keyboard", title: "Keyboard", order: 4, keywords: "shortcuts keys bindings keymap preset", render(c) {
    // Key presets (docs/shortcuts.md); the start page has the same chooser.
    const K = globalThis.WaffleKeymap, pick = kit().select((K?.presets?.() || []).map(p => [p.id, p.title]), {value: K?.preset?.() || "altium"});
    pick.id = "prf-key-preset";
    pick.onchange = () => { try { K.setPreset(pick.value); status((K.presets().find(p => p.id === pick.value)?.title || pick.value) + " keys on."); } catch (e) { status(e.message, true); pick.value = K.preset(); } };
    setting(group(c, "Presets"), "Key preset", pick, {id: pick.id, help: "Changes defaults and keeps your custom shortcuts.", search: "key preset keymap vscode kicad allegro modern mac"});
    row(group(c, "Cheat sheet"), "keyboard.peekCheatsheet", "Peek the cheat sheet while holding the primary modifier", "Hold Command or Ctrl for about half a second.");
    const shortcuts = group(c, "Shortcuts");
    links(shortcuts, [["Keyboard shortcuts", "keyboard-shortcuts", "Rebind, import or export keyboard shortcuts."], ["Shortcut reference", "shortcuts", "Look up keys and command sequences."]]);
    actionRow(shortcuts, "VS Code keybindings", "Import…", () => vscode("keysDialog"), {help: "Review conflicts before assigning matching shortcuts.", search: "vs code vscode keybindings json import", named: true});
  }});
  registerPage({id: "extensions", title: "Extensions and tools", order: 5, keywords: "extensions plugins ai mcp assistant scripting", render(c) {
    links(group(c, "Integrations", {note: "API keys stay with each integration and never appear in a preferences export."}),
      [["Extensions", "extensions", "Install, enable and configure extensions."], ["AI integration", "mcp", "Connect an AI client through MCP or the built-in assistant."], ["Scripting console", "scripting-console"]]);
  }});
  registerPage({id: "search", title: "Quick Search", order: 4.5, keywords: "palette quick search aliases command shortcuts keyboard hotkeys quicklinks browser snippets clipboard templates",
    resetKeys: ["search.commandAliases", "search.quicklinks"], render(c) {
    const P = globalThis.WafflePalettePersonal;
    if (P) {P.renderPreferences(c,api); return;}
    const note = el("p","prf-note","Loading search preferences…");
    c.append(note);
    queueMicrotask(() => {
      if (!c.isConnected) return;
      c.setAttribute("aria-busy","true");
      globalThis.WaffleLazy.need("WafflePalettePersonal").then(personal => {
        if (c.isConnected) {
          personal.renderPreferences(c,api);
          prepareFields(c);
        }
      }, error => {note.textContent = error.message;}).finally(() => c.removeAttribute("aria-busy"));
    });
  }});
  registerPage({id: "library", title: "Library", order: 6, keywords: "library sources atrlib starter parts components", render(c) {
    const g = group(c, "Starter library");
    row(g, "library.starterInNewProjects", "Add the starter library to new projects", "Start with common electronic and mechanical parts.");
    actionRow(g, "This project", "Add starter library", addStarter, {search: "add starter library current project this project"});
    links(group(c, "Libraries"), [["Library sources (.atrlib)", "library-sources", "Library files this computer knows, with their paths."], ["Library panel", "library-panel"]]);
  }});
  async function addStarter() {
    try {
      const L = globalThis.WaffleLazy; if (!globalThis.WaffleStarterLibrary) await L.need("WaffleStarterLibrary");
      const h = host(), added = []; let n = 0;
      h.edit(() => { n = WaffleStarterLibrary.addTo(h.project(), added); }, undefined, [{library: added}]);
      status(n ? n + " starter parts added to the project library." : "This project already has the starter library.");
    } catch (e) { status(e.message, true); }
  }

  // ------------------------------------------------------------------ settings sync
  // One file with preferences, appearance, key map and panel layout. Nothing that looks like a
  // credential is written or read: keys named like one are dropped at every depth, and so are
  // string values shaped like common API keys.
  const BUNDLE = "atrium-settings";
  const LAYOUT = {collapsedSections: "atrium.collapsed-sections", collapsedPanels: "atrium.collapsed-panels", pcbView: "atrium.pcbView.v1"};
  const extras = new Map();   // extend(): tools' own keys (prefs-storage.js)
  function extend(name, extra) {
    const fresh = !extras.has(name);
    extras.set(name, extra);
    if (dialog?.open) {
      const group = ui.main.querySelector("#prf-settings-sync");
      if (fresh && group) extra.render(group, api);
      if (ui.search.value.trim()) render(true);
    }
    return extras;
  }
  const SECRET_KEY = /(api.?key|secret|password|passwd|credential|bearer|^auth|token$)/i, SECRET_VALUE = /^(sk-|ghp_|gho_|github_pat_|xox[abp]-|AIza|Bearer\s)/;
  function scrub(v, path = "", dropped = []) {
    if (Array.isArray(v)) return v.map((x, i) => scrub(x, path + "[" + i + "]", dropped));
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, x] of Object.entries(v)) { if (SECRET_KEY.test(k) || typeof x === "string" && SECRET_VALUE.test(x)) { dropped.push(path + k); continue; } out[k] = scrub(x, path + k + ".", dropped); }
      return out;
    }
    return v;
  }
  function exportSettings() {
    const out = {format: BUNDLE, version: 1, prefs: JSON.parse(exportJSON()).values};
    try { const T = globalThis.WaffleTheme; if (T) out.theme = JSON.parse(T.exportJSON()); } catch {}
    try { const K = globalThis.WaffleKeymap; if (K) out.keymap = JSON.parse(K.exportJSON()); } catch {}
    const layout = {};
    for (const [k, key] of Object.entries(LAYOUT)) try { const t = storage?.getItem(key); if (t) layout[k] = JSON.parse(t); } catch {}
    out.layout = layout;
    for (const [n, x] of extras) out[n] = x.collect();
    return JSON.stringify(scrub(out), null, 2);
  }
  function importSettings(text, {allow = []} = {}) {
    let data;
    try { data = typeof text === "string" ? JSON.parse(text) : text; } catch { throw Error("This file is not valid JSON."); }
    // A preferences-only file (waffle-preferences.json, from older versions) imports too.
    if (data?.format === FORMAT && data.values && typeof data.values === "object") { const r = importJSON(data, {allow}); return {applied: ["preferences"], skipped: r.skipped, notes: [], held: r.held}; }
    if (!data || data.format !== BUNDLE) throw Error("This is not a Waffle settings file.");
    if (data.version > 1) throw Error("These settings come from a newer Waffle.");
    const dropped = []; data = scrub(data, "", dropped);
    const applied = [], skipped = dropped.slice(), notes = [], held = [];
    if (data.prefs && typeof data.prefs === "object") {
      for (const [k, v] of Object.entries(data.prefs)) { if (heldBack(k, v, allow)) { held.push(k); continue; } try { set(k, v); } catch { skipped.push(k); } }
      applied.push("preferences");
    }
    if (data.theme) try { globalThis.WaffleTheme.importJSON(JSON.stringify(data.theme)); applied.push("appearance"); } catch (e) { skipped.push("appearance (" + e.message + ")"); }
    if (data.keymap) try { const p = globalThis.WaffleKeymap.importJSON(data.keymap); applied.push("key map"); if (p?.length) skipped.push(...p); } catch (e) { skipped.push("key map (" + e.message + ")"); }
    if (data.layout && typeof data.layout === "object") {
      let n = 0;
      for (const [k, key] of Object.entries(LAYOUT)) if (k in data.layout) try { storage?.setItem(key, JSON.stringify(data.layout[k])); n++; } catch {}
      const V = globalThis.WafflePCBAppearance, view = data.layout.pcbView;
      if (V && view && typeof view === "object") try {
        V.reset();
        for (const [l, c] of Object.entries(view.colors || {})) V.setColor(l, c);
        for (const [k, c] of Object.entries(view.system || {})) V.setSystem(k, c);
        for (const [k, o] of Object.entries(view.opacity || {})) V.setOpacity(k, o);
      } catch {}
      if (n) { applied.push("panel layout"); notes.push("Collapsed panels and sections apply the next time Waffle starts."); }
    }
    for (const [n, x] of extras) if (data[n]) applied.push(...x.restore(data[n], skipped));
    return {applied, skipped, notes, held};
  }
  // Preferences › General › Settings sync, and the command palette.
  function exportAll() {
    return WaffleLazy.need("WafflePrefsControls")
      .then(controls => controls.exportSettingsFile(exportSettings(), {host:host(), status}))
      .catch(e => host()?.info?.(e.message));
  }
  async function importSettingsFile(file, report) {
    const controls = await WaffleLazy.need("WafflePrefsControls");
    return controls.importSettingsFile(file, {importSettings, guarded:GUARDED, set, report});
  }
  async function importAll() {
    const h = host(), pick = globalThis.WaffleIO?.pickFile;
    if (!pick) { open("general"); return; }
    h?.info?.("Choose a Waffle settings file (.json)…");
    try {
      const f = await pick([".json"]); if (!f) return;
      const keys = await importSettingsFile(f, message => {
        h?.info?.(message);
        if (dialog?.open) { render(); status(message); }
      });
      if (keys.length && dialog?.open) render();
    } catch (e) { h?.info?.(e.message); }
  }
  // The VS Code theme and keybinding importer (vscode-theme.js) loads on first use.
  const vscode = (fn, ...args) => {
    const L = globalThis.WaffleLazy, ready = globalThis.WaffleVSCode ? Promise.resolve(globalThis.WaffleVSCode) : L ? L.need("WaffleVSCode") : Promise.reject(Error("The VS Code importer is not available."));
    return ready.then(V => V[fn](...args)).catch(e => { status(e.message, true); host()?.info?.(e.message); });
  };

  // ------------------------------------------------------------------ dialog
  let dialog = null, ui = null, current = "general", pendingPage = null, opening = 0;
  function status(text, error) { if (!ui) return; ui.status.textContent = text || ""; if (error) ui.status.dataset.tone = "danger"; else delete ui.status.dataset.tone; }
  function build() {
    const d = el("dialog", "work-dialog prf-dialog"); d.setAttribute("aria-labelledby", "prf-title");
    const head = el("header", "prf-window-head"), title = el("h2", "prf-title", "Preferences"); title.id = "prf-title";
    const dismiss = button("×", () => close(), "ui-close prf-close", "Close Preferences", "quiet");
    dismiss.setAttribute("aria-label", "Close Preferences");
    if (globalThis.WaffleKeymap?.mac) head.append(dismiss, title); else head.append(title, dismiss);
    const search = el("input", "prf-search ui-field");
    search.type = "search"; search.placeholder = "Search preferences"; search.setAttribute("aria-label", "Search preferences");
    const searchBox = WaffleUI.searchField(search); searchBox.classList.add("prf-search-box");
    const body = el("div", "prf-body"), nav = el("nav", "prf-nav"); nav.setAttribute("aria-label", "Preference pages");
    const list = el("ul", "prf-page-groups"); list.setAttribute("role", "list");
    const jump = el("select", "prf-page-select ui-field");
    jump.setAttribute("aria-label", "Preference page");
    const show = (id, event) => { pendingPage = null; current = id; render(false, event?.detail > 0); };
    jump.onchange = () => show(jump.value);
    const picker = el("label", "prf-page-picker ui-field-row"); picker.append(jump);
    nav.append(head, searchBox, list, picker);
    const main = el("div", "prf-page"); main.setAttribute("role", "region"); main.tabIndex = -1;
    body.append(nav, main);
    const st = el("p", "ui-status-line prf-status"); st.setAttribute("role", "status");
    d.append(body, st);
    WaffleShell.adoptDialog(d, {title, body:[body, st], modeless:true, defaultAction:false});
    d.addEventListener("close", () => discard(main.querySelector(".prf-page-body"))); // the next open builds it again
    d.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      event.preventDefault(); event.stopPropagation(); close();
    });
    search.addEventListener("input", () => { pendingPage = null; render(); });
    search.addEventListener("keydown", e => {
      if (e.key !== "ArrowDown") return;
      e.preventDefault();
      (jump.getClientRects?.()?.length ? jump : list.querySelector("button"))?.focus();
    });
    list.addEventListener("keydown", e => {
      const bs = [...list.querySelectorAll("button")], i = bs.indexOf(doc.activeElement);
      if (i < 0) return;
      const k = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (k) { e.preventDefault(); const b = bs[(i + k + bs.length) % bs.length]; b.focus(); b.click(); }
      else if (e.key === "Home" || e.key === "End") { e.preventDefault(); const b = bs[e.key === "Home" ? 0 : bs.length - 1]; b.focus(); b.click(); }
    });
    doc.body.append(d);
    dialog = d; ui = {search, searchBox, list, jump, main, status: st, show, head};
  }
  function loadWindowControls() {
    if (ui.controls) return;
    WaffleLazy.need("WafflePrefsControls").then(controls => {
      if (ui.controls) return;
      ui.controls = controls;
      controls.makeMovable(dialog, ui.head);
      if (dialog.open) controls.enhance(ui.main);
    }, error => status(error.message, true));
  }
  async function confirmRestore(p) {
    const controls = ui.controls || await WaffleLazy.need("WafflePrefsControls");
    if (!dialog.open || current !== p.id) return;
    const message = await controls.confirmDefaults(p.title);
    if (!message) return;
    resetPage(p); render(); status(message);
    ui.main.querySelector(".prf-restore-link")?.focus({preventScroll:true});
  }
  // Rows other modules still build by hand (.prf-row and its parts) take the library's settings classes, and their
  // checkboxes the switch face, before the page shows.
  const LEGACY = [[".prf-row", "ui-settings-row"], [".prf-label", "ui-settings-label"], [".prf-help", "ui-settings-help"],
    [".prf-control", "ui-settings-control"], [".prf-reset", "ui-settings-reset"]];
  function prepareFields(container) {
    for (const [selector, cls] of LEGACY) for (const node of container.querySelectorAll(selector)) node.classList.add(cls);
    for (const i of container.querySelectorAll('.prf-check>label>input[type=checkbox],.prf-appearance .thp-check>input[type=checkbox]')) {
      i.setAttribute("role", "switch");
      i.classList.replace("ui-checkbox", "ui-switch") || i.classList.add("ui-switch");
      i.parentElement.classList.replace("ui-checkbox-row", "ui-switch-row") || i.parentElement.classList.add("ui-switch-row");
    }
    ui.controls?.enhance(container);
  }
  const cleanups = new WeakMap();
  function mount(part, into) {
    try { cleanups.set(into, part.render(into, api)); }
    catch (e) { into.append(el("p", "prf-note", "This page failed to load: " + e.message)); }
  }
  function discard(body) {
    if (body) for (const node of [body, ...body.querySelectorAll(":scope > [data-prf-section]")]) {
      const stop = cleanups.get(node); cleanups.delete(node);
      try { if (typeof stop === "function") stop(); } catch (e) { globalThis.console?.warn?.(e); }
    }
  }
  function refreshSections(body, page, prepare = true) {
    const children = childPages(page.id);
    const mounted = new Map([...body.children].filter(node => node.dataset.prfSection).map(node => [node.dataset.prfSection,node]));
    const sections = children.map(child => {
      const existing = mounted.get(child.id);
      if (existing) { mounted.delete(child.id); return existing; }
      const section = el("div", "prf-page-section");
      section.dataset.prfSection = child.id;
      section.dataset.search = titleText(child);
      section.setAttribute("role", "group");
      section.setAttribute("aria-label", child.title);
      section.tabIndex = -1;
      mount(child, section);
      if (prepare) prepareFields(section);
      return section;
    });
    for (const obsolete of mounted.values()) { discard(obsolete); obsolete.remove(); }
    // Late modules can add sections without detaching any previously rendered editor.
    let next = null;
    for (const section of sections.reverse()) {
      if (!section.parentNode) body.insertBefore(section,next);
      next = section;
    }
  }
  // A search renders each page its title does not match on every keystroke: rows read state outside
  // preferences. Only the shown page gets its title row and field controls (finish).
  function pageBody(p) {
    const c = el("div", "prf-page-body");
    mount(p, c); refreshSections(c, p, false);
    return c;
  }
  // The page title row ends in its one page action, a quiet small button.
  function finish(c, p) {
    const head = el("div", "prf-content-head"), restore = headAction("Restore defaults…", () => confirmRestore(p));
    restore.classList.add("prf-restore-link");
    head.append(el("h3", "prf-page-title", p.title), restore);
    c.prepend(head); prepareFields(c);
  }
  function pageNavigation(list, shown) {
    const remaining = new Map(shown.map(({p}) => [p.id, p]));
    const addGroup = (title, entries) => {
      if (!entries.length) return;
      const group = el("li"), options = el("ul"); options.setAttribute("role", "list");
      group.append(el("div", "prf-nav-label", title), options);
      for (const [p, symbol] of entries) {
        const li = el("li"), item = button("", event => ui.show(p.id, event), "prf-nav-item", p.title, "quiet");
        item.append(icon(symbol), el("span", null, p.title));
        if (p.id === current) item.setAttribute("aria-current", "page");
        li.append(item); options.append(li);
      }
      list.append(group);
    };
    list.replaceChildren();
    for (const [title, items] of sections) {
      const entries = Object.entries(items).flatMap(([id, symbol]) => {
        const p = remaining.get(id); remaining.delete(id); return p ? [[p, symbol]] : [];
      });
      if (title === "Advanced") entries.push(...[...remaining.values()].map(p => [p, "settings"]));
      addGroup(title, entries);
    }
  }
  function render(refresh = false, fade = false) {
    const q = ui.search.value.trim().toLowerCase(), list = ui.list, main = ui.main;
    const navFocused = list.contains(doc.activeElement), shown = [], old = main.querySelector(".prf-page-body"), built = [];
    for (const p of catalog()) {
      const titleMatch = !q || titleText(p).includes(q);
      let c = refresh && main.dataset.shown === p.id ? old : null;
      if (c) refreshSections(c, p);
      if (!titleMatch) {
        if (!c) built.push(c = pageBody(p));
        if (![...c.querySelectorAll("[data-search]")].some(n => n.dataset.search.includes(q))) continue;
      }
      shown.push({p, c, titleMatch});
    }
    ui.searchBox.setCount?.(q ? String(shown.length) : null);
    if (!shown.some(x => x.p.id === current)) current = shown[0]?.p.id || current;
    pageNavigation(list, shown);
    const options = shown.map(({p}) => {
      const option = el("option", null, p.title); option.value = p.id; return option;
    });
    ui.jump.replaceChildren(...options);
    ui.jump.value = current;
    ui.jump.disabled = !shown.length;
    if (navFocused) list.querySelector('[aria-current="page"]')?.focus();
    const page = shown.find(x => x.p.id === current);
    // The shown page keeps the body it matched in; the others are released.
    const body = page && (page.c || pageBody(page.p));
    for (const c of [old, ...built]) if (c !== body) discard(c);
    if (!page) {
      main.removeAttribute("aria-label"); delete main.dataset.shown;
      const empty = el("div", "ui-empty"); empty.append(el("p", null, "No preferences match “" + ui.search.value + "”."));
      main.replaceChildren(empty); return;
    }
    if (body.parentNode !== main) {
      finish(body, page.p);
      main.setAttribute("aria-label", page.p.title);
      if (main.dataset.shown !== page.p.id) {
        main.dataset.shown = page.p.id; main.scrollTop = 0;
        if (fade) body.classList.add("prf-enter");
      }
      main.replaceChildren(body);
    }
    if (!page.titleMatch) {
      const matches = [...body.querySelectorAll("[data-search]")].filter(n => n.dataset.search.includes(q));
      for (const n of body.querySelectorAll("[data-search],.ui-settings-group")) n.hidden = !matches.some(match => n.contains(match) || match.contains(n));
    }
  }
  function selectPage(page) {
    const parent = Object.hasOwn(parents, page) ? parents[page] : page;
    if (catalog().some(p => p.id === parent)) current = parent;
  }
  function focusSection(page) {
    if (!Object.hasOwn(parents, page)) return false;
    const section = ui.main.querySelector('[data-prf-section="' + page + '"]');
    if (!section) return false;
    (section.querySelector("select:not([disabled]), input:not([disabled]):not([type=hidden]), button:not([disabled])") || section).focus();
    return true;
  }
  function open(page) {
    if (!doc?.body) return null;
    // The kit is prefetched at startup; a window opened before it arrives opens when it does.
    if (!kit()) { globalThis.WaffleLazy.need("WaffleUIKit").then(() => open(page), e => host()?.info?.(e.message)); return null; }
    if (!dialog) build();
    loadWindowControls();
    const request = ++opening; pendingPage = page;
    if (page) { ui.search.value = ""; selectPage(page); }
    render(); status("");
    if (!dialog.open) {
      const from = doc.activeElement;
      ui.opener = from?.closest(".work-menu")?.querySelector("summary") || from;
      dialog.show();
    }
    const pagePicker = ui.jump.getClientRects?.()?.length ? ui.jump : ui.list.querySelector('[aria-current="page"]');
    const focusedSection = focusSection(page);
    if (!focusedSection) (page ? pagePicker : ui.search)?.focus();
    const waitingForSection = !focusedSection && Object.hasOwn(parents,page);
    const initialFocus = doc.activeElement;
    const L = globalThis.WaffleLazy;
    const modules = ["WaffleCanvasGPUPref", "WaffleExtensionDev", "WaffleCollabPresence", "WaffleCamera",
      "WaffleChecks", "WaffleInsightsUI", "WaffleExternalTools", "WaffleClipHistory", "WaffleHistoryPanel", "WaffleRouteSuggest", "WaffleAdaptivePrefs"];
    if (page === "search") modules.push("WafflePalettePersonal");
    const missing = modules.filter(name => !globalThis[name]);
    if (missing.length && L) Promise.allSettled(missing.map(name => L.need(name))).then(() => {
      if (!dialog.open || request !== opening) return;
      const requested = pendingPage;
      const restoreSectionFocus = requested && waitingForSection && doc.activeElement === initialFocus;
      if (requested) selectPage(requested);
      pendingPage = null;
      render(true);
      if (restoreSectionFocus) focusSection(requested);
    });
    return dialog;
  }
  function close() {
    if (!dialog?.open) return;
    const restore = dialog.contains(doc.activeElement), from = ui.opener;
    dialog.close();
    if (restore) (from?.isConnected && from !== doc.body && from.getClientRects?.()?.length ? from : host()?.canvas?.())?.focus({preventScroll:true});
  }

  // ------------------------------------------------------------------ start page
  function openStartPage(o = {}) {
    return globalThis.WaffleLazy.need("WaffleStartPage").then(S => o.launch ? S.launch() : S.open(o)).catch(e => host()?.info?.(e.message));
  }
  // File › New from template…: the start page on its templates.
  function newProject() { openStartPage({focus: "templates"}); return true; }

  // ------------------------------------------------------------------ boot
  const api = {get, set, on, reset, changed, row, group, links, setting, actionRow, headAction, kit, el, button, act};
  load();
  globalThis.WaffleLabs?.bind(api);
  function syncDropPreference() {
    const enabled=get("butter.drop")===true;
    globalThis.WaffleHost?.butterDropEnabled?.(enabled);
    if (enabled) globalThis.WaffleLazy?.need("WaffleDropEditor").catch(error=>globalThis.console?.warn?.(error));
  }
  on("butter.drop",syncDropPreference);
  syncDropPreference();
  const bootButter = () => globalThis.WaffleLazy?.need("WaffleButterEditor").catch(error => globalThis.console?.warn?.(error));
  on("butter.", ({value}) => {if (value === true) bootButter();});
  if ([...Object.keys(values), ...GRADUATED.map(feature => "butter." + feature)].some(key => key.startsWith("butter.") && get(key) === true)) bootButter();
  try { const L = globalThis.WaffleLazy; L.register("WaffleVSCode", {scripts: ["packages/onboarding-compat/vscode-theme.js"]}); L.register("WafflePrefsStorage", {scripts: ["shell/prefs-theme-i18n/prefs-storage.js"]}); L.need("WafflePrefsStorage").catch(() => {}); } catch {}
  if (doc) {
    const ready = () => {
      const h = host();
      for (const k in values) if (k !== "schematic.hopOvers" && LIVE.test(k)) apply(k, values[k]);
      for (const k of Object.keys(SNAP)) if (k in values && globalThis.WafflePCBEdit?.snapPrefs?.[SNAP[k]] !== values[k]) apply(k, values[k]);
      const K = globalThis.WaffleKeymap;
      const add = (id, title, run, defaultKeys) => {
        if (id === "preferences") h?.registerAction?.("preferences-page", run);
        else h?.registerAction?.(id, run);
        try { if (!K?.command?.(id)) K?.registerCommand?.({id, title, run, defaultKeys, category: "File"}); } catch {}
      };
      add("preferences", "Preferences…", () => open(), ["Mod+,", "T P"]);
      add("start-page", "Start page", () => openStartPage());
      add("new-from-template", "New project from template…", newProject);
      add("import-vscode-theme", "Import VS Code theme…", () => vscode("themeDialog"));
      add("import-vscode-keybindings", "Import VS Code keybindings…", () => vscode("keysDialog"));
      add("export-settings", "Export settings…", exportAll);
      add("import-settings", "Import settings…", () => { importAll(); });
      globalThis.WaffleNavCommon?.menuItem("file", "new-from-template", "New from template…", {after: "new"});
      globalThis.WaffleAutosave?.launchHome?.(() => openStartPage({launch:true}));
    };
    if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", ready, {once: true}); else ready();
  }
  return Object.freeze({STORE, FORMAT, VERSION, DEFAULTS, READERS, GUARDED, GRADUATED, get, set, on, reset, changed, exportJSON, importJSON, sheetDefaults, registerPage,
    junctions, exportSettings, importSettings, scrub, extend,
    pages: () => catalog().map(p => ({id: p.id, title: p.title})), open, close, openStartPage, newProject,
    // Tests: reload from storage.
    reload: load});
})();

globalThis.WaffleExternalTools?.prefsPage?.(WafflePrefs);
