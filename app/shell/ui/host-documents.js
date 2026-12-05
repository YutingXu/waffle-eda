"use strict";
// WaffleHostDocuments: registry of live Document realms (main editor + torn-off OS tool windows).
// Shared UI services (select-popup, tooltip, overlay-scroll, owner-layer, shell, context-menu)
// attach/detach listeners and portals per document through this bus.
globalThis.WaffleHostDocuments = (() => {
  const docs = new Set();
  const listeners = new Set();
  if (globalThis.document) docs.add(globalThis.document);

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
    onDocument,
    has,
    list: () => [...docs],
    isElement,
    docOf,
    winOf,
  });
})();
