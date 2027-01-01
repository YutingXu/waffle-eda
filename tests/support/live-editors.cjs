"use strict";
// Real live sessions without a browser: each editor runs app/packages/collab-ui/collab-presence.js with the real CRDT in
// its own V8 context with a minimal DOM, and a scripted network joins them.
const vm = require("node:vm"), fs = require("node:fs"), path = require("node:path");
const root = path.resolve(__dirname, "../..");
const FILES = ["app/kernel/trace/kernel-host.js", "app/shared/geometry-graphics/geometry.js", "app/shared/encoding-crypto/uuid-v7.js", "app/shared/encoding-crypto/order-keys.js", "app/kernel/records/revision-record.js", "app/kernel/model/layers.js", "app/kernel/geometry/copper.js", "app/kernel/model/sch-semantics.js", "app/kernel/model/model.js", "app/kernel/format2/format-2-codec.js", "app/packages/collab-ui/collab-crdt.js", "app/shell/workbench/nav-common.js",
  "app/kernel/geometry/resolved-land.js", "app/kernel/geometry/resolved-geometry-curves.js", "app/kernel/geometry/board-shape-core.js", "app/packages/pcb-stackup/stackup-materials.js", "app/packages/pcb-stackup/stackup.js", "app/packages/pcb-editing/pcb-appearance.js", "app/packages/pcb-editing/pcb-draw.js", "app/kernel/model/board-edit.js", "app/shell/ui/dialog.js", "app/packages/collab-ui/collab-access-policy.js"];
const JOURNAL = ["app/kernel/journal/fixed-journal.js", "app/kernel/journal/journal-diff.js", "app/kernel/journal/journal.js", "app/kernel/transactions/undo-store.js"];
const code = Object.fromEntries([...FILES, ...JOURNAL, "app/packages/collab-ui/collab-presence.js"].map(f => [f, fs.readFileSync(path.join(root, f), "utf8")]));
const tick = () => new Promise(r => setImmediate(r));
const paint = () => new Promise(r => setTimeout(r, 60));   // the bar repaints 30 ms after a change
async function until(test, what, n = 400) { for (let i = 0; i < n; i++) { if (test()) return; await tick(); await new Promise(r => setTimeout(r, 2)); } throw Error("timed out: " + what); }

// ---- a minimal DOM: enough for the session's status strip, bar and dialogs to be built ----------
function dom() {
  const byId = new Map();
  class Node {
    constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.attrs = {}; this.dataset = {}; this.style = {}; this.hidden = false; this.textContent = ""; this.className = ""; this.isConnected = false;
      const self = this; this.classList = {add(...c) { self.className = [...new Set((self.className + " " + c.join(" ")).trim().split(/\s+/))].join(" "); }, remove(...c) { self.className = self.className.split(/\s+/).filter(x => !c.includes(x)).join(" "); }, contains: c => self.className.split(/\s+/).includes(c), toggle() {}}; }
    set id(v) { this.attrs.id = v; byId.set(v, this); } get id() { return this.attrs.id; }
    adopt(nodes) { for (const n of nodes) if (n && typeof n === "object") { n.isConnected = this.isConnected; n.parentElement = this; } return nodes; }
    append(...n) { this.children.push(...this.adopt(n)); } prepend(...n) { this.children.unshift(...this.adopt(n)); } appendChild(n) { this.append(n); return n; }
    replaceChildren(...n) { this.children = this.adopt(n); } insertBefore(n) { this.append(n); return n; }
    before(...n) { this.parentElement?.append(...n); for (const x of n) if (x && typeof x === "object") x.isConnected = true; } after(...n) { this.before(...n); }
    remove() { this.isConnected = false; }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === "id") byId.set(String(v), this); } getAttribute(k) { return this.attrs[k] ?? null; } removeAttribute(k) { delete this.attrs[k]; }
    hasAttribute(k) { return k in this.attrs; } toggleAttribute(k, on) { if (on ?? !(k in this.attrs)) this.attrs[k] = ""; else delete this.attrs[k]; }
    addEventListener() {} removeEventListener() {} dispatchEvent() { return true; } focus() {} blur() {} select() {}
    querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; } matches() { return false; } contains() { return false; }
    getBoundingClientRect() { return {left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0}; }
    showModal() { this.open = true; } close() { this.open = false; }
    cloneNode() { const n = new Node(this.tagName); n.textContent = this.textContent; n.className = this.className; return n; }
    getContext() { return {measureText: () => ({width: 8, actualBoundingBoxLeft: 4, actualBoundingBoxRight: 4, actualBoundingBoxAscent: 6, actualBoundingBoxDescent: 0})}; }
    text() { return [this.textContent, ...this.children.map(c => typeof c === "string" ? c : c.text())].join(" ").trim(); }
    find(test) { if (test(this)) return this; for (const c of this.children) { const f = typeof c === "object" && c.find(test); if (f) return f; } return null; }
  }
  const body = new Node("body"); body.isConnected = true;
  const area = new Node("div"), panes = new Node("div");
  area.isConnected = panes.isConnected = true; area.id = "editor-area"; panes.id = "editor-panes"; body.append(area); area.append(panes);
  const document = {body, documentElement: new Node("html"), activeElement: null, visibilityState: "visible", hidden: false,
    createElement: t => new Node(t), createElementNS: (_, t) => new Node(t), getElementById: id => byId.get(id) || null,
    querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}};
  return {document, area};
}

// ---- a scripted network between the editors' transports ---------------------------------------
// online(name, false): the editor's connection drops (it hears "offline", the others "left").
// lossy(name): what it sends vanishes, as into a stalled socket, while it still looks connected.
// mute(name, kinds): fields the network strips from that editor's messages (an older build).
function network() {
  const editors = new Map(), net = {editors, log: []};
  net.transport = name => ({
    constants: {MAX_BODY: 8 * 1024 * 1024, CHUNK: 256 * 1024, PROTOCOL: 4},
    newRoomKey: () => "ABCD-EFGH-JKMN-PQRS-TUVW-XYZ2-3456", newSalt: () => "S".repeat(22),
    invitation: () => ({link: "", text: ""}), parseHostInvitation: () => null,
    async connect(o) {
      const e = editors.get(name);
      e.o = o; e.closed = false;
      const t = {peer: e.id, room: "r", state: "open", rtc: true, stats: {}, send(kind, body) { net.post(e, kind, JSON.stringify(body ?? null)); return Promise.resolve(); },
        paths: () => new Map([...editors.values()].filter(x => x !== e && x.o && !x.closed && x.up && e.up).map(x => [x.id, "relay"])),
        joined: () => e.up, wake() {}, close() { e.closed = true; }};
      setImmediate(() => { if (!e.closed && e.up) o.onState("open", {peers: editors.size - 1}); });
      return t;
    }
  });
  net.post = (from, kind, json) => {
    if (!from.up || from.lossy || from.closed) return;
    let body = JSON.parse(json);
    for (const k of from.mute || []) if (body && typeof body === "object") delete body[k];
    net.log.push({from: from.name, kind, body});
    for (const to of editors.values()) if (to !== from && to.o) setImmediate(() => {
      if (!from.up || !to.up || to.closed) return;   // a message already sent still arrives after its sender closes
      to.o.onMessage(kind, to.parse(JSON.stringify(body)), from.id, {host: to.o.host === from.id});
    });
  };
  net.online = (name, up) => {
    const e = editors.get(name);
    if (e.up === up) return;
    e.up = up;
    if (!e.o || e.closed) return;
    e.o.onState(up ? "open" : "offline", {peers: editors.size - 1});
    for (const x of editors.values()) if (x !== e && x.o && !x.closed && x.up && !up) x.o.onState("left", {peer: e.id});
  };
  return net;
}

// ---- one editor: the session module in its own context, with a stand-in editor host ------------
// o.journal: the real Undo journal, driven as editor.js drives it (mark before an edit, record after
// it and after a derived patch, a new root for a replaced project), with verification on; outside(project, fn, doc) is a
// change read from disk, of the document doc or of the project around its documents.
// o.folder: the project's own folder session; o.derived(fn): what else hears of a patch from the session.
function editor(net, name, project, o = {}) {
  const id = "p" + name[0].toUpperCase().repeat(22), {document, area} = dom(), listeners = new Map(), notes = [], acts = [];
  let current = project, U = null;
  // A saved folder project's session: it reports each save ("saved"), as app/project/folder-session does.
  const folderListeners = new Set(), folder = o.folder || {on(fn) { folderListeners.add(fn); return () => folderListeners.delete(fn); }};
  const host = {
    project: () => current, revision: () => 1, isDirty: () => false, drag: () => null, tool: () => "select", selection: () => [], defs: () => new Map(),
    docById: id => current.documents.find(d => d.id === id), currentId: () => current.documents[0].id, selectDocument() {}, panes: () => [],
    view: () => ({camera: () => ({cx: 0, cy: 0, scale: 1, flipped: false}), worldToScreen: p => p, screenToWorld: p => p}), canvas: () => null, pointer: () => null,
    // (As editor.js derive: attached dimensions follow, and the session hears which.)
    derive(fn, {touched} = {}) {
      let followed;
      const change = () => { fn(); followed = ctx.WaffleBoardEdit.followDimensions(current, touched); };
      if (o.derived) o.derived(change); else change();
      ctx.WaffleJournal?.record(current);
      return followed;
    },
    folderProject: () => folder, markUnsaved() { e.unsaved = true; }, info(text) { notes.push(String(text)); }, undoSteps: () => ({history: [], future: []}), redraw() {},
    async replaceProject(p, o) { if (o.current && !o.current()) return false; current = p; if (U) { U.reset(); U.mark(p); } return true; },
    on(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); return () => listeners.get(type).delete(fn); },
    registerAction() {}, addRenderer: () => () => {}, act(a) { acts.push(a); }
  };
  const counts = {sample: 0, request: 0};
  const ctx = vm.createContext({console, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, queueMicrotask, structuredClone, performance, TextEncoder, TextDecoder,
    crypto: globalThis.crypto, document, window: null, MutationObserver: class { observe() {} }, requestAnimationFrame: f => setTimeout(f, 0), cancelAnimationFrame: clearTimeout});
  ctx.window = ctx;
  for (const f of FILES) vm.runInContext(code[f], ctx, {filename: f});
  // (The folder session and the live session of a window ask one record module, as in the app.)
  if (o.folder) ctx.WaffleRevisionRecord = globalThis.WaffleRevisionRecord;
  if (o.journal) { ctx.ATRIUM_UNDO_VERIFY = "throw"; for (const f of JOURNAL) vm.runInContext(code[f], ctx, {filename: f}); U = ctx.WaffleUndoStore; U.mark(current); }
  const prefs = new Map([["collab.realtime", true], ["collab.displayName", name]]), stored = new Map();
  Object.assign(ctx.WaffleNavCommon, {ready: fn => fn(host), toast() {}});
  Object.assign(ctx, {
    localStorage: {getItem: k => stored.has(k) ? stored.get(k) : null, setItem: (k, v) => stored.set(k, String(v)), removeItem: k => stored.delete(k)},
    WafflePref: {get: (k, d) => prefs.has(k) ? prefs.get(k) : d, set: (k, v) => prefs.set(k, v)},
    WaffleCollabCursors: {create: () => ({refresh() {}, request() { counts.request++; }, sample() { counts.sample++; }, stop() {}}), waypoints: () => ({move() {}, reset() {}})},
    WaffleCollabObjectMotion: {create: () => ({change() {}, cancel() {}, localChange() {}, clear() {}, stop() {}}), limits: {items: 32, points: 2048}},
    WaffleLazy: {forContent: async () => {}, forProject: async () => {}},
    WaffleCollabTransport: net.transport(name)
  });
  ctx.WaffleKernelHost.provide("editor", host);
  ctx.WaffleKernelHost.provide("prefs", ctx.WafflePref);
  vm.runInContext(code["app/packages/collab-ui/collab-presence.js"], ctx, {filename: "app/packages/collab-ui/collab-presence.js"});
  const e = {name, id, ctx, up: true, unsaved: false, notes, acts, counts, area, Live: ctx.WaffleCollabLive, parse: vm.runInContext("JSON.parse", ctx),
    get project() { return current; }, set project(p) { current = p; },
    session: () => ctx.WaffleCollabLive.session(),
    edit(fn, {flush = true} = {}) { U?.mark(current); fn(current); ctx.WaffleBoardEdit.followDimensions(current); ctx.WaffleJournal?.record(current); for (const f of listeners.get("change") || []) f(); if (flush) ctx.WaffleCollabLive.flush(); },
    outside(p, fn, doc) { if (p === current) U.reconcile(p, fn, {doc, structureChanged: true, library: true, fields: true}); else fn(); },
    fire(type, ...args) { for (const f of listeners.get(type) || []) f(...args); },
    saved() { for (const f of folderListeners) f("saved"); },
    beat() { e.o?.onBeat?.(); },
    bar() { const b = area.find(n => n.className === "collab-bar" && !n.hidden); return b ? b.text() : ""; },
    barButton(label) { return area.find(n => n.tagName === "BUTTON" && n.textContent === label); }};
  net.editors.set(name, e);
  return e;
}

module.exports = {network, editor, until, tick, paint};
