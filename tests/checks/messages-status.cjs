"use strict";
// Regression tests for #263 (Messages panel): a failed check's status clears when the
// board revision, document or project changes, or when Online DRC recovers cleanly.
const assert = require("node:assert/strict");
const {createMiniDOM} = require("../library/support/mini-dom.cjs");

const dom = createMiniDOM({syncRaf: true});
const {doc: document, Node} = dom;
Node.prototype.contains = function (n) {
  for (let cur = n; cur; cur = cur.parentElement) if (cur === this) return true;
  return false;
};
Node.prototype.cloneNode = function () { return document.createElement(this.tagName); };
document.documentElement.clientWidth = 1280;
document.documentElement.clientHeight = 720;
document.dispatchEvent = () => {};
globalThis.document = document;
globalThis.requestAnimationFrame = fn => { fn(); return 0; };
globalThis.cancelAnimationFrame = dom.cancelAnimationFrame;
globalThis.WaffleNavCommon = {
  el(tag, text, cls) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  },
  icon: () => document.createElement("svg")
};

// Mock check store + DRC view status + Start Page + host events.
const checkListeners = new Set();
let drcStatus = null; // (what the DRC engine tells: its page side asks the view)
let startPageOpen = false;
globalThis.WaffleChecks = {
  on(fn) { checkListeners.add(fn); return () => checkListeners.delete(fn); },
  status: () => drcStatus,
  statusInfo: () => drcStatus && {kind: drcStatus === "Checking…" ? "checking" : "failed", text: drcStatus},
  note: () => null, unchecked: () => null, hasAssemblyRows: () => false,
  formatter: () => null, formatters: () => "",
  problemReport() { return {revision: 1, stamp: 1, active: [], waived: [], stale: []}; }
};
globalThis.WaffleStartPage = {isOpen: () => startPageOpen};

const hostListeners = new Map();
let project = {id: "p1", name: "Demo", documents: [{id: "b1", kind: "pcb", name: "Board 1", items: []}, {id: "b2", kind: "pcb", name: "Board 2", items: []}]};
let currentDoc = project.documents[0];
let rev = 1;
const host = {
  project: () => project,
  doc: () => currentDoc,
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

require("../../app/kernel/model/model.js");
require("../../app/shell/problems-diagnostics/messages.js");

const emptyText = () => document.querySelector(".ui-empty")?.textContent || "";
const footText = () => document.querySelector(".msg-foot")?.textContent || "";
const showFailedDrc = (status = "Could not run the design rule check. The board worker could not start.") =>
  WaffleMessages.show({project}, {title: "Design rule check · Board 1", group: "DRC", detail: true, messages: [], status});

// 1. Failed Manual DRC shows the failure message while the revision is unchanged.
drcStatus = "DRC unavailable";
showFailedDrc();
assert.equal(emptyText(), "Could not run the design rule check. The board worker could not start.");
assert.match(footText(), /Could not run the design rule check\. The board worker could not start\./);

// Another failed check-store publish while still unavailable keeps the failure message.
emitChecks();
assert.equal(emptyText(), "Could not run the design rule check. The board worker could not start.");

// 1b. Transient "Checking…" on the same revision must NOT prematurely clear the failed DRC status.
drcStatus = "Checking…";
emitChecks();
assert.equal(emptyText(), "Could not run the design rule check. The board worker could not start.",
  "transient Checking… does not clear failed DRC status");
drcStatus = "DRC unavailable";
emitChecks();
assert.equal(emptyText(), "Could not run the design rule check. The board worker could not start.");

// 1c. Start Page open (with which the check tells no status) must NOT clear failed DRC status.
startPageOpen = true;
drcStatus = null;
emitChecks();
assert.equal(emptyText(), "Could not run the design rule check. The board worker could not start.",
  "Start Page open does not prematurely clear failed DRC status");
startPageOpen = false;
drcStatus = "DRC unavailable";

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
showFailedDrc();
assert.equal(emptyText(), "Could not run the design rule check. The board worker could not start.");
drcStatus = null;
emitChecks();
assert.equal(emptyText(), "Run DRC to check this revision.", "Online DRC recovery clears the failed status even without an edit");

// 4. Switching documents also clears a failed status for the prior board.
drcStatus = "DRC unavailable";
showFailedDrc();
currentDoc = project.documents[1];
drcStatus = null;
emitHost("document");
assert.equal(emptyText(), "Run DRC to check this revision.");

// 5. Replacing the project clears a failed status.
drcStatus = "DRC unavailable";
showFailedDrc();
project = {id: "p2", name: "Other", documents: [{id: "b3", kind: "pcb", name: "Board 3", items: []}]};
currentDoc = project.documents[0];
drcStatus = null;
emitHost("replace");
assert.equal(emptyText(), "Run DRC to check this revision.", "project replace clears stale failed DRC status");

// 6. Hidden panel edit / recovery clears the failed status before the panel reopens.
drcStatus = "DRC unavailable";
showFailedDrc();
WaffleMessages.close();
assert.equal(WaffleMessages.isOpen(), false);
drcStatus = null;
emitChecks();
WaffleMessages.open();
assert.equal(emptyText(), "Run DRC to check this revision.", "recovery while panel is hidden is reflected on reopen");

// 7. Non-DRC detail failure clears to null ("No messages") on edit rather than DRC copy.
WaffleMessages.show({project}, {
  title: "Compile · Sheet 1",
  group: "Compiler",
  detail: true,
  messages: [],
  status: "Could not compile the schematic."
});
assert.equal(emptyText(), "Could not compile the schematic.");
rev = 3;
emitHost("change");
assert.equal(emptyText(), "No messages", "non-DRC detail failure clears to null status on edit");

// 8. A host whose doc()/project() returns undefined does not falsely mark the status stale on show().
const savedDoc = currentDoc, savedProject = project;
currentDoc = undefined;
project = undefined;
drcStatus = "DRC unavailable";
showFailedDrc();
assert.equal(emptyText(), "Could not run the design rule check. The board worker could not start.",
  "undefined doc()/project() normalizes to null without premature stale reset");
currentDoc = savedDoc;
project = savedProject;
rev = 4;
emitHost("change");
assert.equal(emptyText(), "Run DRC to check this revision.");

// 9. A load-failure status when DRC was not unavailable stays until an edit or doc change.
drcStatus = null;
showFailedDrc("Could not run the design rule check. Injected DRC load failure");
emitChecks();
assert.equal(emptyText(), "Could not run the design rule check. Injected DRC load failure", "load failure stays before any edit");
rev = 5;
emitHost("change");
assert.equal(emptyText(), "Run DRC to check this revision.", "load failure clears after a subsequent edit");

// 10. Without WaffleNavHost (headless/no-board message), status is preserved.
globalThis.WaffleNavHost = null;
showFailedDrc("Open a board in the editor to run the design rule check.");
assert.equal(emptyText(), "Open a board in the editor to run the design rule check.");

// 11. Findings of poured copper that is no object of the board have a place and the copper's name: Locate goes to the
// place, and Show in Messages finds the row of the same copper after a re-check.
{
  const calls = [], said = [], finding = copper => ({type: "pourClearance", ruleName: "Clearance", id: null, copper});
  const row = (copper, point) => ({class: "Error", text: copper, documentId: "b3", objectId: null, point, drc: finding(copper)});
  const ctx = {project, info: text => said.push(text), select: id => calls.push(["select", id]), locate: (...a) => calls.push(a)};
  const button = document.querySelectorAll("button").find(b => b.textContent === "Locate"), press = () => { button.onclick(); return calls.splice(0); };
  WaffleMessages.show(ctx, {title: "Review", group: "Review", detail: true, messages: [{class: "Info", text: "two found"}, row("copper:a", [1, 2]), row("copper:b", [3, 4])]});
  assert.equal(button.disabled, false);
  assert.deepEqual(press(), [[null, [1, 2], "b3"]], "the first row that can be gone to is chosen");
  assert.equal(WaffleMessages.revealProblem(finding("copper:b")), true);
  assert.deepEqual(press(), [[null, [3, 4], "b3"]]);
  const [info, first] = WaffleMessages.shownRows();
  assert.equal(WaffleMessages.locate(info), false);
  assert.equal(WaffleMessages.locate({...first, documentId: "gone"}), false);
  assert.deepEqual([calls, said], [[], ["This message has no object to locate.", "This document no longer exists. Compile again to refresh the messages."]]);
}

console.log("PASS messages-status: failed DRC status clears on edit, document/project change, reopen, and clean Online DRC recovery; Locate goes to a place without an object");
