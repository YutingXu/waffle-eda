"use strict";
// WaffleHostDocuments: registry of live Document realms (main editor + torn-off OS tool windows).
// Shared UI services (select-popup, tooltip, overlay-scroll, owner-layer, shell, context-menu)
// attach/detach listeners and portals per document through this bus.
globalThis.WaffleHostDocuments = (() => {
  const docs = new Set();
  const listeners = new Set();
  // While an input method composes, Enter, Escape, Tab and the arrows in a text field are its own: no listener of the
  // app hears them, and the default stays, so the input method works on. keyCode 229 marks the key that ends a
  // composition in WebKit, where isComposing is off again by then. Only in text fields: a dead key on a canvas also
  // carries 229, and the key map reads it. Added to a window before its other key listeners (main page: this script
  // loads ahead of them; a tool window: tool-window.js).
  function holdComposition(e) {
    if ((e.isComposing || e.keyCode === 229) && e.target.closest?.("input,textarea,[contenteditable]")) e.stopImmediatePropagation();
  }
  const gateComposition = win => win?.addEventListener?.("keydown", holdComposition, true);
  if (globalThis.document) { docs.add(globalThis.document); gateComposition(globalThis); }

  function notify(type, doc) {
    const win = doc?.defaultView || globalThis.window || null;
    for (const fn of [...listeners]) {
      try { fn({type, doc, win}); } catch (err) { globalThis.console?.error?.(err); }
    }
  }

  function attach(doc) {
    if (!doc || doc.nodeType !== 9) return () => {};
    if (!docs.has(doc)) {
      docs.add(doc);
      notify("attach", doc);
    }
    return () => detach(doc);
  }

  function detach(doc) {
    if (!doc || doc === globalThis.document || !docs.has(doc)) return false;
    docs.delete(doc);
    notify("detach", doc);
    return true;
  }

  function onDocument(fn) {
    if (typeof fn !== "function") return () => {};
    listeners.add(fn);
    for (const doc of docs) {
      try { fn({type: "attach", doc, win: doc?.defaultView || globalThis.window || null}); }
      catch (err) { globalThis.console?.error?.(err); }
    }
    return () => listeners.delete(fn);
  }

  const has = doc => docs.has(doc);
  const isElement = node => !!node && node.nodeType === 1;
  const docOf = node => node?.ownerDocument || (node?.nodeType === 9 ? node : globalThis.document) || null;
  const winOf = node => docOf(node)?.defaultView || globalThis.window || null;

  return Object.freeze({
    attach,
    detach,
    gateComposition,
    onDocument,
    has,
    list: () => [...docs],
    isElement,
    docOf,
    winOf,
  });
})();
