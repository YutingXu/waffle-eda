"use strict";
// WaffleLiveSchematic listens to its host once. A project switch drops the live state (its "replace"
// listener), and the state made for the next project adds no listener of its own.
const assert = require("node:assert/strict");
require("../../app/kernel/runtime/project-session.js");
require("../../app/packages/schematic-authoring/live-schematic.js");

const listeners = new Map();
let project = {name: "Alpha"};
const host = {
  project: () => project, revision: () => 0, defs: () => null,
  on(name, f) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(f); return () => listeners.get(name).delete(f); },
};
const emit = name => { for (const f of [...listeners.get(name) || []]) f(); };
const counts = () => Object.fromEntries([...listeners].map(([name, set]) => [name, set.size]));
globalThis.WaffleDesignWorker = {run: () => new Promise(() => {})};
globalThis.WaffleUndoStore = {reconciledVersion: () => 0};
const L = globalThis.WaffleLiveSchematic;
// The suite is synchronous: each request stays pending (the worker never answers) or is superseded by the
// next project, and only the listeners it leaves are checked.
const leave = request => { request.catch(() => {}); };

leave(L.request(host));
assert.deepEqual(counts(), {change: 1, replace: 1, "folder-owner": 1, document: 1}, "one listener per event");
for (const name of ["Beta", "Gamma", "Delta"]) {
  project = {name};
  emit("replace");
  leave(L.request(host));
}
assert.deepEqual(counts(), {change: 1, replace: 1, "folder-owner": 1, document: 1}, "three switches add no listeners");
// Copper that lands moves the revision and no object: the request goes on. An edit ends it, and so does a refused edit
// that is taken back (it moves the revision alone, and the journal's count), which can leave other objects.
let revision = 0, authored = 0, recorded = "1", waiting = false;
Object.assign(host, {revision: () => revision, authoredRevision: () => authored});
globalThis.WaffleUndoStore = {reconciledVersion: () => 0, recordedVersion: () => recorded, settledVersion: () => waiting ? null : recorded};
let asked = 0, signal;
globalThis.WaffleDesignWorker = {run: (h, operation, args, o) => { asked++; signal = o.signal; return new Promise(() => {}); }};
for (const [what, move, kept] of [["a refill", () => { revision++; }, true], ["an edit", () => { revision++; authored++; }, false],
  ["a refused edit", () => { revision++; recorded += "+"; }, false], ["a refill with an edit nobody announced", () => { revision++; recorded += "+"; }, false],
  ["a refill that waits to be recorded", () => { revision++; waiting = true; }, false], ["one after it, still waiting", () => { revision++; }, false]]) {
  project = {name: what}; emit("replace"); asked = 0;
  leave(L.request(host)); const first = signal;
  move(); emit("change"); leave(L.request(host));
  assert.deepEqual([first.aborted, asked], [!kept, kept ? 1 : 2], what);
}
recorded = undefined; leave(L.request(host));
const unknown = signal; revision++; emit("change");
assert.ok(unknown.aborted, "without a journal every change ends it");
console.log("PASS live schematic listens to its host once across project switches");
