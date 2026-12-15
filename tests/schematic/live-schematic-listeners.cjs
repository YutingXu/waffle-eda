"use strict";
// WaffleLiveSchematic listens to its host once. A project switch drops the live state (its "replace"
// listener), and the state made for the next project adds no listener of its own.
const assert = require("node:assert/strict");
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
console.log("PASS live schematic listens to its host once across project switches");
