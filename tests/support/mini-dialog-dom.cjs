"use strict";
// A small DOM for node tests that drive a builder dialog's own code (the Layer stack manager): elements that keep
// their children, classes and attributes, the UI kit loaded against them, and a WaffleShell.dialog that lays out the
// toolbar, the body and one button per action (its click runs the action). Restores the globals it replaced.
//   await withMiniDialogDom(async () => { const d = await WaffleStackupUI.open(ctx); d.findAll(pred); … });
const {appFile} = require("./app-source-paths.cjs");

function miniEl(tag) {
  let cls = "", text = "";
  const attrs = new Map(), children = [];
  const e = {
    tagName: String(tag).toUpperCase(), style: {setProperty() {}, removeProperty() {}}, dataset: {}, children,
    classList: {
      add(...ns) { const s = new Set(cls.split(/\s+/).filter(Boolean)); ns.forEach(n => s.add(n)); cls = [...s].join(" "); },
      remove(...ns) { const r = new Set(ns); cls = cls.split(/\s+/).filter(c => c && !r.has(c)).join(" "); },
      contains(n) { return cls.split(/\s+/).filter(Boolean).includes(n); },
      toggle(n, on) { if (on ?? !e.classList.contains(n)) e.classList.add(n); else e.classList.remove(n); }
    },
    get className() { return cls; },
    set className(v) { cls = String(v || ""); },
    get textContent() { return text + children.map(c => c.textContent).join(""); },
    set textContent(v) { text = v == null ? "" : String(v); children.length = 0; },
    append(...nodes) {
      for (const n of nodes) if (n != null && n !== false) {
        if (typeof n === "string") text += n;
        else { children.push(n); if (e.tagName === "SELECT" && n.tagName === "OPTION" && (n.selected || children.length === 1)) e.value = n.value; }
      }
    },
    prepend(...nodes) { children.unshift(...nodes.filter(n => n && typeof n !== "string")); },
    after() {}, replaceWith() {},
    replaceChildren(...nodes) { children.length = 0; text = ""; e.append(...nodes); },
    setAttribute(k, v) { attrs.set(k, String(v)); if (k === "class") cls = String(v); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    matches(s) { return s.split(",").some(p => { p = p.trim(); return p.startsWith(".") ? e.classList.contains(p.slice(1)) : e.tagName === p.toUpperCase(); }); },
    closest() { return null; }, addEventListener() {}, removeEventListener() {}, focus() {}, showModal() {}, close() {}, remove() {},
    findAll(pred, out = []) { for (const c of children) { if (pred(c)) out.push(c); c.findAll?.(pred, out); } return out; },
    querySelector(sel) { return e.findAll(n => n.matches(sel))[0] || null; },
    querySelectorAll(sel) { return e.findAll(n => n.matches(sel)); }
  };
  return e;
}

async function withMiniDialogDom(run) {
  const names = ["document", "WaffleNavCommon", "WaffleUI", "WaffleLazy", "WaffleShell", "WaffleUIKit"];
  const before = new Map(names.map(n => [n, Object.getOwnPropertyDescriptor(globalThis, n)]));
  const text = (tag, value, cls) => { const n = miniEl(tag); if (value != null) n.textContent = value; if (cls) n.className = cls; return n; };
  globalThis.document = {createElement: miniEl, createElementNS: (_ns, t) => miniEl(t), body: miniEl("body"), activeElement: null};
  globalThis.WaffleNavCommon = {
    elWithAttributes(tag, value, cls, attrs) { const n = text(tag, value, cls); for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v); return n; },
    actionMenu: b => b
  };
  globalThis.WaffleUI = {
    nativeButton(label, act, cls, title, opts = {}) {
      const b = text("button", label, cls); if (title) b.title = title; if (opts.ariaLabel) b.setAttribute("aria-label", opts.ariaLabel);
      if (opts.disabled) b.disabled = true;
      b.onclick = act || opts.run || null; return b;
    },
    closeButton: run => Object.assign(text("button", "×"), {onclick: run}),
    badge: (value, tone) => { const b = text("span", value, "ui-badge"); if (tone) b.dataset.tone = tone; return b; },
    statusLine: value => { const s = text("div", null, "ui-status-line"); s.append(text("span", value, "ui-status-text")); return s; },
    spinner: () => text("span", null, "ui-spinner"),
    labelBy() {}, nameTables() {}
  };
  delete require.cache[require.resolve(appFile("kit.js"))];
  globalThis.WaffleUIKit = undefined;
  require(appFile("kit.js"));
  const K = globalThis.WaffleUIKit;
  globalThis.WaffleLazy = {need: name => Promise.resolve(name === "WaffleUIKit" ? K : undefined)};
  globalThis.WaffleShell = {dialog({toolbar = [], body = [], actions = [], headActions = []} = {}) {
    const d = miniEl("dialog"), region = miniEl("div"), foot = miniEl("footer");
    const buttons = list => foot.replaceChildren(...list.map(a => { const b = text("button", a.label); b.onclick = () => a.run?.(d); a.button = b; return b; }));
    region.append(...body); buttons(actions);
    d.append(...headActions, ...toolbar.filter(n => typeof n !== "string"), region, foot);
    d.update = ({body: next, actions: nextActions} = {}) => { if (next) region.replaceChildren(...next); if (nextActions) buttons(nextActions); return d; };
    return d;
  }};
  try { return await run(K); }
  finally {
    for (const [n, desc] of before) { if (desc) Object.defineProperty(globalThis, n, desc); else delete globalThis[n]; }
  }
}

module.exports = {withMiniDialogDom, miniEl};
