"use strict";
// The Board connectivity dialog (app/packages/review/design-review.js) opens at once showing that it is reading,
// refuses to open a second dialog while open, and updates in place once readConnections() resolves (or fails).
// Run: node tests/checks/connectivity-dialog.cjs
const assert = require("node:assert/strict");
const {createMiniDOM} = require("../library/support/mini-dom.cjs");
const {appFile} = require("../support/app-source-paths.cjs");

const dom = createMiniDOM(), {doc: document} = dom;
globalThis.document = document;
globalThis.Waffle = {units: {format: v => v + " mm"}};
globalThis.WaffleI18n = {plural: (n, one, many = one + "s") => n + " " + (n === 1 ? one : many)};
globalThis.WaffleNavCommon = {
  el(tag, text, cls) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
};
globalThis.WaffleUI = {
  button(node, variant) { node.classList.add("ui-button"); node.dataset.variant = variant; return node; },
  searchField(input) { return input; }
};
globalThis.WaffleUIKit = {
  statusLine(text, opts = {}) { const n = document.createElement("div"); n.className = "ui-status-line"; n.textContent = text; if (opts.busy) n.dataset.busy = "true"; if (opts.tone) n.dataset.tone = opts.tone; return n; },
  notice({tone, text}) { const n = document.createElement("div"); n.className = "ui-notice"; n.dataset.tone = tone || ""; n.textContent = text; return n; },
  empty({title, text}) { const n = document.createElement("div"); n.className = "ui-empty"; n.textContent = (title ? title + " " : "") + (text || ""); return n; },
  section(title, _opts, ...kids) { const n = document.createElement("section"); n.textContent = title; n.append(...kids); return n; },
  checkbox(label, {checked}) { const n = document.createElement("label"), i = document.createElement("input"); i.type = "checkbox"; i.checked = !!checked; n.append(i, label); return n; },
  row({title, detail, actions = []}) { const n = document.createElement("div"); n.className = "ui-row"; n.textContent = title + " " + detail; n.append(...actions); return n; },
  list(rows) { const n = document.createElement("div"); n.className = "ui-list"; n.append(...rows); return n; }
};
const dialogs = [];
globalThis.WaffleShell = {
  dialog(opts) {
    const d = document.createElement("dialog");
    document.body.append(d);
    d.focused = 0;
    d.focus = () => { d.focused++; };
    d.state = {body: opts.body || [], status: opts.status};
    d.update = next => { if (next.body) d.state.body = next.body; if (next.status !== undefined) d.state.status = next.status; };
    d.close = () => { d.remove(); opts.onClose?.(); };
    dialogs.push(d);
    return d;
  }
};
globalThis.WaffleNavHost = {on: () => () => {}, project: () => ({units: "mm"})};
require(appFile("design-review.js"));

require("../support/async-suite.cjs")(async () => {
  let resolveRead, rejectRead;
  const infos = [];
  const ctx = {
    doc: {id: "b1", name: "Main PCB"},
    project: {units: "mm"},
    isCurrent: () => true,
    showUnrouted: () => true,
    toggleUnrouted() {},
    locate() {},
    info: m => infos.push(m),
    readConnections: () => new Promise((res, rej) => { resolveRead = res; rejectRead = rej; })
  };
  // 1. Opens immediately showing it is reading, and a second call does not open a second dialog.
  const first = WaffleDesignReview.connectivity(ctx);
  assert.equal(dialogs.length, 1, "dialog opens before readConnections resolves");
  const d = dialogs[0];
  assert.equal(d.state.body[0]?.className, "ui-status-line");
  assert.equal(d.state.body[0]?.dataset.busy, "true", "body shows busy status line while reading");
  assert.equal(d.state.status?.dataset.busy, "true", "footer shows busy status line while reading");
  await WaffleDesignReview.connectivity(ctx);
  assert.equal(dialogs.length, 1, "second call does not open a second dialog");
  assert.equal(d.focused, 1, "second call focuses the open dialog");
  // 2. Updates in place once connectivity resolves.
  resolveRead({nets: [{name: "GND"}], shorts: [], airwires: [{net: "GND", distance: 5, fromId: "p1", toId: "p2", from: [0, 0], to: [5, 0], fromLabel: "R1-1", toLabel: "R2-1"}], excluded: 0, unassigned: 0, sourceNotes: []});
  await first;
  assert.equal(d.state.status, "1 net · 0 shorts · 1 unrouted connection");
  d.close();
  // 3. Error while reading updates the open dialog with a danger notice.
  const failed = WaffleDesignReview.connectivity(ctx);
  assert.equal(dialogs.length, 2);
  rejectRead(Error("Connectivity failed."));
  await failed;
  assert.equal(dialogs[1].state.body[0]?.className, "ui-notice");
  assert.equal(dialogs[1].state.body[0]?.dataset.tone, "danger");
  dialogs[1].close();
  console.log("PASS connectivity-dialog: opens at once with reading state, guards against double open, updates in place");
});
