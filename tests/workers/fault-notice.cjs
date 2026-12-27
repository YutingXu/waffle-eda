"use strict";
// The one notice for failed background services (app/shell/problems-diagnostics/fault-notice.js):
// Try Again retries every failed service and asks WaffleChecks.scheduler to plan again; an undo
// change event (source: "undo") triggers the same retry, while ordinary edits do not.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

const G = globalThis;
const saved = Object.fromEntries(["document", "WaffleUIKit", "WaffleChecks", "WaffleNavHost"].map(k => [k, G[k]]));
const attached = [], planned = [], changeListeners = [];
G.document = {body: {append(el) { el.isConnected = true; attached.push(el); }}};
G.WaffleUIKit = {
  button(label, opts) { return {label, ...opts}; },
  notice(opts) {
    const el = {
      ...opts, isConnected: false, classes: new Set(),
      classList: {add(c) { el.classes.add(c); }},
      remove() { el.isConnected = false; const i = attached.indexOf(el); if (i >= 0) attached.splice(i, 1); }
    };
    return el;
  }
};
G.WaffleChecks = {scheduler: {plan(id, opts) { planned.push([id, opts]); }}};
G.WaffleNavHost = {on(event, fn) { if (event === "change") changeListeners.push(fn); }};

for (const name of ["i18n", "faults", "fault-notice"]) require(appFile(name + ".js"));
const F = WaffleFaults, N = WaffleFaultNotice;
const emitChange = detail => { for (const fn of changeListeners) fn(detail); };
const action = label => attached.at(-1)?.actions.find(a => a.label === label);

try {
  let retried = 0;
  const key = F.service({id: "design-worker", owner: "test", recovery: "rebuild", restarts: 0, name: "design worker",
    says: "Search, navigation and the schematic checks stopped working.", retried: () => retried++});

  // 1. Failing shows one notice; Try Again retries the service and plans checks now.
  F.lost(key, "crash");
  assert.equal(attached.length, 1);
  assert.equal(attached[0].title, "Search, navigation and the schematic checks stopped working.");
  assert.ok(attached[0].classes.has("fault-notice"));
  action("Try Again").run();
  assert.deepEqual([retried, F.failed().length, attached.length], [1, 0, 0], "Try Again retries the service and clears the notice");
  assert.deepEqual(planned, [[undefined, {now: true}]], "Try Again plans checks immediately");

  // 2. Ordinary edits leave a failed service failed; an undo change retries it and plans checks.
  planned.length = 0;
  F.lost(key, "crash");
  assert.equal(attached.length, 1);
  emitChange();
  emitChange({source: "edit"});
  emitChange({source: "pours"});
  assert.deepEqual([retried, F.failed().length, attached.length, planned.length], [1, 1, 1, 0], "non-undo changes do not retry");
  emitChange({source: "undo"});
  assert.deepEqual([retried, F.failed().length, attached.length], [2, 0, 0], "an undo retries failed services and clears the notice");
  assert.deepEqual(planned, [[undefined, {now: true}]], "an undo plans checks immediately");

  // 3. Undo when nothing has failed does not plan checks needlessly.
  planned.length = 0;
  emitChange({source: "undo"});
  assert.deepEqual([retried, planned.length], [2, 0]);

  // 4. Dismiss hides the notice until a different failure arrives; closing clears it.
  const other = F.service({id: "drc", owner: "test", recovery: "rebuild", restarts: 0, name: "drc", says: "DRC stopped."});
  F.lost(key, "crash");
  assert.equal(attached.length, 1);
  action("Dismiss").run();
  assert.equal(attached.length, 0, "Dismiss hides the notice");
  F.lost(key, "crash");
  assert.equal(attached.length, 0, "the same dismissed failure stays hidden");
  F.lost(other, "crash");
  assert.equal(attached.length, 1, "a new failure brings the notice back");
  assert.deepEqual(attached[0].items, ["Search, navigation and the schematic checks stopped working.", "DRC stopped."]);
  F.close(key); F.close(other);
  assert.equal(attached.length, 0, "closing the failed services removes the notice");

  console.log("fault-notice: Try Again, check replan, undo retry and dismiss OK");
} finally {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete G[k]; else G[k] = v;
}
