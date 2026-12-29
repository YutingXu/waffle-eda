"use strict";
// WaffleWelcome: the start page's "Get set up" walkthrough (start-page.js mounts it in its right column)
// and the Customise Waffle dialog (Help › Customise Waffle). It opens by itself the first time the start
// page shows (no saved state yet), and again from the start page's "Customise Waffle" link. On the start
// page each step is a card; the dialog lists the steps beside the open one. Every step has live
// controls and a preview; every choice applies at once through the module that owns the setting
// (WaffleKeymap, WaffleTheme, WafflePrefs, WaffleCamera, the renderer and efficiency modules) and is
// undone by choosing the old value again. Nothing changes until the user picks something.
//
//   WaffleWelcome.firstLaunch()      -> true while no walkthrough state is saved
//   WaffleWelcome.state()            -> {v, seen, closed, done:{id:true}, skipped:{id:true}, from, open}
//   WaffleWelcome.steps()            -> ids of the steps this build offers (feature-detected)
//   WaffleWelcome.progress()         -> {done, total}
//   WaffleWelcome.value(id)          -> the step's current setting (no writes)
//   WaffleWelcome.choose(id, value, part?)   apply a choice and mark the step done
//   WaffleWelcome.skip(id)           WaffleWelcome.close()   WaffleWelcome.reset()
//   WaffleWelcome.mount(container, startPage) / unmount()    the panel (DOM only)
//
// State: "atrium.welcome.v1" in localStorage (registered as per-viewer state in prefs-storage.js,
// so Reset all settings clears it and an export leaves it out). The default fab preset for new
// projects is the preference "start.fabPreset" (File › New project and the start page's blank project apply it; start-page.js withFab).
globalThis.WaffleWelcome = (() => {
  const G = globalThis, doc = G.document, STORE = "atrium.welcome.v1";
  const ls = () => { try { return G.localStorage || null; } catch { return null; } };
  const obj = o => (o && typeof o === "object" && !Array.isArray(o) ? {...o} : {});
  const str = v => (typeof v === "string" ? v : "");

  // ------------------------------------------------------------------ state
  function read() {
    try {
      const v = JSON.parse(ls()?.getItem(STORE) || "null");
      if (v && v.v === 1) return {v: 1, seen: !!v.seen, closed: !!v.closed, done: obj(v.done), skipped: obj(v.skipped), from: str(v.from), open: str(v.open)};
    } catch {}
    return null;
  }
  const state = () => read() || {v: 1, seen: false, closed: false, done: {}, skipped: {}, from: "", open: ""};
  function write(patch) {
    const s = {...state(), ...patch};
    try { ls()?.setItem(STORE, JSON.stringify(s)); } catch {}
    return s;
  }
  const firstLaunch = () => !read();
  function mark(id, how) {
    const s = state();
    if (how === "done") { s.done[id] = true; delete s.skipped[id]; } else if (!s.done[id]) s.skipped[id] = true;
    return write({done: s.done, skipped: s.skipped});
  }
  const reset = () => { try { ls()?.removeItem(STORE); } catch {} };

  // ------------------------------------------------------------------ settings, read through their owners
  const P = () => G.WafflePrefs, T = () => G.WaffleTheme, K = () => G.WaffleKeymap, L = () => G.WaffleLazy;
  function pget(key, fallback) {
    let v;
    try { v = P() ? P().get(key) : G.WafflePref?.get?.(key, fallback); } catch {}
    return v === undefined || v === null ? fallback : v;
  }
  function pset(key, value) {
    if (P()) return P().set(key, value);
    return G.WafflePref?.set?.(key, value);
  }
  // Mouse settings belong to camera.js (it validates them); before it loads they go to the store it reads.
  const mouseSet = (key, value) => (G.WaffleCamera?.setPref ? G.WaffleCamera.setPref(key, value) : pset(key, value));
  const lazyHas = name => { try { return !!L()?.modules?.().includes(name); } catch { return false; } };

  // Renderer (canvas-gpu-pref.js) and Efficiency (the power module): shown only when they exist.
  function renderer() {
    const X = G.WaffleCanvasGPUPref;
    if (!X || typeof X.key !== "string") return null;
    const modes = Array.isArray(X.modes) && X.modes.length ? X.modes.map(String) : ["auto", "gpu", "2d"];
    return {key: X.key, modes, get: () => { const v = pget(X.key, modes[0]); return modes.includes(v) ? v : modes[0]; },
      set: v => pset(X.key, v), describe: () => { try { return String(X.describe?.() || ""); } catch { return ""; } }};
  }
  function efficiency() {
    const X = G.WafflePower;
    if (!X) return null;
    // The power-saving mode Automatic follows here (power.js saver()): "mac", "windows", "linux", "" in a browser.
    const {modes, mode: get, setMode: set, saver} = X;
    return {modes, get, set, saver};
  }
  // Locales other than the pseudo-locale (i18n-core.js; the eager shim knows only English).
  function languages() {
    let list = [];
    try { list = (G.WaffleI18nCore?.available?.() || G.WaffleI18n?.available?.() || []).filter(l => !l.pseudo); } catch {}
    return list;
  }

  // ------------------------------------------------------------------ steps
  // Coming from: a key preset and the wheel behaviour in one choice; each stays adjustable on its own.
  const FROM = Object.freeze({
    altium: {keys: "altium", wheel: "altium"}, kicad: {keys: "kicad", wheel: "zoom"}, allegro: {keys: "allegro", wheel: "zoom"},
    eagle: {keys: "modern", wheel: "zoom"}, new: {keys: "altium", wheel: "zoom"}
  });
  const FROM_ORDER = ["altium", "kicad", "allegro", "eagle", "new"];
  const UNITS = ["mm", "mil"];
  const PCB_GRIDS = {mm: [.05, .1, .25, .5, 1], mil: [.0254, .127, .254, .635, 1.27]};
  const SCH_GRIDS = () => G.Waffle?.units?.presets?.("mil", "schematic") || [.254, 1.27, 2.54];
  const MOTIONS = ["system", "full", "reduce", "off"];
  const STEPS = [
    {id: "from", available: () => !!K()?.setPreset},
    {id: "theme", available: () => !!T()?.set},
    {id: "units", available: () => true},
    {id: "mouse", available: () => true},
    {id: "motion", available: () => !!T()?.set},
    {id: "performance", available: () => !!(renderer() || efficiency())},
    {id: "fab", available: () => !!(G.WaffleFabPresets || lazyHas("WaffleFabPresets"))},
    {id: "ai", available: () => true},
    {id: "language", available: () => languages().length > 1}
  ];
  const steps = () => STEPS.filter(s => { try { return s.available(); } catch { return false; } }).map(s => s.id);
  function progress() {
    const ids = steps(), s = state();
    return {done: ids.filter(id => s.done[id]).length, skipped: ids.filter(id => s.skipped[id] && !s.done[id]).length, total: ids.length};
  }
  const theme = () => { try { return T()?.get?.() || {}; } catch { return {}; } };
  // The current setting of a step (or of one part of it), never writing anything.
  function value(id, part) {
    switch (id) {
      case "from": return part === "keys" ? K()?.preset?.() || "altium" : part === "wheel" ? pget("mouse.wheel", "zoom") : state().from;
      case "theme": { const t = theme(); return part === "accent" ? t.accent || "" : t.followSystem ? "system" : t.preset || "dark"; }
      case "units": return part === "pcbGrid" ? pget("pcb.grid", .25) : part === "schGrid" ? pget("schematic.grid", 1.27) : pget("general.units", "mm");
      case "mouse": return part === "zoomAt" ? pget("mouse.zoomAt", "pointer") : part === "invertZoom" ? !!pget("mouse.invertZoom", false) : pget("mouse.wheel", "zoom");
      case "motion": return theme().motion || "system";
      case "performance": return part === "efficiency" ? efficiency()?.get() : renderer()?.get();
      case "fab": return str(pget("start.fabPreset", ""));
      case "language": return pget("general.language", "system");
      default: return undefined;
    }
  }
  // Apply one choice through the setting's owner. Returns the step's new value.
  function choose(id, v, part) {
    switch (id) {
      case "from": {
        if (part === "keys") { if (K()?.preset?.() !== v) K().setPreset(v); break; }
        if (part === "wheel") { mouseSet("mouse.wheel", v); break; }
        const f = FROM[v];
        if (!f) throw Error("Unknown choice " + v + ".");
        if (K()?.preset?.() !== f.keys) K().setPreset(f.keys);
        if (pget("mouse.wheel", "zoom") !== f.wheel) mouseSet("mouse.wheel", f.wheel);
        write({from: v});
        break;
      }
      case "theme": {
        const t = T();
        if (part === "accent") { t.set({accent: v || ""}); break; }
        if (v === "system") t.set({followSystem: true});
        else if (t.PRESETS?.[v]) t.setPreset(v);
        else if (G.WaffleThemes?.select) G.WaffleThemes.select(v);
        else if (!t.run?.("theme-" + v)) throw Error("Unknown theme " + v + ".");
        break;
      }
      case "units":
        if (part === "pcbGrid") pset("pcb.grid", +v); else if (part === "schGrid") pset("schematic.grid", +v);
        else { if (!UNITS.includes(v)) throw Error("Units are mm or mil."); pset("general.units", v); }
        break;
      case "mouse": mouseSet(part === "zoomAt" ? "mouse.zoomAt" : part === "invertZoom" ? "mouse.invertZoom" : "mouse.wheel", v); break;
      case "motion": if (!MOTIONS.includes(v)) throw Error("Unknown animation level " + v + "."); T().set({motion: v}); break;
      case "performance": { const x = part === "efficiency" ? efficiency() : renderer(); if (!x) throw Error("This setting is not available."); x.set(v); break; }
      case "fab": if (v) pset("start.fabPreset", v); else P()?.reset?.(["start.fabPreset"]); break;
      case "language": pset("general.language", v); break;
      default: throw Error("Unknown step " + id + ".");
    }
    mark(id, "done");
    return value(id, part);
  }
  const skip = id => mark(id, "skip");
  const close = () => write({seen: true, closed: true});

  // ------------------------------------------------------------------ DOM
  let ui = null;
  function el(tag, cls, text) { return WaffleNavCommon.classedElement(doc, tag, cls, text); }
  const button = (text, fn, cls, variant = "secondary", size) => WaffleUI.nativeButton(text, fn, cls, null, {variant, size});
  const mac = () => { try { return !!K()?.mac || /Mac/i.test(G.navigator?.platform || ""); } catch { return false; } };
  let uid = 0;
  const nextId = p => "wl-" + p + "-" + (++uid);
  const say = (text, error) => ui?.say(text || "", !!error);
  // Apply a choice and update the current controls and progress.
  function pick(id, v, part, note) {
    try { choose(id, v, part); if (note) say(note); } catch (e) { say(e.message, true); }
    sync();
  }
  // Steps settled by one choice (Coming from, Units, Mouse) open the next step a moment after a click
  // on that choice, so the selection shows first; Theme and Animations stay open to compare options.
  const AUTO = new Set(["from", "units", "mouse"]);
  let pressed = null, pending = 0;
  function later(step) {
    clearTimeout(pending);
    const mounted = ui;
    pending = setTimeout(() => { if (ui === mounted && ui.open === step) advance(step, false); }, 450);
  }
  // ---- the parts of a step. Each step is written once from these: the library's sections and rows in the dialog
  // (ui.kit), the cards and captions of its narrow column on the start page.
  const synced = f => { ui.syncs.push(f); f(); };
  // Controls under their heading. The start page's card already has the step's title, so it shows only a named heading.
  function group(title, named, ...nodes) {
    if (ui.kit) return ui.kit.section(title, {}, ...nodes);
    const g = el("div", "wl-group");
    if (named) g.append(el("span", "wl-label", title));
    g.append(...nodes); return g;
  }
  // One of several options, native radios, so arrow keys move and choose: radio rows, or radio cards on the start page.
  function optionGroup(label, options, cls) {
    if (ui.kit) {
      const g = ui.kit.radioGroup(options.map(o => ({value: o.value, label: o.title, detail: o.help, meta: o.swatch})), {label});
      g.classList.add(...cls.split(" ")); return g;
    }
    const g = el("div", "wl-options " + cls);
    g.setAttribute("role", "radiogroup"); g.setAttribute("aria-label", label);
    for (const o of options) {
      const l = el("label", "wl-option ui-choice ui-choice-focus"), i = el("input"), text = el("span", "wl-option-text");
      i.type = "radio"; i.value = String(o.value);
      if (o.swatch) l.append(o.swatch);
      text.append(el("strong", null, o.title)); if (o.help) text.append(el("span", null, o.help));
      l.append(i, text); g.append(l);
    }
    return g;
  }
  // The options of a step: a choice applies through its owner, and stays in step with the setting.
  function radios(step, part, label, options, cls) {
    const g = optionGroup(label, options, cls), name = nextId(step), inputs = [...g.querySelectorAll("input[type=radio]")];
    inputs.forEach((i, k) => {
      const o = options[k];
      i.name = name;
      // Activation also fires for a selected radio. Keyboard selection can arrive as
      // a change alone. Apply the choice once across the two native events.
      i.onclick = i.onchange = () => {
        if (!i.checked) return;
        if (String(value(step, part) ?? "") !== i.value) pick(step, o.value, part, o.note);
        else if (!state().done[step]) { mark(step, "done"); sync(); }
        // A click on a one-decision step's main choice moves on to the next step (arrow keys only select).
        const clicked = pressed === i; pressed = null;
        if (clicked && !part && AUTO.has(step)) later(step);
      };
      i.closest("label").addEventListener("pointerup", () => { pressed = i; });
    });
    synced(() => { const v = String(value(step, part) ?? ""); for (const i of inputs) i.checked = i.value === v; });
    return g;
  }
  // A captioned select: a property row, or a caption over its field on the start page.
  function select(step, part, label, options) {
    const s = el("select", "ui-field"), w = ui.kit ? ui.kit.propRow(label, s) : el("label", "wl-field");
    if (!ui.kit) w.append(el("span", null, label), s);
    synced(() => {
      const v = String(value(step, part) ?? ""), list = typeof options === "function" ? options() : options;
      if (s.dataset.sig !== JSON.stringify(list)) {
        s.replaceChildren(); s.dataset.sig = JSON.stringify(list);
        for (const [val, text, group] of list) {
          let parent = s;
          if (group) { parent = [...s.children].find(c => c.label === group) || s.appendChild(Object.assign(el("optgroup"), {label: group})); }
          const o = el("option", null, text); o.value = String(val); parent.append(o);
        }
      }
      if ([...s.options].some(o => o.value === v)) s.value = v;
    });
    s.onchange = () => pick(step, s.value, part);
    return w;
  }
  function check(step, part, label) {
    const l = ui.kit ? ui.kit.checkbox(label) : el("label", "wl-check"), i = ui.kit ? l.querySelector("input") : el("input");
    if (!ui.kit) { i.type = "checkbox"; l.append(i, el("span", null, label)); }
    i.onchange = () => pick(step, i.checked, part);
    synced(() => { i.checked = !!value(step, part); });
    return l;
  }
  // Fields that belong together: rows of the dialog's section, side by side on the start page.
  function fields(...rows) {
    if (ui.kit) return rows;
    const f = el("div", "wl-fields"); f.append(...rows); return [f];
  }
  // What a key or a button does, or what a preset sets: [name, text] pairs, read again with the settings.
  function facts(rows) {
    const list = ui.kit ? el("div") : el("dl", "wl-keys"), Kit = ui.kit;
    synced(() => list.replaceChildren(...rows().flatMap(([name, text]) => {
      const row = Kit?.propRow("", text), caption = row ? row.firstChild : el("dt");
      caption.append(...[].concat(name));
      return row ? [row] : [caption, el("dd", null, text)];
    })));
    return list;
  }
  const keyed = (text, keys, options) => G.WaffleNavCommon.shortcutParts(t(text), keys, {variant: ui.kit ? "keycap" : "inline-keycap", ...options});
  const note = (text, cls) => el("p", ui.kit ? "ui-section-note" : "wl-note" + (cls ? " " + cls : ""), text);
  function preview(label, ...kids) {
    if (ui.kit) return ui.kit.section(label, {}, ...kids);
    const f = el("figure", "wl-preview"); f.setAttribute("aria-label", label); f.append(...kids); return f;
  }

  // ---- step bodies
  const FROM_TEXT = {
    altium: ["Altium Designer", "Altium keys (P W wire, P T track, T D rule check); the wheel scrolls and Ctrl/⌘+wheel zooms."],
    kicad: ["KiCad", "KiCad-like keys (W wire, X track, M move); the wheel zooms."],
    allegro: ["Allegro / OrCAD", "Allegro-like keys (F2 fit, F3 add connect, F6 done, X typed coordinates); the wheel zooms."],
    eagle: ["Eagle / Fusion Electronics", "Modern keys: one-letter tools and a command palette first; the wheel zooms."],
    new: ["New to PCB design", "Waffle's default keys, which the tutorial and guides use; the wheel zooms."]
  };
  // A text that names a key, before WaffleKeymap.parts fills in the live one.
  const t = text => G.WaffleI18n.text(text, ["start"]);
  const KEY_PREVIEW = [["route", "pcb", "Route a track"], ["library", "schematic", "Place a component"], ["fit-document", "pcb", "Fit the view"], ["command-palette", "pcb", "Every command"]];
  function bodyFrom(b) {
    const presets = () => (K()?.presets?.() || []).map(p => [p.id, p.title]);
    b.append(group("Coming from", false, radios("from", "", "Coming from", FROM_ORDER.map(id => ({value: id, title: FROM_TEXT[id][0], help: FROM_TEXT[id][1]})), "wl-list")),
      group("Keyboard and mouse", false, ...fields(select("from", "keys", "Keyboard preset", presets), select("from", "wheel", "Mouse wheel", [["zoom", "Zooms"], ["altium", "Scrolls; Ctrl/⌘+wheel zooms"]]))),
      preview("Keys with this preset", facts(() => KEY_PREVIEW.map(([id, kind, text]) => [keyed("[{" + id + "}|—]", {}, {kind}), text]))));
  }
  // Theme cards show each theme's own colours; library themes get theirs once theme-library.js is in.
  function swatch(id) {
    const s = el("i", "wl-swatch"); s.setAttribute("aria-hidden", "true"); s.dataset.theme = id;
    for (const k of ["app", "panel", "accent", "ink"]) s.append(el("i", "wl-swatch-" + k));
    paint(s); return s;
  }
  function paint(s) {
    const t = T(), id = s.dataset.theme;
    let tok = null;
    try {
      if (id === "system") { const sys = G.matchMedia?.("(prefers-color-scheme: light)")?.matches ? "light" : "dark"; tok = t.PRESETS[sys].tokens; }
      else tok = t.PRESETS?.[id]?.tokens || G.WaffleThemes?.resolved?.(id)?.tokens || t.PRESETS?.[t.LIBRARY?.[id]?.[0] === "light" ? "light" : "dark"]?.tokens;
    } catch {}
    if (!tok) return;
    for (const k of ["app", "panel", "accent", "ink"]) s.querySelector(".wl-swatch-" + k)?.style.setProperty("--swatch", tok[k] === "var(--app)" ? tok.app : tok[k]);
  }
  function themeOptions() {
    const t = T(), out = [{value: "system", title: "System", help: "Light or dark with the OS", swatch: swatch("system")}];
    for (const id of ["dark", "light", ...(t.PRESET_IDS || []).filter(x => x !== "dark" && x !== "light")]) if (t.PRESETS?.[id]) out.push({value: id, title: t.PRESETS[id].label, swatch: swatch(id)});
    for (const [id, [, label]] of Object.entries(t.LIBRARY || {})) out.push({value: id, title: label, swatch: swatch(id)});
    return out;
  }
  function mock() {
    // A small window drawn with the live tokens, so it follows every theme and accent as it applies.
    const m = el("div", "wl-mock"); m.setAttribute("aria-hidden", "true");
    const bar = el("div", "wl-mock-bar"), body = el("div", "wl-mock-body"), side = el("div", "wl-mock-side"), canvas = el("div", "wl-mock-canvas");
    bar.append(el("i"), el("i"), el("i"));
    side.append(el("b", "wl-mock-sel"), el("b"), el("b"));
    canvas.append(el("b", "wl-mock-track"), el("b", "wl-mock-pad"), el("b", "wl-mock-pad wl-mock-pad2"));
    body.append(side, canvas); m.append(bar, body, el("div", "wl-mock-status"));
    return m;
  }
  function bodyTheme(b) {
    const themes = themeOptions(), accents = [{value: "", title: "Theme", help: "The theme's own"}, ...(T().ACCENTS || []).map(a => ({value: a.hex, title: a.label}))];
    for (const a of accents) { const s = el("i", "wl-dot"); s.setAttribute("aria-hidden", "true"); if (a.value) s.style.setProperty("--swatch", a.value); else s.classList.add("wl-dot-theme"); a.swatch = s; }
    b.append(group("Theme", false, radios("theme", "", "Colour theme", themes, "wl-grid")),
      group("Accent", true, radios("theme", "accent", "Accent colour", accents, "wl-row wl-accents")), preview("Preview of the theme", mock()));
    // Swatches for the library themes (theme-library.js, loaded only for this step).
    if (!G.WaffleThemes && lazyHas("WaffleThemes")) L().need("WaffleThemes").then(() => { for (const o of themes) paint(o.swatch); }, () => {});
  }
  const fmt = n => String(Math.round(n * 10000) / 10000);
  const gridText = (mm, units) => units === "mil" ? fmt(mm / .0254) + " mil" : fmt(mm) + " mm";
  function bodyUnits(b) {
    const units = radios("units", "", "Units", [{value: "mm", title: "Millimetres (mm)", help: "Metric parts and most fab houses"}, {value: "mil", title: "Mils (mil)", help: "Thousandths of an inch, as in many US designs"}], "wl-row");
    const grids = () => {
      const u = value("units"), cur = +value("units", "pcbGrid"), list = PCB_GRIDS[u].map(g => [g, gridText(g, u)]);
      if (!list.some(([g]) => Math.abs(g - cur) < 1e-9)) list.push([cur, gridText(cur, u) + " (current)"]);
      return list.sort((a, c) => a[0] - c[0]);
    };
    const schGrids = () => {
      const cur = +value("units", "schGrid"), list = SCH_GRIDS().map(g => [g, fmt(g / .0254) + " mil (" + fmt(g) + " mm)"]);
      if (cur > 0 && !list.some(([g]) => Math.abs(g - cur) < 1e-9)) list.push([cur, fmt(cur / .0254) + " mil (" + fmt(cur) + " mm) (current)"]);
      return list.sort((a, c) => a[0] - c[0]);
    };
    const text = note(), caption = note();
    synced(() => text.replaceChildren(...G.WaffleNavCommon.shortcutParts(t("For new projects and sheets.[ {toggle-units} switches the units of an open project.]"))));
    const svgNS = "http://www.w3.org/2000/svg", s = doc.createElementNS(svgNS, "svg"), wide = ui.kit ? 300 : 160;
    s.setAttribute("viewBox", "0 0 " + wide + " 60"); s.setAttribute("class", "wl-gridpic"); s.setAttribute("aria-hidden", "true");
    synced(() => {
      s.replaceChildren();
      const g = +value("units", "pcbGrid"), step = Math.max(4, Math.min(20, g * 32));
      for (let x = 4; x < wide; x += step) for (let y = 4; y < 60; y += step) { const c = doc.createElementNS(svgNS, "circle"); c.setAttribute("cx", x.toFixed(1)); c.setAttribute("cy", y.toFixed(1)); c.setAttribute("r", ".9"); s.append(c); }
      const p = doc.createElementNS(svgNS, "path"); p.setAttribute("d", "M4 " + (4 + step * 2).toFixed(1) + "h" + (step * 3).toFixed(1) + "l" + (step * 2).toFixed(1) + " -" + (step * 2).toFixed(1) + "h" + (step * 3).toFixed(1)); p.setAttribute("class", "wl-gridpic-track"); s.append(p);
      caption.textContent = "Board grid " + gridText(g, value("units")) + " · a 0.25 mm track reads " + gridText(.25, value("units"));
    });
    const well = ui.kit ? el("div", "ui-cad-well") : s;
    if (ui.kit) well.append(s);
    b.append(group("Units and grid", false, units, ...fields(select("units", "pcbGrid", "Board grid", grids), select("units", "schGrid", "Schematic grid", schGrids)), text),
      preview("Grid preview", well, caption));
  }
  function bodyMouse(b) {
    const mod = mac() ? "⌘" : "Ctrl";
    const keys = {mod: "Mod", shift: "Shift"};   // i18n-ignore: names of keys
    b.append(group("Mouse and navigation", false,
        radios("mouse", "", "Mouse wheel", [{value: "zoom", title: "Wheel zooms", help: "A notched wheel zooms; Shift+wheel scrolls sideways"}, {value: "altium", title: "Wheel scrolls", help: "As in Altium: " + mod + "+wheel zooms"}], "wl-row"),
        ...fields(select("mouse", "zoomAt", "Zoom towards", [["pointer", "The pointer"], ["centre", "The centre of the view"]]), check("mouse", "invertZoom", "Invert the zoom direction")),
        note("Preferences › Mouse and camera has the zoom speed, camera animation and edge scrolling.")),
      preview("What the mouse does", facts(() => [
        ["Wheel", value("mouse") === "altium" ? "Scrolls the view up and down" : "Zooms at the " + (value("mouse", "zoomAt") === "centre" ? "centre" : "pointer")],
        [keyed("{mod}+wheel", keys), "Zooms"], [keyed("{shift}+wheel", keys), "Scrolls sideways"], ["Right-drag", "Pans (a right-click without moving opens the menu)"],
        [keyed("Middle-drag[, hold {pan-hold} and drag]"), "Pans"], ["Side buttons", "Previous and next view"], ["Tilt or thumb wheel", "Pans sideways"],
        ["Trackpad", "Pinch zooms at the fingers; two fingers pan"]])));
  }
  // What each level animates (motion.js and the CSS motion tokens), listed beside the live preview.
  const MOTION_LIST = {
    full: ["Sections expand and collapse; switches and tab indicators slide", "Menus, dialogs and toasts fade and move into place", "The view glides on Fit, zoom to selection and Back/Forward",
      "Undo and redo highlight what changed; placed parts settle with a ring"],
    reduce: ["Menus, dialogs, sections and toasts fade in place, without moving", "The view jumps straight to Fit, zoom and Back/Forward", "Undo and redo highlights fade in place"],
    off: ["Menus, dialogs, sections and toasts appear and disappear at once", "The view jumps straight to its new position", "No highlights or fades on the canvas"]
  };
  function bodyMotion(b) {
    const system = G.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!G.WaffleMotionUI && lazyHas("WaffleMotionUI")) L().need("WaffleMotionUI").catch(() => {});
    const levels = radios("motion", "", "Animations", [{value: "system", title: "System", help: "Follow the device’s Reduce Motion setting"},
      {value: "full", title: "Full", help: "Sections expand, menus and dialogs grow, and the camera glides"}, {value: "reduce", title: "Reduced", help: "Menus, dialogs and sections fade in place"},
      {value: "off", title: "Off", help: "Every change shows at once"}], "wl-motion-options");
    const stage = mock(), body = stage.querySelector(".wl-mock-body"), side = stage.querySelector(".wl-mock-side"), canvas = stage.querySelector(".wl-mock-canvas");
    const caption = note(), list = el("ul", "wl-motion-list");
    stage.classList.add("wl-motion-stage");
    stage.removeAttribute("aria-hidden");
    stage.querySelector(".wl-mock-bar")?.setAttribute("aria-hidden", "true");
    stage.querySelector(".wl-mock-status")?.setAttribute("aria-hidden", "true");
    // Place the docked Properties panel on the right, beside the interactive canvas, as in the editor.
    body.append(canvas, side);
    const board = el("div", "wl-mock-board"); board.setAttribute("aria-hidden", "true");
    board.append(...canvas.children);
    const toast = el("div", "ui-toast wl-mock-toast"), toastText = el("span", "wl-mock-toast-text");
    toast.setAttribute("aria-hidden", "true");
    toast.append(toastText);
    canvas.tabIndex = 0; canvas.setAttribute("role", "button"); canvas.setAttribute("aria-pressed", "false");
    canvas.setAttribute("aria-label", "Toggle board zoom");
    canvas.append(board, toast);
    const section = el("details", "inspector-disclosure wl-mock-section"); section.open = true;
    section.setAttribute("aria-label", "R1");
    const summary = el("summary", "ui-section-head ui-disclosure-marker", "R1"); summary.dataset.bleed = "";
    const collapse = el("div", "ui-collapse"), content = el("div", "ui-collapse-content"), props = el("div", "wl-mock-props");
    const valRow = el("div", "wl-mock-prop"); valRow.append(el("span", null, "Value"), el("strong", null, "10 kΩ"));
    const lockRow = el("label", "ui-switch-row wl-mock-switch"), lock = el("input", "ui-switch");
    lock.type = "checkbox"; lock.setAttribute("role", "switch");
    lockRow.append(el("span", null, "Locked"), lock);
    props.append(valRow, lockRow);
    content.append(props); collapse.append(content); section.append(summary, collapse);
    side.replaceChildren(section);
    let zoomed = false, toastTimer = 0;
    function setZoom(on, announce = true) {
      zoomed = !!on;
      canvas.dataset.zoomed = String(zoomed);
      canvas.setAttribute("aria-pressed", String(zoomed));
      clearTimeout(toastTimer);
      if (!announce) { toast.classList.remove("is-shown"); return; }
      toastText.textContent = zoomed ? "Zoomed to R1" : "Fitted to board";
      if (toast.classList.contains("is-shown")) {
        toast.style.transition = "none";
        toast.classList.remove("is-shown");
        void toast.offsetWidth;
        toast.style.transition = "";
      }
      toast.classList.add("is-shown");
      toastTimer = setTimeout(() => toast.classList.remove("is-shown"), 1400);
    }
    setZoom(false, false);
    canvas.addEventListener("click", () => setZoom(!zoomed));
    canvas.addEventListener("keydown", e => {
      if ((e.key === "Enter" || e.key === " ") && !e.repeat && !e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault(); setZoom(!zoomed);
      }
    });
    let lastChoice, lastLevel;
    const update = () => {
      const choice = value("motion"), efficient = doc.documentElement.hasAttribute("data-efficient") || G.WafflePower?.efficient?.() === true;
      let level = choice === "system" ? (system?.matches ? "reduce" : "full") : choice;
      if (level === "full" && system?.matches) level = "reduce";
      if (efficient) level = "off";
      if (choice === lastChoice && level === lastLevel) return;
      const changed = lastChoice !== undefined;
      lastChoice = choice; lastLevel = level;
      stage.dataset.level = level;
      caption.textContent = efficient ? "Try clicking the board, R1 or Locked. Efficiency mode turns animations off."
        : choice === "system" ? "Try clicking the board, R1 or Locked. Following your system’s setting."
        : choice === "full" && system?.matches ? "Try clicking the board, R1 or Locked. Your device’s Reduce Motion setting keeps movement off."
        : "Try clicking the board, R1 or Locked.";
      list.replaceChildren(...MOTION_LIST[level].map(t => el("li", null, t)));
      // Play one real camera + toast transition when comparing levels while this step is open.
      if (changed && ui?.open === "motion") setZoom(!zoomed);
    };
    ui.syncs.push(update);
    system?.addEventListener?.("change", update);
    ui.offs.push(() => { clearTimeout(toastTimer); system?.removeEventListener?.("change", update); });
    if (G.WafflePower?.onChange) ui.offs.push(G.WafflePower.onChange(update));
    b.append(group("Animations", false, levels), preview("Animations preview", stage, caption), group("What moves at this level", true, list));
  }
  const EFF_TEXT = {auto: "Automatic", always: "Always", on: "Always", off: "Off", never: "Off"};
  // Automatic turns Efficiency mode on only in the system's power-saving mode, never for the battery alone.
  const EFF_AUTO = {mac: "Automatic: in Low Power Mode", windows: "Automatic: with energy saver", linux: "Automatic: in Power Saver mode", "": "Automatic: off in a browser"};
  const EFF_NOTE = {mac: "Efficiency mode gives up a little speed to save energy and keep the computer cooler and quieter. Automatic turns it on while Low Power Mode is on.",
    windows: "Efficiency mode gives up a little speed to save energy and keep the computer cooler and quieter. Automatic turns it on while energy saver or battery saver is on.",
    linux: "Efficiency mode gives up a little speed to save energy and keep the computer cooler and quieter. Automatic turns it on in the Power Saver power mode.",
    "": "Efficiency mode gives up a little speed to save energy and keep the computer cooler and quieter. A browser does not report power saving, so choose Always to use it here."};
  const effTitle = (e, m) => (m === "auto" ? EFF_AUTO[e.saver()] : null) || EFF_TEXT[m] || m;
  const REN_TEXT = {auto: ["Automatic", "The GPU where it is hardware-accelerated, else 2D"], gpu: ["GPU (WebGL2)", "Wherever WebGL2 exists"], "2d": ["2D", "The 2D canvas renderer"]};
  function bodyPerformance(b) {
    const r = renderer(), e = efficiency();
    if (r) {
      const now = note();
      let was = null;
      const show = () => { const d = r.describe(); now.textContent = d ? "In use: " + d : ""; };
      // The renderer switches a moment after the choice; read it again once it has.
      ui.syncs.push(() => { show(); if (was !== null && was !== r.get()) setTimeout(show, 300); was = r.get(); });
      b.append(group("Renderer", true, radios("performance", "", "Renderer", r.modes.map(m => ({value: m, title: REN_TEXT[m]?.[0] || m, help: REN_TEXT[m]?.[1]})), "wl-row"), now));
    }
    if (e) b.append(group("Efficiency mode", true, radios("performance", "efficiency", "Efficiency mode", e.modes.map(m => ({value: m, title: effTitle(e, m)})), "wl-row"),
      note(EFF_NOTE[e.saver()] || "Efficiency mode gives up a little speed to save energy and keep the computer cooler and quieter.")));
  }
  const val = x => (x && typeof x === "object" && "v" in x ? x.v : x);
  function bodyFab(b) {
    const F = () => G.WaffleFabPresets;
    const list = () => [["", "Generic: Waffle's default rules"], ...(F()?.list?.() || []).map(p => [p.id, p.name, p.vendor])];
    const chosen = () => { const id = value("fab"); return id ? F()?.get?.(id) : null; };
    // The dialog's row above already names the preset.
    const name = el("strong"), text = el("p", "wl-lead"), length = mm => Waffle.units.format(mm, value("units"));
    synced(() => {
      const p = chosen();
      name.textContent = p ? p.name : "Generic";
      text.textContent = p ? p.summary || "" : "Design rules, layer stack and outputs start from Waffle's defaults. Design › Apply fab profile… applies a fab house to a board at any time.";
    });
    const limits = facts(() => {
      const p = chosen(), lim = p?.limits || {}, bd = p?.build || {};
      return !p ? [] : [["Layers", p.layers && String(p.layers)], ["Track / space", val(lim.track) && val(lim.space) ? length(val(lim.track)) + " / " + length(val(lim.space)) : ""],
        ["Thickness", val(bd.thickness) ? length(val(bd.thickness)) : ""], ["Finish", val(bd.finish)]].filter(([, v]) => v);
    });
    b.append(group("Fab house", false, select("fab", "", "Fab preset for new projects", list),
      note("New projects (File › New project, and the blank project on the start page) start with these rules, stack-up and order files. Templates keep their own. Check the fab's current capabilities before ordering.")), preview("Fab preset details", ...(ui.kit ? [] : [name]), text, limits));
    if (!F()?.list?.().length) {
      const need = ["WaffleFabPresets", "WaffleFabPresetsJLCPCB"].filter(n => lazyHas(n));
      if (need.length) L().need(need).then(() => sync(), () => {});
    }
  }
  function isWin() { return /Win/i.test((G.navigator?.platform || "") + " " + (G.navigator?.userAgent || "")); }
  function mcpPath() {
    let p = isWin() ? "C:\\path\\to\\Waffle\\mcp\\server.py" : "/absolute/path/to/Waffle/mcp/server.py";
    try {
      if (G.location?.protocol === "file:") {
        p = decodeURIComponent(new URL("../mcp/server.py", G.location.href).pathname);
        if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1).replace(/\//g, "\\");
      }
    } catch {}
    return G.WaffleHost?.mcpServerPath || p;
  }
  function bodyAI(b) {
    const win = isWin(), cmd = win ? "python" : "python3";
    const server = mcpPath(), project = win ? "C:\\path\\to\\Design.waffle" : "/absolute/path/to/Design.waffle";
    const q = win
      ? a => (/^[\w:./\\-]+$/.test(a) ? a : '"' + String(a).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1") + '"')
      : a => (/^[\w@%+=:,./-]+$/.test(a) ? a : "'" + String(a).replace(/'/g, "'\\''") + "'");
    const args = [server, "--project", project];
    const texts = {cli: "claude mcp add waffle-eda -- " + [cmd, ...args].map(q).join(" "),
      json: JSON.stringify({mcpServers: {"waffle-eda": {command: cmd, args}}}, null, 2)};
    let which = "cli";
    const pre = ui.kit ? ui.kit.codeBlock("", {wrap: true}) : el("pre", "wl-code");
    pre.tabIndex = 0; pre.setAttribute("aria-label", "MCP configuration"); pre.textContent = texts[which];
    const formats = optionGroup("Configuration format", [{value: "cli", title: "Claude Code command"}, {value: "json", title: "JSON (Claude Desktop, Cursor…)"}], "wl-row"), name = nextId("ai");
    for (const i of formats.querySelectorAll("input")) {
      i.name = name; i.checked = i.value === which;
      i.onchange = () => { which = i.value; pre.textContent = texts[which]; };
    }
    const size = ui.kit ? "sm" : undefined, buttons = [button("Copy", () => {
      const done = () => { mark("ai", "done"); say("Copied. Paste it where your AI client keeps its MCP servers."); sync(); };
      try { G.navigator.clipboard.writeText(texts[which]).then(done, () => { selectText(pre); say("Select and copy the text above (" + (mac() ? "⌘" : "Ctrl") + "+C)."); }); } catch { selectText(pre); }
    }, "wl-small", "secondary", size), button("More clients…", () => ui.sp?.run?.("mcp"), "wl-small", "secondary", size)];
    const row = ui.kit ? ui.kit.toolbar(buttons) : el("div", "wl-actions");
    if (!ui.kit) row.append(...buttons);
    b.append(group("AI assistants (optional)", false,
        el("p", "wl-text", "Waffle includes an MCP server, so an AI client (Claude, Cursor, VS Code, Codex…) can read a saved project, check it and propose edits that you review here before anything changes."), formats),
      group("MCP configuration", false, pre, row, note("Waffle never writes another app's configuration files: you copy this text and paste it yourself. Waffle sends nothing anywhere by itself; the server runs on this computer and only answers the client you connect.", "wl-privacy")));
  }
  function selectText(n) { try { const r = doc.createRange(); r.selectNodeContents(n); const s = G.getSelection(); s.removeAllRanges(); s.addRange(r); } catch {} }
  function bodyLanguage(b) {
    b.append(group("Language", false, select("language", "", "Language", () => [["system", "System default"], ...languages().map(l => [l.id, l.native && l.native !== l.name ? l.native + " – " + l.name : l.name])]),
      note("Menus, the status bar, the start page and Preferences switch at once; restart Waffle to switch everything.")));
  }
  const DEFS = {
    from: ["Coming from", "Keys and mouse that feel familiar", bodyFrom, () => FROM_TEXT[value("from")]?.[0] || K()?.presets?.().find(p => p.id === value("from", "keys"))?.title || "Current keyboard and mouse settings"],
    theme: ["Theme", "Colours for the whole window", bodyTheme, () => (value("theme") === "system" ? "System" : T()?.themeName?.(value("theme")) || value("theme"))],
    units: ["Units and grid", "For new projects and sheets", bodyUnits, () => value("units") + " · " + gridText(+value("units", "pcbGrid"), value("units"))],
    mouse: ["Mouse and navigation", "Wheel, buttons and trackpad", bodyMouse, () => (value("mouse") === "altium" ? "Wheel scrolls" : "Wheel zooms")],
    motion: ["Animations", "How much moves on screen", bodyMotion, () => ({system: "System", full: "Full", reduce: "Reduced", off: "Off"})[value("motion")] || ""],
    performance: ["Performance and battery", "Renderer and energy use", bodyPerformance, () => [renderer() && (REN_TEXT[value("performance")]?.[0] || value("performance")), efficiency() && effTitle(efficiency(), value("performance", "efficiency"))].filter(Boolean).join(" · ")],
    fab: ["Fab house", "Rules and outputs for new boards", bodyFab, () => (value("fab") ? G.WaffleFabPresets?.get?.(value("fab"))?.name || value("fab") : "Generic")],
    ai: ["AI assistants (optional)", "Connect an MCP client", bodyAI, () => ""],
    language: ["Language", "The language of the interface", bodyLanguage, () => value("language") === "system" ? "System" : value("language")]
  };

  // Both hosts (the start page's cards, the dialog's list) share the steps' state; each host draws it with paint
  // and shows a step's body with show.
  function sync() {
    if (!ui) return;
    for (const f of ui.syncs) try { f(); } catch {}
    const p = progress();
    ui.paint(state(), p);
    ui.sp?.welcomeProgress?.(p);
  }
  // What a step's line says: its choice once done, Skipped, or what it is about.
  const summary = (id, s) => s.done[id] ? DEFS[id][3]() : s.skipped[id] ? "Skipped" : DEFS[id][1];
  function leaveStep(skipped) {
    const id = ui.open;
    if (!id || state().done[id]) return;
    if (skipped) skip(id);
    else if (id !== "ai") mark(id, "done");
  }
  function expand(id, focus, skipped = false) {
    if (!ui) return;
    if (id !== ui.open) leaveStep(skipped);
    ui.open = id;
    ui.syncs = [];
    ui.show(id, focus);
    write({seen: true, open: id || ""});
    sync();
  }
  function advance(id, skipped) {
    const ids = steps(), next = ids[ids.indexOf(id) + 1];
    expand(next || "", true, skipped);
    if (!next) ui.done();
  }
  // A step's body, built once: its builder registers the syncs that keep its controls current.
  function body(id, into) {
    ui.syncs = into.syncs ||= [];
    if (!into.dataset.built) { into.dataset.built = "1"; DEFS[id][2](into); }
    return into;
  }

  // ---- the start page: an accordion of step cards
  function stepCard(id) {
    const [title, help] = DEFS[id], li = el("li", "wl-step"), hb = button(null, null, "wl-head", "quiet"), part = el("div", "wl-body"), bid = nextId("body");
    li.dataset.step = id; hb.setAttribute("aria-controls", bid); hb.setAttribute("aria-expanded", "false"); part.id = bid; part.hidden = true;
    part.setAttribute("role", "region"); part.setAttribute("aria-label", title);
    const mk = el("span", "wl-state"), txt = el("span", "wl-head-text");
    txt.append(el("strong", null, title), el("span", "wl-summary", help));
    hb.append(mk, txt);
    hb.onclick = () => expand(hb.getAttribute("aria-expanded") === "true" ? "" : id);
    const foot = el("div", "wl-step-foot");
    foot.append(button("Skip", () => advance(id, true), "wl-skip", "quiet", "sm"),
      button("Next", () => advance(id, false), "wl-next", "primary", "sm"));
    part.append(foot); li.append(hb, part); return li;
  }
  function page(container) {
    const panel = el("section", "wl-panel"); panel.setAttribute("aria-labelledby", "wl-title");
    const head = el("header", "wl-top"), titles = el("div", "wl-titles"), h = el("h3", "wl-title", "Get set up");
    h.id = "wl-title";
    titles.append(h, el("p", "wl-lead", "Choices apply immediately. Open another step or choose Next to keep the settings shown."));
    const tools = el("div", "wl-tools");
    tools.append(button("Import settings…", () => ui.sp?.importSettings?.(), "wl-small", "secondary", "sm"));
    head.append(titles, tools);
    // The library progress bar (docs/ui-library.md › Progress): --ui-progress carries the fraction done.
    const meter = el("div", "ui-progress wl-meter"), count = el("span", "wl-count");
    meter.setAttribute("role", "progressbar"); meter.setAttribute("aria-label", "Set-up progress"); meter.setAttribute("aria-valuemin", "0");
    const prog = el("div", "wl-progress"); prog.append(meter, count);
    const list = el("ol", "wl-steps");
    for (const id of steps()) list.append(stepCard(id));
    // Up/Down, Home/End move between the step headings (an accordion).
    list.addEventListener("keydown", e => {
      const heads = [...list.querySelectorAll(".wl-head")], i = heads.indexOf(doc.activeElement);
      if (i < 0) return;
      const j = {ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: heads.length - 1}[e.key];
      if (j != null) { e.preventDefault(); heads[(j + heads.length) % heads.length].focus(); }
    });
    const finish = el("div", "wl-finish");
    finish.append(button("Finish setup", () => { leaveStep(false); close(); ui.sp?.closeWelcome?.(); }, "wl-primary", "primary"));
    const st = el("p", "wl-status"); st.setAttribute("role", "status"); st.setAttribute("aria-live", "polite");
    panel.append(head, prog, list, finish, st);
    container.replaceChildren(panel);
    return {root: panel, list, count,
      say(text, error) { st.textContent = text; st.classList.toggle("wl-error", error); },
      paint(s, p) {
        for (const li of list.children) {
          const id = li.dataset.step;
          li.classList.toggle("wl-done", !!s.done[id]); li.classList.toggle("wl-skipped", !s.done[id] && !!s.skipped[id]);
          li.querySelector(".wl-summary").textContent = summary(id, s);
          li.querySelector(".wl-state").setAttribute("aria-label", s.done[id] ? "Done" : s.skipped[id] ? "Skipped" : "Not done");
          li.querySelector(".wl-skip").hidden = !!s.done[id];
          li.querySelector(".wl-next").hidden = id === "ai" && !s.done.ai;
        }
        count.textContent = p.done + " of " + p.total + " done";
        meter.style.setProperty("--ui-progress", String(p.total ? p.done / p.total : 0));
        meter.setAttribute("aria-valuenow", String(p.done)); meter.setAttribute("aria-valuemax", String(p.total));
      },
      show(id, focus) {
        for (const li of list.children) {
          const on = li.dataset.step === id, hd = li.querySelector(".wl-head"), part = li.querySelector(".wl-body");
          hd.setAttribute("aria-expanded", String(on)); li.classList.toggle("wl-open", on);
          part.hidden = !on;
          if (on) {
            if (!part.dataset.built) { const inner = el("div", "wl-inner"); part.prepend(body(id, inner)); part.syncs = inner.syncs; part.dataset.built = "1"; }
            ui.syncs = part.syncs;
          }
        }
        const hd = id && list.querySelector('[data-step="' + id + '"] .wl-head');
        if (hd && ui.ready) {
          if (focus) hd.focus({preventScroll: true});
          hd.scrollIntoView({block: "start", inline: "nearest"});
        }
      },
      // A late performance card goes in without replacing the user's controls, scroll or focus.
      restep() { steps().forEach((id, i) => { if (list.children[i]?.dataset.step !== id) list.insertBefore(stepCard(id), list.children[i] || null); }); },
      done() { finish.querySelector("button").focus(); },
      focus() { const hd = list.querySelector('.wl-head[aria-expanded="true"]') || list.querySelector(".wl-head"); hd?.focus(); return !!hd; }};
  }
  // Settings changed elsewhere (Preferences, the theme picker, an import) show here at once.
  function listen() {
    const offs = [];
    try { offs.push(P()?.on?.(() => sync())); } catch {}
    try { offs.push(T()?.onChange?.(() => sync())); } catch {}
    try { offs.push(K()?.onChange?.(() => sync())); } catch {}
    return offs.filter(f => typeof f === "function");
  }
  // Mount a host and open the step the user left, else the first one not done or skipped.
  function start(host, sp) {
    unmount();
    const s = write({seen: true, closed: false});
    ui = {syncs: [], sp, open: ""};
    Object.assign(ui, host());
    ui.offs = listen();
    const late = ["WaffleCanvasGPUPref", "WafflePower"].filter(n => !G[n] && lazyHas(n));
    const mounted = ui;
    if (late.length) Promise.allSettled(late.map(n => L().need(n))).then(() => { if (ui === mounted) { ui.restep(); sync(); } });
    // The dialog always shows a step; the start page may have every card closed.
    const ids = steps(), open = ids.includes(s.open) ? s.open : ids.find(id => !s.done[id] && !s.skipped[id]) || (ui.always ? ids[0] : "");
    expand(open, false); ui.ready = true;
    try { G.performance?.mark?.("atrium-welcome-ready"); } catch {}
    return ui.root;
  }
  function mount(container, sp) {
    if (!doc || !container) return null;
    if (setupDialog?.open && !setupDialog.contains(container)) setupDialog.close();
    return start(() => page(container), sp);
  }
  function unmount(container) {
    if (!ui || (container && !container.contains(ui.root))) return;
    for (const off of ui.offs || []) try { off(); } catch {}
    ui.root.remove(); ui = null;
  }
  const focus = () => !!ui?.focus();

  // ---- Help › Customise Waffle: a dialog with the steps listed beside the open one
  let setupDialog;
  async function reopen() {
    if (setupDialog?.open) { focus(); return setupDialog; }
    const Kit = await L().need("WaffleUIKit");
    G.WaffleStartPage?.close();
    const host = G.WaffleNavHost, lead = "Choices apply immediately. Open another step or choose Next to keep the settings shown.";
    const side = el("div", "ui-manager-side"), main = el("div", "ui-manager-main ui-manager-detail wl-main"), split = el("div", "ui-split-manager");
    // The steps: a list whose current item is the open step (aria-current="step"); a dot ends a done or skipped step.
    const list = Kit.list([], {role: "list", label: "Steps"}), rows = new Map(), bodies = new Map();
    const sideList = el("div", "ui-manager-side-list");
    sideList.append(list); side.append(sideList); split.append(side, main);
    const ids = () => steps(), last = () => ui.open === ids().at(-1);
    const next = {label: "Next", role: "primary", run() {
      if (!last()) { advance(ui.open, false); return false; }
      leaveStep(false); close();
    }};
    const skipAction = {label: "Skip", role: "utility", run() {
      if (last()) { skip(ui.open); sync(); } else advance(ui.open, true);
      return false;
    }};
    const back = {label: "Back", role: "back", run() { const all = ids(); expand(all[all.indexOf(ui.open) - 1], true); return false; }};
    const p = progress(), dialog = G.WaffleShell.dialog({scope: "app", title: "Customise Waffle", frame: "banded", size: "large", height: 640, labelWidth: 120,
      meta: p.done + " of " + p.total + " done", headActions: [Kit.button("Import settings…", {size: "sm", run: () => host?.act("import-settings")})],
      body: [split], status: lead, actions: [skipAction, {label: "Close", role: "dismiss"}, back, next], onClose: () => unmount(split)});
    setupDialog = dialog;
    const metaLine = dialog.querySelector(".ui-split-meta");
    const listed = {root: split, always: true, kit: Kit,
      say(text, error) { dialog.update({status: text ? Kit.statusLine(text, {tone: error ? "danger" : undefined}) : lead}); },
      paint(s, p) {
        for (const [id, row] of rows) {
          if (id === ui.open) row.setAttribute("aria-current", "step"); else row.removeAttribute("aria-current");
          row.querySelector(".ui-row-detail").textContent = summary(id, s);
          row.querySelector(".wl-step-state").replaceChildren(...s.done[id] ? [Kit.dot("success", {label: "Done"})] : s.skipped[id] ? [Kit.dot(undefined, {label: "Skipped"})] : []);
        }
        metaLine.textContent = p.done + " of " + p.total + " done";
        const all = ids(), at = all.indexOf(ui.open);
        back.button.disabled = at <= 0;
        skipAction.button.disabled = !!s.done[ui.open];
        next.button.textContent = last() ? "Finish setup" : "Next";
      },
      show(id) {
        let part = bodies.get(id);
        if (!part) {
          const box = body(id, el("div"));
          part = {syncs: box.syncs, nodes: [...box.childNodes]};
          bodies.set(id, part);
        }
        ui.syncs = part.syncs;
        main.replaceChildren(...part.nodes);
        main.scrollTop = 0;
        if (ui.ready) rows.get(id)?.focus({preventScroll: true});
      },
      restep() {
        list.replaceChildren(...ids().map((id, i) => {
          let row = rows.get(id);
          if (!row) {
            row = Kit.row({title: DEFS[id][0], detail: DEFS[id][1], icon: el("span"), meta: el("span", "ui-row-meta wl-step-state"), role: "listitem"});
            row.tabIndex = 0;
            row.addEventListener("click", () => expand(id, true));
            row.addEventListener("keydown", e => { if ((e.key === "Enter" || e.key === " ") && e.target === row) { e.preventDefault(); expand(id, true); } });
            rows.set(id, row);
          }
          row.querySelector(".ui-row-icon").textContent = String(i + 1);
          return row;
        }));
      },
      done() {},
      focus() { const row = rows.get(ui.open) || list.firstElementChild; row?.focus(); return !!row; }
    };
    listed.restep();
    start(() => listed, {run: action => { dialog.close(); host?.act(action); }, importSettings: () => host?.act("import-settings"), closeWelcome: () => dialog.close()});
    focus();
    return dialog;
  }
  try { G.WaffleNavCommon?.ready?.(h => h.registerAction?.("customise-waffle", reopen)); } catch {}
  return Object.freeze({STORE, FROM, firstLaunch, state, steps, progress, value, choose, skip, close, reset, mount, unmount, focus, renderer, efficiency,
    isMounted: container => !!ui?.root.isConnected && (!container || container.contains(ui.root))});
})();
