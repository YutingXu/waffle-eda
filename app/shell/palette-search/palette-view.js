"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
// The view for the shared Command Centre and Insert palette. Search, ranking,
// placement, and extension dispatch belong to palette.js and its providers.
globalThis.WafflePaletteView = (() => {
  const C = globalThis.WaffleNavCommon;
  const t = globalThis.WaffleI18n.define({
    "palette.command_name": "Quick search",
    "palette.insert_name": "Quick search",
    "palette.search": "Search commands, parts, nets, or settings",
    "palette.search_components": "Search components",
    "palette.commands": "Type a command",
    "palette.objects": "Designator, net or pad",
    "palette.documents": "Document or recent file",
    "palette.position": "X, Y",
    "palette.insert_search": "Find something to insert",
    "palette.close": "Close",
    "palette.back": "Back to results",
    "palette.results": "Results",
    "palette.group_objects": "Objects",
    "palette.result": "1 result",
    "palette.result_count": "{count} results",
    "palette.result_range": "{shown} of {total} results",
    "palette.searching": "Searching…",
    "palette.no_commands": "No matching commands.",
    "palette.no_objects": "No matching designator, net or pad.",
    "palette.no_results": "No matching results.",
    "palette.preview": "Result preview",
    "palette.preview_symbol": "Symbol for {name}",
    "palette.preview_footprint": "Footprint for {name}",
    "palette.preview_scene": "Preview of {name}",
    "palette.actions": "Actions",
    "palette.insert": "Insert",
    "palette.goto": "Go to",
    "palette.open": "Open",
    "palette.run": "Run",
    "palette.copy": "Copy",
    "palette.group_top": "Top hit",
    "palette.group_recent": "Recent",
    "palette.group_suggested_pcb": "Suggested for PCB",
    "palette.group_suggested_schematic": "Suggested for schematic",
    "palette.group_insert": "Insert",
    "palette.group_commands": "Commands",
    "palette.group_jumps": "Jumps",
    "palette.group_answer": "Answer",
    "palette.group_documents": "Documents",
    "palette.group_components": "Components",
    "palette.group_pins_pads": "Pins and pads",
    "palette.group_nets": "Nets",
    "palette.group_ports": "Ports and labels",
    "palette.group_library": "Library",
    "palette.group_files": "Files",
    "palette.group_recent_files": "Recent files",
    "palette.group_settings": "Settings",
    "palette.group_help": "Help",
    "palette.group_notebook": "Notebook",
    "palette.group_clipboard": "Clipboard",
    "palette.help": "Use arrow keys to choose, {activate} to act, and Escape to close.",
    "palette.options_help": "Use Tab when options are available, or {shortcut} for actions.",
    "palette.widen_one": "1 match found across All",
    "palette.widen_many": "{count} matches found across All",
    "palette.widen_action": "Search all for “{query}”"
  });

  const artworkAspects = new WeakMap();
  const GROUPS = new Map([
    ["Top hit", "palette.group_top"], ["Recent", "palette.group_recent"],
    ["Suggested for PCB", "palette.group_suggested_pcb"], ["Suggested for schematic", "palette.group_suggested_schematic"],
    ["Insert", "palette.group_insert"], ["Commands", "palette.group_commands"],
    ["Jumps", "palette.group_jumps"], ["Answer", "palette.group_answer"], ["Actions", "palette.actions"],
    ["Documents", "palette.group_documents"], ["Objects", "palette.group_objects"], ["Components", "palette.group_components"], ["Pins and pads", "palette.group_pins_pads"],
    ["Nets", "palette.group_nets"],
    ["Ports and labels", "palette.group_ports"], ["Library", "palette.group_library"], ["Files", "palette.group_files"],
    ["Recent files", "palette.group_recent_files"], ["Settings", "palette.group_settings"], ["Help", "palette.group_help"],
    ["Notebook", "palette.group_notebook"], ["Clipboard", "palette.group_clipboard"]
  ]);
  const ICONS = {
    command:"command", setting:"settings", document:"schematic", file:"folder", recent:"folder", library:"chip",
    component:"chip", part:"chip", pin:"via", pad:"via", port:"label", net:"route", netclass:"route", location:"dcallout",
    insert:"plus", clipboard:"new", snippet:"new", notebook:"comment", widget:"dtable", table:"dtable",
    text:"dtext", math:"measure", calc:"measure", answer:"measure", frame:"project", help:"book"
  };
  const CATEGORY_ICONS = {
    file:"folder", edit:"select", view:"dview", project:"project", place:"plus", design:"board",
    tools:"settings", reports:"dtable", route:"route", routing:"route", window:"dview", panels:"layers", help:"book"
  };
  const ACTION_ICONS = {
    new:"new", open:"open", save:"save", "save-all":"save", "save-as":"save", "save-copy":"save", undo:"undo", redo:"redo",
    cut:"select", copy:"select", paste:"plus", delete:"delete", "zoom-in":"plus", "zoom-out":"minus",
    fit:"fit", "fit-objects":"fit", "fit-document":"fit", grid:"grid", "grid-picker":"grid", "toggle-units":"measure",
    rotate:"rotate", "rotate-cw":"rotate", "camera-turn-reset":"rotate", "camera-turn-right":"rotate", "camera-turn-left":"rotate",
    route:"route", via:"via", "polygon-pour":"polygon", "pcb-pour-cutout":"polygon", pan:"pan", "new-schematic":"schematic", "new-pcb":"board", "new-drawing":"drawing",
    preferences:"settings", "keyboard-shortcuts":"command", "export-pdf":"drawing", print:"drawing"
  };
  const actionsKey = e => !e.isComposing && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k";
  const textKey = value => value?.trim().replace(/[.?!…]+$/, "").toLowerCase();
  const sameText = (a, b) => textKey(a) === textKey(b);
  const containsWords = (title, phrase) => (" " + textKey(title).replaceAll(": ", " ") + " ").includes(" " + textKey(phrase) + " ");
  function resultTitle(entry) {
    const label = text(entry.label);
    const separator = label.indexOf(": ");
    if (entry.kind !== "command" || separator < 0) return label;
    const own = label.slice(separator + 2);
    return containsWords(own, label.slice(0, separator)) ? own : label;
  }
  function breadcrumbs(entry, group, label = resultTitle(entry)) {
    const detail = text(entry.detail), menuPath = entry.kind === "command" && detail.includes(" › ");
    const crumbs = menuPath ? detail.split(" › ") : [detail];
    if (menuPath && sameText(crumbs.at(-1), entry.label.split(": ").at(-1))) crumbs.pop();
    const kept = crumbs.filter((crumb, i) => crumb && !sameText(crumb, label) && !(i === 0 && entry.kind === "command" && sameText(crumb, group)) &&
      !(menuPath && i > 0 && containsWords(label, crumb)) && !crumbs.slice(0, i).some(other => sameText(crumb, other)));
    const source = text(entry.source);
    return {detail:kept.join(" › "), source:source && ![label, group, ...kept].some(other => sameText(source, other)) ? source : ""};
  }
  const text = (value, limit = 600) => typeof value === "string" ? value.slice(0, limit) : "";
  function artworkAspect(def, kind) {
    const A = globalThis.Waffle, geometry = A.geometries(def, kind);
    if (!geometry) return 2;
    if (!artworkAspects.has(geometry)) {
      const box = A.bounds(A.symbolPoints(geometry));
      const ratio = box ? (box[2] - box[0]) / Math.max(.2, box[3] - box[1]) : 2;
      artworkAspects.set(geometry, Math.min(3.6, Math.max(1, ratio)));
    }
    return artworkAspects.get(geometry);
  }
  const knownIcons = new Map();
  function glyph(name, fallback = "plus") {
    const icon = typeof name === "string" && /^(?:i-)?[a-z][a-z-]{0,31}$/.test(name) && name.replace(/^i-/, "");
    if (!icon) return C.icon(fallback);
    let ok = knownIcons.get(icon);
    if (ok === undefined) { ok = !!document.getElementById("i-" + icon); knownIcons.set(icon, ok); }
    return C.icon(ok ? icon : fallback);
  }
  function button(label, run, icon, cls = "") {
    const b = C.el("button", icon ? null : label, "ui-button nav-palette-btn" + cls);
    b.dataset.variant = cls.includes("is-primary") ? "primary" : icon ? "quiet" : "secondary";
    b.type = "button";
    if (icon) {b.setAttribute("aria-label", label); b.append(glyph(icon));}
    if (run) b.addEventListener("click", run);
    return b;
  }
  // Clipboard thumbnails are small, host-generated PNGs. Do not load remote artwork or SVG here.
  const thumbnail = url => globalThis.WaffleBase64.pngDataUri(url, {maxLength: 1000000, maxSide: 512});
  function picture(url, alt) {
    const src = thumbnail(url);
    if (!src) return null;
    const img = C.el("img"); img.alt = text(alt); img.src = src;
    return img;
  }
  const equationInk = element => {
    const style = getComputedStyle(element);
    return style.getPropertyValue("--ink").trim() || style.color;
  };
  // Always put a readable string in the tree before requesting an offline renderer.
  function detailEquation(source, display, budget) {
    const tex = text(source, 2000);
    const host = C.el("span", tex, "nav-palette-detail-equation" + (display ? " is-display" : ""));
    host.setAttribute("role", "math"); host.setAttribute("aria-label", tex);
    if (!tex || budget.equations < 1) return host;
    budget.equations--;
    Promise.resolve().then(async () => {
      if (!host.isConnected) return;
      const M = globalThis.WaffleMath || await globalThis.WaffleLazy?.need("WaffleMath");
      if (!M || !host.isConnected) return;
      const layout = M.layout(tex, {display}), size = display ? 23 : 17;
      if (layout.errors?.length || !layout.commands?.length) return;
      const bounds = M.noteDimensions(layout, size), w = Math.ceil(bounds.w) + 2, h = Math.ceil(bounds.h) + 2;
      const ratio = Math.min(2, globalThis.devicePixelRatio || 1);
      const width = Math.ceil(w * ratio), height = Math.ceil(h * ratio), area = width * height;
      if (!(w > 0 && h > 0 && w <= 1024 && h <= 512 && area <= budget.pixels)) return;
      const canvas = C.el("canvas");
      canvas.width = width; canvas.height = height;
      canvas.style.width = w + "px";
      canvas.setAttribute("aria-hidden", "true");
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.scale(ratio, ratio);
      M.draw(ctx, layout, {x: bounds.dx + 1, y: bounds.dy + 1, size, ink: equationInk(host)});
      budget.pixels -= area;
      const transcription = C.el("span", layout.plain || tex, "nav-palette-detail-equation-text");
      host.setAttribute("aria-label", transcription.textContent);
      host.replaceChildren(canvas, transcription);
    }).catch(() => {}); // The escaped source remains readable if layout is unavailable.
    return host;
  }
  function detailRichText(body, budget) {
    const host = C.el("div", null, "nav-palette-rich-text");
    if (!Array.isArray(body?.blocks) || body.blocks.length > 16) return host;
    const blocks = [];
    let remaining = 8192;
    for (const b of body.blocks) {
      if (!Array.isArray(b?.runs) || b.runs.length > 32) continue;
      const runs = [];
      for (const r of b.runs) {
        if (!remaining || !budget.runs || !budget.chars || !["text", "math"].includes(r?.type)) continue;
        const key = r.type === "text" ? "text" : "tex", value = text(r[key], Math.min(2000, remaining, budget.chars));
        if (!value) continue;
        remaining -= value.length; budget.chars -= value.length; budget.runs--;
        const run = {type: r.type, [key]: value};
        for (const mark of ["bold", "italic", "underline", "strike", "code"]) if (r[mark] === true) run[mark] = true;
        runs.push(run);
      }
      if (runs.length) blocks.push({style: b.style, checked: b.checked === true, runs});
    }
    host.textContent = blocks.map(b => b.runs.map(r => r.text || r.tex).join("")).join("\n");
    if (!blocks.length) return host;
    Promise.resolve().then(async () => {
      if (!host.isConnected) return;
      const N = globalThis.WaffleNotebook || await globalThis.WaffleLazy?.need("WaffleNotebook");
      if (!host.isConnected || !N?.validate({blocks})) return;
      const fragment = document.createDocumentFragment();
      let group, previousStyle;
      for (const b of blocks) {
        const list = ["bullet", "number", "check"].includes(b.style);
        const el = C.el(list ? "li" : ["h1", "h2", "h3"].includes(b.style) ? b.style : "p");
        if (list) {
          if (previousStyle !== b.style) { group = C.el(b.style === "number" ? "ol" : "ul"); fragment.append(group); }
          group.append(el);
          if (b.style === "check") {
            group.classList.add("is-checklist");
            const box = C.el("input"); box.className = "ui-checkbox"; box.type = "checkbox"; box.disabled = true; box.checked = b.checked;
            const label = C.el("label"); label.append(box); el.append(label);
          }
        } else fragment.append(el);
        const target = el.querySelector("label") || el;
        for (const r of b.runs) {
          let content = r.type === "math" ? detailEquation(r.tex, false, budget) : document.createTextNode(r.text);
          for (const [mark, tag] of [["bold", "strong"], ["italic", "em"], ["underline", "u"], ["strike", "s"], ["code", "code"]]) {
            if (r[mark]) { const wrapper = C.el(tag); wrapper.append(content); content = wrapper; }
          }
          target.append(content);
        }
        previousStyle = b.style;
      }
      host.replaceChildren(fragment);
    }).catch(() => {});
    return host;
  }
  function actionLabel(entry) {
    if (entry?.primaryLabel) return text(entry.primaryLabel);
    if (entry?.kind === "answer") return t("palette.copy");
    if (entry?.kind === "command") return t("palette.run");
    if (["location", "object", "component", "pin", "port", "net", "netclass"].includes(entry?.kind)) return t("palette.goto");
    if (["library", "insert", "widget", "snippet", "clipboard"].includes(entry?.kind)) return t("palette.insert");
    return t("palette.open");
  }

  const PREVIEW_MAX_ITEMS = 800, PREVIEW_DRAW_BUDGET_MS = 8;
  const WARM_ROW_LIMIT = 80, WARM_GROUP_LIMIT = 24;
  function selectPreviewItems(candidates, item, netIds) {
    if (candidates.length <= PREVIEW_MAX_ITEMS) return candidates;
    const out = [], picked = new Set();
    const keep = it => { if (it && !picked.has(it)) { picked.add(it); out.push(it); } };
    if (item) keep(item);
    for (const it of candidates) {
      if (it.kind === "board" || it.kind === "outline" || it.kind === "polygon") {
        keep(it);
        if (out.length >= 160) break;
      }
    }
    if (netIds?.length) {
      const idSet = new Set(netIds);
      for (const it of candidates) {
        if (idSet.has(it.id)) {
          keep(it);
          if (out.length >= 480) break;
        }
      }
    }
    const remaining = PREVIEW_MAX_ITEMS - out.length;
    if (remaining > 0) {
      const step = Math.max(1, Math.ceil(candidates.length / remaining));
      for (let i = 0; i < candidates.length && out.length < PREVIEW_MAX_ITEMS; i += step) keep(candidates[i]);
    }
    return out;
  }
  function renderScenePreview(canvas, scene) {
    const art = globalThis.WaffleCanvas?.schematicArtwork;
    if (!art || !scene?.doc || !canvas.isConnected) return;
    const {doc, defs, item, target, netBox, netIds, viewQuery} = scene;
    const rect = canvas.getBoundingClientRect();
    const w = Math.round(rect.width), h = Math.round(rect.height);
    if (!w || !h) return;
    const dpr = Math.min(3, Math.max(1, globalThis.devicePixelRatio || 1));
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    art.prepare?.();
    let focusBox = null;
    // A document result frames the whole document, as Fit Design does.
    if (target?.type === "doc") {
      focusBox = globalThis.Waffle?.docBounds?.(doc, defs) || null;
    } else if (item) {
      focusBox = art.box(item, doc, defs) || C.itemBox(doc, defs, item);
    } else if (target?.type === "net" && target.net) {
      focusBox = netBox || globalThis.WaffleCrossProbe?.netObjects?.(doc, defs, target.net)?.box || null;
      if (!focusBox) {
        for (const it of doc.items || []) {
          if (it.net === target.net || (it.kind === "netlabel" && it.text === target.net)) {
            focusBox = C.union(focusBox, art.box(it, doc, defs));
          }
        }
      }
    }
    if (!focusBox || !focusBox.every(Number.isFinite)) return;
    const bw = Math.max(doc.kind === "pcb" ? 3 : 10, focusBox[2] - focusBox[0]);
    const bh = Math.max(doc.kind === "pcb" ? 2 : 8, focusBox[3] - focusBox[1]);
    const cx = (focusBox[0] + focusBox[2]) / 2, cy = (focusBox[1] + focusBox[3]) / 2;
    const padFactor = target?.type === "doc" ? 1.1 : target?.type === "net" ? 1.35 : 2.35;
    const scale = Math.max(0.05, Math.min(w / (bw * padFactor), h / (bh * padFactor)));
    const halfW = w / (2 * scale), halfH = h / (2 * scale);
    const crop = [cx - halfW, cy - halfH, cx + halfW, cy + halfH];
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const style = getComputedStyle(canvas);
    ctx.fillStyle = style.backgroundColor || (doc.kind === "pcb" ? "#181a1f" : "#faf9f5");
    ctx.fillRect(0, 0, w, h);
    ctx.setTransform(scale * dpr, 0, 0, scale * dpr, (w / 2 - cx * scale) * dpr, (h / 2 - cy * scale) * dpr);
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    // Subtle reference grid on PCB previews
    if (doc.kind === "pcb") {
      const step = scale > 20 ? 1 : scale > 6 ? 2.5 : 5;
      ctx.strokeStyle = "rgba(255,255,255,0.06)";
      ctx.lineWidth = 1 / scale;
      ctx.beginPath();
      for (let gx = Math.floor(crop[0] / step) * step; gx <= crop[2]; gx += step) {ctx.moveTo(gx, crop[1]); ctx.lineTo(gx, crop[3]);}
      for (let gy = Math.floor(crop[1] / step) * step; gy <= crop[3]; gy += step) {ctx.moveTo(crop[0], gy); ctx.lineTo(crop[2], gy);}
      ctx.stroke();
    }
    const queried = viewQuery ? viewQuery(crop) : null;
    let visible;
    if (queried) {
      visible = selectPreviewItems(queried, item, netIds);
    } else {
      const items = doc.items || [];
      if (items.length > PREVIEW_MAX_ITEMS * 2 && (target?.type === "doc" || target?.type === "net")) {
        visible = selectPreviewItems(items, item, netIds);
      } else {
        visible = [];
        for (const it of items) {
          const b = art.box(it, doc, defs);
          if (b && C.overlaps(b, crop)) visible.push(it);
        }
        visible = selectPreviewItems(visible, item, netIds);
      }
    }
    const layers = [[], [], [], [], [], []];
    for (const it of visible) {
      const idx = Math.max(0, Math.min(5, art.order(it) || 0));
      layers[idx].push(it);
    }
    const opts = {
      selected: item?.id || null,
      highlight: target?.type === "net" ? target.net : null,
      wireHops: doc.kind === "schematic" && doc.hopOvers && globalThis.WaffleSchObjects?.hops ?
        globalThis.WaffleSchObjects.hops({...doc, items: visible}) : null
    };
    const substrate = doc.kind === "pcb", t0 = globalThis.performance?.now?.() ?? Date.now();
    let drawn = 0;
    for (const layer of layers) {
      for (const it of layer) {
        if (++drawn % 64 === 0 && ((globalThis.performance?.now?.() ?? Date.now()) - t0) >= PREVIEW_DRAW_BUDGET_MS) return;
        try {art.draw(ctx, it, doc, defs, scale, opts, substrate);} catch {}
      }
    }
  }

  function create(dialog, callbacks) {
    const input = dialog.querySelector('[role="combobox"]'), query = input.parentElement;
    const list = dialog.querySelector(".ui-list[role=listbox]"), resultsRegion = list.parentElement, body = resultsRegion.parentElement;
    const aside = body.querySelector(".nav-palette-preview"), footer = dialog.querySelector(".nav-palette-foot");
    const count = footer.querySelector('[role="status"]');
    const magnifier = query.querySelector(".nav-palette-search-icon"), grip = C.el("div", null, "nav-palette-grip");
    const back = button(t("palette.back"), () => leave(), "chevron", " is-icon is-back"); back.hidden = true;
    const title = C.el("h2", null, "nav-palette-screen-title"); title.hidden = true;
    grip.setAttribute("aria-hidden", "true"); dialog.prepend(grip);
    query.prepend(back); query.append(title);

    const empty = C.el("div", null, "ui-empty nav-palette-empty"); empty.dataset.centred = ""; empty.hidden = true;
    const emptyTitle = C.el("p", null, "ui-empty-title");
    const emptySub = C.el("p"); emptySub.hidden = true;
    const emptyActions = C.el("div", null, "ui-empty-actions"); emptyActions.hidden = true;
    empty.append(emptyTitle, emptySub, emptyActions);
    resultsRegion.prepend(empty);
    const heading = C.el("h2", null, "nav-palette-preview-title"), previewBadge = C.el("span", null, "ui-badge"); previewBadge.hidden = true;
    const titleRow = C.el("div", null, "nav-palette-preview-title-row"); titleRow.append(heading, previewBadge);
    const detail = C.el("p", null, "nav-palette-preview-detail");
    const head = C.el("div", null, "nav-palette-preview-head"); head.hidden = true; head.append(titleRow, detail);
    const visual = C.el("div", null, "nav-palette-preview-visual");
    const meta = C.el("div", null, "nav-palette-preview-meta"); meta.hidden = true;
    const previewActions = C.el("div", null, "nav-palette-preview-actions"); previewActions.hidden = true;
    const config = C.el("div", null, "nav-palette-config"); config.hidden = true;
    const content = C.el("div", null, "nav-palette-preview-content");
    content.tabIndex = -1; heading.id = "nav-palette-preview-title";
    content.setAttribute("role", "region"); content.setAttribute("aria-labelledby", heading.id);
    content.append(head, visual, meta, previewActions, config); aside.append(content);
    const screen = C.el("section", null, "nav-palette-screen"); screen.hidden = true; screen.tabIndex = 0;
    body.after(screen);
    const keymap = globalThis.WaffleKeymap;
    globalThis.WaffleHost?.macShortcutIntent?.();
    const commands = C.el("div", null, "nav-palette-commands");
    const primary = button("", () => callbacks.run(active), null, " nav-palette-foot-btn");
    const primaryName = C.el("span");
    primary.append(footLabel(primaryName, "Enter"));
    primary.setAttribute("aria-keyshortcuts", "Enter");
    const secondary = button("", () => phase?.kind === "actions" ? leave() : callbacks.actions(active), null, " nav-palette-foot-btn");
    secondary.append(footLabel(C.el("span", t("palette.actions")), "Mod+K"));
    secondary.setAttribute("aria-keyshortcuts", "Meta+K Control+K");
    secondary.setAttribute("aria-haspopup", "menu"); secondary.setAttribute("aria-expanded", "false");
    const dismiss = button("", () => callbacks.close(), null, " nav-palette-foot-btn nav-palette-dismiss");
    const dismissKey = shortcutBadge("Escape"), dismissName = C.el("span", t("palette.close"));
    const dismissLabel = C.el("span", null, "nav-palette-foot-label"); dismissLabel.append(dismissName, dismissKey);
    dismiss.append(dismissLabel);
    dismiss.setAttribute("aria-label", t("palette.close"));
    dismiss.setAttribute("aria-keyshortcuts", "Escape");
    for (const control of [primary, secondary, dismiss]) {control.dataset.variant = "quiet"; control.dataset.size = "sm";}
    commands.append(primary, secondary, dismiss);
    const menu = C.el("div", null, "ui-popover nav-palette-action-menu");
    menu.id = "nav-palette-action-menu"; menu.hidden = true;
    menu.setAttribute("role", "menu"); menu.setAttribute("aria-label", t("palette.actions"));
    secondary.setAttribute("aria-controls", menu.id);
    dialog.append(menu);
    const help = C.el("span", null, "visually-hidden"); help.id = "nav-palette-key-help";
    help.textContent = t("palette.help", {activate:keymap.display("Enter", true)}) + " " + t("palette.options_help", {shortcut:keymap.display("Mod+K", true)});
    input.setAttribute("aria-describedby", help.id); footer.append(commands, help);

    let entries = [], nodes = [], cache = new Map(), groupNodes = new Map(), warmRows = new Map(), warmGroups = new Map();
    let serial = 0, active = -1, activeKey = null, activeRow = null;
    let insertion = false, phase = null, pointer = null, swipe = null;
    let controller = null, previewTimer = 0, draw = null, drawFrame = 0, fadeFrame = 0, visualToken = "";
    let pendingPointerPreview = false, resetScroll = false, lastListW = -1, lastListH = -1, lastArtW = -1, lastArtH = -1;
    const coarseQuery = typeof globalThis.matchMedia === "function" ? globalThis.matchMedia("(any-pointer:coarse)") : null;
    const afterFrame = fn => { const idle = globalThis.WaffleIdle; if (idle?.afterFrame) idle.afterFrame(fn); else setTimeout(fn, 0); };
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(records => {
      const r = records[records.length - 1]?.contentRect;
      const w = r ? Math.round(r.width) : -1, h = r ? Math.round(r.height) : -1;
      const changed = lastArtW >= 0 && (Math.abs(w - lastArtW) > 1 || Math.abs(h - lastArtH) > 1);
      lastArtW = w; lastArtH = h;
      if (changed) scheduleDraw();
    }) : null;
    const listResize = typeof ResizeObserver === "function" ? new ResizeObserver(records => {
      const r = records[records.length - 1]?.contentRect;
      const w = r ? Math.round(r.width) : -1, h = r ? Math.round(r.height) : -1;
      const changed = lastListW >= 0 && (w !== lastListW || h !== lastListH);
      lastListW = w; lastListH = h;
      if (!changed) return;
      if (dialog.open && !list.hidden && !body.hidden && nodes[active]) reveal(nodes[active]);
      scheduleFade();
    }) : null;
    const status = value => {if (count.textContent !== value) count.textContent = value;};

    function refreshLabels(isInsert, mode) {
      const name = isInsert ? t("palette.insert_name") : t("palette.command_name");
      if (dialog.getAttribute("aria-label") !== name) dialog.setAttribute("aria-label", name);
      if (input.getAttribute("aria-label") !== name) input.setAttribute("aria-label", name);
      const placeholder = mode === ">" ? t("palette.commands") : mode === "@" ? t("palette.objects") : mode === ":" ? t("palette.position") :
        {insert:t("palette.insert_search"), find:t("palette.objects"), files:t("palette.documents"),
          library:t("palette.search_components")}[isInsert ? "insert" : dialog.dataset.paletteScope] || t("palette.search");
      // Chromium replaces its painted placeholder text node even for a same-value write.
      if (input.placeholder !== placeholder) input.placeholder = placeholder;
      const resultsLabel = t("palette.results"), previewLabel = t("palette.preview");
      if (list.getAttribute("aria-label") !== resultsLabel) list.setAttribute("aria-label", resultsLabel);
      if (aside.getAttribute("aria-label") !== previewLabel) aside.setAttribute("aria-label", previewLabel);
    }
    function rowFor(entry, i, group, match, retain, selected) {
      const enabled = !!entry.run && !entry.disabled;
      const title = resultTitle(entry);
      let {detail, source} = breadcrumbs(entry, group, title);
      const badge = text(entry.badge);
      if (badge && detail) {
        detail = detail.split(" · ").filter(part => part !== badge).join(" · ");
      }
      const typeIcon = entry.kind === "command" && !entry.provider ?
        ACTION_ICONS[entry.action] || CATEGORY_ICONS[entry.category?.toLowerCase()] || "select" :
        ICONS[entry.kind === "object" ? entry.target?.type : entry.kind] || "new";
      const icon = entry.icon || typeIcon;
      const signature = [title, detail, entry.hint, icon, source, badge, entry.badgeTone || "", enabled, keymap?.mac ? 1 : 0].join("\u0000");
      let item = cache.get(entry.key) || warmRows.get(entry.key);
      if (item?.signature !== signature) {
        const row = C.el("div", null, "ui-row nav-palette-item");
        row.id = item?.row.id || "nav-palette-opt-" + ++serial;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(selected));
        row.append(glyph(icon, typeIcon));
        const copy = C.el("span", null, "nav-palette-item-copy");
        const label = C.el("span", null, "nav-palette-label"); copy.append(label);
        if (detail) copy.append(C.el("span", detail, "nav-palette-detail"));
        row.append(copy);
        if (source) row.append(C.el("span", source, "nav-palette-source"));
        if (badge) {
          const b = C.el("span", badge, "ui-badge");
          if (entry.badgeTone) b.dataset.tone = entry.badgeTone;
          row.append(b);
        }
        if (entry.hint) {
          const keys = C.el("span", null, "nav-palette-keys"); keys.append(shortcutBadge(entry.hint, false)); row.append(keys);
        }
        // (search.css skips what is in a row out of view, so its name cannot come from there)
        row.setAttribute("aria-label", [title, detail, source, badge, row.querySelector(".shortcut-spoken")?.textContent].filter(Boolean).join(" "));
        if (!enabled) row.setAttribute("aria-disabled", "true");
        item = {row, label, signature};
      } else {
        const want = String(selected);
        if (item.row.getAttribute("aria-selected") !== want) item.row.setAttribute("aria-selected", want);
      }
      if (item.match !== match) {
        if (!match) item.label.textContent = title;
        else item.label.replaceChildren(C.highlighted(title, match));
        item.match = match;
      }
      if (item.row.dataset.i !== String(i)) item.row.dataset.i = String(i);
      retain.set(entry.key, item);
      return item.row;
    }
    function reconcile(parent, children) {
      if (!parent.firstElementChild) {
        if (children.length) parent.append(...children);
        return;
      }
      const keep = new Set(children);
      for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
      let first = parent.firstElementChild;
      for (const child of children) {
        if (child === first) first = first.nextElementSibling;
        else parent.insertBefore(child, first);
      }
    }
    function results(next, state = {}) {
      const {q = "", mode = "", entryMode: entry = "", active: nextActive = 0, instant = false, loading = false, widen = null} = state;
      insertion = ![">", "@", ":"].includes(mode) && (entry === "insert" || entry === "/" || mode === "/");
      entries = next;
      const top = [], retain = new Map(), nextGroups = new Map(), groups = next.groups || [];
      const selected = next[nextActive]?.key;
      const preserveScroll = selected != null && selected === activeKey;
      const match = mode === ":" ? "" : q;
      let group = null, groupIndex = 0, section, sectionCount = 0, children = top;
      nodes = next.map((row, i) => {
        if (groups[groupIndex]?.start === i) group = groups[groupIndex++];
        const name = group?.heading || group?.name;
        const translation = !group?.heading && !group?.remote && GROUPS.get(name);
        if (name !== section || i === group?.start) {
          section = name;
          if (!name) children = top;
          else {
            const key = ++sectionCount + "\u0000" + name;
            let [container, label, titleSpan, countSpan] = groupNodes.get(key) || warmGroups.get(key) || [];
            if (!container) {
              container = C.el("div"); container.setAttribute("role", "group");
              label = C.el("div", null, "nav-palette-group");
              titleSpan = C.el("span"); titleSpan.id = "nav-palette-group-" + ++serial;
              countSpan = C.el("span", null, "ui-count"); countSpan.setAttribute("aria-hidden", "true");
              label.append(titleSpan, countSpan);
              container.setAttribute("aria-labelledby", titleSpan.id);
            }
            const caption = translation ? t(translation) : text(name);
            if (titleSpan.textContent !== caption) titleSpan.textContent = caption;
            const showCount = group && name !== "Top hit" && name !== "Recent" && !name.startsWith("Suggested") && (group.total || group.count) > 0;
            if (countSpan.hidden !== !showCount) countSpan.hidden = !showCount;
            if (showCount) {
              const cnt = String(group.total || group.count);
              if (countSpan.textContent !== cnt) countSpan.textContent = cnt;
            }
            children = [label]; top.push(container);
            nextGroups.set(key, [container, label, titleSpan, countSpan, children]);
          }
        }
        const option = rowFor(row, i, name, match, retain, i === nextActive);
        children.push(option); return option;
      });
      cache = retain;
      for (const [container,,,, rows] of nextGroups.values()) reconcile(container, rows);
      groupNodes = nextGroups;
      reconcile(list, top);
      const hideList = !next.length;
      if (list.hidden !== hideList) list.hidden = hideList;
      if (empty.hidden !== !hideList) empty.hidden = !hideList;
      const expanded = String(!hideList);
      if (input.getAttribute("aria-expanded") !== expanded) input.setAttribute("aria-expanded", expanded);
      refreshLabels(insertion, mode);
      const total = state.total ?? next.total ?? next.length;
      const message = state.diagnostic || (state.counting ? t("palette.searching") : next.length ? (total > next.length ? t("palette.result_range", {shown: next.length, total}) :
        total === 1 ? t("palette.result") : t("palette.result_count", {count: total})) : loading ? t("palette.searching") :
        mode === ">" ? t("palette.no_commands") : mode === "@" ? t("palette.no_objects") : t("palette.no_results"));
      if (emptyTitle.textContent !== message) emptyTitle.textContent = message;
      if (!next.length && widen?.count > 0) {
        const groupNames = (widen.groups || []).map(g => {const k = GROUPS.get(g); return k ? t(k) : text(g);});
        const groupList = groupNames.length ? " (" + groupNames.join(", ") + ")" : "";
        emptySub.textContent = (widen.count === 1 ? t("palette.widen_one") : t("palette.widen_many", {count: widen.count})) + groupList;
        emptySub.hidden = false;
        const btn = C.el("button", t("palette.widen_action", {query: text(widen.query, 40)}), "ui-button");
        btn.type = "button"; btn.dataset.variant = "secondary"; btn.dataset.size = "sm";
        btn.addEventListener("click", () => widen.run());
        emptyActions.replaceChildren(btn);
        emptyActions.hidden = false;
      } else {
        if (!emptySub.hidden) { emptySub.hidden = true; emptySub.textContent = ""; }
        if (!emptyActions.hidden) { emptyActions.hidden = true; emptyActions.replaceChildren(); }
      }
      status(message);
      select(nextActive, {scroll:false, instant});
      // The fade already measures overflow before paint. Reset in that pass
      // so typing does not force a second layout.
      if (!preserveScroll) resetScroll = true;
      scheduleFade();
    }
    function scheduleFade() {
      if (!dialog.open || fadeFrame) return;
      fadeFrame = requestAnimationFrame(() => {
        fadeFrame = 0;
        const visible = !list.hidden && !body.hidden;
        if (visible && resetScroll) {
          if (list.scrollTop) list.scrollTop = 0;
          if (active > 0) reveal(nodes[active]);
        }
        resetScroll = false;
        resultsRegion.toggleAttribute("data-more-below", visible && list.scrollTop + list.clientHeight + 1 < list.scrollHeight);
      });
    }
    function reveal(row) {
      if (row === nodes.at(-1)) {list.scrollTop = list.scrollHeight; return;}
      const outer = list.getBoundingClientRect(), inner = row.getBoundingClientRect();
      if (inner.top < outer.top) list.scrollTop += inner.top - outer.top;
      else {
        const bottom = outer.bottom - 12;
        if (inner.bottom > bottom) list.scrollTop += inner.bottom - bottom;
      }
    }
    function select(index, {scroll = true, event, instant = false} = {}) {
      active = index;
      const row = nodes[index], entry = entries[index];
      if (activeRow !== row) {
        activeRow?.setAttribute("aria-selected", "false");
        activeRow = row;
        if (row) {
          if (row.getAttribute("aria-selected") !== "true") row.setAttribute("aria-selected", "true");
          input.setAttribute("aria-activedescendant", row.id);
        } else input.removeAttribute("aria-activedescendant");
      }
      if (row && scroll) {resetScroll = false; reveal(row);}
      if (phase?.key && phase.key !== entry?.key) leave();
      activeKey = entry?.key ?? null;
      if (!phase) updatePreview(event, instant);
    }
    function shortcutBadge(binding, hideSpoken = true) {
      const shortcut = globalThis.WaffleShortcut.render(binding);
      if (hideSpoken) shortcut.setAttribute("aria-hidden", "true");
      return shortcut;
    }
    function footLabel(name, binding) {
      const block = C.el("span", null, "nav-palette-foot-label");
      block.append(name, shortcutBadge(binding));
      return block;
    }
    function updatePreview(event, instant = false) {
      const entry = entries[active], request = entry ? callbacks.request?.(active) : null;
      const answer = entry?.kind === "answer" && entry.answer?.state === "ready" ? text(entry.answer.display) : "";
      const name = answer ? text(entry.detail) || text(entry.label) : entry ? resultTitle(entry) : "";
      let description = entry && !answer ? breadcrumbs(entry).detail : "";
      if (entry?.kind === "command" && !entry.provider) description = text(entry.previewText);
      if (entry?.disabled && entry.reason) description = text(entry.reason);
      if (sameText(description, name)) description = "";
      const showPreview = !!entry && (entry.kind !== "command" || !!entry.preview || !!description);
      const token = entry ? [entry.key, name, description, text(request?.argument), !!entry.preview, answer].join("\u0000") : "";
      const enabled = !!entry?.run && !entry.disabled;
      const label = entry ? actionLabel(entry) : "";
      primary.hidden = secondary.hidden = !enabled;
      dismiss.hidden = enabled;
      if (primaryName.textContent !== label) primaryName.textContent = label;
      if (token === visualToken && !(instant && pendingPointerPreview)) return;
      visualToken = token;
      stopPreview();
      const showDetails = () => {
        aside.hidden = !showPreview; head.hidden = !entry;
        content.tabIndex = showPreview ? 0 : -1;
        if (heading.textContent !== name) heading.textContent = name;
        if (detail.textContent !== description) detail.textContent = description;
        detail.hidden = !description;
      };
      if (!showPreview) {showDetails(); clearVisual(); return;}
      const settle = event?.type === "pointermove" && typeof entry.preview === "function";
      if (!settle) {showDetails(); clearVisual();}
      const next = new AbortController(); controller = next; pendingPointerPreview = settle;
      const load = async () => {
        previewTimer = 0;
        if (!dialog.open || next.signal.aborted) return;
        let value = answer ? {kind:"answer", text:answer} : null;
        try {
          if (entry.preview) value = await (typeof entry.preview === "function" ? entry.preview({...request, signal:next.signal}) : entry.preview);
        } catch {}
        if (next.signal.aborted || !dialog.open) return;
        pendingPointerPreview = false;
        if (settle) showDetails();
        renderVisual(entry, value, next.signal);
      };
      // Only pointer hover waits for the selection to settle. Defer non-hover preview
      // rendering past the first paint frame so open and typing never block paint.
      if (settle) previewTimer = setTimeout(load, 60);
      else afterFrame(load);
    }
    function stopPreview() {
      controller?.abort(); controller = null; pendingPointerPreview = false;
      clearTimeout(previewTimer); previewTimer = 0;
    }
    function stopDrawing() {
      resize?.disconnect(); draw = null; lastArtW = lastArtH = -1;
      if (drawFrame) cancelAnimationFrame(drawFrame);
      drawFrame = 0;
    }
    function clearVisual() {
      stopDrawing();
      visual.replaceChildren(); delete visual.dataset.kind;
      previewBadge.hidden = true; previewBadge.textContent = ""; delete previewBadge.dataset.tone;
      meta.hidden = true; meta.replaceChildren();
      previewActions.hidden = true; previewActions.replaceChildren();
    }
    function scheduleDraw(event) {
      if (event?.type === "atrium-theme") refreshEquationInk();
      if (draw && !drawFrame) drawFrame = requestAnimationFrame(() => {drawFrame = 0; if (dialog.open) draw?.();});
    }
    function renderVisual(entry, value, signal) {
      if (!value) {clearVisual(); return;}
      const kind = value.kind, name = text(value.title || entry.label);
      let node = null, painter = null, equation = null;
      if ((kind === "scene-pcb" || kind === "scene-schematic") && value.scene && globalThis.WaffleCanvas?.schematicArtwork) {
        node = C.el("canvas"); node.setAttribute("role", "img"); node.dataset.artwork = kind;
        node.setAttribute("aria-label", t("palette.preview_scene", {name}));
        node.style.setProperty("--palette-art-aspect", "1.8");
        painter = () => {if (node.isConnected) try {renderScenePreview(node, value.scene);} catch {}};
      } else if ((kind === "symbol" || kind === "footprint") && value.def && globalThis.WaffleCanvas?.preview) {
        const documentKind = kind === "symbol" ? "schematic" : "pcb";
        node = C.el("canvas"); node.setAttribute("role", "img"); node.dataset.artwork = kind;
        node.setAttribute("aria-label", t(kind === "symbol" ? "palette.preview_symbol" : "palette.preview_footprint", {name}));
        node.style.setProperty("--palette-art-aspect", artworkAspect(value.def, documentKind));
        painter = () => {if (node.isConnected) try {WaffleCanvas.preview(node, value.def, documentKind);} catch {}};
      } else if (kind === "widget" && value.scene && globalThis.WaffleSheetWidgets) {
        node=C.el("canvas"); node.setAttribute("role","img");node.setAttribute("aria-label",name);
        painter=()=>{if (!node.isConnected) return;const ratio=globalThis.devicePixelRatio || 1, width=node.clientWidth || 180;
          node.width=Math.ceil(width*ratio);node.height=Math.ceil(node.width*value.scene.height/value.scene.width);
          const c=node.getContext("2d"), k=node.width/value.scene.width;c.setTransform(k,0,0,k,0,0);
          WaffleSheetWidgets.draw(c,value.scene,{theme:globalThis.WaffleSheetWidgetRuntime?.theme({surface:"ui"})});};
      } else if (kind === "image") {
        node = picture(value.url, value.alt || name);
      } else if (kind === "equation" && typeof value.tex === "string" && typeof globalThis.WaffleMathEditor?.preview === "function") {
        node = C.el("div", null, "nav-palette-equation");
        equation = () => WaffleMathEditor.preview(node, {tex:value.tex, signal});
      } else if (typeof value.text === "string" && value.text.trim() !== text(entry.detail).trim()) {
        node = C.el("p", text(value.text, 1600), entry.kind === "answer" ? "nav-palette-answer" : "nav-palette-plain");
      }
      clearVisual();
      if (value.badge) {
        previewBadge.textContent = text(value.badge);
        if (value.badgeTone) previewBadge.dataset.tone = value.badgeTone;
        previewBadge.hidden = false;
      }
      if (value.subtitle) {
        detail.textContent = text(value.subtitle);
        detail.hidden = false;
      }
      if (node) {
        visual.dataset.kind = kind || "text";
        visual.append(node);
        equation?.();
        draw = painter;
        if (draw) {
          draw();
          const r = node.getBoundingClientRect?.();
          lastArtW = r ? Math.round(r.width) : 0;
          lastArtH = r ? Math.round(r.height) : 0;
          resize?.observe(node);
        }
      }
      if (Array.isArray(value.rows) && value.rows.length) {
        const frag = document.createDocumentFragment();
        for (const r of value.rows.slice(0, 8)) {
          const row = C.el("div", null, "ui-prop-row");
          const val = C.el("span", null, "ui-prop-value");
          if (r.dot) {
            const dot = C.el("span", null, "ui-dot");
            if (r.swatch) dot.style.setProperty("--swatch", r.swatch);
            else dot.dataset.tone = "accent";
            val.append(dot);
          }
          val.append(document.createTextNode(text(r.value)));
          row.append(C.el("span", text(r.label)), val);
          frag.append(row);
        }
        meta.replaceChildren(frag);
        meta.hidden = false;
      }
      if (Array.isArray(value.actions) && value.actions.length) {
        const frag = document.createDocumentFragment();
        for (const act of value.actions.slice(0, 3)) {
          const btn = C.el("button", text(act.label), "ui-button");
          btn.type = "button";
          btn.dataset.variant = act.primary ? "primary" : "secondary";
          btn.dataset.size = "sm";
          btn.addEventListener("click", () => act.run?.());
          frag.append(btn);
        }
        previewActions.replaceChildren(frag);
        previewActions.hidden = false;
      }
    }

    function options(index, request) {
      const entry = entries[index];
      if (!entry?.options?.length || !entry.run || entry.disabled) return false;
      stopPreview();
      phase = {kind: "options", key: entry.key};
      back.hidden = false; magnifier.setAttribute("hidden", "");
      visual.hidden = footer.hidden = meta.hidden = previewActions.hidden = previewBadge.hidden = true; aside.hidden = config.hidden = head.hidden = false; content.scrollTop = 0;
      heading.textContent = resultTitle(entry);
      detail.textContent = breadcrumbs(entry).detail;
      detail.hidden = !detail.textContent;
      const form = fields(entry.options, request?.values, actionLabel(entry), values => {
        const current = entries.findIndex(e => e.key === entry.key);
        if (current >= 0) callbacks.run(current, values);
      });
      config.replaceChildren(form);
      form.querySelector("input, select, button")?.focus({preventScroll: true});
      return true;
    }
    function fields(specs, values, label, submit) {
      const form = C.el("form", null, "nav-palette-forms"), controls = [];
      for (const spec of (Array.isArray(specs) ? specs : []).slice(0, 40)) {
        const id = text(spec?.id ?? spec?.key, 64);
        if (!id) continue;
        const control = C.el(spec.type === "select" ? "select" : "input", null, "ui-field");
        if (control.tagName === "SELECT") {
          for (const choice of (Array.isArray(spec.choices) ? spec.choices : []).slice(0, 100)) {
            const value = choice?.value ?? choice?.id;
            if (value == null) continue;
            const option = C.el("option", String(choice.label ?? value)); option.value = String(value); control.append(option);
          }
        } else control.type = spec.type === "number" ? "number" : "text";
        if (control.type === "number") {
          control.step = "any";
          for (const limit of ["min", "max"]) if (Number.isFinite(spec[limit])) control[limit] = String(spec[limit]);
        }
        if (control.type === "text" && Number.isInteger(spec.maxLength) && spec.maxLength >= 0) control.maxLength = spec.maxLength;
        control.required = !!spec.required;
        const value = values && Object.hasOwn(values, id) ? values[id] : spec.value;
        if (value != null) control.value = String(value);
        const field = C.el("label"), caption = C.el("span", text(spec.label) || id);
        caption.id = "nav-palette-field-" + ++serial;
        control.setAttribute("aria-labelledby", caption.id); field.append(caption, control);
        controls.push({id, control}); form.append(field);
      }
      const apply = button(label, null, null, " is-primary"); apply.type = "submit";
      form.append(apply);
      form.addEventListener("submit", e => {e.preventDefault(); submit(Object.fromEntries(controls.map(({id, control}) => [id, control.value])));});
      return form;
    }
    function actions(index, descriptions) {
      if (!entries[index] || !Array.isArray(descriptions) || !descriptions.length) return false;
      if (phase?.kind === "actions") return leave();
      const items = [];
      for (const action of descriptions.slice(0, 40)) {
        const label = text(action?.label);
        if (!label) continue;
        // The library's menu row (nav.css, components.css), so the menu shares every menu's one active item.
        const item = C.el("button", label, "nav-menu-item nav-palette-action-item");
        item.type = "button";
        item.addEventListener("click", () => {leave(); action.run?.();});
        item.setAttribute("role", "menuitem");
        item.tabIndex = -1;
        if (action.hint) item.append(shortcutBadge(action.hint));
        item.disabled = !!action.disabled || typeof action.run !== "function";
        items.push(item);
      }
      const first = items.find(item => !item.disabled);
      if (!first) return false;
      phase = {kind: "actions", key: entries[index].key};
      menu.replaceChildren(...items); menu.hidden = false;
      secondary.setAttribute("aria-expanded", "true");
      first.focus({preventScroll: true});
      return true;
    }
    function screenItems(model, run) {
      const items = C.el("ul", null, "nav-palette-screen-items"); items.dataset.kind = model.kind;
      items.setAttribute("role", "list");
      for (const item of (Array.isArray(model.items) ? model.items : []).slice(0, 120)) {
        const label = text(item?.label);
        if (!label) continue;
        const li = C.el("li", null, "nav-palette-screen-item");
        const btn = button("", () => run?.(item.id), null, " nav-palette-screen-item-main");
        btn.disabled = !!item.disabled || typeof run !== "function";
        const image = item.thumbnail?.kind === "png" && picture(item.thumbnail.data, item.thumbnail.alt);
        if (image) btn.append(image);
        else if (item.icon) btn.append(glyph(item.icon));
        const title = C.el("span", label); title.id = "nav-palette-item-name-" + ++serial;
        const copy = C.el("span", null, "nav-palette-screen-item-copy"); copy.append(title);
        if (item.detail) copy.append(C.el("small", text(item.detail)));
        btn.append(copy);
        if (item.accessory) btn.append(C.el("small", text(item.accessory), "nav-palette-screen-accessory"));
        li.append(btn);
        if (Array.isArray(item.actions) && item.actions.length && typeof run === "function") {
          const actions = C.el("div", null, "nav-palette-screen-item-actions");
          for (const action of item.actions.slice(0, 12)) {
            if (!action?.label) continue;
            const choice = button(text(action.label), () => run(action.id, item.id));
            choice.setAttribute("aria-describedby", title.id); choice.disabled = !!action.disabled;
            actions.append(choice);
          }
          li.append(actions);
        }
        items.append(li);
      }
      return items;
    }
    function present(model, handlers = {}) {
      if (!model || !["list", "grid", "detail", "form"].includes(model.kind)) return false;
      stopPreview();
      phase = {kind: "screen", back: handlers.back};
      input.hidden = body.hidden = footer.hidden = true; magnifier.setAttribute("hidden", "");
      back.hidden = title.hidden = screen.hidden = false;
      title.textContent = text(model.title || entries[active]?.label);
      screen.setAttribute("aria-label", title.textContent || t("palette.actions"));
      screen.replaceChildren();
      screen.scrollTop = 0;
      if (!config.hidden) {config.hidden = true; config.replaceChildren();}
      if (model.text) screen.append(C.el("p", text(model.text, 2400), "nav-palette-screen-copy" + (model.outputType === "quantity" ? " nav-palette-answer" : "")));
      if (model.kind === "list" || model.kind === "grid") {
        screen.append(screenItems(model, handlers.run));
      }
      if (model.kind === "form") {
        screen.append(fields(model.fields, null, text(model.primary?.label) || t("palette.run"), values => handlers.submit?.(values, model.primary?.id)));
      }
      if (model.kind === "detail") {
        const budget = {equations: 32, pixels: 2000000, runs: 256, chars: 16384};
        for (const block of (Array.isArray(model.blocks) ? model.blocks : []).slice(0, 32)) {
          if (block?.kind === "text") {
            screen.append(C.el("p", text(block.text, 2400), "nav-palette-screen-copy"));
          } else if (block?.kind === "math") {
            screen.append(detailEquation(block.text, true, budget));
          } else if (block?.kind === "richText") {
            screen.append(detailRichText(block.body, budget));
          } else if (block?.kind === "image" && block.image?.kind === "png") {
            const image = picture(block.image.data, block.image.alt);
            if (image) screen.append(image);
          }
        }
        if (model.primary?.label) screen.append(button(text(model.primary.label), () => handlers.run?.(model.primary.id), null, " is-primary"));
      }
      if (model.actions?.length) {
        const row = C.el("div", null, "nav-palette-cta");
        for (const action of model.actions.slice(0, 20)) if (action?.label) row.append(button(text(action.label), () => handlers.run?.(action.id)));
        screen.append(row);
      }
      (screen.querySelector("input, select, button:enabled") || screen).focus({preventScroll: true});
      return true;
    }
    function leave(focus = true, repaint = true) {
      const previous = phase; phase = null;
      if (!previous) return false;
      if (previous.kind === "actions") {
        menu.hidden = true; menu.replaceChildren();
        secondary.setAttribute("aria-expanded", "false");
        if (focus) input.focus({preventScroll:true});
        if (repaint && dialog.open) updatePreview();
        return true;
      }
      if (focus && typeof previous.back === "function") {
        const handled = previous.back();
        if (phase) return true;
        if (handled === false) {phase = previous; return true;}
      }
      screen.hidden = back.hidden = title.hidden = config.hidden = true;
      input.hidden = body.hidden = footer.hidden = visual.hidden = false; magnifier.removeAttribute("hidden");
      visualToken = "";
      screen.replaceChildren(); config.replaceChildren();
      if (focus) input.focus({preventScroll: true});
      if (repaint && dialog.open) updatePreview();
      return true;
    }
    function panelKeys(e) {
      if (e.isComposing) return;
      if (actionsKey(e) && (!phase && e.target !== input || phase?.kind === "actions")) {
        e.preventDefault(); e.stopPropagation();
        if (phase) leave();
        else callbacks.actions(active);
        return;
      }
      if (!phase) return;
      if (e.key === "Escape" || phase.kind === "actions" && e.key === "Tab") {
        e.preventDefault(); e.stopPropagation(); leave(); return;
      }
      const step = {ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1}[e.key];
      if (!step && !["Home", "End"].includes(e.key)) return;
      const items = e.target.closest?.(".nav-palette-action-menu, .nav-palette-screen-items");
      if (!items) return;
      const buttons = [...items.querySelectorAll(items.dataset.kind ? ".nav-palette-screen-item-main:enabled" : "button:enabled")];
      const i = buttons.indexOf(e.target.closest?.("button"));
      if (i < 0) return;
      e.preventDefault(); e.stopPropagation();
      const j = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 : (i + step + buttons.length) % buttons.length;
      buttons[j]?.focus();
    }

    const rowAt = e => e.target.closest?.("[data-i]");
    list.addEventListener("scroll", scheduleFade, {passive:true});
    secondary.addEventListener("keydown", e => {
      if (e.key === "ArrowDown") {e.preventDefault(); callbacks.actions(active);}
    });
    dialog.addEventListener("pointerdown", e => {
      if (phase?.kind === "actions" && !menu.contains(e.target) && !secondary.contains(e.target)) leave();
    });
    list.addEventListener("pointerdown", e => {pointer = {type: e.pointerType, row: rowAt(e)};});
    list.addEventListener("pointercancel", () => {pointer = null;});
    list.addEventListener("pointermove", e => {
      if (phase || e.pointerType !== "mouse" || e.buttons) return;
      const row = rowAt(e), i = row && Number(row.dataset.i);
      if (row && i !== active) callbacks.choose(i, false, e);
    });
    list.addEventListener("click", e => {
      const row = rowAt(e);
      if (!row) return;
      const index = Number(row.dataset.i), touch = e.pointerType === "touch" || pointer?.type === "touch" && pointer.row === row;
      pointer = null;
      if (touch) {callbacks.choose(index, false, e); input.focus({preventScroll: true});}
      else callbacks.run(index);
    });
    dialog.addEventListener("keydown", panelKeys, true);
    grip.addEventListener("pointerdown", e => {
      if (e.pointerType !== "touch") return;
      swipe = {id: e.pointerId, x: e.clientX, y: e.clientY};
      globalThis.WafflePointerDrag.follow(grip, e, {end: ev => {
        const s = swipe; swipe = null;
        if (ev?.type !== "pointerup" || ev.pointerId !== s?.id) return;
        const dx = Math.abs(ev.clientX - s.x), dy = ev.clientY - s.y;
        if (dy >= 64 && dy > dx * 1.5) callbacks.close();
      }});
    });
    function refreshEquationInk() {
      for (const canvas of screen.querySelectorAll(".nav-palette-detail-equation canvas")) {
        const ctx = canvas.getContext("2d");
        ctx.save(); ctx.resetTransform();
        ctx.globalCompositeOperation = "source-in";
        ctx.fillStyle = equationInk(canvas);
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.restore();
      }
    }
    function retainWarm(pool, source, limit, mapVal) {
      for (const [k, v] of source) {
        pool.delete(k);
        pool.set(k, mapVal ? mapVal(v) : v);
      }
      while (pool.size > limit) pool.delete(pool.keys().next().value);
    }
    function open(context = {}) {
      const ptr = context.pointerType || "";
      if (dialog.dataset.palettePointer !== ptr) dialog.dataset.palettePointer = ptr;
      const touch = ptr === "touch" || !!coarseQuery?.matches;
      if (dismissKey.hidden !== touch) dismissKey.hidden = touch;
      if (dismissName.hidden) dismissName.hidden = false;
      listResize?.observe(list);
      globalThis.addEventListener("atrium-theme", scheduleDraw);
    }
    function close() {
      stopPreview(); leave(false, false); clearVisual(); visualToken = "";
      if (fadeFrame) cancelAnimationFrame(fadeFrame);
      fadeFrame = 0; resetScroll = false; resultsRegion.removeAttribute("data-more-below");
      activeRow?.setAttribute("aria-selected", "false");
      retainWarm(warmRows, cache, WARM_ROW_LIMIT);
      retainWarm(warmGroups, groupNodes, WARM_GROUP_LIMIT, g => g.slice(0, 4));
      const keptRows = new Set();
      for (const item of warmRows.values()) keptRows.add(item.row);
      for (const [container, label] of warmGroups.values()) {
        for (let child = container.firstElementChild; child; ) {
          const next = child.nextElementSibling;
          if (child !== label && !keptRows.has(child)) child.remove();
          child = next;
        }
      }
      entries = []; nodes = []; cache = new Map(); groupNodes = new Map(); active = -1; activeKey = activeRow = null;
      list.replaceChildren(); list.hidden = aside.hidden = head.hidden = primary.hidden = secondary.hidden = empty.hidden = true;
      input.removeAttribute("aria-activedescendant"); input.setAttribute("aria-expanded", "false");
      content.tabIndex = -1; status("");
      swipe = pointer = null; lastListW = lastListH = -1;
      listResize?.disconnect();
      globalThis.removeEventListener("atrium-theme", scheduleDraw);
    }
    function clearCache() { warmRows.clear(); warmGroups.clear(); }
    return {open, close, clearCache, results, select, options, actions, actionsKey, present, back: leave};
  }
  // actionIcons: the palette's icon per action, which the Active Bar reuses for command faces (bars.js).
  return Object.freeze({create, resultTitle, actionIcons:Object.freeze({...ACTION_ICONS})});
})();
