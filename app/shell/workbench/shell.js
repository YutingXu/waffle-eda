"use strict";

// Shell behaviour that sits outside the editor: collapsible Properties sections
// (remembered per title), and a brief cue when the status text changes. Dock panels
// do not collapse: each is a dock tab (dock.js), and its header row no longer titles it. Everything here is presentation-only; the editor never depends on it.
globalThis.WaffleShell = (() => {
  const G = globalThis, doc = G.document;
  if (!doc?.getElementById) return {};
  const docOf = n => G.WaffleHostDocuments?.docOf ? G.WaffleHostDocuments.docOf(n) : (n?.ownerDocument || (n?.nodeType === 9 ? n : doc) || null);
  const winOf = n => G.WaffleHostDocuments?.winOf ? G.WaffleHostDocuments.winOf(n) : (docOf(n)?.defaultView || G.window || G);
  const onDoc = fn => {
    if (G.WaffleHostDocuments?.onDocument) return G.WaffleHostDocuments.onDocument(fn);
    if (doc) fn({type: "attach", doc, win: G.window || G});
    return () => {};
  };
  const child = (parent, test) => Array.from(parent?.children || []).filter(test);
  try {
  const store = {
    read(key, fallback = []) {
      try {
        const saved = globalThis.localStorage?.getItem(key);
        return saved == null ? fallback : JSON.parse(saved);
      } catch { return fallback; }
    },
    write(key, values) { try { globalThis.localStorage?.setItem(key, JSON.stringify([...values])); } catch {} }
  };
  const SECTION_KEY = "atrium.collapsed-sections";
  // By title, whatever its case: titles have changed theirs, and what the user collapsed stays collapsed.
  const sectionKey = title => String(title).toLowerCase(), collapsedSections = new Set(Array.from(store.read(SECTION_KEY, ["Selection filter"]) || [], sectionKey));
  function collapseBody(container, heading) {
    const wrapper = doc.createElement("div"), content = doc.createElement("div");
    const focused = container.contains(doc.activeElement) && doc.activeElement;
    wrapper.className = "ui-collapse";
    content.className = "ui-collapse-content";
    for (const item of [...container.childNodes]) if (item !== heading) content.append(item); // with appendOnLoad markers
    wrapper.append(content);
    container.append(wrapper);
    wrapper.inert = container.classList.contains("collapsed");
    if (focused && !wrapper.inert && doc.activeElement !== focused) focused.focus({preventScroll:true});
    return wrapper;
  }

  // A header becomes a disclosure control without changing its heading role in
  // the document outline: the button inside carries the state.
  function makeToggle(header, title, collapsed, onToggle) {
    if (header.dataset.collapsible) return;
    header.dataset.collapsible = "true";
    const label = doc.createElement("button");
    label.type = "button";
    label.className = "section-toggle ui-disclosure-marker";
    label.setAttribute("aria-expanded", String(!collapsed));
    while (header.firstChild) label.append(header.firstChild);
    // The title stays on one line; what a narrow dock cuts is in its tooltip, as for a library section title.
    for (const text of [...label.childNodes].filter(n => n.nodeType === 3 && n.data.trim())) {
      const title = doc.createElement("span");
      title.className = "ui-section-title";
      text.replaceWith(title);
      title.append(text);
    }
    header.append(label);
    label.addEventListener("click", event => { event.stopPropagation(); onToggle(label); });
    label.addEventListener("keydown", event => {
      if (event.key !== " ") return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) label.click();
    });
  }

  // Properties: sections are rebuilt on every inspect(), so re-apply on change.
  const inspector = doc.getElementById("inspector");
  const selectionSummary = doc.createElement("p");
  selectionSummary.id = "canvas-selection-summary";
  selectionSummary.className = "visually-hidden";
  selectionSummary.setAttribute("role", "status");
  inspector?.before(selectionSummary);
  function describeCanvas() {
    const host = globalThis.WaffleNavHost;
    if (!host || !inspector) return;
    // The one selected object, by the journal's index of the document (host.selectedItems), not by going through the list.
    const design = host.doc(), ids = host.selection(), selected = ids.length === 1 ? (host.selectedItems ? host.selectedItems()[0] : design.items.find(i => i.id === ids[0])) ?? null : null;
    let summary = "No objects selected.";
    if (ids.length > 1) {
      const section = inspector.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)");
      const counts = [...(section?.querySelectorAll(".ui-prop-row") || [])]
        .map(row => [row.firstElementChild?.textContent, row.lastElementChild?.textContent])
        .filter(([kind, count]) => kind && /^\d+$/.test(count));
      const breakdown = counts.map(([kind, count]) => kind + " count " + count + ".").join(" ");
      summary = ids.length + " objects selected." + (breakdown ? " " + breakdown : "");
    } else if (selected) {
      const title = selected.kind === "part" ? (design.kind === "pcb" ? "Footprint" : "Symbol")
        : globalThis.WaffleSchObjects?.isFrame(selected) ? "Frame" : globalThis.WaffleSchObjects?.LABELS?.[selected.kind] || ({netlabel:"Net label", label:"Text", track:"Track", via:"Via", pad:"Pad"})[selected.kind]
          || selected.kind.replace(/([a-z])([A-Z])/g, "$1 $2");
      const name = selected.ref || selected.name || selected.text;
      const net = selected.net || (selected.kind === "wire"
        ? [...inspector.querySelectorAll(".ui-prop-row")].find(n => n.firstElementChild?.textContent === "Connected net")?.lastElementChild?.textContent : "");
      const layer = selected.layer && (WaffleLayers.name(selected.layer) || selected.layer);
      summary = title + (name ? " " + name : "") + " selected." +
        (selected.value ? " " + selected.value + "." : "") + (net ? " Net " + net + "." : "") + (layer ? " Layer " + layer + "." : "");
    }
    if (selectionSummary.textContent !== summary) selectionSummary.textContent = summary;
    for (const pane of host.panes()) {
      const name = host.docById(pane.docId)?.name;
      const label = name ? name + " design canvas" : "Design canvas";
      if (pane.canvas.getAttribute("aria-label") !== label) pane.canvas.setAttribute("aria-label", label);
      if (pane.active && pane.canvas.getAttribute("aria-describedby") !== selectionSummary.id) pane.canvas.setAttribute("aria-describedby", selectionSummary.id);
      else if (!pane.active) pane.canvas.removeAttribute("aria-describedby");
    }
  }
  function decorateInspector() {
    for (const section of child(inspector, n => n.classList?.contains("inspect-section"))) {
      const heading = child(section, n => n.matches("h3,.inspect-section-heading"))[0];
      const header = heading?.tagName === "H3" ? heading : child(heading, n => n.tagName === "H3")[0];
      if (!header || header.dataset.collapsible) continue;
      const title = sectionKey(section.dataset.collapseKey || header.textContent.trim());
      const collapsed = collapsedSections.has(title);
      section.classList.toggle("collapsed", collapsed);
      const body = collapseBody(section, heading), state = {title, header, body, button: null};
      makeToggle(header, title, collapsed, button => {
        const now = !section.classList.contains("collapsed");
        section.classList.toggle("collapsed", now);
        body.inert = now;
        button.setAttribute("aria-expanded", String(!now));
        if (now) collapsedSections.add(state.title); else collapsedSections.delete(state.title);
        store.write(SECTION_KEY, collapsedSections);
      });
      state.button = header.querySelector(":scope > .section-toggle");
      titled.set(section, state);
    }
    describeCanvas();
  }
  // Properties took another object without rebuilding its sections (editor.js showForm). A section titled by
  // the object (a part's designator) is then open or collapsed as the section of that title was left.
  const titled = new WeakMap();
  function retitled() {
    for (const section of child(inspector, n => n.classList?.contains("inspect-section"))) {
      const state = titled.get(section), title = state && sectionKey(section.dataset.collapseKey || state.header.textContent.trim());
      if (!state || title === state.title) continue;
      const collapsed = collapsedSections.has(title);
      state.title = title;
      section.classList.toggle("collapsed", collapsed);
      state.body.inert = collapsed;
      state.button?.setAttribute("aria-expanded", String(!collapsed));
    }
    describeCanvas();
  }
  globalThis.WaffleNavHost?.on("panes", describeCanvas);
  globalThis.WaffleNavHost?.on("properties", retitled);
  if (inspector && typeof MutationObserver !== "undefined") {
    new MutationObserver(decorateInspector).observe(inspector, { childList: true });
    decorateInspector();
  }

  const animatedDetails = ".project-tree,.tree-folder,.inspector-disclosure";

  const {FIELD, visible, available, disclosed, focusableFromMarkup, dialog, confirm, adoptDialog, openDialog, setupDialogs} = WaffleUI;
  function focusEditor() {
    if (globalThis.WaffleStartPage?.isOpen?.()) return;
    const canvas = globalThis.WaffleNavHost?.canvas?.();
    if (canvas?.inert && globalThis.WaffleDocViews?.focusPane) { globalThis.WaffleDocViews.focusPane(canvas); return; }
    const viewer = canvas?.parentElement?.querySelector(":scope > .v3d:has(> .v3d-bar) > canvas");
    const surface = available(viewer) ? viewer : canvas;
    if (available(surface)) surface.focus({preventScroll:true});
  }
  setupDialogs(focusEditor, opener);
  // The frame stands around the drawing (and + on it), and so do the bars of a library editor around its own
  // (data-drawing-bar): a click on one of its controls gives the keyboard to the drawing before the
  // control does its work, so what that opens (a menu, a dialog, a search field) can take it and gives it back there.
  // A control reached with the keyboard or pressed by a screen reader (detail 0) keeps it, and so does an open menu.
  const FRAME = ".appbar,.editor-tabbar,.pane-tabs,.dock-tabs,.active-bar,.v3d-bar,.channel-tab-bar,.layer-bar,.statusbar,.palette-insert-launch";
  // What gives the keyboard to the drawing of a bar, or null for a node that is in none.
  function drawingAt(node) {
    const bar = node?.closest?.("[data-drawing-bar]"), canvas = bar && [...bar.closest("dialog").querySelectorAll("canvas")].find(available);
    if (canvas) return () => canvas.focus({preventScroll:true});
    return node?.closest?.(FRAME) && !node.closest("dialog,[role=dialog],[role=menu]") ? focusEditor : null;
  }
  const controlAt = node => { const control = node?.closest?.("button,summary,[role=tab],[type=checkbox]"); return drawingAt(control) ? control : null; };
  let pressed = null;
  function onFramePress(event) {
    // A list box opens at the press (WaffleSelectPopup), so the drawing has the keyboard before that.
    if (event.type === "pointerdown") { pressed = controlAt(event.target); if (event.target.tagName === "SELECT") drawingAt(event.target)?.(); return; }
    const real = event.type === "contextmenu" ? event.button === 2 || event.ctrlKey || event.pointerType === "touch"
      : event.detail && (event.type === "click" || event.button === 1);
    // Released off the control, or as a drag (also a slip on a document tab), the press ends without a click.
    const off = event.type === "dragend" || event.type === "pointerup" && pressed !== controlAt(event.target);
    const control = off ? pressed === doc.activeElement && pressed : real && controlAt(event.target);
    if (control && !control.matches("[aria-haspopup][aria-expanded=true]:not([aria-busy=true])")) drawingAt(control)();
  }
  for (const type of ["pointerdown", "pointerup", "click", "auxclick", "contextmenu", "dragend"]) winOf(doc).addEventListener?.(type, onFramePress, true);
  // Who has the keyboard back when the menu of a control closes: the control, or the drawing if a click left it there.
  function opener(control) {
    const focus = drawingAt(control), at = docOf(control).activeElement;
    return focus && at && at !== doc.body && at !== control ? {focus} : control;
  }

  // ------------------------------------------------- Roving focus (toolbars, Projects)
  // Each toolbar and the Projects tree is one Tab stop; arrow keys move inside it.
  const ROVE = "button:not(:disabled):not([hidden])";
  function roveItems(group, fromMarkup = false) {
    const tree = group.id === "projects-tree";
    const eligible = fromMarkup ? focusableFromMarkup : tree ? available : visible;
    return Array.from(group.querySelectorAll(tree ? "summary, :is(#documents,.project-documents) > button" : ROVE))
      .filter(n => (tree || n.closest("[role=toolbar]") === group) && eligible(n));
  }
  function roveSync(group, fromMarkup = false) {
    const items = roveItems(group, fromMarkup); if (!items.length) return;
    const keep = items.find(n => n.tabIndex === 0 && n.dataset.rove === "on") || items.find(n => n.matches("[aria-current=true],[aria-pressed=true],[aria-selected=true]")) || items[0];
    for (const n of items) { n.tabIndex = n === keep ? 0 : -1; n.dataset.rove = n === keep ? "on" : ""; }
  }
  function roveTo(group, node) {
    for (const n of roveItems(group)) { n.tabIndex = n === node ? 0 : -1; n.dataset.rove = n === node ? "on" : ""; }
    node.focus();
  }
  const projectsBody = doc.querySelector(".panel-projects .panel-body");
  if (projectsBody) { projectsBody.id ||= "projects-tree"; doc.getElementById("documents")?.setAttribute("role", "tree"); }

  // ------------------------------------------------- Native behaviour (docs/design-system.md)
  // Waffle is an app, not a page: one policy per browser behaviour, for the whole window.
  const TEXT_FIELD = "input:not([type=checkbox],[type=radio],[type=range],[type=color],[type=button],[type=submit],[type=reset],[type=file],[type=image]),textarea,[contenteditable]:not([contenteditable=false])";
  const editable = node => !!node?.closest?.(TEXT_FIELD);

  const NAV_KEYS = new Set(["Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Enter", " "]);
  const UNCHANGED = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "Escape", "Dead", "Process", "Unidentified"]);

  // Browser shortcuts never reach the browser: reload, find, history, print, save, address bar,
  // bookmarks, view source, developer tools, caret browsing and page zoom. The keymap runs first
  // (document listeners); this window listener only cancels what nothing handled. On the macOS
  // host the menu bar owns its own key equivalents (main.swift), so those are left alone there.
  const mac = /Mac|iPhone|iPad/i.test(G.navigator?.platform || "");
  const menuBarKeys = mac && G.webkit?.messageHandlers?.atriumHost ? new Set(["n", "o", "s", "w", "z", "x", "c", "v", "a", "0", "h", "q", "m", ","]) : new Set();
  // Command keys that only a browser uses; the second set also edits text (Redo, Underline…),
  // so it is cancelled only outside fields.
  const BROWSER_MOD = new Set(["r", "f", "g", "[", "]", "p", "s", "o", "l", "d", "j", "=", "+", "-", "_", "0"]);
  const BROWSER_MOD_CHROME = new Set(["u", "e", "y", "k", ...(mac ? [] : ["h"])]);
  const BROWSER_FN = new Set(["F3", "F5", "F7", "F12", "BrowserBack", "BrowserForward", "BrowserRefresh", "BrowserSearch"]);
  function browserShortcut(event) {
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (BROWSER_FN.has(key)) return true;
    const field = editable(event.target);
    if (mod) return (BROWSER_MOD.has(key) || !field && BROWSER_MOD_CHROME.has(key)) && !menuBarKeys.has(key);
    if (field) return false;
    return key === "Backspace" && !event.altKey || event.altKey && !mac && (key === "ArrowLeft" || key === "ArrowRight");
  }

  // Links: an external http(s) link opens in the system browser; the window never navigates. A refusal is reported.
  function openURL(href, win = G) {
    if (G.WaffleHost?.openURL) Promise.resolve(G.WaffleHost.openURL(href)).catch(e => G.WaffleNavHost.info(e.message));
    else if (!G.WaffleHost) win.open?.(href, "_blank", "noopener,noreferrer");
  }
  function openExternal(event) {
    const link = event.target?.closest?.("a[href]");
    if (!link || event.defaultPrevented || event.type === "auxclick" && event.button !== 1) return;
    let url;
    try { url = new URL(link.getAttribute("href"), G.location?.href); } catch { return; }
    if (!/^https?:$/.test(url.protocol)) return;
    event.preventDefault();
    if (url.username || url.password) return;
    openURL(url.href, winOf(link));
  }

  const docCleanups = new WeakMap();
  onDoc(({type, doc: d, win: w}) => {
    if (!d?.addEventListener) return;
    const win = w || d.defaultView || G;
    if (type === "detach") {
      docCleanups.get(d)?.();
      docCleanups.delete(d);
      return;
    }
    if (docCleanups.has(d)) return;
    const root = d.documentElement;
    const navigating = on => { if (on) root.dataset.focusNav = "keys"; else delete root.dataset.focusNav; };
    const onDetailsToggle = event => {
      const details = event.target;
      if (!details.matches?.(animatedDetails)) return;
      const body = details.querySelector(":scope > .ui-collapse");
      if (body) body.inert = !disclosed(details);
    };
    const toggleDetails = (details, summary, event) => {
      const body = details.querySelector(":scope > .ui-collapse");
      if (!body) { details.open = !details.open; return; }
      const motion = G.WaffleMotionUI;
      if (motion?.disclosure) {
        motion.disclosure(details, summary, body, event);
        return;
      }
      details.open = !details.open;
      details.classList.remove("ui-detail-closing");
      summary.removeAttribute("aria-expanded");
      body.inert = !details.open;
    };
    const onDetailsClick = event => {
      const summary = event.target.closest?.(`:is(${animatedDetails}) > summary`);
      if (!summary || event.defaultPrevented) return;
      const details = summary.parentElement, body = details.querySelector(":scope > .ui-collapse");
      if (!body) return;
      event.preventDefault();
      toggleDetails(details, summary, event);
    };
    const onRoveKey = event => {
      const group = event.target.closest?.("[role=toolbar],#projects-tree");
      if (!group || event.altKey || event.ctrlKey || event.metaKey || event.target.matches?.(FIELD + ",textarea")) return;
      const items = roveItems(group), at = items.indexOf(event.target);
      if (at < 0) return;
      const tree = group.id === "projects-tree", key = event.key;
      const next = tree ? { ArrowDown: 1, ArrowUp: -1 }[key] : { ArrowRight: 1, ArrowLeft: -1, ArrowDown: group.getAttribute("aria-orientation") === "vertical" ? 1 : 0, ArrowUp: group.getAttribute("aria-orientation") === "vertical" ? -1 : 0 }[key];
      let dest = null;
      if (next) dest = items[(at + next + items.length) % items.length];
      else if (key === "Home") dest = items[0];
      else if (key === "End") dest = items.at(-1);
      else if (tree && (key === "ArrowLeft" || key === "ArrowRight")) {
        const t = event.target, details = t.tagName === "SUMMARY" ? t.parentElement : null;
        const open = !!details && disclosed(details);
        const depth = Number(t.dataset.depth || 0);
        if (key === "ArrowRight") {
          if (details && !open) toggleDetails(details, t, event);
          else if (details?.contains(items[at + 1]) || Number(items[at + 1]?.dataset.depth || 0) > depth) dest = items[at + 1];
        } else if (open) toggleDetails(details, t, event);
        else if (depth) dest = items.slice(0, at).findLast(row => Number(row.dataset.depth || 0) === depth - 1);
        else {
          const parent = (details ? details.parentElement : t).closest("details");
          dest = parent?.querySelector(":scope > summary") || null;
        }
        event.preventDefault();
      } else return;
      event.preventDefault();
      if (dest) roveTo(group, dest);
    };
    const onRoveFocusIn = event => {
      const group = event.target.closest?.("[role=toolbar],#projects-tree");
      if (group && roveItems(group).includes(event.target)) roveTo(group, event.target);
    };
    const onNavKey = event => {
      if (UNCHANGED.has(event.key) || event.isComposing) return;
      const plain = !event.ctrlKey && !event.metaKey && !event.altKey, target = event.target;
      const field = editable(target);
      if (!plain) { navigating(false); return; }
      if (event.key === "Tab") { navigating(true); return; }
      if (field) return;
      const control = target?.closest && target !== d.body && target !== root && !target.matches("canvas");
      navigating(!!control && NAV_KEYS.has(event.key));
    };
    // A finger after the mouse shows the controls that had waited for a hover. One that was not there to be seen when the
    // finger came down is not pressed by it.
    const PRESSED = "button,a,[role=button]";
    let seen = null;
    const onPointerDownNav = e => {
      navigating(false); seen = null;
      if (e.pointerType !== "touch") return;
      if (root.dataset.pointer !== "touch") seen = (e.target.closest?.(PRESSED) || e.target).checkVisibility?.({opacityProperty: true}) === false ? d : e.target;
      root.dataset.pointer = "touch";
    };
    const onFirstTap = e => {
      const at = seen, control = e.detail && e.target.closest?.(PRESSED); seen = null;
      if (at?.isConnected && control && !control.contains(at)) { e.preventDefault(); e.stopPropagation(); }
    };
    const onPointerMoveNav = e => {
      if (e.pointerType !== "touch" && !e.buttons && (e.movementX || e.movementY)) delete root.dataset.pointer;
    };
    const onWinKey = event => {
      if (!event.defaultPrevented && event.isTrusted && !event.isComposing && browserShortcut(event)) event.preventDefault();
    };
    const onFieldFocus = event => {
      const field = event.target;
      if (!field?.matches?.("input")) return;
      if (!field.hasAttribute("autocomplete")) field.setAttribute("autocomplete", "off");
      if (field.hasAttribute("spellcheck")) return;
      field.spellcheck = false;
      field.setAttribute("autocorrect", "off");
      field.setAttribute("autocapitalize", "off");
    };
    const onDragStart = event => {
      const node = event.target?.nodeType === 3 ? event.target.parentElement : event.target;
      if (!node?.closest || node.closest("[draggable=true]")) return;
      const selection = win.getSelection?.();
      if (editable(node) || selection && !selection.isCollapsed && selection.containsNode?.(node, true) && (win.getComputedStyle || G.getComputedStyle)(node).userSelect !== "none") return;
      event.preventDefault();
    };
    const onRootScroll = event => {
      const node = event.target === d ? d.scrollingElement : event.target;
      if ((node === root || node === d.body) && (node.scrollTop || node.scrollLeft)) node.scrollTop = node.scrollLeft = 0;
    };
    d.addEventListener("toggle", onDetailsToggle, true);
    d.addEventListener("click", onDetailsClick);
    d.addEventListener("keydown", onRoveKey);
    d.addEventListener("focusin", onRoveFocusIn);
    d.addEventListener("keydown", onNavKey, true);
    d.addEventListener("pointerdown", onPointerDownNav, true);
    d.addEventListener("click", onFirstTap, true);
    d.addEventListener("pointermove", onPointerMoveNav, true);
    win.addEventListener?.("keydown", onWinKey);
    d.addEventListener("focusin", onFieldFocus, true);
    d.addEventListener("dragstart", onDragStart, true);
    d.addEventListener("click", openExternal);
    d.addEventListener("auxclick", openExternal);
    d.addEventListener("scroll", onRootScroll, {capture:true, passive:true});
    const MO = win.MutationObserver || G.MutationObserver;
    let resync = null;
    if (typeof MO === "function") {
      const roveGroups = () => [...d.querySelectorAll("[role=toolbar]"), ...(d === doc && projectsBody ? [projectsBody] : [])];
      resync = new MO(records => { const seen = new Set(); for (const r of records) { const g = r.target.closest?.("[role=toolbar],#projects-tree"); if (g && !seen.has(g)) { seen.add(g); roveSync(g); } } });
      for (const g of roveGroups()) {
        roveSync(g, g.hasAttribute("data-initial-roving"));
        resync.observe(g, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "disabled", "aria-current", "open"] });
      }
    }
    docCleanups.set(d, () => {
      d.removeEventListener("toggle", onDetailsToggle, true);
      d.removeEventListener("click", onDetailsClick);
      d.removeEventListener("keydown", onRoveKey);
      d.removeEventListener("focusin", onRoveFocusIn);
      d.removeEventListener("keydown", onNavKey, true);
      d.removeEventListener("pointerdown", onPointerDownNav, true);
      d.removeEventListener("click", onFirstTap, true);
      d.removeEventListener("pointermove", onPointerMoveNav, true);
      win.removeEventListener?.("keydown", onWinKey);
      d.removeEventListener("focusin", onFieldFocus, true);
      d.removeEventListener("dragstart", onDragStart, true);
      d.removeEventListener("click", openExternal);
      d.removeEventListener("auxclick", openExternal);
      d.removeEventListener("scroll", onRootScroll, true);
      resync?.disconnect();
    });
  });

  // polish.css overrides module styles, so it stays the last stylesheet: stylesheets that
  // lazily loaded modules add later are moved in front of it (they are still loading).
  const head = doc.head;
  let polish = head?.querySelector('link[href$="shell/workbench/polish.css"]');
  if (head && !polish) { polish = doc.createElement("link"); polish.rel = "stylesheet"; polish.href = "shell/workbench/polish.css"; head.append(polish); }
  if (head && typeof MutationObserver !== "undefined") new MutationObserver(records => {
    for (const r of records) for (const n of r.addedNodes) {
      if (n !== polish && (n.tagName === "STYLE" || (n.tagName === "LINK" && n.rel === "stylesheet")) && polish.compareDocumentPosition(n) & 4) head.insertBefore(n, polish);
    }
  }).observe(head, { childList: true });

  function openTool(spec) {
    const L = globalThis.WaffleLazy, focusMoved = globalThis.WaffleNavHost.watchFocus();
    if (!L?.need) return Promise.reject(Error("WaffleLazy unavailable."));
    return Promise.all([L.need("WaffleDock"), L.need("WaffleToolSurface")]).then(([, T]) => T.open({focusMoved, ...spec}));
  }

  return { decorateInspector, dialog, confirm, openURL, adoptDialog, openDialog, openTool, focusEditor, opener, browserShortcut };
  } catch (error) { globalThis.console?.warn?.("Waffle shell enhancements unavailable", error); return {}; }
})();
