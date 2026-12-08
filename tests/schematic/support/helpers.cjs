"use strict";
// Shared helpers for tests/schematic/*.cjs suites (excluded from suite inventory by suite-paths.py).
const assert = require("node:assert/strict");
const {appFile} = require("../../support/app-source-paths.cjs");

function load(mods, {cfb = false} = {}) {
  if (cfb) globalThis.CFB = require(appFile("shared/encoding-crypto/vendor/cfb.min.js"));
  for (const m of mods) require(appFile(m.endsWith(".js") ? m : m + ".js"));
}
const defsOf = p => new Map((p.library || []).map(d => [d.id, d]));
const wire = (...points) => ({id: Waffle.id(), kind: "wire", points});
const nl = (x, y, text, extra) => ({id: Waffle.id(), kind: "netlabel", x, y, text, ...extra});
const close = (a, b, tol = 1e-6, msg = "") => assert.ok(Math.abs(a - b) <= tol, (msg ? msg + ": " : "") + `expected ${a} ≈ ${b} (tol ${tol})`);

function mockCanvas(width = 1000, height = 700) {
  const texts = [], strokes = [], fills = [], rects = [], stack = [];
  const ctx = new Proxy({
    save() { stack.push(Object.fromEntries(Object.entries(this).filter(([, v]) => typeof v !== "function"))); },
    restore() { Object.assign(this, stack.pop() || {}); },
    fillText(text, x, y) { texts.push({text: String(text), value: String(text), x, y, ink: this.fillStyle, font: this.font}); },
    stroke() { strokes.push(this.strokeStyle); },
    fill() { fills.push(this.fillStyle); },
    fillRect() { fills.push(this.fillStyle); },
    strokeRect(x, y, w, h) { rects.push([x, y, w, h]); },
    measureText(text) { return {width: String(text).length * 1.3}; }
  }, {get: (o, k) => o[k] ?? (() => {})});
  const view = WaffleCanvas.create({getContext: () => ctx, getBoundingClientRect: () => ({width, height})});
  return {texts, text: texts, strokes, fills, rects, ctx, view};
}

const altiumRec = (rows, sep = "\n") => rows.map(o => typeof o === "string" ? o : "|" + Object.entries(o).map(([k, v]) => k + "=" + v).join("|")).join(sep);

function miniNode(tag) {
  const ls = new Map();
  const n = {
    tag, children: [], attrs: {}, dataset: {}, style: {}, value: "", textContent: "", hidden: false, isConnected: true, scrollTop: 0,
    classList: {add() {}, toggle() {}},
    setAttribute(k, v) { n.attrs[k] = v; }, add(o) { n.children.push(o); }, focus() {}, select() {}, remove() { n.isConnected = false; },
    append(...xs) { for (const x of xs) { if (x && typeof x === "object") x.parentNode = n; n.children.push(x); } },
    replaceChildren(...xs) { n.children = []; n.append(...xs); },
    addEventListener(ev, fn) { if (!ls.has(ev)) ls.set(ev, []); ls.get(ev).push(fn); },
    emit(ev, e) { for (const fn of ls.get(ev) || []) fn(e); },
    querySelector() { return null; }, querySelectorAll() { return []; }
  };
  return n;
}

module.exports = {appFile, load, defsOf, wire, nl, close, mockCanvas, altiumRec, miniNode};
