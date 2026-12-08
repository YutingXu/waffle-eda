"use strict";
// Regression tests for #263 (Messages panel): a failed check's status clears when the
// board revision, document or project changes, or when Online DRC recovers cleanly.
const assert = require("node:assert/strict");

// Minimal DOM stub for WaffleMessages panel rendering in Node.
function makeElement(tag) {
  const attrs = new Map(), classes = new Set(), children = [], listeners = new Map();
  let text = "";
  const el = {
    tagName: tag.toUpperCase(),
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    value: "",
    tabIndex: 0,
    clientWidth: 320,
    clientHeight: 240,
    scrollWidth: 320,
    scrollTop: 0,
    offsetWidth: 0,
    offsetHeight: 0,
    offsetParent: {},
    isConnected: true,
    children,
    get firstChild() { return children[0] || null; },
    get lastChild() { return children[children.length - 1] || null; },
    get textContent() { return children.length ? children.map(c => c.textContent).join("") : text; },
    set textContent(v) { text = String(v ?? ""); children.length = 0; },
    classList: {
      add(...xs) { for (const x of xs) if (x) classes.add(x); },
      remove(...xs) { for (const x of xs) classes.delete(x); },
      contains(x) { return classes.has(x); },
      toggle(x, on) { const next = on === undefined ? !classes.has(x) : !!on; if (next) classes.add(x); else classes.delete(x); return next; }
    },
    set className(v) { classes.clear(); for (const x of String(v || "").split(/\s+/)) if (x) classes.add(x); },
    get className() { return [...classes].join(" "); },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    append(...nodes) { for (const n of nodes) if (n != null) children.push(typeof n === "string" ? {textContent: n} : n); },
    replaceChildren(...nodes) { children.length = 0; text = ""; this.append(...nodes); },
    addEventListener(type, fn) { (listeners.get(type) || listeners.set(type, []).get(type)).push(fn); },
    querySelector(sel) {
      for (const c of children) {
        if (!c.tagName) continue;
        if (sel.startsWith(".") && c.classList.contains(sel.slice(1))) return c;
        const hit = c.querySelector?.(sel);
        if (hit) return hit;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      for (const c of children) {
        if (!c.tagName) continue;
        if (sel.startsWith(".") && c.classList.contains(sel.slice(1))) out.push(c);
        if (c.querySelectorAll) out.push(...c.querySelectorAll(sel));
      }
      return out;
    },
    contains() { return false; },
    focus() {},
    blur() {},
    getBoundingClientRect() { return {left: 0, top: 0, bottom: 20, right: 320, width: 320, height: 20}; },
    cloneNode() { return makeElement(tag); }
  };
  return el;
}

const body = makeElement("body");
globalThis.document = {
  body,
  documentElement: {clientWidth: 1280, clientHeight: 720},
  activeElement: null,
  createElement: tag => makeElement(tag),
  createElementNS: (_ns, tag) => makeElement(tag),
  createDocumentFragment: () => makeElement("fragment"),
  dispatchEvent() {}
};
globalThis.requestAnimationFrame = fn => { fn(); return 0; };
globalThis.cancelAnimationFrame = () => {};
globalThis.WaffleNavCommon = {
  el(tag, text, cls) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  },
  icon: () => makeElement("svg")
};

// Mock check store + DRC view status + host events.
const checkListeners = new Set();
let drcStatus = null;
globalThis.WaffleChecks = {
  on(fn) { checkListeners.add(fn); return () => checkListeners.delete(fn); },
  problemReport() { return {revision: 1, stamp: 1, active: [], waived: [], stale: []}; },
  title: k => k
};
globalThis.WaffleDRCView = {status: () => drcStatus};

const hostListeners = new Map();
let project = {id: "p1", name: "Demo", documents: [{id: "b1", kind: "pcb", name: "Board 1", items: []}, {id: "b2", kind: "pcb", name: "Board 2", items: []}]};
let doc = project.documents[0];
let rev = 1;
const host = {
  project: () => project,
  doc: () => doc,
  authoredRevision: () => rev,
  revision: () => rev,
  on(ev, fn) {
    (hostListeners.get(ev) || hostListeners.set(ev, new Set()).get(ev)).add(fn);
    return () => hostListeners.get(ev)?.delete(fn);
  }
};
const emitHost = ev => { for (const fn of hostListeners.get(ev) || []) fn(); };
const emitChecks = () => { for (const fn of checkListeners) fn(); };
globalThis.WaffleNavHost = host;

require("../../app/shell/problems-diagnostics/messages.js");

const emptyText = () => body.querySelector(".ui-empty")?.textContent || "";
const footText = () => body.querySelector(".msg-foot")?.textContent || "";

// 1. Failed Manual DRC shows the failure message while the revision is unchanged.
drcStatus = "DRC unavailable";
WaffleMessages.show({project}, {
  title: "Design Rule Check · Board 1",
  group: "DRC",
  detail: true,
  messages: [],
  status: "Could not run Design Rule Check. The board worker could not start."
});
assert.equal(emptyText(), "Could not run Design Rule Check. The board worker could not start.");
assert.match(footText(), /Could not run Design Rule Check\. The board worker could not start\./);

// Another failed check-store publish while still unavailable keeps the failure message.
emitChecks();
assert.equal(emptyText(), "Could not run Design Rule Check. The board worker could not start.");

// 2. Editing the board after workers recover clears the failed status to "Run DRC to check this revision."
rev = 2;
drcStatus = "Checking…";
emitHost("change");
assert.equal(emptyText(), "Checking…", "shows Checking… while Online DRC checks the new revision");
drcStatus = null;
emitChecks();
assert.equal(emptyText(), "Run DRC to check this revision.", "replaces failed status once the board edited and check recovered");
assert.match(footText(), /Run DRC to check this revision\./);

// 3. Recovery via Online DRC on the same revision (without an edit) also clears the failed status.
drcStatus = "DRC unavailable";
WaffleMessages.show({project}, {
  title: "Design Rule Check · Board 1",
  group: "DRC",
  detail: true,
  messages: [],
  status: "Could not run Design Rule Check. The board worker could not start."
});
assert.equal(emptyText(), "Could not run Design Rule Check. The board worker could not start.");
drcStatus = null;
emitChecks();
assert.equal(emptyText(), "Run DRC to check this revision.", "Online DRC recovery clears the failed status even without an edit");

// 4. Switching documents also clears a failed status for the prior board.
drcStatus = "DRC unavailable";
WaffleMessages.show({project}, {
  title: "Design Rule Check · Board 1",
  group: "DRC",
  detail: true,
  messages: [],
  status: "Could not run Design Rule Check. The board worker could not start."
});
doc = project.documents[1];
drcStatus = null;
emitHost("document");
assert.equal(emptyText(), "Run DRC to check this revision.");

// 5. A load-failure status when DRC was not unavailable stays until an edit or doc change.
drcStatus = null;
WaffleMessages.show({project}, {
  title: "Design Rule Check",
  group: "DRC",
  detail: true,
  messages: [],
  status: "Could not run Design Rule Check. Injected DRC load failure"
});
emitChecks();
assert.equal(emptyText(), "Could not run Design Rule Check. Injected DRC load failure", "load failure stays before any edit");
rev = 3;
emitHost("change");
assert.equal(emptyText(), "Run DRC to check this revision.", "load failure clears after a subsequent edit");

// 6. Without WaffleNavHost (headless/no-board message), status is preserved.
globalThis.WaffleNavHost = null;
WaffleMessages.show({project}, {
  title: "Design Rule Check",
  group: "DRC",
  detail: true,
  messages: [],
  status: "Open a board in the editor to run Design Rule Check."
});
assert.equal(emptyText(), "Open a board in the editor to run Design Rule Check.");

console.log("PASS messages-status: failed DRC status clears on edit, document switch, and Online DRC recovery");
