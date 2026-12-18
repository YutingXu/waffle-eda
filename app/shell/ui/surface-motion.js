"use strict";

globalThis.WaffleSurfaceMotion = (() => {
  const G = globalThis, doc = G.document, motion = G.WaffleMotionUI;
  const dialogSelector = "dialog.ui-dialog:not(#palette)";
  const pending = new WeakMap(), dialogExits = new WeakMap(), departures = new WeakMap(), shown = new WeakSet(), leaving = new Set();
  const restore = (element, exit) => {
    leaving.delete(element);
    element.inert = exit.previouslyInert;
    if (exit.previouslyHidden === null) element.removeAttribute("aria-hidden"); else element.setAttribute("aria-hidden", exit.previouslyHidden);
  };
  // Ends the exits of the menus and popovers still closing in d, as if they had played out: what they closed leaves.
  const settle = (d, except) => { for (const other of [...leaving]) if (other !== except && other.ownerDocument === d) motion.cancel(other, {finish:true}); };

  function releaseDialog(dialog, exit) {
    if (dialogExits.get(dialog) !== exit) return;
    dialogExits.delete(dialog);
    if (!exit.marked) return;
    dialog.inert = exit.inert;
    if (exit.hidden === null) dialog.removeAttribute("aria-hidden");
    else dialog.setAttribute("aria-hidden", exit.hidden);
  }

  // The native dialog changes modal state and restores focus immediately. The
  // visual exit holds only the top-layer painting, then releases close handlers
  // that may remove the dialog. A reopened dialog keeps its interrupted effect.
  function beforeToggle(event) {
    const dialog = event.target;
    // A dialog opening above a closing menu or popover (a menu item that opens a dialog, directly or after a file
    // chooser) ends those exits now: what closed leaves the document before the dialog is up.
    if (dialog?.localName === "dialog" && event.newState === "open") settle(dialog.ownerDocument);
    if (!dialog.matches?.(dialogSelector)) return;
    const curve = dialog.classList.contains("ui-sheet") ? "drawer" : "decelerate";
    if (event.newState === "open") {
      for (const exit of pending.get(dialog) || []) exit.reopened = true;
      const exit = dialogExits.get(dialog);
      if (exit) { exit.reopened = true; releaseDialog(dialog, exit); }
      queueMicrotask(() => {
        if (dialog.open) motion.enter(dialog, {from:{opacity:0,transform:"scale(.97)"},curve,duration:"dialog-in"});
      });
      return;
    }
    const exit = {intercepted:false, reopened:false, inert:dialog.inert, hidden:dialog.getAttribute("aria-hidden")};
    const effect = motion.exit(dialog, {to:{opacity:0},curve,duration:"dialog-out",done() {
      releaseDialog(dialog, exit);
      if (exit.intercepted && !exit.reopened && !dialog.open) dialog.dispatchEvent(new (dialog.ownerDocument?.defaultView?.Event || Event)("close"));
    }});
    if (effect.running) {
      if (!pending.has(dialog)) pending.set(dialog, []);
      pending.get(dialog).push(exit);
      exit.effect = effect;
      dialogExits.set(dialog, exit);
      queueMicrotask(() => {
        // Let the platform restore the opener first. Only the exiting paint survives.
        if (dialog.open || dialogExits.get(dialog) !== exit) return;
        exit.marked = true;
        dialog.inert = true;
        dialog.setAttribute("aria-hidden", "true");
      });
    }
  }
  function close(event) {
    if (!event.isTrusted) return;
    const queue = pending.get(event.target);
    const exit = queue?.shift();
    if (!exit) return;
    if (!queue.length) pending.delete(event.target);
    if (!exit.effect.running && !exit.reopened) return;
    event.stopImmediatePropagation();
    exit.intercepted = true;
  }
  const docCleanups = new WeakMap();
  const onDoc = fn => {
    if (G.WaffleHostDocuments?.onDocument) return G.WaffleHostDocuments.onDocument(fn);
    if (doc) fn({type: "attach", doc, win: G.window || G});
    return () => {};
  };
  onDoc(({type, doc: d}) => {
    if (!d?.addEventListener) return;
    if (type === "detach") {
      docCleanups.get(d)?.();
      docCleanups.delete(d);
      return;
    }
    if (docCleanups.has(d)) return;
    if (d.documentElement) d.documentElement.dataset.uiSurfaceMotion = "";
    d.addEventListener("beforetoggle", beforeToggle, true);
    d.addEventListener("close", close, true);
    docCleanups.set(d, () => {
      d.removeEventListener("beforetoggle", beforeToggle, true);
      d.removeEventListener("close", close, true);
    });
  });

  function show(element, {instant = false} = {}) {
    const exit = departures.get(element);
    // A new menu or popover ends the exits still running beside it, so a menu opened again in the same moment is the
    // only one with its entries in the document (its own exit is reversed below instead).
    settle(element.ownerDocument, element);
    if (!exit && shown.has(element)) return;
    if (departures.delete(element)) restore(element, exit);
    shown.add(element);
    if (instant) motion.cancel(element);
    else motion.enter(element, {from:{opacity:0,transform:"scale(.97)"},curve:"decelerate",duration:"menu-in"});
  }
  function hide(element, done, {instant = false} = {}) {
    if (instant || !motion.enabled()) {
      const exit = departures.get(element);
      if (departures.delete(element)) restore(element, exit);
      motion.cancel(element);
      shown.delete(element);
      done();
      return;
    }
    if (departures.has(element)) return;
    const previouslyInert = element.inert, previouslyHidden = element.getAttribute("aria-hidden");
    const exit = {previouslyInert, previouslyHidden};
    departures.set(element, exit);
    // While it fades out, a closed surface takes no input and is out of the accessibility tree.
    element.inert = true;
    element.setAttribute("aria-hidden", "true");
    leaving.add(element);
    motion.exit(element, {to:{opacity:0},curve:"decelerate",duration:"menu-out",done() {
      leaving.delete(element);
      if (departures.get(element) !== exit) return;
      done();
      element.inert = previouslyInert;
      if (previouslyHidden === null) element.removeAttribute("aria-hidden"); else element.setAttribute("aria-hidden", previouslyHidden);
      departures.delete(element);
      shown.delete(element);
    }});
  }
  function menu(details, open, instant) {
    const list = details.querySelector(":scope > .menu-items");
    if (!list) return false;
    if (open) {
      if (!details.open || departures.has(list)) {
        if (!details.open) shown.delete(list);
        details.open = true;
        show(list, {instant});
      }
    } else if (details.open) hide(list, () => { details.open = false; }, {instant});
    return true;
  }
  function popover(element, open, options = {}) {
    if (open) {
      if (element.hidden && !departures.has(element)) shown.delete(element);
      element.hidden = false;
      show(element, options);
    } else if (options.done) hide(element, options.done, options);
    else if (!element.hidden) {
      hide(element, () => {}, options);
      element.hidden = true;
    }
  }
  return Object.freeze({menu, popover});
})();
