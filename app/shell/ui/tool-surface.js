"use strict";
// WaffleToolSurface: unified host for dockable, tearable CAD tools (WaffleShell.openTool).
// Builds one <section class="ui-tool-surface"> root per tool and delegates placement,
// drag-to-dock, float stacking, persistence (workbench.toolSlots), and OS window titles
// to WaffleDock without duplicating chrome controls in feature modules.
globalThis.WaffleToolSurface = (() => {
  const G = globalThis;
  const openTools = new Map();
  // The icon controls' accessible names: two open tools show the same three.
  const t = G.WaffleI18n?.define?.({"shell.tool_close": "Close {title}", "shell.tool_float": "Float {title}", "shell.tool_popout": "Pop out {title} to window"}) ||
    ((k, a) => ({"shell.tool_close": "Close ", "shell.tool_float": "Float ", "shell.tool_popout": "Pop out "})[k] + a.title);
  // The surface's host controls. These are catalogue strings (scripts/i18n-extract.py reads this
  // table), so the DOM translator renders them in the user's language like the rest of the shell.
  const LABEL = {float: "Float panel", popout: "Pop out to window", redock: "Dock back"};

  function docOf(node) {
    return node?.ownerDocument || G.document;
  }
  function winOf(node) {
    return docOf(node)?.defaultView || G.window;
  }
  function setButtonLabel(btn, label) {
    btn.setAttribute("aria-label", label);
    btn.setAttribute("data-tooltip-label", label);
    btn.removeAttribute("title");
  }
  // Float and Pop out keep their short tooltips.
  function nameControls({floatBtn, popBtn, closeBtn}, title) {
    floatBtn.setAttribute("aria-label", t("shell.tool_float", {title}));
    popBtn.setAttribute("aria-label", t("shell.tool_popout", {title}));
    setButtonLabel(closeBtn, t("shell.tool_close", {title}));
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
  function chrome(K, doc, {id, title, className, onFloat, onRedock, onPopOut, onClose}) {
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

    const floatBtn = K.iconButton("float", LABEL.float, {size: "sm", run: onFloat});
    const redockBtn = K.button(LABEL.redock, {variant: "quiet", size: "sm", run: onRedock});
    redockBtn.hidden = true;
    const popBtn = K.iconButton("popout", LABEL.popout, {size: "sm", run: onPopOut});
    const closeBtn = K.closeButton(onClose || null);
    closeBtn.classList.add("ui-tool-close-btn");
    nameControls({floatBtn, popBtn, closeBtn}, title);

    controls.append(floatBtn, redockBtn, popBtn, closeBtn);
    head.append(titleEl, badgeSlot, actionsSlot, controls);

    const contentEl = doc.createElement("div");
    contentEl.className = "ui-tool-content";
    const footEl = doc.createElement("footer");
    footEl.className = "ui-tool-foot";
    footEl.hidden = true;

    root.append(head, contentEl, footEl);
    return {root, head, titleEl, badgeSlot, actionsSlot, controls, floatBtn, redockBtn, popBtn, closeBtn, contentEl, footEl, placed: "head"};
  }
  // Which host controls show in a float, a dock or a window. A floating window's tab strip has
  // the dock's own Dock button, so Float shows only in a side or bottom bar.
  function hostControls({floatBtn, redockBtn, popBtn}, host, tearable) {
    const isWin = host === "window";
    floatBtn.hidden = isWin || host === "float";
    redockBtn.hidden = !isWin;
    popBtn.hidden = isWin || !tearable;
  }
  // Where the surface's chrome sits. A tool always has its dock tab, so its group's tab strip is
  // its title bar. The strip takes Float and Pop out (slots.end) and, where it is wide (a floating
  // window, the bottom bar), the status badge (slots.lead) and the header actions too, which
  // leaves no header row at all. A side bar has no room beside its tabs, so there the badge and
  // the header actions keep a slim row under them. With no slots (a torn-off window, or before the
  // dock has drawn) all of it is in the header. Only what is out of place moves: re-parenting a
  // focused control drops focus.
  function placeChrome(c, slots) {
    const fill = (parent, nodes) => nodes.forEach((n, i) => { if (parent.children[i] !== n) parent.insertBefore(n, parent.children[i] || null); });
    const end = slots?.end || null, lead = end && slots.lead || null;
    fill(c.head, lead ? [c.titleEl, c.controls] : [c.titleEl, c.badgeSlot, c.actionsSlot, c.controls]);
    fill(c.controls, end ? [c.redockBtn, c.closeBtn] : [c.floatBtn, c.redockBtn, c.popBtn, c.closeBtn]);
    if (lead) fill(lead, [c.badgeSlot]);
    if (end) fill(end, lead ? [c.actionsSlot, c.floatBtn, c.popBtn] : [c.floatBtn, c.popBtn]);
    c.placed = lead ? "strip" : end ? "split" : "head";
    syncHead(c);
  }
  // The header row shows only while something of the tool's is in it.
  function syncHead(c) {
    c.head.hidden = c.placed === "strip" || (c.placed === "split" && c.badgeSlot.hidden && c.actionsSlot.hidden);
  }
  // An inert surface in a given host state, for the UI gallery and its documentation images.
  // It carries no data-tool-surface: it is a picture of a tool, not an open one. `slots` are a
  // specimen tab strip's {lead, end}, filled as the dock's strip is.
  function specimen({id = "specimen", title = "Tool", host = "float", tabbed = false, badge, actions, content, footer, className, slots, labelWidth} = {}) {
    const K = G.WaffleUIKit, doc = G.document;
    const c = chrome(K, doc, {id, title, className});
    if (labelWidth) c.root.dataset.labelWidth = String(labelWidth);
    c.titleEl.textContent = title;
    c.root.setAttribute("aria-label", title);
    c.root.dataset.dockHost = host;
    c.root.dataset.dockTabbed = String(!!tabbed);
    hostControls(c, host, true);
    if (badge) { c.badgeSlot.append(badge); c.badgeSlot.hidden = false; }
    if (actions) { c.actionsSlot.append(actions); c.actionsSlot.hidden = false; }
    placeChrome(c, host === "window" ? null : slots);
    if (content) c.contentEl.append(content);
    if (footer) { c.footEl.append(footer); c.footEl.hidden = false; }
    return c.root;
  }

  function open(firstSpec) {
    let spec = firstSpec;
    // isCurrent: whether the project and draft the tool was opened for are still the ones in front
    // (WaffleProjectSession.command(host).isCurrent, or {live: true} for a tool that goes with the person to another tab).
    if (!spec || typeof spec.id !== "string" || !spec.id || typeof spec.build !== "function" || typeof spec.isCurrent !== "function") {
      throw Error("WaffleShell.openTool requires { id, build, isCurrent }.");
    }
    if (!spec.isCurrent()) return null;
    // On every open the tool's first control has the keyboard, or what spec.focus gives it to: unless the person has
    // moved it since the tool was asked for (focusMoved, from WaffleShell.openTool).
    const takesFocus = !firstSpec.focusMoved?.(), focusOwn = () => { if (takesFocus) firstSpec.focus?.(firstSpec.args); };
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
      const reused = existing.spec.isCurrent() && existing.spec.onReuse?.(existing.ctx, spec.args);
      if (reused === false) existing.rebuild(spec);
      existing.handle.reveal(takesFocus);
      focusOwn();
      return existing.handle;
    }

    const D = G.WaffleDock, K = G.WaffleUIKit, doc = G.document;
    let baseTitle = spec.title || spec.id;
    let closed = false;
    let lastWindowTitle = "";
    let footerHidden = null;
    let building = false, closeAfterBuild = false;
    const offs = [];
    const unwatch = () => { for (const off of offs.splice(0)) off?.(); };
    const savedSlot = spec.rememberPosition !== false ? D?.toolSlot?.(spec.id) : null;
    const initialHost = savedSlot?.where === "window" ? (spec.defaultHost || "float") : (savedSlot?.where || spec.defaultHost || "float");
    let lastHostState = {host: initialHost, tabbed: false, width: savedSlot?.w || spec.defaultSize?.w || 480};

    const preferredArea = spec.preferredDockArea || "right";
    const parts = chrome(K, doc, {
      id: spec.id, title: baseTitle, className: spec.className,
      onFloat: () => handle.float(),
      onRedock: () => handle.dock(preferredArea),
      onPopOut: () => handle.detach(),
      onClose: () => handle.close(),
    });
    const {root, titleEl, badgeSlot, actionsSlot, popBtn, closeBtn, contentEl, footEl} = parts;
    root.dataset.toolSurface = spec.id;
    // The caption column of the tool's property rows, as the dialog builder's labelWidth: 96, 120 or 160 px.
    if (spec.labelWidth) {
      if (![96, 120, 160].includes(spec.labelWidth)) throw Error(`labelWidth ${spec.labelWidth} is not 96, 120 or 160`);
      root.dataset.labelWidth = String(spec.labelWidth);
    }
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
          G.WaffleHost?.toolWindow?.({operation: "update", panelId: spec.id, title: nextWindowTitle})?.catch?.(e => G.WaffleNavHost.info(e.message));
        }
      }
    }

    function syncControls(state) {
      lastHostState = state || lastHostState;
      hostControls(parts, lastHostState.host, spec.tearable !== false && canTearOff());
      // A torn-off window has no tab strip: what the strip held comes back to the header.
      if (lastHostState.host === "window") placeChrome(parts, null);
    }

    const ctx = Object.freeze({
      doc: () => docOf(root),
      win: () => winOf(root),
      close: () => { if (building) closeAfterBuild = true; else handle.close(); },
      setTitle(next) {
        baseTitle = String(next || spec.id);
        nameControls(parts, baseTitle);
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
        syncHead(parts);
      },
      setHeaderActions(nodes) {
        const list = Array.isArray(nodes) ? nodes.filter(Boolean) : nodes ? [nodes] : [];
        actionsSlot.replaceChildren(...list);
        actionsSlot.hidden = list.length === 0;
        syncHead(parts);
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
      reveal(focus = true) {
        if (closed) return;
        if (lastHostState.host === "window") {
          G.WaffleToolWindow?.focus?.(spec.id);
        } else {
          D.focusTool?.(spec.id, focus);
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
        unwatch();
        sizeObserver?.disconnect();
        sizeObserver = null;
        // Focus inside a tool that goes away would land on <body>, where no shortcut reaches the editor.
        const hadFocus = docOf(root) === G.document && !!G.document?.activeElement && root.contains?.(G.document.activeElement) === true;
        if (lastHostState.host === "window") {
          try { G.WaffleToolWindow?.close?.(spec.id); } catch {}
        }
        placeChrome(parts, null); // out of the tab strip, with the surface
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
        G.WaffleUI.nameTables(contentEl, titleEl);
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
      unwatch();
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
    offs.push(H?.on?.("document", syncTitle));
    // A tool closes with the project and draft it was built for. Undo, redo and branch switches keep them and
    // only retitle.
    if (H?.on) {
      const S = G.WaffleProjectSession, inFront = S.command(H, {live: true}).isCurrent;
      offs.push(H.on("replace", syncTitle), S.whenLeft(H, () => handle.close(), () => inFront() && spec.isCurrent()));
    }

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
      takesFocus,
      requestClose: () => handle.close(),
      placeChrome: slots => { if (!closed && lastHostState.host !== "window") placeChrome(parts, slots); },
      onHostChange(state) {
        syncControls(state);
        watchSize();
        spec.onHostChange?.(state);
      },
    });
    syncControls(lastHostState);
    watchSize();
    focusOwn();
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
