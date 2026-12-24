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
// projects is the preference "start.fabPreset" (File › New and the start page's blank project apply it; start-page.js withFab).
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
    let modes = typeof X.modes === "function" ? X.modes() : X.modes ?? X.MODES;
    // power.js documents mode() / setMode("auto" | "always" | "off") without exporting the list.
    if ((!Array.isArray(modes) || !modes.length) && typeof X.mode === "function" && typeof X.setMode === "function") modes = ["auto", "always", "off"];
    if (!Array.isArray(modes) || !modes.length) return null;
    const titles = {};
    modes = modes.map(m => { if (m && typeof m === "object") { titles[m.id] = m.title || m.label; return String(m.id); } return String(m); });
    const key = [X.key, X.KEY, X.prefKey, X.PREF_KEY].find(k => typeof k === "string" && k);
    const setter = typeof X.setMode === "function" ? v => X.setMode(v) : key ? v => pset(key, v) : null;
    if (!setter) return null;
    const get = () => {
      let v;
      try { v = typeof X.mode === "function" ? X.mode() : key ? pget(key) : undefined; } catch {}
      return modes.includes(v) ? v : modes[0];
    };
    // The power-saving mode Automatic follows here (power.js saver()): "mac", "windows", "linux", "" in a browser.
    const saver = () => { try { return typeof X.saver === "function" ? String(X.saver() || "") : null; } catch { return null; } };
    return {key: key || "", modes, titles, get, set: setter, saver};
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
  // Radio cards: native radios, so arrow keys move and choose as in any radio group.
  function radios(step, part, label, options, cls) {
    const g = el("div", "wl-options " + (cls || ""));
    g.setAttribute("role", "radiogroup"); g.setAttribute("aria-label", label);
    for (const o of options) {
      const l = el("label", "wl-option ui-choice ui-choice-focus"), i = el("input"), text = el("span", "wl-option-text");
      i.type = "radio"; i.value = String(o.value);
      if (o.swatch) l.append(o.swatch);
      text.append(el("strong", null, o.title)); if (o.help) text.append(el("span", null, o.help));
      l.append(i, text); g.append(l);
    }
    return choose_(g, step, part, options);
  }
  // The dialog's radio rows: the library's radio group, each option a label and its sentence.
  function radioRows(step, part, label, options) {
    return choose_(kit.radioGroup(options.map(o => ({value: o.value, label: o.title, detail: o.help})), {label}), step, part, options);
  }
  // Wire a group's radios to the step: a choice applies through its owner, and stays in step with the setting.
  function choose_(g, step, part, options) {
    const name = nextId(step), inputs = [...g.querySelectorAll("input[type=radio]")];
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
    const s = () => { const v = String(value(step, part) ?? ""); for (const i of inputs) i.checked = i.value === v; };
    ui.syncs.push(s); s();
    return g;
  }
  // A captioned select; with row, the library's property row.
  function select(step, part, label, options, row) {
    const s = el("select", "ui-field"), w = row ? kit.propRow(label, s) : el("label", "wl-field");
    if (!row) w.append(el("span", null, label), s);
    const fill = () => {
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
    };
    s.onchange = () => pick(step, s.value, part);
    ui.syncs.push(fill); fill();
    return w;
  }
  function check(step, part, label) {
    const l = el("label", "wl-check"), i = el("input");
    i.type = "checkbox"; i.onchange = () => pick(step, i.checked, part);
    l.append(i, el("span", null, label));
    ui.syncs.push(() => { i.checked = !!value(step, part); });
    return l;
  }
  const preview = (label, ...kids) => { const f = el("figure", "wl-preview"); f.setAttribute("aria-label", label); f.append(...kids); return f; };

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
  // Coming from: on the start page a card of options, selects and a preview; in the dialog (inDialog) radio rows,
  // the presets as property rows and the keys as keycaps, each under its section head.
  function bodyFrom(b, inDialog) {
    const options = FROM_ORDER.map(id => ({value: id, title: FROM_TEXT[id][0], help: FROM_TEXT[id][1]}));
    const presets = () => (K()?.presets?.() || []).map(p => [p.id, p.title]), wheels = [["zoom", "Zooms"], ["altium", "Scrolls; Ctrl/⌘+wheel zooms"]];
    if (inDialog) return dialogFrom(b, options, presets, wheels);
    b.append(radios("from", "", "Coming from", options, "wl-list"));
    const fine = el("div", "wl-fields");
    fine.append(select("from", "keys", "Keyboard preset", presets), select("from", "wheel", "Mouse wheel", wheels));
    const keys = el("dl", "wl-keys");
    const fill = () => {
      keys.replaceChildren();
      for (const [id, kind, text] of KEY_PREVIEW) keys.append(el("dt", null, K()?.phrase("[{" + id + "}|—]", {kind})), el("dd", null, text));
    };
    ui.syncs.push(fill); fill();
    b.append(fine, preview("Keys with this preset", keys));
  }
  function dialogFrom(b, options, presets, wheels) {
    const Kit = kit, keys = Kit.section("Keys with this preset");
    const fill = () => {
      // Each key in its keycaps, its command in the value column.
      keys.replaceChildren(keys.firstChild, ...KEY_PREVIEW.map(([id, kind, text]) => {
        const k = K()?.hintKey?.(id, kind) || "", row = Kit.propRow("", text);
        row.firstChild.append(k ? G.WaffleShortcut.render(k, {variant: "keycap"}) : "—");
        return row;
      }));
    };
    ui.syncs.push(fill); fill();
    b.append(Kit.section("Coming from", {}, radioRows("from", "", "Coming from", options)),
      Kit.section("Keyboard and mouse", {}, select("from", "keys", "Keyboard preset", presets, true), select("from", "wheel", "Mouse wheel", wheels, true)), keys);
  }
  // Theme cards show each theme's own colours; library themes get theirs once theme-library.js is in.
  function swatch(id) {
    const s = el("span", "wl-swatch"); s.setAttribute("aria-hidden", "true"); s.dataset.theme = id;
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
    b.append(radios("theme", "", "Colour theme", themeOptions(), "wl-grid"));
    const acc = el("div", "wl-accents");
    const accents = [{value: "", title: "Theme", help: "The theme's own"}, ...(T().ACCENTS || []).map(a => ({value: a.hex, title: a.label}))];
    for (const a of accents) { const s = el("span", "wl-dot"); s.setAttribute("aria-hidden", "true"); if (a.value) s.style.setProperty("--swatch", a.value); else s.classList.add("wl-dot-theme"); a.swatch = s; }
    acc.append(el("span", "wl-label", "Accent"), radios("theme", "accent", "Accent colour", accents, "wl-row"));
    b.append(acc, preview("Preview of the theme", mock()));
    // Swatches for the library themes (theme-library.js, loaded only for this step).
    if (!G.WaffleThemes && lazyHas("WaffleThemes")) L().need("WaffleThemes").then(() => { for (const s of b.querySelectorAll(".wl-swatch")) paint(s); }, () => {});
  }
  const fmt = n => String(Math.round(n * 10000) / 10000);
  const gridText = (mm, units) => units === "mil" ? fmt(mm / .0254) + " mil" : fmt(mm) + " mm";
  function bodyUnits(b) {
    b.append(radios("units", "", "Units", [{value: "mm", title: "Millimetres (mm)", help: "Metric parts and most fab houses"}, {value: "mil", title: "Mils (mil)", help: "Thousandths of an inch, as in many US designs"}], "wl-row"));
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
    const f = el("div", "wl-fields");
    f.append(select("units", "pcbGrid", "Board grid", grids), select("units", "schGrid", "Schematic grid", schGrids));
    const note = el("p", "wl-note"), keys = () => note.replaceChildren(...G.WaffleNavCommon.shortcutParts(t("For new projects and sheets.[ {toggle-units} switches the units of an open project.]")));
    ui.syncs.push(keys); keys();
    b.append(f, note);
    const svgNS = "http://www.w3.org/2000/svg", s = doc.createElementNS(svgNS, "svg"), cap = el("figcaption");
    s.setAttribute("viewBox", "0 0 160 60"); s.setAttribute("class", "wl-gridpic"); s.setAttribute("aria-hidden", "true");
    const draw = () => {
      s.replaceChildren();
      const g = +value("units", "pcbGrid"), step = Math.max(4, Math.min(20, g * 32));
      for (let x = 4; x < 160; x += step) for (let y = 4; y < 60; y += step) { const c = doc.createElementNS(svgNS, "circle"); c.setAttribute("cx", x.toFixed(1)); c.setAttribute("cy", y.toFixed(1)); c.setAttribute("r", ".9"); s.append(c); }
      const p = doc.createElementNS(svgNS, "path"); p.setAttribute("d", "M4 " + (4 + step * 2).toFixed(1) + "h" + (step * 3).toFixed(1) + "l" + (step * 2).toFixed(1) + " -" + (step * 2).toFixed(1) + "h" + (step * 3).toFixed(1)); p.setAttribute("class", "wl-gridpic-track"); s.append(p);
      cap.textContent = "Board grid " + gridText(g, value("units")) + " · a 0.25 mm track reads " + gridText(.25, value("units"));
    };
    ui.syncs.push(draw); draw();
    b.append(preview("Grid preview", s, cap));
  }
  function bodyMouse(b) {
    const mod = mac() ? "⌘" : "Ctrl";
    b.append(radios("mouse", "", "Mouse wheel", [{value: "zoom", title: "Wheel zooms", help: "A notched wheel zooms; Shift+wheel scrolls sideways"}, {value: "altium", title: "Wheel scrolls", help: "As in Altium: " + mod + "+wheel zooms"}], "wl-row"));
    const f = el("div", "wl-fields");
    f.append(select("mouse", "zoomAt", "Zoom towards", [["pointer", "The pointer"], ["centre", "The centre of the view"]]), check("mouse", "invertZoom", "Invert the zoom direction"));
    const dl = el("dl", "wl-keys wl-mouse");
    const fill = () => {
      const scroll = value("mouse") === "altium";
      dl.replaceChildren();
      for (const [k, v] of [["Wheel", scroll ? "Scrolls the view up and down" : "Zooms at the " + (value("mouse", "zoomAt") === "centre" ? "centre" : "pointer")],
        [mod + "+wheel", "Zooms"], ["Shift+wheel", "Scrolls sideways"], ["Right-drag", "Pans (a right-click without moving opens the menu)"],
        [K()?.phrase(t("Middle-drag[, hold {pan-hold} and drag]")), "Pans"], ["Side buttons", "Previous and next view"], ["Tilt or thumb wheel", "Pans sideways"],
        ["Trackpad", "Pinch zooms at the fingers; two fingers pan"]]) dl.append(el("dt", null, k), el("dd", null, v));
    };
    ui.syncs.push(fill); fill();
    b.append(f, preview("What the mouse does", dl), el("p", "wl-note", "Preferences › Mouse and Camera has the zoom speed, camera animation and edge scrolling."));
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
    b.append(radios("motion", "", "Animations", [{value: "system", title: "System", help: "Follow the device’s Reduce Motion setting"},
      {value: "full", title: "Full", help: "Sections expand, menus and dialogs grow, and the camera glides"}, {value: "reduce", title: "Reduced", help: "Menus, dialogs and sections fade in place"},
      {value: "off", title: "Off", help: "Every change shows at once"}], "wl-motion-options"));
    const stage = mock(), body = stage.querySelector(".wl-mock-body"), side = stage.querySelector(".wl-mock-side"), canvas = stage.querySelector(".wl-mock-canvas");
    const caption = el("figcaption"), list = el("ul", "wl-motion-list");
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
    b.append(preview("Animations preview", stage, caption), el("span", "wl-label", "What moves at this level"), list);
  }
  const EFF_TEXT = {auto: "Automatic", always: "Always", on: "Always", off: "Off", never: "Off"};
  // Automatic turns Efficiency mode on only in the system's power-saving mode, never for the battery alone.
  const EFF_AUTO = {mac: "Automatic: in Low Power Mode", windows: "Automatic: with energy saver", linux: "Automatic: in Power Saver mode", "": "Automatic: off in a browser"};
  const EFF_NOTE = {mac: "Efficiency mode gives up a little speed to save energy and keep the computer cooler and quieter. Automatic turns it on while Low Power Mode is on.",
    windows: "Efficiency mode gives up a little speed to save energy and keep the computer cooler and quieter. Automatic turns it on while energy saver or battery saver is on.",
    linux: "Efficiency mode gives up a little speed to save energy and keep the computer cooler and quieter. Automatic turns it on in the Power Saver power mode.",
    "": "Efficiency mode gives up a little speed to save energy and keep the computer cooler and quieter. A browser does not report power saving, so choose Always to use it here."};
  const effTitle = (e, m) => e.titles[m] || (m === "auto" ? EFF_AUTO[e.saver()] : null) || EFF_TEXT[m] || m;
  const REN_TEXT = {auto: ["Automatic", "The GPU where it is hardware-accelerated, else 2D"], gpu: ["GPU (WebGL2)", "Wherever WebGL2 exists"], "2d": ["2D", "The 2D canvas renderer"]};
  function bodyPerformance(b) {
    const r = renderer(), e = efficiency();
    if (r) {
      b.append(el("span", "wl-label", "Renderer"), radios("performance", "", "Renderer", r.modes.map(m => ({value: m, title: REN_TEXT[m]?.[0] || m, help: REN_TEXT[m]?.[1]})), "wl-row"));
      const now = el("p", "wl-note");
      let was = null;
      const show = () => { const d = r.describe(); now.textContent = d ? "In use: " + d : ""; };
      // The renderer switches a moment after the choice; read it again once it has.
      ui.syncs.push(() => { show(); if (was !== null && was !== r.get()) setTimeout(show, 300); was = r.get(); });
      b.append(now);
    }
    if (e) b.append(el("span", "wl-label", "Efficiency mode"), radios("performance", "efficiency", "Efficiency mode", e.modes.map(m => ({value: m, title: effTitle(e, m)})), "wl-row"),
      el("p", "wl-note", EFF_NOTE[e.saver()] || "Efficiency mode gives up a little speed to save energy and keep the computer cooler and quieter."));
  }
  const val = x => (x && typeof x === "object" && "v" in x ? x.v : x);
  function bodyFab(b) {
    const F = () => G.WaffleFabPresets;
    const list = () => [["", "Generic: Waffle's default rules"], ...(F()?.list?.() || []).map(p => [p.id, p.name, p.vendor])];
    b.append(select("fab", "", "Fab preset for new projects", list));
    const card = el("div", "wl-fab");
    const fill = () => {
      card.replaceChildren();
      const id = value("fab"), p = id ? F()?.get?.(id) : null;
      if (!p) { card.append(el("strong", null, "Generic"), el("span", null, "Design rules, layer stack and outputs start from Waffle's defaults. Design › Apply fab profile… applies a fab house to a board at any time.")); return; }
      const lim = p.limits || {}, bd = p.build || {};
      card.append(el("strong", null, p.name), el("span", null, p.summary || ""));
      const dl = el("dl", "wl-keys");
      for (const [k, v] of [["Layers", p.layers], ["Track / space", val(lim.track) && val(lim.space) ? val(lim.track) + " / " + val(lim.space) + " mm" : ""], ["Thickness", val(bd.thickness) ? val(bd.thickness) + " mm" : ""], ["Finish", val(bd.finish)]])
        if (v) dl.append(el("dt", null, k), el("dd", null, String(v)));
      card.append(dl);
    };
    ui.syncs.push(fill); fill();
    b.append(preview("Fab preset details", card), el("p", "wl-note", "New projects (File › New, and the blank project on the start page) start with these rules, stack-up and order files. Templates keep their own. Check the fab's current capabilities before ordering."));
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
    b.append(el("p", "wl-text", "Waffle includes an MCP server, so an AI client (Claude, Cursor, VS Code, Codex…) can read a saved project, check it and propose edits that you review here before anything changes."));
    let which = "cli";
    const pre = el("pre", "wl-code"), code = el("code");
    pre.append(code); pre.tabIndex = 0; pre.setAttribute("aria-label", "MCP configuration");
    const g = el("div", "wl-options wl-row"), name = nextId("ai");
    g.setAttribute("role", "radiogroup"); g.setAttribute("aria-label", "Configuration format");
    for (const [v, t] of [["cli", "Claude Code command"], ["json", "JSON (Claude Desktop, Cursor…)"]]) {
      const l = el("label", "wl-option ui-choice ui-choice-focus"), i = el("input"); i.type = "radio"; i.name = name; i.value = v; i.checked = v === which;
      i.onchange = () => { which = v; code.textContent = texts[v]; };
      l.append(i, el("span", "wl-option-text", t)); g.append(l);
    }
    code.textContent = texts[which];
    const row = el("div", "wl-actions");
    row.append(button("Copy", () => {
      const done = () => { mark("ai", "done"); say("Copied. Paste it where your AI client keeps its MCP servers."); sync(); };
      try { G.navigator.clipboard.writeText(texts[which]).then(done, () => { selectText(pre); say("Select and copy the text above (" + (mac() ? "⌘" : "Ctrl") + "+C)."); }); } catch { selectText(pre); }
    }, "wl-small"), button("More clients…", () => ui.sp?.run?.("mcp"), "wl-small"));
    b.append(g, pre, row, el("p", "wl-note wl-privacy", "Waffle never writes another app's configuration files: you copy this text and paste it yourself. Waffle sends nothing anywhere by itself; the server runs on this computer and only answers the client you connect."));
  }
  function selectText(n) { try { const r = doc.createRange(); r.selectNodeContents(n); const s = G.getSelection(); s.removeAllRanges(); s.addRange(r); } catch {} }
  function bodyLanguage(b) {
    b.append(select("language", "", "Language", () => [["system", "System default"], ...languages().map(l => [l.id, l.native && l.native !== l.name ? l.native + " – " + l.name : l.name])]),
      el("p", "wl-note", "Menus, the status bar, the start page and Preferences switch at once; restart Waffle to switch everything."));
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
  function body(id, into, inDialog) {
    ui.syncs = into.syncs ||= [];
    if (!into.dataset.built) { into.dataset.built = "1"; DEFS[id][2](into, inDialog); }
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
  // The kit, loaded by the dialog before it builds anything (the start page's cards need none).
  let setupDialog, kit = null;
  async function reopen() {
    if (setupDialog?.open) { focus(); return setupDialog; }
    const Kit = kit = await L().need("WaffleUIKit");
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
    const listed = {root: split, always: true,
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
          // The step's title heads its first controls; the sections it brings follow.
          const box = body(id, el("div"), true), nodes = [...box.childNodes], first = nodes.findIndex(n => n.matches?.(".ui-section"));
          const lead = first < 0 ? nodes : nodes.slice(0, first);
          part = {syncs: box.syncs, nodes: lead.length ? [Kit.section(DEFS[id][0], {}, ...lead), ...nodes.slice(lead.length)] : nodes};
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
