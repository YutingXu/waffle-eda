"use strict";
// WaffleToolWindow: portal manager for torn-off CAD tools (OS utility windows on native hosts,
// popup windows on the web). Adopts the live <section class="ui-tool-surface"> DOM node into
// a child Document registered with WaffleHostDocuments so the tool keeps shared JS state and
// receives full multi-document UI plumbing (select popups, tooltips, overlay scrollbars, menus).
globalThis.WaffleToolWindow = (() => {
  const G = globalThis;
  const instanceId = G.crypto?.randomUUID?.()?.slice(0, 8) || Math.random().toString(16).slice(2, 10);
  const windows = new Map(); // panelId -> entry
  const inFlight = new Set(); // panelIds currently awaiting detachNative
  let rootObserver = null;
  let headObserver = null;
  let unloadBound = false;

  const EDITABLE = "input,textarea,select,[contenteditable]:not([contenteditable=false])";
  const SKIP_ROOT_ATTRS = new Set(["data-focus-nav", "data-pointer", "data-motion-input", "data-waffle-native-titlebar"]);
  const SKIP_STYLE_VARS = /^--(sidebar|properties|dock-bottom-h|macos-caption-.*)$/;
  const ROOT_ATTR_FILTER = ["data-theme", "data-theme-id", "data-density", "data-ui-font", "data-motion", "data-efficient", "class", "style", "dir", "lang"];
  const BASE_STYLE = [
    "html, body { margin: 0; height: 100%; overflow: hidden; background: var(--panel); color: var(--ink); font-family: var(--font-ui, inherit); }",
    ".ui-tool-surface { height: 100%; width: 100%; }"
  ].join("\n");

  function nativeTheme() {
    const t = G.document?.documentElement?.dataset?.theme;
    return (t === "dark" || t === "hc") ? "dark" : "light";
  }

  function syncRootStyle(src, dst) {
    const srcStyle = src.style, dstStyle = dst.style;
    for (let i = dstStyle.length - 1; i >= 0; i--) {
      const prop = dstStyle[i];
      if (SKIP_STYLE_VARS.test(prop)) continue;
      if (!srcStyle.getPropertyValue(prop)) dstStyle.removeProperty(prop);
    }
    for (let i = 0; i < srcStyle.length; i++) {
      const prop = srcStyle[i];
      if (SKIP_STYLE_VARS.test(prop)) continue;
      const val = srcStyle.getPropertyValue(prop);
      const prio = srcStyle.getPropertyPriority(prop);
      if (dstStyle.getPropertyValue(prop) !== val || dstStyle.getPropertyPriority(prop) !== prio) {
        dstStyle.setProperty(prop, val, prio);
      }
    }
  }

  function syncRootAttrs(childDoc) {
    const src = G.document?.documentElement, dst = childDoc?.documentElement;
    if (!src || !dst) return;
    for (const name of [...dst.getAttributeNames()]) {
      if (SKIP_ROOT_ATTRS.has(name) || name === "style") continue;
      if (!src.hasAttribute(name)) dst.removeAttribute(name);
    }
    for (const name of src.getAttributeNames()) {
      if (SKIP_ROOT_ATTRS.has(name) || name === "style") continue;
      const val = src.getAttribute(name);
      if (dst.getAttribute(name) !== val) dst.setAttribute(name, val);
    }
    syncRootStyle(src, dst);
  }

  function hasStylesheetHref(childDoc, href) {
    if (!href || !childDoc?.head) return false;
    for (const el of childDoc.head.children) {
      if (el.tagName === "LINK" && el.relList?.contains?.("stylesheet") && el.href === href) return true;
    }
    return false;
  }

  function cloneHeadNode(srcNode, childDoc) {
    if (!srcNode || !childDoc?.head) return null;
    if (srcNode.tagName === "META" && srcNode.name === "color-scheme") {
      const meta = childDoc.createElement("meta");
      meta.name = "color-scheme";
      if (srcNode.hasAttribute("content")) meta.content = srcNode.content;
      return meta;
    }
    if (srcNode.tagName === "STYLE") {
      const style = childDoc.createElement("style");
      style.textContent = srcNode.textContent;
      if (srcNode.media) style.media = srcNode.media;
      return style;
    }
    if (srcNode.tagName === "LINK" && srcNode.relList?.contains?.("stylesheet") && srcNode.href) {
      if (hasStylesheetHref(childDoc, srcNode.href)) return null;
      const link = childDoc.createElement("link");
      link.rel = "stylesheet";
      if (srcNode.media) link.media = srcNode.media;
      link.href = srcNode.href;
      link.addEventListener("error", () => {
        try {
          const rules = srcNode.sheet?.cssRules;
          if (!rules) return;
          const fallback = childDoc.createElement("style");
          fallback.textContent = [...rules].map(r => r.cssText).join("\n");
          if (link.media) fallback.media = link.media;
          link.replaceWith(fallback);
        } catch {}
      }, {once: true});
      return link;
    }
    return null;
  }

  function insertHeadNode(childDoc, cloned, srcNode) {
    const head = childDoc?.head;
    if (!head || !cloned) return;
    const isPolish = srcNode?.tagName === "LINK" && /(?:^|\/)(?:shell\/workbench|editor)\/polish\.css(?:[?#]|$)/.test(srcNode.getAttribute?.("href") || srcNode.href || "");
    const base = head.querySelector('style[data-tool-window-base="true"]');
    if (isPolish) {
      if (base) head.insertBefore(cloned, base);
      else head.append(cloned);
      return;
    }
    const polish = head.querySelector('link[href$="shell/workbench/polish.css"], link[href*="/shell/workbench/polish.css"]');
    const anchor = polish || base;
    if (anchor) head.insertBefore(cloned, anchor);
    else head.append(cloned);
  }

  function mirrorStylesheets(childDoc, headNodes) {
    if (G.location?.href && childDoc?.head && !childDoc.head.querySelector("base")) {
      const baseHref = childDoc.createElement("base");
      baseHref.href = G.location.href;
      childDoc.head.append(baseHref);
    }
    const head = G.document?.head;
    if (head) {
      for (const el of head.children) {
        if (headNodes.has(el)) continue;
        const cloned = cloneHeadNode(el, childDoc);
        if (cloned) {
          headNodes.set(el, cloned);
          insertHeadNode(childDoc, cloned, el);
        }
      }
    }
    const base = childDoc.createElement("style");
    base.dataset.toolWindowBase = "true";
    base.textContent = BASE_STYLE;
    childDoc.head.append(base);
  }

  // Moving a node to another document drops its layout boxes: scroll offsets reset and focus is
  // lost. Record both before the move and put them back after the root is in its new place.
  function captureView(root) {
    const doc = root.ownerDocument, active = doc?.activeElement;
    const scrolls = [];
    for (const el of [root, ...root.querySelectorAll("*")]) {
      if (el.scrollTop || el.scrollLeft) scrolls.push([el, el.scrollTop, el.scrollLeft]);
    }
    return {focused: active && root.contains(active) ? active : null, scrolls};
  }
  function restoreView(root, view) {
    if (!view) return;
    for (const [el, top, left] of view.scrolls) {
      if (!root.contains(el)) continue;
      el.scrollTop = top; el.scrollLeft = left;
    }
    const target = view.focused && root.contains(view.focused) && !view.focused.hidden && view.focused.getClientRects().length ? view.focused : null;
    try {
      if (target) target.focus({preventScroll: true});
      else { if (!root.hasAttribute("tabindex")) root.tabIndex = -1; root.focus({preventScroll: true}); }
    } catch {}
  }
  // Mirrored stylesheets load after the tool is appended, and the base style reads tokens they
  // define. Until they have loaded the body stays hidden over the panel colour, so the window
  // never shows unstyled controls or a white flash in a dark theme.
  // `shown` runs once the body is visible (at once when nothing is pending): a hidden element
  // cannot take focus, so focus is restored from there.
  function holdUntilStyled(childWin, childDoc, shown) {
    const body = childDoc.body;
    const pending = body ? [...childDoc.head.querySelectorAll('link[rel~="stylesheet"]')].filter(l => !l.sheet) : [];
    if (!pending.length) { shown?.(); return; }
    let panel = "";
    try { panel = G.getComputedStyle?.(G.document.documentElement).getPropertyValue("--panel").trim() || ""; } catch {}
    // The base style paints html and body with --panel; give it the editor's value until the
    // theme sheets that define it arrive.
    const root = childDoc.documentElement, lend = !!panel && !root.style.getPropertyValue("--panel");
    body.style.visibility = "hidden";
    if (lend) root.style.setProperty("--panel", panel);
    let left = pending.length, done = false;
    const show = () => {
      if (done) return;
      done = true;
      body.style.removeProperty("visibility");
      if (lend && !G.document.documentElement.style.getPropertyValue("--panel")) root.style.removeProperty("--panel");
      shown?.();
    };
    const one = () => { if (--left <= 0) show(); };
    for (const l of pending) { l.addEventListener("load", one, {once: true}); l.addEventListener("error", one, {once: true}); }
    (childWin.setTimeout || G.setTimeout)(show, 1500);
  }

  function onParentUnload() {
    for (const entry of [...windows.values()]) {
      try {
        if (entry.childWin && !entry.childWin.closed) entry.childWin.close();
      } catch {}
      if (entry.native) {
        G.WaffleHost?.toolWindow?.({operation: "close", panelId: entry.panelId})?.catch?.(() => {}); // silent: best-effort-cleanup
      }
    }
  }

  function syncGlobalWatchers() {
    if (windows.size > 0) {
      if (!rootObserver && typeof G.MutationObserver === "function" && G.document?.documentElement) {
        rootObserver = new G.MutationObserver(records => {
          const themeChanged = records.some(r => r.attributeName === "data-theme");
          const theme = themeChanged ? nativeTheme() : null;
          for (const entry of windows.values()) {
            syncRootAttrs(entry.childDoc);
            if (themeChanged && entry.native && entry.lastTheme !== theme) {
              entry.lastTheme = theme;
              G.WaffleHost?.toolWindow?.({operation: "update", panelId: entry.panelId, theme})?.catch?.(e => G.WaffleNavHost.info(e.message));
            }
          }
        });
        rootObserver.observe(G.document.documentElement, {attributes: true, attributeFilter: ROOT_ATTR_FILTER});
      }
      if (!headObserver && typeof G.MutationObserver === "function" && G.document?.head) {
        headObserver = new G.MutationObserver(records => {
          for (const r of records) {
            if (r.type === "attributes" && r.target.tagName === "META" && r.target.name === "color-scheme") {
              for (const entry of windows.values()) {
                const mirrored = entry.headNodes.get(r.target);
                if (mirrored) mirrored.content = r.target.content;
              }
              continue;
            }
            for (const node of r.removedNodes) {
              if (node.nodeType !== 1 || node.parentNode === G.document.head) continue;
              for (const entry of windows.values()) {
                const mirrored = entry.headNodes.get(node);
                if (mirrored) {
                  mirrored.remove();
                  entry.headNodes.delete(node);
                }
              }
            }
            for (const node of r.addedNodes) {
              if (node.nodeType !== 1) continue;
              for (const entry of windows.values()) {
                const existing = entry.headNodes.get(node);
                if (existing) {
                  insertHeadNode(entry.childDoc, existing, node);
                  continue;
                }
                const cloned = cloneHeadNode(node, entry.childDoc);
                if (cloned) {
                  entry.headNodes.set(node, cloned);
                  insertHeadNode(entry.childDoc, cloned, node);
                }
              }
            }
          }
        });
        headObserver.observe(G.document.head, {childList: true, subtree: true, attributes: true, attributeFilter: ["content"]});
      }
      if (!unloadBound) {
        unloadBound = true;
        G.addEventListener?.("pagehide", onParentUnload);
        G.addEventListener?.("unload", onParentUnload);
        G.addEventListener?.("focus", sweep);
        G.document?.addEventListener?.("visibilitychange", sweep);
      }
    } else {
      rootObserver?.disconnect();
      rootObserver = null;
      headObserver?.disconnect();
      headObserver = null;
      if (unloadBound) {
        unloadBound = false;
        G.removeEventListener?.("pagehide", onParentUnload);
        G.removeEventListener?.("unload", onParentUnload);
        G.removeEventListener?.("focus", sweep);
        G.document?.removeEventListener?.("visibilitychange", sweep);
      }
    }
  }

  function forwardShortcut(e) {
    if (e.defaultPrevented || e.isComposing) return;
    const mac = /Mac|iPhone|iPad/i.test(G.navigator?.platform || "");
    const mod = mac ? (e.metaKey && !e.ctrlKey && !e.altKey) : (e.ctrlKey && !e.metaKey && !e.altKey);
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const isSave = mod && !e.shiftKey && key === "s";
    if (!isSave && e.target?.closest?.(EDITABLE)) return;
    let action = null;
    if (key === "F6" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      action = e.shiftKey ? "focus-part-prev" : "focus-part-next";
    } else if (isSave) {
      action = "save";
    } else if (mod && !e.shiftKey && key === "z") {
      action = "undo";
    } else if ((mod && e.shiftKey && key === "z") || (mod && !e.shiftKey && key === "y")) {
      action = "redo";
    }
    if (!action) return;
    e.preventDefault();
    e.stopPropagation();
    if (action === "focus-part-next" || action === "focus-part-prev") G.focus?.();
    if (G.WaffleNavHost?.act) G.WaffleNavHost.act(action);
    else if (action === "focus-part-next" || action === "focus-part-prev") {
      G.WaffleDock?.focusPart?.(action === "focus-part-prev" ? -1 : 1);
    }
  }

  function onChildEscape(e) {
    if (e.defaultPrevented || e.isComposing || e.key !== "Escape" || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const t = e.target;
    if (!t || t.closest?.("dialog[open], select, [contenteditable=true], .nav-menu, .ui-select-list, :popover-open")) return;
    if (t.matches?.("input[type=search], .ui-search input") && t.value) {
      e.preventDefault();
      e.stopPropagation();
      t.value = "";
      t.dispatchEvent(new (t.ownerDocument?.defaultView?.Event || Event)("input", {bubbles: true}));
      return;
    }
    if (t.closest?.(EDITABLE)) {
      e.preventDefault();
      e.stopPropagation();
      t.blur?.();
      return;
    }
    e.preventDefault();
    G.WaffleShell?.focusEditor?.();
  }

  function cleanupEntry(entry) {
    for (const off of entry.cleanups) {
      try { off(); } catch {}
    }
    entry.cleanups.length = 0;
    syncGlobalWatchers();
  }

  function handleChildClosed(panelId) {
    const entry = windows.get(panelId);
    if (!entry || entry.closing) return;
    entry.closing = true;
    windows.delete(panelId);
    cleanupEntry(entry);
    try { G.WaffleHostDocuments?.detach?.(entry.childDoc); } catch {}
    if (entry.root && entry.root.ownerDocument !== G.document) {
      try { G.document.adoptNode(entry.root); } catch {}
    }
    try {
      if (entry.childWin && !entry.childWin.closed) entry.childWin.close();
    } catch {}
    if (entry.native) {
      G.WaffleHost?.toolWindow?.({operation: "close", panelId})?.catch?.(() => {}); // silent: best-effort-cleanup
    }
    G.WaffleDock?.saveWindowSlot?.(panelId, entry.bounds);
    G.WaffleToolSurface?.get?.(panelId)?.close?.();
  }

  function setupChildWindow(panelId, childWin, root, title, preferredArea, native, bounds) {
    const childDoc = childWin.document;
    if (!childDoc.body) {
      childDoc.open();
      childDoc.write("<!doctype html><html><head></head><body></body></html>");
      childDoc.close();
    }
    childDoc.title = title;
    const headNodes = new WeakMap();
    syncRootAttrs(childDoc);
    mirrorStylesheets(childDoc, headNodes);

    const sprite = G.document?.querySelector?.("svg.icon-bank");
    if (sprite) {
      const imported = childDoc.importNode(sprite, true);
      imported.setAttribute("aria-hidden", "true");
      imported.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
      childDoc.body.append(imported);
    }

    const view = captureView(root);
    childDoc.adoptNode(root);
    childDoc.body.append(root);

    const cleanups = [];
    const entry = {
      panelId, childWin, childDoc, root, preferredArea, cleanups, headNodes,
      closing: false, native, lastTheme: nativeTheme(), gesture: null,
      bounds: bounds ? {x: bounds.left, y: bounds.top, w: bounds.width, h: bounds.height} : null,
      inner: {w: childWin.innerWidth || 0, h: childWin.innerHeight || 0},
    };
    windows.set(panelId, entry);

    const onUnload = () => handleChildClosed(panelId);
    // A file dropped on the window would navigate it away from the tool: nothing here takes drops.
    const noDrop = e => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "none"; };
    // The hosts report moves, not resizes. The content size follows the window's, so the saved
    // size tracks it by the same amount whatever frame the host adds around the content.
    const onResize = () => {
      const w = childWin.innerWidth || 0, h = childWin.innerHeight || 0;
      if (entry.bounds && entry.inner.w && entry.inner.h && w && h) {
        entry.bounds = {...entry.bounds, w: Math.round(entry.bounds.w + w - entry.inner.w), h: Math.round(entry.bounds.h + h - entry.inner.h)};
      }
      if (w && h) entry.inner = {w, h};
    };
    childWin.addEventListener("pagehide", onUnload);
    childWin.addEventListener("beforeunload", onUnload);
    childWin.addEventListener("keydown", forwardShortcut, true);
    childWin.addEventListener("keydown", onChildEscape);
    childWin.addEventListener("dragover", noDrop);
    childWin.addEventListener("drop", noDrop);
    childWin.addEventListener("resize", onResize);
    cleanups.push(
      () => childWin.removeEventListener("pagehide", onUnload),
      () => childWin.removeEventListener("beforeunload", onUnload),
      () => childWin.removeEventListener("keydown", forwardShortcut, true),
      () => childWin.removeEventListener("keydown", onChildEscape),
      () => childWin.removeEventListener("dragover", noDrop),
      () => childWin.removeEventListener("drop", noDrop),
      () => childWin.removeEventListener("resize", onResize)
    );

    syncGlobalWatchers();
    G.WaffleHostDocuments?.attach?.(childDoc);
    if (!G.WaffleOverlayScroll) G.WaffleLazy?.need?.("WaffleOverlayScroll")?.catch?.(e => G.WaffleNavHost.info(e.message));
    if (!G.WaffleTooltip) G.WaffleLazy?.need?.("WaffleTooltip")?.catch?.(e => G.WaffleNavHost.info(e.message));
    G.WaffleDock?.setHostState?.(panelId, "window", {tabbed: false, bounds: entry.bounds});
    G.WaffleDock?.saveWindowSlot?.(panelId, entry.bounds);
    try { childWin.focus?.(); } catch {}
    restoreView(root, view);
    holdUntilStyled(childWin, childDoc, () => { if (windows.get(panelId) === entry && !entry.closing) restoreView(root, view); });
    return true;
  }

  // The window opened but could not take the tool (its document is unreachable, a node could not
  // be adopted). Put the tool back in the editor and close the empty window: a blank OS window
  // that nothing tracks could never be closed from here.
  function openInto(panelId, childWin, root, title, preferredArea, native, bounds) {
    try {
      return setupChildWindow(panelId, childWin, root, title, preferredArea, native, bounds);
    } catch (err) {
      G.console?.error?.(err);
      const entry = windows.get(panelId);
      windows.delete(panelId);
      if (entry) cleanupEntry(entry);
      try { if (entry?.childDoc) G.WaffleHostDocuments?.detach?.(entry.childDoc); } catch {}
      try { if (root.ownerDocument !== G.document) G.document.adoptNode(root); } catch {}
      try { if (!childWin.closed) childWin.close(); } catch {}
      if (native) G.WaffleHost?.toolWindow?.({operation: "close", panelId})?.catch?.(() => {}); // silent: best-effort-cleanup
      G.WaffleDock?.floatTool?.(panelId);
      G.WaffleNavHost?.info?.("The tool could not move to its own window, so it stays in the editor.");
      return false;
    }
  }

  function computeBounds(root, bounds, opts) {
    const rect = root.getBoundingClientRect();
    const minW = Math.max(220, Math.round(opts.minSize?.w || 300));
    const minH = Math.max(140, Math.round(opts.minSize?.h || 260));
    const rawW = bounds?.w ?? bounds?.width ?? opts.defaultSize?.w ?? (Math.round(rect.width) || 560);
    const rawH = bounds?.h ?? bounds?.height ?? opts.defaultSize?.h ?? (Math.round(rect.height) || 460);
    const width = Math.max(minW, Math.round(rawW));
    const height = Math.max(minH, Math.round(rawH));
    const left = Math.round(bounds?.x ?? bounds?.left ?? ((G.screenX || 0) + Math.max(40, Math.round(((G.innerWidth || 1200) - width) / 2))));
    const top = Math.round(bounds?.y ?? bounds?.top ?? ((G.screenY || 0) + Math.max(40, Math.round(((G.innerHeight || 800) - height) / 2))));
    return {left, top, width, height, minW, minH};
  }

  async function detachNative(panelId, root, title, preferredArea, b, targetName, features, display, fromDrag) {
    if (inFlight.has(panelId)) return false;
    inFlight.add(panelId);
    // The host would not open the window. A drag still lands the tool as a float; either way the
    // user is told, as on the web path, since the Pop out button otherwise appears to do nothing.
    const refused = () => {
      if (fromDrag) G.WaffleDock?.floatTool?.(panelId);
      G.WaffleNavHost?.info?.("This tool could not open in its own window, so it stays in the editor.");
    };
    try {
      const theme = nativeTheme();
      try {
        const auth = await G.WaffleHost.toolWindow({
          operation: "authorize",
          panelId,
          title,
          targetName,
          bounds: {...(display != null ? {display} : {}), x: b.left, y: b.top, w: b.width, h: b.height},
          minSize: {w: b.minW, h: b.minH},
          theme
        });
        if (auth === false) { refused(); return false; }
      } catch { refused(); return false; }
      if (G.WaffleToolSurface?.get?.(panelId)?.root !== root || windows.has(panelId)) {
        G.WaffleHost.toolWindow({operation: "close", panelId})?.catch?.(() => {}); // silent: best-effort-cleanup
        return false;
      }
      const childWin = G.open?.("about:blank", targetName, features);
      if (!childWin || childWin.closed) {
        G.WaffleHost.toolWindow({operation: "close", panelId})?.catch?.(() => {}); // silent: best-effort-cleanup
        refused();
        return false;
      }
      return openInto(panelId, childWin, root, title, preferredArea, true, b);
    } finally {
      inFlight.delete(panelId);
    }
  }

  function detach(panelId, bounds, opts = {}) {
    if (windows.has(panelId)) {
      focus(panelId);
      return true;
    }
    if (inFlight.has(panelId)) return false;
    const handle = G.WaffleToolSurface?.get?.(panelId);
    const root = handle?.root;
    if (!root) return false;
    // Pop out reopens the window where it was last time. The host (or the browser) keeps the
    // rectangle on a visible screen, so a monitor that has gone since is no trap.
    if (!bounds) {
      const slot = G.WaffleDock?.toolSlot?.(panelId), saved = slot?.where === "window" ? slot : slot?.win;
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) && saved.w > 0 && saved.h > 0) bounds = {x: saved.x, y: saved.y, w: saved.w, h: saved.h};
    }
    const b = computeBounds(root, bounds, opts);
    const features = `width=${b.width},height=${b.height},left=${b.left},top=${b.top},popup=yes,resizable=yes`;
    const nonce = G.crypto?.randomUUID?.()?.slice(0, 8) || Math.random().toString(36).slice(2, 10);
    const targetName = "waffle-tool:" + instanceId + ":" + panelId + ":" + nonce;
    const title = opts.title || G.WaffleToolSurface?.formatTitle?.(panelId) || panelId;
    const preferredArea = opts.preferredArea || "right";
    const fromDrag = opts?.fromDrag === true;

    if (G.WaffleHost?.capabilities?.toolWindows === true && typeof G.WaffleHost?.toolWindow === "function") {
      return detachNative(panelId, root, title, preferredArea, b, targetName, features, bounds?.display, fromDrag);
    }

    // Web path: window.open MUST run synchronously within the user gesture.
    const childWin = G.open?.("about:blank", targetName, features);
    if (!childWin || childWin.closed) {
      G.WaffleNavHost?.info?.("Allow pop-up windows to detach tools to a separate window.");
      if (fromDrag) G.WaffleDock?.floatTool?.(panelId);
      return false;
    }
    return openInto(panelId, childWin, root, title, preferredArea, false, b);
  }

  function redock(panelId, target = {}) {
    const entry = windows.get(panelId);
    if (!entry || entry.closing) return false;
    entry.closing = true;
    windows.delete(panelId);
    cleanupEntry(entry);
    G.WaffleDock?.saveWindowSlot?.(panelId, entry.bounds);
    let view = null;
    try { view = captureView(entry.root); } catch {}
    try { G.WaffleHostDocuments?.detach?.(entry.childDoc); } catch {}
    if (entry.root && entry.root.ownerDocument !== G.document) {
      G.document.adoptNode(entry.root);
    }
    try {
      if (entry.childWin && !entry.childWin.closed) entry.childWin.close();
    } catch {}
    if (entry.native) {
      G.WaffleHost?.toolWindow?.({operation: "close", panelId})?.catch?.(() => {}); // silent: best-effort-cleanup
    }
    const area = target.area || entry.preferredArea || "right";
    if (area === "float") {
      G.WaffleDock?.floatTool?.(panelId, target.rect);
    } else if (target.mode && (target.group != null || target.mode === "end") && G.WaffleDock?.moveTo) {
      G.WaffleDock.moveTo(panelId, target);
      G.WaffleDock?.focusTool?.(panelId);
    } else {
      G.WaffleDock?.dockTool?.(panelId, area);
    }
    try { G.focus?.(); } catch {}
    restoreView(entry.root, view);
    return true;
  }

  // A window that went away without a closed event. A host closes its tool windows itself when it
  // hides the Writer window, and does not report that; the tool then still thinks it is in a
  // window nothing shows. Bring it back into the editor, where it can be seen, moved and closed.
  function gone(entry) {
    try { return !entry.childWin || entry.childWin.closed === true; } catch { return true; }
  }
  function recover(panelId) {
    const entry = windows.get(panelId);
    if (!entry || entry.closing) return false;
    return redock(panelId, {});
  }
  function sweep() {
    for (const entry of [...windows.values()]) if (!entry.closing && gone(entry)) recover(entry.panelId);
  }

  function focus(panelId) {
    const entry = windows.get(panelId);
    if (!entry || entry.closing) return false;
    if (gone(entry)) { recover(panelId); return true; }
    try { entry.childWin?.focus?.(); } catch {}
    if (entry.native) {
      // The host answers false when it has no such window any more.
      Promise.resolve(G.WaffleHost?.toolWindow?.({operation: "focus", panelId})).then(
        ok => { if (ok === false && windows.get(panelId) === entry) recover(panelId); },
        () => {});
    }
    return true;
  }

  function close(panelId) {
    const entry = windows.get(panelId);
    if (!entry || entry.closing) return false;
    entry.closing = true;
    windows.delete(panelId);
    cleanupEntry(entry);
    try { G.WaffleHostDocuments?.detach?.(entry.childDoc); } catch {}
    if (entry.root) {
      try {
        if (entry.root.ownerDocument !== G.document) G.document.adoptNode(entry.root);
        if (entry.root.isConnected) entry.root.remove();
      } catch {}
    }
    try {
      if (entry.childWin && !entry.childWin.closed) entry.childWin.close();
    } catch {}
    if (entry.native) {
      G.WaffleHost?.toolWindow?.({operation: "close", panelId})?.catch?.(() => {}); // silent: best-effort-cleanup
    }
    return true;
  }

  function onNativeEvent(ev) {
    if (!ev || typeof ev !== "object" || !ev.panelId) return;
    const kind = ev.kind || ev.type;
    // A window dragged by its title bar keeps its size. One resized from its left or top edge also
    // changes position, and the hosts report that as a move too: a gesture whose size changes is
    // a resize, and must neither preview nor perform a dock.
    const sized = (entry, b) => {
      if (!b || !Number.isFinite(+b.w) || !Number.isFinite(+b.h)) return;
      const g = entry.gesture ||= {w: +b.w, h: +b.h, resized: false};
      if (Math.abs(+b.w - g.w) > 1 || Math.abs(+b.h - g.h) > 1) g.resized = true;
    };
    if (kind === "moved") {
      const entry = windows.get(ev.panelId);
      const b = ev.bounds;
      if (entry && (b || ev.x != null || ev.w != null)) {
        // Kept in memory while the window moves; written to preferences once, when the move ends.
        entry.bounds = {
          x: Math.round(b?.x ?? ev.x ?? entry.bounds?.x ?? 0),
          y: Math.round(b?.y ?? ev.y ?? entry.bounds?.y ?? 0),
          w: Math.round(b?.w ?? ev.w ?? entry.bounds?.w ?? 480),
          h: Math.round(b?.h ?? ev.h ?? entry.bounds?.h ?? 420),
        };
        sized(entry, entry.bounds);
      }
      const vx = ev.clientX ?? ev.vx, vy = ev.clientY ?? ev.vy;
      if (entry?.gesture?.resized) G.WaffleDock?.clearExternalDrop?.();
      else if (vx != null && vy != null) G.WaffleDock?.previewExternalDrop?.(ev.panelId, vx, vy);
    } else if (kind === "dropped") {
      const entry = windows.get(ev.panelId);
      if (entry && ev.bounds) sized(entry, ev.bounds);
      const resized = entry?.gesture?.resized === true;
      if (entry) entry.gesture = null;
      const vx = ev.clientX ?? ev.vx, vy = ev.clientY ?? ev.vy;
      const target = (!resized && vx != null && vy != null) ? G.WaffleDock?.previewExternalDrop?.(ev.panelId, vx, vy) : null;
      G.WaffleDock?.clearExternalDrop?.();
      if (target && windows.has(ev.panelId)) redock(ev.panelId, target);
      else if (entry) G.WaffleDock?.saveWindowSlot?.(ev.panelId, entry.bounds);
    } else if (kind === "closed") {
      handleChildClosed(ev.panelId);
    }
  }

  return Object.freeze({
    detach,
    redock,
    focus,
    close,
    onNativeEvent,
    isOpen: id => windows.has(id),
    list: () => [...windows.keys()],
  });
})();
