"use strict";
// Shared editor navigation, geometry and windowed-list controls.
globalThis.WaffleNavCommon = (() => {
  const A = () => globalThis.Waffle;
  const hasDOM = () => typeof document !== "undefined" && !!document.createElement;

  // data-scope on a menu row or a tool: the kinds of document it serves, separated by spaces. Without one it serves all.
  const inScope = (scope, kind) => !scope || !kind || scope.split(" ").includes(kind);
  // What a kind of document is called, and its icon: the tabs, the project tree, Quick search, the spoken document kind.
  const DOCUMENT_KINDS = {schematic: ["Schematic", "#i-schematic"], pcb: ["Board layout", "#i-board"], panel: ["Panel", "#i-panel"], drawing: ["Drawing", "#i-drawing"]};
  const documentName = kind => DOCUMENT_KINDS[kind]?.[0] || kind, documentIcon = kind => DOCUMENT_KINDS[kind]?.[1] || "#i-schematic";

  // DOM
  function elementIn(doc, tag, text, cls, classFirst = false) {
    const node = doc.createElement(tag);
    if (classFirst && cls) node.className = cls;
    if (text != null) node.textContent = text;
    if (!classFirst && cls) node.className = cls;
    return node;
  }
  const el = (tag, text, cls) => elementIn(document, tag, text, cls);
  const classedElement = (doc, tag, cls, text) => elementIn(doc, tag, text, cls, true);
  function elWithAttributes(tag, text, cls, attrs, {omitNull = false, booleanAttrs = false} = {}) {
    const node = el(tag, text, cls);
    for (const [name, value] of Object.entries(attrs || {})) {
      if (booleanAttrs) { if (value != null && value !== false) node.setAttribute(name, value === true ? "" : value); }
      else if (!omitNull || value != null) node.setAttribute(name, value);
    }
    return node;
  }
  // The one form of a date and time: "1:58 PM" today, "Dec 26, 1:58 PM" this year, with the year before that. full always
  // has the date and the year; seconds tells apart two moments of one minute in the same list. It follows the language of the interface and, within it, the user's region.
  function when(at, {full, seconds, now = Date.now()} = {}) {
    const d = new Date(at), today = new Date(now), language = globalThis.WaffleI18n?.locale() || "en";
    if (isNaN(d)) return "";
    const region = globalThis.navigator?.languages?.find(l => l.split("-")[0] === language.split("-")[0]);
    const year = full || d.getFullYear() !== today.getFullYear(), day = year || d.toDateString() !== today.toDateString();
    return d.toLocaleString(region || language, {hour: "numeric", minute: "2-digit", ...seconds && {second: "2-digit"}, ...day && {month: "short", day: "numeric"}, ...year && {year: "numeric"}});
  }

  // Property rows (ui-library.md): read-only text, a switch, a unit inside a field.
  // A cut caption or value shows its full text as the tooltip (tooltip.js).
  function appendPropertyRow(parent, label, value, control = el("span", value, "ui-prop-value ui-selectable")) { const row = el("div", null, "ui-prop-row"); if (value != null) row.dataset.clip = ""; row.append(el("span", label), control); parent.append(row); return row; }
  // A read-only row shows another value.
  function setPropertyRow(row, value) { const text = row.lastChild; if (text.textContent !== value) text.textContent = value; }
  function appendSwitchRow(parent, label, checked, update, name = label) {
    const l = el("label", null, "ui-switch-row"), box = elWithAttributes("input", null, "ui-switch", {type: "checkbox", role: "switch", "aria-label": name});
    box.checked = checked; box.onchange = () => update(box.checked, box); l.append(box); appendPropertyRow(parent, label, null, l); return box;
  }
  function renderKeepoutRestrictions(parent, itemsOrRead, onToggle, opts = {}) {
    const d = opts.doc || parent.ownerDocument || document;
    const mk = (tag, text, cls) => elementIn(d, tag, text, cls);
    const row = mk("div", null, "ui-prop-row" + (opts.rowClass ? " " + opts.rowClass : ""));
    row.dataset.stacked = "";
    const caption = mk("span", "Restrictions");
    caption.title = "Restrictions";
    const list = mk("div", null, "ui-checkbox-list");
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", "Keep-out restrictions");
    const bits = A().keepoutBits;
    const entries = globalThis.WafflePCBAppearance?.KEEPOUT_RESTRICTIONS || [
      ["track", "Tracks"], ["via", "Vias"], ["copper", "Copper pours"], ["smdPad", "SMD pads"], ["throughPad", "Through-hole pads"]
    ];
    const read = key => {
      if (Array.isArray(itemsOrRead)) {
        const all = itemsOrRead.every(it => A().keepoutBlocks(it, key));
        const any = itemsOrRead.some(it => A().keepoutBlocks(it, key));
        return {checked: all, indeterminate: any && !all};
      }
      if (typeof itemsOrRead === "function") {
        const v = itemsOrRead(key);
        return v === "mixed" ? {checked: false, indeterminate: true} : {checked: !!v, indeterminate: false};
      }
      const m = Number.isInteger(itemsOrRead) ? itemsOrRead : 31;
      return {checked: !!(m & bits[key]), indeterminate: false};
    };
    const inputs = {};
    for (const [key, label] of entries) {
      const state = read(key);
      const lab = mk("label", null, "ui-checkbox-row");
      const inp = mk("input", null, "ui-checkbox");
      inp.type = "checkbox";
      inp.checked = state.checked;
      inp.indeterminate = state.indeterminate;
      inp.dataset.keepoutRestriction = key;
      inp.onchange = () => {
        const scope = parent.closest?.("#inspector, .pcbdraw-props, .fe-props, dialog") || parent.parentNode || d;
        const wasFocused = d.activeElement === inp;
        onToggle(key, inp.checked, inp);
        if (wasFocused && !inp.isConnected) {
          scope.querySelector?.(`[data-keepout-restriction="${key}"]`)?.focus?.({preventScroll: true});
        }
      };
      lab.append(inp, mk("span", label));
      list.append(lab);
      inputs[key] = inp;
    }
    row.append(caption, list);
    parent.append(row);
    return {row, list, inputs};
  }
  const measure = (input, unit) => { const m = el("span", null, "ui-field-measure"); m.append(input, el("span", unit, "ui-field-unit")); return m; };
  // The icon bank in index.html owns the geometry. The enclosing control owns the label.
  function icon(name) {
    const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), use = document.createElementNS(ns, "use");
    svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true");
    if (name) use.setAttribute("href", "#i-" + name);
    svg.append(use);
    return svg;
  }
  function button(text, fn, cls, title, ariaLabel) {
    const b = el("button", text, cls); b.type = "button"; if (fn) b.onclick = fn;
    if (title) {b.title = title; if (ariaLabel || !text) b.setAttribute("aria-label", ariaLabel || title);}
    return b;
  }
  function actionButton(text, fn, cls, title) {
    const b = button(text, fn, cls, title);
    return globalThis.WaffleUI?.button(b, "secondary") ?? b;
  }
  const isMac = () => /Mac|iPhone|iPad/i.test(globalThis.navigator?.platform || "");
  function shortcutTitle(node, label, binding, suffix = "") {
    const K = globalThis.WaffleKeymap;
    const spoken = K?.display(binding, true);
    if (!binding) suffix = "";
    if (!globalThis.WaffleTooltip) {
      const visual = K?.display(binding), title = label + (visual ? " (" + visual + ")" + suffix : "");
      if (node.title !== title) node.title = title;
    }
    for (const [attr, value] of [["data-tooltip-label", label], ["data-tooltip-shortcut", binding], ["data-tooltip-shortcut-suffix", suffix]]) {
      if (value && node.getAttribute(attr) !== value) node.setAttribute(attr, value);
      else if (!value && node.hasAttribute(attr)) node.removeAttribute(attr);
    }
    if (spoken) {
      const description = spoken + suffix;
      if (node.getAttribute("aria-description") !== description) node.setAttribute("aria-description", description);
    } else if (node.hasAttribute("aria-description")) node.removeAttribute("aria-description");
  }
  // A status-bar Snap item (board and sheet): aria-pressed, its dot's accent tone and the tooltip, written only when they change.
  function statusSnap(node, on, label, binding) {
    if (node.getAttribute("aria-pressed") !== String(on)) node.setAttribute("aria-pressed", String(on));
    const dot = node.querySelector(".status-snap-dot");
    if (dot && (dot.dataset.tone === "accent") !== on) { if (on) dot.dataset.tone = "accent"; else delete dot.dataset.tone; }
    shortcutTitle(node, label, binding);
  }
  function shortcutBadge(container, binding, variant = "inline") {
    const current = container.querySelector(":scope > .ui-shortcut");
    if (!binding) {current?.remove(); return;}
    if (current?.dataset.binding === binding && current.dataset.variant === variant) return;
    const badge = WaffleShortcut.render(binding, {variant, node:current ?? undefined});
    badge.dataset.binding = binding;
    if (!current) container.append(badge);
  }
  // A sentence with its keys drawn: the texts and nodes of WaffleKeymap.parts. `keys` are its fixed keys, by name.
  // A "+" after a keycap ("{mod}+wheel") stands a space from it, as every other word does.
  function shortcutParts(sentence, keys = {}, {variant = "inline", ...at} = {}) {
    return WaffleKeymap.parts(sentence, {...at, keys}).map((part, i, all) => part.key ? WaffleShortcut.render(part.key, {variant}) :
      variant !== "inline" && all[i - 1]?.key ? part.replace(/^\+/, " + ") : part);
  }
  const channelTabs = () => globalThis.WaffleChannelTabs;
  function paletteInstance(host,docId) {
    const tabInst = channelTabs()?.activeInstance?.(host, docId);
    if (tabInst) return tabInst;
    const occ = globalThis.WaffleConnectionPreview?.location()?.occurrence;
    return host?.instanceId?.() || (occ?.docId === docId ? occ?.instanceId : undefined);
  }
  /** Shows one copy of the sheet on view, or without an instance the sheet its copies share, as choosing its tab does. */
  async function showInstance(host, docId, instanceId) {
    const project = host.project(), {instances} = globalThis.WaffleHierarchy.instancesCached(project);
    if (instances.filter(i => i.doc.id === docId).length < 2) return;
    const tabs = channelTabs() ?? await globalThis.WaffleLazy.need("WaffleChannelTabs");
    if (host.project() === project && host.currentId() === docId) tabs.setActiveInstance(host, docId, instanceId);
  }
  /** The nets of a sheet as it is shown: in the tab of a channel those of that channel. */
  const netsShown = (host, doc) => globalThis.WaffleHierarchy.sheetNets(host.project(), doc, host.defs(), host, paletteInstance(host, doc.id));
  /** An object of a document with the name it is shown by: in the tab of a channel J1 is J1_CH2, and a wire is on VIN_CH2. */
  function asShown(host, doc, item) {
    if (item.kind === "part") return channelTabs()?.shownView(host, doc)?.displayPart(item) ?? item;
    const net = globalThis.Waffle.itemNet(doc, item, () => netsShown(host, doc));
    return net === (item.net || "") ? item : {...globalThis.WafflePackedBoard.plain(item), net};
  }
  function syncPaletteScopes(d) {
    const scope = d.hasAttribute("data-palette-commands") ? "commands" : d.dataset.paletteScope || "";
    for (const tab of d.querySelectorAll(".nav-palette-scopes [data-palette-filter]")) {
      const pressed = String(tab.dataset.paletteFilter === scope);
      if (tab.getAttribute("aria-pressed") !== pressed) tab.setAttribute("aria-pressed", pressed);
    }
  }
  // Capture placement before the dialog takes focus.
  function openPalette(entrance = "", continuation = null, at = {}) {
    const insert = entrance === "insert" || entrance === "/";
    const d = document.getElementById("palette"), input = d.querySelector("[role=combobox]");
    const h = globalThis.WaffleNavHost, previous = d.open ? d.paletteRequest?.previous : at.trigger || document.activeElement;
    const target = at.target || at.canvas || previous;
    const surface = target?.closest?.("dialog")?.paletteSurface || null;
    const point = at.point || at.world || surface?.point?.() || h?.palettePoint?.() || h?.pointer?.();
    const docId = at.docId || h?.currentId?.(), instanceId = at.instanceId || paletteInstance(h,docId);
    const request = {enhanced:true, entrance, continuation, previous, surface, target, entryKey:at.entryKey, source:at.source, docId, instanceId, point:point && [...point], pointerType:at.pointerType || "keyboard", selection:h?.selection?.() || [], tool:h?.tool?.()};
    d.paletteRequest = request;
    const entryMode = insert ? "insert" : entrance === ">" || entrance === "command" ? "command" : "search";
    if (d.dataset.mode !== entryMode) d.dataset.mode = entryMode;
    const isCommand = entryMode === "command";
    if (d.hasAttribute("data-palette-commands") !== isCommand) d.toggleAttribute("data-palette-commands", isCommand);
    const scopes = new Set(["find", "files", "library"]);
    const scoped = insert ? "insert" : scopes.has(entrance) ? entrance : "";
    if (scoped) { if (d.dataset.paletteScope !== scoped) d.dataset.paletteScope = scoped; }
    else if ("paletteScope" in d.dataset) delete d.dataset.paletteScope;
    syncPaletteScopes(d);
    const v = globalThis.visualViewport;
    if (v && !d.fitPaletteViewport) {
      let lx = NaN, ly = NaN, lw = NaN, lh = NaN, ls = null, lk = null;
      d.fitPaletteViewport = e => {
        if (e && !d.open) return;
        const x = v.offsetLeft, y = v.offsetTop, w = v.width, h = v.height;
        if (x !== lx) { d.style.setProperty("--palette-x", x + "px"); lx = x; }
        if (y !== ly) { d.style.setProperty("--palette-y", y + "px"); ly = y; }
        if (w !== lw) { d.style.setProperty("--palette-w", w + "px"); lw = w; }
        if (h !== lh) { d.style.setProperty("--palette-h", h + "px"); lh = h; }
        const short = h < 415, stacked = w <= 660;
        if (short !== ls) { d.toggleAttribute("data-palette-short", short); ls = short; }
        if (stacked !== lk) { d.toggleAttribute("data-palette-stacked", stacked); lk = stacked; }
      };
      v.addEventListener("resize",d.fitPaletteViewport);
      v.addEventListener("scroll",d.fitPaletteViewport);
    }
    d.fitPaletteViewport?.();
    const nextValue = scoped || isCommand ? "" : entrance;
    if (input.value !== nextValue) input.value = nextValue;
    if (!d.open) d.showModal();
    else input.focus({preventScroll:true});
    input.setSelectionRange(input.value.length, input.value.length);
    const begin = P => {if (d.open && d.paletteRequest === request) P.resume(d, request);};
    const P = globalThis.WafflePalette;
    if (P) begin(P);
    else {
      const earlyScope = new AbortController();
      const clear = event => {
        if (!d.open || d.paletteRequest !== request || !d.hasAttribute("data-palette-commands") && !d.dataset.paletteScope) return;
        if (event.type === "keydown" && (event.key !== "Backspace" || input.value)) return;
        event.preventDefault();
        d.removeAttribute("data-palette-commands"); delete d.dataset.paletteScope; d.dataset.mode = "search"; request.continuation = null;
        syncPaletteScopes(d);
        input.focus({preventScroll:true});
      };
      const options = {signal:earlyScope.signal};
      input.addEventListener("keydown", event => {
        if (d.open && d.paletteRequest === request && request.continuation?.(event, rec => {
          d.close();
          globalThis.WaffleKeymap.invoke(rec, (a, p) => h?.executeKey?.(a, p));
        })) event.stopPropagation();
        else clear(event);
      }, options);
      d.querySelector(".nav-palette-close")?.addEventListener("click", () => d.close(), options);
      d.querySelector(".nav-palette-scopes")?.addEventListener("click", event => {
        const tab = event.target.closest?.("[data-palette-filter]");
        if (!tab || !d.open || d.paletteRequest !== request) return;
        const next = tab.dataset.paletteFilter;
        if (input.value && /^[@>:]/.test(input.value)) input.value = input.value.slice(1).trimStart();
        d.toggleAttribute("data-palette-commands", next === "commands");
        if (next && next !== "commands") d.dataset.paletteScope = next; else delete d.dataset.paletteScope;
        d.dataset.mode = next === "commands" ? "command" : next === "insert" ? "insert" : "search";
        request.continuation = null; syncPaletteScopes(d); input.focus({preventScroll:true});
      }, options);
      globalThis.WaffleLazy.need("WafflePalette").then(P => {
        earlyScope.abort(); begin(P);
      }, error => {
        earlyScope.abort();
        if (d.open && d.paletteRequest === request) {d.close(); h?.info?.(error.message);}
      });
    }
    return d;
  }
  function openPaletteAction(action, continuation, at) {
    const entrance = globalThis.WaffleKeymap?.command?.(action)?.palette;
    if (typeof entrance !== "string") return false;
    openPalette(entrance,continuation,at);
    return true;
  }
  if (hasDOM()) {
    document.addEventListener("click", e => {
      const button = e.target.closest?.(".palette-insert-launch");
      if (!button) return;
      const h = globalThis.WaffleNavHost, surface = button.closest("dialog")?.paletteSurface;
      const canvas = surface?.canvas || h?.canvas?.(), rect = canvas?.getBoundingClientRect();
      const point = e.detail && rect ? surface ? surface.toWorld(e.clientX,e.clientY) : h.view().screenToWorld([e.clientX-rect.left,e.clientY-rect.top]) : null;
      openPaletteAction("insert-palette",null,{target:button,trigger:surface || !e.detail ? button : null,point,pointerType:e.pointerType || (e.detail ? "mouse" : "keyboard"),source:"button"});
    });
    document.addEventListener("waffle-insert-request", e => {
      if (e.defaultPrevented) return;
      e.preventDefault(); openPaletteAction("insert-palette", null, {...e.detail, target:e.target});
    });
  }

  // geometry
  // World bounds of one object; parts include their footprint or symbol.
  function itemBox(doc, defs, item) {
    if (!item) return null;
    try {return A().bounds(A().itemPoints(item, defs?.get?.(item.def), doc.kind));} catch {return null;}
  }
  function union(a, b) {return !a ? b : !b ? a : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];}
  function grow(b, d) {return b && [b[0] - d, b[1] - d, b[2] + d, b[3] + d];}
  const overlaps = (a, b) => !!a && !!b && a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
  const inside = (p, b) => !!p && !!b && p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
  // Limit the zoom for a single pad or pin.
  function cameraFor(box, w, h, cam, {margin = .3, maxFactor = 24, minScale = null} = {}) {
    const bw = Math.max(.5, box[2] - box[0]), bh = Math.max(.5, box[3] - box[1]);
    const ref = cam?.referenceScale || cam?.scale || 8;
    let scale = Math.min(w * (1 - margin) / bw, h * (1 - margin) / bh);
    scale = Math.min(scale, ref * maxFactor);
    if (minScale != null) scale = Math.max(scale, minScale);
    return {cx:(box[0] + box[2]) / 2, cy:(box[1] + box[3]) / 2, scale, referenceScale:ref};
  }

  // The height of a row placed by script: its own, or more where a finger may press (--row-h-min, style.css).
  const rowHeight = h => Math.max(h, hasDOM() && parseFloat(globalThis.getComputedStyle?.(document.documentElement).getPropertyValue("--row-h-min")) || 0);

  // toast
  // A brief, polite notice above the status bar. One at a time; it never takes focus.
  let toastNode = null, toastTimer = null;
  function toast(text, {kind = "info", ms = 2600} = {}) {
    if (!hasDOM() || !document.body) return null;
    if (!toastNode) {
      toastNode = el("div", null, "ui-toast"); toastNode.setAttribute("role", "status"); toastNode.setAttribute("aria-live", "polite");
      document.body.append(toastNode);
    }
    toastNode.textContent = text; toastNode.dataset.kind = kind; toastNode.hidden = false;
    // Over a panel with a composer it would hide what is typed or decided there, so it stands beside that panel, or above the
    // composer where the panel is as wide as the window.
    toastNode.style.inset = "";
    const own = toastNode.getBoundingClientRect(), under = [...document.querySelectorAll(".ui-composer")].map(n => n.closest("[data-tool-surface]") || n).find(n => {
      const r = n.getBoundingClientRect(); return r.width && r.left < own.right && own.left < r.right && r.top < own.bottom && own.top < r.bottom; });
    if (under) {
      const {left} = under.getBoundingClientRect();
      if (left > own.width + 32) toastNode.style.insetInlineEnd = innerWidth - left + 16 + "px";
      else toastNode.style.insetBlockEnd = innerHeight - (under.querySelector(".ui-composer") || under).getBoundingClientRect().top + 8 + "px";
    }
    toastNode.classList.add("is-shown");
    toastTimer?.cancel();
    const expire = () => { toastNode.classList.remove("is-shown"); toastNode.hidden = true; toastTimer = null; };
    if (globalThis.WaffleMotion?.afterVisible) toastTimer = WaffleMotion.afterVisible(ms, expire);
    else { const timer = setTimeout(expire, ms); toastTimer = {cancel: () => clearTimeout(timer)}; }
    return toastNode;
  }

  // The one place of a floating notice (.ui-notice[data-floating]): over the editing area, clear of the layer bar and the
  // bottom dock. The library places it and shows one of them at a time (shell/ui/components.css). `gone` leaves as `node`
  // comes; either may be null. The keyboard in a notice that goes or is covered moves to the one now shown, not onto one of
  // its commands, which the next key would run; with none shown, to the drawing.
  function floatNotice(node, gone = null) {
    const FLOATING = ".ui-notice[data-floating]", from = document.activeElement?.closest(FLOATING);
    gone?.remove();
    if (node) (document.querySelector("#editor-panes") || document.body).append(node);
    if (!from || from.isConnected && from.checkVisibility()) return node;
    const next = /** @type {HTMLElement | undefined} */ ([...document.querySelectorAll(FLOATING)].find(n => n.checkVisibility()));
    if (next) { next.tabIndex = -1; next.focus({preventScroll:true}); } else globalThis.WaffleShell?.focusEditor();
    return node;
  }

  // host
  // The editor publishes WaffleNavHost (see the integration patch). Modules call
  // ready(fn) and run once it exists, whatever the script order.
  const waiting = [];
  function ready(fn) {
    if (globalThis.WaffleNavHost) {try {fn(globalThis.WaffleNavHost);} catch (e) {globalThis.console?.error?.(e);} return;}
    waiting.push(fn);
  }
  function hostReady(host) {while (waiting.length) {const fn = waiting.shift(); try {fn(host);} catch (e) {globalThis.console?.error?.(e);}}}

  // index.html lays the whole menu bar out. A row of a feature that can be off is hidden there until the feature is on.
  // Quick Search lists the rows in view, so a change here rebuilds its command list too.
  function showMenuRow(action, on) {
    if (!hasDOM()) return;
    let changed = false;
    for (const b of document.querySelectorAll('.work-menu [data-action="' + action + '"]')) {
      changed ||= b.hidden === !!on;
      b.hidden = !on;
    }
    if (changed) globalThis.WafflePalette?.invalidateCommands?.();
  }
  function menuLabel(button) {
    return (button.dataset.label || [...button.childNodes]
      .filter(node => !/** @type {Element} */ (node).classList?.contains("ui-shortcut")).map(node => node.textContent).join("")).trim();
  }
  // What a menu, flyout, tool or list calls an action: the command registry's name for it (`whole`: the title, not its short
  // form), or, for an action that is no keyboard command, the menu bar's own row.
  function commandName(action, kind = document.body.dataset.kind || "schematic", whole = false) {
    const K = globalThis.WaffleKeymap, command = K?.forAction?.(action);
    if (command) return K.nameOf(command, kind, whole);
    const row = /** @type {HTMLElement | null} */ (document.querySelector('.menubar [data-action="' + action + '"]'));
    return row ? menuLabel(row) : action;
  }
  // Change an installed menu item's label, keeping its shortcut hint. Quick Search reads the menu text, so
  // a label it rewrote rebuilds the palette's command list.
  function setMenuLabel(action, text) {
    if (!hasDOM()) return;
    const label = globalThis.WaffleI18n?.text?.(text, "menu") ?? text; // i18n: menu label
    let changed = false;
    for (const b of document.querySelectorAll('.work-menu [data-action="' + action + '"]')) {
      if (menuLabel(b) === label) continue;
      const node = [...b.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
      if (node) node.nodeValue = label; else b.prepend(label);
      changed = true;
    }
    if (changed) globalThis.WafflePalette?.invalidateCommands?.();
  }
  function setChecked(action, on) {
    if (!hasDOM()) return;
    const checked = String(!!on);
    for (const b of document.querySelectorAll('[data-action="' + action + '"][data-checkable]')) {
      b.setAttribute("role", "menuitemcheckbox");
      b.setAttribute("aria-checked", checked);
      b.dataset.checked = checked;
    }
  }

  let loadingMenu = null; // the menu button whose menu is still loading
  function actionMenu(trigger, commands, options = {}) {
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", "false");
    trigger.classList.add("action-menu-button");
    trigger.onclick = async () => {
      // Expanded from the press on: a panel that waits for its open menu must not take the button away while the menu loads.
      // (Busy until then: it is no open menu to the press that gives the drawing the keyboard, shell.js onFramePress.)
      trigger.setAttribute("aria-expanded", "true"); trigger.setAttribute("aria-busy", "true"); loadingMenu = trigger;
      try {
        const menu = await globalThis.WaffleLazy.need("WaffleContextMenu");
        const entries = typeof commands === "function" ? await commands() : commands;
        if (trigger.isConnected && !trigger.disabled) return menu.dropdown(trigger, entries, options);
      } catch (err) { globalThis.WaffleNavHost?.info(err.message); }
      finally { trigger.removeAttribute("aria-busy"); if (loadingMenu === trigger) loadingMenu = null; }
      trigger.setAttribute("aria-expanded", "false");
    };
    trigger.addEventListener("keydown", event => {
      if (event.key === "ArrowDown") {event.preventDefault(); trigger.click();}
    });
    return trigger;
  }
  // WaffleUIKit draws a container again: a press that waits for its menu goes to the same button of the new drawing, as an
  // open menu does (WaffleContextMenu.keep).
  function keepPress(container, rebuild, placeOf) {
    const from = loadingMenu;
    if (!from || !container.contains(from)) return rebuild();
    const place = placeOf(container, from), out = rebuild();
    // (For the button alone: a row around it may draw the container again when it is clicked.)
    if (!from.isConnected) place.find()?.dispatchEvent(new MouseEvent("click", {cancelable: true}));
    return out;
  }

  const statusMore = hasDOM() && document.getElementById("status-more");
  if (statusMore) actionMenu(statusMore, () => WaffleContextMenu.statusItems(statusMore), {above:true});
  const zoomButton = hasDOM() && document.getElementById("zoom-value");
  const zoomHeading = globalThis.WaffleI18n?.define?.({"statusbar.zoom_level": "Zoom level"})?.("statusbar.zoom_level") ?? "Zoom level";
  if (zoomButton && zoomButton.tagName === "BUTTON") actionMenu(zoomButton, () => WaffleContextMenu.zoomItems(), {above:true, heading:zoomHeading});
  // The status bar's saved hidden items before first paint, and its context menu (right-click, Shift+F10,
  // the menu key). A saved order holds the items back until WaffleStatusBar (lazy) has placed them.
  const statusBar = hasDOM() && document.querySelector("footer.statusbar");
  if (statusBar) {
    const load = () => globalThis.WaffleLazy.need("WaffleStatusBar");
    const menu = e => {
      // Inside an open menu of the bar (Grid) the key belongs to that menu, as before (Windows and Linux send contextmenu with it).
      if (/** @type {Element} */ (e.target).closest?.(".menu-items,[role=menu]")) return;
      e.preventDefault(); load().then(S => S.menu(e), err => globalThis.WaffleNavHost?.info(err.message));
    };
    let saved = null;
    try { saved = globalThis.WafflePref.get("workbench.statusBar"); } catch {}
    if (saved) {
      const hidden = Array.isArray(saved.hidden) ? saved.hidden : [];
      for (const n of statusBar.querySelectorAll("[data-sb-item]")) n.toggleAttribute("data-sb-hidden", hidden.includes(n.dataset.sbItem));
      if (saved.order) statusBar.dataset.sbPending = "";
      load().then(S => S.apply(), () => delete statusBar.dataset.sbPending);
    } else {
      // The pre-paint script (index.html) read a layout this store does not have: show the default bar.
      delete statusBar.dataset.sbPending;
      for (const n of statusBar.querySelectorAll("[data-sb-hidden]")) n.removeAttribute("data-sb-hidden");
    }
    // A settings import or Reset all applies too; Preferences loads once the page has parsed (active-bar.js).
    document.addEventListener("DOMContentLoaded", () => globalThis.WaffleLazy.need("WafflePrefs").then(P =>
      P.on?.("workbench.statusBar", () => load().then(S => S.apply(), () => {})), () => {}), {once:true});
    statusBar.addEventListener("contextmenu", menu);
    statusBar.addEventListener("keydown", e => {
      if (!e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) menu(e);
    });
  }

  // Read the saved Cross Select mode before Cross Probe loads, so the first menu shows it.
  function crossSelectEnabled() {
    try { return globalThis.localStorage?.getItem("atrium-cross-select") === "1"; }
    catch { return false; }
  }
  // Whether a tool takes hold of something of its own at this press (at, editor.js liveTools). What hears a press before
  // the canvas does, such as a marker, a comment pin or Alt+click, leaves that one alone. With something in the hand no
  // tool is asked.
  function onGrip(host, e) {
    if (globalThis.WaffleCanvasInput?.isGrip(e)) return true;
    if (host.drag?.() || e.target !== host.canvas?.()) return false;
    const b = e.target.getBoundingClientRect(), v = host.view(), p = v.screenToWorld([e.clientX - b.left, e.clientY - b.top]);
    return !!host.toolAt?.(p, v.scale(), e)?.grip;
  }
  // What the editor's own press takes there (editor.js pressTakes): an object or a part's text; null where nothing is.
  // What is only an outline or a filled area there (a pour, a region, a sheet frame) is none: it leaves the press to an overlay.
  const isArea = i => i.kind === "polygon" || !!i.points && !!(i.closed || i.fill) || WaffleSchObjects.isFrame(i);
  function objectUnder(host, e) {
    const under = host.pressTakes(e);
    return under && (under.text || !isArea(under.item)) ? under : null;
  }
  // The one rule for a press on what is drawn over the drawing: a problem marker, a comment pin, a channel pill. open is
  // what the overlay there does (nothing where there is none). As in Altium, the object under it takes the press until
  // it is selected, so a small part there can be selected and dragged; a click on the selected object then opens the
  // overlay, and so does a press where no object is. A finger has no hover to read an overlay by: its tap opens it.
  // With Shift, Ctrl or Cmd the press is the drawing's; modified: where no object is, it still opens this one.
  // Returns true when the overlay took the press, false when it is the drawing's (an object's, an armed tool's, a drop's),
  // and null when it is no click on the drawing at all (Pan, a modifier, another button, a tool's grip, taken before).
  const DOUBLE_MS = 500, answered = new WeakMap(); // press event -> an overlay took it
  let selecting = -Infinity;
  function press(host, e, open, {modified = false} = {}) {
    const modifier = e.shiftKey || e.ctrlKey || e.metaKey;
    if (answered.get(e) || e.target?.tagName !== "CANVAS" || e.button !== 0 || e.altKey || modifier && !modified ||
      host.panHeld?.() || onGrip(host, e)) return null;
    if (!open || answered.has(e) || host.tool?.() !== "select" || host.drag?.() || globalThis.WaffleCanvasInput?.isDrag(e)) return false;
    const under = e.pointerType === "touch" ? null : objectUnder(host, e);
    answered.set(e, !under);
    if (!under) { e.preventDefault(); e.stopPropagation(); open(); return true; }
    if (modifier) return false;
    // A sheet's part text is selected as a field of its own, a board's with its part.
    const selected = host.selection(), key = under.text?.key, field = key && host.fieldFocus();
    if (key ? field?.mode !== "selected" || field.id !== under.item.id || field.key !== key : !under.ids.every(id => selected.includes(id))) { selecting = e.timeStamp; return false; }
    if (e.timeStamp - selecting < DOUBLE_MS) return false; // the second click of a double click
    WafflePointerDrag.ended(e, up => {
      // Escape ends the editor's drag early, and one that has moved is no click. Opened after the editor has ended the press.
      const drag = host.drag?.();
      if (up.type === "pointerup" && drag && !drag.before && !drag.moved) setTimeout(open, 0);
    });
    return false;
  }
  // Opens the Agent panel with `ask` (ai-ui.js open), or with what ask() answers once the panel's code is there, and sends
  // nothing. Where the project has gone by then, or current() says the asker has, nothing opens.
  async function askAgent(host, ask, current = globalThis.WaffleProjectSession.capture(host, {document: false})) {
    const focusMoved = host.watchFocus?.();
    try {
      const ui = await globalThis.WaffleLazy.need("WaffleAskUI"), given = current() && (typeof ask === "function" ? await ask() : ask);
      if (given && current()) await ui.open({...given, focusMoved});
    } catch (error) { host.info?.(error.message); }
  }
  return {askAgent, inScope, documentName, documentIcon, crossSelectEnabled, onGrip, objectUnder, press, when, el, elementIn, classedElement, elWithAttributes, appendPropertyRow, setPropertyRow, appendSwitchRow, renderKeepoutRestrictions, measure, icon, button, actionButton, actionMenu, keepPress, shortcutTitle, statusSnap, shortcutBadge, shortcutParts, openPalette, openPaletteAction, paletteInstance, showInstance, netsShown, asShown, isMac, itemBox, union, grow, overlaps, inside, cameraFor,
    toast, floatNotice, rowHeight, ready, hostReady, showMenuRow, commandName, menuLabel, setMenuLabel, setChecked};
})();
globalThis.WaffleToast = {show:(t, o) => WaffleNavCommon.toast(t, o), notice: (node, gone) => WaffleNavCommon.floatNotice(node, gone)};
// The PCB List loads from its menu or rail button on first use.
globalThis.WaffleLazy?.register?.("WafflePCBList", {scripts:["packages/pcb-editing/pcb-list.js"],deps:["WaffleWindowedTable","WafflePCBEdit"]}, ["pcb-list"]);
