"use strict";
// WaffleToolSurface: unified host for dockable, tearable CAD tools (WaffleShell.openTool).
// Builds one <section class="ui-tool-surface"> root per tool and delegates placement,
// drag-to-dock, float stacking, persistence (workbench.toolSlots), and OS window titles
// to WaffleDock without duplicating chrome controls in feature modules.
globalThis.WaffleToolSurface = (() => {
  const G = globalThis;
  const openTools = new Map();
  const t = G.WaffleI18n?.define?.({"shell.tool_close": "Close {title}"}) || ((k, a) => "Close " + a.title);
  // Header chrome. These are catalogue strings (scripts/i18n-extract.py reads this table), so
  // the DOM translator renders them in the user's language like the rest of the shell.
  const LABEL = {dock: "Dock to side", float: "Float panel", popout: "Pop out to window", redock: "Dock back"};

  function docOf(node) {
    return node?.ownerDocument || G.document;
  }
  function winOf(node) {
    return docOf(node)?.defaultView || G.window;
  }
  function setButtonIcon(btn, name) {
    const use = btn.querySelector("svg > use");
    if (use) use.setAttribute("href", "#" + (name.startsWith("i-") ? name : "i-" + name));
  }
  function setButtonLabel(btn, label) {
    btn.setAttribute("aria-label", label);
    btn.setAttribute("data-tooltip-label", label);
    btn.removeAttribute("title");
  }
  function canTearOff() {
    return G.WaffleHost?.capabilities?.toolWindows === true || typeof G.window?.open === "function";
  }
  function slug(s) {
    return String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "tool";
  }
  function formatWindowTitle(baseTitle) {
    const H = G.WaffleNavHost;
    const project = H?.project?.();
    const projectName = project?.name?.trim() || "Untitled";
    const resolved = openTools.get(baseTitle)?.getTitle?.() || baseTitle;
    let out = resolved + " — " + projectName;
    const doc = H?.doc?.();
    const client = G.WaffleProjectWindowClient;
    const sameKindCount = doc?.kind && Array.isArray(project?.documents)
      ? project.documents.filter(d => d?.kind === doc.kind).length
      : 0;
    if (doc?.name && (client?.isMirror?.() || sameKindCount > 1)) out += " · " + doc.name;
    return out;
  }

  // The surface's own DOM: header (title, badge slot, header actions, host controls), content and
  // footer. open() wires it to the dock; specimen() returns it inert for the gallery, so the
  // documented picture is this code and cannot drift from it.
  function chrome(K, doc, {id, title, className, preferredArea = "right", onDock, onRedock, onPopOut, onClose}) {
    const root = doc.createElement("section");
    root.className = ("ui-tool-surface " + (className || "")).trim();

    const head = doc.createElement("header");
    head.className = "ui-tool-head";
    const titleEl = doc.createElement("h2");
    titleEl.className = "ui-tool-title";
    titleEl.id = "ui-tool-title-" + slug(id);
    root.setAttribute("aria-labelledby", titleEl.id);

    const badgeSlot = doc.createElement("div");
    badgeSlot.className = "ui-tool-badge";
    badgeSlot.hidden = true;

    const actionsSlot = doc.createElement("div");
    actionsSlot.className = "ui-tool-head-actions";
    actionsSlot.hidden = true;

    const controls = doc.createElement("div");
    controls.className = "ui-tool-controls";

    const dockIcon = preferredArea === "left" || preferredArea === "bottom" ? preferredArea : "right";
    const dockBtn = K.iconButton(dockIcon, LABEL.dock, {size: "sm", run: onDock});
    const redockBtn = K.button(LABEL.redock, {variant: "quiet", size: "sm", run: onRedock});
    redockBtn.hidden = true;
    const popBtn = K.iconButton("popout", LABEL.popout, {size: "sm", run: onPopOut});
    const closeBtn = K.closeButton(onClose || null, t("shell.tool_close", {title}));
    closeBtn.classList.add("ui-tool-close-btn");

    controls.append(dockBtn, redockBtn, popBtn, closeBtn);
    head.append(titleEl, badgeSlot, actionsSlot, controls);

    const contentEl = doc.createElement("div");
    contentEl.className = "ui-tool-content";
    const footEl = doc.createElement("footer");
    footEl.className = "ui-tool-foot";
    footEl.hidden = true;

    root.append(head, contentEl, footEl);
    return {root, head, titleEl, badgeSlot, actionsSlot, dockBtn, redockBtn, popBtn, closeBtn, contentEl, footEl, dockIcon};
  }
  // Which host controls show, and what the dock button does, for a float, a dock or a window.
  function hostControls({dockBtn, redockBtn, popBtn, dockIcon}, host, tearable) {
    const isWin = host === "window", isFloat = host === "float";
    dockBtn.hidden = isWin;
    redockBtn.hidden = !isWin;
    popBtn.hidden = isWin || !tearable;
    if (!isWin) {
      setButtonIcon(dockBtn, isFloat ? dockIcon : "float");
      setButtonLabel(dockBtn, isFloat ? LABEL.dock : LABEL.float);
    }
  }
  // An inert surface in a given host state, for the UI gallery and its documentation images.
  // It carries no data-tool-surface: it is a picture of a tool, not an open one.
  function specimen({id = "specimen", title = "Tool", host = "float", tabbed = false, badge, content, footer, className} = {}) {
    const K = G.WaffleUIKit, doc = G.document;
    const c = chrome(K, doc, {id, title, className});
    c.titleEl.textContent = title;
    c.root.setAttribute("aria-label", title);
    c.root.dataset.dockHost = host;
    c.root.dataset.dockTabbed = String(!!tabbed);
    hostControls(c, host, true);
    if (badge) { c.badgeSlot.append(badge); c.badgeSlot.hidden = false; }
    if (content) c.contentEl.append(content);
    if (footer) { c.footEl.append(footer); c.footEl.hidden = false; }
    return c.root;
  }

  function open(firstSpec) {
    let spec = firstSpec;
    if (!spec || typeof spec.id !== "string" || !spec.id || typeof spec.build !== "function") {
      throw Error("WaffleShell.openTool requires { id, build }.");
    }
    const H = G.WaffleNavHost;
    // Multi-document tools (ECO, Panelize) forward from detached Mirror windows to the Writer.
    if (spec.requiresWriter && G.WaffleProjectWindowClient?.isMirror?.()) {
      const action = spec.action || spec.id;
      const client = G.WaffleProjectWindowClient;
      if (typeof client.forward === "function") {
        Promise.resolve(client.forward("tool-action", {action, args: spec.args ?? null})).catch(err => {
          H?.info?.(err?.message || ("Open " + (spec.title || spec.id) + " from the main project window."));
        });
      } else {
        H?.info?.("Open " + (spec.title || spec.id) + " from the main project window.");
      }
      return null;
    }

    // A second open reaches the live instance: its own onReuse hook gets the new call's args
    // (the new spec's hook closes over state that build() never set). A hook that returns false
    // cannot adapt (another board, another context), so the surface rebuilds in place from the
    // new spec and stays where it is hosted.
    const existing = openTools.get(spec.id);
    if (existing) {
      const reused = typeof existing.spec.onReuse === "function" ? existing.spec.onReuse(existing.ctx, spec.args) : undefined;
      if (reused === false) existing.rebuild(spec);
      existing.handle.reveal();
      return existing.handle;
    }

    const D = G.WaffleDock, K = G.WaffleUIKit, doc = G.document;
    let baseTitle = spec.title || spec.id;
    let closed = false;
    let lastWindowTitle = "";
    let footerHidden = null;
    let offDoc = null, offReplace = null, building = false, closeAfterBuild = false;
    const savedSlot = spec.rememberPosition !== false ? D?.toolSlot?.(spec.id) : null;
    const initialHost = savedSlot?.where === "window" ? (spec.defaultHost || "float") : (savedSlot?.where || spec.defaultHost || "float");
    let lastHostState = {host: initialHost, tabbed: false, width: savedSlot?.w || spec.defaultSize?.w || 480};

    const preferredArea = spec.preferredDockArea || "right";
    const {root, titleEl, badgeSlot, actionsSlot, dockBtn, redockBtn, popBtn, closeBtn, contentEl, footEl, dockIcon} = chrome(K, doc, {
      id: spec.id, title: baseTitle, className: spec.className, preferredArea,
      onDock: () => { if (lastHostState.host === "float") handle.dock(preferredArea); else handle.float(); },
      onRedock: () => handle.dock(preferredArea),
      onPopOut: () => handle.detach(),
      onClose: () => handle.close(),
    });
    root.dataset.toolSurface = spec.id;
    popBtn.hidden = spec.tearable === false || !canTearOff();

    // Size changes (a dock sash, a float or OS window resize) reach the tool as onResize, so a
    // canvas it draws can repaint at its new size. The observer comes from the window the root
    // lives in, and is renewed when a tear-off or dock-back moves the root to another document.
    let sizeObserver = null, sizeWin = null, sizeSeen = "";
    function watchSize() {
      const w = winOf(root);
      if (sizeObserver && w === sizeWin) return;
      sizeObserver?.disconnect();
      sizeObserver = null; sizeWin = w;
      if (closed || typeof w?.ResizeObserver !== "function") return;
      sizeObserver = new w.ResizeObserver(() => {
        if (closed) return;
        if (winOf(root) !== sizeWin) { watchSize(); return; }
        const r = root.getBoundingClientRect(), width = Math.round(r.width), height = Math.round(r.height);
        const seen = width + "x" + height;
        if (seen === sizeSeen || !width || !height) return;
        const first = !sizeSeen;
        sizeSeen = seen;
        if (!first) spec.onResize?.({width, height});
      });
      sizeObserver.observe(root);
    }

    let dockTitle = null;
    function syncTitle() {
      if (titleEl.textContent !== baseTitle) titleEl.textContent = baseTitle;
      if (root.getAttribute("aria-label") !== baseTitle) root.setAttribute("aria-label", baseTitle);
      if (dockTitle !== baseTitle) { dockTitle = baseTitle; D.setToolTitle?.(spec.id, baseTitle); }
      const nextWindowTitle = formatWindowTitle(baseTitle);
      if (lastWindowTitle !== nextWindowTitle) {
        lastWindowTitle = nextWindowTitle;
        if (lastHostState.host === "window") {
          docOf(root).title = nextWindowTitle;
          G.WaffleHost?.toolWindow?.({operation: "update", panelId: spec.id, title: nextWindowTitle})?.catch?.(() => {});
        }
      }
    }

    function syncControls(state) {
      lastHostState = state || lastHostState;
      hostControls({dockBtn, redockBtn, popBtn, dockIcon}, lastHostState.host, spec.tearable !== false && canTearOff());
    }

    const ctx = Object.freeze({
      doc: () => docOf(root),
      win: () => winOf(root),
      close: () => { if (building) closeAfterBuild = true; else handle.close(); },
      setTitle(next) {
        baseTitle = String(next || spec.id);
        setButtonLabel(closeBtn, t("shell.tool_close", {title: baseTitle}));
        syncTitle();
      },
      setBadge(node) {
        badgeSlot.replaceChildren();
        if (node) {
          badgeSlot.append(typeof node === "string" ? docOf(root).createTextNode(node) : node);
          badgeSlot.hidden = false;
        } else {
          badgeSlot.hidden = true;
        }
      },
      setHeaderActions(nodes) {
        const list = Array.isArray(nodes) ? nodes.filter(Boolean) : nodes ? [nodes] : [];
        actionsSlot.replaceChildren(...list);
        actionsSlot.hidden = list.length === 0;
      },
      setFooterHidden(hidden) {
        footerHidden = !!hidden;
        footEl.hidden = footerHidden;
      },
      hostState: () => ({...lastHostState, width: Math.round(root.getBoundingClientRect().width) || lastHostState.width}),
    });

    const handle = Object.freeze({
      id: spec.id,
      root,
      isOpen: () => !closed && openTools.get(spec.id)?.handle === handle,
      reveal() {
        if (closed) return;
        if (lastHostState.host === "window") {
          G.WaffleToolWindow?.focus?.(spec.id);
        } else {
          D.focusTool?.(spec.id);
        }
      },
      dock(area) {
        if (closed) return;
        const dest = area || preferredArea;
        if (lastHostState.host === "window" && G.WaffleToolWindow?.redock) {
          G.WaffleToolWindow.redock(spec.id, {area: dest, mode: "tab"});
        } else {
          D.dockTool?.(spec.id, dest);
        }
      },
      float(rect) {
        if (closed) return;
        if (lastHostState.host === "window" && G.WaffleToolWindow?.redock) {
          G.WaffleToolWindow.redock(spec.id, {area: "float", rect});
        } else {
          D.floatTool?.(spec.id, rect);
        }
      },
      async detach(bounds) {
        if (closed || spec.tearable === false) return false;
        const opts = {title: formatWindowTitle(baseTitle), minSize: spec.minSize, defaultSize: spec.defaultSize, preferredArea};
        if (G.WaffleLazy?.has?.("WaffleToolWindow") || G.WaffleToolWindow) {
          const TW = G.WaffleToolWindow || await G.WaffleLazy.need("WaffleToolWindow");
          if (closed) return false;
          return TW.detach(spec.id, bounds, opts);
        }
        try {
          const TW = await G.WaffleLazy?.need?.("WaffleToolWindow");
          if (closed) return false;
          if (TW?.detach) return TW.detach(spec.id, bounds, opts);
        } catch {}
        H?.info?.("OS tear-off windows are not available in this build yet.");
        return false;
      },
      close() {
        if (closed) return;
        closed = true;
        openTools.delete(spec.id);
        offDoc?.();
        offReplace?.();
        sizeObserver?.disconnect();
        sizeObserver = null;
        // Focus inside a tool that goes away would land on <body>, where no shortcut reaches the editor.
        const hadFocus = docOf(root) === G.document && !!G.document?.activeElement && root.contains?.(G.document.activeElement) === true;
        if (lastHostState.host === "window") {
          try { G.WaffleToolWindow?.close?.(spec.id); } catch {}
        }
        D.unregisterTool?.(spec.id);
        if (root.isConnected) root.remove();
        try { spec.onClose?.(); } catch (err) { G.console?.error?.(err); }
        if (hadFocus) {
          try { if (G.WaffleShell?.focusEditor) G.WaffleShell.focusEditor(); else H?.canvas?.()?.focus?.(); } catch {}
        }
      },
      hostState: () => ctx.hostState(),
    });

    // Runs the spec's build into the content and footer slots. ctx.close() during build is
    // deferred until the build returns, so a tool may bail out of its own build.
    function mount() {
      building = true;
      try {
        const built = spec.build(ctx);
        if (built && built.nodeType === 1) {
          contentEl.append(built);
        } else if (built && typeof built === "object") {
          if (built.content) contentEl.append(built.content);
          if (built.footer) {
            footEl.append(built.footer);
            if (footerHidden === null) footEl.hidden = false;
          }
        }
        if (spec.footer) {
          footEl.append(spec.footer);
          if (footerHidden === null) footEl.hidden = false;
        }
        if (!footEl.hidden) G.WaffleUI?.orderActions?.(footEl);
      } finally {
        building = false;
      }
    }
    // A failed build still lets the tool release what it registered before it threw.
    function failBuild(err) {
      closed = true;
      openTools.delete(spec.id);
      offDoc?.();
      offReplace?.();
      try { spec.onClose?.(); } catch (e) { G.console?.error?.(e); }
      throw err;
    }

    const entry = {spec, ctx, handle, getTitle: () => baseTitle, rebuild};
    openTools.set(spec.id, entry);

    // Replaces the tool's content with a fresh build of `next` (same id) without moving the surface.
    function rebuild(next) {
      if (closed) return;
      try { spec.onClose?.(); } catch (err) { G.console?.error?.(err); }
      contentEl.replaceChildren();
      footEl.replaceChildren();
      footEl.hidden = true;
      footerHidden = null;
      ctx.setBadge(null);
      ctx.setHeaderActions(null);
      spec = entry.spec = next;
      closeAfterBuild = false;
      try { mount(); }
      catch (err) {
        // The old content is gone and the new one failed: take the surface down cleanly.
        spec = entry.spec = {...next, onClose: undefined};
        handle.close();
        try { next.onClose?.(); } catch (e) { G.console?.error?.(e); }
        throw err;
      }
      if (closeAfterBuild) { handle.close(); return; }
      ctx.setTitle(next.title || next.id);
      spec.onHostChange?.(lastHostState);
    }

    try { mount(); } catch (err) { failBuild(err); }
    if (closeAfterBuild) {
      closed = true;
      openTools.delete(spec.id);
      try { spec.onClose?.(); } catch (err) { G.console?.error?.(err); }
      return handle;
    }

    syncTitle();
    // The window title names the project and the document; neither changes on an ordinary edit.
    offDoc = H?.on?.("document", syncTitle);
    // Another project replaced this one: every open tool was built for the old design, so it
    // closes. Undo, redo and branch switches keep the project (sameProject) and only retitle.
    offReplace = H?.on?.("replace", detail => {
      if (detail?.sameProject || spec.keepOnProjectReplace === true) syncTitle();
      else handle.close();
    });

    D.registerTool({
      id: spec.id,
      title: baseTitle,
      element: root,
      scope: spec.scope || "any",
      defaultHost: spec.defaultHost || "float",
      preferredDockArea: preferredArea,
      defaultSize: spec.defaultSize || {w: 560, h: 460},
      minSize: spec.minSize || {w: 300, h: 260},
      rememberPosition: spec.rememberPosition !== false,
      tearable: spec.tearable !== false,
      requestClose: () => handle.close(),
      onHostChange(state) {
        syncControls(state);
        watchSize();
        spec.onHostChange?.(state);
      },
    });
    syncControls(lastHostState);
    watchSize();
    return handle;
  }

  return Object.freeze({
    open,
    specimen,
    get: id => openTools.get(id)?.handle || null,
    list: () => [...openTools.keys()],
    formatTitle: formatWindowTitle,
  });
})();
