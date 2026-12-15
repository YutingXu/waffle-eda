"use strict";

globalThis.WaffleUI = (() => {
  const G = globalThis, doc = G.document;
  const docOf = n => G.WaffleHostDocuments?.docOf ? G.WaffleHostDocuments.docOf(n) : (n?.ownerDocument || (n?.nodeType === 9 ? n : doc) || null);
  const winOf = n => G.WaffleHostDocuments?.winOf ? G.WaffleHostDocuments.winOf(n) : (docOf(n)?.defaultView || G.window || G);
  const onDoc = fn => {
    if (G.WaffleHostDocuments?.onDocument) return G.WaffleHostDocuments.onDocument(fn);
    if (doc) fn({type: "attach", doc, win: G.window || G});
    return () => {};
  };
  const FIELD = "input:not([type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=hidden],[type=file],[type=range],[type=color]),select";
  const FOCUSABLE = "button, a[href], input:not([type=hidden]), select, textarea, details > summary, [contenteditable=true], [tabindex]";
  const visible = n => !!(n?.getClientRects?.().length && (winOf(n)?.getComputedStyle || getComputedStyle)(n).visibility === "visible");
  const focusableFromMarkup = n => !n.matches(":disabled")
    && !n.closest("[hidden],[inert],[aria-hidden=true],details:not([open]) > :not(summary)");
  const available = n => visible(n) && focusableFromMarkup(n);
  const dialogOptions = new WeakMap();
  let id = 0;

  function button(node, variant, size) {
    node.classList.add("ui-button");
    if (variant) node.dataset.variant = variant;
    if (size) node.dataset.size = size;
    if (node.tagName === "BUTTON" && !node.hasAttribute("type") && !node.form) node.type = "button";
    return node;
  }
  // Native action button. PDN's local button is the donor; button() still owns class and variant.
  function nativeButton(text, act, cls, title, options = {}) {
    const targetDoc = options.doc || doc;
    const node = targetDoc.createElement("button");
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    node.type = "button";
    const mapped = cls === "is-primary" || cls === "fp-go" ? "primary" : cls === "vs-danger" ? "danger" : undefined;
    button(node, options.variant ?? mapped, options.size);
    if (node.matches(".ui-tab, .ui-segment")) node.classList.remove("ui-button");
    if (title) node.title = title;
    if (options.ariaLabel) node.setAttribute("aria-label", options.ariaLabel);
    if (options.pressed != null) node.setAttribute("aria-pressed", String(!!options.pressed));
    if (options.disabled) node.disabled = true;
    if (act) node.onclick = act;
    if (options.run) node.addEventListener("click", options.run);
    return node;
  }
  const footerOf = d => [...d.querySelectorAll(".ui-dialog-actions,.work-actions")].filter(n => n.closest("dialog") === d).at(-1);
  const buttonsOf = footer => [...(footer?.children || [])].filter(n => n.tagName === "BUTTON");
  const preferred = b => b.dataset.variant ? b.dataset.variant === "primary" : b.matches(".is-primary,.lib-primary");
  const defaultButton = buttons => buttons.find(b => b.matches("[data-ui-default]:not([data-ui-default=false])"))
    || buttons.find(b => preferred(b) && b.dataset.uiDefault !== "false");

  function orderActions(footer, buttons = buttonsOf(footer)) {
    const primary = buttons.filter(b => preferred(b) || b.matches("[data-variant=danger][data-ui-default]:not([data-ui-default=false])"));
    if (!primary.length || primary.length === buttons.length) return;
    const secondary = buttons.filter(b => !primary.includes(b));
    const platform = G.navigator?.userAgentData?.platform || G.navigator?.platform || "";
    const ordered = /Win/i.test(platform) ? [...primary, ...secondary] : [...secondary, ...primary];
    if (ordered.every((b, i) => b === buttons[i])) return;
    const d = docOf(footer) || doc;
    const focused = buttons.find(b => b === d.activeElement);
    // Keep other footer content in its original slots.
    if (footer.children.length === buttons.length) footer.append(...ordered);
    else {
      const slots = buttons.map(b => { const slot = d.createComment(""); b.replaceWith(slot); return slot; });
      slots.forEach((slot, i) => slot.replaceWith(ordered[i]));
    }
    focused?.focus({preventScroll:true});
  }
  // An action row takes the dialog's button variants and platform order. A surface hosted outside a dialog
  // (a Library editor tab) adopts its row the same way, so its actions match the modal dialog's.
  function adoptActions(actions, {order = "platform"} = {}) {
    actions.classList.add("ui-dialog-actions");
    const buttons = buttonsOf(actions);
    for (const b of buttons) button(b, b.dataset.variant || (preferred(b) ? "primary" : "secondary"));
    if (order === "platform") orderActions(actions, buttons);
    return actions;
  }
  function adoptDialog(d, {title = d.querySelector("h2"), body, actions = footerOf(d), sheet, modeless, initialFocus,
    order = "platform", defaultAction = true} = {}) {
    d.classList.add("ui-dialog");
    if (sheet) d.classList.add("ui-sheet");
    if (modeless) d.dataset.uiModeless = "";
    if (title) {
      title.classList.add("ui-dialog-title");
      if (!d.hasAttribute("aria-label") && !d.hasAttribute("aria-labelledby")) {
        title.id ||= "ui-dialog-" + ++id;
        d.setAttribute("aria-labelledby", title.id);
      }
    }
    for (const section of [].concat(body || [])) section?.classList?.add("ui-dialog-body");
    if (actions) adoptActions(actions, {order});
    if (!dialogOptions.has(d)) d.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
      const input = event.target, options = dialogOptions.get(d);
      if (!options.defaultAction || !input.matches?.(FIELD) || input.closest("dialog") !== d || input.closest("[role=combobox]") || input.matches?.('[data-query-filter]')) return;
      if (input.form?.querySelector("button[type=submit],input[type=submit],button:not([type])")) return;
      const primary = defaultButton(buttonsOf(options.actions));
      if (!available(primary)) return;
      event.preventDefault();
      primary.click();
    });
    dialogOptions.set(d, {actions, initialFocus, defaultAction});
    return d;
  }

  // The open modals of each document, in the order they opened. Only the topmost paints a backdrop: each one
  // under it is marked data-ui-covered, whose backdrop is transparent (controls.css), so stacked modals darken
  // the window once. openDialog keeps the stack, and setupDialogs' toggle listener keeps it for a modal opened
  // with a bare showModal(). A modal keeps its place: its toggle event, a task later, does not move it up. An
  // open modal stays modal until it closes, and its close is heard on the dialog itself, which may have left the
  // document by then: beforetoggle as it starts to close, so the modal under it dims the window in the same
  // frame, and close where that event does not fire.
  const modalStacks = new WeakMap();
  function restack(d, {opened = false, closing = false} = {}) {
    const owner = docOf(d) || doc, stack = (modalStacks.get(owner) || []).filter(n => n.open && n.isConnected && !(closing && n === d));
    if (opened && d.open && d.isConnected && !stack.includes(d)) {
      stack.push(d);
      const closed = event => {
        if (event.type === "beforetoggle" && event.newState !== "closed") return;
        d.removeEventListener("beforetoggle", closed); d.removeEventListener("close", closed);
        restack(d, {closing:true});
      };
      d.addEventListener("beforetoggle", closed); d.addEventListener("close", closed);
    }
    if (!stack.includes(d)) d.removeAttribute("data-ui-covered");
    stack.forEach((n, i) => n.toggleAttribute("data-ui-covered", i < stack.length - 1));
    modalStacks.set(owner, stack);
  }
  // beforeRemove still sees the connected dialog. onClose runs after it leaves the document.
  function openDialog(d, {onClose, beforeRemove, ...options} = {}) {
    adoptDialog(d, options);
    d.addEventListener("close", () => {
      beforeRemove?.();
      d.remove();
      onClose?.();
    }, {once:true});
    (docOf(d) || doc).body.append(d);
    d.showModal();
    restack(d, {opened:true});
    return d;
  }

  // A run gets the dialog and an AbortSignal. A run that returns a promise holds the dialog busy until it settles:
  // the actions that have a run are held (inert) and the action row is aria-busy, while the actions without one
  // (Cancel, Close) and Escape stay live. Any close aborts the signal and resolves as that close would. A run that
  // settles after its dialog closed is not lost: a failure, or the status it left when it kept the dialog open
  // (resolved false), goes to the app's status line (WaffleNavHost.info); a run that stops on the abort reports
  // nothing. `value` is what `done` resolves for an action (its label by default).
  // scope:"project" closes the dialog (resolving null) when the project it was opened for is replaced or closed.
  function dialog({title, body = [], actions = [{label:"Close", primary:true}], status, initialFocus, className = "", label,
    onClose, sheet = false, scope = "app", order = "platform", doc: targetDoc = doc} = {}) {
    const d = targetDoc.createElement("dialog");
    d.className = ("work-dialog shell-dialog " + className).trim();
    if (label) d.setAttribute("aria-label", label);
    const heading = targetDoc.createElement("h2");
    heading.textContent = title || "";
    const footer = targetDoc.createElement("div");
    footer.className = "work-actions";
    if (status) {
      status.classList.add("ui-dialog-status");
      if (!status.hasAttribute("role")) status.setAttribute("role", "status");
      footer.append(status);
    }
    let result = null, running = null;
    const statusText = () => (status?.querySelector(".ui-status-text") || status)?.textContent.trim() || "";
    // The shell's status line, where results outside a dialog are shown. False when there is no shell to show it.
    const notice = text => {
      const info = G.WaffleNavHost?.info;
      if (info && text) info(text);
      return !!info;
    };
    for (const action of actions) {
      const b = button(targetDoc.createElement("button"), action.variant || (action.primary ? "primary" : "secondary"), action.size);
      b.textContent = action.label;
      if (action.title) b.title = action.title;
      if (action.primary) b.classList.add("is-primary");
      if (action.default != null) b.dataset.uiDefault = String(action.default);
      if (action.disabled) b.disabled = true;
      if (action.focus) initialFocus ??= b;
      const value = action.value === undefined ? action.label : action.value;
      b.addEventListener("click", async () => {
        if (!d.open) return;
        if (!action.run) { result = value; d.close(); return; }
        // The one guard against a second run: a held action is inert, but a script can still click it.
        if (running) return;
        const run = running = new AbortController();
        let outcome;
        try {
          outcome = action.run(d, run.signal);
          if (typeof outcome?.then === "function") {
            const held = actions.filter(a => a.run && !a.button.inert).map(a => a.button);
            for (const n of held) n.inert = true;
            footer.setAttribute("aria-busy", "true");
            const before = statusText();
            try { outcome = await outcome; } catch (error) {
              if (d.open) throw error;
              if (error?.name !== "AbortError" && !notice(error?.message || String(error))) throw error;
              return;
            } finally {
              for (const n of held) n.inert = false;
              footer.removeAttribute("aria-busy");
              if (d.open && !d.contains(targetDoc.activeElement)) b.focus({preventScroll:true});
            }
            if (outcome === false && !d.open && statusText() !== before) notice(statusText());
          }
        } finally { if (running === run) running = null; }
        if (outcome === false || !d.open) return;
        result = value;
        d.close();
      });
      footer.append(b);
      action.button = b;
    }
    const offProject = scope === "project" && G.WaffleNavHost?.on?.("replace", detail => { if (!detail?.sameProject && d.open) d.close(); });
    const sections = body.filter(Boolean);
    d.append(heading, ...sections, footer);
    let settle;
    d.done = new Promise(resolve => {
      let settled = false;
      settle = () => {
        if (settled) return;
        settled = true;
        running?.abort();
        if (offProject) offProject();
        resolve(result);
        onClose?.(result);
      };
      // Resolve the action when native modal state closes. Paint may remain
      // briefly on screen and its close event still owns removing the node.
      d.addEventListener("beforetoggle", event => {
        if (event.newState === "closed") queueMicrotask(() => { if (!d.open) settle(); });
      });
    });
    if (typeof initialFocus === "function") initialFocus = initialFocus(d);
    // The native open focuses a body start point and scrolls it into view, so a tall dialog does not scroll to
    // its first control first. An action is focused after opening: the action row is sticky and already in view.
    if (initialFocus && !footer.contains(initialFocus)) initialFocus.autofocus = true;
    openDialog(d, {title:heading, body:sections, actions:footer, sheet, order, onClose:settle});
    const active = targetDoc.activeElement;
    if (!available(initialFocus) && footer.contains(active)) {
      initialFocus = [...d.querySelectorAll(FIELD + ",textarea")].find(available)
        || actions.find(a => a.button.dataset.variant !== "danger" && !preferred(a.button) && available(a.button))?.button
        || buttonsOf(footer).find(b => b.dataset.variant !== "danger" && available(b));
      if (!initialFocus) { heading.tabIndex = -1; initialFocus = heading; }
    }
    initialFocus?.focus({preventScroll:true});
    return d;
  }

  let setupDialogsOff = null;
  function setupDialogs(focusEditor) {
    setupDialogsOff?.();
    const cleanups = new WeakMap();
    setupDialogsOff = onDoc(({type, doc: d}) => {
      if (!d?.addEventListener) return;
      if (type === "detach") {
        cleanups.get(d)?.();
        cleanups.delete(d);
        return;
      }
      if (cleanups.has(d)) return;
      // Track the topmost modal through focus; DOM order can differ from the native stack.
      const modals = new WeakMap();
      const onFocusIn = event => {
        const dlg = event.target.closest?.("dialog:modal");
        if (!dlg || modals.has(dlg)) return;
        const from = event.relatedTarget;
        const state = {from, parent:from?.closest?.("dialog[open]"), escaped:false};
        modals.set(dlg, state);
        dlg.addEventListener("close", () => {
          modals.delete(dlg);
          (winOf(d).requestAnimationFrame || requestAnimationFrame)(() => {
            if (dlg.open) return;
            const current = d.activeElement;
            const modal = current?.closest?.("dialog:modal");
            if (modal || d.querySelector("dialog:modal")) {
              if ((!modal || modal === state.parent) && state.parent?.matches(":modal") && available(state.from)) state.from.focus({preventScroll:true});
              return;
            }
            const lost = current === d.body || !available(current);
            const returnToOpener = dlg.dataset.returnFocus === "opener" || (state.parent?.open && available(state.from));
            if (d !== doc) {
              if (lost && state.from && state.from !== d.body && available(state.from)) state.from.focus({preventScroll:true});
              return;
            }
            if (state.escaped && !returnToOpener && (lost || current === state.from)) focusEditor();
            else if (lost && state.from !== d.body && available(state.from)) state.from.focus({preventScroll:true});
            else if (lost) focusEditor();
          });
        }, {once:true});
        const preferredFocus = dialogOptions.get(dlg)?.initialFocus;
        const target = (typeof preferredFocus === "function" ? preferredFocus() : preferredFocus)
          || dlg.querySelector("[data-ui-initial-focus]");
        if (available(target)) target.focus({preventScroll:true});
      };
      const onModalKey = event => {
        if (event.defaultPrevented || event.isComposing) return;
        const dlg = event.target.closest?.("dialog:modal");
        if (!dlg) return;
        if (event.key === "Escape") {
          const state = modals.get(dlg);
          if (state && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
            state.escaped = true;
            // An inline menu or search input may consume Escape and leave the dialog open.
            setTimeout(() => { if (dlg.open) state.escaped = false; }, 0);
          }
          return;
        }
        if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
        const at = d.activeElement;
        const items = [...dlg.querySelectorAll(FOCUSABLE)].filter(n => n.tabIndex >= 0 && available(n));
        const tabbable = items.filter(node => {
          if (node.type !== "radio" || !node.name) return true;
          const group = items.filter(other => other.type === "radio" && other.name === node.name && other.form === node.form);
          const entry = group.find(n => n.checked) || (group.includes(at) ? at : event.shiftKey ? group.at(-1) : group[0]);
          return entry === node;
        });
        tabbable.sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity));
        const first = tabbable[0], last = tabbable.at(-1);
        const dest = at === dlg ? (event.shiftKey ? last : first) : event.shiftKey && at === first ? last : !event.shiftKey && at === last ? first : null;
        if (dest || !tabbable.length) {
          event.preventDefault();
          (dest || dlg).focus();
        }
      };
      const onTablistKey = event => {
        if (!/^(Arrow|Home$|End$)/.test(event.key) || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const group = event.target.closest?.(".ui-tabs[role=tablist],.ui-segmented[role=radiogroup]");
        if (!group) return;
        const role = group.getAttribute("role"), radio = role === "radiogroup";
        const selector = radio ? "button[role=radio]" : "[role=tab]";
        const items = () => [...group.querySelectorAll(selector)].filter(n =>
          n.closest("[role=" + role + "]") === group && available(n) && n.getAttribute("aria-disabled") !== "true");
        const choices = items(), at = choices.indexOf(event.target.closest(selector));
        if (at < 0) return;
        const vertical = group.getAttribute("aria-orientation") === "vertical";
        let step = (vertical || radio) && ({ArrowDown:1, ArrowUp:-1}[event.key] || 0);
        if (!vertical && !step) {
          step = {ArrowRight:1, ArrowLeft:-1}[event.key] || 0;
          if (step && (winOf(group).getComputedStyle || getComputedStyle)(group).direction === "rtl") step *= -1;
        }
        const next = step ? (at + step + choices.length) % choices.length
          : event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 : -1;
        if (next < 0) return;
        event.preventDefault();
        choices[next].click();
        const state = radio ? "aria-checked" : "aria-selected";
        const live = items(), target = live.find(n => n.getAttribute(state) === "true") || live[next];
        for (const n of live) n.tabIndex = n === target ? 0 : -1;
        target?.focus();
      };
      const onToggle = ({target, newState}) => {
        if (target.tagName === "DIALOG" && newState === "open" && target.matches(":modal")) restack(target, {opened:true});
      };
      d.addEventListener("focusin", onFocusIn);
      d.addEventListener("keydown", onModalKey, true);
      d.addEventListener("keydown", onTablistKey);
      d.addEventListener("toggle", onToggle, true);
      cleanups.set(d, () => {
        d.removeEventListener("focusin", onFocusIn);
        d.removeEventListener("keydown", onModalKey, true);
        d.removeEventListener("keydown", onTablistKey);
        d.removeEventListener("toggle", onToggle, true);
      });
    });
  }

  // Single-line selects open Waffle's option list (shell/ui/select-popup.js, loaded on first use) instead of
  // the platform pop-up, which is placed from native pop-up button metrics and lands off the field.
  // Touch keeps the system picker; [data-native-select] on a select or an ancestor opts out.
  {
    const mac = /Mac|iP/.test(G.navigator?.userAgentData?.platform || G.navigator?.platform || "");
    const ours = s => s?.tagName === "SELECT" && !s.multiple && !(s.size > 1) && !s.disabled && !s.closest("[data-native-select]");
    const show = s => {
      const P = G.WaffleSelectPopup;
      if (P) P.open(s); else G.WaffleLazy?.need("WaffleSelectPopup").then(p => p.open(s), () => {});
    };
    const cleanups = new WeakMap();
    onDoc(({type, doc: d}) => {
      if (!d?.addEventListener) return;
      if (type === "detach") { cleanups.get(d)?.(); cleanups.delete(d); return; }
      if (cleanups.has(d)) return;
      let touch = false;
      // Set the tooltip for an ellipsized status before the shared tooltip handles first hover.
      const onOver = event => {
        const status = event.target.closest?.(".ui-dialog-actions .ui-dialog-status");
        if (!status || status.contains(event.relatedTarget)) return;
        // A WaffleUIKit.statusLine clips its text child, not itself.
        const text = status.querySelector(".ui-status-text") || status;
        if (text.scrollWidth > text.clientWidth) status.dataset.tooltip = text.textContent;
        else delete status.dataset.tooltip;
      };
      // A menu has one active item. While focus is in a menu (a key opened it, or arrows moved in it), a mouse
      // or pen moving over another enabled item moves focus there, so the pointer and the keys share that one
      // item and hover never lights a second row (components.css draws hover only on the focused item, or in
      // a menu that does not hold focus). Submenus count as part of the menu that holds them.
      const onMenuMove = event => {
        if (event.pointerType === "touch" || event.buttons) return;
        const item = event.target.closest?.('[role^="menuitem"]');
        if (!item || item === d.activeElement || item.matches(':disabled,[aria-disabled="true"]')) return;
        let menu = item.closest('[role="menu"]');
        for (let outer = menu?.parentElement?.closest('[role="menu"]'); outer; outer = outer.parentElement?.closest('[role="menu"]')) menu = outer;
        if (menu?.contains(d.activeElement)) item.focus({preventScroll: true});
      };
      const onPointerDown = e => { touch = e.pointerType === "touch"; };
      const onMouseDown = e => {
        const s = e.target;
        if (e.button || touch || !ours(s)) return;
        e.preventDefault(); s.focus({preventScroll: true}); show(s);
      };
      const onKeyDown = e => {
        const s = e.target;
        if (!ours(s) || e.metaKey || e.ctrlKey || G.WaffleSelectPopup?.isOpen()) return;
        const arrow = e.key === "ArrowDown" || e.key === "ArrowUp";
        if (e.key === " " || e.key === "F4" || arrow && (e.altKey || mac)) { e.preventDefault(); show(s); }
      };
      d.addEventListener("pointerover", onOver, true);
      d.addEventListener("pointermove", onMenuMove, true);
      d.addEventListener("pointerdown", onPointerDown, true);
      d.addEventListener("mousedown", onMouseDown, true);
      d.addEventListener("keydown", onKeyDown, true);
      cleanups.set(d, () => {
        d.removeEventListener("pointerover", onOver, true);
        d.removeEventListener("pointermove", onMenuMove, true);
        d.removeEventListener("pointerdown", onPointerDown, true);
        d.removeEventListener("mousedown", onMouseDown, true);
        d.removeEventListener("keydown", onKeyDown, true);
      });
    });
  }

  // Static .ui-search shell. WaffleUIKit.adoptSearch remains the enhancement
  // (clear button, match count, Escape). Pass type to set type="search" while cold.
  function searchField(input, {cls, type, accessory, size} = {}) {
    const targetDoc = docOf(input) || doc;
    const box = targetDoc.createElement("div");
    box.className = "ui-search" + (cls ? " " + cls : "");
    if (size) box.dataset.size = size;
    input.classList.add("ui-field");
    if (type) input.type = "search";
    const searchIcon = targetDoc === doc ? WaffleNavCommon.icon("search") : targetDoc.importNode(WaffleNavCommon.icon("search"), true);
    box.append(searchIcon, input);
    if (accessory) box.append(accessory);
    return G.WaffleUIKit?.adoptSearch(input) || box;
  }

  function confirm(message, {title = "Confirm", confirmLabel = "Continue", cancelLabel = "Cancel", danger = false, doc: targetDoc = doc} = {}) {
    if (!targetDoc?.body || typeof HTMLDialogElement === "undefined") return Promise.resolve(true);
    const p = targetDoc.createElement("p"); p.textContent = String(message);
    return dialog({title, doc: targetDoc, body: [p], actions: [
      {label: cancelLabel, value: false},
      {label: confirmLabel, variant: danger ? "danger" : "primary", primary: !danger, value: true},
    ]}).done.then(ok => ok === true);
  }

  return {adoptDialog, adoptActions, orderActions, button, nativeButton, dialog, confirm, openDialog, setupDialogs, searchField, FIELD, visible, available, focusableFromMarkup};
})();
