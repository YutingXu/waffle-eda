"use strict";
// Document views (doc-views.js): non-document tabs over pane canvases, split-pane moves, mayDiscard/keep, and close.
const assert = require("node:assert/strict"), {loadDOM} = require("../integration/integration.cjs"), {loadApp} = require("../support/project-test.cjs");
require("../support/async-suite.cjs")(async () => {
  const {parseHTML} = await loadDOM();
  const {window, document} = parseHTML('<html><body><div id="editor-area"><div id="document-tabs">'
    + '<div class="document-tab" data-tab="sch">S</div><div class="document-tab" data-tab="pcb">B</div></div>'
    + '<div id="canvas-stage"><canvas id="c1"></canvas></div><div id="canvas-stage-2"><canvas id="c2"></canvas></div></div></body></html>');
  Object.assign(globalThis, {window, document}); let ps = [{canvas: document.getElementById("c1"), active: true}]; const listeners = {};
  globalThis.WaffleNavHost = {panes: () => ps, canvas: () => ps.find(p => p.active).canvas};
  loadApp("nav-common"); WaffleNavCommon.ready = f => f({on: (ev, fn) => (listeners[ev] ||= []).push(fn)}); loadApp("doc-views"); const V = WaffleDocViews; let closed = 0, mounted = 0;
  const box = V.open("rules", {title: "Rules and Constraints", mount: el => { mounted++; el.append(document.createElement("dialog")); }, onClose: () => { closed++; }});
  const tab = document.querySelector('#document-tabs .view-tab[data-view="rules"]'), icon = tab.querySelector("svg.icon"), use = icon.firstElementChild;
  assert.deepEqual([box.parentElement.id, tab.getAttribute("aria-selected"), box.hidden, icon.namespaceURI, icon.getAttribute("aria-hidden"), use.namespaceURI, use.getAttribute("href")],
    ["canvas-stage", "true", false, "http://www.w3.org/2000/svg", "true", "http://www.w3.org/2000/svg", "#i-book"]);
  assert.ok(document.querySelector('[data-tab="pcb"]').classList.contains("is-under-view")); V.open("rules", {mount: () => { mounted++; }}); assert.equal(mounted, 1);
  document.querySelector('[data-tab="pcb"]').dispatchEvent(new window.Event("click", {bubbles: true}));
  assert.deepEqual([box.hidden, tab.isConnected, tab.getAttribute("aria-selected")], [true, true, "false"]);
  tab.dispatchEvent(new window.Event("click", {bubbles: true})); assert.equal(box.hidden, false); listeners.document.forEach(f => f()); assert.equal(box.hidden, true); V.show("rules");
  ps = [{canvas: document.getElementById("c1"), active: false}, {canvas: document.getElementById("c2"), active: true}];
  for (const [k, id] of [[0, "canvas-stage"], [1, "canvas-stage-2"]]) {
    const s = document.createElement("div"); s.className = "pane-tabs"; s.dataset.pane = String(k);
    const x = document.createElement("button"); x.className = "pane-close"; s.append(x); document.getElementById(id).prepend(s);
  }
  V.decorate(); assert.deepEqual([tab.parentElement.dataset.pane, tab.nextSibling.className, document.body.classList.contains("document-view-active")], ["0", "pane-close", false]);
  V.hide("rules"); const second = V.open("compare", {title: "Compare"});
  assert.deepEqual([second.parentElement.id, document.querySelector('.view-tab[data-view="compare"]').parentElement.dataset.pane], ["canvas-stage-2", "1"]);
  ps = [{canvas: document.getElementById("c1"), active: true}]; for (const s of document.querySelectorAll(".pane-tabs")) s.remove(); V.decorate();
  assert.deepEqual([second.parentElement.id, document.body.classList.contains("document-view-active"), document.querySelector('.view-tab[data-view="compare"]').parentElement.id],
    ["canvas-stage", true, "document-tabs"]);
  assert.equal(V.mayDiscard(), true); let keep = true, asked = 0, kept = 0; V.open("editor", {title: "Editor", mayDiscard: () => (asked++, !keep), keep: () => { kept++; }});
  V.open("other", {title: "Other", mayDiscard: () => true, keep: () => { kept++; }});
  assert.deepEqual([V.mayDiscard(), kept], [false, 2]); keep = false; assert.deepEqual([V.mayDiscard(), asked], [true, 2]);
  V.keep(); assert.equal(kept, 4); V.close("other"); V.close("editor"); tab.querySelector(".view-tab-close").dispatchEvent(new window.Event("click", {bubbles: true}));
  assert.deepEqual([V.isOpen("rules"), tab.isConnected, box.isConnected, closed], [false, false, false, 1]); console.log("doc-views ok");
});
