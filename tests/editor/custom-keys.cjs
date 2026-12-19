"use strict";
// A customised key belongs to the change, not to the set it was made in: every command, changed in every key set,
// keeps each other set's own keys and flags, survives a save and a reload, and undoes cleanly. Maps saved by
// version 1, which kept whole lists, load the same way. Run: node tests/editor/custom-keys.cjs
const assert = require("assert/strict");
const store = new Map(), storage = {getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k)};
globalThis.localStorage = storage;
require("../../app/shell/commands-keymap/keymap.js");
require("../../app/shell/commands-keymap/keymap-presets.js");
const K = WaffleKeymap, KEY = "atrium-keymap-v1", ADDED = "Ctrl+Alt+Shift+F20", SETS = K.presets().map(p => p.id);
assert.equal(SETS.length, 7, "the six key sets and the RTS camera one");
const reload = () => K.useStorage(storage);
// What each command answers to, with the flags that decide how: one line per key.
const keys = id => (K.table().byCommand.get(id) || []).map(r => [r.key, r.when, r.anyShift, r.lead, r.label || ""].join(" | "));
const all = () => Object.fromEntries(K.commands().map(c => [c.id, keys(c.id)]));
const own = {};
for (const set of SETS) { K.setPreset(set); own[set] = all(); }
const ids = K.commands().map(c => c.id).filter(id => SETS.some(s => own[s][id].length));
assert.ok(ids.length > 200);
const added = id => [...id, [ADDED, "", false, false, ""].join(" | ")];
const inEverySet = (want, what) => { for (const set of SETS) { K.setPreset(set); assert.deepEqual(all(), want(set), what + ", seen in " + set); } };

// ---- add a key to every command at once, in each set
for (const from of SETS) {
  K.resetAll(); K.setPreset(from);
  for (const id of ids) K.addBinding(id, ADDED);
  const want = set => Object.fromEntries(Object.entries(own[set]).map(([id, list]) => [id, ids.includes(id) ? added(list) : list]));
  inEverySet(want, "a key added in " + from);
  K.setPreset(from); reload();
  inEverySet(want, "a key added in " + from + ", saved and reloaded");
  K.setPreset(from); const text = K.exportJSON();
  K.resetAll(); assert.deepEqual(K.importJSON(text), []);
  inEverySet(want, "a key added in " + from + ", exported and imported");
  K.setPreset(from);
  for (const id of ids) K.removeBinding(id, keys(id).length - 1);
  inEverySet(set => own[set], "the key added in " + from + " and removed again");
  assert.deepEqual(JSON.parse(K.exportJSON()).bindings, {}, "nothing is kept for an undone change");
}
// ---- remove and edit a key in each set: only that key goes, and only its own row changes
for (const from of SETS) {
  K.resetAll(); K.setPreset(from);
  for (const id of ids) if (own[from][id].length) {
    const [key, when] = own[from][id][0].split(" | ");
    K.removeBinding(id, 0);
    for (const set of SETS) {
      K.setPreset(set);
      assert.deepEqual(keys(id), own[set][id].filter(r => !r.startsWith(key + " | " + when + " | ")), id + " without " + key + " from " + from + ", seen in " + set);
    }
    K.resetCommand(id); K.setPreset(from);
  }
  for (const id of ids) if (own[from][id].length > 1) {
    K.replaceBinding(id, 0, ADDED);
    assert.deepEqual(keys(id).slice(0, -1), own[from][id].slice(1), id + ": its other keys keep their flags");
    assert.equal(keys(id).at(-1), own[from][id][0].replace(/^[^|]+/, ADDED + " "), id + ": the edited key keeps its context and flags");
    K.resetCommand(id);
  }
}
// ---- Modern's ⌘K still opens Quick Search at once, and Shift+Delete still deletes, after a key is added
K.resetAll(); K.setPreset("modern"); K.addBinding("command-palette", ADDED);
assert.ok(keys("command-palette").some(r => r.startsWith("Mod+K") && r.split(" | ")[3] === "true"));
K.setPreset("altium"); K.addBinding("delete", ADDED);
assert.equal(K.resolve("Shift+Delete", {kind: "pcb", tool: "select", canvas: true, selected: true, selectionCount: 1}), "delete");

// ---- maps saved by version 1: whole lists
const v1 = (preset, bindings) => { store.set(KEY, JSON.stringify({format: "atrium-keys", version: 1, preset, bindings})); reload(); };
const list = (set, id) => own[set][id].map(r => { const [key, when] = r.split(" | "); return when ? {key, when} : {key}; });
for (const set of SETS) {
  // Made and still used in this set: the change carries over, the set's own keys stay its own.
  v1(set, Object.fromEntries(ids.map(id => [id, [...list(set, id), {key: ADDED}]])));
  for (const other of SETS) { K.setPreset(other); for (const id of ids) assert.deepEqual(keys(id), added(own[other][id]), id + " from a version 1 " + set + " map, seen in " + other); }
}
// Already damaged: a key added in Altium-style, then the set changed, left Altium's keys over the new set's.
v1("modern", {"rotate-ccw": [...list("altium", "rotate-ccw"), {key: ADDED}]});
assert.deepEqual(keys("rotate-ccw"), added(own.modern["rotate-ccw"]), "the new set has its own keys back, with the added one");
v1("kicad", {route: [...list("altium", "route"), {key: ADDED}]});
assert.deepEqual(keys("route"), added(own.kicad.route));
// What a person chose themselves stays chosen.
v1("altium", {save: [{key: "Mod+Alt+9"}], undo: []});
assert.deepEqual(K.bindingsFor("save").map(b => b.key), ["Mod+Alt+9"]); assert.deepEqual(K.bindingsFor("undo"), []);

// ---- mistakes are named, not swallowed
K.useStorage({getItem: () => null, setItem() {}});
const said = d => K.importJSON({format: "atrium-keys", ...d}).join("\n");
assert.match(said({preset: "emacs", bindings: {}}), /“emacs” is not a key set/);
assert.match(said({bindings: {save: "Mod+S"}}), /^save: its bindings are not a list/);
assert.match(said({bindings: {"no-such-command": ["Alt+9"]}}), /^no-such-command: no command/);
assert.match(said({bindings: {save: [{key: "Alt+9", when: "pbc && selection"}]}}), /^save: Unknown context “pbc”/);
assert.equal(said({bindings: {save: [{key: "Alt+9", when: "pcb && selection.count >= 2 && tool == route && !sticky"}]}}), "");
assert.throws(() => K.importJSON({format: "atrium-keys", version: 99}), /newer Waffle/);
assert.throws(() => K.setWhen("save", 0, "pbc"), /Unknown context “pbc”/);
console.log("PASS custom keys: added, removed and edited keys in " + SETS.length + " sets, version 1 maps, and named import mistakes.");
