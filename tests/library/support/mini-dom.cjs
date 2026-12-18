"use strict";
// Lightweight zero-dependency DOM shim for library UI tests (Node + JavaScriptCore).
function createMiniDOM({syncRaf = false} = {}) {
  let doc;
  const toDataAttr = k => "data-" + String(k).replace(/[A-Z]/g, m => "-" + m.toLowerCase());
  const matchSimple = (el, sel) => {
    if (!el || el.nodeType !== 1) return false;
    let s = sel.trim();
    if (!s) return false;
    const lastChild = s.endsWith(":last-child");
    if (lastChild) {
      s = s.slice(0, -11);
      const p = el.parentElement;
      if (!p || p.children.at(-1) !== el) return false;
    }
    const parts = s.match(/(?:^[a-z0-9-]+|\.[a-z0-9_-]+|\[[^\]]+\])/gi);
    if (!parts || parts.join("") !== s) return false;
    for (const part of parts) {
      if (part[0] === ".") { if (!el.classList.contains(part.slice(1))) return false; }
      else if (part[0] === "[") {
        const m = /^\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i.exec(part);
        if (!m) return false;
        if (m[2] !== undefined) { if (el.getAttribute(m[1]) !== m[2]) return false; }
        else if (!el.hasAttribute(m[1])) return false;
      } else if (el.tagName !== part.toUpperCase()) return false;
    }
    return true;
  };
  const matchSelector = (el, selector) => String(selector).split(",").some(chain => {
    const tokens = chain.trim().match(/(?:[^\s[\]]+|\[[^\]]*\])+/g) || [];
    if (!tokens.length || !matchSimple(el, tokens.at(-1))) return false;
    let cur = el.parentElement;
    for (let i = tokens.length - 2; i >= 0; i--) {
      while (cur && !matchSimple(cur, tokens[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  });

  class Node {
    constructor(tag = "div") {
      const attrs = new Map();
      this._attrs = attrs;
      this.tagName = String(tag).toUpperCase();
      this.nodeType = tag === "#fragment" ? 11 : 1;
      this.ownerDocument = doc;
      this.children = [];
      this.parentElement = this.parentNode = null;
      this._listeners = new Map();
      this._text = "";
      this.value = ""; this.title = ""; this.type = "";
      this.checked = false; this.indeterminate = false; this.disabled = false; this.hidden = false; this.open = false;
      this.style = {setProperty() {}, removeProperty() {}};
      const cls = new Set();
      this._cls = cls;
      this.classList = {
        add(...cs) { for (const c of cs) if (c) for (const s of String(c).split(/\s+/)) if (s) cls.add(s); },
        remove(...cs) { for (const c of cs) cls.delete(c); },
        contains(c) { return cls.has(c); },
        toggle(c, f) { const on = f === undefined ? !cls.has(c) : !!f; if (on) cls.add(c); else cls.delete(c); return on; }
      };
      this.dataset = new Proxy({}, {
        get: (_, k) => attrs.get(toDataAttr(k)),
        set: (_, k, v) => { attrs.set(toDataAttr(k), String(v)); return true; },
        deleteProperty: (_, k) => { attrs.delete(toDataAttr(k)); return true; },
        has: (_, k) => attrs.has(toDataAttr(k))
      });
    }
    get className() { return [...this._cls].join(" "); }
    set className(v) { this._cls.clear(); this.classList.add(v); }
    get textContent() { return this._text + this.children.map(c => c.textContent || "").join(""); }
    set textContent(v) { this._text = String(v ?? ""); for (const c of this.children) c.parentElement = c.parentNode = null; this.children.length = 0; }
    get isConnected() { for (let n = this; n; n = n.parentElement) if (n === doc.body) return true; return false; }
    get options() { return this.children.filter(c => c.tagName === "OPTION"); }
    get childNodes() { return this.children; }
    get childElementCount() { return this.children.filter(c => c.nodeType === 1).length; }
    get firstChild() { return this.children[0] || null; }
    get firstElementChild() { return this.children.find(c => c.nodeType === 1) || null; }
    get lastChild() { return this.children.at(-1) || null; }
    get lastElementChild() { return this.children.at(-1) || null; }
    get nextSibling() { const p = this.parentElement, i = p ? p.children.indexOf(this) : -1; return i >= 0 ? p.children[i + 1] || null : null; }
    setAttribute(k, v) { const s = String(v); this._attrs.set(k, s); if (k === "class") this.className = s; else if (k === "id") this.id = s; }
    getAttribute(k) { return k === "class" ? this.className : this._attrs.has(k) ? this._attrs.get(k) : ((k === "value" || k === "type" || k === "href") && this[k] ? String(this[k]) : null); }
    removeAttribute(k) { this._attrs.delete(k); }
    hasAttribute(k) { return this._attrs.has(k); }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null || typeof n === "boolean") continue;
        if (typeof n === "string" || typeof n === "number") { this._text += String(n); continue; }
        if (n.nodeType === 11) { this.append(...n.children.slice()); continue; }
        n.parentElement?.removeChild(n); n.parentElement = n.parentNode = this; this.children.push(n);
      }
    }
    appendChild(n) { this.append(n); return n; }
    insertBefore(n, ref) {
      n.parentElement?.removeChild(n); n.parentElement = n.parentNode = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i < 0) this.children.push(n); else this.children.splice(i, 0, n);
      return n;
    }
    // Inserted after this node, or first in it (the dialog builder places its head, body and footer so).
    after(...nodes) {
      const p = this.parentElement;
      if (!p) return;
      let i = p.children.indexOf(this) + 1;
      for (const n of nodes) { if (n == null || typeof n !== "object") continue; n.parentElement?.removeChild(n); n.parentElement = n.parentNode = p; p.children.splice(i++, 0, n); }
    }
    prepend(...nodes) { const first = this.children[0] || null; for (const n of nodes) if (n != null && typeof n === "object") this.insertBefore(n, first); }
    toggleAttribute(k, force) { const on = force === undefined ? !this.hasAttribute(k) : !!force; if (on) this.setAttribute(k, ""); else this.removeAttribute(k); return on; }
    contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
    removeChild(n) { const i = this.children.indexOf(n); if (i >= 0) { this.children.splice(i, 1); n.parentElement = n.parentNode = null; } return n; }
    replaceWith(n) {
      const p = this.parentElement, i = p ? p.children.indexOf(this) : -1;
      if (i < 0) return;
      n.parentElement?.removeChild(n); n.parentElement = n.parentNode = p; p.children[i] = n; this.parentElement = this.parentNode = null;
    }
    replaceChildren(...nodes) { for (const c of this.children) c.parentElement = c.parentNode = null; this.children.length = 0; this._text = ""; this.append(...nodes); }
    remove() { this.parentElement?.removeChild(this); }
    add(opt) { this.append(opt); }
    addEventListener(t, fn) { (this._listeners.get(t) || this._listeners.set(t, []).get(t)).push(fn); }
    removeEventListener(t, fn) { const l = this._listeners.get(t); if (l) this._listeners.set(t, l.filter(x => x !== fn)); }
    dispatchEvent(ev) {
      const e = ev || {type: ""};
      if (!e.target) try { e.target = this; } catch {}
      if (!e.preventDefault) e.preventDefault = () => {};
      let stopped = false;
      if (!e.stopPropagation) e.stopPropagation = () => { stopped = true; };
      for (let cur = this; cur; cur = e.bubbles && !stopped ? cur.parentElement : null) {
        if (typeof cur["on" + e.type] === "function") cur["on" + e.type](e);
        for (const fn of cur._listeners.get(e.type) || []) fn(e);
      }
      return true;
    }
    click() { this.dispatchEvent({type: "click", bubbles: true}); }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent({type: "close"}); }
    matches(sel) { return matchSelector(this, sel); }
    closest(sel) { for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n; return null; }
    getBoundingClientRect() { return {left: 0, top: 0, width: 600, height: 400, right: 600, bottom: 400}; }
    getContext() { return new Proxy({}, {get: (_, k) => k === "canvas" ? this : () => {}}); }
    walk(out = []) { for (const c of this.children) { out.push(c); if (c.walk) c.walk(out); } return out; }
    querySelectorAll(sel) { return this.walk().filter(n => matchSelector(n, sel)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const body = new Node("body"), head = new Node("head"), documentElement = new Node("html");
  doc = {
    body, head, documentElement, activeElement: null,
    createElement: tag => new Node(tag),
    createElementNS: (_ns, tag) => new Node(tag),
    createDocumentFragment: () => new Node("#fragment"),
    createTextNode: t => String(t ?? ""),
    getElementById: id => head.walk().find(n => n.id === id) || body.walk().find(n => n.id === id) || null,
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() {}, removeEventListener() {}
  };
  body.ownerDocument = head.ownerDocument = documentElement.ownerDocument = doc;
  const Option = function Option(text, value) { const o = new Node("option"); o.textContent = String(text ?? ""); o.value = String(value ?? text ?? ""); return o; };
  const ResizeObserver = class { observe() {} disconnect() {} };
  const requestAnimationFrame = syncRaf ? fn => (fn(), 1) : () => 1;
  const cancelAnimationFrame = () => {};
  const win = {document: doc, addEventListener() {}, removeEventListener() {}, requestAnimationFrame, cancelAnimationFrame, ResizeObserver, Option};
  return {doc, win, Node, Option, ResizeObserver, requestAnimationFrame, cancelAnimationFrame};
}

function withMiniDOM(fn, opts) {
  const dom = createMiniDOM(opts);
  const keys = ["document", "window", "Option", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame"];
  if (opts?.stubCanvas) keys.push("WaffleCanvas");
  const prev = Object.fromEntries(keys.map(k => [k, globalThis[k]]));
  const noopCanvas = {create: () => ({invalidate() {}, fit() {}, render() {}, draw() {}, resize() {}, dispose() {}})};
  const assign = {document: dom.doc, window: dom.win, Option: dom.Option, ResizeObserver: dom.ResizeObserver, requestAnimationFrame: dom.requestAnimationFrame, cancelAnimationFrame: dom.cancelAnimationFrame, WaffleCanvas: noopCanvas};
  for (const k of keys) globalThis[k] = assign[k];
  try { return fn(dom); }
  finally { for (const k of keys) globalThis[k] = prev[k]; }
}

module.exports = {createMiniDOM, withMiniDOM};
