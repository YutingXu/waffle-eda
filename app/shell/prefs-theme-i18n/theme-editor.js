"use strict";
// WaffleThemeEditor: View › Theme › Customise theme… (docs/themes.md). Every UI token, PCB system
// and layer colour, schematic colour and syntax colour can be changed on top of a base theme, with
// a live preview, a contrast check per text pair, Export theme… (a self-contained atrium-theme
// JSON file) and Import theme… (Waffle or VS Code theme JSON). Saved edits are one of "your themes".
// Lazy; needs WaffleThemes. Colours go through the library's validation; nothing else is read.
globalThis.WaffleThemeEditor = (() => {
  const T = globalThis.WaffleTheme, C = T.color, doc = globalThis.document, Lib = () => globalThis.WaffleThemes;
  // Translatable text (docs/translating.md): each English string is defined once under "themes.<slug>".
  const t = globalThis.WaffleThemePicker.labelTranslator();
  // i18n-defs: messages with placeholders, and lower-case ones (docs/translating.md).
  globalThis.WaffleI18n?.define?.({"themes.name_customised": "{name} (customised)", "themes.hex": "hex", "themes.reset_what": "Reset {what}",
    "themes.not_a_hex_colour": "{v} is not a hex colour like #3794ff.",
    "themes.pair_needs_min": "{token} on {on}: {r}:1 (needs {min}:1)", "themes.failing_pair": "{token} on {on} {r}:1 ({min}:1)",
    "themes.n_pairs_below_minimum": "{n} pairs below the minimum:", "themes.n_pairs_below_minimum_one": "{n} pair below the minimum:", "themes.closest_pair": "Closest pair {a} / {b}: ΔE {d}",
    "themes.closest_pair_deuteranopia": "With deuteranopia: ΔE {d} {pair}",
    "themes.theme_saved_name": "Theme saved: {name}", "themes.exported_file": "Exported {file}.",
    "themes.imported_name_save_to_keep": "Imported {name}; save to keep your changes on top of it.",
    "themes.import_failed_why": "Import failed: {why}"});
  // Rendered text in these roots is matched against the catalogue, so a live language switch updates it.
  globalThis.WaffleI18n?.scope?.(".the-dialog", ["themes"]);
  const host = () => globalThis.WaffleNavHost, K = () => globalThis.WaffleUIKit;
  const el = (tag, cls, text) => K().el(tag, cls, text);

  // Token groups, in the order a designer works through them. Anything not listed is under "Other".
  const GROUPS = [
    ["Surfaces", ["app", "chrome", "panel", "panel-head", "raised", "hover", "pressed", "field", "menu-bg", "tab-bg", "tab-hover", "soft", "canvas-bg", "bar-bg", "ls-bg", "layer-on", "button", "button-hover"]],
    ["Text", ["ink", "muted", "faint", "ink-bright", "ink-strong", "head-ink", "chrome-ink", "tool-ink", "tab-ink", "tab-hover-ink", "coords-ink", "soft-ink", "icon-ink", "dim-ink", "caption-ink", "split-ink"]],
    ["Accent and selection", ["accent", "on-accent", "on-accent-2", "accent-btn-ink", "selection", "selection-ink", "sel-sub-ink", "focus", "primary", "on-primary", "primary-line"]],
    ["Status", ["danger", "warning", "info", "error-ink", "warn-ink", "ok-ink", "bad-ink", "danger-fill", "on-danger", "err-mark", "warn-mark", "ok-mark", "km-warn", "ls-ink", "diff-changed", "diff-added", "diff-removed"]],
    ["Lines", ["line", "line-strong", "divider", "rule", "bar-line", "button-line", "input-line", "ok-line", "warn-line", "bad-line", "conflict-line", "badge-line"]],
    ["Icons", ["icon-folder", "icon-sch", "icon-pcb"]]
  ];
  const SYSTEM_NAMES = () => globalThis.WafflePCBAppearance?.systemNames || {};
  let ui = null, state = null;

  // The document being edited: {name, type, extends, colors, canvas, syntax}.
  function startFrom(id) {
    const e = Lib().get(id), d = e?.doc || Lib().get("dark").doc;
    if (e?.source === "user") return {id, doc: JSON.parse(JSON.stringify(d))};
    return {id: null, doc: {"atrium-theme": 1, name: t("themes.name_customised", {name: d.name}), type: d.type, extends: e ? id : "dark", colors: {}, canvas: {pcb: {system: {}, layers: {}}, sch: {}}, syntax: {}}};
  }
  const tidy = d => {
    const out = JSON.parse(JSON.stringify(d));
    const cv = out.canvas || {};
    if (cv.pcb) { if (!Object.keys(cv.pcb.system || {}).length) delete cv.pcb.system; if (!Object.keys(cv.pcb.layers || {}).length) delete cv.pcb.layers; if (!Object.keys(cv.pcb).length) delete cv.pcb; }
    if (cv.sch && !Object.keys(cv.sch).length) delete cv.sch;
    if (!Object.keys(cv).length) delete out.canvas;
    for (const k of ["colors", "syntax", "palette"]) if (out[k] && !Object.keys(out[k]).length) delete out[k];
    return out;
  };

  function open(id = T.effectivePreset()) {
    if (!doc?.body) return null;
    if (ui?.d.open) { render(); preview(); return ui.d; }
    state = {...startFrom(id === Lib().PREVIEW_ID ? "dark" : id), dirty: false};
    build(); render(); preview();
    return ui.d;
  }
  // A banded large dialog: name, base and filter in the toolbar band, the colours beside their contrast report.
  function build() {
    const k = K(), name = k.field({label: t("Theme name")}), base = k.select([], {label: t("Base theme")});
    name.maxLength = 80;
    const searchWrap = k.search({placeholder: t("Filter colours")}), search = searchWrap.input;
    const list = el("div", "the-list"), side = el("aside", "the-side"), body = el("div", "ui-split");
    side.setAttribute("aria-label", t("Contrast"));
    let width = 280;
    body.append(list, k.splitter({label: t("Resize the contrast pane"), onResize: dx => {
      width = Math.max(200, Math.min(480, width - dx)); body.style.setProperty("--ui-split-list", "calc(100% - " + (width + 1) + "px)");
    }}), side);
    // One status line for the dialog's life: a live region is announced only if it exists before its text arrives.
    const line = k.statusLine("");
    const d = WaffleShell.dialog({scope: "app", title: t("Customise theme"), size: "large", status: line, height: 640, labelWidth: 160, className: "the-dialog",
      toolbar: [k.toolbarField(t("Name"), name), k.toolbarField(t("Based on"), base), "->", searchWrap], body: [body],
      initialFocus: () => name,
      actions: [
        {label: t("Import theme…"), role: "utility", title: t("Waffle or VS Code theme JSON"), run: () => { importTheme(); return false; }},
        {label: t("Export theme…"), role: "utility", title: t("A self-contained Waffle theme JSON file"), run: () => { exportTheme(); return false; }},
        {label: t("Restore defaults"), role: "utility", title: t("Drop every customised colour"), run: () => {
          const keep = state.doc; state.doc = {...startFrom(keep.extends || "dark").doc, name: keep.name}; state.dirty = true; render(); preview(); return false;
        }},
        {label: t("Cancel"), role: "dismiss", run: cancel},
        {label: t("Save"), role: "primary", default: false, run: save}]});
    name.addEventListener("input", () => { state.doc.name = name.value || t("Untitled theme"); state.dirty = true; });
    base.addEventListener("change", () => { const keep = state.doc; state.doc = {...keep, extends: base.value, type: Lib().get(base.value).doc.type}; state.dirty = true; render(); preview(); });
    search.addEventListener("input", () => filter(search.value));
    // The band holds the theme's name, base and filter; it does not repeat the dialog's name.
    d.querySelector(".ui-sheet-toolbar").removeAttribute("aria-label");
    ui = {d, name, base, search, searchWrap, list, side, line};
  }
  const status = (text, error) => {
    ui.line.querySelector(".ui-status-text").textContent = text || "";
    if (error) ui.line.dataset.tone = "danger"; else delete ui.line.dataset.tone;
  };
  // One row: the colour's name, its well and hex, the worst contrast it has (text tokens) and a reset when customised.
  function row(label, key, get, set, def, sub) {
    const k = K(), well = k.colorWell({label}), text = k.field({label: label + " " + t("themes.hex")}), badge = k.badge("");
    text.maxLength = 9; text.spellcheck = false;
    const reset = k.iconButton("undo", t("themes.reset_what", {what: label}), {size: "sm", run: () => { set(null); changed(); }});
    reset.title = t("Use the base theme's colour"); reset.classList.add("the-reset");
    const value = el("span", "the-value");
    value.append(well, text, badge, reset);
    // A canvas colour's stored key is its muted line, under the value.
    const r = k.propRow(label, value, {help: sub});
    r.dataset.search = (label + " " + key + " " + (sub || "")).toLowerCase(); r.dataset.key = key;
    const show = () => { const own = get(), v = own || def(); well.value = C.hex(v) || "#000000"; if (doc.activeElement !== text) text.value = v || ""; reset.disabled = !own; r.toggleAttribute("data-own", !!own); };
    const changed = () => { state.dirty = true; show(); preview(); };
    well.addEventListener("input", () => { set(well.value); changed(); });
    text.addEventListener("change", () => { const v = text.value.trim(); if (!v) { set(null); changed(); return; } if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) { status(t("themes.not_a_hex_colour", {v}), true); show(); return; } set(v.toLowerCase()); changed(); });
    r._show = show; r._badge = badge;
    return r;
  }
  const section = (title, rows) => K().section(t(title), {}, ...rows);
  function render() {
    const d = state.doc, L = Lib();
    ui.name.value = d.name;
    ui.base.replaceChildren(...L.list().filter(x => x.id !== state.id).map(x => { const o = el("option", null, x.name); o.value = x.id; return o; }));
    ui.base.value = d.extends || "dark"; ui.base.disabled = !d.extends;
    const baseR = () => L.resolved(d.extends || "dark") || L.resolved("dark");
    d.colors ||= {}; d.canvas ||= {}; d.canvas.pcb ||= {}; d.canvas.pcb.system ||= {}; d.canvas.pcb.layers ||= {}; d.canvas.sch ||= {}; d.syntax ||= {};
    const tok = k => row("--" + k, k, () => d.colors[k], v => { if (v) d.colors[k] = v; else delete d.colors[k]; }, () => baseR().tokens[k]);
    const listed = new Set(GROUPS.flatMap(g => g[1]));
    const sections = GROUPS.map(([g, keys]) => section(g, keys.map(tok)));
    const rest = T.TOKENS.filter(k => !listed.has(k));
    if (rest.length) sections.push(section("Other", rest.map(tok)));
    const sysNames = SYSTEM_NAMES();
    sections.push(section("PCB canvas", L.SYSTEM.map(k => row(sysNames[k] || k, "pcb." + k, () => d.canvas.pcb.system[k], v => { if (v) d.canvas.pcb.system[k] = v; else delete d.canvas.pcb.system[k]; }, () => baseR().canvas.pcb.system[k], k))));
    const layers = ["Top", "Bottom", ...Array.from({length: 12}, (_, i) => "Inner " + (i + 1)), "Silk", "Bottom silk", "Multi", "Top mask", "Bottom mask", "Top paste", "Bottom paste", "Keepout", "Mechanical"]; // i18n-ignore: layer names
    const P = globalThis.WafflePCBAppearance;
    sections.push(section("PCB layers", layers.map(k => row(WaffleLayers.name(k), "layer." + k, () => d.canvas.pcb.layers[k], v => { if (v) d.canvas.pcb.layers[k] = v; else delete d.canvas.pcb.layers[k]; },
      () => baseR().canvas.pcb.layers[k] || P?.defaultColor?.(k) || "#808080", k))));
    sections.push(section("Schematic canvas", ["workspace", "paper", "grid"].map(k => row(t({workspace: "Workspace", paper: "Sheet", grid: "Sheet grid"}[k]), "sch." + k, () => d.canvas.sch[k], v => { if (v) d.canvas.sch[k] = v; else delete d.canvas.sch[k]; }, () => baseR().canvas.sch[k]))));
    sections.push(section("Scripting console syntax", L.SYNTAX.map(k => row(k, "syntax." + k, () => d.syntax[k], v => { if (v) d.syntax[k] = v; else delete d.syntax[k]; }, () => baseR().syntax[k]))));
    ui.list.replaceChildren(...sections);
    for (const r of ui.list.querySelectorAll("[data-key]")) r._show();
    filter(ui.search.value);
  }
  function filter(q) {
    q = String(q || "").trim().toLowerCase();
    for (const r of ui.list.querySelectorAll("[data-key]")) r.hidden = !!q && !r.dataset.search.includes(q);
    for (const s of ui.list.querySelectorAll(".ui-section")) s.hidden = ![...s.querySelectorAll("[data-key]")].some(r => !r.hidden);
    ui.searchWrap.setCount?.(q ? ui.list.querySelectorAll("[data-key]:not([hidden])").length : null);
  }
  let timer = 0;
  function preview() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!ui?.d.open) return;
      try {
        const r = Lib().preview(tidy(state.doc));
        contrastReport(r); status("");
        try { globalThis.WaffleNavHost?.redraw?.(); } catch {}
      } catch (e) { status(e.message, true); }
    }, 40);
  }
  // Text pairs below their minimum, worst first; each row shows its own worst pair.
  function contrastReport(r) {
    const k = K(), worst = new Map();
    for (const c of r.report.contrast) { const w = worst.get(c.token); if (!w || c.ratio / c.min < w.ratio / w.min) worst.set(c.token, c); }
    const onLabel = c => c.tint ? "--" + c.tint + " / --" + c.on : "--" + c.on;
    for (const row of ui.list.querySelectorAll("[data-key]")) {
      const c = worst.get(row.dataset.key), badge = row._badge;
      badge.textContent = c ? c.ratio.toFixed(1) + ":1" : ""; badge.hidden = !c;
      if (c && c.ratio < c.min) badge.dataset.tone = "danger"; else delete badge.dataset.tone;
      badge.title = c ? t("themes.pair_needs_min", {token: "--" + c.token, on: onLabel(c), r: c.ratio, min: c.min}) : "";
    }
    const bad = r.report.contrast.filter(c => c.ratio < c.min).sort((a, b) => a.ratio / a.min - b.ratio / b.min);
    const L = r.report.layers, contrast = [];
    if (!bad.length) contrast.push(k.notice({tone: "success", text: t("Every text pair meets WCAG AA (4.5:1; 3:1 for focus rings and markers).")}));
    else {
      contrast.push(k.notice({tone: "warning", text: t(bad.length === 1 ? "themes.n_pairs_below_minimum_one" : "themes.n_pairs_below_minimum", {n: bad.length})}));
      contrast.push(k.list(bad.map(c => {
        const pair = el("span", "the-pair"), a = el("i"), b = el("i");
        a.style.setProperty("--swatch", C.hex(r.tokens[c.token])); b.style.setProperty("--swatch", c.fill || C.hex(r.tokens[c.on]));
        pair.append(a, b);
        return k.row({title: t("themes.failing_pair", {token: "--" + c.token, on: onLabel(c), r: c.ratio.toFixed(2), min: c.min}), icon: pair, run: () => {
          const row = ui.list.querySelector('[data-key="' + c.token + '"]'); row?.scrollIntoView({block: "center"}); row?.querySelector("input")?.focus();
        }});
      }), {role: "list", label: t("Contrast")}));
    }
    const closest = el("p", null, t("themes.closest_pair", {a: L.closest.a, b: L.closest.b, d: L.minDeltaE}));
    if (L.minDeltaE < 25) closest.dataset.tone = "warning";
    ui.side.replaceChildren(section("Contrast", contrast), section("Copper layers", [closest,
      el("p", "the-muted", t("themes.closest_pair_deuteranopia", {d: L.minDeltaEDeuteranopia, pair: "(" + L.closestDeuteranopia.a + " / " + L.closestDeuteranopia.b + ")"}))]));
  }
  function save() {
    try {
      const L = Lib(), id = L.saveUser(tidy(state.doc), state.id || undefined);
      state.id = id; state.dirty = false; L.select(id);
      globalThis.WaffleThemePicker?.forget?.(id); globalThis.WaffleThemePicker?.refresh?.();
      try { host()?.info?.(t("themes.theme_saved_name", {name: state.doc.name})); } catch {}
    } catch (e) { status(e.message, true); return false; }
  }
  function cancel() { T.revert(); }
  async function exportTheme() {
    status("");
    try {
      const text = JSON.stringify(Lib().flatten(tidy(state.doc)), null, 2) + "\n", name = (state.doc.name || "theme").toLowerCase().replace(/[^a-z0-9]+/g, "-") + ".waffle-theme.json";
      const H = host();
      if (H?.exportFile) { if (await H.exportFile(name, text) === false) return; }
      else globalThis.WaffleThemePicker?.exportFile?.();
      status(t("themes.exported_file", {file: name}));
    } catch (e) { status(e.message, true); }
  }
  function importTheme() {
    const f = el("input"); f.type = "file"; f.accept = ".json,.jsonc,application/json"; f.hidden = true; doc.body.append(f);
    f.onchange = async () => {
      const file = f.files?.[0]; f.remove(); if (!file) return;
      try {
        const r = await Lib().importText(await file.text(), {select: false});
        if (r.settings) { status(t("That was an appearance settings file; it was applied.")); return; }
        state = {...state, ...startFrom(r.id)}; render(); preview();
        status(t("themes.imported_name_save_to_keep", {name: r.doc.name}));
      } catch (e) { status(t("themes.import_failed_why", {why: e.message}), true); }
    };
    f.click();
  }
  function attach(h) { h?.registerAction?.("theme-editor", () => open()); }
  if (doc) { if (globalThis.WaffleNavHost) attach(globalThis.WaffleNavHost); else globalThis.WaffleNavCommon?.ready?.(attach); }
  return Object.freeze({open, GROUPS, isOpen: () => !!ui?.d.open});
})();
