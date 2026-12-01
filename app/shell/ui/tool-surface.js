"use strict";
// WaffleToolSurface: unified host for dockable, tearable CAD tools (WaffleShell.openTool).
// Builds one <section class="ui-tool-surface"> root per tool and delegates placement,
// drag-to-dock, float stacking, persistence (workbench.toolSlots), and OS window titles
// to WaffleDock without duplicating chrome controls in feature modules.
globalThis.WaffleToolSurface = (() => {
  const G = globalThis;
  const openTools = new Map();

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

  function open(spec) {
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

    const existing = openTools.get(spec.id);
    if (existing) {
      if (typeof spec.onReuse === "function") spec.onReuse(existing.ctx, spec.args);
      else existing.spec.onReuse?.(existing.ctx, spec.args);
      existing.handle.reveal();
      return existing.handle;
    }

    const D = G.WaffleDock, K = G.WaffleUIKit, doc = G.document;
    let baseTitle = spec.title || spec.id;
    let closed = false;
    let lastWindowTitle = "";
    let footerHidden = null;
    const savedSlot = spec.rememberPosition !== false ? D?.toolSlot?.(spec.id) : null;
    const initialHost = savedSlot?.where === "window" ? (spec.defaultHost || "float") : (savedSlot?.where || spec.defaultHost || "float");
    let lastHostState = {host: initialHost, tabbed: false, width: savedSlot?.w || spec.defaultSize?.w || 480};

    const root = doc.createElement("section");
    root.className = ("ui-tool-surface " + (spec.className || "")).trim();
    root.dataset.toolSurface = spec.id;

    const head = doc.createElement("header");
    head.className = "ui-tool-head";
    const titleEl = doc.createElement("h2");
    titleEl.className = "ui-tool-title";
    titleEl.id = "ui-tool-title-" + slug(spec.id);
    root.setAttribute("aria-labelledby", titleEl.id);

    const badgeSlot = doc.createElement("div");
    badgeSlot.className = "ui-tool-badge";
    badgeSlot.hidden = true;

    const actionsSlot = doc.createElement("div");
    actionsSlot.className = "ui-tool-head-actions";
    actionsSlot.hidden = true;

    const controls = doc.createElement("div");
    controls.className = "ui-tool-controls";

    const preferredArea = spec.preferredDockArea || "right";
    const dockIcon = preferredArea === "left" || preferredArea === "bottom" ? preferredArea : "right";
    const dockBtn = K.iconButton(dockIcon, "Dock to side", {size: "sm", run: () => {
      if (lastHostState.host === "float") handle.dock(preferredArea);
      else handle.float();
    }});
    const redockBtn = K.button("Dock back", {variant: "quiet", size: "sm", run: () => handle.dock(preferredArea)});
    redockBtn.hidden = true;

    const popBtn = K.iconButton("popout", "Pop out to window", {size: "sm", run: () => handle.detach()});
    popBtn.hidden = spec.tearable === false || !canTearOff();

    const closeBtn = K.closeButton(() => handle.close(), "Close " + baseTitle);
    closeBtn.classList.add("ui-tool-close-btn");

    controls.append(dockBtn, redockBtn, popBtn, closeBtn);
    head.append(titleEl, badgeSlot, actionsSlot, controls);

    const contentEl = doc.createElement("div");
    contentEl.className = "ui-tool-content";
    const footEl = doc.createElement("footer");
    footEl.className = "ui-tool-foot";
    footEl.hidden = true;

    root.append(head, contentEl, footEl);

    function syncTitle() {
      if (titleEl.textContent !== baseTitle) titleEl.textContent = baseTitle;
      if (root.getAttribute("aria-label") !== baseTitle) root.setAttribute("aria-label", baseTitle);
      D.setToolTitle?.(spec.id, baseTitle);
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
      const isWin = lastHostState.host === "window";
      const isFloat = lastHostState.host === "float";
      dockBtn.hidden = isWin;
      redockBtn.hidden = !isWin;
      popBtn.hidden = isWin || spec.tearable === false || !canTearOff();
      if (!isWin) {
        setButtonIcon(dockBtn, isFloat ? dockIcon : "float");
        setButtonLabel(dockBtn, isFloat ? "Dock to side" : "Float panel");
      }
    }

    const ctx = Object.freeze({
      doc: () => docOf(root),
      win: () => winOf(root),
      close: () => handle.close(),
      setTitle(next) {
        baseTitle = String(next || spec.id);
        setButtonLabel(closeBtn, "Close " + baseTitle);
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
        offChange?.();
        offReplace?.();
        offDirty?.();
        if (lastHostState.host === "window") {
          try { G.WaffleToolWindow?.close?.(spec.id); } catch {}
        }
        D.unregisterTool?.(spec.id);
        if (root.isConnected) root.remove();
        try { spec.onClose?.(); } catch (err) { G.console?.error?.(err); }
      },
      hostState: () => ctx.hostState(),
    });

    openTools.set(spec.id, {spec, ctx, handle, getTitle: () => baseTitle});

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
    } catch (err) {
      openTools.delete(spec.id);
      throw err;
    }

    syncTitle();
    const offDoc = H?.on?.("document", syncTitle);
    const offChange = H?.on?.("change", syncTitle);
    const offReplace = H?.on?.("replace", syncTitle);
    const offDirty = H?.on?.("dirty", syncTitle);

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
        spec.onHostChange?.(state);
      },
    });
    syncControls(lastHostState);
    return handle;
  }

  return Object.freeze({
    open,
    get: id => openTools.get(id)?.handle || null,
    list: () => [...openTools.keys()],
    formatTitle: formatWindowTitle,
  });
})();
